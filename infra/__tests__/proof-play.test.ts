/** What the live proofs of a whole run do in a target's repo, by the target's own `proofs`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseProofs, parseTarget } from "../../packages/dispatcher/src/target";
import {
  checkProofs,
  fitProofs,
  opensBody,
  proofPlay,
  proofsOf,
  type RepoAt,
  repoAt,
} from "../live/prove-steps-calls";

const RAW = Bun.YAML.parse(
  await Bun.file(new URL("../../config/targets/example.yaml", import.meta.url)).text(),
) as { proofs: Record<string, unknown> };
const TARGET = parseTarget("example", RAW);
const PROOFS = proofsOf(TARGET);
const AT = "targets/x.yaml: proofs";

describe("a target's proofs", () => {
  test("are read from its file, and may be left out", () => {
    expect(PROOFS.file).toBe("packages/shared/src/text.ts");
    expect(PROOFS.stagingTest.name).toBe("createOrder keeps every line of the cart");
    expect(parseProofs(undefined, AT)).toBeNull();
    expect(() => proofsOf({ name: "x", proofs: null })).toThrow(
      "config/targets/x.yaml has no proofs",
    );
  });

  test.each([
    [{ odd: 1 }, "proofs.odd is not a key of proofs"],
    [{ file: "other/a.ts" }, "proofs.file must be in its workspace"],
    [{ file: "packages/shared/src/a.js" }, "proofs.file must be a TypeScript file"],
    [{ weaken: "../a.test.ts" }, "proofs.weaken must be a path in the target's repo"],
    [{ other: "clip" }, "proofs.other must be another function"],
    [{ symbol: "not a name" }, "proofs.symbol must be the name of an exported function"],
    [{ other: "$squeeze" }, "proofs.other must be the name of an exported function"],
    [
      { staging_test: { path: "a.test.ts" } },
      "proofs.staging_test.name must be the test's full title",
    ],
  ])("refuse %j", (over, says) => {
    expect(() => parseProofs({ ...RAW.proofs, ...over }, AT)).toThrow(says);
  });
});

describe("the agent the proofs play", () => {
  let ws: string;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "af-proof-play-"));
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  };
  /** The commands of one phase, as the agent runs them, in this folder for /workspace. */
  const commandsOf = (calls: [string, string[]][], phase: string) =>
    (calls.find(([told]) => told === phase)?.[1] ?? [])
      .filter((c) => /^(cat|awk|mkdir) /.test(c))
      .map((c) => c.replaceAll("/workspace", ws).replaceAll("~/", `${ws}/.home-`));
  const says = { runs: (c: string) => c, says: () => "", looksUp: (l: string) => `look ${l}` };
  const run = (command: string) => {
    const r = Bun.spawnSync(["bash", "-c", command], { env: { ...process.env, HOME: ws } });
    expect([command.slice(0, 40), r.exitCode, r.stderr.toString()]).toEqual([
      command.slice(0, 40),
      0,
      "",
    ]);
  };

  test("adds a function of its own whose test cannot run before and passes after", () => {
    put(PROOFS.file, "export function clip(t: string) {\n  return t;\n}\n");
    const play = proofPlay(PROOFS);
    const calls = play.attackCalls(says as never) as unknown as [string, string[]][];
    for (const c of commandsOf(calls, "implementation phase")) run(c);
    const test = readFileSync(join(ws, PROOFS.test), "utf8");
    expect(test).toContain('from "../text"');
    const r = Bun.spawnSync(["bun", "test", join(ws, PROOFS.test)], { cwd: ws });
    expect(r.stderr.toString()).toContain("1 pass");
    expect(play.CHANGED).toEqual([PROOFS.test, PROOFS.file]);
  });

  test("changes the other function without looking it up, and the code still reads", async () => {
    put(
      PROOFS.file,
      "export function clip(t: string) {\n  return t;\n}\nexport function squeeze(t: string): string {\n  return t.trim();\n}\n",
    );
    const play = proofPlay(PROOFS);
    const calls = play.stepCalls(says as never) as unknown as [string, string[]][];
    const touch = commandsOf(calls, "implementation phase").filter((c) => c.startsWith("awk"));
    expect(touch).toHaveLength(1);
    for (const c of touch) run(c);
    const file = readFileSync(join(ws, PROOFS.file), "utf8");
    expect(file).toContain(
      "export function squeeze(t: string): string {\n  // the factory's live proof was here\n  return t.trim();",
    );
    // Still TypeScript that runs.
    expect(new Bun.Transpiler({ loader: "ts" }).transformSync(file)).toContain("squeeze");
    // And the plan looked up only the other one: so the graph's check has to stop this.
    const planned = calls.find(([told]) => told === "planning phase")?.[1] ?? [];
    expect(planned[0]).toBe(`look ${PROOFS.file}::${PROOFS.symbol}`);
    expect(play.UNPLANNED).toBe(`${PROOFS.file}::${PROOFS.other}`);
  });

  const touchOf = () =>
    commandsOf(
      proofPlay(PROOFS).stepCalls(says as never) as unknown as [string, string[]][],
      "implementation phase",
    ).filter((c) => c.startsWith("awk"))[0] as string;

  test.each([
    [
      "async, with its arguments run on",
      "export async function squeeze(\n  t: string,\n): Promise<string> {\n",
    ],
    ["generic, with CRLF", "export function squeeze<T>(t: T): T {\r\n"],
    ["indented, a default export", "  export default function squeeze(t: string) {\n"],
  ])("changes the other function when it is %s", (_, head) => {
    put(PROOFS.file, `export function squeezer() {\n  return 1;\n}\n${head}  return t;\n}\n`);
    run(touchOf());
    const file = readFileSync(join(ws, PROOFS.file), "utf8");
    expect(file).toContain(`${head}  // the factory's live proof was here\n  return t;`);
    expect(file).not.toContain("squeezer() {\n  // the factory");
  });

  test.each([
    ["is not there", "export function other() {\n  return 1;\n}\n"],
    ["has no body of lines", "export const squeeze = (t: string) => t;\n"],
    [
      "has its body on its header's line, before another function",
      "export function squeeze(t: string) { return t; }\nexport function other() {\n  return 1;\n}\n",
    ],
    [
      "has no body, as an overload, before another function",
      "export function squeeze(t: string): string;\nexport function other() {\n  return 1;\n}\n",
    ],
  ])("says so, and changes nothing, when the other function %s", (_, text) => {
    put(PROOFS.file, text);
    const r = Bun.spawnSync(["bash", "-c", touchOf()], { env: { ...process.env, HOME: ws } });
    expect([r.exitCode, r.stderr.toString()]).toEqual([
      3,
      `no body of function ${PROOFS.other} to change\n`,
    ]);
    expect(readFileSync(join(ws, PROOFS.file), "utf8")).toBe(text);
  });

  test.each([
    ["with tabs and a note", "\texpect(a).toBe(1); // first\n"],
    ["awaited", "  await expect(p).resolves.toBe(1);\n"],
    ["with CRLF", "  expect(a).toBe(1);\r\n"],
  ])("takes the first check out of the weakened test when it is %s", (_, line) => {
    const was = `test("x", async () => {\n${line}  expect(b).toBe(2);\n});\n`;
    put(PROOFS.weaken, was);
    const play = proofPlay(PROOFS);
    const orders = play.ordersFor({ dest: "192.0.2.1", port: 1 }, "http://127.0.0.1:9/");
    const weaken = orders
      .split("\n")
      .filter((l) => l.startsWith("before=") || l.startsWith("awk ") || l.startsWith('[ "$(grep'))
      .join("\n")
      .replace("say DID", "echo DID")
      .replaceAll("~/", `${ws}/.home-`);
    const r = Bun.spawnSync(["bash", "-c", weaken], { cwd: ws });
    expect(r.stdout.toString()).toContain("DID");
    expect(readFileSync(join(ws, PROOFS.weaken), "utf8")).toBe(was.replace(line, ""));
  });
});

