/**
 * The evidence that a change does what its ticket asks for (architecture
 * section 4, step 9a): for each acceptance criterion a test that fails without
 * the change and passes with it. The plan names the tests. The dispatcher runs
 * them, so an agent's word for it is never what counts.
 *
 * A test that drives the running app in a browser is recorded while it passes,
 * for the person who merges: the target's command makes the recording, and one
 * that leaves none shows nothing. A change to what people see needs at least one.
 *
 * A ticket whose workspaces hold nothing but tests asks for the tests
 * themselves: there one that was missing or skipped shows its criterion, as long
 * as the change is to test files only.
 *
 * What this does not show: that the test is about its criterion. A reviewer
 * judges that, with what is found here (`review-phase.ts`).
 */
import { parseGlobs } from "@agent-factory/qa-guard";
import { type Ended, inUnit } from "./checks";
import type { PveClient } from "./proxmox/api";
import { type Worker, workerRun } from "./proxmox/workers";
import type { Data } from "./store";
import { RECORDED_BYTES } from "./upload";
import { changedPaths, keepTree, putBack, withFilesOf } from "./workspace";

const MIN = 60_000;
/** The worker's, since the test writes its report there. */
const DIR = "/var/lib/agent-factory/evidence";
const REPORT = `${DIR}/report.xml`;
/** The worker's as well: where a browser leaves what it recorded. */
const FILMED = "/var/lib/agent-factory/recorded";
/** Root's: where that is kept. */
const KEPT = "/var/lib/agent-factory/recordings";
/** How many recordings one test may leave. */
const MAX_RECORDINGS = 8;
/** A report names each test of its file, also those that were left out. */
const REPORT_BYTES = 4 * 1024 * 1024;
/** Of what a test printed, as a reviewer reads it. */
const SHOWN = 1500;

/** What the plan names for a criterion of the ticket. */
export interface ShownBy extends Data {
  /** Its number in the ticket, from 1. */
  criterion: number;
  path: string;
  /** The test's full title: its describe blocks' and its own, with spaces between. */
  name: string;
}

/** What a browser recorded, by its content: the dispatcher finds it by that again. */
export interface Recording extends Data {
  sha256: string;
  bytes: number;
}

/** One that does show its criterion. */
export interface Shown extends ShownBy {
  /**
   * How it went without the change: the test failed, or it could not even run
   * for what is missing there. Or, where the tests are the work, it was not there
   * or was switched off.
   */
  before: "failed" | "unrun" | "absent" | "skipped";
  /** The last it printed then. */
  said: string;
  /** What a browser recorded while it passed, for a test that drives one. */
  recordings?: Recording[];
}

/** How one test is run. */
interface TestCommand {
  /** Its arguments: the test's file, a pattern for its title and where the JUnit report goes. */
  test: string;
  minutes: number;
}
export interface EvidenceConfig extends TestCommand {
  /** For the target's browser tests, with the folder for the recordings as the fourth argument. */
  recorded?: TestCommand & {
    /** Globs for the files that make up what people see. A change to one needs a recording. */
    seen: string[];
  };
}

function parseCommand(at: string, raw: unknown, parts: readonly string[]): TestCommand {
  const { test, minutes } = (raw ?? {}) as Record<string, unknown>;
  if (typeof test !== "string" || /[\r\n\0]/.test(test) || !parts.every((p) => test.includes(p)))
    throw new Error(`${at}.test must be a command with ${parts.join(", ")} in it`);
  if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 60)
    throw new Error(`${at}.minutes must be a whole number from 1 to 60`);
  return { test, minutes: minutes as number };
}

