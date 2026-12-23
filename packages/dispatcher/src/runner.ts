/**
 * Takes a job and works it (build-spec P3.6, architecture section 4): one run
 * in one VM, step by step, each recorded before it starts and after it ends.
 *
 * Up to the hand-back the work is in the VM, so a run that ends there is lost
 * and the job gets another. From the hand-back on it is here: the run stays
 * open until its pull request stands, however often that has to be tried.
 *
 * What a run ends with says whose fault it was. Only the ticket's own counts
 * against it: a full cluster, an old template or a forge that is down costs
 * time and never blocks a ticket.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResult } from "@agent-factory/adapters";
import { type CallOptions, NotStarted, UpstreamFailed } from "./agent-call";
import { whatIsAsked } from "./asked";
import { CommitGone } from "./changes";
import {
  CREDENTIAL_FILE,
  type Credential,
  checkCredential,
  giveCredential,
  REVIEWER_FILE,
  takeReviewers,
} from "./credential";
import { askedIn, blockedBy, proposedText } from "./decisions";
import { AGENT_BRANCH, ForgeError, PullGone, type PullRequest } from "./forge";
import { recordingHere } from "./handback";
import { assertHooks, changesAtCommit, type HookState, type HooksConfig, readHooks } from "./hooks";
import { DAY, dayOf, isAlike, type Likeness, type Profile, startOfDay } from "./profiles";
import type { CodeForge } from "./providers";
import { GuestAgentFault, WorkerOutOfMemory } from "./proxmox/api";
import { isCommit, type ToolchainWant } from "./proxmox/template-plan";
import {
  memoryKills,
  NoRoom,
  NoTemplate,
  type StartOptions,
  startWorker,
  stopWorker,
  WORKER_NAME_PREFIX,
  type Worker,
} from "./proxmox/workers";
import { type Attached, missingReviews, type Review } from "./review";
import { dataHoldsSecret, redact } from "./secrets";
import {
  CI_AGAIN,
  CI_BLOCKED_AGAIN,
  CI_JUDGES_AGAIN,
  type Data,
  DONE,
  DRIFT,
  FAILED,
  GUEST,
  type Job,
  type Lease,
  LeaseLost,
  NOT_OURS,
  PULL_CLOSED,
  PULL_GONE,
  type Run,
  STEPS,
  type Step,
  type Store,
} from "./store";
import { checkToolchain, ToolchainDrift, WorkerBootDrift } from "./toolchain";
import { TrackerError } from "./tracker";
import type { UploadTokens } from "./upload";

/** Where a run starts from. */
interface Begin extends Data {
  branch: string;
  /** The commit its work builds on. */
  base: string;
  /** What the branch is at on the forge; null when there is none yet. */
  was: string | null;
  /** The open pull request it carries on in. */
  pull: number | null;
  /** Whether that pull request is still a draft. */
  draft?: boolean;
}

/** What the agent's work came to, with its commit in the dispatcher's mirror. */
export interface HandedBack extends Data {
  commit: string;
  /** The pull request's, if it has none yet. */
  title: string;
  body: string;
  /** What browsers recorded, for the pull request. Their files are among the run's uploads. */
  attached?: Attached[];
}
type Handed = Begin & HandedBack;

/** What every step of a run is given. */
export interface RunContext extends Begin {
  job: Job;
  run: Run;
  /** What a follow-up is for, when more is known of it than the job's reason. */
  brief?: string | null;
  /** Aborted when the run has to stop: its VM goes next. */
  signal: AbortSignal;
}
interface InVm extends RunContext {
  worker: Worker;
  /**
   * Ends the worker's processes and throws unless its git hooks are as they
   * were. Done before the commit step; a step that lets the agent fix something
   * and commits again calls it before that commit too.
   */
  beforeCommit: () => Promise<void>;
  /** Keeps what a call of the agent used, and pauses its profile once that is enough for the day. */
  called: CallOptions["called"];
  /**
   * Does a reviewer's part on another profile of the class when one is free,
   * and on the run's own when none is (decision D13). When that other one fails
   * the part is done again on the next, so it must leave nothing behind.
   */
  reviewAs: <T>(act: (as: ReviewerProfile) => Promise<T>) => Promise<T>;
}

/** Whose credential a reviewer's calls are made with, and what is told how they went. */
export interface ReviewerProfile {
  profile: string;
  credentialFile: string;
  called: CallOptions["called"];
}

/** A profile that is lent to something that is no run. */
export interface Lent {
  profile: string;
  credential: Credential;
  called: CallOptions["called"];
}

const IN_VM = ["workspace", "plan", "implement", "review", "verify", "commit"] as const;

/**
 * The agent's side of a run. What a step returns is kept with it, so it must
 * hold no secret. What the agent asks of a person is in its `decisions`
 * (decisions.ts): a blocking one ends the run after that step.
 */
export interface AgentSteps
  extends Record<(typeof IN_VM)[number], (c: InVm) => Promise<Data | undefined>> {
  context(c: RunContext): Promise<Data | undefined>;
  /** Without both passes of every reviewer and each criterion met in what it returns, nothing is pushed. */
  review(c: InVm): Promise<Review>;
  handback(c: InVm): Promise<HandedBack>;
  /** Keeps what its agents were told and printed, for people. Asked once the workspace is ready for them, however the run ends. */
  transcript(c: InVm): Promise<void>;
  /** Judges the commit that came back, out of the agent's reach; NeedsPerson when it must not be pushed. */
  guard(c: RunContext & HandedBack): Promise<Data | undefined>;
}

