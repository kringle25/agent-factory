/**
 * What the dispatcher needs of a tracker and of a forge, and the errors each throws.
 * The loop holds only these, and builds its clients through `clients.ts` from the provider
 * `config/factory.yaml` names. Linear (`tracker.ts`) and Forgejo (`forge.ts`) are the first.
 *
 * Every write of either can be repeated: it reads first, changes only what differs, and keys
 * what it makes on what it is about, so a run that crashed halfway does each thing once.
 *
 * Still Forgejo's or Linear's own, outside these interfaces: the reads of the target's files
 * (`toolchain.ts` targetRepo), the webhooks and their signatures (`webhooks.ts`), the tool mirror
 * (`proxmox/tool-mirror.ts`) and the ticket markdown the intake reads (`intake.ts`). A second
 * provider brings those too; until then the config offers no provider that lacks them.
 */
import type {
  BranchRun,
  Checks,
  Job,
  PullCommit,
  PullRequest,
  PullReview,
  Run,
  Thread,
  Withdrawn,
} from "./forge";
import type { AgentLabel, Filed, Notes, Part, Question, STOP, Ticket, Trouble } from "./tracker";

/**
 * What a forge throws when a call does not do what was asked. The dispatcher tells what to do
 * next from these alone, so a forge throws nothing else for what its API answered.
 *
 * `later`: the same call may work then. Otherwise somebody has to change something first, and
 * `refused` says what: the factory's access to the forge, which fails every call alike. Without
 * it, only what was asked for is at fault.
 */
export class ForgeError extends Error {
  constructor(
    message: string,
    readonly later: { afterMs: number } | null,
    /** What the API answered, if it did. */
    readonly status?: number,
    readonly refused = false,
  ) {
    super(message);
  }
}

/** The forge shows its repo, and no such pull request in it. */
export class PullGone extends ForgeError {}

/**
 * What a tracker throws when a call does not do what was asked, read the same way.
 *
 * `later`: the same call may work then. Otherwise somebody has to change something first, and
 * `whose` says what: this ticket, or the factory's own access or setup, which fails every ticket
 * alike.
 */
export class TrackerError extends Error {
  constructor(
    message: string,
    readonly later: { afterMs: number } | null,
    readonly whose: "ticket" | "factory" = "factory",
  ) {
    super(message);
  }
}

/**
 * A ticket with more links of one kind than the factory reads: it is there, and what it lacks is
 * not what keeps it back. Its to put right all the same.
 */
export class TooManyLinks extends TrackerError {
  constructor(message: string) {
    super(message, null, "ticket");
  }
}

/** The trackers there is a provider for. */
export const TRACKER_PROVIDERS = ["linear", "jira"] as const;
export type TrackerProvider = (typeof TRACKER_PROVIDERS)[number];
/** The forges there is a provider for. */
export const FORGE_PROVIDERS = ["forgejo", "github"] as const;
export type ForgeProvider = (typeof FORGE_PROVIDERS)[number];

/**
 * The provider a config names, or the first one when it names none: a config from before
 * there was a choice meant that one.
 */
export function providerOf<P extends string>(raw: unknown, known: readonly P[], at: string): P {
  if (raw === undefined) return known[0] as P;
  if (typeof raw !== "string" || !(known as readonly string[]).includes(raw))
    throw new Error(`${at} must be one of ${known.join(", ")}`);
  return raw as P;
}

/**
 * Where tickets come from, and where the factory says what it does with them. Every method
 * throws a TrackerError, never anything else, for what the tracker answered: with `later` when
 * the same call may work then (a rate limit, an outage), and `whose: "ticket"` when the ticket
 * is at fault. A ticket that is gone is a TrackerError of the ticket's, where a method does not
 * say it gives null for it.
 */
export interface TicketTracker {
  /**
   * How long after a change the tracker may still show what was there before it: a label put
   * on a moment ago is not yet taken for gone, nor one taken off for there.
   */
  readonly settleMs: number;
  ticket(key: string): Promise<Ticket>;
  /**
   * The keys of the tickets that carry this label, for what no webhook reported. At most 250,
   * the newest; the rest come once those are taken.
   */
  labelled(label: AgentLabel | typeof STOP): Promise<string[]>;
  /**
   * Leaves `want` as the only agent label on the ticket, or none, in place of those in `over`.
   * Says whether it is so now: if not, the ticket is gone or a person put an agent label there
   * that is in neither, and that stays.
   */
  label(key: string, want: AgentLabel | null, over: readonly AgentLabel[]): Promise<boolean>;
  /** Takes a person's `agent:stop` off the ticket once the factory has stopped for it; false when it is gone. */
  unstop(key: string): Promise<boolean>;
  /** Writes the ticket's description in place of `was`; when it does not say that any more, it throws. */
  describe(key: string, text: string, was: string): Promise<void>;
  /**
   * Files these tickets below the ticket, each blocked by those it comes after, and gives their
   * keys in order, once per `about`. `isFiled` hears of each as soon as it is there. Null when
   * the ticket is gone.
   */
  split(
    key: string,
    about: string,
    parts: readonly Part[],
    isFiled: (key: string, nth: number) => void,
  ): Promise<string[] | null>;
  /** Moves the ticket to `to` if it is in one of `from`; says whether it is there now. */
  move(key: string, to: string, from: readonly string[]): Promise<boolean>;
  /** Comments once per `about`, whatever the text; says whether the comment is there now. */
  comment(key: string, about: string, body: string): Promise<boolean>;
  /** Folds the comment of `about` away as over; false when there is none. */
  resolve(key: string, about: string): Promise<boolean>;
  /** One comment per `about` that says how things stand: written once, then changed in place. */
  progress(key: string, about: string, body: string): Promise<boolean>;
  /** What the people of the workspace wrote on the ticket for whoever works on it, oldest first. */
  notes(key: string): Promise<Notes>;
  /** When the dispatcher first signed in as itself, for a tracker that tells its comments by author. */
  appSince(at: number): void;
  /** The factory's own id in the tracker. */
  self(): Promise<string>;
  /** What people wrote on the ticket, oldest first, but for the factory's own under these `abouts`. */
  answers(key: string, abouts: readonly string[], since?: number): Promise<string[]>;
  /** Files a question only a person can settle as a ticket of its own, once; null when the ticket is gone. */
  decision(key: string, d: Question): Promise<Filed | null>;
  /** Files a ticket of high priority in the factory's project, once per `about`. */
  file(about: string, t: Trouble): Promise<Filed>;
  /** Keeps a template for new tickets with this text; what a person changed in it stays. */
  template(name: string, text: string): Promise<"there" | "written">;
}