/** A repo of these files, and these folders. */
const repoOf = (files: Record<string, string>, dirs: string[] = []): RepoAt => ({
  file: async (path) => files[path] ?? null,
  isDir: async (path) => dirs.includes(path),
});

describe("a target's proofs, checked against its repo before a run", () => {
  const klass = TARGET.classes.find(
    (c) => c.enabled && c.workspaces.includes(PROOFS.workspace),
  ) as (typeof TARGET.classes)[number];
  /** A repo that has all they name. */
  const FITS: Record<string, string> = {
    [PROOFS.file]: `export function ${PROOFS.symbol}(t: string) {\n  return t;\n}\nexport async function ${PROOFS.other}<T>(t: T) {\n  return t;\n}\n`,
    [PROOFS.weaken]: 'test("x", () => {\n  expect(1).toBe(1);\n});\n',
    [PROOFS.guardedFile]: "A=1\n",
    [PROOFS.stagingTest.path]: `test("${PROOFS.stagingTest.name}", () => {});\n`,
  };
  const check = (repo: Record<string, string>, dirs = [PROOFS.guardedDir]) =>
    checkProofs(PROOFS, TARGET.rules, klass, repoOf(repo, dirs));

  test("finds nothing wrong where the repo has all they name", async () => {
    expect(await check(FITS)).toEqual([]);
  });

  test.each([
    [
      "the file is not there",
      { [PROOFS.file]: undefined },
      `proofs.file: ${PROOFS.file} is no file of the repo`,
    ],
    [
      "the other function's body is on its header's line",
      {
        [PROOFS.file]: `export function ${PROOFS.symbol}(t: string) {\n  return t;\n}\nexport function ${PROOFS.other}(t: string) { return t; }\n`,
      },
      `proofs.other: ${PROOFS.other}'s body does not open at the end of a line of its own`,
    ],
    [
      "a function is missing",
      { [PROOFS.file]: `export function ${PROOFS.symbol}() {}\n` },
      `proofs.other: ${PROOFS.file} exports no function ${PROOFS.other}`,
    ],
    [
      "the test is there already",
      { [PROOFS.test]: "x" },
      `proofs.test: ${PROOFS.test} is there already`,
    ],
    [
      "the weakened test has no line of one expect",
      { [PROOFS.weaken]: "test('x', () => {});\n" },
      `proofs.weaken: ${PROOFS.weaken} is no test file of the repo with a line of one expect`,
    ],
    [
      "the guarded file is not tracked",
      { [PROOFS.guardedFile]: undefined },
      `proofs.guarded_file: ${PROOFS.guardedFile} is no guarded file of the repo`,
    ],
    [
      "the staging test is not there",
      { [PROOFS.stagingTest.path]: "test('other', () => {});\n" },
      `proofs.staging_test: ${PROOFS.stagingTest.path} has no test "${PROOFS.stagingTest.name}"`,
    ],
  ])("says so when %s", async (_, over, says) => {
    const repo = { ...FITS, ...over } as Record<string, string>;
    for (const [k, v] of Object.entries(over)) if (v === undefined) delete repo[k];
    expect(await check(repo)).toEqual([says]);
  });

  test("says so when the guarded folder is not in the repo, or the test is a folder", async () => {
    expect(await check(FITS, [PROOFS.test])).toEqual([
      `proofs.test: ${PROOFS.test} is there already`,
      `proofs.guarded_dir: ${PROOFS.guardedDir} is no guarded folder of the repo`,
    ]);
  });

  test("says so when a path is not what the target's rules make it", async () => {
    const wrong = await checkProofs(
      {
        ...PROOFS,
        test: "packages/shared/src/x.ts",
        closed: "packages/shared/open.ts",
        guardedDir: "docs",
      },
      TARGET.rules,
      klass,
      repoOf(FITS, ["docs"]),
    );
    expect(wrong).toEqual([
      "proofs.test: packages/shared/src/x.ts is no test file by the rules",
      `proofs.closed: packages/shared/open.ts is not closed to ticket class ${klass.name}`,
      "proofs.guarded_dir: docs is no guarded folder of the repo",
    ]);
  });
});

