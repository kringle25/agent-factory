/**
 * The benchmark of the agents (build-spec P6.9, docs/runbooks/benchmark.md):
 * past tickets of the target, played through the real steps again, and judged
 * by the tests that came with the real fix. This is what can be said of it
 * without playing anything: which tickets there are, how well a profile did,
 * and whether a change made it worse than chance explains.
 */
import { createHash } from "node:crypto";
import { isCommit } from "./proxmox/template-plan";
import type { Target } from "./target";

/** A past ticket. */
export interface BenchCase {
  id: string;
  /** The ticket class that it is played as. */
  class: string;
  /** What the repo was at before the fix. */
  base: string;
  /** The real fix. No worker that an agent is in may have it. */
  fix: string;
  title: string;
  description: string;
  /** Tests of the fix, by file and full title. Their files are taken from the fix as they are there. */
  checks: { path: string; name: string }[];
  /** The ticket of the factory that it is from, when a person had to rewrite that work. */
  from?: string;
}

/** A whole commit id: a short one could name another commit later. */
export const COMMIT = /^[0-9a-f]{40}$/;

/** One ticket, worked once. */
export interface Play {
  case: string;
  /** Of the case as it was then: one that was changed since is another one. */
  was: string;
  solved: boolean;
  /** How many runs it took; 1 is the first try. */
  runs: number;
  minutes: number;
  /** Null when the provider names no price. */
  usd: number | null;
  /** Where it went wrong, in the factory's own words; null when it is solved. */
  why: string | null;
  at: string;
  /** Its calls by phase (plan, implement, review, fix); plays kept before 2026-12-14 have none. */
  phases?: Record<string, PhaseUse>;
  /** Of the factory's code that played it; plays kept before 2026-12-15 do not say. */
  commit?: string;
}

/** What the calls of one phase used. Tokens of input: read from the cache, written to it, and new. */
export interface PhaseUse {
  calls: number;
  /** Null when one of them named no cost. */
  usd: number | null;
  minutes: number;
  cacheRead: number;
  cacheWrite: number;
  input: number;
  output: number;
  /** What the calls' first turns were given, all together: what each begins by carrying. */
  start?: number | undefined;
  /** How many of the calls said nothing of their use: their tokens and minutes are not in the rest. */
  unmeasured?: number | undefined;
}

/** What a call said it used, as the runner keeps it. */
export interface CallUse {
  call: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  durationMs?: number;
  startTokens?: number;
}

/** A play's calls by phase: a call `review-3` is of the phase `review`. */
export function phasesOf(calls: readonly CallUse[]): Record<string, PhaseUse> {
  const out: Record<string, PhaseUse> = {};
  for (const c of calls) {
    const phase = c.call.replace(/-\d+$/, "");
    const p = out[phase] ?? {
      ...{ calls: 0, usd: 0, minutes: 0, output: 0 },
      ...{ cacheRead: 0, cacheWrite: 0, input: 0 },
    };
    out[phase] = p;
    const read = c.cacheReadTokens ?? 0;
    const written = c.cacheWriteTokens ?? 0;
    p.calls++;
    p.usd = p.usd === null || c.costUsd === undefined ? null : p.usd + c.costUsd;
    p.minutes += (c.durationMs ?? 0) / 60_000;
    p.cacheRead += read;
    p.cacheWrite += written;
    p.input += (c.inputTokens ?? 0) - read - written;
    p.output += c.outputTokens ?? 0;
    if (c.inputTokens === undefined || c.durationMs === undefined)
      p.unmeasured = (p.unmeasured ?? 0) + 1;
    // Known only when every call said it: an average over some would be too low.
    const isFirst = p.calls === 1;
    const known = isFirst || p.start !== undefined;
    p.start = known && c.startTokens !== undefined ? (p.start ?? 0) + c.startTokens : undefined;
  }
  return out;
}

/** What decides how well an agent does, each as a hash or as it is. */
export const PARTS = ["model", "cli", "settings", "prompts", "rules"] as const;
export type Parts = Readonly<Record<(typeof PARTS)[number], string>>;

