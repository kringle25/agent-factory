/**
 * The agent's side of a run (architecture section 4): what the runner has it do
 * in each step, put together from the modules that know how.
 *
 * What a later step needs is read back from the events of the run. The guard
 * may be another process's than the one that did the steps before it.
 */

import { agentSettings } from "@agent-factory/adapters";
import { type Context, contextFiles } from "@agent-factory/context";
import type { TargetRules } from "@agent-factory/qa-guard";
import { endCalls } from "./agent-call";
import { changedIn, checkCommit, forkIn, GuardHostFault, ownSince, secretsIn } from "./changes";
import { type Author, checkCommands, commitTree, type TryOptions, tryChange } from "./checks";
import { assertNoLogins, confine, type Past, startServices } from "./confine";
import { type DecisionsConfig, toFile } from "./decisions";
import { areTests, MORE_CRITERIA, type Shown, type ShownBy, showCriteria } from "./evidence";
import { buildGraph, citationsIn, GRAPH_URL, notLookedUp, usersOfChange } from "./graph";
import { graphKeep, graphsDir } from "./graph-cache";
import {
  bringRecordings,
  bringTranscript,
  bringWork,
  dropOldTranscripts,
  type TranscriptsConfig,
} from "./handback";
import type { HooksConfig } from "./hooks";
import {
  droppedBefore,
  openBefore,
  readTicket,
  type TicketClass,
  type TicketSpec,
  withWorkspaces,
} from "./intake";
import { filesAt } from "./mirror";
import { giveContext, implementPhase, leftIn, type Phase, planPhase } from "./phases";
import { outOf, type Plan, readMore } from "./plan";
import { makeWorkspace, type WorkConfig } from "./prepare";
import type { Profile } from "./profiles";
import type { CodeForge, TicketTracker } from "./providers";
import type { PveClient } from "./proxmox/api";
import { type Attached, attachedOf, criteriaText, plain, type Review, reviewText } from "./review";
import { reviewPhase } from "./review-phase";
import { type AgentSteps, NeedsPerson, RedNotOurs, type RunContext } from "./runner";
import { textOf } from "./say";
import { limitsFor, workspacesOf } from "./scope";
import { ADDED_NOTHING, type Data, REPAIRS_CI, type Step, type Store } from "./store";
import type { UploadTokens } from "./upload";
import { changedPaths, forkOf, keepTree, treeAt } from "./workspace";

export interface StepsOptions {
  /**
   * The benchmark's control arm: one session does the task, with no plan and
   * no review, and is held to the same checks and guard. It shows what the
   * phases buy. Nothing else sets it.
   */
  plain?: boolean;
  /** The benchmark's too: its commits are of the past, and get what the target says they need. */
  ofPast?: boolean;
  store: Pick<Store, "events">;
  forge: Pick<CodeForge, "fetch" | "headOf">;
  tracker: Pick<TicketTracker, "ticket" | "notes">;
  pve: PveClient;
  protectedBranch: string;
  /** The dispatcher's mirror, which `forge.fetch` keeps up to date. */
  mirror: string;
  /** What the target's document has of them now. */
  invariants: () => Promise<ReadonlySet<string>>;
  context: Context;
  target: {
    classes: TicketClass[];
    rules: TargetRules;
    hooks: HooksConfig;
    /** The compose file with what its tests need. */
    services: string;
    past: Past;
    decisions: DecisionsConfig;
    work: WorkConfig;
    /** Its `agents`, and the factory's: what each CLI is denied. */
    agents: unknown;
  };
  agents: unknown;
  classes: Readonly<Record<string, readonly string[]>>;
  profiles: Readonly<Record<string, Pick<Profile, "adapter" | "call" | "minutes" | "reviewModel">>>;
  tokens: Pick<UploadTokens, "mint">;
  tokenMinutes: number;
  uploads: string;
  transcripts: TranscriptsConfig;
  /** Whom the commits are by. */
  author: Author;
  now?: () => number;
  log: (msg: string) => void;
}

/**
 * The spec a run kept, read as specs are now: one from before tickets could
 * name several workspaces had one. One with none was spoilt, and stays so
 * however often it is tried: a person's, and not a failure to try again.
 */