/** A person has to change something before another run can go better; the message tells them what. */
export class NeedsPerson extends Error {
  /** All of what the message had to cut to fit on a ticket: the dispatcher's log keeps it. */
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** The dispatcher is going down. */
class Stopping extends Error {
  /** Whether a run stays for its transcript, which its VM would take along. */
  readonly keepsTranscript: boolean;
  constructor(message: string, keepsTranscript: boolean) {
    super(message);
    this.keepsTranscript = keepsTranscript;
  }
}
/** Whether a run that ended by this still hands over its transcript. */
const waitsFor = (why: unknown) =>
  why instanceof Stopping ? why.keepsTranscript : !(why instanceof LeaseLost);
/** A profile's credential cannot be read or used. No ticket can help that. */
export class NoCredential extends Error {}
/** The credential is right, but its VM did not take it. Nor can it help that. */
class NotGiven extends Error {}
/** The job's pull request is merged, closed or gone (null), so there is nothing left to do. */
class PullOver extends Error {
  readonly merged: boolean;
  constructor(pr: PullRequest | null) {
    super(pr ? PULL_CLOSED : PULL_GONE);
    this.merged = pr?.merged ?? false;
  }
}
/*
 * These three come up when the state file is older than what it is about, as
 * after a restore (runbook dispatcher-host.md).
 */
/** The ticket has a pull request that was opened after the last one known here. */
class PullFound extends Error {
  constructor(readonly pr: PullRequest) {
    super(`${pr.url} was opened after the last pull request known here`);
  }
}
/** The branch is past the commit that the follow-up was for. */
class HeadMoved extends Error {
  constructor(red: string, head: string) {
    super(`CI was red for ${red} and the branch is at ${head} by now, so CI is asked about that`);
  }
}
/**
 * A repair of red CI whose agent changed nothing: it found nothing in the pull request that
 * makes CI red. The job goes back to its CI, which follow.ts runs again, once, at `head`.
 */
export class RedNotOurs extends Error {
  /** What the agent said at the end, in its own words: why it changed nothing, as it tells it. */
  said?: string;
  constructor(readonly head: string) {
    super("The agent repairing red CI changed nothing in this pull request.");
  }
}
/** Another go on a pull request that CI blocked: the job follows its CI again, with no agent. */
class CiAgain extends Error {
  constructor(readonly pr: PullRequest) {
    super(
      `${CI_JUDGES_AGAIN} ${pr.url} was stopped by CI at commit ${pr.head.slice(0, 10)}, and nothing has been pushed to it since, so no agent was sent this time. If CI stops it the same way again, the next attempt will send an agent to fix what CI reports.`,
    );
  }
}
/** The commit that was handed back is not on this host. */
class WorkGone extends Error {}

export interface RunnerOptions {
  store: Store;
  forge: Pick<
    CodeForge,
    | "pull"
    | "headOf"
    | "newestOf"
    | "reviews"
    | "threads"
    | "push"
    | "open"
    | "attach"
    | "label"
    | "promote"
  >;
  agent: AgentSteps;
  protectedBranch: string;
  /** What the target needs at a commit. Without an answer it throws a ForgeError with `later`. */
  toolchain: (commit: string) => Promise<ToolchainWant>;
  /** Git's id of all the files of a commit in the mirror. */
  treeOf: (commit: string) => Promise<string>;
  /** The target's hooks, which the agent may not change. */
  hooks: HooksConfig;
  /** Asks for new templates; asking twice builds them once. */
  rebuild: (why: string) => Promise<void>;
  workers: Omit<StartOptions, "runId" | "ticket" | "log">;
  tokens: Pick<UploadTokens, "revoke">;
  /** Where a run's files are, those for its worker and its uploads, in a folder of its own. */
  uploads: string;
  /** Lets go of a run's commits in the mirror. A run without that folder has none there. */
  dropRun: (runId: string) => Promise<void>;
  /** Each class of ticket with the profiles it may use, in their order; those alike share the work. */
  classes: Readonly<Record<string, readonly string[]>>;
  /** The files that a pull request changes with this commit on top: all of it, not this run's part. */
  changedBy: (commit: string) => Promise<readonly string[]>;
  /** The labels of a pull request with these files: its class's, and such as ask Design to look. */
  labelsOf: (cls: string, changed: readonly string[]) => readonly string[];
  /** Those of which people rewrote too much: no new run of them starts. */
  stopped: () => Pick<ReadonlySet<string>, "has">;
  profiles: Readonly<
    Record<string, Likeness & Pick<Profile, "concurrency" | "coolOffMs" | "callUsd" | "dailyUsd">>
  >;
  /** What the agent of a run with this profile signs in with. Read anew for each run. */
  credential: (profile: string) => Promise<Credential>;
  /** Names this dispatcher in what it claims. */
  owner: string;
  maxJobs: number;
  leaseMs: number;
  now?: () => number;
  log: (msg: string) => void;
}

const MIN = 60_000;
/** A day longer than any subscription's window. A later end is no date to believe. */
const MAX_PAUSE = 8 * DAY;
/** Runs in a row that may fail through the ticket's own work. */
const MAX_FAILED = 2;
/** How often a job may wait for a new template in a row before a person has to look. */
const MAX_DRIFTS = 4;
/**
 * Runs in a row whose guest agent lost the command: tried again apart from the
 * runs that failed, as the fault is the guest's, not the work's (a ticket lost
 * finished work twice that way on 2026-12-20). The third in a row goes to a
 * person: the guest keeps losing them, or what runs there kills its agent.
 */
const MAX_GUESTS = 3;

/** A guest agent fault, also inside the error of a step that put its own words around it. */
const guestFault = (e: unknown): boolean => faultOf(e) !== null;
/** Which of the two the worker's faults it was, if either: they are tried again alike. */
const faultOf = (e: unknown): "guest" | "memory" | null => {
  for (let x = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    if (x instanceof GuestAgentFault) return "guest";
    if (x instanceof WorkerOutOfMemory) return "memory";
  }
  return null;
};
const WAIT = { noRoom: 5 * MIN, infra: 10 * MIN, drift: 60 * MIN };
/** For what runs while nothing else can end it. */
const LIMIT = { guard: 10 * MIN, rebuild: MIN, credential: MIN, transcript: 3 * MIN };
/** From here on a run has cost tokens, so it is never repeated without counting. */
const COSTLY: readonly Step[] = ["plan", "implement", "review", "verify", "commit", "handback"];

/** What new work is held back for while the forge or the tracker refuses the factory a step. */
const ACCESS = "access";

type End = Parameters<Store["release"]>[1];
interface Going {
  stop: AbortController;
  done: Promise<void>;
}

export class Runner {
  private readonly now: () => number;
  private readonly going = new Set<Going>();
  private stopping = false;
  /** What each profile is used for beside its own runs: reviewers of others' runs, and proposals. */
  private readonly lent = new Map<string, number>();

  constructor(private readonly o: RunnerOptions) {
    this.now = o.now ?? Date.now;
    for (const [name, profiles] of Object.entries(o.classes)) {
      if (profiles.length === 0) throw new Error(`class ${name} has no profile to run with`);
      for (const p of profiles)
        if (!((o.profiles[p]?.concurrency ?? 0) >= 1))
          throw new Error(`class ${name} uses profile ${p}, which has no runs to give`);
    }
    if (Object.keys(o.profiles).length > 1) for (const line of this.pools()) o.log(line);
  }

  private profile(name: string): RunnerOptions["profiles"][string] {
    const p = this.o.profiles[name];
    if (!p) throw new Error(`there is no profile ${name} any more`);
    return p;
  }

  /** How many runs a profile may have beside what it is lent to. */
  private roomOf(name: string): number {
    return this.profile(name).concurrency - (this.lent.get(name) ?? 0);
  }

  /** Counts the profile as used by one more, until what this returns is called. */
  private occupy(name: string): () => void {
    const add = (n: number) => this.lent.set(name, (this.lent.get(name) ?? 0) + n);
    add(1);
    return () => void add(-1);
  }