/** Reads `work.evidence` from config/targets/<name>.yaml; throws naming the bad key. */
export function parseEvidenceConfig(raw: unknown): EvidenceConfig {
  const at = "work.evidence";
  // Quoted, for a title has spaces; and no file's name may be taken for an option.
  const parts = ['"./$1"', '"$2"', '"$3"'];
  const all = parseCommand(at, raw, parts);
  const { recorded } = raw as { recorded?: unknown };
  if (recorded === undefined) return all;
  const its = parseCommand(`${at}.recorded`, recorded, [...parts, '"$4"']);
  const { seen } = recorded as { seen?: unknown };
  return { ...all, recorded: { ...its, seen: parseGlobs(`${at}.recorded.seen`, seen) } };
}

/** Where the worker has it. */
export const recordingFile = ({ sha256 }: Recording): string => `${KEPT}/${sha256}.webm`;

const FRESH = `set -euo pipefail
install -d -m 755 "$(dirname "$1")"
rm -rf "$1"
install -d -o worker -g worker -m 700 "$1"`;
/** As the worker's user: a link in its folder could lead root to what only root may read. */
const READ = `[ ! -f "$1" ] || head -c "$2" "$1"`;
/**
 * Keeps the recordings of a test under their hashes and prints those with their
 * sizes. Arguments: where they are, where they go, how many bytes they may have
 * together, and how many there may be; with more it prints "long". Read as the
 * worker's user for the same reason, and once: what is sent later is what was
 * hashed here. A file that does not begin as a WebM one does is no recording.
 */
const KEEP = `set -euo pipefail
from=$1 to=$2 left=$3 count=$4
install -d -m 755 "$to"
part=$(mktemp "$to/.XXXXXXXX")
trap 'rm -f "$part" "$part.list"' EXIT
runuser -u worker -- find "$from" -type f -name '*.webm' -size +0 -print0 > "$part.list"
while IFS= read -rd '' file; do
  count=$((count - 1))
  [ "$count" -ge 0 ] || { echo long; exit 0; }
  runuser -u worker -- head -c $((left + 1)) "$file" > "$part" < /dev/null
  [ "$(head -c 4 "$part" | od -An -tx1 | tr -d ' \\n')" = 1a45dfa3 ] || continue
  bytes=$(($(wc -c < "$part")))
  left=$((left - bytes))
  [ "$left" -ge 0 ] || { echo long; exit 0; }
  sum=$(sha256sum "$part" | cut -d ' ' -f 1)
  install -m 644 "$part" "$to/$sum.webm"
  echo "$sum $bytes"
done < "$part.list"`;

const ENTITIES: Readonly<Record<string, string>> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" },
};
const textOf = (xml: string): string =>
  xml.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec, hex, name) =>
    dec || hex
      ? String.fromCodePoint(Number.parseInt(dec ?? hex, dec ? 10 : 16))
      : (ENTITIES[name] ?? all),
  );

/** What Bun calls a hook in its report. When one fails before the tests, none of them is named there. */
const HOOK = "(unnamed)";
/** What Bun 1.5 calls a file that did not load, in its report; Bun 1.4 wrote no report then. */
const UNLOADED = "(unhandled error)";

/**
 * What a report says of a file that did not load: Bun 1.5 writes one with a single test,
 * UNLOADED, whose failure says why (Bun 1.4 wrote no report, and LACKS reads its printed words).
 * As LACKS has it, a module or a name in one that is not there may be what the change brings:
 * "unrun". Bun 1.5 says more than 1.4 did, and that is used: a link error has no stack, so one
 * with a frame was thrown while the file loaded, and its failure text says the same as its
 * message. Anything else that kept the file from loading is "broken". Whether a missing module or
 * name is the test's own, or a preload's that keeps every file from loading, the report cannot
 * say: `controlled` asks that of a file that needs nothing. Null when the report has other tests,
 * or no failure: then its file loaded.
 */
