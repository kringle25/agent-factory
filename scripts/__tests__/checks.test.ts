/** Every check, run as CI runs it: over a repo that is right, and over one that is not. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { printed } from "../../infra/__tests__/fake-node";
import { main as audit } from "../check-audit-canary";
import { main as breaks } from "../check-breaks";
import { main as coverage } from "../check-coverage";
import { main as docs } from "../check-docs";
import { main as emDash } from "../check-em-dash";
import { main as live } from "../check-live-proofs";
import { main as parity } from "../check-quality-parity";
import { main as secrets } from "../check-secrets";
import { main as shell } from "../check-shell";
import { main as registered } from "../check-tests-registered";
import { QUALITY_CHECKS, main as quality } from "../quality-checks";

const REPO = new URL("../../", import.meta.url).pathname;
const before = process.cwd();
let repo: string;
beforeEach(async () => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "af-checks-")));
  process.chdir(repo);
  await $`git init -q -b main && git config user.name a && git config user.email a@example.com`;
});
afterEach(() => {
  process.chdir(before);
  rmSync(repo, { recursive: true, force: true });
});
const commit = () => $`git add -A && git commit -q -m x`;
const run = (main: (argv: string[]) => Promise<number>, ...argv: string[]) =>
  printed(() => main(argv));

test.each([
  ["audit", audit],
  ["coverage", coverage],
  ["docs", docs],
  ["em-dash", emDash],
  ["parity", parity],
  ["secrets", secrets],
  ["shell", shell],
  ["tests-registered", registered],
  ["quality", quality],
])("the selftest of %s finds that it can still fail", async (_, main) => {
  process.chdir(REPO);
  expect(await run(main, "--selftest")).toMatchObject({
    ...{ code: 0, out: expect.stringContaining("selftest ok") },
  });
});

test("an em-dash is found in what is committed and in what will be", async () => {
  expect((await run(emDash)).err).toContain("refusing to report a pass");
  await Bun.write("a.md", "fine\n");
  await commit();
  expect((await run(emDash)).code).toBe(0);
  await Bun.write("a.md", `one\ntwo ${String.fromCharCode(0x2014)} three\n`);
  expect(await run(emDash)).toMatchObject({ code: 1, err: expect.stringContaining("a.md:2") });
  // Not staged yet, so a commit would not have it.
  expect((await run(emDash, "--staged")).code).toBe(0);
  await $`git add a.md`;
  expect((await run(emDash, "--staged")).code).toBe(1);
});

test("a secret is found in a file, and in a commit that took it out again", async () => {
  expect((await run(secrets)).err).toContain("refusing to report a pass");
  await Bun.write("a.ts", "const x = 1;\n");
  await commit();
  expect((await run(secrets, "--history")).err).toContain("origin/main is not available");
  await $`git update-ref refs/remotes/origin/main HEAD`;
  await Bun.write("b.bin", new Uint8Array([0, 1]));
  // In two parts, or this file would have one.
  await Bun.write("a.ts", `const key = "${"AKIA"}${"Q3EGRZ7T2WXNPL5V"}";\n`);
  await commit();
  expect(await run(secrets)).toMatchObject({ code: 1, err: expect.stringContaining("a.ts:1") });
  await Bun.write("a.ts", "const x = 1;\n");
  await commit();
  expect((await run(secrets)).code).toBe(0);
  expect(await run(secrets, "--history")).toMatchObject({
    ...{ code: 1, err: expect.stringContaining("possible secret in history") },
  });
  await $`git checkout -q --orphan other && git commit -q -m y`;
  expect((await run(secrets, "--history")).err).toContain("no merge base");
});

test("from the pre-push hook, exactly the commits the push sends are read", async () => {
  const empty = `${repo}-empty.git`;
  const full = `${repo}-full.git`;
  const pushing = async (remote: string, ...branches: string[]) => {
    const lines = [];
    for (const b of branches)
      lines.push(
        `refs/heads/${b} ${(await $`git rev-parse ${b}`.text()).trim()} refs/heads/${b} ${"0".repeat(40)}`,
      );
    process.env.AF_PUSH_REMOTE = remote;
    process.env.AF_PUSH_REFS = lines.join("\n");
    return run(secrets, "--history");
  };
  try {
    await $`git init -q --bare ${empty} && git init -q --bare ${full}`;
    // A first commit's lines must be read whatever the person's git config says.
    await $`git config log.showRoot false`;
    // In two parts, or this file would have one.
    await Bun.write("a.ts", `const key = "${"AKIA"}${"Q3EGRZ7T2WXNPL5V"}";\n`);
    await commit();
    await Bun.write("a.ts", "const x = 1;\n");
    await commit();
    await $`git checkout -q --orphan clean && git commit -q -m clean`;
    // The first push to an empty repository: main is read even though HEAD is clean.
    expect(await pushing(empty, "main")).toMatchObject({
      ...{ code: 1, err: expect.stringContaining("possible secret in history") },
    });
    expect(await pushing(empty, "clean")).toMatchObject({
      ...{ code: 0, out: expect.stringContaining("0 found in 1 commits that this push sends to") },
    });
    // A stale origin/main from another remote leaves nothing out: the remote is asked.
    await $`git update-ref refs/remotes/origin/main main`;
    expect((await pushing(empty, "clean", "main")).code).toBe(1);
    // What the remote already has is not read again.
    await $`git push -q ${full} main`;
    await $`git checkout -q main && git commit -q --allow-empty -m next`;
    expect(await pushing(full, "main")).toMatchObject({
      ...{ code: 0, out: expect.stringContaining("0 found in 1 commits") },
    });
    // A push that only deletes sends nothing.
    process.env.AF_PUSH_REFS = `(delete) ${"0".repeat(40)} refs/heads/old ${"1".repeat(40)}`;
    expect((await run(secrets, "--history")).out).toContain("sends no commits");
    // A remote that does not answer is a refusal, with git's own reason.
    expect(await pushing(`${repo}-missing.git`, "main")).toMatchObject({
      ...{ code: 1, err: expect.stringContaining("git ls-remote") },
    });
  } finally {
    delete process.env.AF_PUSH_REMOTE;
    delete process.env.AF_PUSH_REFS;
    rmSync(empty, { recursive: true, force: true });
    rmSync(full, { recursive: true, force: true });
  }
});

test("a shell script is checked wherever it is, whatever its name", async () => {
  expect((await run(shell)).err).toContain("refusing to report a pass");
  await Bun.write("bin/tool", '#!/bin/sh\necho "$1"\n');
  expect((await run(shell)).out).toBe("check-shell: 1 scripts are clean");
  await Bun.write("bin/tool", "#!/bin/sh\necho $1\n");
  expect(await run(shell)).toMatchObject({ code: 1, err: expect.stringContaining("SC2086") });
  await Bun.write("bin/tool", '#!/bin/sh\necho "$1"\n');
  await Bun.write("lib.sh", "# shellcheck shell=sh\necho $1\n");
  expect(await run(shell)).toMatchObject({ code: 1, err: expect.stringContaining("lib.sh") });
});

test("the docs of this repo are whole, and a package without its own is not", async () => {
  process.chdir(REPO);
  expect((await run(docs)).code).toBe(0);
  process.chdir(repo);
  for (const f of ["AGENTS.md", "CLAUDE.md", "docs/adr"])
    cpSync(`${REPO}${f}`, f, { recursive: true });
  expect((await run(docs)).code).toBe(0);
  mkdirSync("packages/a", { recursive: true });
  expect((await run(docs)).err).toContain("packages/a/AGENTS.md");
});

test("CI runs what the list says, and a job that does not is found", async () => {
  process.chdir(REPO);
  expect(await run(parity)).toMatchObject({ code: 0, err: "" });
  process.chdir(repo);
  for (const f of [
    "package.json",
    "knip.json",
    ".githooks",
    ".forgejo",
    ".github",
    "scripts",
    "packages",
  ])
    cpSync(`${REPO}${f}`, f, { recursive: true });
  expect(await run(parity)).toMatchObject({ code: 0, err: "" });
  const ci = await Bun.file(".forgejo/workflows/ci.yml").text();
  for (const [is, instead, job] of [
    ["run: bun run check:coverage", "run: true", "test"],
    ["breaks, host, security,", "breaks, security,", "gate"],
    [` && [ "$HOST" = "success" ]`, "", "gate"],
  ] as const) {
    expect(ci).toContain(is);
    await Bun.write(
      ".forgejo/workflows/ci.yml",
      ci.replace(is, () => instead),
    );
    expect(await run(parity)).toMatchObject({
      code: 1,
      err: expect.stringContaining(`parity: ${job}`),
    });
  }
});

/** A report of bun's, for files with that many lines of ten run. */
const lcov = (hit: Record<string, number>) =>
  Object.entries(hit)
    .map(([f, n]) => `SF:${f}\nLF:10\nLH:${n}\nend_of_record\n`)
    .join("");