  /**
   * The profiles in the order to try them. Accounts that are alike stand together where the first
   * of them stood: the one with the least to do for its size first, and of equals the one that was
   * used the least for its size in the last day. So their limits last longer.
   */
  private inOrder(names: readonly string[]): string[] {
    const { store } = this.o;
    const size = (p: string) => this.profile(p).concurrency;
    const load = (p: string) => (store.using(p) + (this.lent.get(p) ?? 0)) / size(p);
    // Read only when it decides: that is among several accounts, and not on every turn of the loop.
    let day: ReturnType<Store["used"]> | undefined;
    const used = (p: string) => {
      day ??= store.used(this.now() - DAY);
      return (day.find((u) => u.profile === p)?.calls ?? 0) / size(p);
    };
    const order: string[] = [];
    let left = [...new Set(names)];
    while (left[0] !== undefined) {
      const first = this.profile(left[0]);
      const alike = left.filter((p) => isAlike(first, this.profile(p)));
      left = left.filter((p) => !alike.includes(p));
      order.push(...alike.sort((a, b) => load(a) - load(b) || used(a) - used(b)));
    }
    return order;
  }

  /** Who shares the work of which classes, for the log: one left out by a slip is to be seen there. */
  private pools(): string[] {
    const by = new Map<string, string[]>();
    for (const [cls, names] of Object.entries(this.o.classes)) {
      const first = names.filter(
        (p, i) => !names.slice(0, i).some((q) => isAlike(this.profile(q), this.profile(p))),
      );
      const pools = first.map((q) =>
        names.filter((p) => isAlike(this.profile(q), this.profile(p))).join(" + "),
      );
      const text = pools.join(", then ");
      by.set(text, [...(by.get(text) ?? []), cls]);
    }
    const used = new Set(Object.values(this.o.classes).flat());
    const idle = Object.keys(this.o.profiles).filter((p) => !used.has(p));
    return [
      ...[...by].map(([text, classes]) => `${classes.join(", ")}: work goes to ${text}`),
      ...(idle.length > 0 ? [`in no class, so without work: ${idle.join(", ")}`] : []),
    ];
  }

  /** The profile that the next work of these goes to; undefined when none is free. */
  private freeOf(names: readonly string[]): string | undefined {
    return this.inOrder(names).find((p) => this.isFree(p));
  }

  /**
   * Does something that is no run on a profile that is free, as one of the runs
   * it may have. Null when none is free. `of` names the VM and the job that what
   * it costs is kept with.
   */
  lend<T>(of: Pick<Run, "id" | "job_id">, act: (as: Lent) => Promise<T>): Promise<T> | null {
    const profile = this.freeOf(Object.values(this.o.classes).flat());
    if (this.stopping || !profile) return null;
    const leave = this.occupy(profile);
    return this.credential(profile)
      .then((credential) => act({ profile, credential, called: this.teller(of, profile) }))
      .catch((e) => {
        if (e instanceof UpstreamFailed) this.pauseFailed(profile, e);
        else if (e instanceof NoCredential) this.badCredential(profile, e);
        throw e;
      })
      .finally(leave);
  }

  private isFree(name: string): boolean {
    const { store } = this.o;
    return !store.isPaused(name) && store.using(name) < this.roomOf(name);
  }

  /**
   * Tries again what a run has paused new work for, and blocks the jobs that no
   * run can ever be started for. For a poll.
   */
  async check(): Promise<void> {
    const { store, classes, log } = this.o;
    const acts: Record<string, (reason: string, at: number) => Promise<unknown>> = {
      target: () => this.mainPins(),
      template: (reason) => this.askRebuild(reason),
      // No release makes this one any more, but the state file may have it from one that did.
      credential: async () => {},
      // Each run that is refused says so again. When none has for a while, there is none left.
      [ACCESS]: async (_, at) => {
        if (this.now() - at < 2 * WAIT.infra) throw new Error("not long enough ago");
      },
    };
    for (const { source, reason, at } of store.pauses()) {
      const act = acts[source];
      if (!act) continue;
      try {
        await act(reason, at);
        // A run may have paused it again meanwhile, for what this has not seen.
        if (store.resume(source, at + 1)) log(`${source}: back, new work goes on`);
      } catch (e) {
        // The others go on saying what they were made for.
        if (source === "target") store.pause(source, messageOf(e));
      }
    }
    for (const { profile, credential } of store.pausedProfiles()) {
      if (!credential) continue;
      try {
        // One that the config has no more needs none.
        if (this.o.profiles[profile]) await this.credential(profile);
        if (store.goodCredential(profile))
          log(`profile ${profile}: its credential is no trouble now`);
      } catch (e) {
        this.badCredential(profile, e);
      }
    }
    for (const j of store.open()) {
      const needsRun = j.state === "queued" || j.state === "follow_up";
      if (needsRun && !Object.hasOwn(classes, j.class) && !store.isUnderway(j.id))
        store.move(j.id, j.state, "blocked", `No run is set up for the ticket class ${j.class}.`);
    }
  }

  /** Takes the next job there is room for and works it; null when there is none. */
  take(): Promise<void> | null {
    const { store, classes, owner, leaseMs, maxJobs } = this.o;
    if (this.stopping) return null;
    const free = (c: string) => this.freeOf(classes[c] ?? []);
    const stopped = this.o.stopped();
    const open = Object.keys(classes).filter((c) => !stopped.has(c) && free(c));
    const l = store.claim({ owner, leaseMs, limit: maxJobs, classes: open });
    if (!l) return null;
    const stop = new AbortController();
    const mine: Going = { stop, done: Promise.resolve() };
    this.going.add(mine);
    // It starts its run before it waits for anything, so nothing else takes the profile first.
    mine.done = this.work(l, stop, () => free(l.job.class) as string)
      .catch((e) => this.o.log(`${l.job.ticket}: job ${l.job.id}: ${(e as Error).stack ?? e}`))
      .finally(() => this.going.delete(mine));
    return mine.done;
  }

  /**
   * Ends every run where it can be carried on or done again, and takes no more. A transcript can
   * take minutes, which a host that goes down does not have: only who asks for them waits, or who
   * comes when a run was stopped already and its transcript is on its way (LIMIT.transcript).
   */
  async stop({ keepTranscripts = false } = {}): Promise<void> {
    this.stopping = true;
    const why = new Stopping("the dispatcher was stopped", keepTranscripts);
    for (const g of this.going) g.stop.abort(why);
    await Promise.all([...this.going].map((g) => g.done));
  }

  /** Removes what a run left here, once it has ended. */
  async tidy(runId: string): Promise<void> {
    const { store, tokens, uploads, dropRun } = this.o;
    // The second is for what is no run of its job: a check on staging, and a proposal.
    if (store.run(runId)?.ended_at === null || store.runState(runId) === "running") return;
    tokens.revoke(runId);
    const folder = join(uploads, runId);
    if (!existsSync(folder)) return;
    // The folder goes last: while it is there, a start of the dispatcher comes here again.
    await dropRun(runId);
    await rm(folder, { recursive: true, force: true });
  }

