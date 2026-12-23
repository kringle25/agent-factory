import { expect, test } from "bun:test";
import type { Decision } from "../decisions";
import { PLAN_SHAPE, type PlanLimits, readPlan } from "../plan";

const limits: PlanLimits = {
  ticket: () => ({
    workspaces: ["apps/api"],
    excludedPaths: ["**/auth/**"],
    unlockPaths: ["apps/api/scripts/open.ts"],
  }),
  target: {
    guardedPaths: ["**/scripts/**"],
    testFiles: ["**/*.test.ts", "**/*.test.rb"],
    browserTests: ["e2e/*.test.ts"],
    languages: ["typescript"],
    migrations: ["apps/api/db/*.sql"],
  },
  tracked: new Set(["apps/api/src/a.ts", "apps/api/db/1.sql"]),
  criteria: 2,
  seen: ["apps/api/pages/**"],
  invariants: ["jobs.once"],
  outOfBounds: [
    ...["apps/api/src/old.ts", "/apps/api/src/legacy/", "./apps/api/src/gone/**"],
    ...["apps/api/src/*.gen.ts", "apps/api/src/[id].ts", "the billing code", "/"],
  ],
  decisions: { docs: ["docs/*.md"], textOf: async () => "Jobs run once.", asked: [] },
  citations: async (symbols) => symbols.map(({ name }) => LOOKED_UP[name] ?? "missing"),
};
const TEST = "apps/api/src/a.test.ts";
const LOOKED_UP: Record<string, "asked" | "unknown"> = { save: "asked", sav: "unknown" };
const plan = {
  files: ["apps/api/src/a.ts", "apps/api/src/a.test.ts"],
  symbols: [{ path: "apps/api/src/a.ts", name: "save" }],
  tests: [{ path: "apps/api/src/a.test.ts", shows: "a job runs once" }],
  criteria: [1, 2].map((criterion) => ({ criterion, path: TEST, name: "jobs run once" })),
  invariants: ["jobs.once"],
  risks: ["a slow queue"],
  decisions: [],
};
const open: Decision = {
  question: "Does a job that failed run again?",
  options: ["Yes", "No"],
  kind: "product",
  found: "The documents leave it open.",
  sources: [],
  docsSearched: [{ path: "docs/jobs.md", quote: "Jobs run once.", settles: false }],
  blocking: false,
  proposedReading: "No",
};
const problems = async (over: object) => {
  const r = await readPlan(JSON.stringify({ ...plan, ...over }), limits);
  return "problems" in r ? r.problems : [];
};

test("a plan that keeps to the ticket is taken as it is", async () => {
  expect(await readPlan(JSON.stringify(plan), limits)).toEqual({ plan });
  expect(await problems({ risks: [] })).toEqual([]);
  expect(await problems({ files: [...plan.files, "apps/api/scripts/open.ts"] })).toEqual([]);
});

test("what only a person can settle comes with the plan", async () => {
  expect(await readPlan(JSON.stringify({ ...plan, decisions: [open] }), limits)).toEqual({
    plan: { ...plan, decisions: [open] },
  });
  expect(await problems({ decisions: undefined })).toEqual(["`decisions` has to be a list."]);
  expect(await problems({ files: "x", decisions: [{ ...open, options: [] }] })).toHaveLength(2);
});

test("one that stops the work needs no plan", async () => {
  const { proposedReading: _, ...rest } = open;
  const decisions = [{ ...rest, blocking: true }];
  expect(await readPlan(JSON.stringify({ decisions }), limits)).toEqual({
    plan: {
      ...{ files: [], symbols: [], tests: [], criteria: [], invariants: [], risks: [] },
      decisions,
    },
  });
  // Asked badly it stops nothing: it is sent back like any other.
  const bad = [{ ...rest, blocking: true, options: [] }];
  expect((await problems({ decisions: bad })).join()).toContain("at least two answers");
});

test("what it will change was looked up in the code graph, by its own name", async () => {
  const path = "apps/api/src/a.ts";
  expect(await problems({ symbols: [] })).toEqual([]);
  const other = { path: "apps/api/src/b.ts", name: "save" };
  expect(await problems({ symbols: [{ path, name: "go" }, { path, name: "sav" }, other] })).toEqual(
    [
      "`apps/api/src/a.ts::go` was not looked up. Ask `get_neighbors` with exactly that as its `label`, or with each of the ids that it lists if several have that name, and plan for everything that uses it.",
      "`apps/api/src/a.ts::sav` is not in the code graph. Correct the path or the name. Leave it out of `symbols` only if you looked into the file and it does not have it yet.",
      "`apps/api/src/b.ts` is not in `files`.",
    ],
  );
  for (const symbols of [undefined, "save", ["save"], [{ path }], [null]])
    expect(await problems({ symbols })).toEqual([
      "`symbols` has to be a list of objects with `path` and `name`.",
    ]);
});

test("the shape that agents are told is the one that is read", () => {
  expect(Object.keys(JSON.parse(PLAN_SHAPE))).toEqual(Object.keys(plan));
});

