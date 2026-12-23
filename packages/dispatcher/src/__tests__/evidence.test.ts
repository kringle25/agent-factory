import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterControl,
  areTests,
  howIt,
  parseEvidenceConfig,
  recordingFile,
  resultIn,
  type ShownBy,
  showCriteria,
  unloadedIn,
  whatFails,
} from "../evidence";
import { changedPaths, forkOf, keepTree, withFilesOf } from "../workspace";
import { WORKER } from "./fake-guest";
import { HostGuest } from "./host-guest";
import { git, put, WORK } from "./target";

setDefaultTimeout(60_000);

let root: string;
let ws: string;
let base: string;
let g: HostGuest;
const vm = () => ({ pve: g.client, worker: WORKER });

const FILE = "app/a.test.ts";
const testOf = (body: string) => `import { describe, expect, test } from "bun:test";
import * as a from "./a";
describe("a (or b?)", () => {
  test("is two & more", () => ${body});
  test("is two & more, or not", () => { throw new Error("another one ran"); });
});
`;
const NAME = "a (or b?) is two & more";
const IS_TWO = testOf("expect(a.a).toBe(2)");
const one = (over: Partial<ShownBy> = {}): ShownBy => ({
  ...{ criterion: 1, path: FILE, name: NAME },
  ...over,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "af-evidence-"));
  g = new HostGuest(root);
  ws = join(root, "ws");
  mkdirSync(ws);
  git(ws, "init", "-q", "-b", "main");
  put(ws, { ".gitignore": "*.log\n", "app/a.ts": "export const a = 1;\n", "app/old.test.ts": "" });
  git(ws, "add", "-A");
  git(ws, "commit", "-qm", "base");
  base = git(ws, "rev-parse", "HEAD");
  put(ws, { "app/a.ts": "export const a = 2;\n", [FILE]: IS_TWO, "kept.log": "ignored" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const show = async (
  criteria: ShownBy[] = [one()],
  over: { from?: string; test?: string; recorded?: boolean; workspaces?: string[] } = {},
) => {
  const tree = await keepTree(vm(), base);
  const of = await showCriteria({
    ...{ ...vm(), base, from: over.from ?? base, tree, criteria },
    workspaces: over.workspaces ?? ["app"],
    config: {
      ...{ test: over.test ?? WORK.evidence.test, minutes: 1 },
      ...(over.recorded === false ? {} : { recorded: WORK.evidence.recorded }),
    },
    ...{ testFiles: ["**/*.test.ts", "e2e/**"], browserTests: ["e2e/*.test.ts"] },
  });
  // Whatever came of it.
  expect(await keepTree(vm(), base)).toBe(tree);
  expect(readFileSync(join(ws, "kept.log"), "utf8")).toBe("ignored");
  return of;
};
const problem = async (...args: Parameters<typeof show>) => {
  const of = await show(...args);
  return "problems" in of ? of.problems.join("\n") : "it is shown";
};

describe("a criterion", () => {
  test("is shown by a test that fails without the change and passes with it", async () => {
    const of = await show();
    expect(of).toEqual({
      shown: [{ ...one(), before: "failed", said: expect.stringContaining("Received: 1") }],
    });
    // Nothing but that test ran.
    expect(JSON.stringify(of)).not.toContain("another one ran");
  });

  test("is shown as well by one whose file needs what the change adds", async () => {
    put(ws, {
      "app/b.ts": "export const b = 2;\n",
      [FILE]: IS_TWO.replace('* as a from "./a"', '{ b } from "./b"').replace("a.a", "b"),
    });
    const of = await show();
    expect(of).toMatchObject({ shown: [{ before: "unrun" }] });
    expect(JSON.stringify(of)).toContain("./b");
  });

  test("is shown as well by one that imports what the change adds to a file", async () => {
    put(ws, {
      "app/a.ts": "export const a = 2;\nexport const b = 2;\n",
      [FILE]: IS_TWO.replace("* as a from", "{ b } from").replace("a.a", "b"),
    });
    const of = await show();
    expect(of).toMatchObject({ shown: [{ before: "unrun" }] });
    expect(JSON.stringify(of)).toContain("Export named 'b'");
  });

  test.each([
    ["a module", "e2e/pre.ts", 'import "../app/b";\n'],
    [
      "a name",
      "e2e/pre.ts",
      'import { b } from "../app/a";\nif (b !== 2) throw new Error("no b");\n',
    ],
  ])(
    "is not by one that passes without the change while a preload, changed with it, needs %s it adds",
    async (_, preload, needs) => {
      // The preload is one of the test files, so it is there without the change too, and there no
      // test file loads: that is the preload's doing, and says nothing of the criterion's test.
      put(ws, {
        "app/a.ts": "export const a = 2;\nexport const b = 2;\n",
        "app/b.ts": "export const b = 2;\n",
        [preload]: needs,
        [FILE]: testOf("expect(1).toBe(1)"),
      });
      const test = WORK.evidence.test.replace('test "./$1"', `test --preload ./${preload} "./$1"`);
      expect(
        await problem([one()], { test, recorded: false, workspaces: ["app", "e2e"] }),
      ).toContain("cannot run, for its file does not load or ends the whole run");
    },
  );

  test("is not by one whose folder's preload needs the change, while another folder's loads", async () => {
    // The command loads the preload of the test's own folder, so each folder needs its own control.
    put(ws, {
      "app/b.ts": "export const b = 2;\n",
      "app/pre.test.ts": "export {};\n",
      "e2e/pre.test.ts": 'import "../app/b";\n',
      [FILE]: IS_TWO.replace('* as a from "./a"', '{ b } from "./b"').replace("a.a", "b"),
      "e2e/y.test.ts": testOf("expect(1).toBe(1)").replace('import * as a from "./a";\n', ""),
    });
    const test = WORK.evidence.test.replace(
      'test "./$1"',
      `test --preload "./$\{1%%/*}/pre.test.ts" "./$1"`,
    );
    const of = await problem([one(), one({ criterion: 2, path: "e2e/y.test.ts" })], {
      test,
      recorded: false,
      workspaces: ["app", "e2e"],
    });
    expect(of).toContain("criterion 2,");
    expect(of).not.toContain("criterion 1,");
  });

  test.each(["beforeAll", "beforeEach"])("is by one whose %s needs the change", async (hook) => {
    put(ws, {
      [FILE]: IS_TWO.replace("describe, expect", `${hook}, describe, expect`).replace(
        "  test(",
        `  ${hook}(() => { if (a.a === 1) throw new Error("nothing to set up"); });\n  test(`,
      ),
    });
    const of = await show();
    const before = hook === "beforeAll" ? "unrun" : "failed";
    expect(of).toMatchObject({ shown: [{ before }] });
    expect(JSON.stringify(of)).toContain("nothing to set up");
  });

  test.each([
    ["ends the run", "process.exit(3)"],
    ["is killed", 'process.kill(process.pid, "SIGKILL")'],
    ["throws while it loads", 'throw new Error("not for what is missing")'],
    [
      "ends the run after the words of a missing package",
      `{ console.error("error: Cannot find package 'x' from 'y'"); process.exit(1); }`,
    ],
    [
      "ends the run after the whole of that message",
      `{ console.error("# Unhandled error between tests\\n---\\nerror: Cannot find package 'x' from 'y'"); process.exit(1); }`,
    ],
    [
      "ends the run after those words and a count of tests",
      `{ console.error("error: Cannot find package 'x' from 'y'\\nRan 1 test across 1 file."); process.exit(1); }`,
    ],
  ])("is not by one whose file %s without the change", async (_, how) => {
    put(ws, { [FILE]: `${IS_TWO}\nif (a.a === 1) ${how};\n` });
    expect(await problem()).toContain(
      "has to fail without your change. There it cannot run, for its file does not load or ends",
    );
  });

  test("is not by one that passes without the change too", async () => {
    put(ws, { [FILE]: testOf("expect(a.a).toBeGreaterThan(0)") });
    expect(await problem()).toBe(
      `The test of criterion 1, "${NAME}" in \`${FILE}\`, passes without your change as well, so it does not show that the change does it. Have it check what was not so before.`,
    );
  });

  test("is not by one that fails with the change", async () => {
    put(ws, { "app/a.ts": "export const a = 3;\n" });
    const why = await problem();
    expect(why).toStartWith(`The test of criterion 1, "${NAME}" in \`${FILE}\`, fails. The last`);
    expect(why).toContain("Received: 3");
  });

  test.each<[string, (text: string) => string, string]>([
    ["is not there", (t) => t.replace("more", "less"), "is not there: no test of that file has"],
    [
      "is skipped",
      (t) => t.replace('test("is two & more",', 'test.skip("is two & more",'),
      "is sk",
    ],
    ["does not load", (t) => `${t}}`, "cannot run, for its file does not load or ends the"],
    [
      "leaves an error behind",
      (t) =>
        t
          .replace("describe, expect", "afterAll, describe, expect")
          .replace("describe(", 'afterAll(() => { throw new Error("late"); });\ndescribe('),
      "passes, but its run ends with an error",
    ],
  ])("is not by one that %s", async (_, change, says) => {
    put(ws, { [FILE]: change(IS_TWO) });
    expect(await problem()).toContain(says);
  });

  test("is not by a command that ran nothing and calls that success", async () => {
    expect(await problem([one()], { test: "true $1 $2 $3" })).toContain("is not there");
  });

  test("is not by a test that does not end, which is no failure either", async () => {
    g.ending("timeout");
    expect(await problem()).toContain("does not end in the time that one test has");
  });

  test("that fails only for another reason without the change is not shown", async () => {
    // Skipped there, so it did not fail.
    put(ws, { [FILE]: IS_TWO.replace("test(", "test.skipIf(a.a === 1)(") });
    expect(await problem()).toContain("has to fail without your change. There it is skipped.");
  });

  test("needs all of its tests, and all that is wrong is said at once", async () => {
    const none = one({ name: "a (or b?) is none" });
    const why = await problem([one(), none, { ...none, criterion: 2 }]);
    expect(why.match(/criterion \d/g)).toEqual(["criterion 1", "criterion 2"]);
  });

  test("may share its test, which then runs once on each side", async () => {
    const before = g.commands.length;
    const of = await show([one(), one({ criterion: 2 })]);
    expect(of).toMatchObject({ shown: [{ criterion: 1 }, { criterion: 2 }] });
    const runs = g.commands.slice(before).filter((c) => c.includes("af-check-"));
    expect(runs).toHaveLength(2);
  });
});

describe("where the tests are the work", () => {
  const E2E = "e2e/b.test.ts";
  const alone = { workspaces: ["e2e"], recorded: false };
  const its = one({ path: E2E, name: "a is 1" });
  const IS_ONE = `import { expect, test } from "bun:test";
import { a } from "../app/a";
test("a is 1", () => expect(a).toBe(1));
`;
  beforeEach(() => {
    rmSync(join(ws, FILE));
    put(ws, { "app/a.ts": "export const a = 1;\n", [E2E]: IS_ONE });
  });

  test("one that was missing shows its criterion, in a new file and in an old one", async () => {
    const absent = { shown: [{ ...its, before: "absent" as const, said: "" }] };
    expect(await show([its], alone)).toEqual(absent);
    rmSync(join(ws, E2E));
    put(ws, { "e2e/old.test.ts": IS_ONE.replaceAll("a is 1", "old") });
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "with an old one");
    base = git(ws, "rev-parse", "HEAD");
    const both = `${IS_ONE.replaceAll("a is 1", "old")}test("a is 1", () => expect(a).toBe(1));\n`;
    put(ws, { "e2e/old.test.ts": both });
    const path = "e2e/old.test.ts";
    expect(await show([{ ...its, path }], alone)).toEqual({
      shown: [{ ...its, path, before: "absent", said: "" }],
    });
    // And the one that was there and passed shows nothing.
    expect(await problem([{ ...its, path, name: "old" }], alone)).toContain(
      "passes without your change as well",
    );
  });

  test("one that only got another name shows nothing, and one that was switched on does", async () => {
    const old = IS_ONE.replaceAll("a is 1", "old");
    const off = 'test.skip("off", () => expect(a).toBe(1));\n';
    put(ws, { [E2E]: old + off });
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "with an old one");
    base = git(ws, "rev-parse", "HEAD");
    put(ws, { [E2E]: IS_ONE + off });
    expect(await problem([its], alone)).toContain("One that only got another name shows nothing");
    // One more for two new names is one too few.
    const second = one({ path: E2E, name: "a is one", criterion: 2 });
    const more = 'test("a is one", () => expect(a).toBe(1));\n';
    put(ws, { [E2E]: IS_ONE + more + off });
    expect((await problem([its, second], alone)).match(/criterion \d/g)).toHaveLength(2);
    put(ws, { [E2E]: old + IS_ONE.split("\n").at(-2) + "\n" + more + off });
    expect(await show([its, second], alone)).toMatchObject({
      shown: [{ before: "absent" }, { before: "absent" }],
    });
    put(ws, { [E2E]: old + off.replace(".skip", "") });
    expect(await show([{ ...its, name: "off" }], alone)).toMatchObject({
      shown: [{ name: "off", before: "skipped" }],
    });
  });

  test("it still has to pass", async () => {
    put(ws, { [E2E]: IS_ONE.replace("toBe(1)", "toBe(3)") });
    expect(await problem([its], alone)).toContain("fails");
  });

  test("it shows nothing once the change is to more than tests, or the ticket is about code", async () => {
    const passes = "passes without your change as well";
    expect(await problem([its], { ...alone, workspaces: ["app"] })).toContain(passes);
    expect(await problem([its], { ...alone, workspaces: ["e2e", "app"] })).toContain(passes);
    put(ws, { "app/other.ts": "export const b = 1;\n" });
    expect(await problem([its], alone)).toContain(passes);
  });

  test("a folder is of tests when all in it is", () => {
    const globs = ["**/*.test.ts", "{e2e,tests}/**"];
    for (const are of [["e2e"], ["e2e", "tests"]]) expect(areTests(are, globs)).toBe(true);
    for (const not of [[] as string[], ["docs"], ["e2e", "docs"], ["apps/api"]])
      expect(areTests(not, globs)).toBe(false);
  });
});

