import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { type Change, guard, parseTargetRules, RULES, type TargetRules } from "../index";
import { answer, type Prctl, stopCoreDumps } from "../main";
import { CASES, selftest } from "../selftest";

const target: TargetRules = {
  guardedPaths: ["{.forgejo,.github}/**", "**/package.json"],
  testFiles: ["**/*.test.ts"],
  browserTests: ["e2e/*.test.ts"],
  languages: ["typescript"],
  migrations: ["db/migrations/*.sql"],
};
const limits = (unlockPaths: string[] = [], workspaces = ["app"]) => ({
  workspaces,
  excludedPaths: ["app/closed/**"],
  unlockPaths,
});
const change = (path: string, before: string | null, after: string | null): Change => ({
  path,
  before: before === null ? null : { mode: "100644", text: before },
  after: after === null ? null : { mode: "100644", text: after },
});
const rulesOf = async (changes: Change[], l = limits(), t = target) =>
  (await guard(changes, l, t)).map((v) => `${v.rule} ${v.path}`);

describe("the planted cases", () => {
  test("every one gets its answer", async () => {
    expect(await selftest()).toEqual([]);
    expect(CASES.length).toBeGreaterThan(250);
  });

  test.each(RULES.map((r) => [r.name]))("without the rule %s the selftest fails", async (name) => {
    const wrong = await selftest(RULES.filter((r) => r.name !== name));
    expect(wrong.length).toBeGreaterThan(0);
  });

  test("a rule that no case breaks fails it", async () => {
    const idle = { name: "idle", unlockable: true, check: () => [] };
    expect(await selftest([...RULES, idle])).toEqual(["no case breaks the rule idle"]);
  });
});

describe("unlock_paths", () => {
  const two = [change("app/package.json", "{}", "[]"), change("app/b/package.json", "{}", "[]")];

  test("opens exactly the file it names", async () => {
    expect(await rulesOf(two, limits(["app/package.json"]))).toEqual([
      "guarded app/b/package.json",
    ]);
  });

  test("is no prefix and no pattern", async () => {
    const both = ["guarded app/package.json", "guarded app/b/package.json"];
    expect(await rulesOf(two, limits(["app", "app/", "**", "app/package.jso"]))).toEqual(both);
  });

  test.each([
    ["another workspace", change("web/a.ts", null, "1;")],
    ["a path closed to the class", change("app/closed/a.ts", null, "1;")],
    ["a link", { path: "app/l", before: null, after: { mode: "120000", text: "/" } }],
    ["another repository", { path: "app/l", before: null, after: { mode: "160000", text: null } }],
  ] as [string, Change][])("opens no way to %s", async (_, c) => {
    expect((await rulesOf([c], limits([c.path]))).length).toBeGreaterThan(0);
  });

  test("the agents' settings and git's hooks stay shut, whatever the target guards", async () => {
    const own = { ...target, guardedPaths: [] };
    for (const path of ["app/.claude/settings.json", "app/.githooks/pre-push", "app/.Claude/x"]) {
      const c = change(path, "a", "b");
      expect(await rulesOf([c], limits([c.path]), own)).toEqual([`agent-setup ${path}`]);
    }
  });

  test("a migration that has run stays shut", async () => {
    const c = change("db/migrations/1.sql", "SELECT 1;", "SELECT 2;");
    expect(await rulesOf([c], limits([c.path], ["db"]))).toEqual([
      "applied-migration db/migrations/1.sql",
    ]);
  });

  test("opens a new migration that drops a table", async () => {
    const c = change("db/migrations/2.sql", null, "DROP TABLE a;");
    expect(await rulesOf([c], limits([], ["db"]))).toEqual(["unsafe-sql db/migrations/2.sql"]);
    expect(await rulesOf([c], limits([c.path], ["db"]))).toEqual([]);
  });
});