  private async work(l: Lease, stop: AbortController, profile: () => string): Promise<void> {
    const { store, leaseMs, log } = this.o;
    const { job, resume } = l;
    const start = () => {
      const p = profile();
      const id = `${job.ticket.toLowerCase()}-${job.id}-${job.runs + 1}`;
      return store.startRun(l, id, p, this.roomOf(p));
    };
    const run = resume?.run ?? start();
    const beat = setInterval(() => {
      try {
        store.renew(l, leaseMs);
      } catch (e) {
        // Any other error may pass before the lease runs out.
        if (e instanceof LeaseLost) stop.abort(e);
        else log(`${run.id}: the lease could not be renewed: ${messageOf(e)}`);
      }
    }, leaseMs / 3);
    log(`${run.id}: ${resume ? `carried on from ${resume.from ?? "its end"}` : run.phase}`);
    try {
      const end = await this.steps(l, run, stop);
      store.release(l, end);
      const { state, reason } = end;
      log(`${run.id}: the job is ${state}${reason ? `, ${reason.split("\n")[0]}` : ""}`);
    } catch (e) {
      if (!(e instanceof LeaseLost)) throw e;
      log(`${run.id}: stopped, for the job is not this run's any more`);
    } finally {
      clearInterval(beat);
      // The sweep comes for it again. Thrown here, it would hide what the run itself met.
      await this.tidy(run.id).catch((e) =>
        log(`${run.id}: what it left is still there: ${messageOf(e)}`),
      );
    }
  }

  /** Does the steps that are left, and says how the job stands after them. */
  private async steps(l: Lease, run: Run, stop: AbortController): Promise<End> {
    let handed: Handed;
    try {
      handed = l.resume
        ? await this.handedBack(l, run, l.resume.from)
        : await this.inVm(l, run, stop);
    } catch (e) {
      if (e instanceof LeaseLost) throw e;
      if (e instanceof HeadMoved) {
        this.o.log(`${run.id}: ${e.message}`);
        return { state: "full_ci", run: { result: "moved" } };
      }
      if (e instanceof RedNotOurs) {
        // Kept, so that follow.ts runs CI again once for this commit instead of sending an agent.
        this.o.log(`${run.id}: ${e.message}`);
        this.o.store.effect(l, NOT_OURS, "done", {
          commit: e.head,
          ...(e.said ? { said: e.said } : {}),
        });
        return { state: "full_ci", reason: e.message, run: { result: "moved" } };
      }
      if (e instanceof CiAgain) {
        // Kept, so that the next go on this commit is an agent's; the reason tells the ticket.
        this.o.log(`${run.id}: ${e.message}`);
        this.o.store.inherits(l, e.pr.number);
        this.o.store.effect(l, CI_AGAIN, "done", { head: e.pr.head });
        return { state: "full_ci", reason: e.message, run: { result: "moved" } };
      }
      if (!(e instanceof PullFound)) return this.endOfLost(l, run, e);
      return this.takeOver(l, run, e).catch((why) => {
        if (why instanceof LeaseLost) throw why;
        return this.endOfLost(l, run, why);
      });
    }
    // Another process gave them to its agents, whose work may quote them. This one has to know them too.
    if (l.resume)
      for (const p of new Set([run.profile, ...(this.o.classes[l.job.class] ?? [])]))
        await this.credential(p).catch((e) => this.o.log(`${run.id}: ${messageOf(e)}`));
    try {
      await this.publish(l, run, handed, l.resume ? l.resume.from : "destroy", stop.signal);
      if (this.o.store.resume(ACCESS)) this.o.log(`${ACCESS}: back, new work goes on`);
      return { state: "full_ci", run: { result: DONE } };
    } catch (thrown) {
      // Stopped, it goes on later, and whatever else went wrong then shows again.
      const e = stop.signal.aborted ? stop.signal.reason : thrown;
      if (e instanceof LeaseLost) throw e;
      return this.endOfOpen(l, e instanceof PullGone ? new PullOver(null) : e);
    }
  }

  private async mainHead(): Promise<string> {
    const { forge, protectedBranch } = this.o;
    const head = await forge.headOf(protectedBranch);
    if (!head) throw new Error(`there is no branch ${protectedBranch}`);
    return head;
  }

  private async mainPins(): Promise<ToolchainWant> {
    return this.o.toolchain(await this.mainHead());
  }

  private async credential(profile: string): Promise<Credential> {
    const read = (p: string) =>
      until(async () => this.o.credential(p), new AbortController().signal, LIMIT.credential);
    try {
      const own = checkCredential(await read(profile));
      // One that cannot be read, or hangs, is that profile's trouble, and it says so itself.
      const others = await Promise.all(
        this.alikeBefore(profile).map(async (p) => [p, await read(p).catch(() => null)] as const),
      );
      const twin = others.find(([, its]) => its?.value === own.value)?.[0];
      if (twin) throw new Error(`it is that of ${twin} too, and one account would count as two`);
      return own;
    } catch (e) {
      throw new NoCredential(`The credential of ${profile} cannot be used: ${messageOf(e)}`);
    }
  }

  /** The profiles at work that are like this one and stand before it. */
  private alikeBefore(profile: string): string[] {
    const used = new Set(Object.values(this.o.classes).flat());
    const names = Object.keys(this.o.profiles);
    return names
      .slice(0, names.indexOf(profile))
      .filter((p) => used.has(p) && isAlike(this.profile(p), this.profile(profile)));
  }

  private askRebuild(why: string): Promise<void> {
    return until(() => this.o.rebuild(why), new AbortController().signal, LIMIT.rebuild);
  }

  /** What the run needs of its template. A branch of its own may ask for what no template will have. */
  private async pins(b: Begin): Promise<ToolchainWant> {
    try {
      return await this.o.toolchain(b.base);
    } catch (e) {
      if (b.was === null) throw e;
      // No answer, or none for the factory, says nothing about the branch.
      if (e instanceof ForgeError && (e.later || e.refused)) throw e;
      // If those of the protected branch cannot be read either, it is not this branch.
      await this.mainPins();
      throw new NeedsPerson(
        `The toolchain pins on \`${b.branch}\` cannot be read: ${messageOf(e)}`,
      );
    }
  }

  private async handedBack(l: Lease, run: Run, from: Step | null): Promise<Handed> {
    const back = this.o.store
      .events(l.job.id)
      .findLast((e) => e.run_id === run.id && e.step === "handback" && e.status === "done");
    if (!back?.data) throw new Error(`${run.id} has no hand-back to carry on from`);
    const handed = back.data as Handed;
    // Once it is pushed, the forge has it.
    if (from !== null && STEPS.indexOf(from) <= STEPS.indexOf("push"))
      await this.o.treeOf(handed.commit).catch((e) => {
        const why = `what was handed back cannot be read here: ${messageOf(e)}`;
        this.o.log(`${run.id}: ${why}`);
        // With any other trouble it may well be there, and the step that needs it says so if not.
        if (e instanceof CommitGone) throw new WorkGone(why);
      });
    return handed;
  }

