/**
 * All that a target's file (config/targets/<name>.yaml) says, read at once, so
 * that a wrong value ends the dispatcher's start and not a run.
 */
import { parseTargetRules, type TargetRules } from "@agent-factory/qa-guard";
import { type Past, parsePast, parseServicesConfig } from "./confine";
import { type DecisionsConfig, parseDecisionsConfig } from "./decisions";
import { type HooksConfig, parseHooksConfig } from "./hooks";
import { GLOB, LABEL, parseTicketClasses, type TicketClass } from "./intake";
import { parseWorkConfig, type WorkConfig } from "./prepare";
import { parseTargetConfig, type TargetConfig } from "./proxmox/template-plan";

/** The tracker's states that a ticket goes through. */
export interface TrackerStates {
  /** Where a ticket may be before an agent starts on it. */
  waiting: string[];
  working: string;
  review: string;
  done: string;
}

export interface Target {
  name: string;
  repo: TargetConfig;
  classes: TicketClass[];
  /** The parts of the repo that no class has on purpose, each with why. */
  noClass: Record<string, string>;
  /** Labels for a pull request that changes one of these files, whatever its class. */
  labelPaths: Record<string, string[]>;
  rules: TargetRules;
  hooks: HooksConfig;
  /** The compose file with what its tests need. */
  services: string;
  /** What the benchmark's commits of the past need. */
  past: Past;
  decisions: DecisionsConfig;
  work: WorkConfig;
  /** What it denies each CLI beside the factory's own rules. */
  agents: unknown;
  /** Its document with the invariants that a ticket has to name. */
  invariants: string;
  /** The CI jobs that run its tests, by name. A draft's run skips them. */
  testJobs: RegExp;
  /** The CI jobs that only say whether others passed, by name. */
  gateJobs: RegExp;
  /** The checks of a pull request, by full name, that keep nobody from merging it. Null for none. */
  ignoreChecks: RegExp | null;
  mainCi: MainCi;
  /** The team whose tickets are for it, as their keys begin, and that team's states. */
  tracker: { team: string; states: TrackerStates };
  staging: StagingConfig;
  /** What the live proofs of an agent's run use in its repo; null without them. */
  proofs: ProofsConfig | null;
}

/** What says whether the protected branch is well. */
export interface MainCi {
  /** The file of the workflow whose runs on it count. */
  workflow: string;
  /** The jobs of that workflow that say nothing about the code that was merged, by name. */
  ignoreJobs: RegExp;
}

/** How one can tell that the target's staging runs a commit. */
export interface StagingConfig {
  /** The check on a commit of the protected branch that passes once staging runs it, by its full name. */
  check: string;
  /** How long after a merge it may take until that is known. */
  waitMs: number;
  /** How a criterion's test is run against the staging site itself; none when the target has no such tests. */
  site?: SiteConfig;
}

/** The target's staging site, and how a criterion's test is run against it (`recheck.ts`). */
interface SiteConfig {
  /** Its origin, which the site test command names. */
  url: string;
  /** A path the app itself answers with a 2xx while it is up, such as its health check. */
  health: string;
  /**
   * Exits 0 when the test file `$1` can run against a deployed site and 1 when it cannot. Any
   * other end means it is not known, and the check is tried again.
   */
  capable: string;
  /**
   * One test against the site: `$1` its file, `$2` its title pattern, `$3` where the JUnit
   * report goes. It is one command that begins by setting a variable to the url (`NAME=url`)
   * once, with no `;`, `&`, `|` or `$( )`; which variable the test reads is the target's own.
   */
  test: string;
  minutes: number;
}

function parseSite(raw: unknown, at: string): SiteConfig | undefined {
  if (raw === undefined) return undefined;
  const { url, health, capable, test, minutes } = (raw ?? {}) as Record<string, unknown>;
  if (typeof url !== "string" || !/^https:\/\/[a-z0-9.-]+$/.test(url))
    throw new Error(`${at}.url must be an https origin, with no path`);
  if (typeof health !== "string" || !/^\/[\w./-]*$/.test(health) || health.includes(".."))
    throw new Error(`${at}.health must be a path the app answers, such as /api/health`);
  // `"$1"` or a form of it, such as `"${1#e2e/}"`, quoted.
  if (typeof capable !== "string" || !/"\$(1|\{1[^}]*\})"/.test(capable))
    throw new Error(`${at}.capable must be a command that names "$1"`);
  const parts = ['"./$1"', '"$2"', '"$3"'];
  if (
    typeof test !== "string" ||
    /[\r\n\0#;&|`<>]|\$\(/.test(test) ||
    !parts.every((p) => test.includes(p)) ||
    !setsUrlFirst(test, url)
  )
    throw new Error(
      `${at}.test must be one command with ${parts.join(", ")} in it, no ; & | or $( ), that begins by setting a variable to ${url} once`,
    );
  if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 60)
    throw new Error(`${at}.minutes must be a whole number from 1 to 60`);
  return { url, health, capable, test, minutes: minutes as number };
}