describe("what a violation says", () => {
  test("SQL: the line of the statement, behind comments and letters of two bytes", async () => {
    const text = "-- é\nCREATE TABLE b (c int);\n\n-- why\nDROP TABLE a;\n";
    const [v] = await guard([change("app/1.sql", null, text)], limits(), target);
    expect(v).toEqual({
      rule: "unsafe-sql",
      path: "app/1.sql",
      line: 5,
      what: "Drop is not one of the statements a migration may have",
    });
  });

  test("SQL: a table made in an earlier migration of the same change is new", async () => {
    const at = (n: number, text: string) => change(`db/migrations/${n}.sql`, null, text);
    const make = "CREATE TABLE a (b int);";
    const add = "ALTER TABLE a ADD COLUMN c int NOT NULL;";
    const l = limits([], ["db"]);
    expect(await rulesOf([at(2, add), at(1, make)], l)).toEqual([]);
    expect(await rulesOf([at(2, add)], l)).toEqual(["unsafe-sql db/migrations/2.sql"]);
    expect(await rulesOf([at(1, add), at(2, make)], l)).toEqual(["unsafe-sql db/migrations/1.sql"]);
  });

  test("tests: what it was, what it is now, and where", async () => {
    const before = 'test("a", () => {\n  expect(a).toBe(1);\n});\n';
    const after = 'test("a", () => {\n\n  expect(a).toBeDefined();\n});\n';
    const [v] = await guard([change("app/a.test.ts", before, after)], limits(), target);
    expect(v?.line).toBe(3);
    expect(v?.what).toBe("`expect(a).toBe(1)` changed (old line 2)");
  });

  test("tests: one that is gone, with its old line", async () => {
    const before = 'test("a", () => {\n  expect(a).toBe(1);\n});\n';
    const c = change("app/a.test.ts", before, 'test("a", () => {});\n');
    const [v] = await guard([c], limits(), target);
    expect(v?.what).toBe("`expect(a).toBe(1);` is gone (old line 2)");
  });
});

describe("the same of something related", () => {
  const t = (text: string) => `test("a", () => { ${text} });`;
  test.each([
    ["another list's length", "expect(res.length).toBe(0);", "expect([].length).toBe(0);"],
    ["a constant", "expect(res.ok).toBe(true);", "expect(true).toBe(true);"],
    ["an object's key", "expect(res).toBe(1);", "expect({ res: 1 }.res).toBe(1);"],
  ])("%s is not related", async (_, before, after) => {
    const c = change("app/a.test.ts", t(before), t(after));
    expect(await rulesOf([c])).toEqual(["weaker-test app/a.test.ts"]);
  });
});

test("a ticket of several workspaces may change each, and nothing beside them", async () => {
  const asked = {
    changes: [
      change("app/a.ts", null, "1;"),
      change("lib/b.ts", null, "2;"),
      change("web/c.ts", null, "3;"),
    ],
    limits: limits([], ["app", "lib"]),
    target,
  };
  expect(JSON.parse(await answer(JSON.stringify(asked)))).toEqual([
    { rule: "workspace", path: "web/c.ts", what: "is outside app, lib" },
  ]);
});

describe("the target's languages, through the whole guard", () => {
  const weakened = change(
    "app/__tests__/a.test.ts",
    'test("a", () => { expect(a).toBe(1); });\n',
    'test("a", () => { a; });\n',
  );
  const ask = (languages: unknown) =>
    answer(
      JSON.stringify({ changes: [weakened], limits: limits(), target: { ...target, languages } }),
    );

  test("a test in a language the target names is judged", async () => {
    const found = JSON.parse(await ask(["typescript"])) as { rule: string }[];
    expect(found.map((f) => f.rule)).toEqual(["weaker-test"]);
  });

  test("left out, the process refuses: the default belongs to the config reader", async () => {
    await expect(ask(undefined)).rejects.toThrow("target.languages is missing");
    await expect(answer(JSON.stringify({ changes: [weakened], limits: limits() }))).rejects.toThrow(
      "no target",
    );
  });

  test("anything but a list of known languages is refused, never read as one", async () => {
    await expect(ask("typescript")).rejects.toThrow("must be a list");
    await expect(ask(["cobol"])).rejects.toThrow('"cobol" has no provider');
  });
});

test("as a process it answers in JSON what it was asked in JSON", async () => {
  const asked = { changes: [change("web/a.ts", null, "1;")], limits: limits(), target };
  expect(JSON.parse(await answer(JSON.stringify(asked)))).toEqual([
    { rule: "workspace", path: "web/a.ts", what: "is outside app" },
  ]);
});