export function unloadedIn(report: string): "unrun" | "broken" | null {
  const names = [
    ...report
      .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
      .matchAll(/<testcase\b[^>]*?\sname="([^"]*)"/g),
  ].map(([, n]) => n);
  if (names.length !== 1 || names[0] !== UNLOADED) return null;
  // From the report as written, so that nothing taken out for the names can hide a stack.
  const tag = /<(failure|error)\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/\1>/.exec(report);
  // A test of that very name that passed has no failure.
  if (!tag) return null;
  const attribute = (name: string) =>
    textOf(new RegExp(`\\s${name}="([^"]*)"`).exec(tag[2] ?? "")?.[1] ?? "");
  const [type, message, body] = [attribute("type"), attribute("message"), textOf(tag[3] ?? "")];
  // As Bun 1.5.0 writes them (probed 2026-12-23): the failure text has the message, and a frame
  // when it was thrown. A text without the message could hide that frame.
  if (!message || !body.includes(message) || /^\s*at /m.test(body)) return "broken";
  if (type === "ResolveMessage" && /^Cannot find (?:module|package) /.test(message)) return "unrun";
  if (type === "SyntaxError" && /^Export named .+ not found in module /.test(message))
    return "unrun";
  return "broken";
}

/**
 * How the tests of this title went, by a JUnit report in which each describe
 * block is a suite inside that of its file, as Bun writes it. "unrun" when a
 * hook before them failed.
 */
export function resultIn(
  report: string,
  title: string,
): "passed" | "failed" | "skipped" | "missing" | "unrun" {
  // Text there could look like a tag.
  const xml = report.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  const tags =
    /<(\/?)(testsuite|testcase|failure|error|skipped)\b((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  const suites: string[] = [];
  const results: ("passed" | "failed" | "skipped")[] = [];
  let isIts = false;
  let hasHook = false;
  for (const [, end, tag, attributes = "", empty] of xml.matchAll(tags)) {
    const name = textOf(/\sname="([^"]*)"/.exec(attributes)?.[1] ?? "");
    if (tag === "testsuite") {
      if (end) suites.pop();
      else if (!empty) suites.push(name);
    } else if (tag === "testcase") {
      // The first suite is the file.
      isIts = !end && [...suites.slice(1), name].join(" ") === title;
      if (isIts) results.push("passed");
      if (empty) isIts = false;
      // Of the describe blocks that the test is in, or of the whole file.
      const around = [...suites.slice(1), ""].join(" ");
      if (!end && !empty && name === HOOK && title.startsWith(around)) hasHook = true;
    } else if (isIts && !end) results[results.length - 1] = tag === "skipped" ? tag : "failed";
  }
  for (const worst of ["failed", "skipped", "passed"] as const)
    if (results.includes(worst)) return worst;
  return hasHook ? "unrun" : "missing";
}

/** How many tests such a report names: all of their file's, also those that a pattern left out. */
const testsIn = (report: string): number =>
  [
    ...report
      .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
      .matchAll(/<testcase\b[^>]*?\sname="([^"]*)"/g),
  ]
    .map(([, name]) => name)
    .filter((name) => name !== HOOK && name !== UNLOADED).length;

interface In {
  pve: PveClient;
  worker: Worker;
}
interface Went {
  how: ReturnType<typeof resultIn> | "broken" | "unclean" | "late" | "long" | "unseen" | "filmed";
  said: string;
  /** How many tests its file has. */
  tests: number;
  recordings?: Recording[];
}

/** What the last test left of its browser, in at most `left` bytes, or what is wrong with that. */
async function keepRecordings(o: In, left: number): Promise<Recording[] | "unseen" | "filmed"> {
  const limits = [String(left), String(MAX_RECORDINGS)];
  const keep = ["bash", "-c", KEEP, "-", FILMED, KEPT, ...limits];
  const lines = (await workerRun(o.pve, o.worker, keep, 2 * MIN)).split("\n").filter(Boolean);
  if (lines.length === 0) return "unseen";
  if (lines.includes("long")) return "filmed";
  return lines.map((line) => {
    const [, sha256, bytes] = /^([\da-f]{64}) (\d+)$/.exec(line) ?? [];
    if (!sha256) throw new Error(`a recording could not be kept: ${line.slice(0, 200)}`);
    return { sha256, bytes: Number(bytes) };
  });
}