  /**
   * Goes on with a pull request that a run opened which this state has lost. Its
   * commit was reviewed and guarded before it was pushed, so what may be missing
   * is the promotion. The job knows it only after that: until then it is found again.
   */
  private async takeOver(l: Lease, run: Run, { pr, message }: PullFound): Promise<End> {
    const { store, forge, log } = this.o;
    log(`${run.id}: ${message}, so the job goes on with that`);
    // Also one that is closed: the factory may have done that, to open it again.
    const isReady = await forge.promote(pr.number);
    const now = isReady ? pr : await forge.pull(pr.number);
    if (!isReady && now.open)
      throw new ForgeError(`PR ${pr.number} was closed and opened again just now`, SOON);
    store.inherits(l, pr.number);
    return isReady ? { state: "full_ci", run: { result: "took_over" } } : over(new PullOver(now));
  }

  /** What the kernel killed for memory in the run's worker, logged before the VM takes it along. */
  private async sayMemoryKills(run: Run, w: Worker): Promise<void> {
    const said = await memoryKills(this.o.workers.pve, w);
    if (said) this.o.log(`${run.id}: the kernel killed for memory in its worker:\n${said}`);
  }

  /** The steps whose work goes with the VM, up to the hand-back. If one fails, the VM is destroyed. */
  private async inVm(l: Lease, run: Run, stop: AbortController): Promise<Handed> {
    const { store, agent, workers, tokens, protectedBranch, log } = this.o;
    const { job } = l;
    const { signal } = stop;
    const { maxRunMinutes } = workers.cfg;
    // The janitor takes a VM of that age for a forgotten one, and the transcript comes first.
    const minutes = maxRunMinutes - 1 - LIMIT.transcript / MIN;
    const limit = setTimeout(
      () => stop.abort(new Error(`the run took longer than ${minutes} minutes`)),
      minutes * MIN,
    );
    let worker: Worker | undefined;
    let agents: InVm | undefined;
    /** The VM takes it along. The run ends as it would have without it. */
    const keepTranscript = async () => {
      const c = agents;
      if (!c) return;
      // A run that took too long has one too. A stop can also come while it is on its way.
      const left = new AbortController();
      const leave = () => {
        if (!waitsFor(signal.reason)) left.abort(signal.reason);
      };
      if (!signal.aborted) signal.addEventListener("abort", leave, { once: true });
      await until(() => agent.transcript(c), left.signal, LIMIT.transcript)
        .catch((e) => log(`${run.id}: its transcript is lost: ${messageOf(e)}`))
        .finally(() => signal.removeEventListener("abort", leave));
    };
    const step = <T extends Data | undefined>(name: Step, act: () => Promise<T>) =>
      this.step(l, run, name, () => until(act, signal));
    const destroy = async (w: Worker) => {
      // Not while the dispatcher stops, which waits for the VM to go; a run out of its time,
      // the likeliest to have filled its memory, is still told.
      if (signal.reason instanceof Stopping)
        log(`${run.id}: what its worker killed for memory is not read, as the dispatcher stops`);
      else await this.sayMemoryKills(run, w);
      await stopWorker(workers.pve, w).catch((e) => log(`${run.id}: ${leftBehind(e)}`));
    };
    try {
      const begin = await until(() => this.begin(job), signal);
      if (begin.pull !== null) store.inherits(l, begin.pull);
      // Before the clone: what cannot be read now would cost one for nothing.
      const want = await until(() => this.pins(begin), signal);
      const credential = await until(() => this.credential(run.profile), signal);
      const brief = await until(() => this.brief(job, begin.pull, begin.base), signal);
      const c: RunContext = { job, run, brief, signal, ...begin };
      await step("context", () => agent.context(c));
      const vm = await step("clone", async () => {
        const w = await startWorker({ ...workers, runId: run.id, ticket: job.ticket, log });
        // It took minutes. If the run was stopped meanwhile, nobody waits for it any more.
        if (signal.aborted) return destroy(w).then(() => Promise.reject(signal.reason));
        worker = w;
        store.placed(l, w.node, w.vmid);
        return { ...w };
      });
      let hooks: HookState = new Map();
      const beforeCommit = async () => {
        // Whatever ran since the workspace was made could write to it, the target's tests included.
        const changes = await changesAtCommit(workers.pve, vm, this.o.hooks, hooks);
        if (changes.length)
          throw new NeedsPerson(
            `Git's hooks or settings changed while the agent was working, so nothing was committed: ${changes.join(", ")}.`,
          );
      };
      const called = this.teller(run, run.profile);
      const reviewAs: InVm["reviewAs"] = (act) => this.reviewAs(l, run, vm, act);
      const inVm: InVm = { ...c, worker: vm, beforeCommit, called, reviewAs };
      await step("toolchain", async () => {
        try {
          await checkToolchain(workers.pve, vm, want);
        } catch (e) {
          // New templates follow the protected branch, so for a branch behind it they change nothing.
          if (!(e instanceof ToolchainDrift) || e instanceof WorkerBootDrift || c.was === null)
            throw e;
          const main = await this.mainPins().catch((why) => {
            // The drift is what happened. Whether it is the branch's shows with the next run.
            log(`${run.id}: the pins of ${protectedBranch} cannot be read: ${messageOf(why)}`);
            return want;
          });
          if (Bun.deepEquals(want, main)) throw e;
          throw new NeedsPerson(
            `\`${c.branch}\` pins different tool versions than \`${protectedBranch}\`: merge \`${protectedBranch}\` into it. ${e.message}`,
          );
        }
        return { base: c.base };
      });
      for (const name of IN_VM) {
        await step(name, async () => {
          if (name === "commit") await inVm.beforeCommit();
          const data = await agent[name](inVm);
          // Taken out of each text, it would go unnoticed that an agent gives it away.
          if (dataHoldsSecret(data))
            throw new NeedsPerson(
              `What an agent wrote in the \`${name}\` step contains a secret, so nothing was pushed.`,
            );
          // Asked again before the push. Here it saves what comes in between.
          if (name === "review") mustBeReviewed(data);
          if (name === "workspace") {
            hooks = await readHooks(workers.pve, vm, this.o.hooks);
            assertHooks(hooks, this.o.hooks);
            // Not before: what the target runs to set itself up has no need of it.
            await this.give(vm, credential, CREDENTIAL_FILE);
            agents = inVm;
          }
          return data;
        });
        // After the step, which keeps the question: it is filed from there.
        const why = blockedBy(askedIn(store.events(job.id), run.id));
        if (why) throw new NeedsPerson(why);
      }
      const handed = await step("handback", async () => {
        const { commit, title, body, attached = [] } = await agent.handback(inVm);
        if (!isCommit(commit) || commit === begin.base || !title.trim())
          throw new Error("the agent handed back no new commit or no title");
        // They go to the forge as they are here.
        const proposed = proposedText(askedIn(store.events(job.id), run.id));
        return { ...begin, commit, title: redact(title), body: redact(body) + proposed, attached };
      });
      await keepTranscript();
      return handed;
    } catch (e) {
      // Whoever stops the dispatcher, or has the job now, does not wait for it.
      if (waitsFor(e)) await keepTranscript();
      if (worker) await destroy(worker);
      throw e;
    } finally {
      clearTimeout(limit);
      // Nothing is uploaded after the hand-back, however long the run stays open then.
      tokens.revoke(run.id);
    }
  }