describe("as a process on Linux, the guard", () => {
  const MAIN = Bun.resolveSync("../main", import.meta.dir);
  const linux = process.platform === "linux";
  // In a process of its own: the flag would outlive the test in this one.
  const probe = (...libs: string[]) => {
    const r = Bun.spawnSync([
      process.execPath,
      "-e",
      `const { stopCoreDumps } = await import(${JSON.stringify(MAIN)});
       console.log(JSON.stringify(stopCoreDumps(${JSON.stringify(libs)})));`,
    ]);
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
    return JSON.parse(r.stdout.toString());
  };

  test("turns its core dumps off, and says why when it cannot", () => {
    // Off Linux there is nothing to turn off, so this process may ask too.
    if (!linux) return expect([stopCoreDumps(), probe("libc.so.6")]).toEqual([null, null]);
    expect(probe("libc.so.6")).toBeNull();
    // The first that loads is used; none loading names each.
    expect(probe("libnothere.so.0", "libc.so.6")).toBeNull();
    expect(probe("libnothere.so.0", "libgone.so.1")).toMatch(
      /^libnothere\.so\.0: .+; libgone\.so\.1: /,
    );
  });

  test("asks prctl to stop dumps, takes the first library that loads, and lets go of it", () => {
    const asked: number[][] = [];
    let closed = 0;
    const lib = (dumpable: number): Prctl => ({
      symbols: {
        prctl: (option, ...rest) => {
          asked.push([option, ...rest]);
          return option === 3 ? dumpable : 0;
        },
      },
      close: () => closed++,
    });
    const open = (dumpable: number) => (name: string) => {
      if (name === "gone.so") throw new Error("not found");
      return lib(dumpable);
    };
    expect(stopCoreDumps(["gone.so", "c.so"], open(0), "linux")).toBeNull();
    // PR_SET_DUMPABLE to 0, then PR_GET_DUMPABLE; the library is let go of.
    expect([asked, closed]).toEqual([
      [
        [4, 0, 0, 0, 0],
        [3, 0, 0, 0, 0],
      ],
      1,
    ]);
    expect(stopCoreDumps(["c.so"], open(1), "linux")).toBe(
      "prctl answered 0, and the process is still dumpable (1)",
    );
    expect(closed).toBe(2);
    expect(stopCoreDumps(["gone.so", "gone.so"], open(0), "linux")).toBe(
      "gone.so: not found; gone.so: not found; set AF_GUARD_LIBC for the dispatcher to this host's C library",
    );
    expect(stopCoreDumps(["c.so"], open(1), "darwin")).toBeNull();
  });

  test("says what is likely when prctl refuses, and a prctl that throws is a reason too", () => {
    let closed = 0;
    const refusing = (): Prctl => ({
      symbols: { prctl: (option) => (option === 3 ? 1 : -1) },
      close: () => closed++,
    });
    expect(stopCoreDumps(["c.so"], refusing, "linux")).toBe(
      "prctl answered -1 (a seccomp filter or container policy may forbid it), and the process is still dumpable (1)",
    );
    const throwing = (): Prctl => ({
      symbols: {
        prctl: () => {
          throw new Error("boom");
        },
      },
      close: () => closed++,
    });
    // Thrown, it would end the guard as a change it cannot read.
    expect(stopCoreDumps(["c.so"], throwing, "linux")).toBe("c.so: prctl threw: boom");
    expect(closed).toBe(2);
  });

  test("asked to check, ends well without reading what it is asked", () => {
    // How the dispatcher asks as it starts; off Linux there is nothing to turn off.
    const r = Bun.spawnSync([process.execPath, MAIN, "--check"], { stdin: "ignore" });
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
  });

  // A process that is not dumpable has the files in its /proc folder owned by root (not the
  // folder), which a root test cannot tell apart. Forge CI runs as a user, so it runs there.
  test.skipIf(!linux || process.getuid?.() === 0)("is not dumpable while it works", async () => {
    const p = Bun.spawn([process.execPath, MAIN], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let owner = -1;
      for (let i = 0; i < 100 && owner !== 0; i++) {
        await Bun.sleep(50);
        owner = (await stat(`/proc/${p.pid}/status`)).uid;
      }
      expect(owner).toBe(0);
    } finally {
      p.kill();
    }
  });

  test.skipIf(!linux)("that cannot turn them off refuses to start, and says why last", async () => {
    const p = Bun.spawn([process.execPath, MAIN], {
      env: { PATH: process.env.PATH, AF_GUARD_LIBC: "libnothere.so.0" },
      stdin: new TextEncoder().encode("{}"),
      stderr: "pipe",
    });
    const [err, code] = await Promise.all([p.stderr.text(), p.exited]);
    expect(code).toBe(2);
    const last = err.trim().split("\n").at(-1);
    expect(last).toStartWith("the guard could not turn its core dumps off: libnothere.so.0: ");
    // What a person does about it.
    expect(last).toEndWith("; set AF_GUARD_LIBC for the dispatcher to this host's C library");
  });
});

