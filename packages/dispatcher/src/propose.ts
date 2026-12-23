/**
 * Works out what a ticket lacks that was sent back (build-spec P6.10): an agent
 * reads the repo in a VM of its own, as it is on the protected branch, and what
 * it writes goes on the ticket as a comment (proposal.ts says what that is).
 * Work then begins by it (follow.ts).
 *
 * One at a time and only so many a day: what is ready has the first claim on
 * the cluster and on the profiles.
 */
import { agentSettings } from "@agent-factory/adapters";
import { type Context, proposalFiles } from "@agent-factory/context";
import type { TargetRules } from "@agent-factory/qa-guard";
import { endCalls, UpstreamFailed } from "./agent-call";
import {
  type AsideOptions,
  type InWorker,
  inWorker,
  messageOf,
  prepareAt,
  sayOn,
  transferOf,
  type Which,
} from "./aside";
import { assertNoLogins, confine } from "./confine";
import { CREDENTIAL_FILE, giveCredential } from "./credential";
import type { DecisionsConfig } from "./decisions";
import { ForgeError } from "./forge";
import { buildGraph, GRAPH_URL } from "./graph";
import { bringTranscript, type TranscriptsConfig } from "./handback";
import { NO_CLASS, readTicket, type TicketClass } from "./intake";
import { filesAt } from "./mirror";
import { AgentFailed, giveContext } from "./phases";
import { type Profile, startOfDay } from "./profiles";
import { type Proposal, type ProposalLimits, proposalComment, proposePhase } from "./proposal";
import type { CodeForge, TicketTracker } from "./providers";
import { NoRoom } from "./proxmox/workers";
import { type Lent, NeedsPerson, NoCredential, type Runner, until } from "./runner";
import { dataHoldsSecret } from "./secrets";
import {
  type Job,
  NOTHING_PROPOSED,
  type ProposalResult,
  type Store,
  type ToDo,
  WORKED_AS_IT_IS,
} from "./store";
import { ToolchainDrift } from "./toolchain";
import { shortOf, type Ticket, TooManyLinks, TrackerError, versionOf } from "./tracker";

const MIN = 60_000;
/** How often one is begun that its worker and not its agent was in the way of. */
const MAX_TRIES = 4;
const WAIT = { drift: 60 * MIN, other: 10 * MIN };
/** After so many waits for room, the forge or a provider the ticket hears that nothing comes: three days. */
const MAX_WAITS = (3 * 24 * 60 * MIN) / WAIT.other;
/** For what runs when the agent is done, or has been stopped. */
const TRANSCRIPT_MS = 3 * MIN;

export interface ProposeOptions extends AsideOptions {
  store: Store;
  forge: Pick<CodeForge, "headOf" | "fetch">;
  tracker: Pick<TicketTracker, "ticket" | "comment" | "label" | "settleMs">;
  runner: Pick<Runner, "lend">;
  /** Asks for new templates; asking twice builds them once. */
  rebuild: (why: string) => Promise<void>;
  /** What the target's document has of them now. */
  invariants: () => Promise<ReadonlySet<string>>;
  context: Context;
  target: AsideOptions["target"] & {
    classes: TicketClass[];
    rules: TargetRules;
    agents: unknown;
    decisions: DecisionsConfig;
  };
  /** What each CLI is denied. */
  agents: unknown;
  profiles: Readonly<Record<string, Pick<Profile, "adapter" | "call" | "minutes">>>;
  transcripts: TranscriptsConfig;
  /** How often an agent may work on one in a day; 0 for never. */
  perDay: number;
  now?: () => number;
}

type Untold = ReturnType<Store["untoldProposals"]>[number];

/** What is asked of the agent, and what its answer is held against. */
interface Asked {
  ticket: Ticket;
  gaps: string[];
  limits: ProposalLimits;
}
/** Why a ticket waits for nothing that could be proposed. */
type Over = "complete" | "closed" | "gone" | "seen to";
const isOver = (a: Asked | Over): a is Over => typeof a === "string";

export class Proposer {
  private readonly now: () => number;
  private readonly stopping = new AbortController();
  private going: Promise<void> | null = null;

