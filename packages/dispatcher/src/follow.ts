/**
 * Keeps jobs in step with the outside (build-spec P3.6, architecture sections
 * 3, 9 and 12): what people do to tickets and what CI and people do to pull
 * requests changes a job, and each change of a job is shown on its ticket.
 *
 * A webhook only says that something changed. What it is now is read here, and
 * a regular poll reads the same things without one, so a lost webhook costs a
 * poll's wait and nothing else.
 *
 * A source that cannot be reached, or that refuses the factory itself, holds
 * back new work until a later poll gets through. The trouble of a single
 * ticket or pull request does not: whether the forge answers is asked by
 * reading the required checks, before any pull request is. A pull request that
 * stays unreadable goes to a person.
 */
import { whatIsAsked } from "./asked";
import {
  type Decision,
  decisionBody,
  notFiledText,
  proposedComment,
  questionsBody,
  questionsTitle,
  type ToFile,
  toFile,
  unfiled,
} from "./decisions";
import { AGENT_BRANCH, type Checks, ForgeError, PullGone, type Run } from "./forge";
import {
  droppedBefore,
  gapsComment,
  NO_CLASS,
  openBefore,
  readTicket,
  splitComment,
  type TicketClass,
} from "./intake";
import type { Plan } from "./plan";
import { progressOf } from "./progress";
import { accepted, bodyOf, type ProposedTicket } from "./proposal";
import type { CodeForge, TicketTracker } from "./providers";
import { hasEnded, type RedCi, whyRed } from "./red-ci";
import { redact } from "./secrets";
import {
  type About,
  type Ask,
  CI_JUDGES_AGAIN,
  CI_RESYNC,
  type Job,
  type JobState,
  NOT_OURS,
  NOT_OURS_AGAIN,
  PULL_CLOSED,
  PULL_GONE,
  REPAIRS_CI,
  STOPPED_BY_PERSON,
  type Store,
  TAKEN_BACK,
  TICKET_CLOSED,
  TICKET_GONE,
  type Waiting,
} from "./store";
import type { TrackerStates } from "./target";
import { quoteTail } from "./ticket-text";
import {
  AGENT_LABELS,
  type AgentLabel,
  type Filed,
  STOP,
  type Ticket,
  TooManyLinks,
  TrackerError,
  versionOf,
} from "./tracker";

export interface FollowOptions {
  store: Store;
  tracker: Pick<
    TicketTracker,
    | "ticket"
    | "labelled"
    | "label"
    | "unstop"
    | "move"
    | "comment"
    | "decision"
    | "describe"
    | "split"
    | "progress"
    | "resolve"
    | "answers"
    | "self"
    | "settleMs"
  >;
  forge: Pick<
    CodeForge,
    | "pull"
    | "checks"
    | "runs"
    | "jobs"
    | "log"
    | "rerun"
    | "reopen"
    | "withdraw"
    | "dropBranch"
    | "openOf"
    | "headOf"
    | "updateBranch"
    | "required"
    | "reviews"
    | "threads"
  >;
  target: {
    name: string;
    classes: TicketClass[];
    /** The CI jobs that run the tests, by name. A draft's run skips them. */
    testJobs: RegExp;
    /** Those that only repeat whether others passed. */
    gateJobs: RegExp;
    /** The checks of a pull request, by full name, that keep nobody from merging it. */
    ignoreChecks: RegExp | null;
    /** The tracker's id of the person who settles what the requirements leave open. */
    decider: string;
    /** Its team (Linear) or project (Jira), as its tickets' keys begin: another's are not its work. */
    team: string;
  };
  /** The ids in the target's invariants document, as it is now. */
  invariants: () => Promise<ReadonlySet<string>>;
  states: TrackerStates;
  /** Fixes of a red CI tried on one pull request before a person has to look. What a person asks for counts anew. */
  maxFollowUps: number;
  /** How long the full CI run may take to show its test jobs. */
  ciStartMs: number;
  /** How long it may take until every required check has spoken. */
  ciMaxMs: number;
  /** Whether an agent works out what a ticket lacks (propose.ts). */
  proposes: boolean;
  now?: () => number;
  log: (msg: string) => void;
}

const READY = "agent:ready";
const NEEDS_SPEC = "agent:needs-spec";
const BLOCKED = "agent:blocked";
/** The factory's own comment on a DECISION ticket that was done without an answer. */
const NO_ANSWER = "decision/no-answer";
/** How far the tracker's clock may be from this host's. */
const SKEW_MS = 10 * 60_000;
/** How long after its close a pull request opened again brings its job back; later, a person asks anew. */
const REOPEN_WINDOW_MS = 7 * 24 * 3_600_000;
/** How often a stopped job's pull request that was closed unmerged is looked at again. */
const SHUT_LOOK_MS = 24 * 3_600_000;
/**
 * How long a pull request stays after its ticket is closed: a person who opens the ticket
 * again within it goes on in that pull request (docs/tickets.md), and a run the close
 * stopped has long ended its step, so it pushes and reopens nothing after the take-back.
 */
const TAKE_BACK_AFTER_MS = 24 * 3_600_000;
/** How often a job's ticket is read for a take-back: a stopped one is read until it closes. */
const TAKE_BACK_LOOK_MS = 15 * 60_000;
/** How far back a job closed with its ticket is still taken back. */
const TAKE_BACK_SINCE_MS = 30 * 24 * 3_600_000;
/** How long after a take-back the forge refused it is tried again. */
const TAKE_BACK_RETRY_MS = 24 * 3_600_000;
/** Where a question is asked that the tracker would not take as a ticket of its own. */
const IN_COMMENT = "a comment on this ticket";
/** A person who is still at the text of a ticket has that long before it is read once more. */
const REWRITE_MS = 10 * 60_000;
/**
 * On a ticket for as long as a job has it. Without a job, the state file is
 * older than the ticket (a restore), and the ticket gets a new one.
 */
const ACTIVE = "agent:active";
/** A CI run that is red, after so many attempts. */
interface RedRun {
  run: Run;
  attempt: number;
  ended: boolean;
}

/** The record of a CI run that was started anew. */
const RERUN = "ci-rerun";
/** The record of a close and reopen that starts CI anew, where a rerun is refused the factory. */
const REOPEN = "ci-reopen";
/** The record of merging main into a pull request whose CI ran on an older commit. */
const RESYNC = CI_RESYNC;
/** At most this much of the end of what the agent said goes on the ticket. */
const SAID_MAX = 700;
/** How many red checks a blocked comment names before it counts the rest. */
const SHOWN = 3;
/** A job in these has begun the work: what it went by is in its plan or its pull request. */
const BEGUN: readonly JobState[] = ["running", "draft_open", "full_ci", "follow_up", "in_review"];
/** The states in which a job stops for a person, each with its own comment. */
const STOPPED: readonly JobState[] = ["blocked", "closed", "needs_spec"];

/** How a stopped state is written in what a comment is about. */
const stopWord = (s: JobState) => (s === "needs_spec" ? "needs-spec" : s);

/** What the comment of the `nth` time a job stopped in a state is about: the first has no number. */
const stopAbout = (jobId: number, s: JobState, nth: number) =>
  `job-${jobId}/${stopWord(s)}${nth > 1 ? `-${nth}` : ""}`;
const RESYNC_SAYS = {
  current: "the branch has all of main already",
  conflict: "main does not merge into it without a conflict",
  refused: "the factory's account may not update the branch",
} as const;
const outOfStep = (head: string, tried: string) =>
  `CI ran on an older commit, not on the branch's latest one (${head.slice(0, 10)}), because the pull request on the forge is behind its branch. The factory tried to fix that by merging main into it, but that didn't work (${tried}). Push to the branch or merge main into it so CI runs on the latest commit.`;

const SOURCES = ["tracker", "forge", "invariants"] as const;
type Source = (typeof SOURCES)[number];

/** The target's invariants document cannot be read, or does not fit the ticket classes. */
class NoInvariants extends Error {}

export class Follower {
  private readonly now: () => number;
  /** What was last said about a thing, so that a lasting trouble is logged once. */
  private readonly said = new Map<string, string>();
  /** The commit each job's pull request is at, and since when: CI's time counts from there. */
  private readonly heads = new Map<number, { head: string; at: number }>();
  /** Since when a job's pull request cannot be read, while the forge does answer. */
  private readonly unread = new Map<number, number>();
  /** None: not read yet. */
  private checks: string[] = [];
  /** The last word on how far each job is, as it was sent; after a restart it is sent once more. */
  private readonly progressed = new Map<string, string>();
  /** The stop comments marked resolved, by ticket and what they are about. */
  private readonly resolved = new Set<string>();
  /** When a stopped job's pull request was last seen closed unmerged, by job. */
  private readonly shutSeen = new Map<number, number>();
  /** When a job's ticket was last read for a take-back, by job. */
  private readonly takeBackLooked = new Map<number, number>();
  /** Since when a job's take-back has failed for now, each pass, by job. */
  private readonly takeBackTrouble = new Map<number, number>();
  /** Those that the tracker would not resolve, which are logged once. */
  private readonly unresolvable = new Set<string>();

  constructor(private readonly o: FollowOptions) {
    this.now = o.now ?? Date.now;
  }

  /**
   * Reads the required checks, and throws when there are none to read: every
   * commit would count as passed. A forge that does not answer, or refuses the
   * factory, is asked again by the passes, and new work waits until it does.
   */
  async start(): Promise<void> {
    try {
      this.checks = await this.o.forge.required();
    } catch (e) {
      if (!(e instanceof ForgeError) || !(e.later || e.refused)) throw e;
      this.say("the required checks", e.message);
      this.o.store.pause("forge", e.message);
    }
  }