export function keptSpec<T extends object>(spec: T) {
  try {
    return withWorkspaces(spec);
  } catch (e) {
    throw new NeedsPerson((e as Error).message);
  }
}

/** Says how long each part took, or how long it went before it failed. */
export const timing =
  (say: (msg: string) => void, now: () => number) =>
  async <T>(part: string, act: () => Promise<T>): Promise<T> => {
    const began = now();
    let how = "failed after";
    try {
      const done = await act();
      how = "took";
      return done;
    } finally {
      say(`${part} ${how} ${((now() - began) / 60_000).toFixed(1)} min`);
    }
  };

/** What the ticket said when the run began. It may change meanwhile; the run keeps to this. */
interface Begun extends Data {
  key: string;
  title: string;
  description: string;
  spec: TicketSpec;
  /** What the protected branch was at. */
  main: string;
  /** What people wrote on the ticket, oldest first; none in a run begun before there were notes. */
  notes?: { by: string; at: string; body: string }[];
}

/** Why a run on the ticket's open pull request stops when its agent added nothing to it. */
export const addedNothing = (pull: number | null, draft = false) =>
  `${ADDED_NOTHING} ${pull}, so nothing was pushed. If the ticket needs more than the pull request has, describe what's missing in the ticket and add \`agent:ready\` again. ${draft ? "If the pull request is complete, mark it ready for review on the forge, since CI doesn't run all of its checks on a draft." : "If the pull request is complete, it just needs someone to review it."}`;

