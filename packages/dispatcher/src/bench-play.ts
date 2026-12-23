/**
 * Plays a past ticket of the benchmark through the real steps, and judges what
 * came of it by the tests of the real fix (docs/runbooks/benchmark.md).
 *
 * The runner, the steps, the worker, the target and the agent are the real
 * ones. Played are the ticket, the forge's branch, which is at the commit
 * before the fix, and what would be sent to the forge. An agent cannot look the
 * answer up: before it starts, everything after that commit is taken out of its
 * worker. The tests it is judged by are put on its commit here, out of its
 * reach, and run in another worker.
 */
import { ASIDE_BRANCH } from "./aside";
import { type BenchCase, type CallUse, type Play, phasesOf, versionOf } from "./benchmark";
import { changedIn, git, secretsIn, treeOf } from "./changes";
import { tryChange } from "./checks";
import { LACKS_WHAT_IT_NEEDS, type NotPassed } from "./evidence";
import type { PullRequest } from "./forge";
import { readTicket } from "./intake";
import { dropRun } from "./mirror";
import { AgentFailed } from "./phases";
import { MissingFromTemplate, type WorkConfig } from "./prepare";
import type { Profile } from "./profiles";
import type { PveClient } from "./proxmox/api";
import { isCommit, MANIFEST_FILE } from "./proxmox/template-plan";
import { type Worker, workerRun } from "./proxmox/workers";
import { onWorker, type TryOptions, tryOn } from "./recheck";
import { plain } from "./review";
import { NeedsPerson, Runner, type RunnerOptions } from "./runner";
import { workspacesOf } from "./scope";
import { agentSteps, type StepsOptions } from "./steps";
import { openDb, STEPS, type Step, Store } from "./store";
import type { Target } from "./target";

const MIN = 60_000;
/** The whole repo is packed anew. */
const SEAL_MS = 20 * MIN;
/** Judging costs no tokens and the play before it did, so a full cluster does not end it. */
const JUDGE = { tries: 4, waitMs: 5 * MIN };

/**
 * Arguments: the protected branch, the case's commit and its fix. As root,
 * while no agent has been in the worker. The clone borrows its objects from the
 * template's mirror, which is newer than the case: it gets its own, and only
 * those that the case's commit needs.
 */
const SEAL = `set -euo pipefail
cd /workspace
main=$1 base=$2 fix=$3
g() { /usr/bin/git -c safe.directory='*' "$@"; }
for ref in "refs/heads/$main" "refs/remotes/origin/$main"; do g update-ref "$ref" "$base"; done
g for-each-ref --format='%(refname)' > .git/sealed-refs
while IFS= read -r ref; do
  g merge-base --is-ancestor "$ref" "$base" || g update-ref -d "$ref"
done < .git/sealed-refs
rm -f .git/sealed-refs .git/ORIG_HEAD .git/FETCH_HEAD
g reflog expire --expire=now --all
g repack -a -d -q
rm -f .git/objects/info/alternates
chown -R worker:worker .git/objects .git/refs .git/logs
[ ! -e .git/packed-refs ] || chown worker:worker .git/packed-refs
g rev-list --objects HEAD > /dev/null
[ -z "$(g rev-list --all --not "$base")" ] || { echo "a commit after the case's is still there" >&2; exit 1; }
! g cat-file -e "$fix" 2> /dev/null || { echo "the fix is still there" >&2; exit 1; }`;

/** Takes everything that was made after a case's commit out of a worker. Throws when something stays. */
export async function seal(
  pve: PveClient,
  worker: Worker,
  { main, base, fix }: { main: string; base: string; fix: string },
): Promise<void> {
  const { target } = JSON.parse(await workerRun(pve, worker, ["cat", MANIFEST_FILE], MIN)) as {
    target?: { mirror?: unknown };
  };
  const mirror = target?.mirror;
  if (typeof mirror !== "string" || !/^\/[\w.-]+\/[\w./-]+$/.test(mirror))
    throw new Error("the template's manifest does not say where its mirror of the target is");
  await workerRun(pve, worker, ["bash", "-c", SEAL, "-", main, base, fix], SEAL_MS);
  await workerRun(pve, worker, ["rm", "-rf", "--", mirror], SEAL_MS);
}

/** Keeps that commit in the mirror while it is judged. */
const judgedRef = (as: string) => `refs/factory/judged-${as}`;