  /**
   * Looks at everything a webhook named since the last pass; with `poll`, at
   * every open job and every ready ticket too. Then tells the tracker.
   *
   * False when something failed that neither holds back new work nor is one
   * ticket's or pull request's own: nobody would hear of it, and it is logged
   * only once.
   */
  async pass(poll: boolean): Promise<boolean> {
    const { store, tracker, forge } = this.o;
    const hints = store.inbox();
    const trouble = new Map<Source, string>();
    let whole = true;
    /**
     * Runs `act`; false when it has to be done again. `whose` trouble any failure
     * of it is. `ofPull`: the forge's own errors go to a person by themselves.
     */
    const attempt = async (
      what: string,
      act: () => Promise<void>,
      whose?: Source,
      ofPull = false,
    ): Promise<boolean> => {
      try {
        await act();
        this.said.delete(what);
        return true;
      } catch (e) {
        const source = whose ?? sourceOf(e);
        const message = (e as Error).message || `${e}`;
        if (source) trouble.set(source, message);
        // A pull request that cannot be read goes to a person after a while, or is with one.
        else if (!isTickets(e) && !(ofPull && e instanceof ForgeError)) whole = false;
        this.say(what, message);
        return false;
      }
    };

    const tickets = hints.filter((h) => h.kind === "ticket");
    const ours = new Set<string>();
    if (poll) {
      for (const job of store.open()) ours.add(job.ticket);
      // The labels are asked for in the target's team only: what the factory filed is looked at
      // wherever it went, the parts of a ticket a person moved to another team too.
      for (const key of store.partsWithoutJob(this.now(), SHUT_LOOK_MS)) ours.add(key);
      for (const key of store.toTake()) ours.add(key);
      await attempt("the tickets with a label for the factory", async () => {
        // A stop too: on a ticket that waits for a person nothing else would look at it.
        for (const label of [READY, ACTIVE, STOP] as const)
          for (const key of await tracker.labelled(label)) ours.add(key);
        // Those that the state knows are waited for there, and need no look each time.
        for (const key of this.o.proposes ? await tracker.labelled(NEEDS_SPEC) : [])
          if (!store.newest(key)) ours.add(key);
      });
      // A person who closes a pull request and opens it again goes on with it: its job comes back.
      for (const job of store.closedByPull(this.now() - REOPEN_WINDOW_MS))
        await attempt(
          `whether PR ${job.pull} of ${job.ticket} is open again`,
          async () => {
            const pr = await this.o.forge.pull(job.pull as number).catch(goneAsNull);
            if (!pr?.open || pr.merged) return;
            // A ticket closed or gone since then wants nothing more, whatever became of its PR.
            const t = await this.read(job.ticket);
            if (!t || t.closed) return;
            const back = store.reopen(job.id);
            if (back)
              this.o.log(`${job.ticket}: PR ${pr.number} is open again; job ${job.id} is ${back}`);
          },
          // One pull request's trouble, not the pass's: as for the jobs that rest on theirs.
          undefined,
          true,
        );
      // A stopped job's pull request is still a person's to merge, and then its work is done
      // (2026-12-21: merged while blocked, its ticket stayed In Progress).
      // It is watched for as long as it can be merged: a close unmerged is looked at again once a
      // day, for a person may open it again, and one gone from the forge ends the job as it would
      // an open one's.
      for (const job of store.stoppedWithPull(this.now() - TAKE_BACK_SINCE_MS)) {
        const shut = this.shutSeen.get(job.id);
        if (shut !== undefined && this.now() - shut < SHUT_LOOK_MS) continue;
        await attempt(
          `whether PR ${job.pull} of ${job.ticket} was merged`,
          async () => {
            const pr = await this.o.forge.pull(job.pull as number).catch(goneAsNull);
            if (pr && !pr.merged) {
              if (pr.open) this.shutSeen.delete(job.id);
              else this.shutSeen.set(job.id, this.now());
              return;
            }
            // Closed with its ticket, a pull request that is gone is the take-back's: it says what is left.
            if (!pr && job.state === "closed") return void this.shutSeen.set(job.id, this.now());
            const moved = pr ? this.put(job, "done") : this.put(job, "closed", PULL_GONE);
            if (moved !== "moved")
              this.o.log(
                `${job.ticket}: PR ${job.pull} of job ${job.id} ended, and the job is ${moved}`,
              );
          },
          undefined,
          true,
        );
      }
      // What the factory left on the forge for a ticket a person closed: taken back, a day on.
      // A month back: the jobs closed with their ticket before this was built are cleaned too.
      const since = this.now() - TAKE_BACK_SINCE_MS;
      const before = this.now() - TAKE_BACK_AFTER_MS;
      for (const job of store.toTakeBack(since, before, this.now() - TAKE_BACK_RETRY_MS))
        await attempt(
          `taking back what ${job.ticket} left on the forge`,
          () => this.takeBack(job),
          undefined,
          true,
        );
      for (const of of store.partsOver())
        await attempt(`telling ${of.job.ticket} that its parts are over`, () => this.sayOver(of));
      // An answer is waited for by nothing else: the poll is what finds it.
      for (const ask of store.openAsks())
        await attempt(`the question in ${ask.key}`, () => this.watch(ask));
      // A step of a run changes no job, so its ticket is brought up to date here.
      for (const job of store.open())
        await attempt(`how far ${job.ticket} is`, () => this.showProgress(job));
    }
    for (const key of new Set([...tickets.map((h) => h.subject), ...ours])) {
      if (trouble.has("tracker")) break;
      let dealtWith = false;
      const fine = await attempt(`ticket ${key}`, async () => {
        dealtWith = await this.ticket(key, ours.has(key));
      });
      if (fine && dealtWith) this.settle(tickets.filter((h) => h.subject === key));
    }
    // No ticket may have asked for it in this pass, and then nothing says that it is back.
    if (poll && store.pauses().some((p) => p.source === "invariants"))
      await attempt("the invariants document", async () => void (await this.judge("")));

    const pulls = hints.filter((h) => h.kind !== "ticket");
    const unread = this.checks.length === 0;
    if (poll || unread || pulls.length > 0) {
      const answers = await attempt(
        "the required checks",
        async () => {
          this.checks = await forge.required();
        },
        "forge",
      );
      // What failed around an outage is no sign of a pull request of its own trouble.
      if (!answers) this.unread.clear();
      let all = answers;
      for (const job of answers ? store.resting() : [])
        all =
          (await attempt(
            `PR ${job.pull} of ${job.ticket}`,
            () => this.pull(job),
            undefined,
            true,
          )) && all;
      // A job a worker has is looked at by the next poll after it is let go.
      if (all) this.settle(pulls);
    }

    for (const job of store.unannounced()) {
      if (trouble.has("tracker")) break;
      await attempt(`telling ${job.ticket} that job ${job.id} is ${job.state}`, async () => {
        const { refused, stale } = await this.tell(job);
        if (refused !== undefined)
          this.o.log(`${job.ticket} cannot show that job ${job.id} is ${job.state}: ${refused}`);
        store.announced(job, refused, stale);
      });
    }

    for (const source of SOURCES) {
      const why = trouble.get(source);
      if (why !== undefined) store.pause(source, why);
      // Only a poll is sure to have reached them.
      else if (poll && store.resume(source)) this.o.log(`${source}: back, new work goes on`);
    }
    return whole;
  }

  private settle(hints: Waiting[]): void {
    for (const h of hints) this.o.store.settled(h);
  }

  private say(what: string, message: string): void {
    if (this.said.get(what) === message) return;
    this.said.set(what, message);
    this.o.log(`${what}: ${message}`);
  }

  /** A tracker write that the tracker refuses for good about one ticket is said once, not thrown. */
  private async refusedSaid(key: string, write: () => Promise<unknown>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (e) {
      if (!(e instanceof TrackerError) || e.later || e.whose !== "ticket") throw e;
      this.say(`${key}: the stop`, `the tracker refused a comment about it: ${e.message}`);
      return false;
    }
  }

  /**
   * A person's stop comes off the ticket. Refused for good, it would be tried every pass and eat
   * each agent:ready unsaid: the ticket is asked once to take it off by hand.
   */
  private async unstop(key: string, jobId: number): Promise<void> {
    const { tracker } = this.o;
    try {
      await tracker.unstop(key);
      if (jobId > 0) this.o.store.stopEnded(jobId);
    } catch (e) {
      if (!(e instanceof TrackerError) || e.later || e.whose !== "ticket") throw e;
      this.say(`${key}: ${STOP}`, `could not be taken off: ${e.message}`);
      await this.refusedSaid(key, () =>
        tracker.comment(
          key,
          `job-${jobId}/unstop-refused`,
          `The factory couldn't take \`${STOP}\` off this ticket: ${e.message}. Take it off by hand before adding \`${READY}\`, or the agent stops again at once.`,
        ),
      );
    }
  }

  /** Null when there is no such ticket any more. One with too many links is there. */
  private async read(key: string): Promise<Ticket | null> {
    try {
      return await this.o.tracker.ticket(key);
    } catch (e) {
      if (!isTickets(e) || e instanceof TooManyLinks) throw e;
      return null;
    }
  }

  /**
   * Brings a ticket's job in line with the ticket. False: look again later.
   * `isOurs`: it has a label of the factory's or a job, and not only a word
   * from the tracker that something about it has changed.
   */
  private async ticket(named: string, isOurs: boolean): Promise<boolean> {
    const { store, tracker, forge, target } = this.o;
    const t = await this.read(named).catch(async (e) => {
      // Only its people can put that right, and nothing goes on until they do.
      if (e instanceof TooManyLinks && isOurs)
        await this.sayWaiting(
          named,
          "links",
          e.message,
          `No agent can work on this ticket yet: ${e.message}.`,
        );
      throw e;
    });
    // Moved to another team, it is found by its old key too.
    const key = t?.key ?? named;
    if (t) store.renamed(t.id, key);
    // A part moved before it had a job: no job carries the move, so its own row does.
    if (t && !store.newest(named) && store.isFiledPart(named)) store.partRenamed(named, key);
    // Another team's ticket that the factory never took is not its work, whatever its labels:
    // the poll asks only for the target's team, and a webhook about it changes nothing. One it
    // took and that moved since keeps its job, and is followed under its new key, or its old one
    // where an old job never recorded the ticket's id. What the factory filed below one of its
    // tickets is its work too, in whatever team that ticket is now.
    const isTaken = store.newest(key) || store.newest(named) || store.isFiledPart(key);
    if (t && !t.key.startsWith(`${target.team}-`) && !isTaken) return true;
    const over = !t || t.gone || t.closed;
    // One the tracker says ended before it had a job the poll reads once a day; one opened again
    // each time. Not one it cannot read: that may be access lost, not the ticket's end.
    if (t && !store.newest(key) && store.isFiledPart(key)) {
      const ended = t.gone || t.closed;
      if (store.partEnded(key, ended ? this.now() : null))
        this.o.log(
          ended
            ? `${key}: a part filed by the factory is ${t.gone ? "gone" : "closed"}, read once a day from now`
            : `${key}: a part filed by the factory is open again, read at each poll`,
        );
    }
    const isMarked = t?.labels.some((l) => l === READY || l === ACTIVE) ?? false;
    // Sent back by a factory whose state is lost. Whether it waits for what is worked out or for
    // its people is lost too: it is looked into once more.
    const isLost =
      this.o.proposes && !isMarked && t?.labels.includes(NEEDS_SPEC) === true && !store.newest(key);
    const ready = isLost || isMarked;
    // Read after the ticket: a worker may have taken the job meanwhile.
    const open = store.newest(key, "open");
    // A person's stop: the ticket's newest job ends whatever it waits for (a run going on stops,
    // as for a closed ticket), its questions and any proposal are let go so no answer starts it
    // again, the factory's labels come off, and so does the stop. Its pull request stays, for
    // the ticket is open: a merge of it still counts, and closing the ticket takes it back.
    // Each step may be done again: what is said is keyed by the job the stop closed, so a
    // write refused halfway is said on the next pass all the same, and once.
    if (t && !over && t.labels.includes(STOP)) {
      const last = store.newest(key);
      if (last && store.close(last.id, STOPPED_BY_PERSON, { stopped: true }))
        this.o.log(`${key}: job ${last.id} closed, ${STOPPED_BY_PERSON}`);
      for (const ask of store.openAsks(key)) store.endAsk(ask.key, "dropped", null);
      if (last && store.toTake().includes(key)) store.tookProposal(last.id, STOPPED_BY_PERSON);
      await tracker.label(key, null, AGENT_LABELS);
      const now = last && store.job(last.id);
      const ready = `Nothing more is done here until someone adds the \`${READY}\` label.`;
      // Each stop is said once, also a second one on the same job: the stops that came off count.
      const ended = now ? store.stopsEnded(now.id) : 0;
      const nth = ended > 0 ? `-${ended + 1}` : "";
      const isStopped =
        ended === 0 && now?.state === "closed" && now.reason?.startsWith(STOPPED_BY_PERSON);
      const pr = !isStopped
        ? ""
        : now.pull !== null
          ? ` Its pull request (${now.pull}) stays open.`
          : now.reason?.includes("; run ")
            ? " A pull request its run had begun to open stays open too."
            : "";
      // Refused for good, the comment is said in the log instead: the stop still comes off.
      await this.refusedSaid(key, () =>
        isStopped
          ? tracker.comment(
              key,
              `job-${now.id}/stopped${nth}`,
              `The agent stopped working on this ticket, as \`${STOP}\` asked.${pr} ${ready}`,
            )
          : tracker.comment(
              key,
              `job-${now?.id ?? 0}/stop-idle${nth}`,
              `\`${STOP}\` was added, and no agent was working on this ticket, so the factory's labels came off. ${ready}`,
            ),
      );
      await this.unstop(key, now?.id ?? 0);
      return true;
    }
    // A stop on a closed ticket has nothing left to stop. It comes off all the same, or every
    // poll would read the ticket again for it; what closing the ticket does goes on below.
    if (t?.closed && t.labels.includes(STOP)) await this.unstop(key, store.newest(key)?.id ?? 0);
    if (open && over) {
      // A merge closes the ticket too, when something else watches the forge. An unmerged pull
      // request is taken back later (takeBack), once a run the close stops has surely ended.
      const merged = open.pull !== null && (await forge.pull(open.pull).catch(goneAsNull))?.merged;
      if (merged) return this.put(open, "done") !== "held";
      const why = t ? TICKET_CLOSED : TICKET_GONE;
      if (store.close(open.id, why)) this.o.log(`${key}: job ${open.id} closed, ${why}`);
      return true;
    }
    // Where that changes the ticket, whether it is ready is seen when it is read again.
    if (store.toTake().includes(key)) return this.takeUp(key, t);
    if (open) {
      const shown = open.state === "queued" && open.announced === open.change;
      if (!shown || ready) return true;
      if (!this.isSettled(open)) return false;
      store.close(open.id, `${READY} was taken off`);
      this.o.log(`${key}: job ${open.id} closed, ${READY} was taken off`);
      return true;
    }
    if (!t || over || !ready) return true;
    const last = store.newest(key);
    // The label may be the one the last job started with, not taken off yet.
    if (last && (last.announced < last.change || !this.isSettled(last))) return false;
    if (last && this.lastTold(last)?.data?.stale) {
      // The label never came off, and taking it for a new one would start run after run.
      await tracker.label(key, labelOf(last), AGENT_LABELS);
      store.announced(last);
      return true;
    }
    const judged = await this.judge(t.description);
    const lacks = "gaps" in judged ? judged.gaps : [];
    if (isLost && lacks.length === 0) {
      // A job for it would be closed again: that it has the label is what keeps one.
      const no = await this.markReady(key);
      if (no !== null) await this.sayWaiting(key, "not-ready", no, no);
      return true;
    }
    // What was worked out for it was taken, and that did not make it one to start on. Once more
    // would do no better, or file everything twice: a person comes in between.
    // Unless a question it asked was answered since: that is new, and has it worked out anew.
    // A person's stop of such a round leaves it as taken: agent:ready after it is no new round.
    const wasRound =
      last?.state === "needs_spec" ||
      (last?.state === "closed" && last.reason?.startsWith(STOPPED_BY_PERSON) === true);
    const isRound =
      last !== null && wasRound && store.wasTaken(last.id) && !store.wasAnswered(last.id);
    const byItself = this.o.proposes && lacks.length > 0 && !isRound;
    // A link is for a person to put right, who is told once the rest has been worked out.
    const links = byItself ? [] : droppedBefore(t.before);
    const gaps = [...lacks, ...links];
    const waitsFor = openBefore(t.before);
    // What lacks is said at once, and not only when its turn has come.
    if (gaps.length === 0 && waitsFor.length > 0) {
      const what = waitsFor.join(", ");
      const those = waitsFor.length > 1 ? "those are" : "that is";
      const body = `This ticket is blocked by ${what}. An agent will start on it once ${those} done, so leave the \`${READY}\` label on.`;
      await this.sayWaiting(key, `waits/${what}`, what, body);
      return true;
    }
    const job = store.enqueue({
      ticket: key,
      ticketId: t.id,
      target: target.name,
      class: "spec" in judged ? judged.spec.ticketClass : NO_CLASS,
      ...(gaps.length > 0 ? { gaps: gaps.join("\n") } : {}),
      ...("spec" in judged ? { spec: judged.spec } : {}),
      ...(isRound && lacks.length > 0 ? { noProposal: "It was worked out already." } : {}),
    });
    if (job) this.o.log(`${key}: job ${job.id} is ${job.state}`);
    return true;
  }