  constructor(private readonly o: ProposeOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Puts what is proposed on its ticket, and begins the next one that is due. */
  async pass(): Promise<void> {
    const troubles: unknown[] = [];
    // Each is said: only the first fails the pass.
    const trouble = (ticket: string) => (e: unknown) => {
      this.o.log(`${ticket}: ${messageOf(e)}`);
      troubles.push(e);
    };
    for (const it of this.o.store.untoldProposals())
      await this.tell(it).catch(trouble(it.job.ticket));
    await this.beginNext(trouble);
    // Not before: one that cannot be told yet keeps none of the others waiting.
    if (troubles.length > 0) throw troubles[0];
  }

  private async tell({ job, result, what, madeFrom }: Untold): Promise<void> {
    // A person may have seen to it while the agent was at work.
    const asked = await this.asked(job);
    if (asked === "later") return;
    if (isOver(asked)) return this.drop(job, asked);
    // Or has written something else there, which no agent has read. One from before that was kept
    // says that a person has to start it, which nobody has to any more.
    const isOld = madeFrom === null ? result === "proposed" : madeFrom !== versionOf(asked.ticket);
    if (isOld && this.o.perDay === 0)
      // The next pass says that much.
      return this.end(job, "unknown", "the ticket was changed since an agent read it.");
    if (isOld) {
      this.o.log(`${job.ticket}: it was changed since an agent read it, and is worked out anew`);
      return this.o.store.proposeAnew(job.id, this.now() + WAIT.other);
    }
    const body =
      result === "unknown"
        ? `The factory tried to work out what this ticket is missing, but couldn't: ${what}\n\nAdd the \`agent:ready\` label to have it try again, or fill in what's missing in the ticket first.`
        : what;
    // By what it says: one that was worked out anew is said as well.
    const about = `job-${job.id}/proposal/${shortOf(body)}`;
    const refused = await sayOn(this.o, job.ticket, about, body);
    // Nobody can have read it, so no work begins by it. The next pass says that much.
    if (refused !== null && result === "proposed")
      this.end(job, "unknown", `the tracker does not take what came of it: ${refused}`);
    else this.o.store.toldAside("proposals", job.id);
  }

  /**
   * Nobody waits for it. The ticket was told that nobody has to do a thing, so
   * its label is put right first: no later look at it would.
   */
  private async drop(job: Job, why: Over): Promise<void> {
    const { store, tracker, log } = this.o;
    const to = { complete: "agent:ready", closed: null } as const;
    // One that lacked nothing but a link was told to put that right, and then to say so.
    if (why === "closed" || (why === "complete" && job.class === NO_CLASS)) {
      const stays = await tracker.label(job.ticket, to[why], ["agent:needs-spec"]).then(
        (isSo) => (isSo ? null : "it has another `agent:` label, which needs to come off first"),
        (e) => {
          if (!(e instanceof TrackerError) || e.later || e.whose !== "ticket") throw e;
          return e.message;
        },
      );
      if (stays !== null) log(`${job.ticket}: its label stays: ${stays}`);
      if (stays !== null && why === "complete")
        await sayOn(
          this.o,
          job.ticket,
          `job-${job.id}/not-ready`,
          `This ticket has everything it needs, but no agent can start on it yet because ${stays}.\n\nOnce that's fixed, add the \`agent:ready\` label.`,
        );
    }
    // One that is complete is worked on next, so it is told apart from one with nothing to do.
    const what = why === "complete" ? WORKED_AS_IT_IS : NOTHING_PROPOSED;
    store.endProposal(job.id, "none", what, [], true);
    log(`${job.ticket}: nothing is to be proposed any more: it is ${why}`);
  }

  /** Ends the one that is going. It is begun anew after the next start. */
  async stop(): Promise<void> {
    this.stopping.abort(new Error("the dispatcher was stopped"));
    await this.ended();
  }

  /** Until the one that is going has ended, if there is one. */
  async ended(): Promise<void> {
    await this.going;
  }

  private async beginNext(trouble: (ticket: string) => (e: unknown) => void): Promise<void> {
    const { store, runner, perDay, log } = this.o;
    if (this.going || this.stopping.signal.aborted) return;
    if (store.pauses().length > 0) return;
    if (store.proposedSince(startOfDay(this.now())) >= perDay) return;
    for (const it of store.toPropose()) {
      const { job, begun, tries } = it;
      // One whose ticket cannot be read keeps none after it waiting.
      const asked = await this.asked(job).catch((e) => {
        trouble(job.ticket)(e);
        return undefined;
      });
      if (asked === undefined || asked === "later") continue;
      if (this.stopping.signal.aborted) return;
      if (isOver(asked)) {
        await this.drop(job, asked).catch(trouble(job.ticket));
        continue;
      }
      // Also where each try ended the dispatcher itself.
      if (tries >= MAX_TRIES) {
        this.end(job, "unknown", `it was begun ${tries} times and never ended.`);
        continue;
      }
      const run = `${job.ticket.toLowerCase()}-${job.id}-proposal-${begun + 1}`;
      const going = runner.lend({ id: run, job_id: job.id }, (as) =>
        this.write(it, run, asked, as),
      );
      // Every profile is at work or paused.
      if (!going) return;
      this.going = going
        .catch((e) => {
          // What failed before it began, such as its credential, is a wait like any other:
          // without this it would count for nothing and be due again at once.
          if (store.asideRun("proposals", job.id) !== run)
            store.beginAside("proposals", job.id, run, this.now());
          return this.again(it, run, e);
        })
        // Only a state file that takes nothing: the claim runs out, and it is begun anew.
        .catch((e) => log(`${run}: ${messageOf(e)}`))
        .finally(() => {
          this.going = null;
        });
      return;
    }
  }

  /** What the ticket lacks now, or why it is not waiting for that any more. */
  private async asked(job: Job): Promise<Asked | Over | "later"> {
    const { store, tracker, target, invariants } = this.o;
    if (store.newest(job.ticket)?.id !== job.id) return "seen to";
    const ticket = await tracker.ticket(job.ticket).catch((e) => {
      // A ticket that is gone; one with too many links is there, and that is said, not dropped.
      if (e instanceof TooManyLinks) throw e;
      if (e instanceof TrackerError && !e.later && e.whose === "ticket") return null;
      throw e;
    });
    if (!ticket || ticket.gone) return "gone";
    if (ticket.closed) return "closed";
    if (!ticket.labels.includes("agent:needs-spec")) {
      // The label may have been put there a moment ago, and not show yet.
      const told = store.events(job.id).findLast((e) => e.step === "told")?.at ?? 0;
      return this.now() - told < this.o.tracker.settleMs ? "later" : "seen to";
    }
    const limits: ProposalLimits = {
      ...{ classes: target.classes, invariants: await invariants() },
      // Read at the commit the agent reads, once that is known (`write`).
      decisions: { docs: target.decisions.docs, textOf: async () => null, asked: [] },
      filed: store.filedFor(job.ticket),
    };
    const read = readTicket(ticket.description, limits.classes, limits.invariants);
    return "gaps" in read ? { ticket, gaps: read.gaps, limits } : "complete";
  }

  private end(
    job: Job,
    result: ProposalResult,
    what: string,
    tickets: Parameters<Store["endProposal"]>[3] = [],
    madeFrom: string | null = null,
    questions: Parameters<Store["endProposal"]>[6] = [],
  ): void {
    this.o.store.endProposal(job.id, result, what, tickets, false, madeFrom, questions);
    const asked = questions.length > 0 ? `, ${questions.length} questions` : "";
    const said =
      tickets.length + questions.length > 0
        ? `${tickets.length} tickets${asked}`
        : what.split("\n")[0];
    this.o.log(`${job.ticket}: what it lacks: ${result}, ${said}`);
  }

  private async write({ job }: ToDo, run: string, asked: Asked, as: Lent): Promise<void> {
    const { store, forge, protectedBranch, workers, log } = this.o;
    const { signal } = this.stopping;
    const { maxRunMinutes } = workers.cfg;
    // First of all: what fails before it would not count, and be begun with every poll.
    store.beginAside("proposals", job.id, run, this.now() + maxRunMinutes * MIN);
    const commit = await until(() => forge.headOf(protectedBranch), signal);
    if (!commit) throw new Error(`there is no branch ${protectedBranch}`);
    await until(() => forge.fetch(), signal);
    const at = { run, ticket: job.ticket, commit };
    // A quote from a requirement document is held against the document as the agent read it.
    // Read only when a question quotes one: most proposals ask nothing.
    let files: ReturnType<typeof filesAt> | null = null;
    const textOf = async (path: string) => {
      files ??= filesAt(this.o.mirror, commit);
      return (await files).textOf(path);
    };
    const limits = { ...asked.limits, decisions: { ...asked.limits.decisions, textOf } };
    log(`${run}: works out what ${job.ticket} lacks, on ${as.profile}`);
    const p = await inWorker(this.o, at, signal, (vm) =>
      this.inVm(at, vm, { ...asked, limits }, as),
    );
    // Taken out of the text, it would go unnoticed that an agent gives it away.
    if (dataHoldsSecret(p)) throw new NeedsPerson("what the agent wrote holds a secret.");
    const tickets = "tickets" in p ? p.tickets : [];
    const questions = "questions" in p ? p.questions : [];
    // One that only asks is taken all the same: its question is filed and watched.
    const result = tickets.length + questions.length > 0 ? "proposed" : "none";
    const comment = proposalComment(p, commit);
    this.end(job, result, comment, tickets, versionOf(asked.ticket), questions);
  }

  private async inVm(at: Which, vm: InWorker, asked: Asked, as: Lent): Promise<Proposal> {
    const { target, context, agents, transcripts, log } = this.o;
    const { worker, signal } = vm;
    const { pve } = this.o.workers;
    const profile = this.o.profiles[as.profile];
    if (!profile) throw new Error(`there is no profile ${as.profile} any more`);
    const { adapter, call, minutes } = profile;
    const { key, title, description } = asked.ticket;
    await prepareAt(this.o, at, vm);
    const files = proposalFiles(context, { key, title, description, gaps: asked.gaps });
    await giveContext(pve, worker, files, [agentSettings(adapter.id, agents, target.agents)]);
    await confine(pve, worker, target.rules, { unlockPaths: [] });
    await assertNoLogins(pve, worker);
    await buildGraph(pve, worker, at.commit);
    // Not before: what the target runs to set itself up has no need of it.
    await giveCredential(pve, worker, as.credential, CREDENTIAL_FILE);
    signal.throwIfAborted();
    const phase = {
      ...{ pve, worker, adapter, minutes, signal, called: as.called },
      call: { ...call, graphUrl: GRAPH_URL },
    };
    try {
      return await proposePhase(phase, asked.limits);
    } finally {
      // The VM takes it along. It ends as it would have without it.
      const keep = async () => {
        await endCalls(pve, worker, log);
        return bringTranscript(transferOf(this.o, at, worker), transcripts.dir);
      };
      if (!signal.aborted)
        await until(keep, signal, TRANSCRIPT_MS).catch((e) =>
          log(`${at.run}: its transcript is lost: ${messageOf(e)}`),
        );
      else log(`${at.run}: its transcript is lost: ${messageOf(signal.reason)}`);
    }
  }

  /** It came to nothing: for good when that was the agent's doing, for it has had its tries. */
  private async again({ job, begun, tries }: ToDo, run: string, e: unknown): Promise<void> {
    const { store, rebuild, log } = this.o;
    const why = messageOf(e);
    log(`${run}: ${why}`);
    if (this.stopping.signal.aborted) return store.putBackAside("proposals", job.id, 0, false);
    const isAgents = e instanceof NeedsPerson || e instanceof AgentFailed;
    // The cluster's, the forge's or a provider's doing, which says nothing about this one.
    const counts = !(
      e instanceof NoRoom ||
      e instanceof ForgeError ||
      e instanceof UpstreamFailed ||
      e instanceof NoCredential
    );
    const isLast = counts ? tries + 1 >= MAX_TRIES : begun - tries >= MAX_WAITS;
    if (isAgents || isLast) return this.end(job, "unknown", why);
    const isDrift = e instanceof ToolchainDrift;
    if (isDrift) await rebuild(why).catch((r) => log(`${run}: asking for new templates: ${r}`));
    const at = this.now() + (isDrift ? WAIT.drift : WAIT.other);
    store.putBackAside("proposals", job.id, at, counts);
  }
}