/**
 * A commit on top of `onto` in which every test file that the fix changed is as
 * the fix has it, whatever the agent wrote there. `as` tells apart who judges at
 * the same time, for one case's fix may be another's base.
 */
export async function withTestsOf(
  mirror: string,
  { onto, base, fix }: { onto: string; base: string; fix: string },
  testFiles: readonly string[],
  as = onto,
): Promise<string> {
  for (const c of [onto, base, fix])
    if (!isCommit(c)) throw new Error(`${JSON.stringify(c)} is no commit`);
  const text = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(b);
  const diff = ["diff-tree", "-r", "-z", "--no-renames", base, fix];
  const said = text(await git(mirror, diff)).split("\0");
  const globs = testFiles.map((g) => new Bun.Glob(g));
  const changes: string[] = [];
  for (let i = 0; i + 1 < said.length; i += 2) {
    const [, mode, , blob, how] = (said[i] as string).split(" ");
    const path = said[i + 1] as string;
    if (!globs.some((g) => g.match(path))) continue;
    if (/["\n]/.test(path)) throw new Error(`${JSON.stringify(path)} is no usable name`);
    changes.push(how === "D" ? `D ${path}` : `M ${mode} ${blob} ${path}`);
  }
  if (changes.length === 0) throw new Error(`${fix} changes no test file`);
  const ref = judgedRef(as);
  const message = "The tests of the real fix";
  const lines = [
    ...[`commit ${ref}`, "committer benchmark <benchmark@localhost> 0 +0000"],
    ...[`data ${message.length}`, message, `from ${onto}`, ...changes, ""],
  ];
  await git(mirror, ["fast-import", "--quiet", "--force", "--date-format=raw"], lines.join("\n"));
  return text(await git(mirror, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
}

/** A forge to which nothing goes: the branch of a run and its pull request are only here. */
export function playedForge(headOf: (branch: string) => Promise<string | null>, main: string) {
  const sent: {
    pushed?: { branch: string; commit: string };
    opened?: { title: string; body: string };
  } = {};
  const pr = (): PullRequest => ({
    ...{ number: 1, url: "https://example.com/1", title: sent.opened?.title ?? "", open: true },
    ...{ merged: false, draft: false, mergeCommit: null },
    ...{ branch: sent.pushed?.branch ?? "", head: sent.pushed?.commit ?? "" },
  });
  const forge: RunnerOptions["forge"] = {
    headOf: async (branch) => (branch === main ? headOf(branch) : (sent.pushed?.commit ?? null)),
    newestOf: async () => null,
    reviews: async () => [],
    threads: async () => [],
    pull: async () => pr(),
    push: async (branch, commit) => {
      sent.pushed = { branch, commit };
      return true;
    },
    // Nothing is opened for a play: no label is asked for, and none is lacking.
    label: async () => [],
    open: async (_, title, body) => {
      sent.opened = { title, body };
      return pr();
    },
    attach: async () => {},
    promote: async () => true,
  };
  return { forge, sent };
}

export interface BenchOptions extends Omit<TryOptions, "target" | "tryIn"> {
  target: Pick<
    Target,
    "name" | "classes" | "rules" | "hooks" | "services" | "past" | "decisions" | "work" | "agents"
  >;
  /** Brings the mirror up to date: both commits of each case have to be in it. */
  fetch: () => Promise<void>;
  steps: Pick<StepsOptions, "context" | "agents" | "transcripts" | "author" | "plain">;
  profile: Omit<Profile, "env" | "secretFile" | "concurrency">;
  credential: RunnerOptions["credential"];
  /** Checks that came later than some cases, each with the commit that brought it. */
  checksSince: Readonly<Record<string, string>>;
  leaseMs: number;
  /** A play that costs more is stopped and counts as not solved: the limit holds while it runs. */
  capUsd: number;
  /** How often its cost is looked at. */
  watchMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const messageOf = (e: unknown) => (e as Error).message;

/** Puts the tests of the fix on a commit and runs the checks. Tried again when the worker and not the work is the reason. */
async function judge(
  o: BenchOptions,
  c: BenchCase,
  { run, ticket, onto }: Record<"run" | "ticket" | "onto", string>,
  stopping: AbortSignal,
): Promise<NotPassed> {
  const { base, checks } = c;
  const commit = await withTestsOf(o.mirror, { ...c, onto }, o.target.rules.testFiles, run);
  try {
    return await judgeCommit(o, { base, checks }, { run, ticket, commit }, stopping);
  } finally {
    await git(o.mirror, ["update-ref", "-d", judgedRef(run)]).catch((e) =>
      o.log(`${run}: its commit stays in the mirror: ${messageOf(e)}`),
    );
  }
}

async function judgeCommit(
  o: BenchOptions,
  { base, checks }: Pick<BenchCase, "base" | "checks">,
  { run, ticket, commit }: Record<"run" | "ticket" | "commit", string>,
  stopping: AbortSignal,
): Promise<NotPassed> {
  const criteria = checks.map((c, i) => ({ criterion: i + 1, ...c }));
  const tried = (as: string) =>
    again(o, as, stopping, (run) =>
      tryOn(toolsOf(o, base), { run, ticket, commit, criteria }, stopping),
    );
  const found = await tried(run);
  if (found.failed.length > 0 || found.unrun.length === 0) return found;
  // One that could not run gets one more worker, for the first may be why.
  return tried(`${run}-more`);
}

/** No forge has a commit that is judged, and its tests ask for no other tools than the case's base. */
const toolsOf = (o: BenchOptions, base: string): TryOptions => ({
  ...o,
  ofPast: true,
  // Its own bun, which its own tests are written for (prepare.ts).
  // Read at the case's base: the commit judged is the agent's, or the real fix, and either may
  // have changed the pin.
  ...(o.target.past.bun ? { pastBun: o.target.past.bun, pastBunAt: base } : {}),
  // And its own Playwright's browsers, which its browser tests need: read at the base too.
  ...(o.target.past.playwright
    ? { pastPlaywright: o.target.past.playwright, pastBunAt: base }
    : {}),
  toolchain: () => o.toolchain(base),
  target: { ...o.target, browserTests: o.target.rules.browserTests },
});

/** Does it, under a name of its own each time, until it says something. */
async function again<T>(
  o: BenchOptions,
  run: string,
  stopping: AbortSignal,
  act: (run: string) => Promise<T>,
): Promise<T> {
  for (let i = 1; ; i++)
    try {
      return await act(`${run}-${i}`);
    } catch (e) {
      // A bun or browsers the template lacks are there no more the next time: a rebuild mends it.
      if (i >= JUDGE.tries || stopping.aborted || e instanceof MissingFromTemplate) throw e;
      o.log(`${run}: could not be judged, and is again: ${messageOf(e)}`);
      await (o.sleep ?? Bun.sleep)(JUDGE.waitMs);
    }
}

/**
 * The target's code of that time was only ever worked on where `sh` is bash. A
 * worker's is not, and a hook that did not say so ended there before it checked
 * anything, whatever the agent had done.
 */
async function shAsBash(pve: PveClient, worker: Worker): Promise<void> {
  await workerRun(pve, worker, ["ln", "-sfn", "bash", "/usr/bin/sh"], MIN);
  // Where that is not the sh that scripts get, the case or the agent would be blamed for it.
  await workerRun(pve, worker, ["cmp", "/bin/bash", "/bin/sh"], MIN);
}

/** What is checked at this commit: without what came after it, which nobody could pass there. */
async function workAt(o: BenchOptions, base: string): Promise<WorkConfig> {
  const { work } = o.target;
  const later: string[] = [];
  for (const [check, since] of Object.entries(o.checksSince)) {
    const fork = await git(o.mirror, ["merge-base", base, since]);
    if (new TextDecoder().decode(fork).trim() !== since) later.push(check);
  }
  if (later.length > 0) o.log(`${base.slice(0, 10)} is from before ${later.join(", ")}: left out`);
  const then = (checks: string[]) => checks.filter((k) => !later.includes(k));
  return {
    ...work,
    checks: then(work.checks),
    workspaceChecks: Object.fromEntries(
      Object.entries(work.workspaceChecks ?? {}).map(([w, checks]) => [w, then(checks)]),
    ),
  };
}

/** One in each area that a class leaves out, or no ticket would be read. */
const invariantsFor = (classes: Target["classes"]) =>
  new Set(classes.flatMap((k) => k.excludedAreas.map((area) => `${area}.any`)));

/** What the target's hooks and checks have against the real fix, as they would have it against an agent's. */
async function refusalsOf(
  o: BenchOptions,
  { base, fix, title }: BenchCase,
  { run, ticket, workspaces }: { run: string; ticket: string; workspaces: string[] },
  stopping: AbortSignal,
): Promise<string[]> {
  const { target } = o;
  const { pve } = o.workers;
  const message = `${ticket}: ${plain(title, 120)}`;
  const work = await workAt(o, base);
  return again(o, run, stopping, (run) =>
    onWorker(
      toolsOf(o, base),
      { run, ticket, commit: fix, onto: base },
      async (worker) => {
        await shAsBash(pve, worker);
        return tryChange({
          ...{ pve, worker, base, branch: ASIDE_BRANCH, was: null, hooks: target.hooks },
          ...{ work, workspaces },
          ...{ message, author: o.steps.author, beforeCommit: async () => {} },
        });
      },
      stopping,
    ),
  );
}

/**
 * Says why a case is no use: its checks have to fail before the fix and pass
 * with it, and the fix has to get past what stops an agent's work. Null when
 * all of that is so.
 */
export async function proveCase(
  o: BenchOptions,
  c: BenchCase,
  nth: number,
  stopping: AbortSignal,
): Promise<string | null> {
  const { classes } = o.target;
  const read = readTicket(c.description, classes, invariantsFor(classes));
  if ("gaps" in read) return `its ticket could not be taken on:\n${read.gaps.join("\n")}`;
  const { workspaces } = read.spec;
  await o.fetch();
  const ticket = `AB-${nth}`;
  const tried = (what: string, onto: string) =>
    judge(o, c, { run: `ab-${nth}-${what}`, ticket, onto }, stopping);
  const before = await tried("before", c.base);
  // One that cannot run says the fix is missing only when what its file needs is not there:
  // a test that ran too long or broke the run says nothing of the fix.
  const lacking = before.unrun.filter((u) => u.includes(LACKS_WHAT_IT_NEEDS));
  const none = before.failed.length + lacking.length;
  if (none < c.checks.length)
    return `${c.checks.length - none} of its checks pass without the fix, are not there, or cannot run for another reason than what the fix brings`;
  const { failed, gone, unrun } = await tried("after", c.fix);
  const bad = [...failed, ...gone, ...unrun];
  if (bad.length > 0) return `its checks do not pass with the fix:\n${bad.join("\n")}`;
  // All that an agent with the same change is held to, also where the ticket does not say so.
  const its = workspacesOf(classes, await changedIn(o.mirror, c.base, c.fix));
  const all = [...new Set([...workspaces, ...its])];
  const of = { run: `ab-${nth}-gate`, ticket, workspaces: all };
  const refused = await refusalsOf(o, c, of, stopping);
  // Nor would a change be pushed that is too large to be searched for a secret.
  const { unread } = await secretsIn(o.mirror, c.base, c.fix);
  refused.push(...unread);
  return refused.length > 0
    ? `the real fix does not get past the target's hooks and checks:\n${refused.join("\n")}`
    : null;
}

/**
 * Where a run that brought no change stopped, in words that no agent and no
 * ticket wrote, and whether an agent had begun by then: before that it is not
 * the agent's doing.
 */
function whereItStopped(
  store: Store,
  jobId: number,
  /** The control arm has no agent in its plan step: its first is the implementation. */
  plain: boolean,
): { hadAgent: boolean; why: string } {
  const last = store
    .events(jobId)
    .findLast((e) => (STEPS as readonly string[]).includes(e.step) && e.status !== "started");
  if (!last) return { hadAgent: false, why: "no change: it stopped before its first step" };
  const first = STEPS.indexOf(plain ? "implement" : "plan");
  const hadAgent = STEPS.indexOf(last.step as Step) >= first;
  if (last.status !== "failed")
    return { hadAgent, why: `no change: it stopped after the step ${last.step}` };
  const error = String((last.data as { error?: unknown } | null)?.error ?? "");
  const limit = /ran into its limit of ([\w ]+)/.exec(error)?.[1];
  const at = limit ? `, at its limit of ${limit}` : "";
  return { hadAgent, why: `no change: the step ${last.step} failed${at}` };
}

/** A play that says nothing of the agent: the cluster, its provider or the target was the reason. */
export interface NotPlayed {
  notPlayed: string;
  usd: number | null;
  /** Its agent ran, and what came of it could not be judged: kept, and too many make no result. */
  dropped?: true;
}

/**
 * Works the ticket of a case as the factory would, with a second run after one
 * that broke or ran into a limit, and judges the commit that comes of it.
 */
export async function playCase(
  o: BenchOptions,
  name: string,
  c: BenchCase,
  nth: number,
  stopping: AbortSignal,
): Promise<Play | NotPlayed> {
  const { mirror, uploads, tokens, tokenMinutes, protectedBranch, workers, log } = o;
  // A listener that is added after the stop hears nothing of it.
  if (stopping.aborted) return { notPlayed: "it was stopped", usd: 0 };
  let work: WorkConfig;
  try {
    // Before any play of this start the mirror may be empty.
    await o.fetch();
    work = await workAt(o, c.base);
  } catch (e) {
    // No agent was there yet, so it cost nothing.
    return { notPlayed: messageOf(e), usd: 0 };
  }
  const target = { ...o.target, work };
  const { pve } = workers;
  const db = openDb(":memory:");
  const store = new Store(db);
  const key = `AB-${nth}`;
  const headOf = async () => c.base;
  const steps = agentSteps({
    ...{ store, pve, protectedBranch, mirror, tokens, tokenMinutes, uploads, log, target },
    ...o.steps,
    ofPast: true,
    forge: { fetch: o.fetch, headOf },
    tracker: {
      ticket: async () => ({
        ...{ id: key, key, title: c.title, description: c.description, url: "", state: "Todo" },
        ...{ closed: false, labels: [], project: null, gone: false, before: [] },
        ...{ end: null, creator: null, assignee: null },
      }),
      // A past ticket played again: what was said on it is not part of the case.
      notes: async () => ({ notes: [], withheld: 0, older: false }),
    },
    invariants: async () => invariantsFor(target.classes),
    classes: { [c.class]: [name] },
    profiles: { [name]: o.profile },
  });
  const { forge, sent } = playedForge(headOf, protectedBranch);
  /** Whether the run ended by something that is neither the agent's nor the ticket's doing. */
  let isHosts = false;
  const noting =
    <A, R>(act: (of: A) => Promise<R>) =>
    (of: A): Promise<R> =>
      act(of).catch((e) => {
        // A CLI that never got going says nothing of what its agent can do.
        isHosts = !(e instanceof NeedsPerson || (e instanceof AgentFailed && !e.isUnexplained));
        throw e;
      });
  const runner = new Runner({
    ...{ store, protectedBranch, tokens, uploads, log, workers, forge },
    stopped: () => new Set(),
    changedBy: async () => [],
    labelsOf: () => [],
    agent: {
      ...steps,
      workspace: async (of) => {
        const is = await steps.workspace(of);
        await shAsBash(pve, of.worker);
        await seal(pve, of.worker, { main: protectedBranch, base: c.base, fix: c.fix });
        return is;
      },
      plan: noting(steps.plan),
      implement: noting(steps.implement),
      review: noting(steps.review),
      verify: noting(steps.verify),
      commit: noting(steps.commit),
      handback: noting(steps.handback),
      guard: noting(steps.guard),
    },
    toolchain: () => o.toolchain(c.base),
    treeOf: (commit) => treeOf(mirror, commit),
    dropRun: (run) => dropRun(mirror, run),
    hooks: target.hooks,
    rebuild: async (why) => log(`a rebuild was asked for: ${why}`),
    classes: { [c.class]: [name] },
    profiles: { [name]: { ...o.profile, concurrency: 1 } },
    credential: o.credential,
    ...{ owner: "benchmark", maxJobs: 1, leaseMs: o.leaseMs },
  });
  const stop = () => void runner.stop();
  stopping.addEventListener("abort", stop, { once: true });
  let overCap = false;
  let watch: ReturnType<typeof setInterval> | undefined;
  try {
    store.enqueue({ ticket: key, target: target.name, class: c.class });
    const jobId = store.newest(key)?.id as number;
    const job = () => store.job(jobId) as NonNullable<ReturnType<Store["job"]>>;
    const began = Date.now();
    const usd = () => {
      const its = store.used(0).find((u) => u.profile === name);
      // No call, no cost: it waited, or broke before its agent began.
      if (!its) return 0;
      // With a call that names none it is not known, but it is no less than the rest has cost.
      return its.uncosted === 0 || (its.costUsd ?? 0) > o.capUsd ? its.costUsd : null;
    };
    // A call is written once its CLI ran: a run with none was no try of the agent's.
    const agentRuns = () =>
      new Set(store.events(jobId).flatMap((e) => (e.step === "agent" ? [e.run_id] : []))).size;
    // A call's cost is known when it ends: past the cap the play is stopped before the next. A
    // CLI that names no price cannot be held to it; its calls end at their minutes, and the
    // play is booked at play_usd (runbook, What it costs).
    watch = setInterval(() => {
      const spent = store.used(0).find((u) => u.profile === name)?.costUsd ?? 0;
      if (spent > o.capUsd && !overCap) {
        overCap = true;
        // Its transcript says what the money went on.
        runner
          .stop({ keepTranscripts: true })
          .catch((e) => o.log(`the play could not be stopped: ${messageOf(e)}`));
      }
    }, o.watchMs ?? 15_000);
    /** Where a run before the last stopped by its agent's doing: the last one's worker may have broken after. */
    let agentFailed: string | null = null;
    while (job().state === "queued") {
      const going = runner.take();
      // It would wait: for its provider, the cluster or a template.
      if (!going) return { notPlayed: job().reason ?? "no run could start", usd: usd() };
      isHosts = false;
      await going;
      if (overCap) break;
      // A later run whose agent got further says nothing more of the one before.
      const events = store.events(jobId);
      // The job's own events, such as its state, are of no run.
      const lastRun = events.findLast((e) => e.run_id)?.run_id;
      const firstAgent = STEPS.indexOf(o.steps.plain === true ? "implement" : "plan");
      const isOn = (e: (typeof events)[number]) =>
        e.run_id === lastRun && e.status === "done" && STEPS.indexOf(e.step as Step) >= firstAgent;
      if (events.some(isOn)) agentFailed = null;
      const stopped = whereItStopped(store, jobId, o.steps.plain === true);
      if (job().state === "queued" && stopped.hadAgent && !isHosts) agentFailed = stopped.why;
    }
    // What the runner wrote for each call, an AgentCalled.
    const calls = () =>
      store
        .events(jobId)
        .flatMap((e) => (e.step === "agent" && e.data ? [e.data as unknown as CallUse] : []));
    const play = () => ({
      // The runs its agent began in: one the cluster turned away first is no try of the agent's.
      ...{ case: c.id, was: versionOf(c), runs: agentRuns(), usd: usd() },
      minutes: Math.round((Date.now() - began) / MIN),
      phases: phasesOf(calls()),
    });
    if (overCap) {
      return {
        ...play(),
        solved: false,
        why: `it cost more than ${o.capUsd} USD, so it was stopped`,
        at: new Date().toISOString(),
      };
    }
    const ended = (why: string | null): Play => ({
      ...play(),
      ...{ solved: why === null, why, at: new Date().toISOString() },
    });
    if (stopping.aborted) return { notPlayed: "it was stopped", usd: usd() };
    if (job().state !== "full_ci" || !sent.pushed) {
      // A reason may run to several lines (an agent's own words, folded problems): its first says it.
      const said = job().reason?.split("\n")[0];
      log(`${key}: ${c.id}: ${said}`);
      const { hadAgent, why } = whereItStopped(store, jobId, o.steps.plain === true);
      if (hadAgent && !isHosts) return ended(why);
      // An agent that had failed before is not let off by the worker that broke after it.
      if (agentFailed !== null) return ended(agentFailed);
      // Kept whole: the store is in memory, so the result is all that holds why after the case.
      return { notPlayed: [why, job().reason ?? []].flat().join(": "), usd: usd() };
    }
    const of = { run: `ab-${nth}-judge`, ticket: key, onto: sent.pushed.commit };
    let found: NotPassed;
    try {
      found = await judge(o, c, of, stopping);
    } catch (e) {
      // The cluster may be why, so it says nothing of the agent: play.ts counts it as dropped,
      // and a result with too many of those is no result.
      return {
        ...{ notPlayed: `what came of it could not be judged: ${messageOf(e)}`, usd: usd() },
        dropped: true,
      };
    }
    for (const b of Object.values(found).flat()) log(`${key}: ${c.id}: ${b}`);
    const names = (bad: string[]) => {
      const isOn = (i: number) => bad.some((b) => b.startsWith(`The test of criterion ${i + 1},`));
      return c.checks.flatMap((k, i) => (isOn(i) ? [k.name] : [])).join("; ");
    };
    const { failed, gone, unrun } = found;
    const says = [
      ...(failed.length + gone.length > 0 ? [`does not pass: ${names([...failed, ...gone])}`] : []),
      // In two workers, and with the real fix it runs: so it is most likely the change.
      ...(unrun.length > 0 ? [`cannot be run with it: ${names(unrun)}`] : []),
    ];
    return ended(says.length > 0 ? says.join(", ") : null);
  } finally {
    clearInterval(watch);
    stopping.removeEventListener("abort", stop);
    db.close();
  }
}