  /** Says once on the ticket what it waits for. The next polls look whether it still does. */
  private async sayWaiting(key: string, about: string, what: string, body: string): Promise<void> {
    if (this.said.get(`${key} waits`) === what) return;
    await this.o.tracker.comment(key, about, body);
    this.say(`${key} waits`, what);
  }

  /**
   * Takes back the pull request and branch of a job whose ticket a person closed, or that
   * is gone, and records it. Only while the ticket is still closed: one opened again keeps
   * them, for its person goes on there, and a close after that has its own day of grace. A
   * merge found here makes the job done. The factory's own access refused is the forge's
   * trouble, tried again next pass; the forge refusing, or failing for a whole day, is recorded,
   * said once on the ticket with what is left, and tried again a day on. What is left that the
   * factory may not take back (a branch with no pull request, a comment the forge refused) is
   * said on the ticket.
   */
  private async takeBack(job: Job): Promise<void> {
    const { store, forge, log } = this.o;
    // A ticket is read at most so often for this: a stopped job waits for a person, for days.
    const looked = this.takeBackLooked.get(job.id);
    if (looked !== undefined && this.now() - looked < TAKE_BACK_LOOK_MS) return;
    this.takeBackLooked.set(job.id, this.now());
    const t = await this.read(job.ticket);
    if (t && !t.closed && !t.gone) {
      if (job.state === "closed") store.touchClosed(job.id);
      this.takeBackTrouble.delete(job.id);
      return;
    }
    const why = t ? TICKET_CLOSED : TICKET_GONE;
    if (job.state !== "closed") {
      // Stopped for a person, and the ticket closed since: the job ends as an open one's does.
      // What it left is taken back a day on, as for any other.
      if (this.put(job, "closed", why) === "moved")
        log(`${job.ticket}: job ${job.id} closed, ${why}`);
      return;
    }
    if (job.reason?.startsWith(STOPPED_BY_PERSON)) {
      // Stopped by a person, and its ticket closed since: its day begins now, not at the stop.
      store.reclose(job.id, why);
      log(`${job.ticket}: job ${job.id}, stopped by a person, is closed with its ticket: ${why}`);
      return;
    }
    const base = `${AGENT_BRANCH}${job.ticket.toLowerCase()}`;
    const did: string[] = [];
    const left: string[] = [];
    try {
      // With no pull request recorded (closed before it was, or before a worker began), the
      // open ones on its ticket's branches are the job's: a branch is never deleted by a guess.
      const pulls =
        job.pull !== null ? [job.pull] : (await forge.openOf(base)).map((p) => p.number);
      let isGone = false;
      for (const pull of pulls) {
        try {
          const w = await forge.withdraw(pull, why);
          if (w.pr === "merged") {
            // Merged before it could be taken back: the work is done.
            const moved = this.put(job, "done");
            if (moved !== "moved")
              log(`${job.ticket}: PR ${pull} was merged, and job ${job.id} is ${moved}`);
            did.push(`PR ${pull} was merged, so nothing was taken back`);
            continue;
          }
          did.push(
            `PR ${pull} ${w.pr === "closed" ? "closed" : "was closed by a person"}, its branch ${w.branch}`,
          );
          if (!w.said)
            left.push(
              `the comment on pull request ${pull} that says why it was closed: the forge did not take it`,
            );
        } catch (e) {
          if (!(e instanceof PullGone)) throw e;
          isGone = true;
          did.push(`PR ${pull} is gone from the forge`);
        }
      }
      if (pulls.length === 0) did.push("it had no pull request open");
      // A branch is only deleted with its pull request: one without is said, for a person.
      if ((pulls.length === 0 || isGone) && (await forge.headOf(base)) !== null)
        left.push(`the branch \`${base}\`, which has no pull request open`);
    } catch (e) {
      if (!(e instanceof ForgeError) || e.refused) throw e;
      // Failing for now is tried again next pass; for a whole day, it is a person's as well.
      if (e.later !== null) {
        const since = this.takeBackTrouble.get(job.id) ?? this.now();
        this.takeBackTrouble.set(job.id, since);
        if (this.now() - since < TAKE_BACK_RETRY_MS) throw e;
      }
      this.takeBackTrouble.delete(job.id);
      store.effect(job.id, TAKEN_BACK, "failed", { error: e.message });
      store.touchClosed(job.id);
      await this.sayTakeBackFailed(job, e.message);
      return;
    }
    this.takeBackTrouble.delete(job.id);
    const wasRefused = store
      .events(job.id)
      .some((e) => e.step === `effect:${TAKEN_BACK}` && e.status === "failed");
    store.effect(job.id, TAKEN_BACK, "done", { did: did.join("; ") });
    log(`${job.ticket}: ${why}: ${did.join("; ")}`);
    if (left.length > 0)
      await this.sayBecame(
        job,
        "take-back-left",
        `This ticket was closed, and the factory took back what it could (${did.join("; ")}). It leaves these for a person:\n\n${left.map((l) => `- ${l}`).join("\n")}`,
        "The factory left something on the forge for a person.",
      );
    else if (wasRefused)
      await this.sayBecame(
        job,
        "take-back-done",
        `The factory has now taken back what this ticket left on the forge: ${did.join("; ")}.`,
        "The factory has now taken back what this ticket left on the forge.",
      );
  }

  /** Once on the ticket, for a person: what the factory could not take back, and where it is. */
  private async sayTakeBackFailed(job: Job, error: string): Promise<void> {
    const what = job.pull !== null ? `pull request ${job.pull}` : "its branch";
    this.o.log(`${job.ticket}: what job ${job.id} left on the forge needs a person: ${error}`);
    await this.sayBecame(
      job,
      "take-back-failed",
      `This ticket was closed, and the factory tried to close ${what} and delete its \`${AGENT_BRANCH}\` branch, but the forge refused: ${error}\n\nIt tries again once a day. Until then they're still on the forge: close and delete them there if you don't want to wait.`,
      "The factory could not take back what this ticket left on the forge.",
    );
  }

  /** Nobody else looks at a ticket again whose work was done in others: its people hear that it is over. */
  private async sayOver({ job, parts }: ReturnType<Store["partsOver"]>[number]): Promise<void> {
    const all: string[] = [];
    for (const { ticket, end } of parts) {
      if (end === null) {
        // Closed while it had no job that could end with it.
        const t = await this.read(ticket);
        if (t && !t.gone && !t.closed) return;
      }
      const how = { done: "merged", closed: "given up" } as const;
      all.push(`- ${ticket}: ${end === null ? "closed" : how[end]}`);
    }
    const { store, tracker, states } = this.o;
    // All of it merged, and nothing waits for an answer: the ticket is done as well.
    // Nor while newer work on it goes on: what an answer brought may have begun meanwhile.
    // One that ended (merged or given up) is no work that goes on, nor one that read the ticket
    // again and found nothing to do (its parts had it all, as on one ticket on 2026-12-19).
    // But an agent's read says in its own words what is left, which may be a person's to do, as
    // a run on staging was on one ticket (2026-12-21): the ticket is not closed past it, unread.
    // It goes to review, where a person finds it, and not Done. A round the factory wrote itself,
    // with no read, says nothing of what is left.
    const newer = store.newest(job.ticket);
    const isOther = !!newer && newer.id !== job.id;
    const readEmpty = isOther && store.foundNothing(newer.id);
    const forPerson = isOther && store.readFoundNothing(newer.id);
    const isNewest =
      !newer || newer.id === job.id || ["done", "closed"].includes(newer.state) || readEmpty;
    const allMerged = parts.every((p) => p.end === "done");
    const isOver = allMerged && !this.waitsForAnswer(job.ticket) && isNewest;
    const isDone = isOver && !forPerson;
    if (isDone)
      await tracker.move(job.ticket, states.done, [
        ...states.waiting,
        states.working,
        states.review,
      ]);
    // Somewhere a person put it, it stays, and the comment does not say it is in review.
    const inReview =
      isOver &&
      !isDone &&
      (await tracker.move(job.ticket, states.review, [...states.waiting, states.working]));
    if (isOver && !isDone && !inReview)
      this.o.log(`${job.ticket}: stays where a person put it, not ${states.review}`);
    const where = inReview
      ? "it's in review for a person to finish"
      : "it's for a person to finish";
    const end = isDone
      ? "All of it has been merged, so this ticket is done."
      : this.waitsForAnswer(job.ticket)
        ? "This ticket stays open until its DECISION ticket is answered. After that, the rest is planned and finished automatically."
        : !isNewest
          ? "More work on this ticket has started since then. You'll hear here again once it's merged, or once the factory finds nothing more for an agent to do."
          : isOver
            ? `All of it has been merged, and ${where}. The factory read this ticket again and found nothing more for an agent: its comment "The factory read this ticket against the repo and found nothing more for an agent to do" says what is left, which may be yours to do. Close this ticket once every acceptance criterion is met.`
            : "Not all of it was merged. If that's everything this ticket needs, close it. Otherwise add `agent:ready` and the rest will be planned again.";
    // A comment is written once under what it is about: told again, it is told under a new one.
    const retold = store.partsRetold(job.id);
    await this.sayBecame(
      job,
      retold > 0 ? `parts-over-${retold}` : "parts-over",
      `Work has finished on all the tickets split out from this one:\n\n${all.join("\n")}\n\n${end}`,
      "Work has finished on all the tickets split out from this one.",
    );
    // Told to wait for newer work, it hears again when that work ends; told anything else, not.
    store.toldParts(job.id, !isNewest);
  }

