import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, parseBundle, simpleLayer } from "@agent-factory/context";
import { assemble, checkClasses, labelsFor, parseLoopConfig } from "../assemble";
import { unrecorded } from "../evidence";
import { readTicket } from "../intake";
import { parseProfiles } from "../profiles";
import { PROVING } from "../proofs";
import { type Job, openDb, Store } from "../store";
import { parseTarget } from "../target";
import { UploadTokens } from "../upload";
import { CERT, CFG, FakeCluster, factory, POOL, runs, WANT, workers } from "./fake-cluster";
import { FakeForge, FakeTracker } from "./fakes";
import { adapter } from "./target";

const CONFIG = new URL("../../../../config/", import.meta.url);
const read = async (name: string) =>
  Bun.YAML.parse(await Bun.file(new URL(name, CONFIG)).text()) as never;
const TARGET = (await read("targets/example.yaml")) as Record<string, unknown>;
const LOOP = (factory as unknown as { dispatcher: { loop: Record<string, unknown> } }).dispatcher
  .loop;
const ON = { client_id: "c1", secret_file: "/etc/x" };

describe("what the loop is told", () => {
  test("the repo's own config has all of it", () => {
    // Not whether it is on: a person in a hurry has to get a "false" through CI.
    expect(parseLoopConfig(LOOP)).toMatchObject({
      target: "example",
      tracker: {
        clientId: "your-linear-app-client-id",
        secretFile: "/etc/agent-factory/secrets/linear-app-client-secret",
      },
      limits: { maxJobs: 2, leaseMs: 5 * 60_000, tickMs: 10_000, ciMaxMs: 240 * 60_000 },
    });
    expect(parseLoopConfig({ ...LOOP, enabled: true, tracker: ON }).tracker).toEqual({
      provider: "linear",
      clientId: "c1",
      secretFile: "/etc/x",
    });
    expect(parseLoopConfig({ ...LOOP, enabled: false, tracker: undefined }).tracker).toBeNull();
  });

  test.each([
    ["enabled", { enabled: "yes" }],
    ["enabled", { enabled: undefined }],
    ["tracker", { enabled: true, tracker: undefined }],
    ["tracker", { tracker: { ...ON, key_file: "/etc/y" } }],
    ["tracker", { tracker: { key_file: "/etc/y", secret_file: "/etc/x" } }],
    ["tracker.key_file", { tracker: { key_file: "y" } }],
    ["tracker.client_id", { tracker: {} }],
    ["tracker.client_id", { tracker: { ...ON, client_id: "" } }],
    ["tracker.secret_file", { tracker: { ...ON, secret_file: "x" } }],
    ["tracker.api", { tracker: { ...ON, api: "ftp://x" } }],
    ["tracker.former_self", { tracker: { ...ON, former_self: { user: "" } } }],
    ["tracker.former_self", { tracker: { ...ON, former_self: { user: "a b" } } }],
    ["target", { target: "../x" }],
    ["mirror", { mirror: "/var/lib/../x.git" }],
    ["mirror", { mirror: undefined }],
    ["context_file", { context_file: "slice.md" }],
    ["author.name", { author: { email: "a@b.c" } }],
    ["author.email", { author: { name: "a", email: "a" } }],
    ["max_jobs", { max_jobs: 0 }],
    ["max_follow_ups", { max_follow_ups: 1.5 }],
    ["max_deaths", { max_deaths: undefined }],
    ["proposals_per_day", { proposals_per_day: -1 }],
    ["lease_minutes", { lease_minutes: 61 }],
    ["ci_start_minutes", { ci_start_minutes: "5" }],
    ["ci_max_minutes", { ci_max_minutes: 30 }],
    ["tick_seconds", { tick_seconds: 61 }],
    ["poll_minutes", { poll_minutes: 0 }],
    ["sweep_minutes", { sweep_minutes: null }],
  ])("a wrong %s is named", (key, change) => {
    expect(() => parseLoopConfig({ ...LOOP, ...change })).toThrow(`dispatcher.loop.${key} `);
  });
});

/** A staging site that parses; each rejection changes one key of it. */
const SITE = {
  url: "https://s.example",
  health: "/api/health",
  capable: 'c "$1"',
  test: 'E2E_TARGET_URL=https://s.example t "./$1" "$2" "$3"',
  minutes: 5,
};

