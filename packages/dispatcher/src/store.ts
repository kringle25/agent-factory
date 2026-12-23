/**
 * The dispatcher's durable state (build-spec P3.1, architecture section 12):
 * one SQLite file that says which tickets are being worked, by which run, and
 * what each run has already done. A restart reads it and carries on.
 *
 * Three rules hold it together:
 *  - One worker per job. Each claim makes a new lease, every later write names
 *    it, and a write whose lease is gone is refused, so a worker that lost its
 *    job cannot go on changing it.
 *  - An expired lease is never claimed over. recover() decides first what the
 *    lost run had done, then hands the job on.
 *  - `events` is only ever added to. A step is recorded before it starts and
 *    after it ends, so a step with no ending may have happened.
 */
import { Database } from "bun:sqlite";
import { RUN_ID, type RunState } from "./proxmox/workers";
import { cleanJson, redact } from "./secrets";

/**
 * Forward-only: an entry that has shipped is never edited, a change is a new
 * entry. `PRAGMA user_version` is the number applied.
 */
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE deliveries (
     source TEXT NOT NULL,
     id TEXT NOT NULL,
     at INTEGER NOT NULL,
     PRIMARY KEY (source, id)
   ) STRICT;

   CREATE TABLE inbox (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL CHECK (kind IN ('ticket', 'pull', 'ci')),
     subject TEXT NOT NULL,
     at INTEGER NOT NULL,
     UNIQUE (kind, subject)
   ) STRICT;

   CREATE TABLE jobs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ticket TEXT NOT NULL,
     target TEXT NOT NULL,
     class TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'draft_open', 'full_ci',
       'follow_up', 'in_review', 'needs_spec', 'blocked', 'done', 'closed')),
     reason TEXT,
     change INTEGER NOT NULL DEFAULT 1,
     announced INTEGER NOT NULL DEFAULT 0,
     runs INTEGER NOT NULL DEFAULT 0,
     deaths INTEGER NOT NULL DEFAULT 0,
     not_before INTEGER NOT NULL DEFAULT 0,
     lease TEXT,
     lease_owner TEXT,
     lease_expires_at INTEGER,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     CHECK ((lease IS NULL) = (lease_expires_at IS NULL)),
     CHECK ((lease IS NULL) = (lease_owner IS NULL)),
     CHECK (lease IS NULL OR state IN ('running', 'draft_open', 'follow_up')),
     CHECK (state NOT IN ('needs_spec', 'blocked') OR coalesce(reason, '') <> '')
   ) STRICT;
   CREATE UNIQUE INDEX one_open_job_per_ticket ON jobs (ticket)
     WHERE state NOT IN ('needs_spec', 'blocked', 'done', 'closed');

   CREATE TABLE runs (
     id TEXT PRIMARY KEY,
     job_id INTEGER NOT NULL REFERENCES jobs (id),
     phase TEXT NOT NULL CHECK (phase IN ('implement', 'follow_up')),
     profile TEXT NOT NULL,
     node TEXT,
     vmid INTEGER,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     result TEXT,
     usage TEXT,
     CHECK ((ended_at IS NULL) = (result IS NULL))
   ) STRICT;
   CREATE UNIQUE INDEX one_open_run_per_job ON runs (job_id) WHERE ended_at IS NULL;

   CREATE TABLE events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     job_id INTEGER NOT NULL REFERENCES jobs (id),
     run_id TEXT REFERENCES runs (id),
     step TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('started', 'done', 'failed', 'note')),
     data TEXT,
     at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX events_by_run ON events (run_id, id);
   CREATE INDEX events_by_job ON events (job_id, id);
   CREATE TRIGGER events_no_update BEFORE UPDATE ON events
     BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
   CREATE TRIGGER events_no_delete BEFORE DELETE ON events
     BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
   -- INSERT OR REPLACE deletes the old row without firing the trigger above.
   CREATE TRIGGER events_no_replace BEFORE INSERT ON events
     WHEN EXISTS (SELECT 1 FROM events WHERE id = NEW.id)
     BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

   CREATE TABLE profiles_state (
     profile TEXT PRIMARY KEY,
     paused_until INTEGER,
     reason TEXT,
     spend_day TEXT,
     spend_usd REAL NOT NULL DEFAULT 0
   ) STRICT;

   CREATE TABLE pauses (
     source TEXT PRIMARY KEY,
     reason TEXT NOT NULL CHECK (length(reason) > 0),
     at INTEGER NOT NULL
   ) STRICT;

   CREATE TABLE upload_tokens (
     hash TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     used_at INTEGER
   ) STRICT;`,
  `ALTER TABLE jobs ADD COLUMN pull INTEGER;
   ALTER TABLE jobs ADD COLUMN ticket_id TEXT;`,
  // When a pause began; "at" is when it was last found to hold.
  `ALTER TABLE pauses ADD COLUMN since INTEGER NOT NULL DEFAULT 0;
   UPDATE pauses SET since = at;`,
  // What an agent used is in the events, a call at a time.
  `ALTER TABLE runs DROP COLUMN usage;
   DROP TABLE profiles_state;
   CREATE TABLE profile_pauses (
     profile TEXT PRIMARY KEY,
     until INTEGER,
     reason TEXT NOT NULL CHECK (length(reason) > 0)
   ) STRICT;
   CREATE INDEX events_of_agents ON events (at) WHERE step = 'agent';`,
  // Merged work that is checked again on staging, a row per job.
  `CREATE TABLE rechecks (
     job_id INTEGER PRIMARY KEY REFERENCES jobs (id),
     run TEXT,
     begun INTEGER NOT NULL DEFAULT 0,
     tries INTEGER NOT NULL DEFAULT 0,
     not_before INTEGER NOT NULL DEFAULT 0,
     claimed_until INTEGER,
     result TEXT CHECK (result IN ('held', 'failed', 'unknown')),
     what TEXT,
     ended_at INTEGER,
     told INTEGER NOT NULL DEFAULT 0,
     CHECK ((result IS NULL) = (ended_at IS NULL)),
     CHECK ((result IS NULL) = (what IS NULL))
   ) STRICT;`,
  // Each time that the protected branch was red by the code. "jobs" is a JSON list.
  `CREATE TABLE red_mains (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run INTEGER NOT NULL,
     commit_id TEXT NOT NULL,
     after TEXT,
     jobs TEXT NOT NULL,
     newest INTEGER NOT NULL,
     ticket TEXT,
     since INTEGER NOT NULL,
     ended_at INTEGER,
     ended_by TEXT CHECK (ended_by IN ('green', 'person')),
     CHECK ((ended_at IS NULL) = (ended_by IS NULL))
   ) STRICT;
   CREATE UNIQUE INDEX one_red_main ON red_mains (ended_at IS NULL) WHERE ended_at IS NULL;`,
  // Since when the work of a ticket class counts, where a person has opened it again.
  `CREATE TABLE opened_again (
     class TEXT PRIMARY KEY,
     at INTEGER NOT NULL
   ) STRICT;`,
  // What an agent proposed for a ticket that was sent back, a row per job, and
  // each ticket of it as JSON. "ticket" is its key, once the tracker has it.
  `CREATE TABLE proposals (
     job_id INTEGER PRIMARY KEY REFERENCES jobs (id),
     run TEXT,
     begun INTEGER NOT NULL DEFAULT 0,
     tries INTEGER NOT NULL DEFAULT 0,
     not_before INTEGER NOT NULL DEFAULT 0,
     claimed_until INTEGER,
     result TEXT CHECK (result IN ('proposed', 'none', 'unknown')),
     what TEXT,
     ended_at INTEGER,
     told INTEGER NOT NULL DEFAULT 0,
     CHECK ((result IS NULL) = (ended_at IS NULL)),
     CHECK ((result IS NULL) = (what IS NULL))
   ) STRICT;
   CREATE TABLE proposed_tickets (
     job_id INTEGER NOT NULL REFERENCES proposals (job_id),
     nth INTEGER NOT NULL,
     ticket TEXT,
     is_as TEXT NOT NULL,
     taken TEXT CHECK (taken IN ('as_it_was', 'changed')),
     -- A person added agent:accept and it was acted on: one nobody took says nothing of the work.
     -- 1: its text was put in; 2: the ticket lacked nothing then, and was left as it was.
     accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1, 2)),
     PRIMARY KEY (job_id, nth)
   ) STRICT;
   CREATE INDEX proposed_by_ticket ON proposed_tickets (ticket);`,
  // Which text of the ticket it was made from (versionOf). None on one from before work began by
  // it without a person: its ticket was told that nothing starts by itself, and that stays true.
  `ALTER TABLE proposals ADD COLUMN made_from TEXT;`,
  // Apart from profile_pauses: a poll ends this one, and must not end a limit with it.
  `CREATE TABLE bad_credentials (
     profile TEXT PRIMARY KEY,
     reason TEXT NOT NULL CHECK (length(reason) > 0)
   ) STRICT;`,
  // What a proposal asks a person, and each DECISION ticket that asks it, which
  // the poll watches until it is answered: then the work goes on by itself.
  `ALTER TABLE proposals ADD COLUMN questions TEXT;
   CREATE TABLE asks (
     key TEXT PRIMARY KEY,
     url TEXT NOT NULL,
     ticket TEXT NOT NULL,
     job_id INTEGER NOT NULL REFERENCES jobs (id),
     kind TEXT NOT NULL CHECK (kind IN ('proposal', 'run', 'reading')),
     asked_at INTEGER NOT NULL,
     ending TEXT CHECK (ending IN ('answered', 'dropped')),
     answer TEXT,
     ended_at INTEGER,
     nudged INTEGER NOT NULL DEFAULT 0,
     -- The answer is in the ticket it came from: written once, whatever the tracker makes of it.
     carried INTEGER NOT NULL DEFAULT 0,
     CHECK ((ending IS NULL) = (ended_at IS NULL)),
     CHECK ((ending IS 'answered') = (answer IS NOT NULL))
   ) STRICT;
   CREATE INDEX asks_by_ticket ON asks (ticket);`,
  // When something first happened, kept once: the first sign-in as the tracker's app.
  `CREATE TABLE firsts (
     what TEXT PRIMARY KEY,
     at INTEGER NOT NULL
   ) STRICT;`,
  // When a part was seen closed or gone before it had a job: the poll reads it once a day then.
  `ALTER TABLE proposed_tickets ADD COLUMN ended_at INTEGER;`,
];

/**
 * A DECISION ticket that the factory filed and watches. `kind`: what it was
 * asked in. `proposal`: what was worked out for a ticket; `run`: a run that it
 * stopped; `reading`: a run that went on by a proposed reading.
 */
export interface Ask {
  key: string;
  url: string;
  ticket: string;
  jobId: number;
  kind: "proposal" | "run" | "reading";
  askedAt: number;
  /** Asked once to say the answer, for it was done without one. */
  nudged: boolean;
  /** Its answer is written into the ticket it came from already. */
  carried: boolean;
}

/** Where work in a VM is kept that is no run of its job. */
type Aside = "rechecks" | "proposals";

/** Opens the state file, creating it or bringing it up to this version's schema. */
export function openDb(path: string, migrations = MIGRATIONS): Database {
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    // Off while migrating: changing a table means rebuilding it, and dropping
    // the old one would break the rows that point at it. Checked at the end.
    db.run("PRAGMA foreign_keys = OFF");
    db.transaction(() => {
      const { user_version: have } = db.query("PRAGMA user_version").get() as {
        user_version: number;
      };
      if (have > migrations.length)
        throw new Error(
          `${path} has schema ${have}, this version knows ${migrations.length}: deploy the version that wrote it`,
        );
      if (have === migrations.length) return;
      for (const sql of migrations.slice(have)) db.run(sql);
      const broken = db.query("PRAGMA foreign_key_check").all();
      if (broken.length > 0)
        throw new Error(`migrating ${path} broke references: ${JSON.stringify(broken)}`);
      db.run(`PRAGMA user_version = ${migrations.length}`);
    }).immediate();
    db.run("PRAGMA foreign_keys = ON");
    // SQLite answers with the mode it took, and does not fail if it is another.
    const { journal_mode: mode } = db.query("PRAGMA journal_mode = WAL").get() as {
      journal_mode: string;
    };
    if (mode !== "wal" && mode !== "memory")
      throw new Error(`${path} cannot use WAL (journal mode ${mode})`);
    // Every commit is on disk before the step it records goes ahead.
    db.run("PRAGMA synchronous = FULL");
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/** A run's steps in order (architecture section 4). */
export const STEPS = [
  "context",
  "clone",
  "toolchain",
  "workspace",
  "plan",
  "implement",
  "review",
  "verify",
  "commit",
  "handback",
  "destroy",
  "guard",
  "push",
  "pr",
  "promote",
] as const;
export type Step = (typeof STEPS)[number];
/** Results of a run that tally() counts. */
export const DONE = "done";
export const FAILED = "failed";
export const DRIFT = "drift";
/** A run whose guest agent lost its command or stopped answering (GuestAgentFault). */
export const GUEST = "guest";
/** Ends of runs that never reached an agent, or were stopped: they say nothing of the guests. */
const NO_GUEST_WORD = new Set([
  "no_room",
  "no_answer",
  "infra",
  "upstream",
  "stopped",
  "lost",
  "drift",
]);
/** The guest faults at the end of a job's runs, passing over the runs that say nothing of them. */
const guestsInARow = (results: readonly (string | null)[]): number => {
  let n = 0;
  for (const r of [...results].reverse()) {
    if (r === GUEST) n++;
    else if (r === null || !NO_GUEST_WORD.has(r)) break;
  }
  return n;
};
/** What a proposal says that ended for a ticket that has all it needs: it is worked on as it is. */
export const WORKED_AS_IT_IS = "It has all it needs, and is worked on as it is.";
/** A read that a person's change made moot: it was never told on the ticket. */
export const NOTHING_PROPOSED = "Nothing was to be proposed.";
/**
 * Ends of a run that put its job back with no limit and no pause, before an
 * agent started. The others are counted, pause new work, or did some work.
 */
const PUT_BACK = ["no_room", "no_answer"] as const;
export type PutBack = (typeof PUT_BACK)[number];
/** From here on the work is on the dispatcher and outlives its VM. */
const HANDED_BACK: Step = "handback";
/** The event of one call of an agent, within a step. */
const AGENT = "agent";
/** The record that a proposal was acted on. */
const TAKEN = "proposal-taken";
/** The record that a ticket knows that all which was filed below it has ended. */
const PARTS_TOLD = "parts-told";
const STOP_ENDED = "stop-ended";
/** A part was merged after its parent was told its parts were over: it is told again. */
const PARTS_RETELL = "parts-retell";
/** The event that says who wrote how much of a merged pull request. */
const PEOPLE = "people";
/** Why a job is closed whose pull request ended without a merge. */
export const PULL_CLOSED = "its pull request was closed without a merge";
/** Why a job is closed whose ticket a person closed, or that is gone. */
export const TICKET_CLOSED = "the ticket was closed";
export const TICKET_GONE = "the ticket is gone";
/** A person added `agent:stop` to the ticket (tracker.ts STOP). */
export const STOPPED_BY_PERSON = "a person added the `agent:stop` label";
/** The record that the pull request of a job closed with its ticket was taken back. */
export const TAKEN_BACK = "taken-back";
/** Where a job whose pull request was closed and opened again goes back to: those that wait on it. */
const BACK_TO = new Set<JobState>(["draft_open", "full_ci", "in_review", "follow_up"]);
export const PULL_GONE = "its pull request is not on the forge any more";

type OpenState = "running" | "draft_open" | "full_ci" | "follow_up" | "in_review";
type EndState = "needs_spec" | "blocked" | "done" | "closed";
export type JobState = "queued" | OpenState | EndState;

export interface Job {
  id: number;
  ticket: string;
  target: string;
  class: string;
  state: JobState;
  /** Why it is in that state; always there for needs_spec and blocked. */
  reason: string | null;
  /** Counts its changes of state, so a state it comes back to is not taken for the old one. */
  change: number;
  /** The last of those changes the tracker was told. */
  announced: number;
  /** How many runs it has had, the current one included. */
  runs: number;
  /** The number of its pull request, once it has one. */
  pull: number | null;
  /** When it came into its state, or a worker took it. */
  since: number;
}

export interface Run {
  id: string;
  job_id: number;
  /** 'follow_up' fixes a PR that is already open. */
  phase: "implement" | "follow_up";
  profile: string;
  node: string | null;
  vmid: number | null;
  started_at: number;
  ended_at: number | null;
  result: string | null;
}

/** The right to work one job until it expires. No two claims make the same one. */
export interface Lease {
  job: Job;
  id: string;
  /**
   * The run to carry on with, and the step after the last one it finished
   * (null: it finished them all). No run: start a new one.
   */
  resume: { run: Run; from: Step | null } | null;
}

/** The job is no longer this worker's: stop, and change nothing more. */
export class LeaseLost extends Error {}

export interface Recovered {
  job: Job;
  run: string | null;
  action: "resume" | "retry" | "blocked";
  why: string;
}

/** Goes into the file as JSON. An Error is not one: its JSON is `{}`. */
export type Data = Record<string, unknown>;
type Status = "started" | "done" | "failed";
/** A failure says why. */
type Outcome = [status: "started" | "done", data?: Data] | [status: "failed", data: FailedData];
type FailedData = Data & { error: string };

/** What a report about a pull request was made of. */
export interface About {
  /** The commit that CI was red for. */
  commit?: string;
  /** The forge's ids of the reviews that ask for changes. They hold for any commit. */
  reviews?: number[];
  /** What the agent has to know of it, beside the reason that people read. */
  brief?: string;
  /** Blocked by what CI said of the pull request's commit, and not by the work itself. */
  byCi?: true;
}

/** How the follower's reasons for a block by CI began before it marked them `byCi`. */
const CI_SAID = /^(CI |No CI run |Every required check passed)/;
/** The follower's record of merging main into a pull request out of step with its branch. */
export const CI_RESYNC = "ci-resync";
/** The record of another go on a pull request that CI blocked, which CI judged again. */
export const CI_AGAIN = "ci-again";
/** A repair of red CI whose agent found nothing to change at this commit: CI runs again, once. */
export const NOT_OURS = "red-not-ours";
/** CI run again once for that: main merged in (`to`, the merge's commit), or its red runs started anew. */
export const NOT_OURS_AGAIN = "red-not-ours-again";
/** How the brief of a repair of red CI begins (follow.ts writes it, steps.ts knows it by it). */
export const REPAIRS_CI = "CI failed:";
/** How the reason of such a go begins, which the ticket is told. */
export const CI_JUDGES_AGAIN = "Checking CI again: pull request";
/** What an agent is told on the go after that, when CI blocked the commit the same way. */
export const CI_BLOCKED_AGAIN =
  "CI blocked this pull request's commit, was asked to judge it again, and blocked it the same way. Make the change that ends this:";
/** How a run begins its reason when its agent added nothing to the ticket's pull request. */
export const ADDED_NOTHING = "The agent found nothing to add to pull request";
/** How a run's reason began when its agent's work could not be used, before ADDED_NOTHING. */
const LED_TO_NOTHING = "The implementation led to nothing that can be used";
/** How a step's reason says now that its agent's work could not be used, after its name. */
export const NOTHING_USABLE = "didn't produce anything usable after";
/** The implementation's reason, from before the wording changed or after, that its work was no use. */
const isNothingUsable = (reason: string) =>
  reason.startsWith(LED_TO_NOTHING) || reason.startsWith(`The implementation ${NOTHING_USABLE}`);

/** Something outside changed: read it there before acting on it. */
export type Hint =
  /** `ENG-1`: a ticket in the tracker. */
  | { kind: "ticket"; subject: string }
  /** `owner/repo#7`: a pull request, its reviews or comments. */
  | { kind: "pull"; subject: string }
  /** `owner/repo@<commit>`: a CI run on that commit has ended. */
  | { kind: "ci"; subject: string };