  /**
   * Has work begin by what was proposed for a ticket: it goes into the ticket's
   * description, or is filed below it, and what agents work on is marked ready.
   * That it was done is kept last, so after a crash it is done again, which
   * changes nothing that is there. `t`: null when the ticket is gone. True when
   * the ticket has to change before there is more to do.
   */
  private async takeUp(key: string, t: Ticket | null): Promise<boolean> {
    const { store, log } = this.o;
    const last = store.proposalFor(key);
    if (!last) return false;
    const { jobId, filed } = last;
    const job = store.job(jobId) as Job;
    const tickets = last.tickets as ProposedTicket[];
    const questions = last.questions as Decision[];
    const took = (why: string | null) => {
      log(`${key}: ${why === null ? "work begins by what was proposed" : why.split("\n")[0]}`);
      store.tookProposal(jobId, why);
      return false;
    };
    if (!t || t.gone) return took("the ticket is gone");
    // Without the label a person has seen to it, or this was done before a crash.
    if (t.closed || !t.labels.includes(NEEDS_SPEC)) {
      // Opened again it would wait for what never comes: without a label its people know.
      if (t.closed) {
        const stays = await refusal(() => this.o.tracker.label(key, null, [NEEDS_SPEC]));
        if (stays !== undefined) log(`${key}: its label stays: ${stays}`);
      }
      // What only its person can say is still theirs to say, whoever has seen to the rest.
      else await this.askAll(t, jobId, questions);
      if (filed.length === 0) return took("it was seen to");
      const below = `These tickets were split out from this one: ${filed.join(", ")}. An agent only starts on the ones labeled \`${READY}\`.`;
      await this.sayBecame(job, "filed", below);
      return took(t.closed || filed.length < tickets.length ? "it was seen to" : null);
    }
    const [first] = tickets;
    if (!first) {
      // Nothing can be done before its person answers: they are asked, and it waits for that.
      const how = await this.askAll(t, jobId, questions);
      if (how === "none") return took("there was nothing to ask, and nothing to do");
      const stays = await refusal(() => this.o.tracker.label(key, BLOCKED, AGENT_LABELS));
      if (stays !== undefined) log(`${key}: its label stays: ${stays}`);
      log(`${key}: it waits for what was asked`);
      store.tookProposal(jobId, null);
      return false;
    }
    // What is filed already is gone on with: the rest of it belongs to that.
    if (filed.length === 0) {
      // A person has completed it, or it was put in before a crash.
      if ("spec" in (await this.judge(t.description))) {
        if (first?.whole) store.acceptedProposal(jobId, true);
        await this.askAll(t, jobId, questions);
        const no = await this.markReady(key);
        if (no !== null) await this.sayBecame(job, "not-taken", no);
        return took(no ?? (first?.whole ? null : "a person has completed it"));
      }
      if (versionOf(t) !== last.madeFrom) {
        if (this.o.proposes) {
          log(`${key}: it was changed since an agent read it, and is worked out anew`);
          store.proposeAnew(jobId, this.now() + REWRITE_MS);
          return false;
        }
        const no = notTaken("the ticket was changed since an agent read it.");
        await this.sayBecame(job, "not-taken", no);
        return took(no);
      }
      // The ticket itself waits by its own label. Those below it have no word of what blocks it.
      const dropped = first?.whole ? [] : droppedBefore(t.before);
      const open = first?.whole ? [] : openBefore(t.before);
      if (dropped.length + open.length > 0) {
        const what = [...dropped, ...open].join("\n");
        const why =
          dropped.length > 0 ? dropped : [`This ticket is blocked by ${open.join(", ")}.`];
        const body = `${why.join("\n")}\n\nOnce that's resolved, the tickets the factory planned are filed under this one automatically and agents start on them. Leave the \`${NEEDS_SPEC}\` label on.`;
        await this.sayWaiting(key, `waits-below/${what}`, what, body);
        return true;
      }
    }
    // Before the work is taken: after that the ticket no longer says that anything is to be asked.
    await this.askAll(t, jobId, questions);
    const no = first?.whole
      ? await this.takeWhole(t, jobId, first)
      : // Not only by its job: one that was filed for what the ticket said before is another.
        await this.file(t, jobId, `job-${jobId}/${last.madeFrom}`, tickets);
    if (no === "again") return false;
    if (no !== null) await this.sayBecame(job, "not-taken", no);
    return took(no);
  }

  /** Puts it into the ticket, which an agent can then start on. Says why it cannot be; null when it is. */
  private async takeWhole(t: Ticket, jobId: number, p: ProposedTicket): Promise<string | null> {
    const { store, tracker, target } = this.o;
    const text = await this.judging((invariants) =>
      accepted(t.description, p, { classes: target.classes, invariants }),
    );
    if ("gaps" in text)
      return notTaken(`it does not fit any more.\n\n${text.gaps.map((g) => `- ${g}`).join("\n")}`);
    // Kept before it is done: after a crash the text is there because it was put in then, not
    // because nothing lacked.
    store.acceptedProposal(jobId, false);
    const refused = await refusal(() => tracker.describe(t.key, text.text, t.description));
    return refused === undefined ? this.markReady(t.key) : notTaken(refused);
  }

  /**
   * Who answers for a ticket: the person who filed it, or
   * the target's decider when the factory filed it or Linear does not say.
   */
  private async deciderOf(t: Ticket): Promise<string> {
    const { tracker, target, log } = this.o;
    if (t.creator === null) return target.decider;
    const self = await tracker.self().catch((e) => {
      log(`${t.key}: who the factory is in the tracker cannot be read: ${(e as Error).message}`);
      return null;
    });
    return self === null || t.creator === self ? target.decider : t.creator;
  }

  /**
   * Asks all of what a proposal could not settle in one DECISION ticket,
   * linked to the ticket, and watches it from then on. Filed once.
   */
  /**
   * Says how they were asked: `watched` in a DECISION ticket that the poll
   * watches, `comment` on the ticket when the tracker refused that for good (a
   * person then adds the label), `none` when there was nothing to ask or the
   * ticket is gone.
   */
  private async askAll(
    t: Ticket,
    jobId: number,
    questions: readonly Decision[],
  ): Promise<"watched" | "comment" | "none"> {
    if (questions.length === 0) return "none";
    const { tracker, store, log } = this.o;
    const question = redact(questionsTitle(questions, t.title));
    const body = redact(questionsBody(questions, t.key));
    // One ticket for each round of them: a later round with the same title is filed anew.
    const about = `job-${jobId}/questions`;
    let filed: Filed | null;
    try {
      const decider = await this.deciderOf(t);
      filed = await tracker.decision(t.key, { question, body, decider, about });
    } catch (e) {
      if (!(e instanceof TrackerError) || e.later) throw e;
      // Refused for good: a person has to see the questions all the same, and answer them here.
      const why = `These questions couldn't be filed as a ticket of their own (${e.message}), so they're asked here instead. Add the answers to this ticket's description, then put the \`${READY}\` label back on.`;
      await tracker.comment(t.key, `${about}/refused`, `${why}\n\n${body}`);
      log(`${t.key}: a DECISION ticket was refused: ${e.message}`);
      return "comment";
    }
    if (!filed) return "none";
    // Watched also when it is closed already: an answer is read from a closed one all the same.
    // One that is closed already was answered before it was recorded: every answer counts.
    const at = filed.closed ? 0 : undefined;
    store.asked({ key: filed.key, url: filed.url, ticket: t.key, jobId, kind: "proposal" }, at);
    log(`${t.key}: asked in ${filed.key}`);
    return "watched";
  }

  /**
   * Looks whether a DECISION ticket is answered. Done with an answer: it goes
   * into the ticket it came from, and the work goes on by itself. Cancelled or
   * gone: that ticket hears that the part will not be done. Done without an
   * answer: the DECISION ticket is asked for one, once.
   */
  private async watch(ask: Ask): Promise<void> {
    const { store, log } = this.o;
    try {
      await this.see(ask);
    } catch (e) {
      // Refused for good about one ticket, it would be tried every poll without a word to anybody.
      if (!(e instanceof TrackerError) || e.later || e.whose !== "ticket") throw e;
      const why = e.message;
      const body = `The answer from [${ask.key}](${ask.url}) couldn't be copied here automatically: ${why}. Add the answer to this ticket's description, then put the \`${READY}\` label back on.`;
      const no = await refusal(() => this.remarkOn(ask, `asked/${ask.key}/refused`, body));
      if (no !== undefined) log(`${ask.ticket}: nobody could be told of ${ask.key} either: ${no}`);
      store.endAsk(ask.key, "dropped", null);
      log(`${ask.ticket}: ${ask.key} could not be carried on: ${why}`);
    }
  }

  private async see(ask: Ask): Promise<void> {
    const { store, tracker, log } = this.o;
    const d = await this.read(ask.key);
    if (d && d.end === null) return;
    if (!d || d.end === "dropped") {
      const was = d ? "was cancelled" : "is gone";
      await this.remarkOn(
        ask,
        `asked/${ask.key}/dropped`,
        `[${ask.key}](${ask.url}) ${was}, so its question was never settled. Add \`${READY}\` to this ticket to have the work planned again.`,
      );
      store.endAsk(ask.key, "dropped", null);
      log(`${ask.ticket}: ${ask.key} ${was}`);
      return;
    }
    // What people wrote there since it was asked; not the factory's own words, nor an integration's.
    // A while before it was recorded: the tracker's clock is not this host's.
    const answers = await tracker.answers(ask.key, [NO_ANSWER], ask.askedAt - SKEW_MS);
    if (answers.length === 0) {
      if (ask.nudged) return;
      await tracker.comment(
        ask.key,
        NO_ANSWER,
        "This was marked Done without an answer. Add the answer as a comment here: the factory reads it from there and picks the work back up.",
      );
      store.nudgedAsk(ask.key);
      return;
    }
    const answer = redact(answers.join("\n\n"));
    const how = await this.carry(ask, answer);
    if (how === "wait") return;
    store.endAsk(ask.key, "answered", answer);
    const said = {
      on: "is answered, and the work goes on",
      parts: "is answered, and it went into the parts filed for the ticket",
      told: "is answered, and the ticket was told what to do",
      over: "is answered, and its ticket was closed by a person or is gone",
    } as const;
    log(`${ask.ticket}: ${ask.key} ${said[how]}`);
    // What said it waits for that answer says so no more.
    const last = store.newest(ask.ticket);
    if (last)
      await this.showProgress(last).catch((e) => log(`${ask.ticket}: ${(e as Error).message}`));
  }