  private async give(vm: Worker, c: Credential, file: string): Promise<void> {
    const { pve } = this.o.workers;
    try {
      // The last reviewer's may still be there, if it could not be taken out then.
      if (file === REVIEWER_FILE) await takeReviewers(pve, vm);
      await giveCredential(pve, vm, c, file);
    } catch (e) {
      throw new NotGiven(`The VM did not take the credential: ${messageOf(e)}`);
    }
  }

  /**
   * The other profiles of a class, those that ask another provider than the run's first (decision
   * D13). A key of the same provider is no second opinion, and the run's own subscription costs
   * nothing more: so it reviews itself before such a key is asked for money.
   */
  private othersOf(cls: string, own: string): string[] {
    const { provider, kind } = this.profile(own);
    const isSame = (p: string) => this.profile(p).provider === provider;
    const costsMore = (p: string) => kind !== "api-key" && this.profile(p).kind === "api-key";
    const others = this.inOrder((this.o.classes[cls] ?? []).filter((p) => p !== own));
    return [
      ...others.filter((p) => !isSame(p)),
      ...others.filter((p) => isSame(p) && !costsMore(p)),
    ];
  }

  private async reviewAs<T>(
    l: Lease,
    run: Run,
    vm: Worker,
    act: (as: ReviewerProfile) => Promise<T>,
  ): Promise<T> {
    const { workers, log } = this.o;
    for (const profile of this.othersOf(l.job.class, run.profile)) {
      if (!this.isFree(profile)) continue;
      const leave = this.occupy(profile);
      try {
        await this.give(vm, await this.credential(profile), REVIEWER_FILE);
        const called = this.teller(run, profile);
        return await act({ profile, credentialFile: REVIEWER_FILE, called });
      } catch (e) {
        if (e instanceof UpstreamFailed) this.pauseFailed(profile, e);
        else if (e instanceof NoCredential) this.badCredential(profile, e);
        // The run's own credential is in the VM already, so the work needs not be lost for this one.
        else if (!(e instanceof NotGiven)) throw e;
        log(`${run.id}: ${profile} cannot review: ${messageOf(e)}`);
      } finally {
        leave();
        // It is of no more use, and the VM goes on.
        await takeReviewers(workers.pve, vm).catch((e) =>
          log(`${run.id}: the credential of ${profile} is still in the VM: ${messageOf(e)}`),
        );
      }
    }
    const called = this.teller(run, run.profile);
    return act({ profile: run.profile, credentialFile: CREDENTIAL_FILE, called });
  }

  /** Leaves a profile alone whose provider failed. */
  private pauseFailed(profile: string, { result, message }: UpstreamFailed): void {
    const { needsPerson, until = 0 } = result;
    const soonest = this.now() + this.profile(profile).coolOffMs;
    const latest = Math.min(until, this.now() + MAX_PAUSE);
    this.pause(profile, needsPerson ? null : Math.max(latest, soonest), redact(message));
  }

  /** Keeps what each call used on a profile. It never throws. */
  private teller(run: Pick<Run, "id" | "job_id">, profile: string): CallOptions["called"] {
    return (call, r) => {
      try {
        this.called(run, profile, call, r);
      } catch (e) {
        // How the call ended still counts. A state file that takes nothing ends the run at its next step.
        this.o.log(`${run.id}: what ${call} used on ${profile} could not be kept: ${messageOf(e)}`);
      }
    };
  }

  private called(
    run: Pick<Run, "id" | "job_id">,
    profile: string,
    call: string,
    r: AgentResult,
  ): void {
    const { store } = this.o;
    const answered = r.status === "upstream_error" && r.answered ? { answered: r.answered } : {};
    const { isPartial, ...usage }: Partial<NonNullable<typeof r.usage>> = r.usage ?? {};
    // What is known of it counts when that alone is more than the operator takes a call to cost.
    const callUsd = this.o.profiles[profile]?.callUsd ?? Number.POSITIVE_INFINITY;
    const used = isPartial && (usage.costUsd ?? 0) <= callUsd ? {} : usage;
    store.called(run, { profile, call, status: r.status, ...used, ...answered });
    const p = this.profile(profile);
    const today = startOfDay(this.now());
    const day = p.dailyUsd && dayOf(p, store.used(today), profile);
    if (!day || day.counted_usd < day.cap_usd) return;
    const guessed = day.calls_without_cost
      ? `, with ${day.calls_without_cost} that named no cost counted at ${p.callUsd ?? day.cap_usd} USD each`
      : "";
    this.pause(
      profile,
      today + DAY,
      `Its calls of the day count for ${day.counted_usd} of ${day.cap_usd} USD${guessed}.`,
    );
  }

  private pause(profile: string, until: number | null, reason: string): void {
    if (!this.o.store.pauseProfile(profile, until, reason)) return;
    const end = until === null ? "the operator resumes it" : new Date(until).toISOString();
    this.o.log(`profile ${profile} is paused until ${end}: ${reason.split("\n")[0]}`);
  }

  /** Leaves a profile alone until its credential can be used, which check() tries. */
  private badCredential(profile: string, e: unknown): void {
    if (!this.o.store.badCredential(profile, messageOf(e))) return;
    const [why] = messageOf(e).split("\n");
    this.o.log(`profile ${profile} is paused until its credential is right: ${why}`);
  }

