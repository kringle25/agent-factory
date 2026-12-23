#!/usr/bin/env bun
/**
 * The benchmark of the agents, from the operator's machine (docs/runbooks/
 * benchmark.md):
 *
 *   bun run benchmark:play <profile> [--plain] [--rules <hash>] [--max <plays>] [case...]
 *                                        plays what has no result yet
 *   bun run benchmark:cases [case...]    shows that each case's tests fail without its fix
 *   bun run benchmark:fetch              brings the results into this repo, and says how good they are
 *   bun run benchmark:stop               ends what is going on; what has a result stays
 *   bun run benchmark:draft <number>     a new case, from a pull request that a person rewrote
 *
 * The plays run on the dispatcher's host, from the commit that is checked out
 * here and beside the live release, which stays as it is. What is played has to
 * be committed: a result is about what is in the repo.
 */
import { $ as shell } from "bun";
import {
  armOf,
  mergeResults,
  parseResults,
  reportOf,
} from "../../packages/dispatcher/src/benchmark";
import { configFile, dieBriefly, log, ROOT, readConfig, run } from "../cli";
import { ssh } from "../proxmox/ssh";
import { type Bench, casesOf, RESULTS, readBench, unproven, verdictsOf } from "./bench-config";
import { triedContext } from "./context";

const USAGE =
  "usage: benchmark.ts play <profile> [--plain] [--rules <hash>] [--max <plays>] [case...] | cases [case...] | fetch | stop | draft <number>";
const UNIT = "agent-factory-benchmark";
/** One commit at a time, and not among the releases: none of it goes live. */
const APP = "/opt/agent-factory-benchmark";
const LIVE = "/opt/agent-factory";

/**
 * Arguments: the unit, the folder, the live release, then what play.ts gets. In
 * the sandbox of the live proofs' service, for it does the same. The live
 * release clears up after it, as it does after its proofs.
 */
export const START = `set -euo pipefail
unit=$1 app=$2 live=$3; shift 3
# One start at a time: between the look at the unit and its start, the folder is replaced.
command -v flock > /dev/null || { echo "flock is not on this host, and without it two starts could overlap" >&2; exit 1; }
exec 9> "$app.lock"
flock -n 9 || { echo "another start of the benchmark is under way" >&2; exit 1; }
state=$(systemctl show -p ActiveState --value "$unit")
# One that is ending still works in that folder.
if [ "$state" != inactive ] && [ "$state" != failed ]; then echo "it is going on already: benchmark:fetch shows how far it is, benchmark:stop ends it" >&2; exit 1; fi
rm -rf "$app.new"; mkdir -p "$app.new"
tar -xf - -C "$app.new" --no-same-owner
(cd "$app.new" && /usr/local/bin/bun install --frozen-lockfile --production --ignore-scripts >&2)
rm -rf "$app"; mv "$app.new" "$app"
props=()
while IFS= read -r p; do props+=(-p "$p"); done < <(sed -n '/^# sandbox:begin/,/^# sandbox:end/{/^[A-Z]/p}' "$app/infra/dispatcher/agent-factory-live-proofs.service")
[ "\${#props[@]}" -gt 20 ] || { echo "the sandbox was not found" >&2; exit 1; }
# The one before is kept when it failed, so that a person can see it.
systemctl reset-failed "$unit" 2> /dev/null || true
systemd-run --quiet --unit "$unit" --description "agent-factory benchmark" \\
  -p User=dispatcher -p Group=dispatcher -p WorkingDirectory="$app" -p TimeoutStopSec=15min -p KillMode=mixed \\
  -p "ExecStopPost=/usr/local/bin/bun $live/infra/dispatcher/prove-all.ts resume" "\${props[@]}" \\
  /usr/local/bin/bun infra/dispatcher/play.ts "$@"
# What is wrong with what was asked for shows in the first moments. One that
# ended is cleared up after before it says that it failed.
sleep 5
for _ in $(seq 60); do
  state=$(systemctl show -p ActiveState --value "$unit")
  [ "$state" = deactivating ] || break
  sleep 1
done
if [ "$state" != active ] && systemctl is-failed --quiet "$unit"; then
  journalctl -u "$unit" --since=-2min -o cat -n 15 --no-pager >&2
  echo "it ended at once" >&2; exit 1
fi`;
/** Arguments: the unit, and the folder of the results. */
const SHOW = `if [ -e "$2/results.json" ]; then cat "$2/results.json"; fi
echo "on the host the benchmark is $(systemctl is-active "$1")" >&2
journalctl -u "$1" -o cat -n 15 --no-pager >&2`;
/** Arguments: the live release, and the number of the pull request. */
const DRAFT = `cd "$1" && runuser -u dispatcher -- /usr/local/bin/bun infra/dispatcher/draft.ts "$2"`;