  /**
   * Writes the answer into the ticket the question came from, once, for the
   * next agent reads only that, and has the work go on. `wait`: a job still has
   * the ticket, and the work goes on once that has ended. `told`: the ticket
   * says what a person has to do. `over`: a person closed it, or it is gone.
   */
  private async carry(
    ask: Ask,
    answer: string,
  ): Promise<"on" | "wait" | "told" | "over" | "parts"> {
    const { store, tracker, states } = this.o;
    let t = await this.read(ask.ticket);
    if (!t || t.gone) return "over";
    // Split for size: agents work on the parts that this question's own proposal filed, and each
    // reads only its own ticket. The answer goes into every one of them still to be done, also when
    // a person has closed the ticket itself, which goes on following them and is not proposed anew
    // (one ticket's worth of work, filed under it). When none is still to be done, the
    // ticket itself takes the answer as before, and what is left is worked out anew from it.
    if (ask.kind === "proposal" && (await this.carryIntoParts(ask, t.key, answer))) {
      if (!t.closed) await this.carryIntoTicket(ask, t, answer);
      return "parts";
    }
    if (t.closed && ask.kind !== "reading") {
      // A merge may close it while its person had not answered yet; one that a person closed stays.
      const isMerged = t.end === "done" && store.newest(t.key)?.state === "done";
      if (!isMerged) return "over";
      const isBack = await tracker.move(t.key, states.review, [states.done]);
      t = await this.read(ask.ticket);
      if (!t || t.gone) return "over";
      if (!isBack || t.closed) {
        // In a state that ends it other than Done: the answer is said there, for a person to act on.
        await tracker.comment(
          t.key,
          `asked/${ask.key}/closed`,
          `[${ask.key}](${ask.url}) is answered, after this ticket was closed:\n\n${answer
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n")}\n\nOpen this ticket and add \`${READY}\` for the factory to go on by it.`,
        );
        return "told";
      }
    }
    await this.carryIntoTicket(ask, t, answer);
    if (ask.kind === "reading") {
      // The work went on by a proposed reading and is in a pull request, merged or not: whether the
      // answer changes it is for whoever reviews that, who is told here.
      await tracker.comment(
        t.key,
        `asked/${ask.key}/answered`,
        `[${ask.key}](${ask.url}) has been answered, and the answer is now in this ticket. Its pull request was built on the proposed answer, so check whether it needs to change. Add \`${READY}\` to have an agent make the change.`,
      );
      return "told";
    }
    // What a pull request went by is changed by a run of its own, once the one it is in has ended.
    if (store.newest(t.key, "open")) return "wait";
    // Where a person has put another label meanwhile, theirs stays, and they are told.
    if (await tracker.label(t.key, READY, [BLOCKED, NEEDS_SPEC])) return "on";
    await tracker.comment(
      t.key,
      `asked/${ask.key}/not-begun`,
      `[${ask.key}](${ask.url}) has been answered, and the answer is now in this ticket. Nothing will start on its own, because another \`agent:\` label is on this ticket. Remove it and add \`${READY}\`.`,
    );
    return "told";
  }

  /** The answer as the ticket keeps it: a section of its own, under its link. */
  private decided(ask: Ask, description: string, answer: string): string {
    const said = answer
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    return `${description.trim()}\n\n## Decided in [${ask.key}](${ask.url})\n\n${said}\n`;
  }

  /** Into the ticket the question came from, once: also after a crash in between, by its link. */
  private async carryIntoTicket(ask: Ask, t: Ticket, answer: string): Promise<void> {
    if (ask.carried || t.description.includes(`(${ask.url})`)) return;
    await this.o.tracker.describe(t.key, this.decided(ask, t.description, answer), t.description);
    this.o.store.carriedAsk(ask.key);
  }

  /**
   * Into each part that the question's own proposal filed. Whether any of them is still to be
   * done and took it: when none is, the ticket itself is what goes on. A part that refuses it for
   * good does not keep it from the others, and the ticket says which one that was.
   */
  private async carryIntoParts(ask: Ask, parent: string, answer: string): Promise<boolean> {
    const { store, tracker, log } = this.o;
    let took = false;
    const refused: string[] = [];
    for (const key of store.partsFiledBy(ask.jobId))
      try {
        took = (await this.carryIntoPart(ask, parent, key, answer)) || took;
      } catch (e) {
        if (!(e instanceof TrackerError) || e.later || e.whose !== "ticket") throw e;
        refused.push(key);
        log(`${parent}: ${ask.key} could not go into ${key}: ${e.message}`);
      }
    if (refused.length > 0)
      await tracker.comment(
        parent,
        `asked/${ask.key}/refused-parts`,
        `[${ask.key}](${ask.url}) has been answered, but the answer couldn't be added to ${refused.join(", ")}. Please add it there by hand, since the agent on each of those only reads its own ticket.`,
      );
    return took;
  }

  /**
   * The answer into one part, once, by its link. Whether the part is still to be done. One that a
   * person gave up, or that is gone, is passed over and logged; one whose work had begun, merged
   * or not, is told that the answer came after.
   */
  private async carryIntoPart(
    ask: Ask,
    parent: string,
    key: string,
    answer: string,
  ): Promise<boolean> {
    const { store, tracker, log } = this.o;
    const p = await this.read(key);
    const last = store.newest(key);
    const isGivenUp = last?.state === "closed" || (p?.closed === true && last?.state !== "done");
    if (!p || p.gone || isGivenUp) {
      const why = p && !p.gone ? "it was given up" : "it is gone, or not to be read";
      log(`${parent}: ${ask.key} does not go into ${key}: ${why}`);
      return false;
    }
    if (!p.description.includes(`(${ask.url})`))
      await tracker.describe(key, this.decided(ask, p.description, answer), p.description);
    if (last && (last.pull !== null || BEGUN.includes(last.state)))
      await tracker.comment(
        key,
        `asked/${ask.key}/begun/${key}`,
        `[${ask.key}](${ask.url}) was answered after work on this ticket had already started, and the answer is now in this ticket. Check whether its pull request needs to change, and add \`${READY}\` to have an agent make the change.`,
      );
    return last?.state !== "done";
  }

  /**
   * Marks resolved what the ticket's earlier jobs said when they stopped. One that the tracker
   * refuses is logged and left: it says nothing wrong, only something old.
   */
  private async resolveStops(job: Job): Promise<void> {
    const { store, tracker, log } = this.o;
    // Each time a job stopped it left a comment, under the state it stopped in: one that was
    // opened again after it was closed has its closed comment as well. This job's own count too,
    // once it has gone on from them: a blocked one whose pull request was merged is done.
    // Each time it stopped is a comment of its own (see stopAbout), so each is folded away.
    const stops = store
      .jobsOf(job.ticket)
      .filter((j) => j.id <= job.id)
      .flatMap((j) => {
        const states = store
          .events(j.id)
          .flatMap((e) => (e.step === "state" ? [e.data?.state as JobState] : []));
        return STOPPED.flatMap((s) => {
          const times = Math.max(states.filter((x) => x === s).length, j.state === s ? 1 : 0);
          return Array.from({ length: times }, (_, i) => ({
            id: j.id,
            about: stopAbout(j.id, s, i + 1),
          }));
        });
      })
      .filter(({ about }) => !this.resolved.has(`${job.ticket} ${about}`));
    for (const { id, about } of stops) {
      const key = `${job.ticket} ${about}`;
      // Never more than a log line, once: an old comment left unfolded says nothing wrong.
      // Kept only once it is resolved: one not written yet may be by the next change.
      await tracker.resolve(job.ticket, about).then(
        (isResolved) => {
          if (isResolved) this.resolved.add(key);
        },
        (e: Error) => {
          if (this.unresolvable.has(key)) return;
          this.unresolvable.add(key);
          log(`${job.ticket}: job ${id}'s stop comment stays as it is: ${e.message}`);
        },
      );
    }
  }

  /** A word on the ticket a question came from. */
  private async remarkOn(ask: Ask, about: string, body: string): Promise<void> {
    await this.o.tracker.comment(ask.ticket, about, body);
  }

  /** Says why an agent cannot start on the ticket itself; null when one can. */
  private async markReady(key: string): Promise<string | null> {
    let isReady = false;
    const refused = await refusal(async () => {
      isReady = await this.o.tracker.label(key, READY, [NEEDS_SPEC]);
    });
    if (isReady) return null;
    return notTaken(refused ?? "it has another `agent:` label, which has to come off first.");
  }

  /**
   * Files them below the ticket and marks each ready. Says how far that came
   * when it cannot be done; null when it is, and "again" when a person has
   * stopped it, which the next look at the ticket shows.
   */
  private async file(
    t: Ticket,
    jobId: number,
    about: string,
    all: ProposedTicket[],
  ): Promise<string | null> {
    const { store, tracker, log } = this.o;
    const parts = all.map((p) => ({ title: p.title, body: bodyOf(p), after: p.after }));
    const filed: string[] = [];
    const begun: string[] = [];
    let isOrdered = false;
    let isStopped = false;
    const refused = await refusal(async () => {
      const keys = await tracker.split(t.key, about, parts, (key, nth) => {
        filed.push(key);
        store.filedProposal(jobId, nth, key);
      });
      isOrdered = true;
      // That took a while, and nothing has begun yet.
      const now = keys && (await tracker.ticket(t.key));
      isStopped = !now || now.gone || now.closed || !now.labels.includes(NEEDS_SPEC);
      if (isStopped) return;
      for (const key of filed) {
        // One that has a label of the factory's by now was begun before a crash. One that is
        // gone a person did not want.
        const isSo =
          (await tracker.label(key, READY, [])) || (await this.read(key))?.gone === false;
        if (isSo) begun.push(key);
        else log(`${key}: it is gone, and not begun`);
      }
      // Nobody works on the ticket itself, whatever label a person has put there meanwhile.
      await tracker.label(t.key, null, AGENT_LABELS);
      // But its work has begun, below it, and it shows how far that is.
      // From In Review as well: an earlier round left it there while its question waited, and a
      // person's In Review is no different now that its parts are begun, as `showState` does
      // for a running job. Another state a person chose stays, and is said.
      const { waiting, working, review } = this.o.states;
      if (!(await tracker.move(t.key, working, [...waiting, review])))
        log(`${t.key}: stays where a person put it, not ${working}`);
    });
    if (isStopped) return "again";
    if (refused === undefined) {
      log(`${t.key}: filed below it as proposed: ${filed.join(", ")}`);
      return null;
    }
    if (filed.length === 0) return notTaken(refused);
    // Nothing is worked out for it any more. A state that was lost would have all of it filed again.
    const stays = await refusal(() => tracker.label(t.key, null, AGENT_LABELS));
    if (stays !== undefined) log(`${t.key}: its label stays: ${stays}`);
    const missing = all.slice(filed.length).map((p) => `"${p.title}"`);
    return `The factory could not do all that it worked out for this ticket: ${refused}

- Filed below it: ${filed.join(", ")}
- Of those, marked for an agent: ${begun.join(", ") || "none"}${missing.length > 0 ? `\n- Not filed: ${missing.join(", ")}` : ""}${isOrdered ? "" : "\n- Which of them comes after which may not be set"}

Add \`${READY}\` to each of those that is to be worked on. On this ticket, that label has all of it worked out and filed once more: close those first.`;
  }