/** A hint not dealt with yet. */
export type Waiting = Hint & { id: number; at: number };

export interface Event {
  run_id: string | null;
  step: string;
  status: Status | "note";
  data: Data | null;
  at: number;
}

interface Pause {
  source: string;
  reason: string;
  /** When it was last found to hold. */
  at: number;
  since: number;
}

interface ProfilePause {
  profile: string;
  /** Null: until a person resumes it, or until its credential is right. */
  until: number | null;
  reason: string;
  /** It is its credential that cannot be used. A profile can have this pause and another one. */
  credential: boolean;
}

/** How one call of an agent went, on which profile. What it does not say is not known. */
export interface AgentCalled extends Data {
  profile: string;
  call: string;
  status: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** Of the input, read from the provider's cache and written to it, where the CLI says. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  durationMs?: number;
  /** What its first turn was given. */
  startTokens?: number;
  /** Its provider had answered before it failed. */
  answered?: true;
}

/** What the calls on a profile have used, as far as they said. */
export interface Used {
  profile: string;
  calls: number;
  /** How many of them did not say. */
  unknown: number;
  inputTokens: number;
  outputTokens: number;
  /** Null when no call named a cost. */
  costUsd: number | null;
  /** Those that named no cost, without the ones that their provider never answered. */
  uncosted: number;
}

/** One thing that happened to a job, as far as the factory's numbers need it. */
export interface PastEvent {
  step: string;
  status: Event["status"];
  run: string | null;
  at: number;
  /** For a change of state: to which one, why, and the commit that CI was red for. */
  state: JobState | null;
  reason: string | null;
  commit: string | null;
}

/** A job and all that happened to it, for counting. */
export interface Past {
  id: number;
  ticket: string;
  class: string;
  /** How many runs it has had. */
  runs: number;
  created: number;
  events: PastEvent[];
}

/** How many of a pull request's changed lines were written by whom. */
export interface Lines {
  factory: number;
  people: number;
}

/** A pull request of the factory that has ended. */
export interface Pulled {
  ticket: string;
  class: string;
  pull: number;
  at: number;
  /** Without a merge. */
  closed: boolean;
  /** Of a merged one; null when that could not be read, or has not been yet. */
  lines: Lines | null;
}

/** Where everything stands at one moment, for the operator. */
export interface Overview {
  pauses: Pause[];
  /** Every job that has not ended, with its open run and the last that run said. */
  jobs: (Job & {
    /** Until when a worker has it, unless it renews that; null when none has. */
    lease_until: number | null;
    not_before: number;
    run: (Run & { step: Step | null; status: Status | null; at: number }) | null;
  })[];
  /** How many tickets came into each state a person hears of; one may count under several. */
  came: Partial<Record<JobState, number>>;
  profiles: { paused: ProfilePause[]; used: Used[] };
}

/** What came of checking merged work again on staging. */
export type Rechecked = "held" | "failed" | "unknown";

/** A job that still needs something done in a VM that is no run. */
export interface ToDo {
  job: Job;
  /** How often that was begun; those that were no fault of its own do not count as `tries`. */
  begun: number;
  tries: number;
}

/**
 * What came of asking an agent what a ticket lacks. `none`: only a person can
 * say that. `unknown`: it never got that far.
 */
export type ProposalResult = "proposed" | "none" | "unknown";

/**
 * A ticket as it was proposed: `spec` is what an agent works by. `whole`: it is
 * the ticket itself that was sent back, and not one below it.
 */
export type ProposedData = Data & { spec: object; whole: boolean };

/** A proposed ticket, for counting. */
export interface ProposalTaken {
  /** Its key; null while one that goes below another is not filed yet. */
  ticket: string | null;
  class: string;
  /** Whether it was queued with what was proposed; null when it was not yet. */
  taken: "as_it_was" | "changed" | null;
}

/** The pause while the protected branch is red. It comes and goes with a row of `red_mains`. */
export const RED_MAIN = "red-main";

/** A kind of job that has failed. */
export interface RedJob {
  kind: string;
  /** The last CI run that said so. */
  run: number;
  /** What failed in it, in a line for people. */
  what: string;
  /** The failed jobs with their addresses, as a Markdown list. */
  links: string;
}
/** What is known of a protected branch that is red by the code. */
export interface RedNow {
  /** Each that was not green since. */
  jobs: RedJob[];
  /** The newest of its CI runs that this speaks for. */
  newest: number;
}
export interface RedMain extends RedNow {
  id: number;
  /** The first CI run that said so, and its commit. */
  run: number;
  commit: string;
  /** The last commit on which all of those jobs were green, if one is known. */
  after: string | null;
  /** The ticket that tells of it, once there is one. */
  ticket: string | null;
}

const JOB =
  "id, ticket, target, class, state, reason, change, announced, runs, pull, updated_at AS since";
const ENDED = "('needs_spec', 'blocked', 'done', 'closed')";
const RUN = "id, job_id, phase, profile, node, vmid, started_at, ended_at, result";

export class Store {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Puts what a webhook delivery is about in the inbox, once per delivery:
   * false for a repeat. Both are committed together, so a delivery that failed
   * here is new again when the sender retries it.
   */
  receive(source: string, id: string, hint: Hint): boolean {
    return this.db
      .transaction(() => {
        const { changes } = this.db.run(
          "INSERT INTO deliveries (source, id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
          [source, id, this.now()],
        );
        if (changes !== 1) return false;
        // Replacing gives a new id, so settled() for the old one leaves it.
        this.db.run("INSERT OR REPLACE INTO inbox (kind, subject, at) VALUES (?, ?, ?)", [
          hint.kind,
          hint.subject,
          this.now(),
        ]);
        return true;
      })
      .immediate();
  }

  /** What there is to look at, oldest first; however often one thing changed, it is here once. */
  inbox(): Waiting[] {
    return this.db.query("SELECT id, kind, subject, at FROM inbox ORDER BY id").all() as Waiting[];
  }