describe("a target's whole file", () => {
  test("the repo's own is read", () => {
    const t = parseTarget("example", TARGET);
    expect(t).toMatchObject({
      ...{ name: "example", invariants: "docs/invariants.md" },
      tracker: { team: "ENG", states: { waiting: ["Backlog", "Todo"], done: "Done" } },
      staging: {
        check: "CI / Staging runs this commit (push)",
        waitMs: 24 * 3_600_000,
        site: { url: "https://staging.example.com", health: "/api/health", minutes: 15 },
      },
    });
    expect([t.testJobs.test("Test shard (1)"), t.testJobs.test("Build")]).toEqual([true, false]);
    expect([t.gateJobs.test("CI Gate"), t.gateJobs.test("Build")]).toEqual([true, false]);
    expect(t.mainCi.workflow).toBe("ci.yml");
    // By the names that they have on the forge.
    const ignored = (names: string[]) => names.map((n) => t.mainCi.ignoreJobs.test(n));
    const says = ["Quality", "Security Audit", "Build", "Image push-3", "Browser tests (8)"];
    expect(ignored([...says, "Main merge check"])).toEqual(Array(6).fill(false));
    const not = ["Deploy staging", "Nightly health", "Nightly"];
    expect(ignored(not)).toEqual(Array(3).fill(true));
  });

  const states = (change: object) => ({
    tracker: {
      team: "ENG",
      states: { ...(TARGET.tracker as { states: object }).states, ...change },
    },
  });
  test.each([
    ["invariants", { invariants: "docs/../x.md" }],
    ["invariants", { invariants: undefined }],
    [
      "work.evidence.recorded asks for browser tests",
      { guard: { ...(TARGET.guard as object), browser_tests: [] } },
    ],
    ["test_jobs", { test_jobs: "" }],
    ["test_jobs", { test_jobs: ".*" }],
    ["test_jobs", { test_jobs: "(" }],
    ["gate_jobs", { gate_jobs: undefined }],
    ["gate_jobs", { gate_jobs: ".*" }],
    ["ignore_checks", { ignore_checks: ".*" }],
    ["ignore_checks", { ignore_checks: [] }],
    ["main_ci.workflow", { main_ci: undefined }],
    ["main_ci.workflow", { main_ci: { workflow: "../ci.yml", ignore_jobs: "x" } }],
    ["main_ci.ignore_jobs", { main_ci: { workflow: "ci.yml" } }],
    ["main_ci.ignore_jobs", { main_ci: { workflow: "ci.yml", ignore_jobs: ".*" } }],
    ["tracker.team", { tracker: { team: "pro" } }],
    ["tracker.states.waiting", states({ waiting: [] })],
    ["tracker.states.waiting", states({ waiting: [1] })],
    ["tracker.states.working", states({ working: "" })],
    ["tracker.states.review", states({ review: undefined })],
    ["tracker.states.done", states({ done: 1 })],
    ["names a state twice", states({ done: "Todo" })],
    ["staging.check", { staging: undefined }],
    ["staging.check", { staging: { check: " ", max_hours: 1 } }],
    ["staging.max_hours", { staging: { check: "x", max_hours: 0 } }],
    ["staging.max_hours", { staging: { check: "x", max_hours: 169 } }],
    ["staging.max_hours", { staging: { check: "x" } }],
    [
      "staging.site.url",
      { staging: { check: "x", max_hours: 1, site: { ...SITE, url: "http://s.example" } } },
    ],
    [
      "staging.site.url",
      { staging: { check: "x", max_hours: 1, site: { ...SITE, url: "https://s.example/p" } } },
    ],
    [
      "staging.site.capable",
      { staging: { check: "x", max_hours: 1, site: { ...SITE, capable: "c $1" } } },
    ],
    [
      "staging.site.test",
      { staging: { check: "x", max_hours: 1, site: { ...SITE, test: 't "./$1" "$2" "$3"' } } },
    ],
    [
      "staging.site.minutes",
      { staging: { check: "x", max_hours: 1, site: { ...SITE, minutes: 0 } } },
    ],
    // The url must be what a variable is set to, not a string that only holds it.
    ...[
      'E2E_TARGET_URL=https://s.example.evil t "./$1" "$2" "$3"',
      't https://s.example "./$1" "$2" "$3"',
      't "./$1" "$2" "$3" # E2E_TARGET_URL=https://s.example',
      // Set, and then set to something else, or set and then not what runs the test.
      'E2E_TARGET_URL=https://s.example E2E_TARGET_URL=http://localhost:3000 t "./$1" "$2" "$3"',
      'X=https://s.example true; t "./$1" "$2" "$3"',
      'X=https://s.example t "./$1" "$2" "$3" && t2',
      't "./$1" "$2" "$3" X=https://s.example',
    ].map(
      (test) =>
        [
          "staging.site.test",
          { staging: { check: "x", max_hours: 1, site: { ...SITE, test } } },
        ] as const,
    ),
    ...[undefined, "api/health", "/a/../b", "https://s.example/api/health"].map(
      (health) =>
        [
          "staging.site.health",
          { staging: { check: "x", max_hours: 1, site: { ...SITE, health } } },
        ] as const,
    ),
    ["staging.sites is not a key", { staging: { check: "x", max_hours: 1, sites: {} } }],
    ["no_class must map", { no_class: ["docs"] }],
    ["no_class.docs", { no_class: { docs: " " } }],
    ["no_class.apps/a b", { no_class: { "apps/a b": "why" } }],
    ["no_class.docs/x", { no_class: { "docs/x": "why" } }],
    ["no_class...", { no_class: { "..": "why" } }],
    ["label_paths must map", { label_paths: ["needs-design"] }],
    ["label_paths.needs-design", { label_paths: { "needs-design": [] } }],
    ["label_paths.needs-design", { label_paths: { "needs-design": ["/a/**"] } }],
    ["label_paths. x", { label_paths: { " x": ["a/**"] } }],
  ])("a wrong value is named: %s", (says, change) => {
    const bad = () => parseTarget("x", { ...TARGET, ...change });
    expect(bad).toThrow("targets/x.yaml");
    expect(bad).toThrow(says);
  });

  test("a check that says it blocks nothing does not count, and without a pattern all do", () => {
    const { ignoreChecks } = parseTarget("example", TARGET);
    const full = (name: string) => `${name} (pull_request)`;
    expect(ignoreChecks?.test(full("Lighthouse / CWV (non-blocking)"))).toBe(true);
    for (const counts of ["CI / Test (1)", "CI / Lighthouse"])
      expect(ignoreChecks?.test(full(counts))).toBe(false);
    expect(parseTarget("x", { ...TARGET, ignore_checks: undefined }).ignoreChecks).toBeNull();
  });

  test("a pull request carries its class's labels, and those for what it changes", () => {
    const labelsOf = labelsFor(parseTarget("example", TARGET));
    // A person reads each line of what is sensitive, also when no file says so by its name.
    for (const cls of ["guarded", "operations"])
      expect([cls, labelsOf(cls, ["apps/api/src/a.ts"])]).toEqual([cls, ["sensitive-area"]]);
    for (const cls of ["small-backend-fix", "full-stack"])
      expect([cls, labelsOf(cls, ["apps/api/src/a.ts"])]).toEqual([cls, []]);
    expect(labelsOf("screens", ["apps/web/src/a.tsx"])).toEqual(["needs-design"]);
    expect(labelsOf("screens", ["apps/web/src/a.ts"])).toEqual([]);
    // What people see goes to Design, whatever the class, and a test of it does not.
    for (const seen of [
      "apps/web/src/routes/home.tsx",
      "apps/web/src/locales/en/home.json",
      "apps/web/index.html",
    ])
      expect([seen, labelsOf("full-stack", ["docs/a.md", seen])]).toEqual([seen, ["needs-design"]]);
    expect(labelsOf("full-stack", ["apps/web/src/__tests__/home.test.tsx"])).toEqual([]);
    // What checks the repo is open to every ticket, and a person sees that it changed.
    for (const check of [
      ".github/workflows/ci.yml",
      "bun.lock",
      "apps/api/package.json",
      "apps/web/AGENTS.md",
      "scripts/a.ts",
    ])
      expect([check, labelsOf("small-backend-fix", ["apps/api/src/a.ts", check])]).toEqual([
        check,
        expect.arrayContaining(["changes-checks"]),
      ]);
    expect(labelsOf("small-backend-fix", ["apps/api/src/a.ts"])).not.toContain("changes-checks");
    // Work that went further than its ticket said is marked by the class that takes it.
    expect(labelsOf("small-backend-fix", ["apps/api/src/billing/a.ts"])).toEqual([
      "sensitive-area",
    ]);
    expect(labelsOf("small-backend-fix", ["apps/api/src/a.ts", "docker/a.yml"])).toEqual([
      "sensitive-area",
    ]);
    expect(labelsOf("tests-and-docs", ["e2e/home.e2e.test.ts", "docs/a.md"])).toEqual([]);
    // What no class takes, such as a person's own commit there, asks for every look.
    expect(labelsOf("small-backend-fix", ["apps/api/src/a.ts", ".githooks/pre-push"])).toContain(
      "sensitive-area",
    );
    // What every test loads first, and snapshots, are checks too, though they are test files.
    for (const loaded of [
      "apps/web/src/__tests__/setup.ts",
      "apps/web/src/__tests__/__snapshots__/a.test.tsx.snap",
    ])
      expect([loaded, labelsOf("screens", ["apps/web/src/a.tsx", loaded])]).toEqual([
        loaded,
        expect.arrayContaining(["changes-checks"]),
      ]);
    expect(labelsOf("screens", ["apps/web/src/__tests__/a.test.tsx"])).not.toContain(
      "changes-checks",
    );
    // The top of the repo goes along with every class: its lockfile is a check, not a look.
    expect(labelsOf("small-backend-fix", ["apps/api/src/a.ts", "package.json"])).toEqual([
      "changes-checks",
    ]);
    expect(() => labelsOf("gone", [])).toThrow("no longer has a ticket class called gone");
  });

  test("one ticket may go from a query to its route, the type they share and the screen", () => {
    const full = parseTarget("example", TARGET).classes.find((c) => c.name === "full-stack");
    expect(full?.atOnce).toBe(4);
    for (const w of ["packages/db", "apps/api", "packages/shared", "apps/web"])
      expect(full?.workspaces).toContain(w);
  });

  test("what lets people in, and money, are shut to the classes that do not ask for them", () => {
    const full = parseTarget("example", TARGET).classes.find((c) => c.name === "full-stack");
    const isShut = (path: string) =>
      full?.excludedPaths.some((g) => new Bun.Glob(g).match(path)) ?? null;
    expect(isShut("apps/web/src/routes/settings.tsx")).toBe(false);
    for (const shut of [
      ...["apps/web/src/lib/auth.ts", "apps/api/src/session.ts", "apps/api/src/billing/a.ts"],
      ...["packages/db/src/migrations/0001_a.sql", "packages/db/src/schema/a.ts"],
    ])
      expect([shut, isShut(shut)]).toEqual([shut, true]);
  });

  test("only the guarded class opens access, money or the schema", () => {
    const { classes } = parseTarget("example", TARGET);
    const opens = (path: string) =>
      classes
        .filter((c) => c.workspaces.some((w) => path.startsWith(`${w}/`)))
        .filter((c) => !c.excludedPaths.some((g) => new Bun.Glob(g).match(path)))
        .map((c) => c.name);
    for (const path of [
      ...["apps/api/src/auth/a.ts", "apps/api/src/routes/billing.ts"],
      ...["packages/db/src/schema/a.ts", "packages/db/src/migrations/0800_a.sql"],
      "packages/db/src/queries/sessions.ts",
    ])
      expect([path, opens(path)]).toEqual([path, ["guarded"]]);
    expect(opens("apps/web/src/routes/settings/billing.tsx")).toEqual(["guarded"]);
  });

  test("the docs that tell agents and people what holds are open, and a person sees each change", () => {
    const t = parseTarget("example", TARGET);
    const isGuarded = (path: string) =>
      t.rules.guardedPaths.some((g) => new Bun.Glob(g).match(path));
    const labelsOf = labelsFor(t);
    for (const path of ["docs/invariants.md", "AGENTS.md", "apps/api/AGENTS.md"]) {
      expect([path, isGuarded(path)]).toEqual([path, false]);
      expect([path, labelsOf("guarded", [path])]).toEqual([
        path,
        expect.arrayContaining(["changes-checks"]),
      ]);
    }
    // These describe the code, and change with it.
    for (const path of ["docs/api/openapi.json", "docs/architecture/data-model.md"])
      expect([path, isGuarded(path)]).toEqual([path, false]);
  });

  test("a change to a screen is planned only with a criterion a browser shows", () => {
    const t = parseTarget("example", TARGET);
    const globs = { ...t.rules, seen: t.work.evidence.recorded?.seen ?? [] };
    const unit = [{ path: "apps/web/src/__tests__/home.test.tsx" }];
    const browser = [{ path: "e2e/home.e2e.test.ts" }];
    for (const screen of [
      "apps/web/src/routes/home.tsx",
      "apps/web/src/x.css",
      "apps/web/index.html",
    ]) {
      expect(unrecorded([screen], unit, globs)).toContain("is part of what people see");
      expect(unrecorded([screen], [...unit, ...browser], globs)).toBeNull();
    }
    // A test of a screen is no screen, and the backend is seen by nobody.
    expect(unrecorded(["apps/web/src/__tests__/home.test.tsx"], unit, globs)).toBeNull();
    expect(unrecorded(["apps/api/src/routes/a.ts"], unit, globs)).toBeNull();
  });

  test("with all its classes on, a ticket goes to the narrowest that accepts it", () => {
    const raw = (TARGET.ticket_classes as object[]).map((c) => ({ ...c, enabled: true }));
    const { classes } = parseTarget("example", { ...TARGET, ticket_classes: raw });
    const rules = new Set(["authz.owner-only", "billing.webhook-once", "migrations.immutable"]);
    const classOf = (workspace: string, more = "invariants: none") => {
      const said = `workspace: ${workspace}\nacceptance: ["it works"]\n${more}\nout_of_bounds: none`;
      const got = readTicket(`\`\`\`agent\n${said}\n\`\`\``, classes, rules);
      return "spec" in got ? got.spec.ticketClass : got.gaps;
    };
    expect(classOf("apps/api")).toBe("small-backend-fix");
    expect(classOf("[apps/api, packages/db]")).toBe("small-backend-fix");
    expect(classOf("[apps/api, apps/web, packages/shared]")).toBe("full-stack");
    expect(classOf("apps/web")).toBe("screens");
    expect(classOf("[apps/api, docs]")).toBe("small-backend-fix");
    expect(classOf("[apps/web, docs]")).toBe("screens");
    expect(classOf("docs")).toBe("tests-and-docs");
    expect(classOf("[docs, e2e]")).toBe("tests-and-docs");
    expect(classOf("apps/api", "invariants: [billing.webhook-once]")).toBe("guarded");
    expect(classOf("apps/api", "invariants: none\nunlock_paths: [apps/api/src/billing/a.ts]")).toBe(
      "guarded",
    );
    expect(classOf("[apps/api, scripts]")).toBe("guarded");
    expect(classOf("docker")).toBe("operations");
    for (const along of ["docs", "e2e"]) {
      expect(classOf(`[apps/api, ${along}]`)).toBe("small-backend-fix");
      expect(classOf(`[apps/web, ${along}]`)).toBe("screens");
      expect(classOf(along)).toBe("tests-and-docs");
    }
    expect(classOf("[apps/api, apps/web, packages/shared, packages/db, scripts, docker]")).toEqual([
      expect.stringContaining("no single kind of ticket covers"),
    ]);
    expect(classOf(".githooks")).toEqual([expect.stringContaining("do not work in `.githooks`")]);
  });

  test("its classes may all be switched on, and none is then in doubt", () => {
    const classes = (TARGET.ticket_classes as object[]).map((c) => ({ ...c, enabled: true }));
    expect(parseTarget("example", { ...TARGET, ticket_classes: classes }).classes).toHaveLength(
      classes.length,
    );
  });

  test("a class and its profiles belong together", async () => {
    const target = parseTarget("example", TARGET);
    const { classes, profiles } = parseProfiles(await read("profiles.yaml"));
    const { agents } = factory as unknown as { agents: object };
    const check = (t: typeof target, c: object, rules: unknown = agents, p: object = profiles) =>
      checkClasses(t, { classes: c as typeof classes, profiles: p as typeof profiles }, rules);
    expect(() => check(target, classes)).not.toThrow();
    const on = { ...target, classes: target.classes.map((c) => ({ ...c, enabled: true })) };
    expect(() => check(on, {})).toThrow("has no profiles for the class");
    expect(() => check(target, { ...classes, other: ["p"] })).toThrow("the class other");
    expect(() => check(target, classes, agents, {})).toThrow("has no profile");
    // Found in a run, it would cost a worker for each ticket.
    expect(() => check(target, classes, {})).toThrow("claude-code");
  });
});