describe("a browser test", () => {
  const E = "e2e/a.test.ts";
  test("may be added by a ticket of any workspace, and nothing beside it", async () => {
    expect(await rulesOf([change(E, null, "1;")])).toEqual([]);
    expect(await rulesOf([change("e2e/harness.ts", null, "1;")])).toEqual([
      "workspace e2e/harness.ts",
    ]);
  });

  test("that is there keeps what it checks", async () => {
    const is = 'test("a", () => expect(1).toBe(1));\n';
    expect(await rulesOf([change(E, is, null)])).toEqual([`deleted-test ${E}`]);
    expect(await rulesOf([change(E, is, is.replace("test(", "test.skip("))])).toEqual([
      `weaker-test ${E}`,
    ]);
  });
});

describe("input that makes no sense", () => {
  test("a file named twice, or one that is nowhere, throws", async () => {
    const c = change("app/a.ts", "1", "2");
    await expect(guard([c, c], limits(), target)).rejects.toThrow("name a file twice");
    const nowhere = change("app/a.ts", null, null);
    await expect(guard([nowhere], limits(), target)).rejects.toThrow("neither");
  });
});

describe("the target's rules", () => {
  const raw = {
    ...{ guarded_paths: ["a/**"], test_files: ["b"] },
    ...{ browser_tests: ["d/*.ts"], migrations: ["c/*.sql"] },
  };

  test("are read by name", () => {
    expect(parseTargetRules(raw)).toEqual({
      guardedPaths: ["a/**"],
      testFiles: ["b"],
      browserTests: ["d/*.ts"],
      migrations: ["c/*.sql"],
      images: [],
      languages: ["typescript"],
    });
  });

  test("a target may have no browser tests, and has to say so", () => {
    expect(parseTargetRules({ ...raw, browser_tests: [] }).browserTests).toEqual([]);
    const { browser_tests: _, ...silent } = raw;
    expect(() => parseTargetRules(silent)).toThrow("guard.browser_tests");
  });

  test.each([
    ["nothing at all", undefined, "guard.guarded_paths"],
    ["a list that is missing", { ...raw, test_files: undefined }, "guard.test_files"],
    ["an empty list", { ...raw, migrations: [] }, "guard.migrations"],
    ["a path from the root", { ...raw, migrations: ["/a"] }, "guard.migrations"],
    ["a turned-around pattern", { ...raw, migrations: ["!a"] }, "guard.migrations"],
    ["a folder", { ...raw, migrations: ["a/"] }, "guard.migrations"],
    ["a key nobody reads", { ...raw, guardedPaths: ["a"] }, "guard.guardedPaths"],
    ["a part that is a dot", { ...raw, migrations: ["./a"] }, "guard.migrations"],
    ["two dots", { ...raw, migrations: ["a/../b"] }, "guard.migrations"],
    ["an empty part", { ...raw, migrations: ["a//b"] }, "guard.migrations"],
    ["a brace left open", { ...raw, migrations: ["{a,b"] }, "guard.migrations"],
    ["braces in braces", { ...raw, migrations: ["{a,{b,c}}"] }, "guard.migrations"],
    ["a bracket left open", { ...raw, migrations: ["[a"] }, "guard.migrations"],
    ["two patterns in one", { ...raw, migrations: ["a,b"] }, "guard.migrations"],
    ["a space", { ...raw, migrations: ["a b"] }, "guard.migrations"],
    ["a number", { ...raw, migrations: [1] }, "guard.migrations"],
  ])("%s is refused", (_, bad, key) => {
    expect(() => parseTargetRules(bad)).toThrow(key);
  });

  test("the first target's own file locks only what the factory needs, and leaves the checks open", async () => {
    const text = await Bun.file(
      `${import.meta.dir}/../../../../config/targets/example.yaml`,
    ).text();
    const t = parseTargetRules((Bun.YAML.parse(text) as { guard: unknown }).guard);
    const guarded = [
      ".githooks/pre-push",
      ".claude/settings.json",
      "apps/web/.claude/settings.json",
      ".cursor/rules.md",
      "apps/api/.env",
      ".env.production",
    ];
    // A developer changes these for a ticket; the pull request is labelled for them instead.
    const checks = [
      ".forgejo/workflows/ci.yml",
      "package.json",
      "bun.lock",
      "apps/api/tsconfig.json",
      "apps/web/vite.config.ts",
      "scripts/run-tests.sh",
      "scripts/regex-audit-ledger.json",
      "scripts/guide-ui-sync-allowlist.json",
      "apps/web/CLAUDE.md",
      "AGENTS.md",
      "packages/db/src/test-helpers/cleanup.ts",
      "packages/db/src/migrations/meta/_journal.json",
    ];
    const open = ["apps/api/src/app.ts", "packages/db/src/queries/a.ts"];
    const at = async (path: string) =>
      (await guard([change(path, "1;", "2;")], limits(), t)).map((v) => v.rule);
    for (const path of guarded)
      expect([path, await at(path)]).toEqual([path, expect.arrayContaining(["guarded"])]);
    for (const path of [...open, ...checks])
      expect([path, await at(path)]).toEqual([path, ["workspace"]]);
    const gone = async (path: string) =>
      (await guard([change(path, "1;", null)], limits(), t)).map((v) => v.rule);
    for (const path of [
      "apps/api/src/__tests__/a.test.ts",
      "e2e/accessibility-harness.ts",
      "apps/web/src/a.test.tsx",
    ])
      expect([path, await gone(path)]).toEqual([path, ["workspace", "deleted-test"]]);
    // A browser's test is not of one workspace, and has to stay all the same.
    expect(await gone("e2e/a.e2e.test.ts")).toEqual(["deleted-test"]);
  });
});

