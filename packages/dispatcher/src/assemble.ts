/**
 * The dispatcher's loop with all its parts (build-spec P5.10). main.ts gives
 * it the real outside and the whole-way test one that is played, so what is
 * tested is what runs.
 */
import { agentSettings } from "@agent-factory/adapters";
import type { Context } from "@agent-factory/context";
import { isInWorkspace } from "@agent-factory/qa-guard";
import { treeOf } from "./changes";
import type { Author } from "./checks";
import type { Credential } from "./credential";
import { Follower } from "./follow";
import type { TranscriptsConfig } from "./handback";
import { Loop } from "./loop";
import { changedSince, dropRun, mergesAfter } from "./mirror";
import { type Numbers, readPeople } from "./numbers";
import type { Profile } from "./profiles";
import { PROVING } from "./proofs";
import { Proposer } from "./propose";
import {
  type CodeForge,
  providerOf,
  type TicketTracker,
  TRACKER_PROVIDERS,
  type TrackerProvider,
} from "./providers";
import type { PveClient } from "./proxmox/api";
import type { WorkerNetwork } from "./proxmox/network-plan";
import type { ToolchainWant } from "./proxmox/template-plan";
import { janitorSweep, newStarts, type RunConfig, workerRunId } from "./proxmox/workers";
import { Rechecker } from "./recheck";
import { MainWatch } from "./red-main";
import { NeedsPerson, Runner } from "./runner";
import { classThatTakes, workspacesOf } from "./scope";
import { agentSteps } from "./steps";
import type { Store } from "./store";
import type { Target } from "./target";
import type { UploadTokens } from "./upload";

const MIN = 60_000;
const ABSOLUTE = /^\/[\w./-]+$/;

/** How much at once, how often, and how long. */
interface Limits {
  maxJobs: number;
  /** Fixes tried on one pull request before a person has to look. */
  maxFollowUps: number;
  /** A job is blocked when its dispatcher has died on it this many times in a row. */
  maxDeaths: number;
  /** For how many tickets a day an agent proposes what they lack; 0 for none. */
  proposalsPerDay: number;
  leaseMs: number;
  /** How long the full CI run may take to show its test jobs, and until every check has spoken. */
  ciStartMs: number;
  ciMaxMs: number;
  tickMs: number;
  pollMs: number;
  sweepMs: number;
}

export interface LoopConfig {
  /** Without it the dispatcher only takes in what it is told and answers. */
  enabled: boolean;
  /** The file in config/targets. */
  target: string;
  /** The dispatcher's own bare mirror of the target. */
  mirror: string;
  /** Whom the commits are by. */
  author: Author;
  /**
   * Which tracker, and what it signs in with: for Linear a person's API key or an app of its own;
   * for Jira an account's email and API token, at the site's address in `api` (`providers.ts`).
   */
  tracker:
    | (({ keyFile: string } | { clientId: string; secretFile: string }) & {
        provider: TrackerProvider;
        api?: string;
        /** Jira's: the account the token is of. */
        email?: string;
        formerSelf?: { user: string };
      })
    | null;
  /** The engineering rules that every agent gets (runbook dispatcher-host.md). */
  contextFile: string;
  limits: Limits;
}

/** The keys of `dispatcher.loop.tracker`. */
const TRACKER_KEYS = [
  "provider",
  "key_file",
  "client_id",
  "secret_file",
  "api",
  "email",
  "former_self",
];