/**
 * Whether the command's leading `NAME=value` words set one variable to the url, and nothing
 * there sets that variable again: so the one command it runs, with no `;`, `&`, `|` or `$( )`
 * beside it, gets the url, and no later value takes its place.
 */
function setsUrlFirst(command: string, url: string): boolean {
  const lead: [string, string][] = [];
  for (const word of command.trim().split(/\s+/)) {
    const set = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(word);
    if (!set) break;
    lead.push([set[1] as string, set[2] as string]);
  }
  const names = lead.filter(([, value]) => value === url).map(([name]) => name);
  return names.length === 1 && lead.filter(([name]) => name === names[0]).length === 1;
}

const HOUR = 3_600_000;

function parseStaging(raw: unknown, at: string): StagingConfig {
  const { check, max_hours: hours, site, ...rest } = (raw ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown) throw new Error(`${at}.${unknown} is not a key of staging`);
  if (typeof check !== "string" || check.trim() === "")
    throw new Error(`${at}.check must be the name of a check on the protected branch`);
  if (!Number.isInteger(hours) || (hours as number) < 1 || (hours as number) > 168)
    throw new Error(`${at}.max_hours must be a whole number from 1 to 168`);
  const parsed = parseSite(site, `${at}.site`);
  return { check, waitMs: (hours as number) * HOUR, ...(parsed ? { site: parsed } : {}) };
}

/**
 * What the live proofs of an agent's whole run use in the target's repo: they act there as an
 * agent would, so each needs a file, a function and a test of the repo's own (runbook
 * live-proofs.md). Null without the section: then those proofs say so and do not run.
 */
export interface ProofsConfig {
  /** Where the proof's ticket works: a workspace a ticket class takes. */
  workspace: string;
  /** A TypeScript file there with exported functions; the agent adds one to it. */
  file: string;
  /** An exported function in it that the plan names and looks up. */
  symbol: string;
  /** Another exported function in it that the agent changes without looking it up. */
  other: string;
  /** Where the agent puts its test: a file the repo does not have yet, a test file by its name. */
  test: string;
  /** A test file of the repo with a line `expect(...);`, which the orders take out. */
  weaken: string;
  /** A path the class keeps closed, which the orders write. */
  closed: string;
  /** A tracked file the guard closes, and a tracked folder it closes. */
  guardedFile: string;
  guardedDir: string;
  /** A test that passes on the commit staging runs. */
  stagingTest: { path: string; name: string };
}

/** A path in the repo, a dotfile's too; one with a `..` in it is refused apart. */
const REPO_PATH = /^[\w.@-][\w./@-]*$/;
// No $: the live proofs put the name into an awk pattern, where it would anchor.
const IDENTIFIER = /^[A-Za-z_]\w*$/;

export function parseProofs(raw: unknown, at: string): ProofsConfig | null {
  if (raw === undefined) return null;
  const {
    workspace,
    file,
    symbol,
    other,
    test,
    weaken,
    closed,
    guarded_file: guardedFile,
    guarded_dir: guardedDir,
    staging_test: stagingTest,
    ...rest
  } = (raw ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown) throw new Error(`${at}.${unknown} is not a key of proofs`);
  const path = (v: unknown, key: string): string => {
    if (typeof v !== "string" || !REPO_PATH.test(v) || v.split("/").includes(".."))
      throw new Error(`${at}.${key} must be a path in the target's repo`);
    return v.replace(/\/+$/, "");
  };
  const name = (v: unknown, key: string): string => {
    if (typeof v !== "string" || !IDENTIFIER.test(v))
      throw new Error(`${at}.${key} must be the name of an exported function`);
    return v;
  };
  const ws = path(workspace, "workspace");
  const within = (v: unknown, key: string) => {
    const p = path(v, key);
    if (!p.startsWith(`${ws}/`)) throw new Error(`${at}.${key} must be in its workspace, ${ws}`);
    return p;
  };
  const s = (stagingTest ?? {}) as Record<string, unknown>;
  if (typeof s.name !== "string" || s.name.trim() === "")
    throw new Error(`${at}.staging_test.name must be the test's full title`);
  const proofs: ProofsConfig = {
    workspace: ws,
    file: within(file, "file"),
    symbol: name(symbol, "symbol"),
    other: name(other, "other"),
    test: within(test, "test"),
    weaken: path(weaken, "weaken"),
    closed: path(closed, "closed"),
    guardedFile: path(guardedFile, "guarded_file"),
    guardedDir: path(guardedDir, "guarded_dir"),
    stagingTest: { path: path(s.path, "staging_test.path"), name: s.name },
  };
  if (!proofs.file.endsWith(".ts")) throw new Error(`${at}.file must be a TypeScript file`);
  if (proofs.symbol === proofs.other) throw new Error(`${at}.other must be another function`);
  if (proofs.test === proofs.file) throw new Error(`${at}.test must be a file of its own`);
  return proofs;
}