test("every source file counts, wherever it is, but none that runs only for real", async () => {
  expect((await run(coverage)).err).toContain("lcov.info missing");
  await Bun.write(".gitignore", "coverage/\n");
  await Bun.write("coverage/lcov.info", "");
  expect((await run(coverage, "--stamp")).code).toBe(0);
  expect(await Bun.file("coverage/lcov.info").exists()).toBeFalse();
  const measured = async (hit: Record<string, number>) => {
    await run(coverage, "--stamp");
    await Bun.write("coverage/lcov.info", lcov(hit));
    return run(coverage);
  };
  expect((await measured({})).err).toContain("no source files found");
  for (const f of [
    "new/a.ts",
    "infra/live/b.ts",
    "x/__tests__/c.ts",
    "x/__fixtures__/d.ts",
    "new/e_spec.ts",
  ])
    await Bun.write(f, "export const a = 1;\n");
  expect((await measured({ "new/a.ts": 7 })).err).toBe("new/a.ts: 70.0% lines (floor 80%)");
  expect((await measured({})).err).toBe("new/a.ts: no test loads this file (0%)");
  expect(await measured({ "new/a.ts": 8 })).toMatchObject({ code: 0, err: "" });
  await Bun.write("new/f.mjs", "export const a = 1;\n");
  expect((await measured({ "new/a.ts": 8 })).err).toBe("new/f.mjs: no test loads this file (0%)");
  await Bun.write("config/b.yaml", "a: 1\n");
  expect((await run(coverage)).err).toContain(": config/b.yaml changed since the run");
});