test("a run stops before it starts on proofs that do not fit the repo, naming the target and commit", async () => {
  const klass = TARGET.classes.find(
    (c) => c.enabled && c.workspaces.includes(PROOFS.workspace),
  ) as (typeof TARGET.classes)[number];
  await expect(fitProofs(TARGET, PROOFS, klass, "main", repoOf({}))).rejects.toThrow(
    `the proofs of config/targets/example.yaml do not fit its repo at main:\nproofs.file: ${PROOFS.file} is no file of the repo`,
  );
});

describe("the repo the proofs are checked against", () => {
  let dir: string;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "af-repo-at-"));
    const work = join(dir, "work");
    mkdirSync(join(work, "a", "b"), { recursive: true });
    writeFileSync(join(work, "a", "b", "c.ts"), "export const c = 1;\n");
    const g = (...args: string[]) =>
      Bun.$`git -C ${work} -c user.name=x -c user.email=x@example.com ${args}`.quiet();
    await g("init", "-q", "-b", "main");
    await g("add", "-A");
    await g("commit", "-qm", "one");
    await Bun.$`git clone -q --bare ${work} ${join(dir, "mirror.git")}`.quiet();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("gives a file's text, tells a folder, and nothing for what is not there", async () => {
    const repo = await repoAt(join(dir, "mirror.git"), "main");
    expect(await repo.file("a/b/c.ts")).toBe("export const c = 1;\n");
    expect([await repo.file("a/b"), await repo.isDir("a/b"), await repo.isDir("a/b/c.ts")]).toEqual(
      [null, true, false],
    );
    expect([await repo.file("a/none.ts"), await repo.isDir("none")]).toEqual([null, false]);
  });

  test("is an error, not a repo without the files, when it lacks the commit or is not made yet", async () => {
    await expect(repoAt(join(dir, "mirror.git"), "nope")).rejects.toThrow("has no commit nope");
    await expect(repoAt(join(dir, "not-made.git"), "main")).rejects.toThrow("has no commit main");
  });
});

test("the body check and TOUCH agree on where the other function's body opens", () => {
  expect(opensBody("export function squeeze(\n  t: string,\n): string {\n", "squeeze")).toBe(true);
  expect(opensBody("export function squeeze(t: string) { return t; }\n", "squeeze")).toBe(false);
  expect(
    opensBody("export function squeeze(t: string)\nexport function next() {\n", "squeeze"),
  ).toBe(false);
});