/**
 * Where the target's code lives, its pull requests and its CI. Every method throws a ForgeError,
 * never anything else, for what the forge answered: with `later` when the same call may work
 * then, `refused` when the factory's access is at fault, and the API's `status`. A pull request
 * that is not there is PullGone.
 */
export interface CodeForge {
  /**
   * Puts the commit on the agent's branch, which has to be at `was` and may only grow; says
   * whether the branch is at the commit now. MUST refuse, by throwing, any branch that is not
   * `agent/<lowercase name>` and any commit that is not a full id: it never writes to a person's
   * branch or the protected one, whatever the caller asks.
   */
  push(branch: string, commit: string, was: string | null): Promise<boolean>;
  /** The branch's open pull request, or null. */
  find(branch: string): Promise<PullRequest | null>;
  /** The newest pull request of this branch or of one named after it with a number. */
  newestOf(branch: string): Promise<PullRequest | null>;
  /** Every open pull request of this branch and of those named after it with a number. */
  openOf(branch: string): Promise<PullRequest[]>;
  /** Opens the branch's pull request as a draft, or gives the open one as it is. */
  open(branch: string, title: string, body: string): Promise<PullRequest>;
  /** Puts labels on a pull request by name, and gives back those it does not have then. */
  label(number: number, names: readonly string[]): Promise<string[]>;
  /** Attaches a file to a pull request, unless it has one of that name. */
  attach(number: number, name: string, file: string): Promise<void>;
  /** Throws PullGone when there is none of that number. */
  pull(number: number): Promise<PullRequest>;
  /** Makes a draft ready and starts its full CI run; says whether it is ready now. */
  promote(number: number, o?: { pushedMsAgo?: number }): Promise<boolean>;
  /** Merges the protected branch into the pull request's. */
  updateBranch(number: number): Promise<"merged" | "current" | "conflict" | "refused" | "over">;
  /** Starts the full CI run anew the way the factory's account may; false when it is not open. */
  reopen(number: number, o?: { isBack?: boolean }): Promise<boolean>;
  /**
   * Takes back a pull request of the factory's that will not be merged, and deletes its branch.
   * MUST refuse one whose branch is not under `agent/`.
   */
  withdraw(number: number, why: string): Promise<Withdrawn>;
  /**
   * Deletes a branch of the factory's own; "gone" when there was none. MUST refuse any branch not
   * under `agent/`, and trust a "not there" only from a read, never from the delete.
   */
  dropBranch(branch: string): Promise<"deleted" | "gone">;
  /** The checks the forge wants before a merge into the protected branch. */
  required(): Promise<string[]>;
  /**
   * What the checks of a commit say, the required ones and `others` that count once they speak.
   * MUST refuse an empty `required`, for then every commit would pass; a draft's run counts for
   * nothing.
   */
  checks(
    commit: string,
    required: readonly string[],
    others?: (name: string) => boolean,
  ): Promise<Checks>;
  /** The CI runs for a commit, newest first. */
  runs(commit: string): Promise<Run[]>;
  /** The newest runs of a workflow on the protected branch, newest first. */
  branchRuns(workflow: string): Promise<BranchRun[]>;
  /** The commits of a pull request, without the merge itself. */
  commits(pull: number): Promise<PullCommit[]>;
  /** The reviews of a pull request, oldest first. */
  reviews(pull: number): Promise<PullReview[]>;
  /** What a review says about places in the change, without what was resolved. */
  threads(pull: number, review: number): Promise<Thread[]>;
  /** The jobs of a CI run. */
  jobs(run: number): Promise<Job[]>;
  /** The end of a job's log, at most `maxBytes` (64 KiB when not given), where it says what went wrong. */
  log(job: number, maxBytes?: number): Promise<string>;
  /** Runs the whole CI run again, after the given attempt; nothing if it already ran again. */
  rerun(run: number, attempt: number): Promise<void>;
  /** The commit a branch is at, or null when there is no such branch. */
  headOf(branch: string): Promise<string | null>;
  /** Brings the dispatcher's mirror up to date with the forge's branches. */
  fetch(): Promise<void>;
}