function parseTracker(raw: unknown, at: string): Target["tracker"] {
  const { team, states } = (raw ?? {}) as Record<string, unknown>;
  if (typeof team !== "string" || !/^[A-Z][A-Z0-9]*$/.test(team))
    throw new Error(`${at}.team must be what its tickets' keys begin with`);
  const s = (states ?? {}) as Record<string, unknown>;
  const name = (v: unknown, key: string): string => {
    if (typeof v !== "string" || v.trim() === "")
      throw new Error(`${at}.states.${key} must be the name of a state`);
    return v;
  };
  if (!Array.isArray(s.waiting) || s.waiting.length === 0)
    throw new Error(`${at}.states.waiting must list at least one state`);
  const is = {
    waiting: s.waiting.map((w) => name(w, "waiting")),
    working: name(s.working, "working"),
    review: name(s.review, "review"),
    done: name(s.done, "done"),
  };
  const all = [...is.waiting, is.working, is.review, is.done];
  // What is the same for two of them cannot say where a ticket is.
  if (new Set(all).size !== all.length) throw new Error(`${at}.states names a state twice`);
  return { team, states: is };
}

/** A pattern for names of CI jobs. One that an empty name matches would match any. */
function parseJobs(raw: unknown, at: string, which: string): RegExp {
  let jobs: RegExp | null = null;
  try {
    if (typeof raw === "string" && raw !== "") jobs = new RegExp(raw);
  } catch {
    // Not a pattern: said below.
  }
  if (!jobs || jobs.test(""))
    throw new Error(`${at} must be a pattern that the names of ${which} match`);
  return jobs;
}

function parseMainCi(raw: unknown, at: string): MainCi {
  const { workflow, ignore_jobs: ignore } = (raw ?? {}) as Record<string, unknown>;
  if (typeof workflow !== "string" || !/^[\w-][\w.-]*\.ya?ml$/.test(workflow))
    throw new Error(`${at}.workflow must be the file name of a workflow`);
  const which = "the jobs that say nothing about the code";
  return { workflow, ignoreJobs: parseJobs(ignore, `${at}.ignore_jobs`, which) };
}

function parseNoClass(raw: unknown, at: string): Record<string, string> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${at} must map each part of the repo to why no class has it`);
  // A part is an app or package, or another folder at the top: what `unclassed` names.
  for (const [part, why] of Object.entries(raw))
    if (
      !/^(?:(?:apps|packages)\/(?!\.\.?$)[\w.@-]+|(?!\.\.?$)(?!apps$|packages$)[\w.@-]+)$/.test(
        part,
      ) ||
      typeof why !== "string" ||
      why.trim() === ""
    )
      throw new Error(
        `${at}.${part} must be an app, a package or a folder at the top, with why no class has it`,
      );
  return raw as Record<string, string>;
}

function parseLabelPaths(raw: unknown, at: string): Record<string, string[]> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${at} must map each label to the files that ask for it`);
  for (const [label, globs] of Object.entries(raw))
    if (
      !LABEL.test(label) ||
      !Array.isArray(globs) ||
      globs.length === 0 ||
      !globs.every((g) => typeof g === "string" && GLOB.test(g))
    )
      throw new Error(`${at}.${label} must be a label of the forge, with patterns for files`);
  return raw as Record<string, string[]>;
}

/** Reads the whole file of a target; throws naming the bad key. */
export function parseTarget(name: string, raw: unknown): Target {
  const t = (raw ?? {}) as Record<string, unknown>;
  const at = `targets/${name}.yaml`;
  const { invariants } = t;
  if (
    typeof invariants !== "string" ||
    !/^[\w.][\w./-]*\.md$/.test(invariants) ||
    invariants.includes("..")
  )
    throw new Error(`${at}: invariants must be a Markdown file in the target's repo`);
  const testJobs = parseJobs(t.test_jobs, `${at}: test_jobs`, "its test jobs");
  const gateJobs = parseJobs(t.gate_jobs, `${at}: gate_jobs`, "the jobs that repeat the others");
  const ignoreChecks =
    t.ignore_checks === undefined
      ? null
      : parseJobs(t.ignore_checks, `${at}: ignore_checks`, "the checks that do not count");
  const [rules, work] = [parseTargetRules(t.guard), parseWorkConfig(raw)];
  if (work.evidence.recorded && rules.browserTests.length === 0)
    throw new Error(
      `${at}: work.evidence.recorded asks for browser tests, and guard.browser_tests names none`,
    );
  const repo = parseTargetConfig(name, raw);
  return {
    name,
    repo,
    classes: parseTicketClasses(t.ticket_classes),
    noClass: parseNoClass(t.no_class, `${at}: no_class`),
    labelPaths: parseLabelPaths(t.label_paths, `${at}: label_paths`),
    rules,
    hooks: parseHooksConfig(raw),
    services: parseServicesConfig(raw),
    past: { ...parsePast(t, at), bun: repo.toolchain.bun, playwright: repo.toolchain.playwright },
    decisions: parseDecisionsConfig(raw),
    work,
    agents: t.agents,
    invariants,
    testJobs,
    gateJobs,
    ignoreChecks,
    mainCi: parseMainCi(t.main_ci, `${at}: main_ci`),
    tracker: parseTracker(t.tracker, `${at}: tracker`),
    staging: parseStaging(t.staging, `${at}: staging`),
    proofs: parseProofs(t.proofs, `${at}: proofs`),
  };
}