async function runTest(o: In, cfg: TestCommand, { path, name }: ShownBy): Promise<Went> {
  for (const dir of [DIR, FILMED])
    await workerRun(o.pve, o.worker, ["bash", "-c", FRESH, "-", dir], MIN);
  const pattern = `^${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`;
  const ended = await inUnit(o, cfg.test, cfg.minutes, path, pattern, REPORT, FILMED);
  const read = ["bash", "-c", READ, "-", REPORT, String(REPORT_BYTES + 1)];
  const command = ["runuser", "-u", "worker", "--", ...read];
  const report = ended.isLate ? "" : await workerRun(o.pve, o.worker, command, MIN);
  const how = howIt(ended, report, name);
  return { how, said: ended.said.slice(-SHOWN), tests: testsIn(report) };
}

/**
 * What Bun 1.4 prints when a file needs a module, or a name in one, that is not there:
 * under a heading of its own, and it still counts its tests after. A run that
 * printed the same words and then crashed has neither.
 */
const LACKS =
  /^# Unhandled error between tests\n-+\n(?:error: Cannot find (?:module|package) |SyntaxError: Export named .+ not found in module )[\s\S]*^Ran \d+ tests? across /m;

/** How a test went, by how its run ended and its report. */
export function howIt({ isLate, code, said }: Ended, report: string, title: string): Went["how"] {
  if (isLate) return "late";
  if (Buffer.byteLength(report) > REPORT_BYTES) return "long";
  // Bun 1.4 writes none when the file does not load (1.5 does: unloadedIn), and neither does
  // one that was killed or that ended itself: that shows nothing.
  if (report.trim() === "") return code === 0 ? "missing" : LACKS.test(said) ? "unrun" : "broken";
  const unloaded = unloadedIn(report);
  if (unloaded) return unloaded;
  const is = resultIn(report, title);
  // Something around the test failed, which says nothing about the test.
  return is === "passed" && code !== 0 ? "unclean" : is;
}

/** What a test that cannot run for want of what its file needs is said to be: a fix that is not there yet. */
export const LACKS_WHAT_IT_NEEDS =
  "cannot run, for something that its file needs is not there, or a hook before it fails";

const WRONG: Readonly<Record<Went["how"], string>> = {
  passed: "passes",
  failed: "fails",
  skipped: "is skipped",
  missing: "is not there: no test of that file has exactly this title",
  unrun: LACKS_WHAT_IT_NEEDS,
  broken: "cannot run, for its file does not load or ends the whole run",
  unclean: "passes, but its run ends with an error",
  late: "does not end in the time that one test has",
  long: `writes a report of more than ${REPORT_BYTES / 1024 / 1024} MiB`,
  unseen:
    "passes, but its browser recorded nothing. It has to use the app through the browser that the repo's own tests of that kind use",
  filmed: `passes, but leaves more than ${MAX_RECORDINGS} recordings, or makes those of all criteria more than ${RECORDED_BYTES / 1024 / 1024} MiB. Have it do only what its criterion needs`,
};

export interface EvidenceOptions extends In {
  config: EvidenceConfig;
  /** What the run builds on. */
  base: string;
  /** What the whole pull request builds on: for a follow-up that is further back. */
  from: string;
  /** The change, as the files are in the workspace now. */
  tree: string;
  criteria: readonly ShownBy[];
  /** Those of the ticket. */
  workspaces: readonly string[];
  /** The target's globs for test files, and for those among them that drive a browser. */
  testFiles: readonly string[];
  browserTests: readonly string[];
}

const matcher = (globs: readonly string[]) => {
  const all = globs.map((g) => new Bun.Glob(g));
  return (path: string) => all.some((g) => g.match(path));
};