test("a test file that runs no test is found", async () => {
  expect((await run(registered)).err).toContain("junit.xml missing");
  await Bun.write(".gitignore", "coverage/\n");
  const reported = async (...files: string[]) => {
    await run(coverage, "--stamp");
    const suites = files.map((f) => `  <testsuite name="${f}" file="${f}" tests="1"></testsuite>`);
    await Bun.write("coverage/junit.xml", `<testsuites>\n${suites.join("\n")}\n</testsuites>`);
    return run(registered);
  };
  expect((await reported()).err).toContain("no test files found");
  for (const f of ["a.test.ts", "b.test.ts"]) await Bun.write(f, "");
  expect((await reported("a.test.ts", "b.test.ts")).code).toBe(0);
  expect(await reported("a.test.ts")).toMatchObject({ code: 1, err: "runs no tests: b.test.ts" });
  await Bun.write("c.test.ts", "");
  expect((await run(registered)).err).toContain("does not match the current sources");
});

/** A `bun` first on PATH that answers so, for the checks that start it. */
async function withBun(script: string, act: () => Promise<void>) {
  const path = process.env.PATH;
  await Bun.write("bin/bun", `#!/bin/sh\n${script}\n`);
  await $`chmod +x bin/bun`;
  process.env.PATH = `${repo}/bin:${path}`;
  try {
    await act();
  } finally {
    process.env.PATH = path;
  }
}