  /** Says what became of a proposal. A ticket that takes no word at all keeps nothing from going on. */
  private async sayBecame(
    job: Job,
    what: string,
    body: string,
    short = "The work the factory planned for this ticket didn't start as expected.",
  ): Promise<void> {
    const refused = await refusal(() => this.remark(job, what, body, short));
    if (refused !== undefined) this.o.log(`${job.ticket}: ${refused}`);
  }

  private judge(text: string): Promise<ReturnType<typeof readTicket>> {
    return this.judging((invariants) => readTicket(text, this.o.target.classes, invariants));
  }

  private async judging<T>(act: (invariants: ReadonlySet<string>) => T): Promise<T> {
    try {
      return act(await this.o.invariants());
    } catch (e) {
      // Whatever a ticket says is a gap. What is thrown is wrong for every one.
      throw new NoInvariants(`no ticket can be judged: ${(e as Error)?.message || e}`);
    }
  }

  private lastTold(job: Job) {
    return this.o.store.events(job.id).findLast((e) => e.step === "told");
  }

  /** Whether the ticket has had its time to show what it was last told about the job. */
  private isSettled(job: Job): boolean {
    const told = this.lastTold(job)?.at ?? 0;
    return this.now() - Math.max(job.since, told) >= this.o.tracker.settleMs;
  }

  /** Moves a job that no worker has. */
  private put(
    job: Job,
    to: Exclude<JobState, "queued" | "running" | "draft_open">,
    reason?: string,
    about?: About,
  ): ReturnType<Store["move"]> {
    const moved = this.o.store.move(job.id, job.state, to, reason, about);
    if (moved === "moved") {
      this.heads.delete(job.id);
      this.unread.delete(job.id);
      this.o.log(
        `${job.ticket}: job ${job.id} is ${to}${reason ? `, ${reason.split("\n")[0]}` : ""}`,
      );
    }
    return moved;
  }

  /** How long CI has had the commit, as far as this has seen: a person may push later than the factory. */
  private ciTime(job: Job, head: string): number {
    const now = this.now();
    let seen = this.heads.get(job.id);
    if (seen?.head !== head) {
      seen = { head, at: now };
      this.heads.set(job.id, seen);
    }
    // Started anew, it has all of its time again, also when the forge's answer to that got lost.
    const anew = this.o.store.events(job.id).findLast((e) => e.step === `effect:${RERUN}`);
    return now - Math.max(job.since, seen.at, anew?.data?.commit === head ? anew.at : 0);
  }

  /** Moves a job nobody is working on to where its pull request is, or to a person if that cannot be read. */
  private async pull(job: Job): Promise<void> {
    try {
      await this.look(job);
      this.unread.delete(job.id);
    } catch (e) {
      // Refused, it is the factory's trouble. In any other state a person has the pull request already.
      if (!(e instanceof ForgeError) || e.refused || job.state !== "full_ci") throw e;
      const since = this.unread.get(job.id) ?? this.now();
      this.unread.set(job.id, since);
      const { ciMaxMs } = this.o;
      if (this.now() - since < ciMaxMs) throw e;
      const why = `Pull request ${job.pull} or its CI couldn't be read for ${minutes(ciMaxMs)} minutes: ${e.message}`;
      this.put(job, "blocked", why);
    }
  }

  private async look(job: Job): Promise<void> {
    const { store, forge, ciStartMs, ciMaxMs, maxFollowUps, log } = this.o;
    const pr = await forge.pull(job.pull as number).catch(goneAsNull);
    if (!pr) return void this.put(job, "closed", PULL_GONE);
    if (pr.merged) return void this.put(job, "done");
    if (!pr.open) {
      // Closed by the factory itself to start CI anew, and not opened again before a crash.
      // Only for the commit it is at: a close since is a person's.
      const began = this.reopened(job, pr.head, "started");
      const ended = began && this.reopened(job, pr.head, "done");
      if (began && !ended) {
        let isOpen = false;
        try {
          isOpen = await forge.reopen(pr.number, { isBack: true });
        } catch (e) {
          // Refused for good, it would be tried every poll: the job ends, and says why.
          if (!(e instanceof ForgeError) || e.later) throw e;
        }
        this.o.store.effect(job.id, REOPEN, "done", { ...began.data, gaveUp: !isOpen });
        if (isOpen) return;
      }
      return void this.put(job, "closed", PULL_CLOSED);
    }
    if (job.state !== "full_ci" && job.state !== "in_review") return;
    // What a person wants changed comes before what CI says: its next run is of the changed code.
    const known = store.reviewed(pr.number);
    const asked = await whatIsAsked(forge, pr.number, (id) => !known.includes(id));
    if (asked) {
      const { by, reviews, brief } = asked;
      return void this.put(job, "follow_up", `${by} asked for changes`, { reviews, brief });
    }
    if (job.state === "in_review") return;

    const waited = this.ciTime(job, pr.head);
    const isLate = waited >= ciMaxMs;
    // Marked as CI's: another go then has CI judge the same commit again, not an agent.
    const stuck = (why: string) =>
      void this.put(job, "blocked", `${why}\n${pr.url}`, { byCi: true });
    const counts = (name: string) => !this.o.target.ignoreChecks?.test(name);
    const { state, failed, waiting } = await forge.checks(pr.head, this.checks, counts);
    if (state === "failed") {
      // Red checks that name a run, where no run of the pull request tested this commit at all:
      // they came from a run of an older commit, for the forge's pull request is behind its
      // branch. A close and a reopen does not mend that; a push does, and merging the
      // protected branch in is one. Asked first: checks of this commit that never come would
      // otherwise be waited for until CI counts as late, and then nothing mends it.
      const isOutOfStep = async () => {
        const runs = await forge.runs(pr.head);
        const theirs = new Set(runs.map((r) => r.number));
        return (
          !runs.some((r) => r.event === "pull_request") &&
          failed.some((f) => f.run !== null && !theirs.has(f.run))
        );
      };
      if (await isOutOfStep()) {
        if (this.resynced(job, pr.head)) return stuck(outOfStep(pr.head, "it was tried once"));
        const came = await forge.updateBranch(pr.number);
        // After the answer: an error that may pass is tried again at the next poll.
        this.o.store.effect(job.id, RESYNC, "done", { commit: pr.head, came });
        if (came === "merged") {
          this.o.log(`${job.ticket}: PR ${pr.number} was behind its branch; main merged in`);
          return;
        }
        if (came === "over") return;
        return stuck(outOfStep(pr.head, RESYNC_SAYS[came]));
      }
      // A check that fails by the change is fixed at once: what still runs would say no more than
      // the fix's own run does. Anything else waits until every check has
      // spoken, for the forge starts no run anew before it has ended.
      const early =
        waiting.length > 0 && !isLate ? await this.whyRed(failed, pr.head, false, true) : null;
      // Only by a log that says so: a check from outside this forge's runs has none to read.
      const isByChange = early !== null && early.runs.length === 0 && early.links !== "";
      if (waiting.length > 0 && !isLate && !isByChange) return;
      const red = isByChange ? early : await this.whyRed(failed, pr.head, isLate);
      if (!red) {
        if (!isLate) return;
        // A whole pipeline can fail at once (33 checks on one pull request, 2026-12-19): a few named and
        // the rest counted keeps the ticket's comment readable.
        // A check that failed comes before one that errored or was cancelled, and the count of each
        // status stays: many cancelled checks call for a new run, not for reading code.
        const named = (f: { name: string; status: string }) => `${f.name} (${f.status})`;
        const first = [...failed].sort(
          (a, b) => Number(b.status === "failure") - Number(a.status === "failure"),
        );
        const tally = [...Map.groupBy(failed, (f) => f.status)]
          .map(([status, all]) => `${all.length} ${status}`)
          .join(", ");
        const after = `CI is still red after ${minutes(ciMaxMs)} minutes, and none of its jobs shows why`;
        if (failed.length <= SHOWN) return stuck(`${after}: ${failed.map(named).join(", ")}.`);
        this.o.log(`${job.ticket}: PR ${pr.number} red checks: ${failed.map(named).join(", ")}`);
        const some = first.slice(0, SHOWN).map(named).join(", ");
        return stuck(
          `${after}. ${failed.length} checks didn't pass (${tally}), including ${some} and ${failed.length - SHOWN} more.`,
        );
      }
      if (red.runs.length > 0) {
        // The forge starts none anew that has not ended.
        if (red.runs.some((r) => !r.ended))
          return stuck(
            `CI hasn't finished after ${minutes(ciMaxMs)} minutes, and what has failed so far isn't caused by the change: ${red.what}.\n\n${red.links}\n`,
          );
        const left = red.runs.filter(({ run }) => !this.reran(job, run.id, "done"));
        for (const { run, attempt } of left) {
          const no = await this.rerun(job, pr, run.id, attempt, red);
          // Tried every poll it would stall the ticket without a word (2026-12-19).
          if (no !== null)
            return stuck(
              `CI failed for a reason that isn't caused by the change (${red.what}), and it couldn't be restarted: ${no}\n\n${red.links}\n`,
            );
        }
        if (left.length > 0) return;
        if (!red.printed)
          return stuck(
            `CI failed again for a reason that isn't caused by the change: ${red.what}. It was already restarted once.\n\n${red.links}\n`,
          );
      }
      // A repair whose agent changed nothing (RedNotOurs) gets CI once more, no second agent: the
      // protected branch merged in when that has moved, or the red runs started anew. Red after
      // that, on this commit or the merge's, it is a person's. The agent's words go with
      // it, as its account; that it changed nothing is all the factory knows.
      const cycle = this.notOursCycle(job);
      if (cycle && (cycle.at === pr.head || (cycle.again?.to ?? null) === pr.head)) {
        const words = cycle.said
          ? `\n\nIn the agent's own words (the factory did not check this):\n\n${quoteTail(cycle.said, SAID_MAX)}`
          : "\n\nThe agent gave no reason.";
        const lead =
          "CI is red, and the agent sent to repair it changed nothing in this pull request.";
        if (cycle.again) {
          const before = cycle.again.what;
          const same =
            before === red.what ? "red the same way" : `red, now ${red.what} (before, ${before})`;
          const how =
            cycle.again.came === "merged"
              ? "The protected branch was merged in, and CI is"
              : `CI was run again${cycle.again.note ? ` (${cycle.again.note})` : ""}, and is`;
          return stuck(
            `${lead} ${how} ${same}: ${red.what}. A person has to look: at the change, at the protected branch, or at a test that fails on its own.${words}\n\n${red.links}\n`,
          );
        }
        // While the run that is red still goes on, nothing can start it anew.
        if (waiting.length > 0 && !isLate) return;
        const came = await forge.updateBranch(pr.number);
        if (came === "over") return;
        if (came === "conflict")
          return stuck(
            `${lead} The protected branch could not be merged in: ${RESYNC_SAYS.conflict}. A person has to merge it in, or say here what to do.${words}\n\n${red.links}\n`,
          );
        // The merge's own commit, read now: only a red on that one is this repair's. A person's
        // push after it is new work, repaired as any other.
        const to = came === "merged" ? (await forge.pull(pr.number)).head : undefined;
        const note =
          came === "refused"
            ? `the protected branch was not merged in: ${RESYNC_SAYS.refused}`
            : "";
        if (came !== "merged") {
          let started = 0;
          for (const { run, attempt } of await this.runsOf(pr.head, failed)) {
            const no = await this.rerun(job, pr, run.id, attempt, red, cycle.key);
            if (no !== null)
              return stuck(`${lead} CI couldn't be run again: ${no}.${words}\n\n${red.links}\n`);
            started++;
          }
          if (started === 0)
            return stuck(
              `${lead} CI can't be run again from here: the red checks (${red.what}) have no run on this forge to start anew.${words}\n\n${red.links}\n`,
            );
        }
        store.effect(job.id, NOT_OURS_AGAIN, "done", {
          commit: pr.head,
          came,
          what: red.what,
          note,
          ...(to ? { to } : {}),
        });
        const did =
          came === "merged" ? "merged the protected branch in" : "started the red CI anew";
        log(`${job.ticket}: PR ${pr.number}'s repair changed nothing: ${did}`);
        await this.sayBecame(
          job,
          `red-not-ours-${pr.head.slice(0, 10)}`,
          `${lead} So no other agent is sent: the factory ${did}${note ? ` (${note})` : ""}, once. If CI is red after that, a person is asked here.${words}`,
          lead,
        );
        return;
      }
      const why = `${REPAIRS_CI} ${red.what}`;
      const { repairs } = store.tally(job.id);
      if (repairs >= maxFollowUps)
        return stuck(
          `${why}. The agent has tried to fix it ${repairs === 1 ? "once" : `${repairs} times`}.\n\n${red.links}\n`,
        );
      const brief = [why, red.brief, this.planned(job)].filter((t) => t !== "").join("\n\n");
      return void this.put(job, "follow_up", why, { commit: pr.head, brief });
    }
    // Promotion has to start the tests. Green without them would prove nothing.
    const tests = await this.testJobs(pr.head);
    if (tests.length === 0) {
      if (waited < ciStartMs) return;
      const at = pr.head.slice(0, 10);
      return stuck(
        `No CI run with test jobs started for ${at} within ${minutes(ciStartMs)} minutes.`,
      );
    }
    if (state === "passed") {
      if (tests.includes("success")) return void this.put(job, "in_review");
      if (tests.every((status) => hasEnded({ status })))
        return stuck(
          `Every required check passed, but none of the test jobs did: ${tests.join(", ")}.`,
        );
    }
    if (isLate) {
      const what = waiting.length > 0 ? waiting.join(", ") : "the test jobs";
      stuck(`CI hasn't finished after ${minutes(ciMaxMs)} minutes. Still waiting on: ${what}.`);
    }
  }

