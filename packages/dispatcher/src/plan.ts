/**
 * The plan an agent writes before it changes anything (architecture section 4,
 * step 7), and everything that is wrong with it. Its files go through the diff
 * guard's own rules, so a plan that passes does not fail there for where it
 * works. What it does there is for the guard to see.
 */
import { type Citation, type CodeSymbol, idOf } from "@agent-factory/code-graph";
import { guard, type TargetRules, type TicketLimits } from "@agent-factory/qa-guard";
import { type Decision, type DecisionLimits, readDecisions } from "./decisions";
import { FILE_MAX_BYTES, MORE_CRITERIA, type ShownBy, unrecorded } from "./evidence";
import type { Data } from "./store";

export interface Plan extends Data {
  /** Every file it will change or add, tests included. */
  files: string[];
  /** What is exported there already and will change. The agent looked up who uses each. */
  symbols: CodeSymbol[];
  /** The tests it adds or changes first. */
  tests: { path: string; shows: string }[];
  /** For each acceptance criterion the tests that show it. The dispatcher runs them. */
  criteria: ShownBy[];
  invariants: string[];
  risks: string[];
  /** What only a person can settle. A blocking one ends the run, so then the rest is not judged. */
  decisions: Decision[];
}

/** What the ticket and its target allow a plan. */
export interface PlanLimits {
  /** What the guard holds the ticket to once its plan has these files. */
  ticket: (planned: readonly string[]) => TicketLimits;
  target: TargetRules;
  /** Every file at the base commit: a migration that is among them has run. */
  tracked: ReadonlySet<string>;
  /** How many acceptance criteria the ticket has. */
  criteria: number;
  /** Globs for what people see of the target: a change to it needs a test that is recorded. */
  seen: readonly string[];
  /** The invariants the ticket names. */
  invariants: string[];
  outOfBounds: string[];
  decisions: DecisionLimits;
  /** Whether the code graph was asked who uses each of these. */
  citations: (symbols: readonly CodeSymbol[]) => Promise<Citation[]>;
}

/** What each key holds, as the agent is told it. */
export const PLAN_SHAPE = `{
  "files": ["every file you will change, add or remove, tests included, as a path from the repo's root"],
  "symbols": [{ "path": "one of files", "name": "what that file exports today and you will change, rename or remove, such as a function, a class, a type or a constant" }],
  "tests": [{ "path": "a test file you will write first, also in files", "shows": "what fails before the change and passes after it" }],
  "criteria": [{ "criterion": "the number of a line under \\"Done when\\", as a number", "path": "one of tests", "name": "the full title of the test that shows it: the titles of its describe blocks and its own, with one space between" }],
  "invariants": ["every invariant id that your task names, and no other"],
  "risks": ["what could go wrong, and how you will notice"],
  "decisions": []
}`;

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isTest = (v: unknown): v is Plan["tests"][number] => {
  const t = v as { path?: unknown; shows?: unknown } | null;
  return typeof t === "object" && isText(t?.path) && isText(t?.shows);
};
const isSymbol = (v: unknown): v is CodeSymbol => {
  const s = v as { path?: unknown; name?: unknown } | null;
  return typeof s === "object" && isText(s?.path) && isText(s?.name);
};

/** A title on one line: with a line break no report could be searched for it. */
const isShownBy = (v: unknown): v is ShownBy => {
  const c = v as { criterion?: unknown; path?: unknown; name?: unknown } | null;
  const isTitle = isText(c?.name) && c.name === c.name.trim() && !/[\r\n\0]/.test(c.name);
  return typeof c === "object" && Number.isInteger(c?.criterion) && isText(c?.path) && isTitle;
};

/** What is wrong with a symbol that the agent did not look up as it should. */
const UNCITED: Readonly<Record<Exclude<Citation, "asked">, string>> = {
  missing: `was not looked up. Ask \`get_neighbors\` with exactly that as its \`label\`, or with each of the ids that it lists if several have that name, and plan for everything that uses it`,
  unknown:
    "is not in the code graph. Correct the path or the name. Leave it out of `symbols` only if you looked into the file and it does not have it yet",
};