/** Reads `dispatcher.loop` from config/factory.yaml; throws naming the bad key. */
export function parseLoopConfig(raw: unknown): LoopConfig {
  const at = "dispatcher.loop";
  const l = (raw ?? {}) as Record<string, unknown>;
  const int = (key: string, max: number, min = 1): number => {
    const v = l[key];
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max)
      throw new Error(`${at}.${key} must be a whole number from ${min} to ${max}`);
    return v as number;
  };
  const text = (from: unknown, key: string, ok: RegExp): string => {
    const v = (from as Record<string, unknown> | null | undefined)?.[key.split(".").at(-1) ?? ""];
    if (typeof v !== "string" || !ok.test(v) || v.split("/").includes(".."))
      throw new Error(`${at}.${key} is missing or not usable`);
    return v;
  };
  if (typeof l.enabled !== "boolean") throw new Error(`${at}.enabled must be true or false`);
  const limits: Limits = {
    maxJobs: int("max_jobs", 20),
    maxFollowUps: int("max_follow_ups", 10),
    maxDeaths: int("max_deaths", 10),
    proposalsPerDay: int("proposals_per_day", 50, 0),
    leaseMs: int("lease_minutes", 60) * MIN,
    ciStartMs: int("ci_start_minutes", 24 * 60) * MIN,
    ciMaxMs: int("ci_max_minutes", 24 * 60) * MIN,
    tickMs: int("tick_seconds", 60) * 1000,
    pollMs: int("poll_minutes", 60) * MIN,
    sweepMs: int("sweep_minutes", 60) * MIN,
  };
  if (limits.ciMaxMs <= limits.ciStartMs)
    throw new Error(`${at}.ci_max_minutes must be more than ci_start_minutes`);
  const t = (l.tracker ?? null) as {
    provider?: unknown;
    key_file?: unknown;
    client_id?: unknown;
    secret_file?: unknown;
    api?: unknown;
    email?: unknown;
    former_self?: unknown;
  } | null;
  // A misspelled key, `providr` say, would be taken for one left out.
  const unknownKey = Object.keys(t ?? {}).find((k) => !TRACKER_KEYS.includes(k));
  if (unknownKey)
    throw new Error(
      `${at}.tracker.${unknownKey} is not a key of the tracker: they are ${TRACKER_KEYS.join(", ")}`,
    );
  const former = (t?.former_self ?? null) as { user?: unknown } | null;
  if (former !== null && (typeof former.user !== "string" || !/^[\w-]+$/.test(former.user)))
    throw new Error(`${at}.tracker.former_self needs the user id the factory signed in as`);
  if (t?.key_file !== undefined && (t.client_id ?? t.secret_file) !== undefined)
    throw new Error(`${at}.tracker has a key_file and what an app signs in with: leave one out`);
  const provider = t && providerOf(t.provider, TRACKER_PROVIDERS, `${at}.tracker.provider`);
  if (t && provider === "jira") {
    // Jira signs in with an account's email and API token, at the site's own address.
    if (t.key_file === undefined || t.client_id !== undefined || t.former_self !== undefined)
      throw new Error(
        `${at}.tracker for jira takes key_file, api and email, and no client_id or former_self`,
      );
    if (typeof t.api !== "string" || !/^https:\/\/[\w.-]+$/.test(t.api))
      throw new Error(`${at}.tracker.api must be the Jira site's https address`);
  } else if (t?.email !== undefined)
    throw new Error(`${at}.tracker.email is Jira's: ${provider} takes none`);
  const tracker = t && {
    provider: provider as TrackerProvider,
    ...(t.key_file === undefined
      ? {
          clientId: text(t, "tracker.client_id", /^[\w-]+$/),
          secretFile: text(t, "tracker.secret_file", ABSOLUTE),
        }
      : { keyFile: text(t, "tracker.key_file", ABSOLUTE) }),
    ...(t.api === undefined ? {} : { api: text(t, "tracker.api", /^https?:\/\/[\w.:-]+$/) }),
    ...(former === null ? {} : { formerSelf: { user: former.user as string } }),
    ...(provider === "jira" ? { email: text(t, "tracker.email", /^[\w.+-]+@[\w.-]+$/) } : {}),
  };
  if (l.enabled && !tracker)
    throw new Error(`${at}.tracker is missing: the loop cannot read a ticket`);
  return {
    enabled: l.enabled,
    target: text(l, "target", /^[a-z0-9][a-z0-9-]*$/),
    mirror: text(l, "mirror", /^\/[\w./-]+\.git$/),
    contextFile: text(l, "context_file", ABSOLUTE),
    author: {
      name: text(l.author, "author.name", /^[\w .-]+$/),
      email: text(l.author, "author.email", /^[\w.+-]+@[\w.-]+$/),
    },
    ...{ tracker, limits },
  };
}