  /** The steps after the hand-back. Each may be done again, so a run can go on from any of them. */
  private async publish(
    l: Lease,
    run: Run,
    h: Handed,
    from: Step | null,
    signal: AbortSignal,
  ): Promise<void> {
    const { store, forge, agent, workers, log } = this.o;
    const { job } = l;
    // With all of them done only the end is missing, and the last step knows it.
    const first = STEPS.indexOf(from ?? "promote");
    const step = async (name: Step, act: () => Promise<Data | undefined>) => {
      if (STEPS.indexOf(name) < first) return;
      // Between two of them, not in the middle: most change the forge or the cluster.
      signal.throwIfAborted();
      await this.step(l, run, name, act);
    };
    await step("destroy", async () => {
      const { node, vmid } = store.run(run.id) as Run;
      if (node !== null && vmid !== null) {
        const w = { node, vmid, name: `${WORKER_NAME_PREFIX}${run.id}` };
        await this.sayMemoryKills(run, w);
        await stopWorker(workers.pve, w);
      }
      return undefined;
    }).catch((e) => {
      // Stopped meanwhile, the run goes on later: what counts is the stop and not this error.
      signal.throwIfAborted();
      if (e instanceof LeaseLost) throw e;
      // The work is here, so it does not wait for this.
      log(`${run.id}: ${leftBehind(e)}`);
    });
    await step("guard", async () => {
      const done = store
        .events(job.id)
        .findLast((e) => e.run_id === run.id && e.step === "review" && e.status === "done");
      const { tree } = mustBeReviewed(done?.data);
      if ((await this.o.treeOf(h.commit)) !== tree)
        throw new NeedsPerson(
          "Nothing was pushed, because the commit doesn't match the files as they were after the review.",
        );
      return until(() => agent.guard({ ...h, job, run, signal }), signal, LIMIT.guard);
    });
    await step("push", async () => {
      if (await forge.push(h.branch, h.commit, h.was)) return { commit: h.commit };
      // Merged or closed by a person, it may have lost its branch.
      const pr = h.pull && (await forge.pull(h.pull));
      if (pr && !pr.open) throw new PullOver(pr);
      throw new NeedsPerson(
        `The branch \`${h.branch}\` has changed since the agent started: someone else pushed to it.`,
      );
    });
    await step("pr", async () => {
      const { number, url, open, head } = h.pull
        ? await forge.pull(h.pull)
        : await forge.open(h.branch, h.title, h.body);
      // The checks are read for the commit it shows: the last one's must not be taken for this one's.
      if (open && head === h.was)
        throw new ForgeError(`PR ${number} does not show the pushed commit yet`, SOON);
      store.opened(l, number);
      for (const { name, sha256 } of h.attached ?? [])
        await forge.attach(number, name, recordingHere(this.o.uploads, run.id, sha256));
      // Before it is made ready: one without them would be merged as if nobody had to look.
      // Each commit is put to them anew, so a later one gets them back once a person took them off.
      const labels = this.o.labelsOf(job.class, await this.o.changedBy(h.commit));
      const lacking = labels.length > 0 ? await forge.label(number, labels) : [];
      if (lacking.length > 0)
        throw new NeedsPerson(
          `The repo doesn't have the label ${lacking.map((l) => `\`${l}\``).join(", ")}, which a ${job.class} pull request touching these files needs. Pull request ${url} stays a draft until it has it: create the label on the forge, then add \`agent:ready\` to the ticket again to start a new run from that pull request.`,
        );
      return { pull: number, url };
    });
    await step("promote", async () => {
      const pull = store.job(job.id)?.pull;
      if (!pull) throw new Error(`job ${job.id} has no pull request to promote`);
      // When its commit went to the forge, in this run or the one this run picks up from.
      const pushed = store
        .events(job.id)
        .findLast((e) => e.step === "push" && e.status === "done")?.at;
      const pushedMsAgo = pushed === undefined ? Number.POSITIVE_INFINITY : this.now() - pushed;
      if (await forge.promote(pull, { pushedMsAgo })) return { pull };
      const pr = await forge.pull(pull);
      if (pr.open) throw new ForgeError(`PR ${pull} was closed and opened again just now`, SOON);
      throw new PullOver(pr);
    });
  }

  /** The branch and the commit to start from: the ticket's open pull request, or the protected branch. */
  private async begin(job: Job): Promise<Begin> {
    const { store, forge } = this.o;
    const last = job.pull ?? store.lastPull(job.ticket);
    const pr: PullRequest | null =
      last === null
        ? null
        : await forge.pull(last).catch((e) => {
            if (e instanceof PullGone) return null;
            throw e;
          });
    const branch = `${AGENT_BRANCH}${job.ticket.toLowerCase()}`;
    const newest = await forge.newestOf(branch);
    if (newest && newest.number > (last ?? 0)) throw new PullFound(newest);
    if (pr?.open) {
      const red = job.state === "follow_up" && store.redAt(job.id);
      if (red && red !== pr.head) throw new HeadMoved(red, pr.head);
      // Another go on a pull request whose commit was blocked by what CI said of it: CI judges that
      // commit again, and an agent goes to work only on what it then finds. One started with
      // nothing to do made a mess of the branch (2026-12-19).
      // Once for each commit: blocked the same way again, the next go is an agent's, told why.
      const isAnotherGo = job.state !== "follow_up" && store.brief(job.id) === null;
      const isAsked =
        store.undone(job.id, pr.number).length > 0 || store.openAsks(job.ticket).length > 0;
      const byCi = store.ciBlocked(job.ticket, pr.number, pr.head);
      if (isAnotherGo && !isAsked && !pr.draft && byCi && !byCi.again) throw new CiAgain(pr);
      const begun = { branch: pr.branch, base: pr.head, was: pr.head, pull: pr.number };
      return { ...begun, draft: pr.draft };
    }
    // This job's own. One that an earlier job of the ticket had is nothing to go on with.
    if (job.pull !== null) throw new PullOver(pr);
    const base = await this.mainHead();
    // An earlier job's: a branch only grows, so this job needs one of its own. After a
    // restore job numbers come again, so the one with this job's may be there too.
    let own = branch;
    for (let n = job.id; (await forge.headOf(own)) !== null; n++) own = `${branch}-${n}`;
    return { branch: own, base, was: null, pull: null };
  }

  /**
   * What is wrong with the pull request, for the agent: what the job's last
   * follow-up is for or, before it has one, what people still ask for in the
   * reviews that an earlier job left undone.
   */
  private async brief(job: Job, pull: number | null, head: string): Promise<string | null> {
    const { store, forge } = this.o;
    const own = store.brief(job.id);
    if (own !== null || pull === null) return own;
    const undone = store.undone(job.id, pull);
    if (undone.length === 0) {
      // CI judged the commit again on an earlier go and blocked it the same way: that is the work.
      const byCi = store.ciBlocked(job.ticket, pull, head);
      return byCi?.again ? `${CI_BLOCKED_AGAIN}\n\n${byCi.reason}` : null;
    }
    const asked = await whatIsAsked(forge, pull, (id) => undone.includes(id));
    return asked?.brief ?? null;
  }

  /** Records a step around doing it, and logs how long it took: where a run's time goes. */
  private async step<T extends Data | undefined>(
    l: Lease,
    run: Run,
    name: Step,
    act: () => Promise<T>,
  ): Promise<T> {
    const { store, log } = this.o;
    store.step(l, name, "started");
    const began = this.now();
    const minutes = () => `${((this.now() - began) / MIN).toFixed(1)} min`;
    let data: T;
    try {
      data = await act();
    } catch (e) {
      // Without the lease this throws LeaseLost itself, which is the better answer then.
      store.step(l, name, "failed", { error: messageOf(e) });
      log(`${run.id}: ${name} ended after ${minutes()}: ${messageOf(e).split("\n")[0]}`);
      throw e;
    }
    if (data) store.step(l, name, "done", data);
    else store.step(l, name, "done");
    // After the record: a step that could not be kept as done is not logged as one.
    log(`${run.id}: ${name} took ${minutes()}`);
    return data;
  }

  /** How a job stands after a run whose work went with its VM. */
  private async endOfLost(l: Lease, run: Run, e: unknown): Promise<End> {
    const { store, log } = this.o;
    const reason = messageOf(e);
    const again = (result: string, waitMs = 0): End => {
      // With a pull request it has to know itself for a follow-up, and what for.
      const state = l.job.state === "follow_up" ? "follow_up" : "queued";
      const what = state === "follow_up" ? l.job.reason : null;
      if (what) log(`${run.id}: ${reason}`);
      return {
        state,
        reason: what ?? reason,
        run: { result },
        notBefore: this.now() + waitMs,
      };
    };
    const blocked = (why: string): End => ({
      state: "blocked",
      reason: why,
      run: { result: FAILED },
    });
    if (e instanceof PullOver) return over(e);
    if (e instanceof NeedsPerson) {
      if (e.detail) log(`${run.id}: all of it: ${redact(e.detail).split("\n").join(" | ")}`);
      return blocked(reason);
    }
    if (e instanceof Stopping) return again("stopped");
    if (e instanceof WorkGone) return again("lost");
    if (e instanceof NoRoom) return again("no_room", WAIT.noRoom);
    if (e instanceof UpstreamFailed) {
      this.pauseFailed(run.profile, e);
      // The profile waits, not the job: its class may have another one.
      return again("upstream");
    }
    if (e instanceof ToolchainDrift || e instanceof NoTemplate) {
      // Each wait is longer than a build, so by now none of them will ever fit.
      const before = store.tally(l.job.id).drifts;
      if (before >= MAX_DRIFTS)
        return blocked(`No template has fitted ${before + 1} runs in a row: ${reason}`);
      await this.askRebuild(reason).catch((r) =>
        store.pause("template", `${reason}. Asking for new templates failed: ${messageOf(r)}`),
      );
      return again(DRIFT, WAIT.drift);
    }
    if (e instanceof NoCredential) {
      this.badCredential(run.profile, e);
      // As above: another account may take it at once.
      return again("infra");
    }
    const failedAt = store
      .events(l.job.id)
      .findLast((x) => x.run_id === run.id && x.status === "failed")?.step as Step | undefined;
    const client = e instanceof ForgeError || e instanceof TrackerError ? e : null;
    const isCheap = failedAt === undefined || !COSTLY.includes(failedAt);
    // Once an agent has worked, a guest agent that lost the command lost the run, not the work's
    // failure. Before that (cloud-init, the workspace's setup), it is the VMs' fault, paused below.
    if (!isCheap && guestFault(e)) {
      const before = store.tally(l.job.id).guests;
      if (before + 1 >= MAX_GUESTS)
        return blocked(
          // Losses of either kind are counted together; the last one says which it was.
          faultOf(e) === "memory"
            ? `The worker lost the run ${before + 1} runs in a row, the last because it ran out of memory: this work may need a larger worker (workers.run.memory_mb) or checks that use less: ${reason}`
            : `The worker lost the run ${before + 1} runs in a row, the last because its guest agent lost the command, so the guest itself is in trouble or what ran there killed its agent: ${reason}`,
        );
      // Not at once: a node too loaded to answer one minute is likely still so the next.
      return again(GUEST, WAIT.noRoom);
    }
    // Up to here no agent has started, so another try costs no tokens.
    if (isCheap && client?.later) return again("no_answer", client.later.afterMs);
    if (!failedAt) {
      store.pause("target", reason);
      return again("infra", WAIT.infra);
    }
    const isVms = e instanceof NotGiven || e instanceof NotStarted;
    // A guest agent that lost a command before any agent worked (setting up the workspace too)
    // is the VMs' fault, not the job's.
    if (failedAt === "clone" || failedAt === "toolchain" || isVms || guestFault(e)) {
      store.pause("proxmox", reason);
      return again("infra", WAIT.infra);
    }
    if (isCheap && client && isOurs(client)) {
      store.pause(ACCESS, reason);
      return again("no_answer", WAIT.infra);
    }
    // An answer that confirms what was built changes nothing: then the ticket is done, not stuck
    // (closed once merged).
    if (/ changes nothing$/.test(reason) && store.answeredBefore(l.job.ticket, l.job.id))
      return {
        state: "done",
        reason: "What its person answered was built already: the code needs no change.",
        run: { result: "done" },
      };
    const failed = store.tally(l.job.id).failed + 1;
    const mayPass = client === null || client.later !== null;
    if (failed < MAX_FAILED && mayPass) return again(FAILED);
    return blocked(`The step \`${failedAt}\` failed: ${reason}`);
  }

  /** How a job stands when its work is here and did not get all the way to the forge. */
  private endOfOpen(l: Lease, e: unknown): End {
    if (e instanceof PullOver) return over(e);
    const { state } = this.o.store.job(l.job.id) as Job;
    const reason = messageOf(e);
    if (e instanceof Stopping) return { state, reason };
    if (e instanceof ForgeError) {
      // When the factory itself gets nowhere with the forge, the work waits until it does.
      if (isOurs(e)) this.o.store.pause(ACCESS, reason);
      const waitMs = e.later?.afterMs ?? (isOurs(e) ? WAIT.infra : null);
      if (waitMs !== null) return { state, reason, notBefore: this.now() + waitMs };
    }
    return { state: "blocked", reason, run: { result: FAILED } };
  }
}