  /** This has been looked at and dealt with. Stays if it has changed again since inbox() gave it. */
  settled(w: Pick<Waiting, "id">): void {
    this.db.run("DELETE FROM inbox WHERE id = ?", [w.id]);
  }

  /**
   * Queues a ticket, or with `gaps` records that it is not ready, in one go: a
   * crash cannot leave it waiting for a worker. Null when it has an open job.
   * `ticketId` is the tracker's own, for renamed(). `spec` is what the ticket
   * asks for now, to be held against what was proposed for it.
   */
  enqueue(j: {
    ticket: string;
    ticketId?: string;
    target: string;
    class: string;
    gaps?: string;
    spec?: object;
    /** Why nobody works out what it lacks. Kept with the job: a crash cannot come between them. */
    noProposal?: string;
  }): Job | null {
    return this.db
      .transaction(() => {
        if (this.newest(j.ticket, "open")) return null;
        const now = this.now();
        const state = j.gaps === undefined ? "queued" : "needs_spec";
        const job = this.db
          .query(
            `INSERT INTO jobs (ticket, ticket_id, target, class, state, reason, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${JOB}`,
          )
          .get(
            j.ticket,
            j.ticketId ?? null,
            j.target,
            j.class,
            state,
            j.gaps === undefined ? null : redact(j.gaps),
            now,
            now,
          ) as Job;
        this.event(job.id, null, "state", "note", { state, ...(j.gaps ? { reason: j.gaps } : {}) });
        if (j.gaps === undefined && j.spec) this.takenAs(j.ticket, j.spec);
        if (j.noProposal !== undefined) this.endProposal(job.id, "none", j.noProposal, [], true);
        return job;
      })
      .immediate();
  }

  /** A ticket that moves to another team gets another key, and its jobs go along. */
  renamed(ticketId: string, key: string): void {
    this.db
      .transaction(() => {
        this.db.run(
          `UPDATE proposed_tickets SET ticket = ?1
           WHERE ticket IN (SELECT ticket FROM jobs WHERE ticket_id = ?2 AND ticket <> ?1)`,
          [key, ticketId],
        );
        this.db.run("UPDATE jobs SET ticket = ?1 WHERE ticket_id = ?2 AND ticket <> ?1", [
          key,
          ticketId,
        ]);
      })
      .immediate();
  }

  job(id: number): Job | null {
    return this.db.query(`SELECT ${JOB} FROM jobs WHERE id = ?`).get(id) as Job | null;
  }

  /** A ticket's latest job, or its one open job. */
  newest(ticket: string, which: "any" | "open" = "any"): Job | null {
    const open = which === "open" ? `AND state NOT IN ${ENDED}` : "";
    return this.db
      .query(`SELECT ${JOB} FROM jobs WHERE ticket = ? ${open} ORDER BY id DESC LIMIT 1`)
      .get(ticket) as Job | null;
  }

  /** Every job the ticket has had, oldest first. */
  jobsOf(ticket: string): Job[] {
    return this.db
      .query(`SELECT ${JOB} FROM jobs WHERE ticket = ? ORDER BY id`)
      .all(ticket) as Job[];
  }

  /** Every job that has not ended, oldest first. */
  open(): Job[] {
    return this.db
      .query(`SELECT ${JOB} FROM jobs WHERE state NOT IN ${ENDED} ORDER BY id`)
      .all() as Job[];
  }

  /**
   * Open jobs whose pull request nobody here is changing: no worker has them,
   * and no run is to be carried on with. A pull request seen closed while one
   * is may be closed by the run itself, on its way to being promoted.
   */
  resting(): Job[] {
    return this.db
      .query(
        `SELECT ${JOB} FROM jobs AS j WHERE state NOT IN ${ENDED} AND pull IS NOT NULL
           AND lease IS NULL
           AND NOT EXISTS (SELECT 1 FROM runs WHERE job_id = j.id AND ended_at IS NULL) ORDER BY id`,
      )
      .all() as Job[];
  }

  /**
   * Stopped jobs (blocked, or waiting for a spec) whose pull request a person may still merge:
   * the newest of their ticket. Nothing else watches their pull request, and the forge's bridge
   * leaves an agent's to the dispatcher, so a merge of one is found here, however late.
   * One that was done already is passed over: a recheck that failed on staging stopped it after
   * its merge, and it waits for a person, not for the merge it has had. One closed with its
   * ticket since `since` counts too until its pull request is taken back: a merge before that
   * is the work done all the same, also while a take-back the forge refused waits to be tried.
   */
  stoppedWithPull(since = 0): Job[] {
    return this.db
      .query(
        `SELECT ${JOB} FROM jobs AS j WHERE pull IS NOT NULL
           AND (state IN ('blocked', 'needs_spec')
             OR (state = 'closed' AND (substr(reason, 1, length(?)) = ? OR substr(reason, 1, length(?)) = ?
                 OR substr(reason, 1, length(?)) = ?)
               AND updated_at >= ?
               AND NOT EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = ? AND status = 'done')))
           AND id = (SELECT max(id) FROM jobs WHERE ticket = j.ticket)
           AND NOT EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = 'state'
             AND json_extract(data, '$.state') = 'done') ORDER BY id`,
      )
      .all(
        TICKET_CLOSED,
        TICKET_CLOSED,
        TICKET_GONE,
        TICKET_GONE,
        // A person's stop leaves the pull request open for them: a merge of it is the work done.
        STOPPED_BY_PERSON,
        STOPPED_BY_PERSON,
        since,
        `effect:${TAKEN_BACK}`,
      ) as Job[];
  }

  /**
   * The jobs that ended because their pull request was closed unmerged, since
   * `since`, and are still their ticket's newest: for a person may open it again.
   */
  closedByPull(since: number): Job[] {
    const closed = this.db
      .query(
        `SELECT ${JOB} FROM jobs AS j WHERE state = 'closed' AND pull IS NOT NULL AND updated_at >= ?
           AND substr(reason, 1, length(?)) = ?
           AND id = (SELECT max(id) FROM jobs WHERE ticket = j.ticket) ORDER BY id`,
      )
      .all(since, PULL_CLOSED, PULL_CLOSED) as Job[];
    // One that cannot be gone back to is no question to ask the forge each poll.
    return closed.filter((j) => this.before(j.id) !== null);
  }

  /**
   * What the factory may have left on the forge, newest of their ticket and not taken back:
   * jobs closed with their ticket between `since` and `before` (the day before leaves a person
   * time to open the ticket again and go on in its pull request, and a run the close stopped
   * time to have ended its step); and jobs that stopped for a person (blocked, needs_spec) with
   * a pull request and were never merged, however long ago, whose ticket the caller reads. One
   * whose take-back the forge refused comes again once that was before `retry`.
   */
  toTakeBack(since: number, before: number, retry: number): Job[] {
    return this.db
      .query(
        `SELECT ${JOB} FROM jobs AS j WHERE
           ((state = 'closed' AND updated_at >= ? AND updated_at <= ?
                 AND (substr(reason, 1, length(?)) = ? OR substr(reason, 1, length(?)) = ?
                   OR (substr(reason, 1, length(?)) = ?
                     -- Stopped by a person after its merge (a recheck on staging stopped it
                     -- first): nothing to take back, and it is not made done a second time.
                     AND NOT EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = 'state'
                       AND json_extract(data, '$.state') = 'done'))))
             OR (state IN ('blocked', 'needs_spec') AND pull IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = 'state'
                   AND json_extract(data, '$.state') = 'done')))
           AND id = (SELECT max(id) FROM jobs WHERE ticket = j.ticket)
           AND coalesce((SELECT status = 'failed' AND at <= ? FROM events
                 WHERE job_id = j.id AND step = ? ORDER BY id DESC LIMIT 1), 1)
         ORDER BY id`,
      )
      .all(
        since,
        before,
        TICKET_CLOSED,
        TICKET_CLOSED,
        TICKET_GONE,
        TICKET_GONE,
        // Stopped by a person: kept while its ticket is open (takeBack touches it), taken back a
        // day after the ticket closes, as for any closed one.
        STOPPED_BY_PERSON,
        STOPPED_BY_PERSON,
        retry,
        `effect:${TAKEN_BACK}`,
      ) as Job[];
  }

  /** What a closed job was before its close, when that is where it may go back to. */
  private before(jobId: number): ({ state: JobState; reason?: string } & Data) | null {
    const states = this.events(jobId).filter((e) => e.step === "state");
    const was = states.at(-2)?.data as ({ state?: JobState; reason?: string } & Data) | null;
    return was?.state && BACK_TO.has(was.state) ? (was as { state: JobState } & Data) : null;
  }

  /**
   * A job that its pull request's close ended goes back to where it was, with what
   * it was about (a follow-up's brief, the reviews it was for), for the pull
   * request is open again: what a person closes and opens again is no new work.
   * Null when it is no longer such a job, or what it was cannot be gone back to.
   */
  reopen(jobId: number): JobState | null {
    return this.db
      .transaction(() => {
        const job = this.job(jobId);
        if (job?.state !== "closed" || !(job.reason ?? "").startsWith(PULL_CLOSED)) return null;
        const was = this.before(jobId);
        if (!was) return null;
        const { state, reason, ...about } = was;
        this.setState(jobId, state, reason, 0, about as About);
        return state;
      })
      .immediate();
  }

  /**
   * What CI said when it blocked this commit of the ticket's pull request, when that is the last
   * thing that blocked the work on it; null when something else did, or nothing. `again`: CI
   * judged it once more already, on another go, and blocked it the same way.
   *
   * The work on the commit began with the job that pushed it, or with the one whose follower
   * merged main into the branch. A later job that only had an agent add nothing says nothing of
   * the commit, and neither did one from before that was marked, whose implementation led to
   * nothing and pushed nothing (2026-12-19). A block by CI is marked so by the
   * follower; one from before the mark is told by its words.
   */
  ciBlocked(ticket: string, pull: number, head: string): { reason: string; again: boolean } | null {
    const jobs = this.db
      .query(
        `SELECT j.id, j.state, j.reason,
           EXISTS (SELECT 1 FROM events AS e WHERE e.job_id = j.id AND e.step = 'push'
             AND e.status = 'done') AS pushed,
           EXISTS (SELECT 1 FROM events AS e WHERE e.job_id = j.id AND e.step = 'push'
             AND e.status = 'done' AND json_extract(e.data, '$.commit') = ?1) AS made,
           EXISTS (SELECT 1 FROM events AS e WHERE e.job_id = j.id
             AND e.step IN ('effect:${CI_RESYNC}', 'effect:${NOT_OURS_AGAIN}')
             AND json_extract(e.data, '$.came') = 'merged') AS merged,
           EXISTS (SELECT 1 FROM events AS e WHERE e.job_id = j.id
             AND e.step = 'effect:${CI_AGAIN}' AND json_extract(e.data, '$.head') = ?1) AS again,
           (SELECT json_extract(e.data, '$.byCi') FROM events AS e WHERE e.job_id = j.id
             AND e.step = 'state' AND json_extract(e.data, '$.state') = 'blocked'
             ORDER BY e.id DESC LIMIT 1) AS byCi
         FROM jobs AS j WHERE j.ticket = ?2 AND j.pull = ?3 ORDER BY j.id DESC`,
      )
      .all(head, ticket, pull) as {
      id: number;
      state: JobState;
      reason: string | null;
      pushed: number;
      made: number;
      merged: number;
      again: number;
      byCi: number | null;
    }[];
    const origin = jobs.find((j) => j.made === 1) ?? jobs.find((j) => j.merged === 1);
    if (!origin) return null;
    const says = (j: (typeof jobs)[number]) => j.reason ?? "";
    const isSilent = (j: (typeof jobs)[number]) =>
      says(j).startsWith(ADDED_NOTHING) || (j.pushed === 0 && isNothingUsable(says(j)));
    const last = jobs.find((j) => j.id >= origin.id && j.state === "blocked" && !isSilent(j));
    if (!last || !(last.byCi === 1 || CI_SAID.test(says(last)))) return null;
    return { reason: says(last), again: jobs.some((j) => j.id >= origin.id && j.again === 1) };
  }

  /** The pull request a ticket's jobs had last, or null. */
  lastPull(ticket: string): number | null {
    const last = this.db
      .query("SELECT pull FROM jobs WHERE ticket = ? AND pull IS NOT NULL ORDER BY id DESC LIMIT 1")
      .get(ticket) as { pull: number } | null;
    return last?.pull ?? null;
  }

  run(id: string): Run | null {
    return this.db.query(`SELECT ${RUN} FROM runs WHERE id = ?`).get(id) as Run | null;
  }

  /** Whether the job has a run to carry on with, so that it needs no new one. */
  isUnderway(jobId: number): boolean {
    return this.openRun(jobId) !== null;
  }