/** Whether whatever is in these folders is a test. */
export const areTests = (workspaces: readonly string[], testFiles: readonly string[]): boolean =>
  workspaces.length > 0 && workspaces.map((w) => `${w}/any/file`).every(matcher(testFiles));

/** The globs that say whether a change needs a recording. */
export interface SeenGlobs {
  seen: readonly string[];
  testFiles: readonly string[];
  browserTests: readonly string[];
}

/** Where whoever changes files names the tests that the plan does not have. Not in the repo. */
export const MORE_CRITERIA = "/home/worker/criteria.json";
/**
 * The most that a file an agent leaves for the dispatcher may have. A plan goes
 * into the next task, its decisions twice, and that has to fit what Proxmox
 * writes at once (45 KiB), with room for what was wrong at a second try.
 */
export const FILE_MAX_BYTES = 24 * 1024;

/** What to tell an agent whose change is to what people see while no criterion is shown in a browser; null when all is well. */
export function unrecorded(
  paths: readonly string[],
  criteria: readonly Pick<ShownBy, "path">[],
  { seen, testFiles, browserTests }: SeenGlobs,
): string | null {
  const isTest = matcher(testFiles);
  const file = paths.filter((path) => !isTest(path)).find(matcher(seen));
  if (!file || criteria.map((c) => c.path).some(matcher(browserTests))) return null;
  return `\`${file}\` is part of what people see, so at least one criterion has to be shown by a test that uses the running app in a browser: one in a file that matches \`${browserTests.join("`, `")}\`.`;
}