const SOON = { afterMs: MIN };

const over = ({ merged, message }: PullOver): End =>
  merged
    ? { state: "done", run: { result: DONE } }
    : { state: "closed", reason: message, run: { result: DONE } };

/** The factory's own access is refused, which no ticket can help. */
const isOurs = (e: ForgeError | TrackerError): boolean =>
  e.later === null && (e instanceof ForgeError ? e.refused : e.whose === "factory");

/** As much as a ticket's comment or an event should carry, never nothing and never a secret. */
const messageOf = (e: unknown): string =>
  redact(String((e as Error)?.message || e || "no reason was given")).slice(0, 2_000);

/** The record of a run's review; throws unless it is there and complete. */
function mustBeReviewed(data: Data | null | undefined): Review {
  const missing = missingReviews(data);
  if (missing.length > 0)
    throw new NeedsPerson(
      `Nothing was pushed, because the change wasn't fully reviewed: ${missing.join(", ")}.`,
    );
  return data as Review;
}

const leftBehind = (e: unknown): string =>
  `destroying its VM failed, the janitor tries again: ${messageOf(e)}`;

/**
 * Does `act`, but waits for it no longer than until the signal, or `limitMs`:
 * what hangs must not keep the run.
 */
export function until<T>(act: () => Promise<T>, signal: AbortSignal, limitMs?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    const timer =
      limitMs === undefined
        ? undefined
        : setTimeout(() => reject(new Error(`no end after ${limitMs / MIN} minutes`)), limitMs);
    act()
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      });
  });
}