test("the paths a class leaves out are its own: what goes along beside is not shut by its name", async () => {
  const asked = (path: string, beside: string[]) => ({
    changes: [change(path, null, "1;")],
    limits: { ...limits([], ["app", "docs"]), excludedPaths: ["**/*billing*"], beside },
    target,
  });
  const said = async (path: string, beside: string[]) =>
    JSON.parse(await answer(JSON.stringify(asked(path, beside))));
  expect(await said("docs/guide/settings-billing.html", ["docs"])).toEqual([]);
  expect(await said("app/billing.ts", ["docs"])).toMatchObject([{ rule: "excluded" }]);
  expect(await said("docs/guide/settings-billing.html", [])).toMatchObject([{ rule: "excluded" }]);
});

test("a ticket that names no workspace may change nothing, and says so", async () => {
  const asked = { changes: [change("app/a.ts", null, "1;")], limits: limits([], []), target };
  expect(JSON.parse(await answer(JSON.stringify(asked)))).toEqual([
    {
      rule: "workspace",
      path: "app/a.ts",
      what: "is outside every workspace: the ticket names none",
    },
  ]);
});

describe("images where the target keeps them", () => {
  const withImages: TargetRules = { ...target, images: ["app/guide/_captures/*.png"] };
  const binary = (path: string, image: boolean): Change => ({
    path,
    before: { mode: "100644", text: null, ...(image ? { image: true } : {}) },
    after: { mode: "100644", text: null, ...(image ? { image: true } : {}) },
  });

  test("a retaken capture that is a whole PNG is not refused as no text", async () => {
    const shot = binary("app/guide/_captures/tabs.png", true);
    expect(await rulesOf([shot], limits(), withImages)).toEqual([]);
    expect(await rulesOf([{ ...shot, before: null }], limits(), withImages)).toEqual([]);
  });

  test("anything there that is not one, or one anywhere else, still is", async () => {
    const fake = binary("app/guide/_captures/tabs.png", false);
    expect(await rulesOf([fake], limits(), withImages)).toEqual([
      "unreadable app/guide/_captures/tabs.png",
    ]);
    const elsewhere = binary("app/assets/tabs.png", true);
    expect(await rulesOf([elsewhere], limits(), withImages)).toEqual([
      "unreadable app/assets/tabs.png",
    ]);
    expect(await rulesOf([binary("app/guide/_captures/tabs.png", true)])).toEqual([
      "unreadable app/guide/_captures/tabs.png",
    ]);
  });

  test("the target's images are read from its config, and none when it names none", () => {
    const raw = {
      ...{ guarded_paths: ["a/**"], test_files: ["b/*.ts"], browser_tests: [] },
      migrations: ["c/*.sql"],
    };
    expect(parseTargetRules(raw).images).toEqual([]);
    expect(parseTargetRules({ ...raw, images: ["d/_captures/*.png"] }).images).toEqual([
      "d/_captures/*.png",
    ]);
    expect(() => parseTargetRules({ ...raw, images: ["/d"] })).toThrow("guard.images");
  });
});