export interface Assembly {
  store: Store;
  tokens: UploadTokens;
  pve: PveClient;
  forge: ConstructorParameters<typeof Runner>[0]["forge"] &
    ConstructorParameters<typeof Follower>[0]["forge"] &
    Pick<CodeForge, "fetch" | "branchRuns" | "commits">;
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
    | "file"
    | "progress"
    | "resolve"
    | "answers"
    | "notes"
    | "self"
    | "settleMs"
  >;
  target: Target;
  /** The ids in the target's invariants document, as it is now. */
  invariants: () => Promise<ReadonlySet<string>>;
  /** What the target needs at a commit. */
  toolchain: (commit: string) => Promise<ToolchainWant>;
  /** Asks for new templates. What is asked for before a build begins is one build. */
  rebuild: (why: string) => Promise<void>;
  /** What the agent of a run with this profile signs in with. Read anew for each run. */
  credential: (profile: string) => Promise<Credential>;
  context: Context;
  /** What each CLI is denied, from config/factory.yaml. */
  agents: unknown;
  classes: Readonly<Record<string, readonly string[]>>;
  /** Says which classes take no new runs. */
  numbers: Pick<Numbers, "stopped">;
  profiles: Readonly<Record<string, Omit<Profile, "env" | "secretFile">>>;
  workers: { pool: string; network: WorkerNetwork; run: RunConfig; dispatcherCert: string };
  /** Whether live proofs run now, whose workers no run of this state knows. */
  proving: () => Promise<boolean>;
  mirror: string;
  author: Author;
  /** The folder with a folder of uploads per run. */
  uploads: string;
  tokenMinutes: number;
  transcripts: TranscriptsConfig;
  limits: Limits;
  /** Names this dispatcher in what it claims. */
  owner: string;
  now?: () => number;
  log: (msg: string) => void;
}

/**
 * Throws when a ticket could be taken on that no run is set up for, or the other
 * way round, and when a CLI that may work one has no rules of what it is denied.
 */
export function checkClasses(
  target: Pick<Target, "name" | "classes" | "agents">,
  { classes, profiles }: { classes: Assembly["classes"]; profiles: Assembly["profiles"] },
  agents: unknown,
): void {
  for (const c of target.classes)
    if (c.enabled && !Object.hasOwn(classes, c.name))
      throw new Error(`profiles.yaml has no profiles for the class ${c.name} of ${target.name}`);
  for (const name of Object.keys(classes))
    if (!target.classes.some((c) => c.name === name))
      throw new Error(`profiles.yaml has the class ${name}, and ${target.name} has none like it`);
  for (const name of new Set(Object.values(classes).flat())) {
    const profile = profiles[name];
    if (!profile) throw new Error(`profiles.yaml has no profile ${name}, and a class names it`);
    agentSettings(profile.adapter.id, agents, target.agents);
  }
}

/**
 * The labels of a pull request: those of its class, those of the class that
 * takes all it changes when its own does not, and those for what it changes,
 * whatever its class. What no class takes has the labels of them all. A class
 * the target has not is no class without labels: its pull request would be made
 * ready unmarked.
 */
export const labelsFor =
  ({ classes, labelPaths, rules }: Pick<Target, "classes" | "labelPaths" | "rules">) =>
  (cls: string, changed: readonly string[]): readonly string[] => {
    const its = classes.find((c) => c.name === cls);
    if (!its) throw new NeedsPerson(`The target no longer has a ticket class called ${cls}.`);
    const isOneOf = (globs: readonly string[], path: string) =>
      globs.some((g) => new Bun.Glob(g).match(path));
    // A test of a page is no page. A pattern that names where tests live, such as their
    // snapshots or what each loads first, is about those.
    const isTest = (p: string) => isOneOf(rules.testFiles, p);
    const namesTests = (g: string) => /__tests__|__snapshots__|test-helpers/.test(g);
    const asks = (globs: readonly string[], p: string) =>
      isOneOf(isTest(p) ? globs.filter(namesTests) : globs, p);
    const byPath = Object.entries(labelPaths)
      .filter(([, globs]) => changed.some((p) => asks(globs, p)))
      .map(([label]) => label);
    const files = [...changed];
    const all = { workspaces: workspacesOf(classes, files), files, invariants: [] };
    const taking = classThatTakes(classes, its, all);
    // A person's commit on the branch may change what no class takes. Then nobody can say which look it needs.
    const known = taking && files.every((f) => all.workspaces.some((w) => isInWorkspace(f, w)));
    const looks = known
      ? taking.prLabels
      : classes.filter((c) => c.enabled).flatMap((c) => c.prLabels);
    return [...new Set([...its.prLabels, ...looks, ...byPath])];
  };