  /**
   * Why the failed checks of a commit are red, from the CI runs they came from.
   * `runs` are those to start anew: none when any of it is the code's. Null
   * while there is more to come: a run still going, also one just started anew,
   * one the forge does not list yet, or a green one whose checks have not
   * followed. Null when it is late: no job of those runs failed.
   */
  /** `early`: also of a run that has not ended, by the jobs of it that have failed so far. */
  private async whyRed(
    failed: Checks["failed"],
    commit: string,
    isLate: boolean,
    early = false,
  ): Promise<(Omit<RedCi, "by"> & { runs: RedRun[] }) | null> {
    const { forge, target } = this.o;
    const numbers = new Set(failed.map((f) => f.run));
    const causes: (RedCi & RedRun)[] = [];
    for (const run of await forge.runs(commit)) {
      if (!numbers.has(run.number)) continue;
      const jobs = await forge.jobs(run.id);
      const ended = jobs.every(hasEnded);
      if (!isLate && !ended && !early) return null;
      numbers.delete(run.number);
      const why = await whyRed(forge, jobs, target.gateJobs);
      const attempt = Math.max(...jobs.map((j) => j.attempt));
      if (why) causes.push({ ...why, run, attempt, ended });
      else if (!isLate) return null;
    }
    if (!isLate && [...numbers].some((n) => n !== null)) return null;
    const codes = causes.filter((c) => c.by === "code");
    const its = codes.length > 0 ? codes : causes;
    if (its.length === 0) {
      // Said by something else than a CI run of this forge: only its name is known here.
      const others = failed.filter((f) => f.run === null);
      if (others.length === 0) return null;
      const what = others.map((f) => `${f.name} (${f.status})`).join(", ");
      return { what, printed: false, links: "", brief: "It has no log here.", runs: [] };
    }
    return {
      printed: its.every((c) => c.printed),
      what: its.map((c) => c.what).join("; "),
      links: its.map((c) => c.links).join("\n"),
      brief: its.map((c) => c.brief).join("\n\n"),
      runs: codes.length > 0 ? [] : causes,
    };
  }

  /** What the job's last run set out to do, for the one that repairs its work. */
  private planned(job: Job): string {
    const last = this.o.store
      .events(job.id)
      .findLast((e) => e.step === "plan" && e.status === "done");
    const { files, tests } = (last?.data ?? {}) as Partial<Plan>;
    if (!files?.length) return "";
    const shown = (tests ?? []).map((t) => `- ${t.path} shows: ${t.shows}`);
    const all = [`The last run planned to change: ${files.join(", ")}.`, ...shown].join("\n");
    return redact(all).slice(0, 6_000);
  }

  /** The job's last start anew of a CI run, if it got that far. */
  /** The record of a reopen of the job's PR for this commit, or for any commit when it is null. */
  private reopened(job: Job, commit: string | null, status: "started" | "done") {
    return this.o.store
      .events(job.id)
      .findLast(
        (e) =>
          e.step === `effect:${REOPEN}` &&
          e.status === status &&
          (commit === null || e.data?.commit === commit),
      );
  }

  /**
   * The repair of red CI whose agent changed nothing, while no repair has begun since: the commit
   * it was at, what the agent said, and how CI was run again for it once, if it was.
   */
  private notOursCycle(job: Job) {
    const events = this.o.store.events(job.id);
    const at = events.findLastIndex((e) => e.step === `effect:${NOT_OURS}`);
    if (at < 0) return null;
    const after = events.slice(at + 1);
    if (after.some((e) => e.step === "state" && e.data?.state === "follow_up")) return null;
    const { commit, said } = (events[at]?.data ?? {}) as { commit?: string; said?: string };
    const again = after.findLast((e) => e.step === `effect:${NOT_OURS_AGAIN}`)?.data as
      | { came: string; what: string; note?: string; to?: string }
      | undefined;
    // Its own reruns are told apart from any other of the same run, before it or in a later one.
    return { at: commit, said, again, key: `not-ours-${at}` };
  }

  /** The CI runs of a commit that hold its red checks, each with the attempt it is at. */
  private async runsOf(commit: string, failed: Checks["failed"]) {
    const { forge } = this.o;
    const numbers = new Set(failed.map((f) => f.run));
    const out: { run: Run; attempt: number }[] = [];
    for (const run of await forge.runs(commit)) {
      if (!numbers.has(run.number)) continue;
      const jobs = await forge.jobs(run.id);
      out.push({ run, attempt: Math.max(1, ...jobs.map((j) => j.attempt)) });
    }
    return out;
  }

  private resynced(job: Job, commit: string) {
    return this.o.store
      .events(job.id)
      .some((e) => e.step === `effect:${RESYNC}` && e.data?.commit === commit);
  }

  private reran(job: Job, run: number, status: "started" | "done", key?: string) {
    return this.o.store
      .events(job.id)
      .findLast(
        (e) =>
          e.step === `effect:${RERUN}` &&
          e.status === status &&
          e.data?.run === run &&
          e.data?.key === key,
      );
  }

  /**
   * Starts a CI run anew, once: after a crash between the two records the forge
   * is asked whether it was. A rerun that the forge refuses the factory is done
   * by a close and a reopen of the pull request. Says why neither could be;
   * null when one was. What may pass by itself is thrown, for the next poll.
   */
  private async rerun(
    job: Job,
    pr: { number: number; head: string },
    run: number,
    attempt: number,
    red: Pick<RedCi, "what">,
    /** A rerun's own name, apart from other reruns of the same run (a repair that changed nothing). */
    key?: string,
  ): Promise<string | null> {
    const { store, forge, log } = this.o;
    const commit = pr.head;
    const begun = this.reran(job, run, "started", key);
    const after = begun ? (begun.data?.attempt as number) : attempt;
    const by = key ? { key } : {};
    if (!begun)
      store.effect(job.id, RERUN, "started", { commit, run, attempt, why: red.what, ...by });
    let how = "";
    try {
      await forge.rerun(run, after);
    } catch (e) {
      if (!(e instanceof ForgeError) || e.later) throw e;
      // Only what the account may not do is done another way: a run that is gone is no reason.
      if (!(e.refused || e.status === 403)) return e.message;
      // A reopen starts a run with a new number, which no rerun record covers: once for a commit.
      if (this.reopened(job, commit, "done"))
        return `${e.message}; it was started anew by a reopen once already, and failed again`;
      // Kept before the close: a PR that the factory closed itself is opened again, not given up.
      const ofIt = { commit, pull: pr.number };
      store.effect(job.id, REOPEN, "started", ofIt);
      try {
        if (!(await forge.reopen(pr.number))) {
          // Not open: a person closed it meanwhile, and the factory closed nothing.
          store.effect(job.id, REOPEN, "done", { ...ofIt, gaveUp: true });
          return `the pull request is not open (${e.message})`;
        }
      } catch (r) {
        // What may pass by itself stays begun: the next look opens again what the factory closed.
        if (!(r instanceof ForgeError) || r.later) throw r;
        store.effect(job.id, REOPEN, "done", { ...ofIt, gaveUp: true });
        // Half of it may be done: the person who looks next is told where the PR stands.
        return `${e.message}; and a reopen: ${r.message}. The factory may have closed the pull request in doing so: open it again if it is closed.`;
      }
      store.effect(job.id, REOPEN, "done", ofIt);
      how = ", by a close and a reopen";
    }
    store.effect(job.id, RERUN, "done", { commit, run, attempt: after, ...by });
    log(`${job.ticket}: CI run ${run} is started anew${how}: ${red.what}`);
    return null;
  }

  /** What the test jobs say in the newest full run for a commit that has any. */
  private async testJobs(commit: string): Promise<string[]> {
    const { forge, target } = this.o;
    for (const run of await forge.runs(commit)) {
      if (run.draft !== false) continue;
      const tests = (await forge.jobs(run.id)).filter((j) => target.testJobs.test(j.name));
      if (tests.length > 0) return tests.map((t) => t.status);
    }
    return [];
  }

  /** Says why a job ended. What the tracker will not print must not leave the ticket without a word. */
  private async remark(
    job: Job,
    what: string,
    body: string,
    short = "The agent stopped and needs a person.",
  ): Promise<void> {
    const { tracker, store } = this.o;
    const stop = STOPPED.find((s) => stopWord(s) === what);
    // A comment is written once under what it is about, and one that was folded away is not
    // written again: a job that stops in a state once more says so under a new one.
    const times = stop
      ? store.events(job.id).filter((e) => e.step === "state" && e.data?.state === stop).length
      : 0;
    const about = stop ? stopAbout(job.id, stop, Math.max(times, 1)) : `job-${job.id}/${what}`;
    try {
      await tracker.comment(job.ticket, about, body);
    } catch (e) {
      if (!isTickets(e)) throw e;
      this.o.log(`${job.ticket}: ${e.message}; not shown there: ${body}`);
      await tracker.comment(
        job.ticket,
        about,
        `${short} The reason couldn't be posted here; it's in the dispatcher's log.`,
      );
    }
  }