  /** How many runs use this credential profile: after the hand-back there is no agent any more. */
  using(profile: string): number {
    const { n } = this.db
      .query(
        `SELECT count(*) AS n FROM runs AS r WHERE profile = ? AND ended_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM events
             WHERE run_id = r.id AND step = '${HANDED_BACK}' AND status = 'done')`,
      )
      .get(profile) as { n: number };
    return n;
  }

  /**
   * How a job's runs have gone: those that failed since its last one that was
   * done, the repairs of a red CI that were done since a person last asked for
   * changes, how many of the last ones in a row met an old template, and how many
   * of the last ones that reached an agent had its guest agent lose the command.
   * One that was lost with its dispatcher is none of them.
   */
  tally(jobId: number): { failed: number; repairs: number; drifts: number; guests: number } {
    const ended = this.db
      .query(
        "SELECT id, phase, result FROM runs WHERE job_id = ? AND ended_at IS NOT NULL ORDER BY rowid",
      )
      .all(jobId) as Pick<Run, "id" | "phase" | "result">[];
    const since = ended.findLastIndex((r) => r.result === DONE) + 1;
    const followUps = ended.filter((r) => r.phase === "follow_up" && r.result === DONE);
    const events = this.events(jobId);
    const asked = events.findLastIndex((e) => e.step === "state" && e.data?.reviews);
    const later = new Set(events.slice(asked + 1).map((e) => e.run_id));
    return {
      failed: ended.slice(since).filter((r) => r.result === FAILED).length,
      // The first one after that did what the person asked for.
      repairs:
        asked < 0
          ? followUps.length
          : Math.max(0, followUps.filter((r) => later.has(r.id)).length - 1),
      drifts: ended.length - 1 - ended.findLastIndex((r) => r.result !== DRIFT),
      // In a row: a run that got further, or failed on its own, says the guests are not always
      // lost; one that never reached an agent says nothing either way, and is passed over.
      guests: guestsInARow(ended.map((r) => r.result)),
    };
  }

  /**
   * The jobs that wait and whose last runs all ended before an agent started,
   * for a reason that is tried again without a limit and pauses nothing: since
   * when, and what the last one met. Any other end, also one that did work,
   * starts the count anew.
   */
  putBack(): { ticket: string; since: number; result: PutBack }[] {
    const waiting = this.db
      .query(
        `SELECT id, ticket FROM jobs
         WHERE state IN ('queued', 'follow_up') AND lease IS NULL ORDER BY id`,
      )
      .all() as { id: number; ticket: string }[];
    return waiting.flatMap(({ id, ticket }) => {
      const runs = this.db
        .query("SELECT started_at, result FROM runs WHERE job_id = ? ORDER BY rowid")
        .all(id) as { started_at: number; result: string | null }[];
      const other = runs.findLastIndex((r) => !(PUT_BACK as readonly unknown[]).includes(r.result));
      const first = runs[other + 1];
      const last = runs.at(-1)?.result as PutBack;
      return first ? [{ ticket, since: first.started_at, result: last }] : [];
    });
  }

  /** All that happened to a job, oldest first. */
  events(jobId: number): Event[] {
    const rows = this.db
      .query("SELECT run_id, step, status, data, at FROM events WHERE job_id = ? ORDER BY id")
      .all(jobId) as (Omit<Event, "data"> & { data: string | null })[];
    return rows.map((r) => ({ ...r, data: r.data === null ? null : JSON.parse(r.data) }));
  }

  /**
   * Takes the next job that needs a worker, or null: none waiting, `limit`
   * jobs already held, or dispatch paused. Work already begun goes first. A
   * pause holds back what needs a new run; an open one is carried on with.
   * A job whose worker died counts against `limit` until recover() sees it.
   * `classes`, when given, are the only ones a new run can be started for now.
   */
  claim(o: {
    owner: string;
    leaseMs: number;
    limit: number;
    classes?: readonly string[];
  }): Lease | null {
    atLeastOne("limit", o.limit);
    atLeastOne("leaseMs", o.leaseMs);
    return this.db
      .transaction(() => {
        const now = this.now();
        const id = crypto.randomUUID();
        const job = this.db
          .query(
            `UPDATE jobs SET lease = ?1, lease_owner = ?2, lease_expires_at = ?3, updated_at = ?4,
               state = iif(state = 'queued', 'running', state), change = change + (state = 'queued')
             WHERE id = (SELECT id FROM jobs AS j
                 WHERE state IN ('queued', 'running', 'draft_open', 'follow_up')
                   AND lease IS NULL AND not_before <= ?4
                   AND (EXISTS (SELECT 1 FROM runs WHERE job_id = j.id AND ended_at IS NULL)
                     OR (NOT EXISTS (SELECT 1 FROM pauses)
                       AND (?6 IS NULL OR class IN (SELECT value FROM json_each(?6)))))
                 ORDER BY state = 'queued', id LIMIT 1)
               AND (SELECT count(*) FROM jobs WHERE lease IS NOT NULL) < ?5
             RETURNING ${JOB}`,
          )
          .get(
            id,
            o.owner,
            now + o.leaseMs,
            now,
            o.limit,
            o.classes ? JSON.stringify(o.classes) : null,
          ) as Job | null;
        if (!job) return null;
        const run = this.openRun(job.id);
        this.event(job.id, run?.id ?? null, "claim", "note", { owner: o.owner });
        const resume = run && { run, from: nextStep(this.finished(run.id)) };
        return { job, id, resume };
      })
      .immediate();
  }

  /** Extends a lease; throws LeaseLost when it has already been given up or taken away. */
  renew(l: Lease, leaseMs: number): void {
    atLeastOne("leaseMs", leaseMs);
    this.held(l, () =>
      this.db.run("UPDATE jobs SET lease_expires_at = ? WHERE id = ?", [
        this.now() + leaseMs,
        l.job.id,
      ]),
    );
  }

  /**
   * Starts the job's next run. Comes before its VM: the janitor destroys one
   * whose run it does not know. Throws when the profile has `limit` open runs.
   */
  startRun(l: Lease, runId: string, profile: string, limit = Number.POSITIVE_INFINITY): Run {
    if (!RUN_ID.test(runId)) throw new Error(`bad run id ${JSON.stringify(runId)}`);
    atLeastOne("limit", limit);
    return this.held(l, () => {
      if (this.using(profile) >= limit)
        throw new Error(`profile ${profile} already has ${limit} open runs`);
      this.db.run("UPDATE jobs SET runs = runs + 1 WHERE id = ?", [l.job.id]);
      const run = this.db
        .query(
          `INSERT INTO runs (id, job_id, phase, profile, started_at)
           VALUES (?1, ?2, (SELECT iif(state = 'follow_up', 'follow_up', 'implement')
             FROM jobs WHERE id = ?2), ?3, ?4) RETURNING ${RUN}`,
        )
        .get(runId, l.job.id, profile, this.now()) as Run;
      this.event(l.job.id, runId, "run", "started", { phase: run.phase, profile });
      return run;
    });
  }

  /** Where the run's VM is, for `/status` and a person looking for it. */
  placed(l: Lease, node: string, vmid: number): void {
    this.held(l, () => {
      const { changes } = this.db.run(
        "UPDATE runs SET node = ?, vmid = ? WHERE job_id = ? AND ended_at IS NULL",
        [node, vmid, l.job.id],
      );
      if (changes !== 1) throw new Error(`job ${l.job.id} has no open run`);
    });
  }

  /** The job works on this pull request, which an earlier job of the ticket left open. */
  inherits(l: Lease, pull: number): void {
    this.held(l, () => {
      this.db.run("UPDATE jobs SET pull = ? WHERE id = ?", [pull, l.job.id]);
    });
  }

  /** The job has this pull request now; a first attempt's is a draft. The worker keeps the job. */
  opened(l: Lease, pull: number): void {
    this.held(l, () => {
      const { changes } = this.db.run(
        `UPDATE jobs SET state = 'draft_open', change = change + 1, updated_at = ?
         WHERE id = ? AND state = 'running'`,
        [this.now(), l.job.id],
      );
      if (changes === 1) this.event(l.job.id, null, "state", "note", { state: "draft_open", pull });
      this.db.run("UPDATE jobs SET pull = ? WHERE id = ?", [pull, l.job.id]);
    });
  }

  /** Records a step of the open run starting or ending. `data` must hold no secret. */
  step(l: Lease, step: Step, ...[status, data]: Outcome): void {
    this.held(l, () => {
      const run = this.openRun(l.job.id);
      if (!run) throw new Error(`job ${l.job.id} has no open run`);
      this.event(l.job.id, run.id, step, status, data);
    });
  }

  /**
   * Records an outside write that is not a run's step (a ticket filed, a CI
   * rerun) before and after it happens. It belongs to the job, so the next run
   * finds it in events() and does not repeat it. A worker names its lease; a
   * bare job id is for a job no worker has. `data` must hold no secret.
   */
  effect(on: Lease | number, name: string, ...[status, data]: Outcome): void {
    const record = (jobId: number) => this.event(jobId, null, `effect:${name}`, status, data);
    if (typeof on !== "number") {
      this.held(on, () => record(on.job.id));
      return;
    }
    this.db
      .transaction(() => {
        if (this.db.query("SELECT 1 FROM jobs WHERE id = ? AND lease IS NOT NULL").get(on))
          throw new Error(`job ${on} has a worker: only it may write for the job`);
        record(on);
      })
      .immediate();
  }

  /**
   * Ends this worker's turn: the open run, when `run` says how it ended, and
   * the lease. `state` is where the ticket stands now. To try again, no sooner
   * than `notBefore`, a first attempt goes back to 'queued' and one whose PR is
   * open to 'follow_up'. A run whose work is handed back may stay open, to be
   * carried on with later; any other ends here.
   */
  release(
    l: Lease,
    o: {
      state: JobState;
      reason?: string;
      run?: { result: string };
      notBefore?: number;
    },
  ): void {
    this.held(l, () => {
      if (o.run) this.endRun(l.job.id, o.run.result);
      const run = this.openRun(l.job.id);
      // These two mean "carry the run on"; a follow-up may also wait for a new one.
      const needsRun = o.state === "running" || o.state === "draft_open";
      const mayStay = needsRun || o.state === "follow_up";
      if (run && !(mayStay && this.finished(run.id).includes(HANDED_BACK)))
        throw new Error(`job ${l.job.id} cannot become ${o.state} with run ${run.id} open`);
      if (!run && needsRun)
        throw new Error(`job ${l.job.id} cannot become ${o.state} without an open run`);
      // Its next run would take itself for a first attempt and ignore the PR.
      const { state } = this.job(l.job.id) as Job;
      if (o.state === "queued" && state !== "running")
        throw new Error(`job ${l.job.id} is ${state}: it has a PR, so it tries again as follow_up`);
      this.setState(l.job.id, o.state, o.reason, o.notBefore);
      this.db.run("UPDATE jobs SET deaths = 0 WHERE id = ?", [l.job.id]);
    });
  }

  /**
   * Moves a job nobody is working on, when the tracker or the forge reports
   * something. An open run ends with it. 'held' means a worker has the job now,
   * in whatever state: the worker may be about to make the report true, so the
   * caller has to bring it back later. 'elsewhere' means the report is stale.
   * `about` is what the report was made of, for redAt() and brief().
   */
  move(
    jobId: number,
    from: JobState,
    to: Exclude<JobState, "queued" | "running" | "draft_open">,
    reason?: string,
    about: About = {},
  ): "moved" | "held" | "elsewhere" {
    return this.db
      .transaction(() => {
        const job = this.db.query("SELECT state, lease FROM jobs WHERE id = ?").get(jobId) as {
          state: JobState;
          lease: string | null;
        } | null;
        if (job && job.lease !== null) return "held";
        if (job?.state !== from) return "elsewhere";
        if (this.openRun(jobId)) this.endRun(jobId, `moved to ${to}`);
        this.setState(jobId, to, reason, 0, about);
        return "moved";
      })
      .immediate();
  }