test("a registry that answers with no advisory fails the audit", () =>
  // The check runs it in a copy of the fixture, with the repo's .npmrc.
  withBun(
    'grep -q none .npmrc && exit 0; printf "lodash@4.17.20\\n  high: x\\n"; exit 1',
    async () => {
      await Bun.write(".npmrc", "none\n");
      expect((await run(audit)).err).toContain("the registry serves no advisories");
      await Bun.write(".npmrc", "some\n");
      expect((await run(audit)).code).toBe(0);
    },
  ));

test("only the daily run fails for live proofs that do not hold", async () => {
  let is = () => Response.json({ holds: true });
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => is() });
  const url = `http://127.0.0.1:${server.port}/proofs`;
  expect(await printed(() => live(true, url))).toMatchObject({
    code: 0,
    out: 'check-live-proofs: they hold: {"holds":true}',
  });
  // A page of something in between is no answer.
  is = () => new Response("sign in");
  expect((await printed(() => live(true, url))).code).toBe(1);
  is = () => new Response("not codex", { status: 503 });
  expect(await printed(() => live(true, url))).toMatchObject({
    code: 1,
    err: "check-live-proofs: 503 not codex",
  });
  expect(await printed(() => live(false, url))).toMatchObject({
    code: 0,
    err: "::warning::check-live-proofs: 503 not codex",
  });
  // A dispatcher that is gone shows too.
  await server.stop(true);
  const gone = await printed(() => live(true, url));
  expect([gone.code, gone.err]).toEqual([1, expect.stringContaining("no answer from")]);
});

test("every check of the list is run, and each that fails is named and counted", () =>
  withBun('case "$*" in "run lint"|*check-docs.ts) exit 3;; esac', async () => {
    const { code, out, err } = await run(quality);
    expect(code).toBe(2);
    expect(err).toBe("FAIL: lint\nFAIL: docs");
    expect(out.match(/^\n== /gm)).toHaveLength(QUALITY_CHECKS.length);
    expect(out).toEndWith("QC failures: 2");
  }));

test("a commit is refused for what is staged, not for what is on disk", async () => {
  for (const f of ["biome.json", "tsconfig.json", "scripts", ".githooks"])
    cpSync(`${REPO}${f}`, f, { recursive: true });
  symlinkSync(`${REPO}node_modules`, "node_modules");
  await Bun.write(".gitignore", "node_modules\n");
  await commit();
  await $`git config core.hooksPath .githooks`;
  const tryCommit = () => $`git commit -q -m y`.quiet().nothrow();
  await Bun.write("a.ts", "var a = 1;;\n");
  await $`git add a.ts`;
  await Bun.write("a.ts", "export const a = 1;\n");
  expect((await tryCommit()).exitCode).not.toBe(0);
  await $`git add a.ts`;
  await Bun.write("a.ts", "var a = 1;;\n");
  const good = await tryCommit();
  expect(`${good.exitCode}${good.exitCode ? good.stderr : ""}`).toBe("0");
  // The benchmark's results alone: Biome has nothing to say to them.
  await Bun.write("config/benchmark/results.json", "{}\n");
  await $`git add config`;
  expect((await tryCommit()).exitCode).toBe(0);
});