/** All plays of a profile with the same parts. */
export interface Played {
  profile: string;
  parts: Parts;
  plays: Play[];
  /**
   * Plays whose agent ran, but that came to nothing that could be judged: the cluster may be
   * why, so they are not counted, but they cost what they cost and too many make no result.
   */
  dropped?: Drop[];
  /**
   * What plays cost that came to nothing to keep: a fault, a stop, a worker
   * that never came up. They are no result of the agent's, but their cost
   * counts against the limit through every start.
   */
  wasted?: Wasted[];
}

export interface Wasted {
  case: string;
  why: string;
  usd: number | null;
  at: string;
}

/** The control arm keeps its results beside its profile's, under this key. */
export const plainKey = (profile: string) => `${profile}+plain`;
/** Whose plays a result is, and whether they were played plain. */
export const armOf = (key: string): { profile: string; plain: boolean } =>
  key.endsWith("+plain")
    ? { profile: key.slice(0, -"+plain".length), plain: true }
    : { profile: key, plain: false };

export interface Drop {
  case: string;
  was: string;
  why: string;
  usd: number | null;
  at: string;
}

/** What results have cost, through every start: a play or a drop that names no price counts `playUsd`. */
export const spentOf = (results: readonly Played[], playUsd: number): number =>
  results
    .flatMap((r) => [...r.plays, ...(r.dropped ?? []), ...(r.wasted ?? [])])
    .reduce((n, p) => n + (p.usd ?? playUsd), 0);

/** Keeps what a play cost that came to nothing, with the result it would have been of. */
export function keepWasted(all: readonly Played[], profile: string, parts: Parts, w: Wasted) {
  const isIt = (p: Played) => p.profile === profile && isSame(p.parts, parts);
  const was = all.find(isIt);
  const kept: Played = {
    ...was,
    ...{ profile, parts, plays: was?.plays ?? [] },
    wasted: [...(was?.wasted ?? []), w],
  };
  return [...all.filter((p) => !isIt(p)), kept];
}

export function keepDrop(all: readonly Played[], profile: string, parts: Parts, drop: Drop) {
  const isIt = (p: Played) => p.profile === profile && isSame(p.parts, parts);
  const was = all.find(isIt);
  const kept = {
    ...was,
    profile,
    parts,
    plays: was?.plays ?? [],
    dropped: [...(was?.dropped ?? []), drop],
  };
  return [...all.filter((p) => !isIt(p)), kept];
}