export function assemble(o: Assembly): Loop {
  const { store, tokens, pve, forge, tracker, target, invariants, classes, profiles } = o;
  const { mirror, uploads, limits, workers, log } = o;
  const now = o.now ?? Date.now;
  const { protectedBranch } = target.repo;
  const { hooks, decisions } = target;
  const both = { store, tokens, protectedBranch, uploads, classes, profiles, now, log };
  const agent = agentSteps({
    ...both,
    ...{ forge, tracker, pve, target, mirror, invariants, context: o.context, agents: o.agents },
    ...{ tokenMinutes: o.tokenMinutes, transcripts: o.transcripts, author: o.author },
  });
  // One for both, so that neither starts a worker while the other does.
  const start = {
    ...{ pve, pool: workers.pool, net: workers.network, starts: newStarts() },
    // The janitor reads a worker's age off the same clock.
    ...{ cfg: workers.run, dispatcherCert: workers.dispatcherCert, now },
  };
  const runner = new Runner({
    ...both,
    ...{ forge, agent, hooks, toolchain: o.toolchain, rebuild: o.rebuild },
    ...{ credential: o.credential, owner: o.owner },
    treeOf: (commit) => treeOf(mirror, commit),
    dropRun: (run) => dropRun(mirror, run),
    stopped: () => o.numbers.stopped(),
    changedBy: async (commit) => {
      // The branch may have moved, and a run that goes on elsewhere has the commit from the forge.
      await forge.fetch();
      return changedSince(mirror, protectedBranch, commit);
    },
    labelsOf: labelsFor(target),
    workers: start,
    ...{ maxJobs: limits.maxJobs, leaseMs: limits.leaseMs },
  });
  const { staging, work, services, past, rules } = target;
  const aside = {
    ...{ store, forge, tracker, tokens, tokenMinutes: o.tokenMinutes, workers: start },
    ...{ toolchain: o.toolchain, rebuild: o.rebuild, mirror, uploads, protectedBranch, now, log },
  };
  const rechecker = new Rechecker({
    ...aside,
    target: { staging, work, services, past, browserTests: rules.browserTests },
  });
  const proposer = new Proposer({
    ...{ ...aside, runner, invariants, profiles, target, context: o.context, agents: o.agents },
    ...{ transcripts: o.transcripts, perDay: limits.proposalsPerDay },
  });
  const follower = new Follower({
    ...{ store, tracker, forge, invariants, now, log, states: target.tracker.states },
    ...{ maxFollowUps: limits.maxFollowUps, proposes: limits.proposalsPerDay > 0 },
    ...{ ciStartMs: limits.ciStartMs, ciMaxMs: limits.ciMaxMs },
    target: {
      ...{ name: target.name, classes: target.classes, decider: decisions.decider },
      team: target.tracker.team,
      ...{ testJobs: target.testJobs, gateJobs: target.gateJobs },
      ignoreChecks: target.ignoreChecks,
    },
  });
  const watch = new MainWatch({
    ...{ store, forge, tracker, protectedBranch, now, log },
    merges: (after, to, most) => mergesAfter(mirror, after, to, most),
    target: {
      ...{ name: target.name, url: target.repo.cloneUrl.replace(/\.git$/, "") },
      ...{ ci: target.mainCi, gateJobs: target.gateJobs, decider: decisions.decider },
    },
  });
  return new Loop({
    ...{ store, follower, runner, watch, rechecker, proposer, uploads, now, log },
    maxDeaths: limits.maxDeaths,
    people: () => readPeople({ store, forge, self: o.author.email, log }),
    sweep: () => {
      // The whole set pauses the factory; the quick ones pause nothing, and say so in their file.
      // Read once, after the workers are listed: a set that begins between could lose its own.
      let proving: Promise<boolean> | undefined;
      const isProving = () =>
        store.pauses().some((p) => p.source === PROVING) ? Promise.resolve(true) : o.proving();
      return janitorSweep({
        ...{ pve, pool: workers.pool, cfg: workers.run, now, log },
        runState: async (id) => store.runState(id),
        // The live proofs have their own state. What they leave goes with a sweep after them.
        only: async (w) => {
          if (store.runState(workerRunId(w.name) ?? "") !== "unknown") return true;
          proving ??= isProving();
          return !(await proving);
        },
      });
    },
    ...{ tickMs: limits.tickMs, pollMs: limits.pollMs, sweepMs: limits.sweepMs },
  });
}