  /**
   * Shows on the ticket what its job is doing. Everything here may be repeated.
   * Labels come first, for they are what people and the factory go by. What the
   * ticket refuses for good is given back, and does not keep the rest from it.
   */
  private async tell(job: Job): Promise<{ refused: string | undefined; stale: boolean }> {
    const { state, reason } = job;
    // A person ended it on the ticket itself, except for these two.
    if (state === "closed" && reason !== PULL_CLOSED && reason !== PULL_GONE) {
      // Opened again, the ticket would start by itself, and a stopped job's label would say it
      // waits for a person. A label the person has put on since stays, needs-spec too when the
      // job was not stopped: a person may have put it there to have the ticket worked out.
      const states = this.o.store.events(job.id).filter((e) => e.step === "state");
      const was = states.at(-2)?.data?.state as JobState | undefined;
      const over =
        was === "blocked" || was === "needs_spec"
          ? ([ACTIVE, BLOCKED, NEEDS_SPEC] as const)
          : ([ACTIVE] as const);
      const refused = await refusal(() => this.o.tracker.label(job.ticket, null, over));
      return { refused, stale: refused !== undefined };
    }
    const label = await refusal(() => this.showLabel(job));
    const moved = await refusal(() => this.showState(job));
    const asked: string[] = [];
    const unasked: string[] = [];
    // Refused for good: no ticket holds them, so the comment names them with the others.
    const notAsked: Decision[] = [];
    for (const open of toFile(this.o.store.events(job.id), state === "blocked")) {
      const no = await refusal(async () => {
        const where = await this.ask(job, open);
        if (where && open.decision.blocking) asked.push(where);
      });
      if (no !== undefined) {
        unasked.push(no);
        notAsked.push(open.decision);
      }
    }
    const words = await refusal(() => this.showWords(job, asked, notAsked));
    // After all that counts: how far it is shows the state that was just told.
    await this.showProgress(job).catch((e) =>
      this.o.log(`${job.ticket}: how far it is is not shown: ${(e as Error).message}`),
    );
    // The work went on: what earlier jobs said when they stopped is over, and is folded away so
    // that the ticket does not read as stopped still. Last, and never in the
    // way of what came before it.
    if (!STOPPED.includes(job.state)) await this.resolveStops(job);
    return { refused: label ?? moved ?? unasked[0] ?? words, stale: label !== undefined };
  }

  /** Asks what only a person can settle, and says where; null when the ticket it came up in is gone. */
  private async ask(job: Job, { decision: d, url }: ToFile): Promise<string | null> {
    const { tracker, store } = this.o;
    const question = redact(d.question);
    const about = `job-${job.id}/decision/${question}`;
    const body = decisionBody(d, job.ticket, url);
    // Read before: a ticket with too many links is that ticket's trouble, and no reason to ask here.
    const decider = await this.deciderOf(await tracker.ticket(job.ticket));
    let filed: Filed | null;
    try {
      // Of this job: asked again by a later one, it is a ticket of its own that is watched anew.
      filed = await tracker.decision(job.ticket, { question, body, decider, about });
    } catch (e) {
      // Refused for good, whoever's fault that is: a person has to see the question all the same.
      if (!(e instanceof TrackerError) || e.later) throw e;
      const why = `This question couldn't be filed as a ticket of its own (${e.message}), so it's asked here instead.`;
      // Under a key of its own, for the ticket may be filed after all the next time.
      await tracker.comment(job.ticket, `${about}/refused`, `${why}\n\n${body}`);
      this.o.log(`${job.ticket}: a DECISION ticket was refused: ${e.message}`);
      return IN_COMMENT;
    }
    if (!filed) return null;
    // Watched from now on: an answer has the run go on by itself, or is shown to whoever reviews.
    // Also one that is closed already: its answer is read from there all the same.
    const kind = d.blocking ? "run" : "reading";
    const at = filed.closed ? 0 : undefined;
    store.asked(
      { ...{ key: filed.key, url: filed.url }, ticket: job.ticket, jobId: job.id, kind },
      at,
    );
    // The body of a pull request that was open before does not say it.
    // Refused for good, it is said in the log: the question is filed all the same, and is not one
    // that a comment may name as filed nowhere.
    if (!d.blocking) {
      const no = await refusal(() => tracker.comment(job.ticket, about, proposedComment(d, filed)));
      if (no !== undefined)
        this.o.log(
          `${job.ticket}: the reading proposed in ${filed.key} is not on the ticket: ${no}`,
        );
    }
    return `[${filed.key}](${filed.url})${filed.closed ? ", which is already closed" : ""}`;
  }

  private async showLabel(job: Job): Promise<void> {
    const { tracker } = this.o;
    const { ticket: key, state, runs } = job;
    // Taken off by a person in the meantime: then it is not put back.
    if (state === "queued" && runs === 0)
      if (!(await tracker.ticket(key)).labels.includes(READY)) return;
    await tracker.label(key, labelOf(job), AGENT_LABELS);
  }

  /** The one comment that says how far the work is, as it is now. */
  private async showProgress(job: Job): Promise<void> {
    const { store, tracker } = this.o;
    const ask = store.openAsks(job.ticket).find((a) => a.kind === "proposal") ?? null;
    // One comment for the ticket, whichever job it is on: another go changes the one that is
    // there, not beside it. Only its newest job says how far it is.
    const jobs = store.jobsOf(job.ticket);
    if (jobs.at(-1)?.id !== job.id) return;
    // A job begun from the pull request of one before it links that from the start.
    const begunFrom =
      job.pull === null
        ? undefined
        : jobs
            .flatMap((j) => store.events(j.id))
            .findLast((e) => e.step === "pr" && e.status === "done" && e.data?.pull === job.pull)
            ?.data?.url;
    const body = progressOf(
      job,
      store.events(job.id),
      ask,
      typeof begunFrom === "string" ? begunFrom : null,
    );
    // Under the first job that had a run, which is where the comment is: one that only worked out
    // what the ticket lacked wrote none. A newer job with no run yet leaves the comment as it was.
    const first = jobs.find((j) => store.events(j.id).some((e) => e.run_id !== null)) ?? job;
    const about = `job-${first.id}/progress`;
    // By what was sent, not by what the tracker keeps: it writes Markdown in a form of its own.
    if (body === null || this.progressed.get(about) === body) return;
    await tracker.progress(job.ticket, about, body);
    this.progressed.set(about, body);
  }

  /** Whether something that was worked out for the ticket waits for its person's answer. */
  private waitsForAnswer(ticket: string): boolean {
    return this.o.store.openAsks(ticket).some((a) => a.kind === "proposal");
  }

  private async showState(job: Job): Promise<void> {
    const { waiting, working, review, done } = this.o.states;
    const atWork: [string, string[]] = [working, [...waiting, review]];
    const to: Partial<Record<JobState, [string, string[]]>> = {
      running: atWork,
      draft_open: atWork,
      full_ci: atWork,
      follow_up: atWork,
      // Its merge had closed the ticket. One that a person closed stays closed.
      blocked: this.o.store.hasFailedThere(job.id) ? [working, [...waiting, review, done]] : atWork,
      in_review: [review, [...waiting, working]],
      // Merged while its person has not answered what the proposal asked: not done yet.
      done: this.waitsForAnswer(job.ticket)
        ? [review, [...waiting, working]]
        : [done, [...waiting, working, review]],
    };
    const move = to[job.state];
    if (move) await this.o.tracker.move(job.ticket, ...move);
  }

  /**
   * What the comment says of the agent's questions that no ticket holds: those of a run that
   * ended before its pull request, and those the tracker refused to file.
   */
  private notFiled(job: Job, refused: readonly Decision[]): string {
    return notFiledText([...unfiled(this.o.store.events(job.id)), ...refused]);
  }

  private async showWords(
    job: Job,
    asked: readonly string[],
    refused: readonly Decision[] = [],
  ): Promise<void> {
    const { state, reason } = job;
    // Asked: nobody has to do more than answer, for the poll carries the answer back by itself.
    // One asked in a comment on the ticket is watched by nobody: then a person adds the label.
    const inComment = asked.includes(IN_COMMENT);
    const goesOn = inComment
      ? `Once it's answered, add the answer to this ticket's description and put the \`${READY}\` label back on.`
      : "Once it's answered there, the factory copies the answer into this ticket and picks the work back up on its own.";
    const fix =
      asked.length > 0
        ? `The question is here:\n\n${asked.map((where) => `- ${where}`).join("\n")}\n\n${goesOn}`
        : `Once that's sorted out, put the \`${READY}\` label back on to try again.`;
    // Another go that CI judges again: whoever asked for it hears why no agent went.
    if (state === "full_ci" && reason?.startsWith(CI_JUDGES_AGAIN))
      await this.remark(job, "ci-again", reason);
    if (state === "needs_spec") {
      const gaps = (reason ?? "").split("\n");
      // Without a class it is its text that lacks something, and not only what it comes after.
      const byItself =
        this.o.proposes && job.class === NO_CLASS && !this.o.store.hasProposal(job.id);
      // A round the factory ended itself, because its plan was worked out already, with that plan
      // a split whose parts are still being worked on: that is what its person needs to hear. A
      // working-out of its own, or parts that ended, are told as any ticket that lacks something.
      const isRound = !byItself && this.o.store.foundNothing(job.id);
      const all = isRound ? this.o.store.splitParts(job.ticket) : [];
      const open: string[] = [];
      for (const part of all) {
        if (part.ended) continue;
        // With no job of its own, only its ticket says whether a person gave it up.
        const t = part.hasJob ? null : await this.read(part.ticket);
        if (part.hasJob || (t && !t.gone && !t.closed)) open.push(part.ticket);
      }
      await this.remark(
        job,
        "needs-spec",
        open.length > 0
          ? splitComment(
              all.map((p) => p.ticket),
              open,
              gaps,
            )
          : gapsComment(gaps, byItself),
      );
    }
    if (state === "blocked") {
      const isReopened = this.o.store.hasFailedThere(job.id);
      const what = isReopened
        ? "This ticket was reopened, and the agent needs a person before it can go on"
        : "The agent stopped and needs a person before it can go on";
      const also = this.notFiled(job, refused);
      await this.remark(
        job,
        "blocked",
        `${what}. Here's what happened:\n\n${reason}${also}\n\n${fix}`,
      );
    }
    if (state === "closed")
      await this.remark(
        job,
        "closed",
        `The agent stopped working on this ticket because ${lowerFirst(reason ?? "its work ended")}. To have it try again, add the \`${READY}\` label.${this.notFiled(job, refused)}`,
      );
  }
}

/** The one agent label a ticket carries for its job, if any. */
function labelOf({ state }: Job): AgentLabel | null {
  if (state === "queued") return READY;
  if (state === "needs_spec") return "agent:needs-spec";
  if (state === "blocked") return "agent:blocked";
  return state === "done" || state === "closed" ? null : ACTIVE;
}

const minutes = (ms: number) => Math.round(ms / 60_000);

/** A reason, to go on in a sentence after "because". */
const lowerFirst = (s: string) =>
  // "CI", "ENG-12" and names keep their case: only a plain first word is lowered.
  /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;

/** Only this ticket is at fault, and the same call will fail again. */
const isTickets = (e: unknown): e is TrackerError =>
  e instanceof TrackerError && e.later === null && e.whose === "ticket";

/** What the ticket says to it, when that is final. */
async function refusal(act: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await act();
  } catch (e) {
    if (!isTickets(e)) throw e;
    return e.message;
  }
}

/** On the ticket, when nothing of it was begun. */
const notTaken = (why: string) =>
  `No agent will start on the plan the factory made for this ticket: ${why}

Add the \`${READY}\` label to have it planned again.`;

function goneAsNull(e: unknown): null {
  if (e instanceof PullGone) return null;
  throw e;
}

/** Whose trouble an error is; null when it is this one thing's own. */
function sourceOf(e: unknown): Source | null {
  if (e instanceof TrackerError) return e.whose === "ticket" ? null : "tracker";
  if (e instanceof ForgeError) return e.refused ? "forge" : null;
  return e instanceof NoInvariants ? "invariants" : null;
}