export interface BenchConfig {
  /** How often each ticket is played before a change is judged. */
  times: number;
  /** How many plays or proofs go together, each in a worker of its own. */
  atOnce: number;
  /** No play begins once the plays of all results that are kept have cost this much together. */
  maxUsd: number;
  /** What a play counts for that names no price. */
  playUsd: number;
  /** How unlikely chance has to be as the reason before a change counts as worse. */
  worseBelow: number;
  /** With nothing to compare with, a result has to solve at least this share of its plays. */
  minPercent: number;
  /** On the dispatcher's host: its mirror of the target, the transcripts, and the results until they are fetched. */
  dir: string;
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Reads `benchmark` from config/factory.yaml; throws naming the bad key. */
export function parseBenchConfig(raw: unknown): BenchConfig {
  const b = record(raw);
  const num = (key: string, isOk: (n: number) => boolean, what: string): number => {
    const v = b[key];
    if (typeof v !== "number" || !isOk(v)) throw new Error(`benchmark.${key} must be ${what}`);
    return v;
  };
  const isCount = (n: number) => Number.isInteger(n) && n >= 1 && n <= 20;
  const usd = (n: number) => n > 0 && n <= 10_000;
  const isDir = (d: string) =>
    /^\/[\w.-]+(\/[\w.-]+)+$/.test(d) && !d.split("/").some((s) => s === "." || s === "..");
  if (typeof b.dir !== "string" || !isDir(b.dir))
    throw new Error("benchmark.dir must be an absolute path, with no . or .. in it");
  return {
    dir: b.dir,
    times: num("times", isCount, "a whole number to 20"),
    atOnce: num("at_once", isCount, "a whole number to 20"),
    maxUsd: num("max_usd", usd, "more than 0 and at most 10000"),
    playUsd: num("play_usd", usd, "more than 0 and at most 10000"),
    worseBelow: num("worse_below", (n) => n > 0 && n < 0.5, "more than 0 and less than 0.5"),
    minPercent: num("min_percent", (n) => n > 0 && n <= 100, "more than 0 and at most 100"),
  };
}

const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[\w@.()[\]$+/-]+$/;

/** Reads `cases` from config/benchmark/<target>.yaml; throws naming the bad key. */
export function parseCases(raw: unknown, classes: readonly string[]): BenchCase[] {
  const list = record(raw).cases;
  if (!Array.isArray(list) || list.length === 0) throw new Error("cases must list at least one");
  const cases = list.map((r, i): BenchCase => {
    const c = record(r);
    const text = (key: string, isOk: (s: string) => boolean): string => {
      const v = c[key];
      if (typeof v !== "string" || !isOk(v))
        throw new Error(`cases[${i}].${key} is missing or not usable`);
      return v;
    };
    const filled = (s: string) => s.trim() !== "";
    if (!Array.isArray(c.checks) || c.checks.length === 0)
      throw new Error(`cases[${i}].checks must list at least one test`);
    const one: BenchCase = {
      id: text("id", (s) => /^[a-z][a-z0-9-]{0,30}$/.test(s)),
      class: text("class", (s) => classes.includes(s)),
      base: text("base", isCommit),
      fix: text("fix", isCommit),
      title: text("title", filled),
      description: text("description", filled),
      checks: c.checks.map((k, j) => {
        const { path, name } = record(k);
        if (typeof path !== "string" || !PATH.test(path) || typeof name !== "string" || !name)
          throw new Error(`cases[${i}].checks[${j}] needs a path and a name`);
        return { path, name };
      }),
      ...(c.from === undefined ? {} : { from: text("from", filled) }),
    };
    if (one.base === one.fix) throw new Error(`cases[${i}].fix is its base`);
    // Whoever is told the answer is not being tried.
    if ([one.fix, one.fix.slice(0, 7)].some((s) => `${one.title}${one.description}`.includes(s)))
      throw new Error(`cases[${i}] names its fix to the agent`);
    return one;
  });
  const ids = cases.map((c) => c.id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) throw new Error(`cases has ${twice} twice`);
  return cases;
}

/**
 * Reads `checks_since` from the same file: for a check of the target that a case
 * of before cannot pass, whatever its agent does, the commit that brought it.
 * One that is no check of the target would leave nothing out without a word.
 */
export function parseChecksSince(
  raw: unknown,
  checks: readonly string[],
): Readonly<Record<string, string>> {
  const since = record(raw).checks_since ?? {};
  return Object.fromEntries(
    Object.entries(record(since)).map(([check, commit]) => {
      if (!checks.includes(check))
        throw new Error(`checks_since: the target has no check ${check}`);
      if (typeof commit !== "string" || !isCommit(commit))
        throw new Error(`checks_since: ${check} needs the full id of a commit`);
      return [check, commit];
    }),
  );
}

export const hashOf = (v: unknown): string =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

/** What a play or a proof of a case is about: all that decides how it goes, and not where it is from. */
export const versionOf = ({ from: _, ...c }: BenchCase): string => hashOf(c);

/**
 * What a proof of a case is about: the case, the checks that its real fix got past,
 * and what they ran with. With anything else it has to be proven again, or an agent
 * is held to what nobody has seen pass.
 */
export const proofOf = (
  c: BenchCase,
  { work, past, hooks, classes }: Pick<Target, "work" | "past" | "hooks" | "classes">,
  checksSince: Readonly<Record<string, string>>,
): string => {
  const { setup, checks, workspaceChecks = {}, evidence } = work;
  // The hooks run with the fix too, and the classes say which workspaces' checks it got past.
  const where = classes.filter((k) => k.enabled).map((k) => [k.workspaces, k.beside]);
  const ran = [setup, checks, workspaceChecks, evidence, past, hooks, where, checksSince];
  return hashOf([versionOf(c), ...ran]);
};

/** What is kept, in benchmark/results.json and on the host until it is fetched from there. */
export interface Results {
  played: Played[];
  /** The cases whose checks were seen to fail before the fix and to pass with it, each by its `proofOf`. */
  proven: string[];
}

/** Reads the kept results; throws naming what is wrong with them. */
export function parseResults(raw: unknown): Results {
  const { played: list, proven } = record(raw);
  if (!Array.isArray(list)) throw new Error("the results have no list `played`");
  if (!Array.isArray(proven) || !proven.every((v) => typeof v === "string"))
    throw new Error("the results have no list `proven`");
  const played = list.map((r, i): Played => {
    const p = record(r);
    const parts = record(p.parts);
    const bad = (what: string) => new Error(`played[${i}]${what} is missing or not usable`);
    if (typeof p.profile !== "string") throw bad(".profile");
    for (const k of PARTS) if (typeof parts[k] !== "string") throw bad(`.parts.${k}`);
    if (!Array.isArray(p.plays)) throw bad(".plays");
    p.plays.forEach((q, j) => {
      const { case: id, was, solved, runs, minutes, usd, why, at } = record(q);
      const isOk =
        [id, was, at].every((s) => typeof s === "string") &&
        typeof solved === "boolean" &&
        [runs, minutes].every((n) => typeof n === "number" && n >= 0) &&
        (usd === null || typeof usd === "number") &&
        (solved ? why === null : typeof why === "string");
      if (!isOk) throw bad(`.plays[${j}]`);
      const { phases } = record(q);
      const isUse = (u: unknown) => {
        const { usd: cost, ...rest } = record(u);
        const counts = ["calls", "minutes", "cacheRead", "cacheWrite", "input", "output"];
        const isCount = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
        const isStart = [rest.start, rest.unmeasured].every((n) => n === undefined || isCount(n));
        return (
          (cost === null || typeof cost === "number") &&
          counts.every((k) => isCount(rest[k])) &&
          isStart
        );
      };
      const isMap = record(phases) === phases;
      if (phases !== undefined && !(isMap && Object.values(record(phases)).every(isUse)))
        throw bad(`.plays[${j}].phases`);
      const { commit } = record(q);
      if (commit !== undefined && !(typeof commit === "string" && COMMIT.test(commit)))
        throw bad(`.plays[${j}].commit`);
    });
    if (p.wasted !== undefined && !Array.isArray(p.wasted)) throw bad(".wasted");
    ((p.wasted ?? []) as unknown[]).forEach((q, j) => {
      const { case: id, why, usd, at } = record(q);
      const isOk =
        [id, why, at].every((s) => typeof s === "string") &&
        (usd === null || (typeof usd === "number" && usd >= 0));
      if (!isOk) throw bad(`.wasted[${j}]`);
    });
    if (p.dropped !== undefined && !Array.isArray(p.dropped)) throw bad(".dropped");
    ((p.dropped ?? []) as unknown[]).forEach((q, j) => {
      const { case: id, was, why, usd, at } = record(q);
      const isOk =
        [id, was, why, at].every((s) => typeof s === "string") &&
        (usd === null || typeof usd === "number");
      if (!isOk) throw bad(`.dropped[${j}]`);
    });
    return r as Played;
  });
  return { played, proven };
}

const isSame = (a: Parts, b: Parts) => PARTS.every((k) => a[k] === b[k]);

/** Adds a play to those with the same parts, the newest of which are last. */
export function keepPlay(all: readonly Played[], profile: string, parts: Parts, play: Play) {
  const isIt = (p: Played) => p.profile === profile && isSame(p.parts, parts);
  const was = all.find(isIt);
  const kept = { ...was, profile, parts, plays: [...(was?.plays ?? []), play] };
  return [...all.filter((p) => !isIt(p)), kept];
}

/** Both together, no play twice; those that were played last are last. */
export function mergeResults(a: Results, b: Results): Results {
  const newest = (p: Played) => p.plays.at(-1)?.at ?? "";
  const played = b.played
    .flatMap((p) => p.plays.map((play) => ({ ...p, play })))
    .reduce<Played[]>((all, { profile, parts, play }) => {
      const its = all.find((p) => p.profile === profile && isSame(p.parts, parts))?.plays ?? [];
      const isThere = its.some((q) => q.case === play.case && q.at === play.at);
      return isThere ? all : keepPlay(all, profile, parts, play);
    }, a.played);
  const withDrops = b.played
    .flatMap((p) => (p.dropped ?? []).map((drop) => ({ ...p, drop })))
    .reduce<Played[]>((all, { profile, parts, drop }) => {
      const its = all.find((p) => p.profile === profile && isSame(p.parts, parts))?.dropped ?? [];
      const isThere = its.some((q) => q.case === drop.case && q.at === drop.at);
      return isThere ? all : keepDrop(all, profile, parts, drop);
    }, played);
  const withWasted = b.played
    .flatMap((p) => (p.wasted ?? []).map((w) => ({ ...p, w })))
    .reduce<Played[]>((all, { profile, parts, w }) => {
      const its = all.find((p) => p.profile === profile && isSame(p.parts, parts))?.wasted ?? [];
      const isThere = its.some((q) => q.case === w.case && q.at === w.at);
      return isThere ? all : keepWasted(all, profile, parts, w);
    }, withDrops)
    .map((p) => ({ ...p, plays: p.plays.toSorted((x, y) => x.at.localeCompare(y.at)) }))
    .toSorted((x, y) => newest(x).localeCompare(newest(y)));
  return { played: withWasted, proven: [...new Set([...a.proven, ...b.proven])].sort() };
}

/** Those that are still about the cases as they are now. */
const current = (plays: readonly Play[], cases: readonly BenchCase[]): Play[] => {
  const now = new Map(cases.map((c) => [c.id, versionOf(c)]));
  return plays.filter((p) => now.get(p.case) === p.was);
};

/**
 * What has to be played until each of `wanted` has `times` plays with these
 * parts. In rounds, so that what is there when the money ends is about all of
 * them.
 */
export function toPlay(
  played: readonly Played[],
  profile: string,
  parts: Parts,
  wanted: readonly BenchCase[],
  times: number,
): BenchCase[] {
  const its = played.find((p) => p.profile === profile && isSame(p.parts, parts))?.plays ?? [];
  const has = new Map(wanted.map((c) => [c.id, current(its, [c]).length]));
  return Array.from({ length: times }, (_, round) =>
    wanted.filter((c) => (has.get(c.id) as number) <= round),
  ).flat();
}

export interface Score {
  plays: number;
  solved: number;
  firstTry: number;
  /** The share solved, each case counting the same, in percent. */
  percent: number;
  /** How many points chance alone moves that by, in 19 of 20 times. */
  chance: number;
  usd: number | null;
  /** How many plays named no cost, which is not in `usd`. */
  uncosted: number;
  minutes: number;
  /** What went wrong, with how often, the most frequent first. */
  why: [string, number][];
}

/** How well a profile did. Null without a play. */
export function scoreOf(plays: readonly Play[]): Score | null {
  if (plays.length === 0) return null;
  const by = Map.groupBy(plays, (p) => p.case);
  let share = 0;
  let spread = 0;
  for (const its of by.values()) {
    const n = its.length;
    const s = its.filter((p) => p.solved).length;
    share += s / n;
    // Three of three is no proof of certainty: half a play each way is added.
    const likely = (s + 0.5) / (n + 1);
    spread += (likely * (1 - likely)) / n;
  }
  const solved = plays.filter((p) => p.solved);
  const why = new Map<string, number>();
  for (const p of plays) if (p.why) why.set(p.why, (why.get(p.why) ?? 0) + 1);
  const costs = plays.flatMap((p) => p.usd ?? []);
  return {
    ...{ plays: plays.length, solved: solved.length },
    firstTry: solved.filter((p) => p.runs === 1).length,
    percent: Math.round((share / by.size) * 100),
    chance: Math.round(((1.96 * Math.sqrt(spread)) / by.size) * 100),
    usd: costs.length > 0 ? costs.reduce((a, b) => a + b, 0) : null,
    uncosted: plays.length - costs.length,
    minutes: plays.reduce((a, p) => a + p.minutes, 0),
    why: [...why].sort((a, b) => b[1] - a[1]),
  };
}

/** How many ways there are to choose k of n. Exact for the few plays there are. */
function choose(n: number, k: number): number {
  let c = 1;
  for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i;
  return k < 0 || k > n ? 0 : Math.round(c);
}

/**
 * How likely `after` does this badly or worse if nothing changed: Fisher's
 * exact test over all cases that both played. If nothing changed, which of a
 * case's plays were the solved ones is as good as drawn by lot. Null when they
 * have no case in common.
 */
export function chanceOf(before: readonly Play[], after: readonly Play[]): number | null {
  const was = Map.groupBy(before, (p) => p.case);
  let got = 0;
  // How likely each number of solved ones in `after` is, over the cases so far.
  let odds = [1];
  let shared = 0;
  for (const [id, its] of Map.groupBy(after, (p) => p.case)) {
    const old = was.get(id);
    if (!old) continue;
    shared++;
    const n = its.length;
    const all = n + old.length;
    const s = its.filter((p) => p.solved).length;
    got += s;
    const solved = s + old.filter((p) => p.solved).length;
    const next = new Array<number>(odds.length + n).fill(0);
    for (let k = 0; k <= n; k++) {
      const p = (choose(solved, k) * choose(all - solved, n - k)) / choose(all, n);
      odds.forEach((o, i) => {
        next[i + k] = (next[i + k] as number) + o * p;
      });
    }
    odds = next;
  }
  return shared === 0 ? null : odds.slice(0, got + 1).reduce((a, b) => a + b, 0);
}

const WHAT: Readonly<Record<keyof Parts, string>> = {
  model: "the model or its limits",
  cli: "the CLI's version or the tools beside it",
  settings: "what the CLI is denied",
  prompts: "what the agents are told",
  rules: "the engineering rules",
};

/** With how many other results one is compared. */
const COMPARED = 5;
/** More than one in this many plays dropped, and what is left may be the plays the judging could handle. */
const DROPPED_SHARE = 5;

export interface Verdict {
  ok: boolean;
  said: string;
  /** Not played yet with these parts: the only kind a waiver may let through. */
  missing?: true;
}

/**
 * Whether a profile may run with these parts. `rules` is null where they are
 * not known, as in CI: then it may when it does well enough with any, for new
 * ones have their own gate where they are sent from.
 *
 * The comparison is with the newest other results of the profile. With only the
 * one just before, a decline in small steps would pass each time. The more there
 * are, the more likely chance alone makes one of them look better, so each has
 * to be that much clearer: with all there ever were, nothing would be clear
 * enough. A profile that is new is compared with the others.
 */
export function verdictOf(
  profile: string,
  parts: Omit<Parts, "rules"> & { rules: string | null },
  all: readonly Played[],
  cases: readonly BenchCase[],
  { times, worseBelow, minPercent }: Pick<BenchConfig, "times" | "worseBelow" | "minPercent">,
): Verdict {
  const known = all
    .map((p) => ({ ...p, plays: current(p.plays, cases) }))
    .filter((p) => p.plays.length > 0);
  const its = known.filter((p) => p.profile === profile);
  const last = its.at(-1);
  const play = `play it: bun run benchmark:play ${profile}`;
  if (!last) return { ok: false, missing: true, said: `${profile}: was never played; ${play}` };
  const { rules, ...rest } = parts;
  const now = { ...rest, rules: rules ?? last.parts.rules };
  const mine = its
    .filter((p) => isSame(p.parts, rules === null ? { ...now, rules: p.parts.rules } : now))
    .toReversed();
  if (mine.length === 0) {
    const other = PARTS.filter((k) => last.parts[k] !== now[k]).map((k) => WHAT[k]);
    return {
      ...{ ok: false, missing: true },
      said: `${profile}: no result with the new ${other.join(", ")}; ${play}`,
    };
  }
  const judged = (me: Played): Verdict => {
    const now = new Map(cases.map((c) => [c.id, versionOf(c)]));
    const dropped = (me.dropped ?? []).filter((d) => now.get(d.case) === d.was);
    if (dropped.length * DROPPED_SHARE > me.plays.length + dropped.length)
      return {
        ok: false,
        said: `${profile}: ${dropped.length} of its plays ran an agent and could not be judged (${dropped[0]?.why}); find out why, then ${play}`,
      };
    const few = cases.filter((c) => me.plays.filter((p) => p.case === c.id).length < times);
    // Short only for want of plays is all that a waiver may let through: a case whose plays
    // could not be judged is short for a reason that a person has to find out.
    const lost = few.filter((c) => dropped.some((d) => d.case === c.id));
    if (lost.length > 0)
      return {
        ok: false,
        said: `${profile}: fewer than ${times} plays of ${lost.map((c) => c.id).join(", ")}, since some could not be judged (${dropped.find((d) => d.case === lost[0]?.id)?.why}); find out why, then ${play}`,
      };
    if (few.length > 0)
      return {
        ...{ ok: false, missing: true },
        said: `${profile}: fewer than ${times} plays of ${few.map((c) => c.id).join(", ")}; ${play}`,
      };
    const score = scoreOf(me.plays) as Score;
    const known_ =
      rules === null ? "the rules are not known here, so any with the other parts counts: " : "";
    const is = `${profile}: ${known_}${score.percent} % solved, give or take ${score.chance}`;
    const own = its.filter((p) => p !== me);
    // A result about too few of the same cases cannot show a change to be worse.
    const enough = Math.min(cases.length, Math.max(2, Math.ceil(cases.length / 2)));
    // Another profile's plain arm is no baseline: it is played without the phases.
    const others = known.filter((p) => p.profile !== profile && !armOf(p.profile).plain);
    const compared = (own.length > 0 ? own : others)
      .flatMap((p) => {
        const mine = new Set(me.plays.map((q) => q.case));
        const shared = new Set(p.plays.map((q) => q.case).filter((id) => mine.has(id))).size;
        const chance = shared >= enough ? chanceOf(p.plays, me.plays) : null;
        return chance === null ? [] : [{ ...p, chance, shared }];
      })
      .slice(-COMPARED)
      .sort((a, b) => a.chance - b.chance);
    const [against] = compared;
    if (!against)
      return score.percent >= minPercent
        ? { ok: true, said: `${is}; nothing to compare with, and at least ${minPercent} %` }
        : {
            ok: false,
            said: `${is}; nothing to compare with, and below ${minPercent} %: a person has to take it as the first result`,
          };
    const was = `${scoreOf(against.plays)?.percent} %`;
    const than = `${was} ${against.profile === profile ? "before" : `with ${against.profile}`} on ${against.shared} cases`;
    const odds = `by chance alone that happens in ${(against.chance * 100).toFixed(1)} % of cases`;
    return against.chance < worseBelow / compared.length
      ? { ok: false, said: `${is}, which is worse than ${than}: ${odds}` }
      : { ok: true, said: `${is}, and ${than}` };
  };
  const verdicts = mine.map(judged);
  // A newer result that is only short must not hide an older one with these parts that failed.
  return verdicts.find((v) => v.ok) ?? verdicts.find((v) => !v.missing) ?? (verdicts[0] as Verdict);
}

/** What a person is shown of a profile's plays: one line for all, and one for each case. */
/** 5400000 as 5.4M, 540000 as 540k. */
const tokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`;

/** Where the plays' cost went, phase by phase, over the plays that kept it. */
function phaseLines(plays: readonly Play[]): string[] {
  const all = new Map<string, PhaseUse>();
  for (const p of plays)
    for (const [phase, u] of Object.entries(p.phases ?? {})) {
      const t = all.get(phase);
      if (!t) {
        all.set(phase, { ...u });
        continue;
      }
      t.usd = t.usd === null || u.usd === null ? null : t.usd + u.usd;
      for (const k of ["calls", "minutes", "cacheRead", "cacheWrite", "input", "output"] as const)
        t[k] += u[k];
      t.start = t.start === undefined || u.start === undefined ? undefined : t.start + u.start;
      const quiet = (t.unmeasured ?? 0) + (u.unmeasured ?? 0);
      t.unmeasured = quiet > 0 ? quiet : undefined;
    }
  if (all.size === 0) return [];
  // Those kept before phases were counted have none: the lines are of the others only.
  const of = plays.filter((p) => p.phases !== undefined).length;
  const lines = [...all].map(([phase, u]) => {
    const cost = u.usd === null ? "no cost named" : `${u.usd.toFixed(2)} USD`;
    const used = `read from the cache ${tokens(u.cacheRead)}, written to it ${tokens(u.cacheWrite)}, new input ${tokens(u.input)}, output ${tokens(u.output)}`;
    // Known only when every call said it, so it is said only then.
    const start = u.start !== undefined ? `; a call begins with ${tokens(u.start / u.calls)}` : "";
    const quiet = u.unmeasured ? `; ${u.unmeasured} calls said nothing of what they used` : "";
    return `  ${phase}: ${u.calls} calls, ${cost}, ${Math.round(u.minutes)} minutes; ${used}${start}${quiet}`;
  });
  return [`  by phase, over ${of} of ${plays.length} plays:`, ...lines];
}

export function reportOf(
  played: Played,
  cases: readonly BenchCase[],
  /** The result of the same profile before it, to say what changed: the trend. */
  before?: Played,
): string {
  const plays = current(played.plays, cases);
  const score = scoreOf(plays);
  if (!score) return `${played.profile}: no play of the cases as they are now`;
  const days = [...new Set([plays[0]?.at, plays.at(-1)?.at].map((at) => at?.slice(0, 10)))];
  const changed = before
    ? PARTS.filter((k) => before.parts[k] !== played.parts[k]).map((k) => WHAT[k])
    : [];
  const since = !before
    ? "its first result"
    : changed.length > 0
      ? `changed since the one before: ${changed.join(", ")}`
      : "with the same parts";
  const dropped = (played.dropped ?? []).filter((d) => cases.some((c) => c.id === d.case)).length;
  const usd = ({ usd: n, uncosted }: Score) => {
    if (n === null) return "no cost named";
    return `${n.toFixed(2)} USD${uncosted > 0 ? ` and ${uncosted} without a cost` : ""}`;
  };
  const each = [...Map.groupBy(plays, (p) => p.case)].map(([id, its]) => {
    const s = scoreOf(its) as Score;
    return `  ${id}: ${s.solved} of ${s.plays} solved, ${s.firstTry} at the first try, ${usd(s)}, ${s.minutes} minutes`;
  });
  return [
    `${played.profile}: ${score.percent} % solved, give or take ${score.chance} by chance alone`,
    `  played ${days.join(" to ")}, ${since}${dropped > 0 ? `; ${dropped} dropped, not counted` : ""}`,
    `  ${score.solved} of ${score.plays}, ${score.firstTry} at the first try, ${usd(score)}, ${score.minutes} minutes`,
    ...each,
    ...score.why.map(([why, n]) => `  went wrong ${n} times: ${why}`),
    ...phaseLines(plays),
  ].join("\n");
}