test("a guard that can go unnoticed is found", async () => {
  await Bun.write("packages/a/node_modules/dep/index.js", "export const least = 18;\n");
  await Bun.write(".gitignore", "node_modules/\n");
  await Bun.write(
    "packages/a/a.ts",
    'import { least } from "dep";\nexport const may = (age: number) => age >= least;\n',
  );
  const of = (body: string) =>
    `import { expect, test } from "bun:test";\nimport { may } from "./a";\ntest("a child stays out", () => { ${body} });\n`;
  await Bun.write("packages/a/a.test.ts", of("expect([may(17), may(18)]).toEqual([false, true])"));
  await Bun.write("packages/a/blind.test.ts", of("expect(may(20)).toBe(true)"));
  await Bun.write("packages/a/red.test.ts", of("expect(may(20)).toBe(false)"));
  const one = {
    ...{ what: "a child gets in", file: "packages/a/a.ts", from: "age >= least", to: "true" },
    ...{ test: "./packages/a/a.test.ts", by: "a child stays out" },
  };
  // One after the other, so that they share a copy.
  const told = (...all: (typeof one)[]) => printed(() => breaks(all, 1));
  expect(await told(one)).toMatchObject({
    ...{ code: 0, err: "", out: expect.stringContaining("notices each of 1 breaks") },
  });
  for (const [change, why] of [
    [
      { test: "./packages/a/blind.test.ts" },
      'a child gets in: "a child stays out" does not notice',
    ],
    [{ test: "./packages/a/red.test.ts" }, '"a child stays out" fails without any break'],
    [{ from: "age > least" }, "packages/a/a.ts has its code 0 times, not once"],
    [{ from: "least" }, "packages/a/a.ts has its code 2 times, not once"],
    [{ file: "packages/a/gone.ts" }, "packages/a/gone.ts has its code 0 times"],
    [{ to: "= ;" }, '"a child stays out" was not run'],
    [{ by: "an adult gets in" }, '"an adult gets in" fails without any break'],
  ] as const) {
    const r = await told({ ...one, ...change });
    expect([r.code, r.err]).toEqual([1, expect.stringContaining(why)]);
  }
  expect((await told()).err).toContain("there is nothing to break");
  // A break only Linux can notice is left to CI elsewhere, and held to it on Linux.
  const linux = { ...one, test: "./packages/a/blind.test.ts", linuxOnly: true as const };
  expect(await printed(() => breaks([one, linux], 1, false, "darwin"))).toMatchObject({
    ...{ code: 0, out: expect.stringContaining("of 1 breaks (1 that only Linux can notice") },
  });
  expect((await printed(() => breaks([linux], 1, false, "linux"))).err).toContain(
    "does not notice",
  );
  // Whether the code is there is told without a test: this one would fail.
  const fits = (from: string) =>
    printed(() => breaks([{ ...one, from, test: "./packages/a/red.test.ts" }], 1, true));
  expect(await fits(one.from)).toMatchObject({ code: 0, out: expect.stringContaining("is there") });
  expect(await fits("age > least")).toMatchObject({
    ...{ code: 1, err: expect.stringContaining("has its code 0 times, not once") },
  });
  const gone = { ...one, test: "./packages/a/gone.test.ts" };
  expect((await printed(() => breaks([gone], 1, true))).err).toContain("there is no ./packages");
  // A flag with a slip in it must not run them all.
  const slip = await $`bun ${REPO}scripts/check-breaks.ts --fit`.quiet().nothrow();
  expect([slip.exitCode, slip.stderr.toString()]).toEqual([2, expect.stringContaining("usage")]);
  // One that only passes after another says nothing about the guard.
  await Bun.write(
    "packages/a/after.test.ts",
    'import { expect, test } from "bun:test";\nlet is = 0;\ntest("first", () => void is++);\ntest("second", () => expect(is).toBe(1));\n',
  );
  const after = { ...one, test: "./packages/a/after.test.ts", by: "second" };
  expect((await told(after)).err).toContain('"second" fails without any break');
  // What goes wrong with the copies does not hide what was found.
  const blind = { ...one, test: "./packages/a/blind.test.ts" };
  const both = await told(blind, { ...one, to: Symbol("x") as unknown as string });
  expect([both.code, both.err]).toEqual([1, expect.stringContaining("does not notice")]);
  expect(both.err).toContain("TypeError");
  // Only copies are broken, and a break is gone again before the next one.
  expect(await Bun.file("packages/a/a.ts").text()).toContain("age >= least");
  const twice = await told(one, { ...one, what: "again" });
  expect([twice.code, twice.out.match(/^noticed in/gm)?.length]).toEqual([0, 2]);
}, 60_000);
