// Fails when an agent of a ticket class would be another one than the benchmark
// has seen, or a worse one (build-spec P6.9, runbook docs/runbooks/benchmark.md).
// The results are in config/benchmark/results.json. The context layer's rules are in
// config/context/: `bun run dispatcher:context` asks the same before it sends them.
import { $ } from "bun";
import { configFile, readConfig } from "../infra/cli";
import { caseProblems, RESULTS, readBench, verdictsOf } from "../infra/dispatcher/bench-config";

/** The last commit that had this file, or null: none, or no git history to look in. */
async function everCommitted(file: string): Promise<string | null> {
  // In the repo of the config folder, which is not always where this runs.
  const r = await $`git log -1 --format=%h -- ${file}`.cwd(configFile(".")).quiet().nothrow();
  if (r.exitCode !== 0) {
    // A copy without its history, such as a release unpacked from a tarball.
    console.log(
      `check-benchmark: no git history here, so whether ${file} was there before is not known`,
    );
    return null;
  }
  return r.stdout.toString().trim() || null;
}

/** What caseProblems says of a case nobody has proven yet. */
const UNPROVEN = /: nobody saw its checks fail before the fix and pass with it/;

/** A person's word that results not yet played may be missing for a while; at most two weeks, in UTC days. */
export interface Waiver {
  by: string;
  on: string;
  until: string;
  why: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 14;

/** Reads `benchmark.waived` from config/factory.yaml; throws naming what is wrong. */
export function parseWaiver(raw: unknown): Waiver | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new Error("benchmark.waived must be a map");
  const w = raw as Record<string, unknown>;
  const text = (key: keyof Waiver, isOk: (s: string) => boolean, what: string): string => {
    const v = w[key];
    if (typeof v !== "string" || !isOk(v.trim()))
      throw new Error(`benchmark.waived.${key} must be ${what}`);
    return v.trim();
  };
  // Date.parse rolls 2026-02-30 over to March 2: a day is real only when it reads back the same.
  const isDay = (s: string) => {
    const t = Date.parse(`${s}T00:00:00Z`);
    return DAY.test(s) && !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
  };
  const waiver = {
    by: text("by", (s) => s !== "", "who gave the word"),
    on: text("on", isDay, "a day as YYYY-MM-DD"),
    until: text("until", isDay, "a day as YYYY-MM-DD"),
    why: text("why", (s) => s !== "", "the reason"),
  };
  const days = (Date.parse(waiver.until) - Date.parse(waiver.on)) / 86_400_000;
  if (days < 0 || days > MAX_DAYS)
    throw new Error(`benchmark.waived.until must be 0 to ${MAX_DAYS} days after its on`);
  return waiver;
}

export async function main(today = new Date().toISOString().slice(0, 10)): Promise<number> {
  const factory = (await readConfig("factory.yaml")) as { benchmark?: { waived?: unknown } };
  const waiver = parseWaiver(factory.benchmark?.waived);
  // A waiver dated later than today would outlast its two weeks.
  if (waiver && today < waiver.on)
    throw new Error(`benchmark.waived.on is ${waiver.on}, later than today (${today}, UTC)`);
  const live = waiver && today <= waiver.until ? waiver : null;
  const bench = await readBench();
  // A factory with no results file has proven and played nothing yet (a fresh clone): there is
  // nothing to compare with, so proofs and plays are not asked for. The cases themselves and a
  // waiver still are. Its first proof or play writes the file, and from then on all of it holds.
  const bad = caseProblems(bench).filter((p) => !(bench.fresh && UNPROVEN.test(p)));
  // Fresh only if it never was there: a file that git had and that is gone now (a merge, a sync)
  // would otherwise turn the gate off without a word.
  const had = bench.fresh ? await everCommitted(RESULTS) : null;
  if (had) bad.push(`config/${RESULTS} was committed in ${had} and is gone: restore it`);
  else if (bench.fresh)
    console.log(
      `check-benchmark: no case has been proven or played yet (there is no config/${RESULTS}), so there is nothing to compare with. Make the cases your repo's, then: bun run benchmark:cases`,
    );
  const waived: string[] = [];
  for (const { ok, said, missing } of verdictsOf(bench, null))
    if (ok) console.log(`check-benchmark: ${said}`);
    // On a fresh factory only plays can be missing; what is wrong with the cases still fails.
    else if (bench.fresh && !had && missing) continue;
    else (live && missing ? waived : bad).push(said);
  if (live) {
    const word = `waived by ${live.by} on ${live.on} until ${live.until} (${live.why})`;
    for (const w of waived) console.log(`check-benchmark: ${word}: ${w}`);
    if (waived.length === 0) console.log("check-benchmark: nothing is missing; remove the waiver");
  } else if (waiver) bad.push(`the waiver of ${waiver.on} ran out on ${waiver.until}; remove it`);
  for (const b of bad) console.error(`check-benchmark: ${b}`);
  return bad.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