test.each<[string, string[]]>([
  ["apps/web/src/a.ts", ["is outside apps/api"]],
  ["apps/api-two/a.ts", ["is outside apps/api"]],
  ["apps/api/src/auth/a.ts", ["is closed to this class of ticket"]],
  ["apps/api/scripts/run.ts", ["is part of what checks this change"]],
  ["apps/api/../web/a.ts", ["has a path that is not what it looks like"]],
  ["apps/api/db/1.sql", ["is a migration that has run"]],
  ["apps/api/db/2.sql", []],
  ["apps/api/src/old.ts", ["out of bounds for this ticket (`apps/api/src/old.ts`)"]],
  ["apps/api/src/legacy/a.ts", ["out of bounds for this ticket (`/apps/api/src/legacy/`)"]],
  ["apps/api/src/gone/a/b.ts", ["out of bounds for this ticket (`./apps/api/src/gone/**`)"]],
  ["apps/api/src/x.gen.ts", ["out of bounds for this ticket (`apps/api/src/*.gen.ts`)"]],
  // To a glob that name means i.ts or d.ts.
  ["apps/api/src/[id].ts", ["out of bounds for this ticket (`apps/api/src/[id].ts`)"]],
  ["apps/api/src/older.ts", []],
  ["apps/api/src/legacy-two/a.ts", []],
])("a plan that touches %s", async (path, wants) => {
  const got = await problems({ files: [...plan.files, path] });
  expect(got).toEqual(wants.map((w) => expect.stringContaining(w)));
  for (const p of got) expect(p).toStartWith(`\`${path}\` `);
});

test.each<[string, object, string]>([
  [
    "a test that is none",
    { tests: [...plan.tests, { path: "apps/api/src/a.ts", shows: "x" }] },
    "`apps/api/src/a.ts` is no test file",
  ],
  [
    "a test it does not list",
    { tests: [...plan.tests, { path: "apps/api/src/b.test.ts", shows: "x" }] },
    "`apps/api/src/b.test.ts` is not in `files`",
  ],
  [
    "a criterion shown by a test of another kind",
    {
      files: [...plan.files, "apps/api/src/a.test.rb"],
      tests: [...plan.tests, { path: "apps/api/src/a.test.rb", shows: "x" }],
      criteria: [...plan.criteria, { criterion: 1, path: "apps/api/src/a.test.rb", name: "x" }],
    },
    "`apps/api/src/a.test.rb`, for criterion 1, is not run by Bun",
  ],
  ["an invariant left out", { invariants: [] }, "does not name the invariant `jobs.once`"],
  [
    "one the ticket does not name",
    { invariants: ["jobs.once", "jobs.twice"] },
    "ticket does not name the invariant `jobs.twice`",
  ],
  ["a key of its own", { extra: 1 }, "a key that no plan has: `extra`"],
  ["files that are no list", { files: "a" }, "`files` has to be a list of paths"],
  ["a file that is no text", { files: [...plan.files, 7] }, "`files` has to be a list of paths"],
  ["a test that says nothing", { tests: [{ path: "a", shows: " " }] }, "`tests` has to be"],
  ["a test that is null", { tests: [null] }, "`tests` has to be"],
  ["ids that are none", { invariants: [null] }, "`invariants` has to be a list of ids"],
  ["no risks at all", { risks: undefined }, "`risks` has to be a list of texts"],
])("a plan with %s", async (_, over, why) => {
  expect(await problems(over)).toEqual([expect.stringContaining(why)]);
});

test("without any test there is nothing to write first", async () => {
  expect((await problems({ tests: [], criteria: [] }))[0]).toBe("It names no test to write first.");
});

test("each criterion of the ticket has a test of the plan, by its title", async () => {
  const [one, two] = plan.criteria;
  expect(await problems({ criteria: [one, two, { ...two, name: "and no other" }] })).toEqual([]);
  expect(await problems({ criteria: [] })).toEqual([
    "It names no test that shows criterion 1.",
    "It names no test that shows criterion 2.",
  ]);
  const path = "apps/api/src/b.test.ts";
  const numbers = [3, 0].map((criterion) => ({ ...one, criterion }));
  expect(await problems({ criteria: [one, { ...two, path }, ...numbers] })).toEqual([
    `\`${path}\`, for criterion 2, is not in \`tests\`.`,
    "The ticket has no criterion 3.",
    "The ticket has no criterion 0.",
  ]);
  const wrong = [
    ...[{ criterion: "1" }, { criterion: 1.5 }, { path: 1 }],
    ...[{ name: " " }, { name: "a\nb" }, { name: "a " }],
  ].map((over) => ({ ...one, ...over }));
  for (const bad of [null, 7, ...wrong])
    expect(await problems({ criteria: [one, two, bad] })).toEqual([
      "`criteria` has to be a list of objects with `criterion`, `path` and `name`.",
    ]);
});

test("a change to what people see needs a criterion that a browser shows", async () => {
  const page = "apps/api/pages/a.tsx";
  const inBrowser = "e2e/a.test.ts";
  const [one, two] = plan.criteria;
  const files = [...plan.files, page];
  const says = [expect.stringContaining(`\`${page}\` is part of what people see`)];
  expect(await problems({ files })).toEqual(says);
  // One that is only written and shows no criterion is recorded by nobody.
  const more = {
    files: [...files, inBrowser],
    tests: [...plan.tests, { path: inBrowser, shows: "the page" }],
  };
  expect(await problems(more)).toEqual(says);
  expect(await problems({ ...more, criteria: [one, { ...two, path: inBrowser }] })).toEqual([]);
  // A test beside a page is not seen by anybody.
  expect(await problems({ files: [...plan.files, "apps/api/pages/a.test.ts"] })).toEqual([]);
});

test("everything that is wrong is said at once", async () => {
  expect(await problems({ files: ["x.ts"], tests: [], criteria: [], invariants: [] })).toHaveLength(
    6,
  );
});

test.each(["", "{", "null", "[]", "7"])("%p is no plan", async (text) => {
  expect(await readPlan(text, limits)).toEqual({
    problems: [expect.stringMatching(/^It is not (?:JSON: |a JSON object)/)],
  });
});