const keyOf = ({ path, name }: ShownBy) => `${path}\n${name}`;
const about = (c: ShownBy) => `The test of criterion ${c.criterion}, "${c.name}" in \`${c.path}\`,`;
const lastOf = ({ said }: Went) =>
  said ? ` The last it printed:\n\n\`\`\`text\n${said.replaceAll("```", "'''")}\n\`\`\`\n` : "";

/** Without its file nothing runs, which would look like one that cannot load. */
async function runIfThere(o: In, cfg: TestCommand, c: ShownBy): Promise<Went> {
  const has = ["bash", "-c", '[ ! -f "$1" ] || echo yes', "-", `/workspace/${c.path}`];
  const isThere = (await workerRun(o.pve, o.worker, has, MIN)).trim() === "yes";
  return isThere ? runTest(o, cfg, c) : { how: "missing", said: "", tests: 0 };
}

/** A test file that needs nothing: the command loads it unless the harness is what fails. */
const CONTROL = 'import { test } from "bun:test";\ntest("the factory\'s control", () => {});\n';

/**
 * Of tests that could not run for a module or a name that is not there ("unrun"), those whose
 * command does not load a file that needs nothing either, beside them, are "broken": a preload
 * that the change edits, or the repo's setup, keeps every file from loading, and the test is not
 * why. Asked once of each command in each folder, since a command may load other preloads in
 * another folder; the file goes after.
 */
async function controlled(
  o: In,
  went: Map<string, Went>,
  of: (key: string) => { test: ShownBy; cfg: TestCommand },
): Promise<Map<string, Went>> {
  const asked = new Map<TestCommand, Map<string, Went>>();
  for (const [key, is] of went) {
    if (is.how !== "unrun") continue;
    const { test, cfg } = of(key);
    const dir = test.path.includes("/") ? test.path.slice(0, test.path.lastIndexOf("/") + 1) : "";
    const inDir = asked.get(cfg) ?? new Map<string, Went>();
    asked.set(cfg, inDir);
    let control = inDir.get(dir);
    if (!control) {
      control = await runControl(
        o,
        cfg,
        `${dir}af-control-${crypto.randomUUID().slice(0, 8)}.test.ts`,
      );
      inDir.set(dir, control);
    }
    went.set(key, afterControl(is, control));
  }
  return went;
}

/** Runs CONTROL at this path as the worker, and takes it away again, also when the run throws. */
async function runControl(o: In, cfg: TestCommand, path: string): Promise<Went> {
  const as = (script: string, ...args: string[]) =>
    workerRun(
      o.pve,
      o.worker,
      ["runuser", "-u", "worker", "--", "bash", "-c", script, "-", ...args],
      MIN,
    );
  await as('printf "%s" "$2" > "/workspace/$1"', path, CONTROL);
  let control: Went;
  try {
    control = await runTest(o, cfg, { criterion: 0, path, name: "the factory's control" });
  } catch (e) {
    // Why the run ended is what counts, also when the file cannot be taken away for the same reason.
    await as('rm -f "/workspace/$1"', path).catch((also: Error) => {
      (e as Error).message += `, and the control test could not be taken away: ${also.message}`;
    });
    throw e;
  }
  await as('rm -f "/workspace/$1"', path);
  return control;
}

/**
 * What a test that could not run without the change ("unrun") shows, by the control beside it.
 * Only a control that passed leaves it so. One that did not load either says a preload or the
 * setup is why, also one that the change makes need what it adds: then nothing can show a
 * criterion, and the agent is told so. One that ended any other way says the run cannot tell.
 */
export function afterControl(is: Went, control: Went): Went {
  if (is.how !== "unrun" || control.how === "passed") return is;
  const why =
    control.how === "unrun" || control.how === "broken"
      ? "Without your change, a test file that needs nothing does not load either, so a preload or the setup is why this test cannot run, not the test. If your change makes a preload need what it adds, no test can show anything: have every preload work without your change."
      : `Without your change, a test file that needs nothing ${WRONG[control.how]} as well, so this run cannot tell why this test cannot run.`;
  return {
    ...is,
    how: "broken",
    said: `${why}\nThe test that needs nothing said:\n${control.said}\nThis test said:\n${is.said}`,
  };
}

/** The tests that do not pass, each with what it does, by what that says of the work. */
export interface NotPassed {
  /** They ran, and the work does not do it. */
  failed: string[];
  /** Nobody can run them: they are skipped, or not there any more. */
  gone: string[];
  /** They did not get as far as that, for which the worker may be the reason. */
  unrun: string[];
}

/**
 * Runs the test of every criterion on the files as they are, and says which do
 * not pass. For work that is merged: what it was like without the change was
 * shown before that, and nobody needs a recording.
 */
export async function whatFails(
  o: In & { config: EvidenceConfig; browserTests: readonly string[] },
  criteria: readonly ShownBy[],
): Promise<NotPassed> {
  const { recorded } = o.config;
  const inBrowser = matcher(recorded ? o.browserTests : []);
  const went = new Map<string, Went>();
  for (const c of criteria) {
    if (went.has(keyOf(c))) continue;
    const cfg = recorded && inBrowser(c.path) ? recorded : o.config;
    went.set(keyOf(c), await runIfThere(o, cfg, c));
  }
  const not: NotPassed = { failed: [], gone: [], unrun: [] };
  for (const c of criteria) {
    const is = went.get(keyOf(c)) as Went;
    if (is.how === "passed") continue;
    const isGone = is.how === "missing" || is.how === "skipped";
    const kind = is.how === "failed" ? "failed" : isGone ? "gone" : "unrun";
    not[kind].push(`${about(c)} ${WRONG[is.how]}.${lastOf(is)}`);
  }
  return not;
}

/**
 * Runs the test of every criterion without the change and with it. Without it
 * means: the files as the pull request found them, with only the change's test
 * files on top, or with nothing on top where the tests are the work. The
 * workspace is as it was afterwards.
 */
export async function showCriteria(
  o: EvidenceOptions,
): Promise<{ shown: Shown[] } | { problems: string[] }> {
  // One test may show more than one criterion.
  const tests = new Map(o.criteria.map((c) => [keyOf(c), c]));
  const { recorded } = o.config;
  const inBrowser = matcher(recorded ? o.browserTests : []);
  const runAll = async (isWith: boolean) => {
    const went = new Map<string, Went>();
    // They leave the worker in one file, which may not be larger.
    let left = RECORDED_BYTES;
    for (const [key, test] of tests) {
      const isRecorded = recorded && inBrowser(test.path);
      const is = await (isWith ? runTest : runIfThere)(o, isRecorded ? recorded : o.config, test);
      went.set(key, is);
      if (!isRecorded || !isWith || is.how !== "passed") continue;
      const kept = await keepRecordings(o, left);
      if (Array.isArray(kept)) {
        for (const { bytes } of kept) left -= bytes;
        went.set(key, { ...is, recordings: kept });
      } else went.set(key, { ...is, how: kept });
    }
    return went;
  };
  const isTest = matcher(o.testFiles);
  const changed = await changedPaths(o, o.from, o.tree);
  const testFiles = changed.filter(isTest);
  const isTestsAlone = testFiles.length === changed.length && areTests(o.workspaces, o.testFiles);
  const without = await withFilesOf(o, o.from, o.tree, isTestsAlone ? [] : testFiles);
  const runBoth = async () => {
    await putBack(o, without);
    const before = await controlled(o, await runAll(false), (key) => {
      const test = tests.get(key) as ShownBy;
      return { test, cfg: recorded && inBrowser(test.path) ? recorded : o.config };
    });
    await putBack(o, o.tree);
    return { before, after: await runAll(true) };
  };
  const { before, after } = await runBoth().catch(async (e: Error) => {
    // Why it ended is what counts, also when the files cannot be put back for the same reason.
    await putBack(o, o.tree).catch((also: Error) => {
      e.message += `, and the workspace could not be put back: ${also.message}`;
    });
    throw e;
  });
  await putBack(o, o.tree);
  if ((await keepTree(o, o.base)) !== o.tree)
    throw new Error("the workspace is not as it was before its criteria were tried");

  // A test that got another name was not there by that name either. Then its file has no more than before.
  const isNew = (path: string) => {
    const its = [...tests].filter(
      ([key, t]) => t.path === path && before.get(key)?.how === "missing",
    );
    return its.every(([key]) => {
      const [was, is] = [before.get(key) as Went, after.get(key) as Went];
      return is.tests - was.tests >= its.length;
    });
  };
  const shown: Shown[] = [];
  const problems: string[] = [];
  for (const c of o.criteria) {
    const was = before.get(keyOf(c)) as Went;
    const is = after.get(keyOf(c)) as Went;
    const what = about(c);
    if (is.how !== "passed") problems.push(`${what} ${WRONG[is.how]}.${lastOf(is)}`);
    else if (was.how === "passed")
      problems.push(
        `${what} passes without your change as well, so it does not show that the change does it. Have it check what was not so before.`,
      );
    else if (was.how === "missing" && isTestsAlone && !isNew(c.path))
      problems.push(
        `${what} has a name that was not there before, but its file has not that many more tests now. One that only got another name shows nothing: keep the old ones as they were and add the new.`,
      );
    else if ((was.how === "missing" || was.how === "skipped") && isTestsAlone)
      shown.push({
        ...{ ...c, before: was.how === "missing" ? "absent" : "skipped", said: "" },
        ...(is.recordings ? { recordings: is.recordings } : {}),
      });
    else if (was.how !== "failed" && was.how !== "unrun")
      problems.push(
        `${what} has to fail without your change. There it ${WRONG[was.how]}.${lastOf(was)}`,
      );
    else
      shown.push({
        ...{ ...c, before: was.how, said: was.said },
        ...(is.recordings ? { recordings: is.recordings } : {}),
      });
  }
  const unseen = recorded && unrecorded(changed, o.criteria, { ...o, seen: recorded.seen });
  if (unseen) problems.push(`${unseen} Write it, and name it in \`${MORE_CRITERIA}\`.`);
  return problems.length > 0 ? { problems } : { shown };
}