/** Runs a script in the dispatcher's container; throws when it fails. */
async function onHost(
  script: string,
  args: string[],
  stdin?: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { node: string; ctid: number };
  };
  const pct = ["pct", "exec", String(dispatcher.ctid), "--", "bash", "-c", script, "bash"];
  const r = await ssh(dispatcher.node, [...pct, ...args], stdin).catch((e) => {
    throw new Error((e as Error).message.replace(script, "..."));
  });
  if (r.err.trim()) console.error(r.err.trim());
  if (r.code !== 0) throw new Error(`that failed on the dispatcher's host (exit ${r.code})`);
  return r.out;
}

async function start(args: string[], repo: string): Promise<number> {
  // A shell of its own: `$.cwd` would move every other use of it in this process.
  const $ = new shell.Shell().cwd(repo);
  const changed = (await $`git status --porcelain`.text()).trimEnd();
  if (changed) {
    console.error(`these are not committed, and a result would not be about them:\n${changed}`);
    return 1;
  }
  const commit = (await $`git rev-parse HEAD`.text()).trim();
  const archive = new Uint8Array(await $`git archive --format=tar ${commit}`.arrayBuffer());
  // A play keeps it, so that a result can be told by the code it is of.
  const which = args[0] === "play" ? ["--commit", commit] : [];
  await onHost(START, [UNIT, APP, LIVE, ...args, ...which], archive);
  log(`started with ${commit.slice(0, 12)}; bun run benchmark:fetch shows how far it is`);
  return 0;
}

/** What is asked for, before anything is sent. The rules' hash becomes their file on the host. */
function playArgs(bench: Bench, args: string[]): string[] | null {
  const rest = [...args];
  const flags: string[] = [];
  // The control arm: the same profile, played without the plan and the reviews.
  const plain = rest.indexOf("--plain");
  if (plain >= 0) flags.push(...rest.splice(plain, 1));
  for (const [flag, form, as] of [
    ["--rules", /^[0-9a-f]{64}$/, triedContext],
    ["--max", /^[1-9]\d{0,2}$/, String],
  ] as const) {
    const at = rest.indexOf(flag);
    if (at < 0) continue;
    const [, value = ""] = rest.splice(at, 2);
    if (!form.test(value)) return null;
    flags.push(flag, as(value));
  }
  const [name, ...ids] = rest;
  if (!name || rest.some((a) => a.startsWith("-"))) return null;
  bench.profile(name);
  if (casesOf(bench, name, ids).length === 0)
    throw new Error(`no case is of a class that ${name} works on`);
  return ["play", name, ...flags, ...ids];
}

async function fetchResults(bench: Bench): Promise<number> {
  const said = (await onHost(SHOW, [UNIT, bench.limits.dir])).trim();
  const kept = said ? mergeResults(bench.kept, parseResults(JSON.parse(said))) : bench.kept;
  if (!Bun.deepEquals(kept, bench.kept)) {
    const file = configFile(RESULTS);
    await Bun.write(file, `${JSON.stringify(kept, null, 2)}\n`);
    log(`new results are in ${file}: commit them`);
  }
  const now = { ...bench, kept };
  // Oldest first, each with what changed since the one of its profile before.
  kept.played.forEach((p, i) => {
    // The control arm is played on its profile's cases, and kept under its own key.
    const { profile } = armOf(p.profile);
    if (!bench.profiles.profiles[profile]) return;
    const before = kept.played.slice(0, i).findLast((q) => q.profile === p.profile);
    const its = casesOf(bench, profile);
    log(reportOf(p, its, before));
    // Played because they were named: no part of its result, and said for themselves.
    const closed = bench.cases.filter((c) => !its.includes(c));
    if (p.plays.some((q) => closed.some((c) => c.id === q.case)))
      log(`of classes that it does not work on yet, ${reportOf(p, closed)}`);
  });
  for (const c of unproven(now)) log(`${c.id}: is not proven: bun run benchmark:cases`);
  for (const v of verdictsOf(now, null)) log(`${v.ok ? "ok" : "NOT OK"}: ${v.said}`);
  return 0;
}

export async function main([what, ...args]: string[], repo = ROOT.pathname): Promise<number> {
  if (what === "play") {
    const bench = await readBench();
    const asked = playArgs(bench, args);
    if (asked) return start(asked, repo);
  }
  if (what === "cases" && !args.some((a) => a.startsWith("-"))) {
    const { cases } = await readBench();
    const unknown = args.find((id) => !cases.some((c) => c.id === id));
    if (unknown) throw new Error(`there is no case ${unknown}`);
    return start(["prove", ...args], repo);
  }
  if (what === "fetch" && args.length === 0) return fetchResults(await readBench());
  if (what === "stop" && args.length === 0) {
    await onHost('systemctl stop "$1"', [UNIT]);
    log("it has ended");
    return 0;
  }
  if (what === "draft" && args.length === 1 && /^[1-9]\d*$/.test(args[0] as string)) {
    console.log((await onHost(DRAFT, [LIVE, args[0] as string])).trimEnd());
    return 0;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) run((argv) => main(argv), dieBriefly);
