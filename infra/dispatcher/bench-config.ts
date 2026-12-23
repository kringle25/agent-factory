/**
 * What the benchmark has to go by (docs/runbooks/benchmark.md): its limits, its
 * cases, the results that are kept in this repo, and what a profile's agents
 * are made of now. Read by the command, by the plays on the host and by CI.
 */
import { existsSync } from "node:fs";
import { partsOf } from "../../packages/dispatcher/src/bench-parts";
import {
  type BenchCase,
  type BenchConfig,
  type Parts,
  parseBenchConfig,
  parseCases,
  parseChecksSince,
  parseResults,
  proofOf,
  type Results,
  type Verdict,
  verdictOf,
} from "../../packages/dispatcher/src/benchmark";
import { readTicket } from "../../packages/dispatcher/src/intake";
import {
  isAlike,
  type Profile,
  type ProfilesConfig,
  parseProfiles,
} from "../../packages/dispatcher/src/profiles";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import { parseTarget, type Target } from "../../packages/dispatcher/src/target";
import { configFile, configText, readConfig } from "../cli";

/** Under config/, so that whoever reads the one reads the other. Only the command writes it. */
export const RESULTS = "benchmark/results.json";

export interface Bench {
  target: Target;
  limits: BenchConfig;
  cases: BenchCase[];
  /** Checks that came later than some cases, each with the commit that brought it. */
  checksSince: Readonly<Record<string, string>>;
  kept: Results;
  /**
   * No results file yet: nobody has proven or played a case of this factory. Only a missing file
   * is: an empty one, say from a merge, is held to every check, so the gate cannot go quiet.
   */
  fresh: boolean;
  profiles: ProfilesConfig;
  profile: (name: string) => Profile;
  /** All but the rules: they are on the dispatcher's host. */
  parts: (name: string) => Omit<Parts, "rules">;
}

/**
 * The target with all its classes on, for the benchmark: the cases of one that
 * is off can be played too, before it is switched on.
 */
export const allOpen = (target: Target): Target => ({
  ...target,
  classes: target.classes.map((c) => ({ ...c, enabled: true })),
});

export async function readBench(): Promise<Bench> {
  const factory = (await readConfig("factory.yaml")) as {
    agents: unknown;
    benchmark: unknown;
    workers: { template: unknown };
  };
  const { target: name, tools } = parseTemplateConfig(factory.workers.template);
  const target = allOpen(parseTarget(name, await readConfig(`targets/${name}.yaml`)));
  const classes = target.classes.map((c) => c.name);
  const profiles = parseProfiles(await readConfig("profiles.yaml"));
  const profile = (id: string): Profile => {
    const p = profiles.profiles[id];
    if (!p) throw new Error(`there is no profile ${id}`);
    return p;
  };
  const { checks, workspaceChecks = {} } = target.work;
  const raw = await readConfig(`benchmark/${name}.yaml`);
  const fresh = !existsSync(configFile(RESULTS));
  return {
    ...{ target, profiles, profile },
    limits: parseBenchConfig(factory.benchmark),
    cases: parseCases(raw, classes),
    checksSince: parseChecksSince(raw, [...checks, ...Object.values(workspaceChecks).flat()]),
    ...(fresh
      ? { kept: { played: [], proven: [] }, fresh }
      : { kept: parseResults(JSON.parse(await configText(RESULTS))), fresh }),
    parts: (id) => partsOf(profile(id), target, factory.agents, tools),
  };
}

/**
 * The cases that `ids` name, whatever their class, or all of the classes that
 * the profile works on. Only those make its result: the others are of classes
 * that are still off.
 */
export function casesOf({ cases, profiles }: Bench, name: string, ids: string[] = []): BenchCase[] {
  const unknown = ids.find((id) => !cases.some((c) => c.id === id));
  if (unknown) throw new Error(`there is no case ${unknown}`);
  if (ids.length > 0) return cases.filter((c) => ids.includes(c.id));
  return cases.filter((c) => (profiles.classes[c.class] ?? []).includes(name));
}

type Gate = Pick<Bench, "target" | "checksSince">;
/** What a proof of this case is kept under: the case, and the target's checks and what they run with now. */
export const proofIn = ({ target, checksSince }: Gate, c: BenchCase): string =>
  proofOf(c, target, checksSince);

/** Those whose checks nobody saw fail before the fix and pass with it, or whose fix nobody saw pass the target's. */
export const unproven = (bench: Gate & Pick<Bench, "cases" | "kept">): BenchCase[] =>
  bench.cases.filter((c) => !bench.kept.proven.includes(proofIn(bench, c)));

/** What is wrong with the cases themselves: one that nobody could solve says nothing of an agent. */
export function caseProblems(bench: Bench): string[] {
  const { cases, target } = bench;
  const open = unproven(bench);
  const areas = new Set(
    target.classes.flatMap((c) => c.excludedAreas.map((area) => `${area}.any`)),
  );
  const tests = target.rules.testFiles.map((g) => new Bun.Glob(g));
  return cases.flatMap((c) => {
    const read = readTicket(c.description, target.classes, areas);
    const said = "gaps" in read ? [...read.gaps] : [];
    if ("spec" in read && read.spec.ticketClass !== c.class)
      said.push(`its ticket is one of the class ${read.spec.ticketClass}, and it says ${c.class}`);
    for (const { path } of c.checks)
      if (!tests.some((t) => t.match(path))) said.push(`${path} is no test file of the target`);
    if (open.includes(c))
      said.push(
        "nobody saw its checks fail before the fix and pass with it: bun run benchmark:cases",
      );
    return said.map((s) => `${c.id}: ${s}`);
  });
}

/** Whether each profile that a class uses may, with these rules; null where they are not known. */
export function verdictsOf(bench: Bench, rules: string | null): Verdict[] {
  const names = [...new Set(Object.values(bench.profiles.classes).flat())];
  const wasPlayed = (n: string) => bench.kept.played.some((p) => p.profile === n);
  // An account more makes no other agent: one that is alike down to its limits has shown how it does.
  const twinOf = (name: string) =>
    names.find(
      (n) =>
        wasPlayed(n) &&
        isAlike(bench.profile(n), bench.profile(name)) &&
        Bun.deepEquals(bench.parts(n), bench.parts(name)),
    );
  return names.map((name) => {
    const its = casesOf(bench, name);
    if (its.length === 0)
      return { ok: false, said: `${name}: no case is of a class that it works on` };
    const parts = { ...bench.parts(name), rules };
    const as = wasPlayed(name) ? name : (twinOf(name) ?? name);
    const v = verdictOf(as, parts, bench.kept.played, its, bench.limits);
    return { ...v, said: as === name ? v.said : `${name} is another account of ${v.said}` };
  });
}