describe("the loop, put together", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "af-assemble-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  type Parts = Parameters<typeof assemble>[0];
  const together = (over: Partial<Parts> = {}) => {
    const db = openDb(":memory:");
    const store = new Store(db);
    const pve = new FakeCluster();
    const tracker = new FakeTracker();
    const lines: string[] = [];
    const loop = assemble({
      ...{ store, pve, forge: new FakeForge() as never, tracker: tracker as never },
      ...{ tokens: new UploadTokens(db), target: parseTarget("example", TARGET) },
      ...{ invariants: async () => new Set<string>(), toolchain: async () => WANT },
      ...{
        rebuild: async () => {},
        credential: async () => ({ name: "A", value: "assemble-credential-0123" }),
      },
      context: parseBundle(bundle(simpleLayer("Keep it simple.\n"), new Date())),
      numbers: { stopped: () => new Map() },
      ...{ agents: {}, classes: {}, profiles: {}, mirror: join(dir, "m.git"), uploads: dir },
      workers: { pool: POOL, network: workers.network, run: CFG, dispatcherCert: CERT },
      ...{ author: { name: "a", email: "a@b.c" }, tokenMinutes: 5, owner: "host" },
      transcripts: { dir: join(dir, "t"), keepDays: 1 },
      limits: {
        ...{ maxJobs: 1, maxFollowUps: 1, maxDeaths: 1, leaseMs: 60_000, ciStartMs: 1, ciMaxMs: 2 },
        proposalsPerDay: 1,
        ...{ tickMs: 5, pollMs: 5, sweepMs: 5 },
      },
      log: (m) => lines.push(m),
      proving: async () => false,
      ...over,
    });
    const turns = async (done: () => boolean) => {
      for (let i = 0; i < 400 && !done(); i++) {
        await loop.turn();
        await Bun.sleep(5);
      }
      if (!done()) throw new Error(lines.join("\n"));
    };
    return { store, pve, tracker, loop, turns };
  };

  test("starts nothing of a class that has stopped, until a person opens it again", async () => {
    const stopped = new Map([["c", ["ENG-1"]]]);
    const { store, tracker, loop, turns } = together({
      numbers: { stopped: () => stopped },
      ...{ agents: (factory as unknown as { agents: unknown }).agents, classes: { c: ["p"] } },
      profiles: {
        p: {
          ...{ kind: "subscription-oauth" as const, adapter, call: { model: "m" }, minutes: 5 },
          ...{ provider: "x", concurrency: 1, coolOffMs: 1 },
        },
      },
    });
    tracker.add("ENG-2");
    const { id } = store.enqueue({ ticket: "ENG-2", target: "t", class: "c" }) as Job;
    const claims = () => store.events(id).filter((e) => e.step === "claim").length;
    let round = 0;
    await turns(() => ++round > 20);
    expect([claims(), store.job(id)?.state]).toEqual([0, "queued"]);
    stopped.clear();
    await turns(() => claims() > 0);
    await loop.stop();
  });

  test("leaves the live proofs' workers alone while they run, and no others", async () => {
    const { store, pve, turns } = together();
    const there = () => runs(pve).map((v) => v.name);
    // One of a proof, and one of a run of ours that has ended.
    store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
    const lease = store.claim({ owner: "x", leaseMs: 60_000, limit: 1 });
    if (!lease) throw new Error("no lease");
    store.startRun(lease, "r-1", "p");
    store.step(lease, "destroy", "failed", { error: "no answer" });
    pve.add(9501, { name: "af-run-r-1" });
    pve.add(9502, { name: "af-run-proof-abc-1" });
    store.pause(PROVING, "live proofs");
    await turns(() => !there().includes("af-run-r-1"));
    expect(there()).toEqual(["af-run-proof-abc-1"]);
    store.resume(PROVING);
    await turns(() => there().length === 0);
  });

  test("leaves the quick proofs' workers alone too, which pause nothing, while their file says they run", async () => {
    let proving = true;
    // When it is read: after the workers are listed, or a set that begins between loses its own.
    let listedBefore = -1;
    const { store, pve, turns } = together({
      proving: async () => {
        listedBefore = pve.calls.filter((c) => c.includes("/cluster/resources")).length;
        return proving;
      },
    });
    const there = () => runs(pve).map((v) => v.name);
    store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
    const lease = store.claim({ owner: "x", leaseMs: 60_000, limit: 1 });
    if (!lease) throw new Error("no lease");
    store.startRun(lease, "r-1", "p");
    store.step(lease, "destroy", "failed", { error: "no answer" });
    pve.add(9501, { name: "af-run-r-1" });
    pve.add(9502, { name: "af-run-graph-abc" });
    expect(store.pauses()).toEqual([]);
    await turns(() => !there().includes("af-run-r-1"));
    expect(there()).toEqual(["af-run-graph-abc"]);
    expect(pve.calls.some((c) => c.includes("/9502") && !c.startsWith("GET"))).toBe(false);
    expect(listedBefore).toBeGreaterThan(0);
    proving = false;
    await turns(() => there().length === 0);
  });
});