  /**
   * What the job's last follow-up is for, as its agent has to know it. A retry
   * has the failure of the run before as its reason, so it is asked here.
   */
  brief(jobId: number): string | null {
    const last = this.db
      .query(
        `SELECT coalesce(json_extract(data, '$.brief'), json_extract(data, '$.reason')) AS brief
         FROM events WHERE job_id = ? AND step = 'state'
           AND coalesce(json_extract(data, '$.commit'), json_extract(data, '$.reviews')) IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(jobId) as { brief: string | null } | null;
    return last?.brief ?? null;
  }

  /**
   * The reviews that a follow-up of an earlier job with the same pull request
   * was made for, when that job ended before any run had done it. `pull`: the pull request it
   * goes on with, for a job that does not have one yet.
   */
  undone(jobId: number, pull: number | null = null): number[] {
    const rows = this.db
      .query(
        `SELECT DISTINCT asked.value AS id
         FROM jobs AS mine JOIN jobs AS j
           ON j.ticket = mine.ticket AND j.pull = coalesce(mine.pull, ?2) AND j.id < mine.id
         JOIN events AS e ON e.job_id = j.id AND e.step = 'state',
           json_each(e.data, '$.reviews') AS asked
         WHERE mine.id = ?1 AND NOT EXISTS (
           SELECT 1 FROM events AS later JOIN runs AS r ON r.id = later.run_id
           JOIN jobs AS its ON its.id = r.job_id
           WHERE its.ticket = mine.ticket AND its.pull = coalesce(mine.pull, ?2)
             AND r.result = '${DONE}' AND later.id > e.id)`,
      )
      .all(jobId, pull) as { id: number }[];
    return rows.map((r) => r.id);
  }

  /** The commit whose red CI the job's last follow-up is for; null when a person asked for it. */
  redAt(jobId: number): string | null {
    const last = this.db
      .query(
        `SELECT json_extract(data, '$.commit') AS red FROM events
         WHERE job_id = ? AND step = 'state'
           AND coalesce(red, json_extract(data, '$.reviews')) IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(jobId) as { red: string | null } | null;
    return last?.red ?? null;
  }

  /** The reviews of a pull request that a follow-up was made for, in any of its ticket's jobs. */
  reviewed(pull: number): number[] {
    const rows = this.db
      .query(
        `SELECT DISTINCT r.value AS id FROM events AS e
         JOIN jobs AS j ON j.id = e.job_id, json_each(e.data, '$.reviews') AS r
         WHERE j.pull = ? AND e.step = 'state'`,
      )
      .all(pull) as { id: number }[];
    return rows.map((r) => r.id);
  }

  /**
   * A person took the ticket away or closed it. Ends the job even under a
   * worker: its lease is gone, so its next write throws LeaseLost, and its run
   * has ended, so the janitor takes the VM. The recorded reason says where the
   * run was, because a push or PR it had begun may still have happened. False
   * when the job had already ended.
   */
  close(jobId: number, reason: string, { stopped = false } = {}): boolean {
    return this.db
      .transaction(() => {
        // A person's stop ends a job that waits for a person too: nothing of it goes on after.
        const ended = stopped
          ? "('done', 'closed')"
          : "('needs_spec', 'blocked', 'done', 'closed')";
        const open = this.db
          .query(`SELECT 1 FROM jobs WHERE id = ? AND state NOT IN ${ended}`)
          .get(jobId);
        if (!open) return false;
        const run = this.openRun(jobId);
        if (run) this.endRun(jobId, "closed");
        const where = run ? `; run ${run.id} stopped ${this.lastSeen(run.id)}` : "";
        this.setState(jobId, "closed", reason + where);
        return true;
      })
      .immediate();
  }

  /**
   * Jobs whose latest change of state the tracker may not show, oldest first: a
   * new one too, as its ticket may still show how the last one ended. Telling
   * the tracker comes after the change is committed here, so a crash anywhere
   * between the two leaves the job in this list. A ticket's earlier jobs are
   * left out: what the tracker shows is the newest one's.
   */
  unannounced(): Job[] {
    return this.db
      .query(
        `SELECT ${JOB} FROM jobs AS j WHERE announced < change
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = j.ticket AND id > j.id) ORDER BY id`,
      )
      .all() as Job[];
  }

  /**
   * The tracker now shows this job as it was in unannounced(), which may be out
   * of date already, or has `refused` to for good. `stale`: the labels are
   * among what it would not change, so they say nothing about this job.
   */
  announced(told: Pick<Job, "id" | "change">, refused?: string, stale = false): void {
    this.db
      .transaction(() => {
        const { changes } = this.db.run(
          "UPDATE jobs SET announced = max(announced, ?) WHERE id = ?",
          [told.change, told.id],
        );
        if (changes !== 1) throw new Error(`no job ${told.id}`);
        this.event(told.id, null, "told", "note", {
          change: told.change,
          ...(refused === undefined ? {} : { refused, stale }),
        });
      })
      .immediate();
  }

  /**
   * Deals with every job whose lease has run out, because its dispatcher died
   * or hung. Run at start and then regularly; a job stays untouched until this
   * has looked at it.
   *
   * Work that reached the dispatcher is carried on with. Work that was only in
   * the VM is lost with it, and the job starts over. Either way the job is
   * blocked the `max`th time in a row, so a step that always kills its
   * dispatcher ends. A worker that ends its turn itself starts the count again.
   */
  recover(max: number): Recovered[] {
    atLeastOne("max", max);
    return this.db
      .transaction(() => {
        const jobs = this.db
          .query(
            `UPDATE jobs SET deaths = deaths + 1 WHERE lease_expires_at <= ?
             RETURNING ${JOB}, lease_owner AS owner, deaths AS tries`,
          )
          .all(this.now()) as (Job & { owner: string; tries: number })[];
        jobs.sort((a, b) => a.id - b.id);
        return jobs.map(({ owner, tries, ...job }): Recovered => {
          const run = this.openRun(job.id);
          const kept = run !== null && this.finished(run.id).includes(HANDED_BACK);
          const action = tries >= max ? "blocked" : kept ? "resume" : "retry";
          const where = run ? `run ${run.id} stopped ${this.lastSeen(run.id)}` : "it never began";
          const work = kept ? "its work is on the dispatcher" : "nothing of it is left";
          const why = `its dispatcher died or lost hold of it (${tries} of ${max}): ${where}; ${work}`;
          this.event(job.id, run?.id ?? null, "recover", "note", { action, why, owner });
          // 'gave_up' still has its work; 'lost' has none.
          if (run && action !== "resume") this.endRun(job.id, kept ? "gave_up" : "lost");
          // New work starts over; a follow-up goes on being one.
          const again = job.state === "running" ? "queued" : job.state;
          const next = { resume: job.state, retry: again, blocked: "blocked" } as const;
          // A follow-up still needs to know what it is to fix.
          const keeps = job.state === "follow_up" && action !== "blocked" && job.reason;
          this.setState(job.id, next[action], keeps || why);
          return { job: this.job(job.id) as Job, run: run?.id ?? null, action, why };
        });
      })
      .immediate();
  }

  /**
   * What the janitor asks: is this run's VM still the run's own affair? It is
   * until the run has destroyed it or failed to, so the two never do it at once.
   */
  runState(runId: string): RunState {
    const run = this.run(runId);
    if (!run) return this.asideState(runId);
    const tried = this.db
      .query(
        "SELECT 1 FROM events WHERE run_id = ? AND step = 'destroy' AND status IN ('done', 'failed')",
      )
      .get(runId);
    return run.ended_at === null && !tried ? "running" : "finished";
  }

  private asideState(runId: string): RunState {
    const is = this.db
      .query(
        `SELECT claimed_until > ?1 AS busy FROM rechecks WHERE run = ?2
         UNION ALL SELECT claimed_until > ?1 FROM proposals WHERE run = ?2`,
      )
      .get(this.now(), runId) as { busy: number | null } | null;
    if (!is) return "unknown";
    return is.busy ? "running" : "finished";
  }

  /** The tickets with something going on in a VM that is no run: a check on staging, or a proposal. */
  aside(): string[] {
    const rows = this.db
      .query(
        `SELECT ticket FROM jobs JOIN (
           SELECT job_id FROM rechecks WHERE result IS NULL AND claimed_until > ?1
           UNION ALL SELECT job_id FROM proposals WHERE result IS NULL AND claimed_until > ?1
         ) ON id = job_id ORDER BY id`,
      )
      .all(this.now()) as { ticket: string }[];
    return rows.map((r) => r.ticket);
  }

  /**
   * One begins, in a VM of this run. Comes before that VM, as for startRun(). If
   * its dispatcher dies, it is there to be begun again after `until`.
   */
  beginAside(where: Aside, jobId: number, runId: string, until: number): void {
    if (!RUN_ID.test(runId)) throw new Error(`bad run id ${JSON.stringify(runId)}`);
    this.db.run(
      `INSERT INTO ${where} (job_id, run, begun, tries, claimed_until) VALUES (?1, ?2, 1, 1, ?3)
       ON CONFLICT (job_id) DO UPDATE SET run = excluded.run, begun = begun + 1,
         tries = tries + 1, claimed_until = excluded.claimed_until`,
      [jobId, runId, until],
    );
  }

  /** The run it was last begun as; null when it never was. */
  asideRun(where: Aside, jobId: number): string | null {
    const row = this.db.query(`SELECT run FROM ${where} WHERE job_id = ?`).get(jobId) as {
      run: string | null;
    } | null;
    return row?.run ?? null;
  }

  /** It came to nothing, and is begun again no sooner than that. */
  putBackAside(where: Aside, jobId: number, notBefore: number, counts: boolean): void {
    this.db.run(
      `UPDATE ${where} SET claimed_until = NULL, not_before = ?, tries = tries - ?
       WHERE job_id = ? AND result IS NULL`,
      [notBefore, counts ? 0 : 1, jobId],
    );
  }

  toldAside(where: Aside, jobId: number): void {
    this.db
      .transaction(() => {
        this.db.run(`UPDATE ${where} SET told = 1 WHERE job_id = ?`, [jobId]);
        // A read that found nothing for agents, now on its ticket, is an end that a split
        // ticket told to wait for it hears of: what the read says is there to be read.
        if (where === "proposals" && this.readFoundNothing(jobId))
          this.retellOwn((this.job(jobId) as Job).ticket, jobId);
      })
      .immediate();
  }

  /** Keeps what came of one. */
  private endAside(where: Aside, jobId: number, result: string, what: string, told: boolean): void {
    this.db.run(
      `INSERT INTO ${where} (job_id, result, what, ended_at, told) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (job_id) DO UPDATE SET result = excluded.result, what = excluded.what,
         ended_at = excluded.ended_at, told = excluded.told, claimed_until = NULL`,
      [jobId, result, redact(what), this.now(), told ? 1 : 0],
    );
  }

  private untoldAsides<R extends string>(where: Aside): { job: Job; result: R; what: string }[] {
    const rows = this.db
      .query(
        `SELECT job_id, result, what FROM ${where}
         WHERE told = 0 AND result IS NOT NULL ORDER BY job_id`,
      )
      .all() as { job_id: number; result: R; what: string }[];
    return rows.map(({ job_id, ...r }) => ({ ...r, job: this.job(job_id) as Job }));
  }

  /** Those jobs in this state that nobody has in a VM now, where one that did not end is due. */
  private dueAsides(where: Aside, state: string): ToDo[] {
    const rows = this.db
      .query(
        `SELECT ${JOB}, coalesce(r.begun, 0) AS begun, coalesce(r.tries, 0) AS tries
         FROM jobs AS j LEFT JOIN ${where} AS r ON r.job_id = j.id
         WHERE ${state} AND r.result IS NULL
           AND coalesce(r.not_before, 0) <= ?1 AND coalesce(r.claimed_until, 0) <= ?1
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = j.ticket AND id > j.id) ORDER BY id`,
      )
      .all(this.now()) as (Job & { begun: number; tries: number })[];
    return rows.map(({ begun, tries, ...job }) => ({ job, begun, tries }));
  }

  /**
   * Merged work that is still to be checked on staging and that nobody checks
   * now, oldest first. Where the ticket has a newer job, that one's counts.
   */
  toRecheck(): ToDo[] {
    return this.dueAsides("rechecks", "state = 'done' AND pull IS NOT NULL");
  }

  /**
   * Keeps what came of it. Work that does not do on staging what was asked for
   * is not done: in the same go its job is blocked, so the ticket is told. Not
   * when the ticket has got a newer job meanwhile: its state is that one's, and
   * this is told as the others are.
   */
  endRecheck(jobId: number, result: Rechecked, what: string): void {
    this.db
      .transaction(() => {
        const isNewest = this.db.query(
          "SELECT 1 FROM jobs AS j WHERE id = ? AND state = 'done' AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = j.ticket AND id > j.id)",
        );
        const blocks = result === "failed" && isNewest.get(jobId) !== null;
        this.endAside("rechecks", jobId, result, what, blocks);
        this.event(jobId, null, "staging", "note", { result, what });
        if (blocks) this.setState(jobId, "blocked", what);
      })
      .immediate();
  }

  /** What has ended and is not on its ticket yet. One that blocked its job is told with that. */
  untoldRechecks(): { job: Job; result: Rechecked; what: string }[] {
    return this.untoldAsides("rechecks");
  }

  /**
   * Tickets that were sent back, know it, and have no proposal of what they
   * lack, oldest first.
   */
  toPropose(): ToDo[] {
    return this.dueAsides("proposals", "state = 'needs_spec' AND announced >= change");
  }

  /** How many times since then an agent has worked on a proposal, whatever came of it. */
  proposedSince(at: number): number {
    const { n } = this.db
      .query(
        `SELECT count(*) AS n FROM (SELECT 1 FROM events WHERE step = '${AGENT}' AND run_id IS NULL
           AND at >= ? GROUP BY job_id, json_extract(data, '$.run'))`,
      )
      .get(at) as { n: number };
    return n;
  }

  /**
   * Keeps what came of one: `what` is for the ticket, and `told` when nobody has
   * to hear of it. One that is whole is the ticket itself; others get their keys
   * once they are filed. `madeFrom`: the version of the ticket that was read for it.
   */
  endProposal(
    jobId: number,
    result: ProposalResult,
    what: string,
    tickets: readonly ProposedData[] = [],
    told = false,
    madeFrom: string | null = null,
    questions: readonly Data[] = [],
  ): void {
    this.db
      .transaction(() => {
        this.endAside("proposals", jobId, result, what, told);
        this.db.run("UPDATE proposals SET made_from = ?, questions = ? WHERE job_id = ?", [
          ...[madeFrom, questions.length > 0 ? cleanJson(questions) : null, jobId],
        ]);
        this.event(jobId, null, "proposal", "note", { result, tickets: tickets.length });
        // A split ticket already told it would be done when this read was is told again,
        // now that the read found nothing: it waits for a person, and says so.
        const own = tickets[0]?.whole ? (this.job(jobId) as Job).ticket : null;
        // It may end once more, as something that nobody can take.
        this.db.run("DELETE FROM proposed_tickets WHERE job_id = ?", [jobId]);
        for (const [i, t] of tickets.entries())
          this.db.run(
            "INSERT INTO proposed_tickets (job_id, nth, ticket, is_as) VALUES (?, ?, ?, ?)",
            [jobId, i + 1, own, cleanJson(t)],
          );
      })
      .immediate();
  }

  /** The ticket says something else now than what the proposal was made from: it is worked out anew. */
  proposeAnew(jobId: number, notBefore: number): void {
    this.db
      .transaction(() => {
        this.db.run("DELETE FROM proposed_tickets WHERE job_id = ?", [jobId]);
        // "begun" stays: the next run gets a name of its own by it.
        this.db.run(
          `UPDATE proposals SET result = NULL, what = NULL, ended_at = NULL, made_from = NULL,
             questions = NULL, told = 0, tries = 0, claimed_until = NULL, not_before = ? WHERE job_id = ?`,
          [notBefore, jobId],
        );
        this.event(jobId, null, "proposal", "note", { result: "anew" });
      })
      .immediate();
  }

  untoldProposals(): {
    job: Job;
    result: ProposalResult;
    what: string;
    madeFrom: string | null;
  }[] {
    return this.untoldAsides<ProposalResult>("proposals").map((u) => ({
      ...u,
      ...(this.db
        .query("SELECT made_from AS madeFrom FROM proposals WHERE job_id = ?")
        .get(u.job.id) as { madeFrom: string | null }),
    }));
  }

  /** Whether something came of a proposal for this job already, and be it that none is needed. */
  hasProposal(jobId: number): boolean {
    const is = this.db.query("SELECT 1 FROM proposals WHERE job_id = ? AND result IS NOT NULL");
    return is.get(jobId) !== null;
  }

  /**
   * What was proposed for the ticket and is on it to read; null when nothing is.
   * One from before its last job is none: the ticket has been something else since.
   * `filed`: the keys of those that are below the ticket by now, in their order.
   */
  proposalFor(ticket: string): {
    jobId: number;
    madeFrom: string | null;
    tickets: ProposedData[];
    filed: string[];
    /** What only a person can say, for one DECISION ticket. */
    questions: Data[];
  } | null {
    const last = this.db
      .query(
        `SELECT job_id AS jobId, made_from AS madeFrom, questions FROM proposals
         WHERE job_id = (SELECT max(id) FROM jobs WHERE ticket = ?) AND result = 'proposed' AND told = 1`,
      )
      .get(ticket) as { jobId: number; madeFrom: string | null; questions: string | null } | null;
    if (!last) return null;
    const rows = this.db
      .query("SELECT is_as, ticket FROM proposed_tickets WHERE job_id = ? ORDER BY nth")
      .all(last.jobId) as { is_as: string; ticket: string | null }[];
    const tickets = rows.map((r) => JSON.parse(r.is_as) as ProposedData);
    const filed = tickets[0]?.whole ? [] : rows.flatMap((r) => r.ticket ?? []);
    const { questions, ...rest } = last;
    return { ...rest, tickets, filed, questions: questions ? JSON.parse(questions) : [] };
  }

  /**
   * Whether the job only read its ticket and found nothing to do: it is no work.
   * Not one that found the ticket had all it needs, for that is about to be worked on.
   */
  foundNothing(jobId: number): boolean {
    return (
      this.db
        .query("SELECT 1 FROM proposals WHERE job_id = ? AND result = 'none' AND what IS NOT ?")
        .get(jobId, WORKED_AS_IT_IS) !== null
    );
  }

  /**
   * Whether an agent read the ticket, found nothing for agents, and that is on the ticket: its
   * note says in its own words what is left, which may be a person's to do. Not a round the
   * factory wrote itself with no read (one worked out already has no run), nor one a person's
   * change made moot (nothing was told), nor one not on the ticket yet.
   */
  readFoundNothing(jobId: number): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM proposals WHERE job_id = ? AND result = 'none' AND run IS NOT NULL
             AND told = 1 AND what NOT IN (?, ?)`,
        )
        .get(jobId, WORKED_AS_IT_IS, NOTHING_PROPOSED) !== null
    );
  }

  /**
   * The parts the factory filed that have had no job yet, the newest 250: the poll looks at
   * them whatever team they are in, since a part goes where its ticket went, also to a team
   * that is not the target's when a person moved the ticket there. One seen closed or gone is
   * read again only once `sinceEnded` has passed: opened again in another team, with its webhook
   * lost, nothing else would find it.
   */
  partsWithoutJob(now: number, sinceEnded: number): string[] {
    const rows = this.db
      .query(
        `SELECT p.ticket AS key FROM proposed_tickets AS p JOIN jobs AS j ON j.id = p.job_id
         WHERE p.ticket IS NOT NULL AND p.ticket <> j.ticket
           AND (p.ended_at IS NULL OR p.ended_at <= ?)
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = p.ticket)
         ORDER BY p.job_id DESC, p.nth LIMIT 250`,
      )
      .all(now - sinceEnded) as { key: string }[];
    return rows.map((r) => r.key);
  }

  /**
   * A part the factory filed that is found under another key now: a person moved it to another
   * team before it had a job, so no job's ticket id carries the move (`renamed`). Only rows of
   * parts: a ticket's own row stays with its job.
   */
  partRenamed(from: string, to: string): void {
    if (from === to) return;
    this.db.run(
      `UPDATE proposed_tickets SET ticket = ?1 WHERE ticket = ?2
         AND ticket <> (SELECT ticket FROM jobs WHERE id = proposed_tickets.job_id)`,
      [to, from],
    );
  }

  /**
   * A part seen closed or gone before it had a job (`at`, also each time it is read so again),
   * or open again (null). Says whether it changed between the two.
   */
  partEnded(key: string, at: number | null): boolean {
    const rows = `ticket = ?1 AND ticket <> (SELECT ticket FROM jobs WHERE id = proposed_tickets.job_id)`;
    const was = this.db
      .query(`SELECT ended_at FROM proposed_tickets WHERE ${rows} LIMIT 1`)
      .get(key) as { ended_at: number | null } | null;
    if (!was) return false;
    this.db.run(`UPDATE proposed_tickets SET ended_at = ?2 WHERE ${rows}`, [key, at]);
    return (was.ended_at === null) !== (at === null);
  }

  /** Whether the factory filed `key` as a part below one of its tickets. */
  isFiledPart(key: string): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM proposed_tickets AS p JOIN jobs AS j ON j.id = p.job_id
           WHERE p.ticket = ? AND p.ticket <> j.ticket LIMIT 1`,
        )
        .get(key) !== null
    );
  }

  /** The parts one proposal round filed below its ticket, in their order. */
  partsFiledBy(jobId: number): string[] {
    const rows = this.db
      .query(
        `SELECT p.ticket AS key FROM proposed_tickets AS p JOIN jobs AS j ON j.id = p.job_id
         WHERE p.job_id = ? AND p.ticket IS NOT NULL AND p.ticket <> j.ticket ORDER BY p.nth`,
      )
      .all(jobId) as { key: string }[];
    return rows.map((r) => r.key);
  }

  /** What was filed below the ticket by all that was worked out for it, oldest first. */
  filedFor(ticket: string): { key: string; title: string }[] {
    const rows = this.db
      .query(
        `SELECT p.ticket AS key, json_extract(p.is_as, '$.title') AS title
         FROM proposed_tickets AS p JOIN jobs AS j ON j.id = p.job_id
         WHERE j.ticket = ? AND p.ticket IS NOT NULL AND p.ticket <> j.ticket
           -- One that a person gave up is no longer being done: it may be proposed again.
           AND COALESCE((SELECT state FROM jobs WHERE ticket = p.ticket ORDER BY id DESC LIMIT 1), '')
             <> 'closed'
         ORDER BY p.job_id, p.nth`,
      )
      .all(ticket) as { key: string; title: string }[];
    return rows;
  }

  /** A DECISION ticket is filed: the poll watches it from now on. Once per key. */
  asked(a: Omit<Ask, "askedAt" | "nudged" | "carried">, at = this.now()): void {
    this.db.run(
      `INSERT OR IGNORE INTO asks (key, url, ticket, job_id, kind, asked_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [a.key, a.url, a.ticket, a.jobId, a.kind, at],
    );
  }

  /** The DECISION tickets that no answer has ended yet, oldest first. */
  openAsks(ticket?: string): Ask[] {
    const rows = this.db
      .query(
        `SELECT key, url, ticket, job_id AS jobId, kind, asked_at AS askedAt, nudged, carried
         FROM asks WHERE ending IS NULL AND (?1 IS NULL OR ticket = ?1) ORDER BY asked_at, key`,
      )
      .all(ticket ?? null) as (Omit<Ask, "nudged" | "carried"> & {
      nudged: number;
      carried: number;
    })[];
    return rows.map((r) => ({ ...r, nudged: r.nudged === 1, carried: r.carried === 1 }));
  }

  /** Its answer is in the ticket it came from now. */
  carriedAsk(key: string): void {
    this.db.run("UPDATE asks SET carried = 1 WHERE key = ?", [key]);
  }

  /**
   * Whether this job is the one an answer started: the first on the ticket since
   * a question about it was answered. A later one is a request of its own.
   */
  answeredBefore(ticket: string, jobId: number): boolean {
    const is = this.db.query(
      `SELECT 1 FROM asks AS a JOIN jobs AS j ON j.id = ?2
       WHERE a.ticket = ?1 AND a.ending = 'answered' AND a.ended_at <= j.created_at
         AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = ?1 AND id > a.job_id AND id < ?2
           AND created_at >= a.ended_at)`,
    );
    return is.get(ticket, jobId) !== null;
  }

  /** It was answered, or cancelled: the work it held goes on, or is told that it will not. */
  endAsk(
    key: string,
    ending: "answered" | "dropped",
    answer: string | null,
    at = this.now(),
  ): void {
    this.db.run(
      "UPDATE asks SET ending = ?, answer = ?, ended_at = ? WHERE key = ? AND ending IS NULL",
      [ending, ending === "answered" ? answer || "(no words)" : null, at, key],
    );
  }

  /** It was asked to say the answer, which happens once. */
  nudgedAsk(key: string): void {
    this.db.run("UPDATE asks SET nudged = 1 WHERE key = ?", [key]);
  }

  /** Whether a question that this job asked has been answered: what it worked out then is outdated. */
  wasAnswered(jobId: number): boolean {
    const is = this.db.query("SELECT 1 FROM asks WHERE job_id = ? AND ending = 'answered'");
    return is.get(jobId) !== null;
  }

  /**
   * The tickets with a proposal on them to read that work has not begun by yet,
   * oldest first. Not one from before work began by it without a person.
   */
  toTake(): string[] {
    const rows = this.db
      .query(
        `SELECT ticket FROM jobs AS j JOIN proposals ON job_id = id
         WHERE result = 'proposed' AND told = 1 AND made_from IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = j.ticket AND id > j.id)
           AND NOT EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = '${TAKEN}')
         ORDER BY id`,
      )
      .all() as { ticket: string }[];
    return rows.map((r) => r.ticket);
  }

  /** The proposal was acted on, or `why` it cannot be: it is not looked at again. */
  tookProposal(jobId: number, why: string | null): void {
    this.event(jobId, null, TAKEN, "note", { why });
  }

  /** Whether work began by what was proposed for this job, or on what was filed for it. */
  wasTaken(jobId: number): boolean {
    const is = this.db.query(
      `SELECT 1 FROM events WHERE job_id = ? AND step = '${TAKEN}' AND json_extract(data, '$.why') IS NULL`,
    );
    return is.get(jobId) !== null;
  }

  /**
   * The filed parts of the newest plan for this ticket that work began by, when that plan was a
   * split, each with how it stands: `ended` when its newest job was merged or given up, `hasJob`
   * false when it has none yet (then only its ticket can say whether a person gave it up). Empty
   * when the newest plan was the ticket as a whole, nothing was filed, or its people were already
   * told the parts are over. A plan that only asked questions is no plan of the work: the one
   * before it holds.
   */
  splitParts(ticket: string): { ticket: string; ended: boolean; hasJob: boolean }[] {
    const rows = this.db
      .query(
        `WITH plan AS (SELECT j.id FROM jobs AS j
             JOIN events AS e ON e.job_id = j.id AND e.step = '${TAKEN}'
               AND json_extract(e.data, '$.why') IS NULL
             WHERE j.ticket = ?1
               AND EXISTS (SELECT 1 FROM proposed_tickets AS q WHERE q.job_id = j.id)
             ORDER BY j.id DESC LIMIT 1)
         SELECT p.ticket,
           (SELECT state FROM jobs WHERE ticket = p.ticket ORDER BY id DESC LIMIT 1) AS state
         FROM proposed_tickets AS p JOIN plan ON p.job_id = plan.id
         WHERE json_extract(p.is_as, '$.whole') = 0 AND p.ticket IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM events AS told WHERE told.job_id = plan.id
             AND told.step = '${PARTS_TOLD}' AND told.id > coalesce((SELECT max(r.id) FROM events AS r
               WHERE r.job_id = plan.id AND r.step = '${PARTS_RETELL}'), 0))
         ORDER BY p.nth`,
      )
      .all(ticket) as { ticket: string; state: JobState | null }[];
    return rows.map((r) => ({
      ticket: r.ticket,
      ended: r.state === "done" || r.state === "closed",
      hasJob: r.state !== null,
    }));
  }

  /** The ticket of a proposal with this number, from 1, is in the tracker now by this key. */
  filedProposal(jobId: number, nth: number, key: string): void {
    this.db.run(
      "UPDATE proposed_tickets SET ticket = ?, accepted = 1 WHERE job_id = ? AND nth = ?",
      [key, jobId, nth],
    );
  }

  /**
   * Tickets that do not know yet that the work on all that was filed below them
   * has ended: those where none of it is being worked on. Each part comes with
   * how its work ended, or null when only its ticket can say whether that is
   * over: no job was made for it yet, or the last one waits for a person.
   */
  partsOver(): { job: Job; parts: { ticket: string; end: "done" | "closed" | null }[] }[] {
    const rows = this.db
      .query(
        `SELECT p.job_id AS id, p.ticket,
           (SELECT state FROM jobs WHERE ticket = p.ticket ORDER BY id DESC LIMIT 1) AS state
         FROM proposed_tickets AS p
         WHERE json_extract(is_as, '$.whole') = 0
           AND EXISTS (SELECT 1 FROM events WHERE job_id = p.job_id AND step = '${TAKEN}'
             AND json_extract(data, '$.why') IS NULL)
           AND NOT EXISTS (SELECT 1 FROM events AS t WHERE t.job_id = p.job_id AND t.step = '${PARTS_TOLD}'
             AND t.id > coalesce((SELECT max(id) FROM events
               WHERE job_id = p.job_id AND step = '${PARTS_RETELL}'), 0))
         ORDER BY p.job_id, nth`,
      )
      .all() as { id: number; ticket: string; state: JobState | null }[];
    return [...Map.groupBy(rows, (r) => r.id)]
      .filter(([, all]) => all.every((r) => r.state === null || ENDED.includes(`'${r.state}'`)))
      .map(([id, all]) => ({
        job: this.job(id) as Job,
        parts: all.map(({ ticket, state }) => ({
          ticket,
          end: state === "done" || state === "closed" ? state : null,
        })),
      }));
  }

  /** `waits`: it was told to wait for newer work on its ticket, and is told again when that ends. */
  /**
   * A closed job that a take-back looked at: its ticket open again, or its take-back refused.
   * What counts from its close (the day of grace, the month it is watched) counts from now.
   */
  /**
   * A closed job is closed again for another reason, from now: what waits a day from its close
   * (a take-back) waits from this one. A person's stop, and then the ticket closed.
   */
  reclose(jobId: number, reason: string): void {
    this.db.run(
      "UPDATE jobs SET reason = ?, updated_at = ? WHERE id = ? AND state = 'closed' AND lease IS NULL",
      [reason, this.now(), jobId],
    );
  }

  touchClosed(jobId: number): void {
    this.db.run(
      "UPDATE jobs SET updated_at = ? WHERE id = ? AND state = 'closed' AND lease IS NULL",
      [this.now(), jobId],
    );
  }

  /** A person's stop was seen to and came off: the next one on this job is a new stop. */
  stopEnded(jobId: number): void {
    this.event(jobId, null, STOP_ENDED, "note", {});
  }

  /** How many of a person's stops on this job were seen to and came off. */
  stopsEnded(jobId: number): number {
    const row = this.db
      .query(`SELECT count(*) AS n FROM events WHERE job_id = ? AND step = '${STOP_ENDED}'`)
      .get(jobId) as { n: number };
    return row.n;
  }

  toldParts(jobId: number, waits = false): void {
    this.event(jobId, null, PARTS_TOLD, "note", waits ? { waits } : {});
  }

  /**
   * Each earlier round of this ticket that was told its parts were over is told again, for
   * `by`, newer work on the ticket, has ended: that telling may have said to wait for it.
   */
  private retellOwn(ticket: string, by: number): void {
    // Only one whose last telling said to wait: one told it is done, or that a part was not
    // merged, waits for nothing, and a telling again could close what a person reopened.
    const told = this.db
      .query(
        `SELECT j.id FROM jobs AS j WHERE j.ticket = ? AND j.id < ?
           AND (SELECT json_extract(data, '$.waits') FROM events WHERE job_id = j.id
                AND step = '${PARTS_TOLD}' ORDER BY id DESC LIMIT 1) = 1`,
      )
      .all(ticket, by) as { id: number }[];
    for (const { id } of told) this.event(id, null, PARTS_RETELL, "note", { read: ticket });
  }

  /**
   * A part was merged: each parent already told its parts were over is told again, so that one
   * whose parts are now all merged is done. A stopped or closed part counted as over then, and
   * may be merged later by any way there is (watched while stopped, opened again, run anew).
   */
  private retellParts(part: string): void {
    const told = this.db
      .query(
        `SELECT DISTINCT p.job_id AS id FROM proposed_tickets AS p
         WHERE p.ticket = ? AND json_extract(p.is_as, '$.whole') = 0
           AND EXISTS (SELECT 1 FROM events WHERE job_id = p.job_id AND step = '${PARTS_TOLD}')`,
      )
      .all(part) as { id: number }[];
    for (const { id } of told) this.event(id, null, PARTS_RETELL, "note", { part });
  }

  /** How many times a parent was set to be told again that its parts are over. */
  partsRetold(jobId: number): number {
    return this.events(jobId).filter((e) => e.step === PARTS_RETELL).length;
  }

  /** The proposal for the ticket itself is taken: what its work then begins with is judged by it. */
  acceptedProposal(jobId: number, lackedNothing: boolean): { lackedNothing: boolean } {
    // The first time it is acted on says how it was: after a crash the text that is there may
    // be the one that was put in then, so a later time cannot tell.
    this.db.run("UPDATE proposed_tickets SET accepted = ? WHERE job_id = ? AND accepted = 0", [
      ...[lackedNothing ? 2 : 1, jobId],
    ]);
    const row = this.db
      .query("SELECT max(accepted) AS a FROM proposed_tickets WHERE job_id = ?")
      .get(jobId) as { a: number | null } | null;
    return { lackedNothing: row?.a === 2 };
  }

  /** Every ticket that was proposed, oldest first. */
  proposed(): ProposalTaken[] {
    return this.db
      .query(
        `SELECT ticket, json_extract(is_as, '$.spec.ticketClass') AS class, taken
         FROM proposed_tickets ORDER BY job_id, nth`,
      )
      .all() as ProposalTaken[];
  }

  /** Work begins on the ticket: whether by what was proposed for it last. */
  private takenAs(ticket: string, spec: object): void {
    const last = this.db
      .query(
        `SELECT job_id, nth, is_as, taken, accepted FROM proposed_tickets WHERE ticket = ?
         ORDER BY job_id DESC LIMIT 1`,
      )
      .get(ticket) as {
      job_id: number;
      nth: number;
      is_as: string;
      taken: string | null;
      accepted: number;
    } | null;
    // Later jobs of it say nothing of the proposal, and nor does work that a person wrote
    // without taking it.
    if (!last || last.taken !== null || last.accepted === 0) return;
    // One kept before tickets could name several workspaces had one, `workspace`.
    const { workspace, ...kept } = JSON.parse(last.is_as).spec ?? {};
    const was = typeof workspace === "string" ? { ...kept, workspaces: [workspace] } : kept;
    const isSame = Bun.deepEquals(was, JSON.parse(cleanJson(spec)));
    this.db.run("UPDATE proposed_tickets SET taken = ? WHERE job_id = ? AND nth = ?", [
      ...[isSame ? "as_it_was" : "changed", last.job_id, last.nth],
    ]);
  }

  /** Whether this job was merged and did not hold on staging. */
  hasFailedThere(jobId: number): boolean {
    return (
      this.db.query("SELECT 1 FROM rechecks WHERE job_id = ? AND result = 'failed'").get(jobId) !==
      null
    );
  }

  /** Merged work since then that did not hold on staging, or of which that is not known, while its ticket has no newer job. */
  notHeld(since: number): { ticket: string; result: Rechecked; what: string }[] {
    return this.db
      .query(
        `SELECT j.ticket, r.result, r.what FROM rechecks AS r JOIN jobs AS j ON j.id = r.job_id
         WHERE r.result IN ('failed', 'unknown') AND r.ended_at >= ?
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE ticket = j.ticket AND id > j.id) ORDER BY j.id`,
      )
      .all(since) as { ticket: string; result: Rechecked; what: string }[];
  }

  /** Stops new work until every source that paused it has resumed it. */
  /** When `what` first happened: `at` the first time it is asked, the same ever after. */
  first(what: string, at: number): number {
    this.db
      .query("INSERT INTO firsts (what, at) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .run(what, at);
    const row = this.db.query("SELECT at FROM firsts WHERE what = ?").get(what) as { at: number };
    return row.at;
  }

  pause(source: string, reason: string): void {
    this.db.run(
      `INSERT INTO pauses (source, reason, at, since) VALUES (?1, ?2, ?3, ?3)
       ON CONFLICT (source) DO UPDATE SET reason = excluded.reason, at = excluded.at`,
      [source, redact(reason), this.now()],
    );
  }

  /**
   * Takes back this source's pause only; false when it had none. One made at
   * `before` or later stays: what is known from before does not speak for it.
   */
  resume(source: string, before = Number.MAX_SAFE_INTEGER): boolean {
    const gone = this.db.run("DELETE FROM pauses WHERE source = ? AND at < ?", [source, before]);
    return gone.changes === 1;
  }

  /** What is holding back new work; empty when nothing is. */
  pauses(): Pause[] {
    return this.db
      .query("SELECT source, reason, at, since FROM pauses ORDER BY at, source")
      .all() as Pause[];
  }

  /** The protected branch that is red now; null while it is not known to be. */
  redMain(): RedMain | null {
    const row = this.db
      .query(
        `SELECT id, run, commit_id AS "commit", after, jobs, newest, ticket
         FROM red_mains WHERE ended_at IS NULL`,
      )
      .get() as (Omit<RedMain, "jobs"> & { jobs: string }) | null;
    return row && { ...row, jobs: JSON.parse(row.jobs) };
  }

  /** From now on it is red, and no new work starts. */
  beginRed(red: Omit<RedMain, "id" | "ticket">, reason: string): void {
    this.db
      .transaction(() => {
        this.db.run(
          `INSERT INTO red_mains (run, commit_id, after, jobs, newest, since)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [...[red.run, red.commit, red.after, cleanJson(red.jobs)], ...[red.newest, this.now()]],
        );
        this.pause(RED_MAIN, reason);
      })
      .immediate();
  }

  /** What is known of it by now. Not of one that has ended: a person was faster. */
  changeRed(id: number, red: RedNow & { ticket: string | null }, reason: string): void {
    this.db
      .transaction(() => {
        const { changes } = this.db.run(
          `UPDATE red_mains SET jobs = ?, newest = ?, ticket = ?
           WHERE id = ? AND ended_at IS NULL`,
          [cleanJson(red.jobs), red.newest, red.ticket, id],
        );
        if (changes === 1) this.pause(RED_MAIN, reason);
      })
      .immediate();
  }

  /** Ends it, and its pause; false when there was none. */
  endRed(by: "green" | "person"): boolean {
    return this.db
      .transaction(() => {
        const { changes } = this.db.run(
          "UPDATE red_mains SET ended_at = ?, ended_by = ? WHERE ended_at IS NULL",
          [this.now(), by],
        );
        const paused = this.resume(RED_MAIN);
        return changes === 1 || paused;
      })
      .immediate();
  }

  /** The newest CI run of which a person said that new work goes on in spite of it; 0 for none. */
  forgiven(): number {
    const { newest } = this.db
      .query("SELECT coalesce(max(newest), 0) AS newest FROM red_mains WHERE ended_by = 'person'")
      .get() as { newest: number };
    return newest;
  }

  /**
   * Gives a profile no new run until then, or until a person resumes it (null).
   * Of two pauses the longer one stays, with its reason; false when that was there.
   */
  pauseProfile(profile: string, until: number | null, reason: string): boolean {
    const { changes } = this.db.run(
      `INSERT INTO profile_pauses (profile, until, reason) VALUES (?1, ?2, ?3)
       ON CONFLICT (profile) DO UPDATE SET until = excluded.until, reason = excluded.reason
         WHERE excluded.until IS NULL OR excluded.until > until`,
      [profile, until, redact(reason)],
    );
    return changes > 0;
  }

  /** Gives a profile no new run until its credential is right; false when that was known. */
  badCredential(profile: string, reason: string): boolean {
    const { changes } = this.db.run(
      `INSERT INTO bad_credentials (profile, reason) VALUES (?1, ?2)
       ON CONFLICT (profile) DO UPDATE SET reason = excluded.reason WHERE excluded.reason <> reason`,
      [profile, redact(reason)],
    );
    return changes > 0;
  }

  /** Its credential is right again. What else it is paused for stays; false when it was not bad. */
  goodCredential(profile: string): boolean {
    return this.db.run("DELETE FROM bad_credentials WHERE profile = ?", [profile]).changes > 0;
  }

  /** Takes a profile's pauses back; false when it had none. */
  resumeProfile(profile: string): boolean {
    const was = this.isPaused(profile);
    this.db.run("DELETE FROM profile_pauses WHERE profile = ?", [profile]);
    this.goodCredential(profile);
    return was;
  }

  isPaused(profile: string): boolean {
    return this.pausedProfiles().some((p) => p.profile === profile);
  }

  /** A profile's credential first, where it has both pauses: that one needs somebody now. */
  pausedProfiles(): ProfilePause[] {
    const rows = this.db
      .query(
        `SELECT profile, until, reason, 0 AS credential FROM profile_pauses
           WHERE until IS NULL OR until > ?
         UNION ALL SELECT profile, NULL, reason, 1 FROM bad_credentials
         ORDER BY profile, credential DESC`,
      )
      .all(this.now()) as (Omit<ProfilePause, "credential"> & { credential: number })[];
    return rows.map((r) => ({ ...r, credential: r.credential === 1 }));
  }

  /**
   * Keeps what a call of the agent used. Without a lease: it is spent, whoever
   * has the job now. One for a proposal belongs to no run of the job, so its
   * data names where it was.
   */
  called({ id, job_id }: Pick<Run, "id" | "job_id">, data: AgentCalled): void {
    if (this.run(id)) this.event(job_id, id, AGENT, "note", data);
    else this.event(job_id, null, AGENT, "note", { ...data, run: id });
  }

  /** Every job there has been with what happened to it, both oldest first. */
  past(): Past[] {
    return this.db.transaction(() => {
      const jobs = this.db
        .query("SELECT id, ticket, class, runs, created_at AS created FROM jobs ORDER BY id")
        .all() as Omit<Past, "events">[];
      const all = new Map(jobs.map((j) => [j.id, { ...j, events: [] as PastEvent[] }]));
      const of = (key: string) => `iif(step = 'state', json_extract(data, '$.${key}'), NULL)`;
      const events = this.db
        .query(
          `SELECT job_id, step, status, run_id AS run, at, ${of("state")} AS state,
             ${of("reason")} AS reason, ${of("commit")} AS "commit" FROM events
           WHERE step NOT IN ('${AGENT}', 'claim', 'told') ORDER BY id`,
        )
        .all() as (PastEvent & { job_id: number })[];
      for (const { job_id, ...e } of events) all.get(job_id)?.events.push(e);
      return [...all.values()];
    })();
  }

  /**
   * The pull requests of the factory that have ended, oldest first, each with its
   * last job. Of a class that was opened again only those since then.
   */
  pulled(): Pulled[] {
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT j.ticket, j.class, j.pull, e.at, e.id, json_extract(e.data, '$.state') = 'closed' AS closed,
             (SELECT data FROM events WHERE job_id = j.id AND step = '${PEOPLE}'
               ORDER BY id DESC LIMIT 1) AS lines
           FROM jobs AS j JOIN events AS e ON e.job_id = j.id AND e.step = 'state'
           WHERE j.pull IS NOT NULL AND (json_extract(e.data, '$.state') = 'done'
             OR json_extract(e.data, '$.state') = 'closed'
               AND json_extract(e.data, '$.reason') IN (?, ?))) AS p
         WHERE p.at > coalesce((SELECT o.at FROM opened_again AS o WHERE o.class = p.class), 0)
         ORDER BY id`,
      )
      .all(PULL_CLOSED, PULL_GONE) as (Omit<Pulled, "closed" | "lines"> & {
      id: number;
      closed: number;
      lines: string | null;
    })[];
    return rows.map(({ id: _, closed, lines, ...p }) => {
      const read = lines === null ? null : (JSON.parse(lines) as Partial<Lines>);
      const { factory, people } = read ?? {};
      const known = factory !== undefined && people !== undefined;
      return { ...p, closed: closed === 1, lines: known ? { factory, people } : null };
    });
  }

  /** Merged jobs of whose pull request nobody has read yet who wrote what, oldest first. */
  toRead(): { id: number; ticket: string; pull: number }[] {
    return this.db
      .query(
        `SELECT id, ticket, pull FROM jobs AS j WHERE pull IS NOT NULL
           AND EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = 'state'
             AND json_extract(data, '$.state') = 'done')
           AND NOT EXISTS (SELECT 1 FROM events WHERE job_id = j.id AND step = '${PEOPLE}')
         ORDER BY id`,
      )
      .all() as { id: number; ticket: string; pull: number }[];
  }

  /** Keeps who wrote what, or why that will never be known. */
  readPull(jobId: number, is: Lines | string): void {
    this.event(jobId, null, PEOPLE, "note", typeof is === "string" ? { unknown: is } : { ...is });
  }

  /** What became of this class's work up to now does not count any more. */
  openAgain(name: string): void {
    this.db.run(
      `INSERT INTO opened_again (class, at) VALUES (?, ?)
       ON CONFLICT (class) DO UPDATE SET at = excluded.at`,
      [name, this.now()],
    );
  }

  /** What each profile's calls have used since then, up to another moment if one is named. */
  used(since: number, until = Number.MAX_SAFE_INTEGER): Used[] {
    const of = (key: string) => `json_extract(data, '$.${key}')`;
    return this.db
      .query(
        `SELECT ${of("profile")} AS profile, count(*) AS calls,
           sum(${of("inputTokens")} IS NULL) AS unknown,
           coalesce(sum(${of("inputTokens")}), 0) AS inputTokens,
           coalesce(sum(${of("outputTokens")}), 0) AS outputTokens,
           sum(${of("costUsd")}) AS costUsd,
           sum(${of("costUsd")} IS NULL AND (${of("status")} <> 'upstream_error'
             OR ${of("answered")} IS NOT NULL)) AS uncosted
         FROM events WHERE step = '${AGENT}' AND at >= ? AND at < ? GROUP BY 1 ORDER BY 1`,
      )
      .all(since, until) as Used[];
  }

  /** For `/status`. All read at once, so that its parts fit together. */
  overview(since: number): Overview {
    return this.db.transaction((): Overview => {
      const when = this.db.query(
        "SELECT lease_expires_at AS lease_until, not_before FROM jobs WHERE id = ?",
      );
      const jobs = this.open().map((job) => {
        const run = this.openRun(job.id);
        const last = run && this.lastStep(run.id);
        return {
          ...job,
          ...(when.get(job.id) as { lease_until: number | null; not_before: number }),
          run: run && {
            ...run,
            step: last?.step ?? null,
            status: last?.status ?? null,
            at: last?.at ?? run.started_at,
          },
        };
      });
      const came = this.db
        .query(
          `SELECT json_extract(e.data, '$.state') AS came, count(DISTINCT j.ticket) AS n
           FROM events e JOIN jobs j ON j.id = e.job_id
           WHERE e.step = 'state' AND e.at >= ?
             AND came IN ('in_review', 'needs_spec', 'blocked', 'done', 'closed') GROUP BY 1`,
        )
        .all(since) as { came: JobState; n: number }[];
      return {
        pauses: this.pauses(),
        jobs,
        came: Object.fromEntries(came.map((c) => [c.came, c.n])),
        profiles: { paused: this.pausedProfiles(), used: this.used(since) },
      };
    })();
  }

  /** Runs `act` in one transaction, only while the lease holds. */
  private held<T>(l: Lease, act: () => T): T {
    return this.db
      .transaction(() => {
        const mine = this.db
          .query("SELECT 1 FROM jobs WHERE id = ? AND lease = ? AND lease_expires_at > ?")
          .get(l.job.id, l.id, this.now());
        if (!mine) throw new LeaseLost(`job ${l.job.id}: the lease is gone`);
        return act();
      })
      .immediate();
  }

  private openRun(jobId: number): Run | null {
    return this.db
      .query(`SELECT ${RUN} FROM runs WHERE job_id = ? AND ended_at IS NULL`)
      .get(jobId) as Run | null;
  }

  private endRun(jobId: number, result: string): void {
    const run = this.db
      .query(
        "UPDATE runs SET ended_at = ?, result = ? WHERE job_id = ? AND ended_at IS NULL RETURNING id",
      )
      .get(this.now(), redact(result), jobId) as { id: string } | null;
    if (!run) throw new Error(`job ${jobId} has no open run`);
    this.event(jobId, run.id, "run", result === "lost" ? "failed" : "done", { result });
  }

  /** Sets a job's state, with no lease on it, and records the change. */
  private setState(
    jobId: number,
    state: JobState,
    reason?: string,
    notBefore = 0,
    about: About = {},
  ): void {
    this.db.run(
      `UPDATE jobs SET state = ?, reason = ?, not_before = ?, updated_at = ?, change = change + 1,
         lease = NULL, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
      [state, reason ? redact(reason) : null, notBefore, this.now(), jobId],
    );
    this.event(jobId, null, "state", "note", {
      state,
      ...(reason ? { reason } : {}),
      ...about,
    });
    // Whatever way a part's work came to be merged, a split ticket told before is told again,
    // in the same write, so a crash in between cannot lose it.
    // A split ticket told that newer work on it goes on hears again once that work is merged.
    // Not when it is closed: a person did that (took the ticket or its label away), or its pull
    // request is gone, and a telling then would close or comment on what they just changed.
    if (state === "done") {
      const job = this.db.query("SELECT ticket FROM jobs WHERE id = ?").get(jobId) as {
        ticket: string;
      } | null;
      if (job) this.retellParts(job.ticket);
      if (job) this.retellOwn(job.ticket, jobId);
    }
  }

  private event(
    jobId: number,
    runId: string | null,
    step: string,
    status: Event["status"],
    data?: Data,
  ): void {
    this.db.run(
      "INSERT INTO events (job_id, run_id, step, status, data, at) VALUES (?, ?, ?, ?, ?, ?)",
      [jobId, runId, step, status, data ? cleanJson(data) : null, this.now()],
    );
  }

  /** The last step a run began or ended. */
  private lastStep(runId: string): { step: Step; status: Status; at: number } | null {
    const known = STEPS.map((s) => `'${s}'`).join(", ");
    return this.db
      .query(
        `SELECT step, status, at FROM events WHERE run_id = ? AND step IN (${known}) ORDER BY id DESC LIMIT 1`,
      )
      .get(runId) as { step: Step; status: Status; at: number } | null;
  }

  /** Where a run was when it was last heard of. */
  private lastSeen(runId: string): string {
    const last = this.lastStep(runId);
    if (!last) return "before its first step";
    if (last.status === "started") return `during ${last.step}, which may have happened`;
    return last.status === "done" ? `after ${last.step}` : `after ${last.step} failed`;
  }

  /** The steps a run has finished, in the order of STEPS. */
  private finished(runId: string): Step[] {
    const rows = this.db
      .query("SELECT DISTINCT step FROM events WHERE run_id = ? AND status = 'done'")
      .all(runId) as { step: string }[];
    const done = new Set(rows.map((r) => r.step));
    return STEPS.filter((s) => done.has(s));
  }
}

/** SQLite compares a NaN as NULL, which reads as "nothing to do" for ever. */
function atLeastOne(name: string, n: number): void {
  if (!(n >= 1)) throw new RangeError(`${name} must be at least 1, not ${n}`);
}

/** The step after the last finished one; null when all are done. */
function nextStep(finished: Step[]): Step | null {
  const last = finished.at(-1);
  return last ? (STEPS[STEPS.indexOf(last) + 1] ?? null) : STEPS[0];
}
