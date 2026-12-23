import { expect, test } from "bun:test";
import { guard } from "@agent-factory/qa-guard";
import { parseTicketClasses, type TicketClass } from "../intake";
import { classThatTakes, limitsFor, workspacesOf } from "../scope";
import { parseTarget } from "../target";

const rules = { enabled: true, beside: ["docs"] };
const leaves = { excluded_areas: ["billing"], excluded_paths: ["**/billing/**"] };
const classes = parseTicketClasses([
  { ...rules, ...leaves, name: "api", workspaces: ["apps/api"] },
  { ...rules, ...leaves, name: "both", workspaces: ["apps/api", "apps/web"] },
  {
    ...{ ...rules, name: "all", workspaces: ["apps/api", "apps/web", "apps/admin"] },
    ...{ excluded_areas: [], excluded_paths: [], pr_labels: ["sensitive-area"] },
  },
  { ...rules, ...leaves, name: "off", enabled: false, workspaces: ["apps/cli"] },
]);
const [api] = classes as [TicketClass];
const ticket = {
  workspaces: ["apps/api"],
  invariants: [] as string[],
  unlockPaths: [] as string[],
};
const limits = (files: string[], of = ticket) => limitsFor(classes, api, of, files);

test("files are in the workspaces that some open class has", () => {
  const files = ["apps/web/a.ts", "docs/b.md", "README.md", "apps/cli/c.ts", "apps/webs/d.ts"];
  expect(workspacesOf(classes, files).sort()).toEqual(["apps/web", "docs"]);
});

test("the ticket's workspaces are held to its own class, and each other to what is sensitive in it", () => {
  expect(limits(["apps/api/a.ts", "docs/b.md"])).toEqual({
    ...{ workspaces: ["apps/api", "docs", "apps/web", "apps/admin"], beside: ["docs"] },
    ...{ excludedPaths: ["**/billing/**"], unlockPaths: [] },
    // Only a class with labels has apps/admin: what is sensitive anywhere is closed there
    // too, and its labels mark the rest.
    opened: { "apps/web": ["**/billing/**"], "apps/admin": ["**/billing/**"] },
    planned: ["apps/api/a.ts", "docs/b.md"],
  });
});

test("what one plain class keeps closed stays closed where only a labelled class works, whatever comes first", () => {
  // As narrow as the narrowest, with more areas, so first in their order; and it closes no path.
  const loose = parseTicketClasses([
    {
      ...rules,
      name: "docs-only",
      workspaces: ["apps/site"],
      excluded_areas: ["billing", "auth"],
      excluded_paths: [],
    },
  ]);
  expect(limitsFor([...loose, ...classes], api, ticket, []).opened?.["apps/admin"]).toEqual([
    "**/billing/**",
  ]);
});

test("what any labelled class keeps closed stays closed where only labelled classes work, whatever comes first", () => {
  // Both have labels and apps/ops alone; the narrower one, first in order, closes nothing there.
  const label = { ...rules, pr_labels: ["sensitive-area"], excluded_areas: [] };
  const two = parseTicketClasses([
    { ...label, name: "ops-a", workspaces: ["apps/ops"], excluded_paths: [] },
    {
      ...label,
      name: "ops-b",
      workspaces: ["apps/ops", "apps/infra"],
      excluded_paths: ["**/secrets/**"],
    },
  ]);
  expect(limitsFor([...two, ...classes], api, ticket, []).opened?.["apps/ops"]).toContain(
    "**/secrets/**",
  );
});

/** What the guard refuses of these files, for a ticket of `own` with this plan. */
const refused = async (own: TicketClass, planned: string[], files: string[], of = ticket) => {
  const file = { mode: "100644", text: "a\n" };
  const target = {
    guardedPaths: [],
    testFiles: ["**/*.test.ts"],
    browserTests: [],
    migrations: [],
    languages: ["typescript" as const],
  };
  const changes = files.map((path) => ({ path, before: file, after: { ...file, text: "b\n" } }));
  const found = await guard(changes, limitsFor(classes, own, of, planned), target);
  return found.map((v) => v.path);
};

test("what is not sensitive is open in every workspace, planned or not", async () => {
  expect(await refused(api, ["apps/api/a.ts"], ["apps/web/a.ts", "docs/b.md"])).toEqual([]);
  expect(await refused(api, [], ["apps/cli/a.ts"])).toEqual(["apps/cli/a.ts"]);
});

/** Found open on 2026-12-16 by a review: their names held none of the words that were listed. */
const SENSITIVE = [
  "packages/db/src/migrations/0001_users.sql",
  "packages/db/src/schema/users.ts",
  "apps/api/src/auth/session.ts",
  "apps/api/src/billing/invoice.ts",
  "packages/shared/src/secrets/index.ts",
  "apps/web/src/token-store.ts",
  "apps/api/src/routes/password-reset.ts",
];

test("the example's sensitive files are closed to each class that asks for no look at them", async () => {
  const at = new URL("../../../../config/targets/example.yaml", import.meta.url);
  const t = parseTarget("example", Bun.YAML.parse(await Bun.file(at).text()));
  const file = { mode: "100644", text: "a\n" };
  const changes = SENSITIVE.map((path) => ({
    ...{ path, before: file },
    after: { ...file, text: "b\n" },
  }));
  const own = t.classes.filter((c) => c.enabled && c.prLabels.length === 0);
  expect(own.length).toBeGreaterThan(3);
  const open: string[] = [];
  for (const c of own) {
    const spec = { workspaces: c.workspaces.slice(0, 1), invariants: [], unlockPaths: [] };
    const found = await guard(changes, limitsFor(t.classes, c, spec, []), t.rules);
    for (const path of SENSITIVE)
      if (!found.some((v) => v.path === path)) open.push(`${c.name}: ${path}`);
  }
  expect(open).toEqual([]);
});