export function agentSteps(o: StepsOptions): AgentSteps {
  const { store, pve, target, mirror } = o;
  /** The tree that passed the target's hooks and checks last, with what shows its criteria. All go with the worker. */
  const passed = new WeakMap<object, { tree: string; named: string | null; shown: Shown[] }>();

  const dataOf = <T extends Data>({ job, run }: RunContext, step: Step): T => {
    const done = store
      .events(job.id)
      .findLast((e) => e.run_id === run.id && e.step === step && e.status === "done");
    if (!done?.data) throw new Error(`${run.id} has nothing from its step ${step}`);
    return done.data as T;
  };
  const begunOf = (c: RunContext): Begun => {
    const begun = dataOf<Begun>(c, "context");
    return { ...begun, spec: keptSpec(begun.spec) };
  };
  const limitsOf = ({ job }: RunContext, { spec }: Begun, planned: readonly string[]) => {
    const own = target.classes.find((k) => k.name === job.class);
    if (!own) throw new Error(`there is no ticket class ${job.class} any more`);
    return limitsFor(target.classes, own, spec, planned);
  };
  /** The workspaces whose checks run: the ticket's, and those of every file that is planned or was changed. */
  const checkedOf = (c: RunContext, changed: readonly string[] = []): string[] => {
    const { files } = dataOf<Plan>(c, "plan");
    const { workspaces } = begunOf(c).spec;
    return [...new Set([...workspaces, ...workspacesOf(target.classes, [...files, ...changed])])];
  };
  const messageOf = ({ key, title }: Begun) => `${key}: ${plain(title, 120)}`;

  type InVm = Parameters<AgentSteps["plan"]>[0];
  const profileOf = (name: string) => {
    const p = o.profiles[name];
    if (!p) throw new Error(`there is no profile ${name} any more`);
    return p;
  };
  const phaseOf = (c: InVm, profile = c.run.profile, reviewing = false): Phase => {
    const { adapter, call, minutes, reviewModel } = profileOf(profile);
    const { worker, signal, called } = c;
    const model = (reviewing && reviewModel) || call.model;
    return {
      pve,
      worker,
      adapter,
      call: { ...call, model, graphUrl: GRAPH_URL },
      minutes,
      signal,
      called,
    };
  };
  const decisionLimits = async (c: RunContext) => ({
    docs: target.decisions.docs,
    textOf: (await filesAt(mirror, c.base)).textOf,
    // What the ticket's pull request is built on already.
    asked: toFile(store.events(c.job.id), false).map((t) => t.decision),
  });
  const transferOf = (c: InVm) => ({
    ...{ pve, worker: c.worker, run: c.run.id, tokens: o.tokens, tokenMinutes: o.tokenMinutes },
    ...{ mirror, uploads: o.uploads, branch: c.branch, base: c.base },
  });
  /** What the guard refuses in a commit that is in the mirror, a line for each. */
  const refusedIn = async (c: RunContext, head: string): Promise<string[]> => {
    const begun = begunOf(c);
    const changed = await changedIn(mirror, c.base, head);
    // The control arm plans nothing. What it did is its plan, or it would be held to less than a planned run.
    const limits = limitsOf(c, begun, o.plain ? changed : dataOf<Plan>(c, "plan").files);
    // A follow-up's tests are held to the protected branch and to what people pushed, not to
    // what the factory's own runs wrote.
    // From both: main's lines, also those a merge brought in, and the lines people pushed.
    const fork = await forkIn(mirror, begun.main, c.base);
    const since = [fork, await ownSince(mirror, fork, c.base, o.author.email)];
    const violations = await checkCommit(
      mirror,
      { base: c.base, head, since },
      limits,
      target.rules,
    );
    // The plan kept out of these, and nothing else holds the change to it.
    const bounds = outOf(begun.spec.outOfBounds, changed);
    return [
      ...violations.map((v) => `${v.path}${v.line ? `:${v.line}` : ""}: ${v.what}`),
      ...bounds.map((b) => `${b.path}: is out of bounds for this ticket (${b.item})`),
    ];
  };
  const tryOf = (c: InVm, changed: readonly string[] = []): TryOptions => {
    const begun = begunOf(c);
    const { hooks, work } = target;
    return {
      ...{ pve, worker: c.worker, base: c.base, branch: c.branch, was: c.was, hooks, work },
      ...{ message: messageOf(begun), author: o.author, beforeCommit: c.beforeCommit },
      workspaces: checkedOf(c, changed),
      // The guard's word while an agent is there to act on it, not only after
      // the review (a play lost 83 minutes to that, 2026-12-14). The guard step
      // still judges what is pushed.
      ofCommit: async (commit) => {
        try {
          await bringWork({ ...transferOf(c), commit });
        } catch (e) {
          const why = textOf(e);
          throw new Error(`the guard could not look at the change: ${why}`, { cause: e });
        }
        // First, and no agent's to put right: a person has to hear of it, whatever else is wrong.
        const { held, unread } = await secretsIn(mirror, c.base, commit);
        noSecrets(held);
        // What cannot be read, such as a change over its size, is the agent's to put right too.
        const refused = await refusedIn(c, commit).catch((e: unknown) => {
          hostFaultToPerson(e);
          return [`it could not read the change: ${textOf(e)}`];
        });
        return [...unread, ...refused].map((r) =>
          plain(`The guard would refuse this, and nothing would be pushed: ${r}`),
        );
      },
    };
  };
  /** What `tryChange` runs after a change, for the agent to leave to it. */
  const checksOf = (c: InVm) => checkCommands(target.work, checkedOf(c));
  /** For a follow-up that is not its base, which has the change already. */
  const forkedFrom = (c: InVm) => forkOf({ pve, worker: c.worker }, begunOf(c).main, c.base);
  /** Tries the change as it is in the workspace: the target's hooks and checks, and what shows its criteria. */
  const tryAll = async (c: InVm): Promise<{ shown: Shown[] } | { problems: string[] }> => {
    const { worker, base } = c;
    const vm = { pve, worker };
    const tree = await keepTree(vm, base);
    const { testFiles } = target.rules;
    const named = o.plain ? null : await leftIn(vm, MORE_CRITERIA);
    const known = passed.get(worker);
    if (known?.tree === tree && known.named === named) return known;
    const from = await forkedFrom(c);
    // In a follow-up also what the pull request has already: it is checked as a whole.
    const problems = await tryChange(tryOf(c, await changedPaths(vm, from, tree)));
    if (o.plain) {
      // It names no tests: the benchmark's own checks judge it.
      if (problems.length > 0) return { problems };
      passed.set(worker, { tree, named, shown: [] });
      return { shown: [] };
    }
    const read = readMore(named, { criteria: begunOf(c).spec.acceptance.length, testFiles });
    if ("problems" in read) return { problems: [...problems, ...read.problems] };
    const planned = dataOf<Plan>(c, "plan").criteria;
    const isPlanned = (m: ShownBy) =>
      planned.some((p) => p.criterion === m.criterion && p.path === m.path && p.name === m.name);
    const criteria = [...planned, ...read.more.filter((m) => !isPlanned(m))];
    const of = await showCriteria({
      ...{ ...vm, config: target.work.evidence },
      ...{ testFiles, browserTests: target.rules.browserTests },
      ...{ base, from, criteria },
      workspaces: begunOf(c).spec.workspaces,
      // The hooks or the checks may have changed files, which is for the agent to see.
      tree: problems.length > 0 ? await keepTree(vm, base) : tree,
    });
    if ("problems" in of) problems.push(...of.problems);
    if ("problems" in of || problems.length > 0) return { problems };
    passed.set(worker, { tree, named, ...of });
    return of;
  };
  /** Everything that is wrong with the change, for the agent. */
  const problemsOf = async (c: InVm): Promise<string[]> => {
    // All at once, though the checks take minutes: it has one more try for them.
    const unseen = await notLookedUp(pve, c.worker, c.base);
    const tried = await tryAll(c);
    return [...unseen, ...("problems" in tried ? tried.problems : [])];
  };
  /** For when no agent is there any more to put it right. */
  const mustPass = async (c: InVm): Promise<Shown[]> => {
    const tried = await tryAll(c);
    if ("shown" in tried) return tried.shown;
    throw new NeedsPerson(
      `The reviewed change doesn't pass the repo's checks, or no test shows one of the acceptance criteria:\n${tried.problems.join("\n")}`,
    );
  };

  return {
    async context(c) {
      const main = await o.forge.headOf(o.protectedBranch);
      if (!main) throw new Error(`there is no branch ${o.protectedBranch}`);
      await o.forge.fetch();
      const { key, title, description, before } = await o.tracker.ticket(c.job.ticket);
      // Blocked by another since it was queued. Work that is in a pull request already goes on.
      const lacks = [
        ...openBefore(before).map((k) => `${k} is not done`),
        ...droppedBefore(before),
      ];
      if (lacks.length > 0 && c.run.phase !== "follow_up")
        throw new NeedsPerson(
          `The ticket is blocked by others:\n${lacks.map((l) => `- ${l}`).join("\n")}\nWith the label on again, it waits for those that are open.`,
        );
      const read = readTicket(description, target.classes, await o.invariants());
      if ("gaps" in read)
        throw new NeedsPerson(
          `The ticket was changed and can no longer be worked on:\n${read.gaps.map((g) => `- ${g}`).join("\n")}`,
        );
      if (read.spec.ticketClass !== c.job.class)
        throw new NeedsPerson(
          `The ticket was changed and is now a ${read.spec.ticketClass} ticket, but the work was started as a ${c.job.class} ticket.`,
        );
      // What people said on it belongs to the work: a requirement left in a comment (a reviewer's
      // test, 2026-12-20) reached no agent while only the description did.
      const said = await o.tracker.notes(c.job.ticket);
      const notes = said.notes;
      if (said.withheld > 0)
        o.log(
          `${c.run.id}: ${said.withheld} comments under the factory's former name, from before its app, were left out of the task`,
        );
      if (said.older)
        o.log(`${c.run.id}: the ticket has more comments than were read; the oldest were left out`);
      const begun: Begun = { key, title, description, spec: read.spec, main, notes };
      return begun;
    },

    async workspace(c) {
      const begun = begunOf(c);
      const { key, title, description, spec, main, notes } = begun;
      const { worker } = c;
      // Where the step's minutes go: it is the longest before the agent begins.
      const timed = timing((m) => o.log(`${c.run.id}: workspace: ${m}`), o.now ?? Date.now);
      await timed("clone and setup", () =>
        makeWorkspace({
          ...transferOf(c),
          ...{ main: { branch: o.protectedBranch, commit: main }, work: target.work },
          // The benchmark's commit of the past runs with the bun it pins.
          ...(o.ofPast && target.past.bun ? { pastBun: target.past.bun, log: o.log } : {}),
          ...(o.ofPast && target.past.playwright
            ? { pastPlaywright: target.past.playwright, log: o.log }
            : {}),
        }),
      );
      const { workspaces, acceptance, invariants, outOfBounds, unlockPaths } = spec;
      const task = { key, title, description, workspaces, acceptance, invariants, outOfBounds };
      // A first run has one when a person's review of the pull request was left undone.
      const followUp = c.brief ?? (c.run.phase === "follow_up" ? c.job.reason : null);
      if (c.run.phase === "follow_up" && !followUp)
        throw new Error("nothing says what this follow-up is for");
      const files = contextFiles(o.context, {
        ...task,
        ...{ unlockPaths, ...(followUp ? { followUp } : {}), ...(notes ? { notes } : {}) },
        testsAlone: areTests(workspaces, target.rules.testFiles),
        ticketClass: c.job.class,
      });
      // A reviewer may have another CLI than the run.
      const ids = new Set(
        [c.run.profile, ...(o.classes[c.job.class] ?? [])].map((p) => profileOf(p).adapter.id),
      );
      const settings = [...ids].map((id) => agentSettings(id, o.agents, target.agents));
      await timed("context", () => giveContext(pve, worker, files, settings));
      const said = (what: string) => o.log(`${c.run.id}: ${what}`);
      const then = o.ofPast ? { ...target.past, said } : undefined;
      await timed("services", () => startServices(pve, worker, target.services, then));
      const guarded = await timed("confinement", () =>
        confine(pve, worker, target.rules, { unlockPaths }),
      );
      await timed("logins", () => assertNoLogins(pve, worker));
      // Kept beside the uploads for the next run at the same commit (graph-cache.ts).
      const keep = graphKeep({
        ...transferOf(c),
        ...{ uploads: o.uploads, dir: graphsDir(o.uploads), log: o.log },
      });
      const graph = await timed("graph", () => buildGraph(pve, worker, c.base, keep));
      return { guarded, graph };
    },

    async plan(c) {
      const begun = begunOf(c);
      const { acceptance, invariants, outOfBounds } = begun.spec;
      // No agent plans, and nothing is shown by a criterion's test: the hidden checks judge it.
      if (o.plain) {
        const none = { files: [], symbols: [], tests: [], criteria: [], risks: [], decisions: [] };
        return { ...none, invariants };
      }
      return planPhase(phaseOf(c), {
        ticket: (planned) => limitsOf(c, begun, planned),
        ...{ target: target.rules, invariants, outOfBounds },
        ...{ criteria: acceptance.length, seen: target.work.evidence.recorded?.seen ?? [] },
        tracked: (await filesAt(mirror, c.base)).paths,
        decisions: await decisionLimits(c),
        citations: (symbols) => citationsIn(pve, c.worker, symbols),
      });
    },

    async implement(c) {
      const plan = o.plain ? null : dataOf<Plan>(c, "plan");
      const limits = await decisionLimits(c);
      // Begun from the ticket's open pull request with nothing asked of it. An agent that adds
      // nothing there is not told to commit what is not there, which once had it reset the branch
      // to the protected one (2026-12-19): the run stops and says so plainly. That the
      // pull request is complete is for its CI and its reviewers to say, not for this run.
      const isAnotherGo = c.pull !== null && !c.brief && c.job.state !== "follow_up";
      // A repair of red CI whose agent changed nothing found nothing here that makes CI red
      // (the red was a check that fails on main too): CI runs again on it,
      // with main merged in when that moved, rather than the ticket waiting for a person.
      const repairsCi = c.job.state === "follow_up" && (c.brief ?? "").startsWith(REPAIRS_CI);
      const problems = async () => {
        if (isAnotherGo || repairsCi) {
          const ws = { pve, worker: c.worker };
          if ((await keepTree(ws, c.base)) === (await treeAt(ws, c.base))) {
            if (repairsCi) throw new RedNotOurs(c.base);
            throw new NeedsPerson(addedNothing(c.pull, c.draft));
          }
        }
        return problemsOf(c);
      };
      return implementPhase(phaseOf(c), plan, limits, problems, checksOf(c), isAnotherGo);
    },

    async review(c) {
      const { worker } = c;
      // Its files as the checks left them, which the commit holds to.
      if (o.plain)
        return { passes: [], criteria: [], tree: await keepTree({ pve, worker }, c.base) };
      return reviewPhase({
        ...{ implementer: phaseOf(c), plan: dataOf<Plan>(c, "plan"), base: c.base },
        usersOf: (from, to) => usersOfChange(pve, worker, from, to),
        notLookedUp: () => problemsOf(c),
        acceptance: begunOf(c).spec.acceptance,
        forkedFrom: await forkedFrom(c),
        evidence: () => mustPass(c),
        checks: checksOf(c),
        reviewAs: (act) =>
          c.reviewAs(({ profile, credentialFile, called }) =>
            act({ ...phaseOf(c, profile, true), credentialFile, called }, profile),
          ),
      });
    },

    async verify(c) {
      // It was tried after each fix, and is only again when the files are others than then.
      await mustPass(c);
      return { tree: dataOf<Review>(c, "review").tree };
    },

    async commit(c) {
      const { tree } = dataOf<Review>(c, "review");
      const now = await keepTree({ pve, worker: c.worker }, c.base);
      if (now !== tree)
        throw new NeedsPerson("Nothing was committed, because the files changed after the review.");
      const made = await commitTree(tryOf(c), tree);
      if ("problem" in made) throw new NeedsPerson(`Nothing was pushed. ${made.problem}`);
      return made;
    },

    async handback(c) {
      const { commit } = dataOf<{ commit: string }>(c, "commit");
      await bringWork({ ...transferOf(c), commit });
      const { held, unread } = await secretsIn(mirror, c.base, commit);
      noSecrets([...held, ...unread]);
      const begun = begunOf(c);
      const plan = dataOf<Plan>(c, "plan");
      const review = dataOf<Review>(c, "review");
      await bringRecordings(
        transferOf(c),
        review.criteria.flatMap((k) => k.shown.flatMap((s) => s.recordings ?? [])),
      );
      const attached = attachedOf(review, commit);
      const body = bodyOf(begun, plan, review, attached);
      return { commit, title: messageOf(begun), body, attached };
    },

    async transcript(c) {
      await endCalls(pve, c.worker, o.log);
      const file = await bringTranscript(transferOf(c), o.transcripts.dir);
      o.log(`${c.run.id}: its transcript is in ${file}`);
      const now = o.now ?? Date.now;
      await dropOldTranscripts(o.transcripts, now()).catch((e) =>
        o.log(`old transcripts are still there: ${(e as Error).message}`),
      );
    },

    async guard(c) {
      const refused = await refusedIn(c, c.commit).catch((e: unknown) => {
        hostFaultToPerson(e);
        throw e;
      });
      if (refused.length > 0)
        throw new NeedsPerson(
          `Nothing was pushed, because the change does something it isn't allowed to:\n${listOf(refused)}`,
        );
      return undefined;
    },
  };
}

/** No agent can put the host right, and every change would be refused for it: a person's. */
function hostFaultToPerson(e: unknown): void {
  if (e instanceof GuardHostFault) throw new NeedsPerson(e.message);
}

const listOf = (items: readonly string[]) => items.map((i) => `- ${plain(i)}`).join("\n");
function noSecrets(found: readonly string[]): void {
  if (found.length > 0)
    throw new NeedsPerson(
      `Nothing was pushed, because a secret would have gone with it:\n${listOf(found)}`,
    );
}

/** The pull request's text. It names no other ticket, since the tracker would move that with it. */
function bodyOf(
  { key, spec }: Begun,
  plan: Plan,
  review: Review,
  attached: readonly Attached[],
): string {
  const tests = plan.tests.map((t) => `${t.path}: ${t.shows}`);
  const part = (title: string, items: readonly string[]) =>
    items.length > 0 ? `## ${title}\n\n${listOf(items)}\n` : "";
  return [
    `Closes ${key}\n`,
    criteriaText(spec.acceptance, review, attached),
    part("Tests", tests),
    part("Invariants", spec.invariants),
    part("Risks", plan.risks),
    reviewText(review),
  ]
    .filter(Boolean)
    .join("\n");
}