/** Whether an item of the ticket's out_of_bounds is this file, a folder above it, or a glob for it. */
function covers(item: string, path: string): boolean {
  const at = item.replace(/^\.?\//, "").replace(/\/(?:\*\*)?$/, "");
  return path === at || path.startsWith(`${at}/`) || new Bun.Glob(at).match(path);
}

/** Those of the files that the ticket's out_of_bounds has, with the item that says so. */
export const outOf = (
  outOfBounds: readonly string[],
  files: readonly string[],
): { path: string; item: string }[] =>
  files.flatMap((path) =>
    outOfBounds.filter((item) => covers(item, path)).map((item) => ({ path, item })),
  );

/** What is wrong with a criterion's test before it is run. */
function cannotShow({ criterion, path }: ShownBy, criteria: number): string[] {
  const problems: string[] = [];
  if (criterion < 1 || criterion > criteria)
    problems.push(`The ticket has no criterion ${criterion}.`);
  // PHPUnit's and Terraform's tests are tests too, and CI runs them.
  if (!/\.[cm]?[jt]sx?$/.test(path))
    problems.push(
      `\`${path}\`, for criterion ${criterion}, is not run by Bun, as the dispatcher runs these. Name one that is, such as a test that reads the file you change, and keep this one in \`tests\`.`,
    );
  return problems;
}

/** The tests that were named after the plan (MORE_CRITERIA), or what is wrong with them. */
export function readMore(
  text: string | null,
  { criteria, testFiles }: { criteria: number; testFiles: readonly string[] },
): { more: ShownBy[] } | { problems: string[] } {
  if (text === null) return { more: [] };
  const about = (problems: string[]) => ({
    problems: problems.map((p) => `\`${MORE_CRITERIA}\`: ${p}`),
  });
  // It is read cut off after the most that a file may have.
  if (Buffer.byteLength(text) > FILE_MAX_BYTES)
    return about([`It is longer than ${FILE_MAX_BYTES / 1024} KiB.`]);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return about([`It is not JSON: ${(e as Error).message}`]);
  }
  if (!Array.isArray(raw) || !raw.every(isShownBy))
    return about(["It has to be a list of objects with `criterion`, `path` and `name`."]);
  const isTestFile = testFiles.map((g) => new Bun.Glob(g));
  const problems = raw.flatMap((c) => [
    ...cannotShow(c, criteria),
    ...(isTestFile.some((g) => g.match(c.path)) ? [] : [`\`${c.path}\` is no test file.`]),
  ]);
  return problems.length > 0 ? about(problems) : { more: raw };
}

/** The plan in this text, or what its agent has to change about it. */
export async function readPlan(
  text: string,
  l: PlanLimits,
): Promise<{ plan: Plan } | { problems: string[] }> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { problems: [`It is not JSON: ${(e as Error).message}`] };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { problems: ["It is not a JSON object."] };
  const { files, symbols, tests, criteria, invariants, risks, decisions, ...other } = raw as Record<
    string,
    unknown
  >;
  const asked = await readDecisions(decisions, l.decisions);
  // Without the answer there may be nothing to plan.
  if ("decisions" in asked && asked.decisions.some((d) => d.blocking))
    return {
      plan: {
        ...{ files: [], symbols: [], tests: [], criteria: [], invariants: [], risks: [] },
        ...asked,
      },
    };
  const problems = Object.keys(other).map((k) => `It has a key that no plan has: \`${k}\`.`);
  if ("problems" in asked) problems.push(...asked.problems);
  const take = <T>(key: string, v: unknown, is: (item: unknown) => item is T, what: string) => {
    if (Array.isArray(v) && v.every(is)) return v;
    problems.push(`\`${key}\` has to be a list of ${what}.`);
    return null;
  };
  const plan = {
    files: take("files", files, isText, "paths"),
    symbols: take("symbols", symbols, isSymbol, "objects with `path` and `name`"),
    tests: take("tests", tests, isTest, "objects with `path` and `shows`"),
    criteria: take("criteria", criteria, isShownBy, "objects with `criterion`, `path` and `name`"),
    invariants: take("invariants", invariants, isText, "ids"),
    risks: take("risks", risks, isText, "texts"),
  };

  if (plan.tests?.length === 0) problems.push("It names no test to write first.");
  const named = new Set(plan.files);
  const testFiles = l.target.testFiles.map((g) => new Bun.Glob(g));
  for (const { path } of plan.tests ?? []) {
    if (!testFiles.some((g) => g.match(path))) problems.push(`\`${path}\` is no test file.`);
    if (plan.files && !named.has(path)) problems.push(`\`${path}\` is not in \`files\`.`);
  }
  if (plan.criteria) {
    for (let n = 1; n <= l.criteria; n++)
      if (!plan.criteria.some((c) => c.criterion === n))
        problems.push(`It names no test that shows criterion ${n}.`);
    for (const c of plan.criteria) {
      if (plan.tests && !plan.tests.some((t) => t.path === c.path))
        problems.push(`\`${c.path}\`, for criterion ${c.criterion}, is not in \`tests\`.`);
      problems.push(...cannotShow(c, l.criteria));
    }
    const unseen = unrecorded([...named], plan.criteria, { ...l.target, seen: l.seen });
    if (unseen) problems.push(unseen);
  }
  const cited = await l.citations(plan.symbols ?? []);
  for (const [i, s] of (plan.symbols ?? []).entries()) {
    if (plan.files && !named.has(s.path)) problems.push(`\`${s.path}\` is not in \`files\`.`);
    const is = cited[i] ?? "missing";
    if (is !== "asked") problems.push(`\`${idOf(s)}\` ${UNCITED[is]}.`);
  }
  const file = { mode: "100644", text: "" };
  const changes = [...named].map((path) => ({
    path,
    before: l.tracked.has(path) ? file : null,
    after: file,
  }));
  for (const v of await guard(changes, l.ticket([...named]), l.target))
    problems.push(`\`${v.path}\` ${v.what}.`);
  for (const { path, item } of outOf(l.outOfBounds, [...named]))
    problems.push(`\`${path}\` is out of bounds for this ticket (\`${item}\`).`);
  if (plan.invariants) {
    for (const id of l.invariants)
      if (!plan.invariants.includes(id)) problems.push(`It does not name the invariant \`${id}\`.`);
    for (const id of plan.invariants)
      if (!l.invariants.includes(id))
        problems.push(`The ticket does not name the invariant \`${id}\`.`);
  }
  return problems.length > 0 ? { problems } : { plan: { ...plan, ...asked } as Plan };
}