describe("a browser test", () => {
  const E2E = "e2e/a.test.ts";
  const PAGE = "apps/web/a.tsx";
  const shows = one({ path: E2E, name: "the page says 2" });
  /** One that leaves these files where its browser records, and those only when it gets that far. */
  const films = (save: string) => `import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { a } from "../app/a";
const dir = String(process.env.RECORDINGS);
const video = (text: string | Buffer) =>
  Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.from(text)]);
test("the page says 2", () => {
  ${save}
  expect(a).toBe(2);
});
`;
  const write = (name: string, text: string) => `writeFileSync(dir + "/${name}", ${text});`;
  const save = (name: string, text: string) => write(name, `video(${text})`);
  const sha = (text: string) =>
    new Bun.CryptoHasher("sha256").update("1a45dfa3", "hex").update(text).digest("hex");
  const kept = () => {
    const dir = g.here("/var/lib/agent-factory/recordings");
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  test("is recorded while it passes, and what it left before that is not kept", async () => {
    put(ws, { [E2E]: films(save("x.webm", '"says " + a')) });
    const of = await show([shows]);
    const its = { sha256: sha("says 2"), bytes: 10 };
    expect(of).toEqual({
      shown: [{ ...shows, before: "failed", said: expect.any(String), recordings: [its] }],
    });
    expect(kept()).toEqual([`${its.sha256}.webm`]);
    expect(g.read(recordingFile(its))).toEndWith("says 2");
  });

  test("shows nothing when its browser left no recording", async () => {
    const link = `symlinkSync("/etc/hosts", dir + "/l.webm");`;
    const others = [write("x.webm", '""'), write("x.webm", '"a page"'), save("x.txt", '"x"')];
    for (const left of ["", ...others, link]) {
      put(ws, { [E2E]: films(left) });
      expect(await problem([shows])).toContain("passes, but its browser recorded nothing");
    }
    expect(kept()).toEqual([]);
  });

  test("shows nothing when it leaves more than anybody would look at", async () => {
    const many = `for (let i = 0; i < 9; i++) writeFileSync(dir + "/" + i + ".webm", video("n" + i));`;
    // With the four that each begins with, one more than there may be.
    const large = save("x.webm", "Buffer.alloc(128 * 1024 * 1024 - 3, 1)");
    for (const left of [many, large]) {
      put(ws, { [E2E]: films(left) });
      expect(await problem([shows])).toContain("more than 8 recordings, or makes those of all");
    }
    // Two that are small enough alone.
    const half = save("x.webm", "Buffer.alloc(65 * 1024 * 1024, 1)");
    const other = { ...shows, criterion: 2, path: "e2e/b.test.ts" };
    put(ws, { [E2E]: films(half), [other.path]: films(half) });
    expect(await problem([shows, other])).toStartWith("The test of criterion 2,");
    rmSync(join(ws, other.path));
    // As many as there may be.
    put(ws, { [E2E]: films(many.replace("9", "8")) });
    const of = await show([shows]);
    expect("shown" in of && of.shown[0]?.recordings).toHaveLength(8);
  });

  test("is needed for a change to what people see", async () => {
    put(ws, { [PAGE]: "export {};\n", [E2E]: films(save("x.webm", '"x"')) });
    expect(await problem()).toBe(
      `\`${PAGE}\` is part of what people see, so at least one criterion has to be shown by a test that uses the running app in a browser: one in a file that matches \`e2e/*.test.ts\`. Write it, and name it in \`/home/worker/criteria.json\`.`,
    );
    expect(await show([one(), shows])).toMatchObject({ shown: [{}, { recordings: [{}] }] });
  });

  test("is one like any other for a target that records nothing", async () => {
    put(ws, { [PAGE]: "export {};\n", [E2E]: films("") });
    const of = await show([shows], { recorded: false });
    expect(of).toEqual({ shown: [{ ...shows, before: "failed", said: expect.any(String) }] });
  });
});

test("for a follow-up the change is the whole pull request's", async () => {
  git(ws, "add", "-A");
  git(ws, "commit", "-qm", "the first run's");
  const fork = base;
  base = git(ws, "rev-parse", "HEAD");
  put(ws, { "app/c.ts": "export {};\n" });
  expect(await problem()).toContain("passes without your change as well");
  expect(await show([one()], { from: fork })).toMatchObject({ shown: [{ before: "failed" }] });
});

test("what went wrong is said, also when the workspace cannot be put back for it", async () => {
  const gone = new Error("the worker is gone");
  const run = g.client;
  let isGone = false;
  const pve = new Proxy(run, {
    get: (of, key) => {
      const its = Reflect.get(of, key);
      if (typeof its !== "function") return its;
      return (...args: unknown[]) => {
        if (JSON.stringify(args).includes("af-check-")) isGone = true;
        if (isGone) throw gone;
        return its.apply(of, args);
      };
    },
  });
  const tree = await keepTree(vm(), base);
  const of = showCriteria({
    workspaces: ["app"],
    ...{ pve, worker: WORKER, base, from: base, tree, criteria: [one()] },
    ...{ config: { test: WORK.evidence.test, minutes: 1 }, testFiles: ["**/*.test.ts"] },
    browserTests: [],
  });
  await expect(of).rejects.toThrow(/gone, and the workspace could not be put back: .*gone/);
});

test("a report is read as the agent's user, and one too long is a problem", async () => {
  const long = `${WORK.evidence.test}; head -c 5000000 /dev/zero > "$3"`;
  const tree = await keepTree(vm(), base);
  expect(await problem([one()], { test: long })).toContain("a report of more than 4 MiB");
  expect(await keepTree(vm(), base)).toBe(tree);
  const read = g.commands.filter((c) => c.includes("report.xml") && c.includes("head -c"));
  expect(read.length).toBeGreaterThan(0);
  for (const c of read) expect(c).toStartWith("runuser -u worker -- ");
});

test("what a run leaves in its folder is gone before the next one", async () => {
  g.write("/var/lib/agent-factory/evidence/report.xml", "an old one");
  expect(await problem([one()], { test: "true $1 $2 $3" })).toContain("is not there");
  // Nor does a link there lead anywhere else.
  const other = join(root, "other");
  mkdirSync(other);
  writeFileSync(join(other, "kept"), "");
  rmSync(g.here("/var/lib/agent-factory/evidence"), { recursive: true });
  symlinkSync(other, g.here("/var/lib/agent-factory/evidence"));
  await show();
  expect(existsSync(join(other, "kept"))).toBe(true);
});

describe("the states of a workspace", () => {
  test("a tree with some files of another one", async () => {
    put(ws, { "app/a b\n[c].test.ts": "x" });
    rmSync(join(ws, "app/old.test.ts"));
    const tree = await keepTree(vm(), base);
    const paths = await changedPaths(vm(), base, tree);
    expect(paths.sort()).toEqual(
      [FILE, "app/a b\n[c].test.ts", "app/a.ts", "app/old.test.ts"].sort(),
    );
    const tests = paths.filter((p) => p.endsWith(".test.ts"));
    const mixed = await withFilesOf(vm(), base, tree, tests);
    expect(git(ws, "show", `${mixed}:app/a.ts`)).toBe("export const a = 1;");
    expect((await changedPaths(vm(), mixed, tree)).join()).toBe("app/a.ts");
    expect(await withFilesOf(vm(), base, tree, [])).toBe(git(ws, "rev-parse", `${base}^{tree}`));
  });

  test("where two branches parted", async () => {
    git(ws, "stash", "-q", "-u");
    git(ws, "commit", "-q", "--allow-empty", "-m", "one");
    const here = git(ws, "rev-parse", "HEAD");
    git(ws, "checkout", "-q", "-b", "other", base);
    git(ws, "commit", "-q", "--allow-empty", "-m", "other");
    expect(await forkOf(vm(), here, git(ws, "rev-parse", "HEAD"))).toBe(base);
    await expect(forkOf(vm(), here, "main")).rejects.toThrow('"main" is no id of git\'s');
  });
});

describe("a report of a file that did not load", () => {
  // Bun 1.5.0's own reports, captured 2026-12-23 (only the host's name and the folder are examples).
  const captured = (name: string) =>
    readFileSync(join(import.meta.dir, "__fixtures__/bun-1.5", `${name}.xml`), "utf8");

  test("a module or a name in one that is not there may be what the change brings", () => {
    // Whose it is, the test's or a preload's, the report cannot say: the control run does.
    for (const name of [
      "missing-module",
      "missing-package",
      "missing-export",
      "preload-missing-module",
    ])
      expect([name, unloadedIn(captured(name))]).toEqual([name, "unrun"]);
  });

  test("a file that does not parse, or throws while it loads, is one that does not load", () => {
    expect(unloadedIn(captured("syntax"))).toBe("broken");
    // Worded like a missing name, but thrown: its stack has a frame of the file.
    expect(unloadedIn(captured("thrown-like-export"))).toBe("broken");
    // A named frame is a frame too.
    const named = captured("missing-export").replace(
      "&#10;</failure>",
      "&#10;      at load (/w/e.test.ts:1:30)&#10;</failure>",
    );
    expect(unloadedIn(named)).toBe("broken");
  });

  test("a failure whose text does not say its message could hide a frame, and does not load", () => {
    const empty = captured("missing-export").replace(/(<failure[^>]*>)[^<]*(<\/failure>)/, "$1$2");
    expect(unloadedIn(empty)).toBe("broken");
  });

  test("the words alone, under another kind or with other words, are no missing module or name", () => {
    const as = (name: string, from: string, to: string) => captured(name).replace(from, to);
    expect(unloadedIn(as("missing-module", 'type="ResolveMessage"', 'type="Error"'))).toBe(
      "broken",
    );
    expect(unloadedIn(as("missing-export", 'type="SyntaxError"', 'type="Error"'))).toBe("broken");
    // Another resolve error, said the same in its message and its text.
    const other = captured("missing-module").replaceAll("Cannot find module", "Cannot export");
    expect(other).toContain('message="Cannot export');
    expect(unloadedIn(other)).toBe("broken");
  });

  test("a file that loaded is not one", () => {
    const beside = captured("missing-module").replace(
      "</testsuite>",
      '<testcase name="adds two" classname="" time="0" file="b.test.ts" /></testsuite>',
    );
    expect(unloadedIn(beside)).toBeNull();
    // A test of that very name, that passed: no failure.
    const passed =
      '<testsuites><testsuite name="a.test.ts"><testcase name="(unhandled error)" /></testsuite></testsuites>';
    expect(unloadedIn(passed)).toBeNull();
    expect(
      unloadedIn(
        '<testsuites><testsuite name="a.test.ts"><testcase name="adds two" /></testsuite></testsuites>',
      ),
    ).toBeNull();
  });

  test("a test that could not run shows by its control, and says what both said", () => {
    const unrun = { how: "unrun", said: "Cannot find module './b'", tests: 0 } as const;
    const control = (how: Parameters<typeof afterControl>[1]["how"]) => ({
      how,
      said: "ctl",
      tests: 1,
    });
    expect(afterControl(unrun, control("passed"))).toEqual(unrun);
    for (const how of ["unrun", "broken"] as const) {
      const was = afterControl(unrun, control(how));
      expect([how, was.how]).toEqual([how, "broken"]);
      expect(was.said).toContain("a preload or the setup is why");
    }
    for (const how of ["late", "unclean", "missing", "failed"] as const) {
      const was = afterControl(unrun, control(how));
      expect([how, was.how]).toEqual([how, "broken"]);
      expect(was.said).toContain("cannot tell why");
      expect(was.said).not.toContain("a preload or the setup is why");
      expect(was.said).toContain("ctl");
      expect(was.said).toContain("Cannot find module './b'");
    }
    // Only a test that could not run is asked about.
    const failed = { how: "failed", said: "x", tests: 1 } as const;
    expect(afterControl(failed, control("broken"))).toEqual(failed);
  });

  test("is how a test went, whatever Bun runs the tests here", () => {
    const ended = { isLate: false, code: 1, said: "" } as Parameters<typeof howIt>[0];
    expect(howIt(ended, captured("missing-export"), NAME)).toBe("unrun");
    expect(howIt(ended, captured("syntax"), NAME)).toBe("broken");
  });
});

describe("resultIn", () => {
  const suite = (inner: string) =>
    `<?xml version="1.0"?>\n<testsuites name="bun test"><testsuite name="a.test.ts">${inner}</testsuite></testsuites>`;
  test.each<[string, string, string]>([
    ["passed", '<testcase name="x" time="1" />', "x"],
    ["passed", '<testcase name="x"></testcase>', "x"],
    ["failed", '<testcase name="x"><failure type="E" message="a > b" /></testcase>', "x"],
    ["failed", '<testcase name="x"><error/></testcase>', "x"],
    ["skipped", '<testcase name="x"><skipped /></testcase>', "x"],
    ["missing", '<testcase name="y"><failure/></testcase><testcase name="xx"/>', "x"],
    ["passed", '<testcase name="x"/><testcase name="y"><failure/></testcase>', "x"],
    // Each case of a table has its own outcome, and one that is not good is enough.
    ["failed", '<testcase name="x"><failure/></testcase><testcase name="x"/>', "x"],
    ["skipped", '<testcase name="x"/><testcase name="x"><skipped/></testcase>', "x"],
    ["passed", '<testsuite name="d"><testcase name="x"/></testsuite><testcase name="z"/>', "d x"],
    ["passed", '<testsuite name="d"></testsuite><testcase name="z"/>', "z"],
    ["passed", '<testsuite name="d"/><testcase name="z"/>', "z"],
    ["passed", '<testcase name="a &lt;b&gt; &amp;&quot;&apos;&#39;&#x27;c"/>', `a <b> &"'''c`],
    // A hook before them, which has no name: of the file, of a block around it, and of another one.
    ["unrun", '<testcase name="(unnamed)"><failure/></testcase>', "d x"],
    [
      "unrun",
      '<testsuite name="d"><testcase name="(unnamed)"><failure/></testcase></testsuite>',
      "d x",
    ],
    [
      "missing",
      '<testsuite name="e"><testcase name="(unnamed)"><failure/></testcase></testsuite>',
      "d x",
    ],
    ["passed", '<testcase name="x"/><testcase name="(unnamed)"><failure/></testcase>', "x"],
    ["missing", '<testcase name="y"><![CDATA[<testcase name="x"/>]]></testcase>', "x"],
  ])("%s: %s", (how, inner, title) => {
    expect(resultIn(suite(inner), title)).toBe(how as ReturnType<typeof resultIn>);
  });
});

describe("the config", () => {
  const GOOD = 't --to="$3" "./$1" -t "$2"';
  test("is read", () => {
    expect(parseEvidenceConfig({ test: GOOD, minutes: 1, x: 1 })).toEqual({
      ...{ test: GOOD, minutes: 1 },
    });
    const recorded = { test: `D="$4" ${GOOD}`, minutes: 2, seen: ["web/**"] };
    expect(parseEvidenceConfig({ test: GOOD, minutes: 1, recorded })).toEqual({
      ...{ test: GOOD, minutes: 1, recorded },
    });
  });
  test.each([
    [null, "work.evidence.recorded.test"],
    [{ test: GOOD }, "work.evidence.recorded.test"],
    [{ minutes: 0 }, "work.evidence.recorded.minutes"],
    [{ seen: undefined }, "work.evidence.recorded.seen"],
    [{ seen: [] }, "work.evidence.recorded.seen"],
    [{ seen: ["/web"] }, "work.evidence.recorded.seen"],
    [{ seen: [""] }, "work.evidence.recorded.seen"],
    [{ seen: ["{web/**"] }, "work.evidence.recorded.seen"],
    [{ seen: ["../web/**"] }, "work.evidence.recorded.seen"],
    [{ seen: "web" }, "work.evidence.recorded.seen"],
  ])("what is recorded: %j is refused", (over, says) => {
    const good = { test: `D="$4" ${GOOD}`, minutes: 2, seen: ["web/**"] };
    const recorded = over && { ...good, ...over };
    expect(() => parseEvidenceConfig({ test: GOOD, minutes: 1, recorded })).toThrow(says);
  });
  test.each([
    [undefined, "work.evidence.test"],
    [{ test: GOOD.replace('-t "$2"', ""), minutes: 1 }, "work.evidence.test"],
    [{ test: `${GOOD}\n`, minutes: 1 }, "work.evidence.test"],
    [{ test: GOOD.replace('"$2"', "$2"), minutes: 1 }, "work.evidence.test"],
    [{ test: GOOD.replace("./", ""), minutes: 1 }, "work.evidence.test"],
    [{ test: GOOD, minutes: 0 }, "work.evidence.minutes"],
    [{ test: GOOD, minutes: 61 }, "work.evidence.minutes"],
  ])("%j is refused", (raw, says) => {
    expect(() => parseEvidenceConfig(raw)).toThrow(says);
  });
});

describe("merged work", () => {
  const fails = (criteria: ShownBy[], browserTests = ["e2e/*.test.ts"]) =>
    whatFails({ ...vm(), config: { ...WORK.evidence, minutes: 1 }, browserTests }, criteria);

  test("holds while the tests of its criteria pass, and says which one does not", async () => {
    const none = { failed: [], gone: [], unrun: [] };
    expect(await fails([one()])).toEqual(none);
    put(ws, { "app/a.ts": "export const a = 1;\n" });
    const all = [one(), one({ criterion: 2 }), one({ criterion: 3, name: "gone" })];
    const { failed, gone, unrun } = await fails(all);
    expect([failed.length, gone.length, unrun]).toEqual([2, 1, []]);
    expect(failed[0]).toStartWith(
      `The test of criterion 1, "${NAME}" in \`${FILE}\`, fails. The last`,
    );
    expect(failed[1]).toContain("criterion 2");
    expect(gone[0]).toContain("is not there");
    const moved = await fails([one({ path: "app/__tests__/moved.test.ts" })]);
    expect([moved.failed, moved.gone.length, moved.unrun]).toEqual([[], 1, []]);
  });

  test.each([
    ["ends the whole run", "process.exit(3);"],
    ["needs what is not there", 'import "./not-there";'],
    [
      "has a hook that fails",
      'import { beforeAll } from "bun:test";\nbeforeAll(() => { throw 1; });',
    ],
  ])("is not known to fail when its test's file %s", async (_, first) => {
    const path = "app/__tests__/other.test.ts";
    put(ws, {
      [path]: `${first}\nimport { test } from "bun:test";\ntest("is fine", () => {});\n`,
    });
    const not = await fails([one({ path, name: "is fine" })]);
    expect([not.failed, not.gone, not.unrun.length]).toEqual([[], [], 1]);
  });

  test("is tried in a browser the way it was shown in one, and needs no recording", async () => {
    const path = "e2e/a.test.ts";
    put(ws, {
      [path]: `import { expect, test } from "bun:test";
test("is seen", () => expect(process.env.RECORDINGS).toBeTruthy());
`,
    });
    expect((await fails([one({ path, name: "is seen" })])).failed).toEqual([]);
    expect((await fails([one({ path, name: "is seen" })], [])).failed.length).toBe(1);
  });
});