test("sensitive code is open where it is planned, and nothing else with it", async () => {
  const [a, b] = ["apps/api/billing/a.ts", "apps/api/billing/b.ts"];
  const [x, y] = ["apps/admin/x.ts", "apps/admin/y.ts"];
  const web = "apps/web/billing/c.ts";
  expect(await refused(api, [a], [a, b])).toEqual([b]);
  // A plan that needs the widest class opens no more sensitive code than it names, and a
  // workspace that only a class with labels has is open by that class's rules.
  expect(await refused(api, [a, x], [a, b, x, y])).toEqual([b]);
  expect(await refused(api, ["apps/web/a.ts"], [web])).toEqual([web]);
  // Where only a class with labels works, what is sensitive is still closed until planned.
  const admin = "apps/admin/billing/z.ts";
  expect(await refused(api, [a], [admin])).toEqual([admin]);
  expect(await refused(api, [a, admin], [admin])).toEqual([]);
});

test("a wider plan closes nothing that the ticket has open", async () => {
  // Its class is the widest, for a file that it unlocks: a plan of plain files makes it no narrower.
  const all = classes.find((c) => c.name === "all") as TicketClass;
  const billing = "apps/api/billing/a.ts";
  const of = { ...ticket, unlockPaths: [billing] };
  for (const plan of [["apps/api/a.ts"], ["apps/api/a.ts", "apps/web/b.ts"]])
    expect([plan, await refused(all, plan, [billing], of)]).toEqual([plan, []]);
});

test("what no open class takes opens nothing", async () => {
  const narrow = classes.filter((c) => c.name !== "all");
  const of = { workspaces: ["apps/api", "apps/web"], invariants: [] };
  const billing = ["apps/web/billing/a.ts"];
  expect(classThatTakes(narrow, api, { ...of, files: billing })).toBeNull();
  expect(limitsFor(narrow, api, ticket, billing)).toMatchObject({
    ...{ opened: { "apps/web": ["**/billing/**"] }, planned: [] },
  });
  expect(await refused(api, ["apps/cli/a.ts"], ["apps/cli/a.ts"])).toEqual(["apps/cli/a.ts"]);
});

test("in the example an agent changes what a developer would, and a person sees the checks", async () => {
  const at = `${import.meta.dir}/../../../../config/targets/example.yaml`;
  const t = parseTarget("example", Bun.YAML.parse(await Bun.file(at).text()));
  const file = { mode: "100644", text: "a\n" };
  const changed = (path: string) => ({ path, before: file, after: { ...file, text: "b\n" } });
  const own = t.classes.find((c) => c.name === "small-backend-fix") as TicketClass;
  const spec = { workspaces: ["apps/api"], invariants: [], unlockPaths: [] };
  // Unplanned, as a review would find them: the lockfile of a new dependency, a list of a
  // check, a workflow, a script and a snapshot.
  const open = [
    ...["bun.lock", "package.json", "biome.json", "AGENTS.md"],
    ...["scripts/check-docs.ts", "scripts/release/notes.ts"],
    ".github/workflows/ci.yml",
    "apps/web/src/__tests__/__snapshots__/a.test.tsx.snap",
  ];
  const found = await guard(open.map(changed), limitsFor(t.classes, own, spec, []), t.rules);
  expect(found).toEqual([]);
  // Sensitive code is so in every workspace: unplanned, it is sent back, and planned it lands.
  const keys = ["apps/api/src/auth/session.ts", "packages/shared/src/secrets/index.ts"];
  const unplanned = await guard(keys.map(changed), limitsFor(t.classes, own, spec, []), t.rules);
  expect(unplanned.map((v) => [v.path, v.rule])).toEqual(keys.map((k) => [k, "excluded"]));
  expect(await guard(keys.map(changed), limitsFor(t.classes, own, spec, keys), t.rules)).toEqual(
    [],
  );
  const locked = [".githooks/pre-push", ".claude/settings.json", ".env"];
  const refused = await guard(locked.map(changed), limitsFor(t.classes, own, spec, []), t.rules);
  expect([...new Set(refused.map((v) => v.path))]).toEqual(locked);
  expect(refused.filter((v) => v.rule === "guarded").map((v) => v.path)).toEqual(locked);
});

test("in the example the top of the repo has its own checks, so no filter of a dot runs another suite", async () => {
  const at = `${import.meta.dir}/../../../../config/targets/example.yaml`;
  const t = parseTarget("example", Bun.YAML.parse(await Bun.file(at).text()));
  expect(t.work.workspaceChecks?.["."]).toEqual([]);
  // A file that sets up the next agent's CLI stays shut, at the top as below.
  const own = t.classes.find((c) => c.name === "tests-and-docs") as TicketClass;
  const spec = { workspaces: ["docs"], invariants: [], unlockPaths: [] };
  const file = { mode: "100644", text: "a\n" };
  const changed = (path: string) => ({ path, before: file, after: { ...file, text: "b\n" } });
  const found = await guard(
    ["bun.lock", ".mcp.json"].map(changed),
    limitsFor(t.classes, own, spec, []),
    t.rules,
  );
  expect(found.map((v) => [v.path, v.rule])).toEqual([[".mcp.json", "guarded"]]);
});
