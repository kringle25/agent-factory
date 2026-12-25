import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  CommitGone,
  changedIn,
  checkCommit,
  forkIn,
  GitFailed,
  git as gitIn,
  isPng,
  isSilent,
  MAX_BYTES,
  ownSince,
  readChanges,
  secretsIn,
  treeOf,
} from "../changes";
import { keepSecret } from "../secrets";

let dir: string;
let gitDir: string;

const git = (...args: string[]): string => gitOn("", ...args);
const gitOn = (input: string | Buffer, ...args: string[]): string => {
  const p = Bun.spawnSync(["git", "-C", dir, ...args], {
    stdin: Buffer.from(input),
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
};
const put = (path: string, text: string | Uint8Array) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (): string => {
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return git("rev-parse", "HEAD");
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "changes-"));
  gitDir = join(dir, ".git");
  git("init", "-q");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("readChanges", () => {
  test("a file changed, new, gone, moved and made runnable, each with its contents", async () => {
    put("a.ts", "1\n");
    put("gone.ts", "x\n");
    put("old name.ts", "same\n".repeat(50));
    put("run.sh", "echo\n");
    put("still.ts", "no change\n");
    const base = commit();
    put("a.ts", "2\r\n");
    put('dir/é "quoted"\tname.ts', "");
    rmSync(join(dir, "gone.ts"));
    git("mv", "old name.ts", "new name.ts");
    chmodSync(join(dir, "run.sh"), 0o755);
    const head = commit();

    const state = (text: string, mode = "100644") => ({ mode, text });
    const got = await readChanges(gitDir, base, head);
    expect(got.sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: "a.ts", before: state("1\n"), after: state("2\r\n") },
      { path: 'dir/é "quoted"\tname.ts', before: null, after: state("") },
      { path: "gone.ts", before: state("x\n"), after: null },
      { path: "new name.ts", before: null, after: state("same\n".repeat(50)) },
      { path: "old name.ts", before: state("same\n".repeat(50)), after: null },
      { path: "run.sh", before: state("echo\n"), after: state("echo\n", "100755") },
    ]);
  });

  test("a link has its target as text, and another repository none", async () => {
    const base = commit();
    symlinkSync("../../etc/passwd", join(dir, "link"));
    git("add", "link");
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    git("commit", "-q", "-m", "c");
    const head = git("rev-parse", "HEAD");
    expect(await readChanges(gitDir, base, head)).toEqual([
      { path: "link", before: null, after: { mode: "120000", text: "../../etc/passwd" } },
      { path: "sub", before: null, after: { mode: "160000", text: null } },
    ]);
    git("update-index", "--force-remove", "sub");
  });

  test("bytes that are no text are none, also without a zero byte", async () => {
    const base = commit();
    put("zero.bin", new Uint8Array([65, 0, 66]));
    put("latin.txt", new Uint8Array([233, 10]));
    const head = commit();
    const got = await readChanges(gitDir, base, head);
    expect(got.map((c) => [c.path, c.after?.text])).toEqual([
      ["latin.txt", null],
      ["zero.bin", null],
    ]);
  });

  test("a whole PNG is marked an image, and one that only begins like one is not", async () => {
    // A 1x1 PNG: signature, IHDR, IDAT, IEND.
    const png = Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    expect(isPng(png)).toBe(true);
    const base = commit();
    put("shot.png", png);
    // As long as a whole one, but cut off: no IEND at its end.
    put("half.png", Uint8Array.from([...png.subarray(0, png.length - 12), ...new Uint8Array(12)]));
    const head = commit();
    const got = await readChanges(gitDir, base, head);
    expect(got.map((c) => [c.path, c.after?.text, c.after?.image])).toEqual([
      ["half.png", null, undefined],
      ["shot.png", null, true],
    ]);
  });

  test("a PNG frame around anything else is no image: a text chunk, a wrong CRC, or more data than its pixels", () => {
    const png = Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const crc = (bytes: Uint8Array) => {
      let c = ~0;
      for (const x of bytes) {
        c ^= x;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return ~c >>> 0;
    };
    const chunk = (type: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      const v = new DataView(out.buffer);
      v.setUint32(0, data.length);
      out.set(new TextEncoder().encode(type), 4);
      out.set(data, 8);
      v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
      return out;
    };
    const head = png.subarray(0, 33); // signature and IHDR
    const idatEnd = png.length - 12; // before IEND
    const tail = png.subarray(idatEnd);
    const secret = new TextEncoder().encode("token=sk-live-abcdefghijklmnop");
    // A text chunk carrying anything.
    const withText = Uint8Array.from([...head, ...chunk("tEXt", secret), ...png.subarray(33)]);
    expect(isPng(withText)).toBe(false);
    // A private chunk the image has no use for.
    const withPrivate = Uint8Array.from([...head, ...chunk("prIv", secret), ...png.subarray(33)]);
    expect(isPng(withPrivate)).toBe(false);
    // A CRC that does not hold.
    const badCrc = Uint8Array.from(png);
    badCrc[idatEnd - 1] = (badCrc[idatEnd - 1] ?? 0) ^ 0xff;
    expect(isPng(badCrc)).toBe(false);
    // Pixel data that inflates to more than a 1x1 image holds.
    const zlib = new Uint8Array(deflateSync(new Uint8Array(400)));
    const bigIdat = Uint8Array.from([...head, ...chunk("IDAT", zlib), ...tail]);
    expect(isPng(bigIdat)).toBe(false);
    // Bytes after its IEND.
    expect(isPng(Uint8Array.from([...png, ...secret]))).toBe(false);
  });

  test("no difference is no change", async () => {
    const head = commit();
    expect(await readChanges(gitDir, head, head)).toEqual([]);
  });

  test("a name in place of a commit, or a commit that is not there, throws", async () => {
    const head = commit();
    await expect(readChanges(gitDir, "HEAD", head)).rejects.toThrow("is not a full commit id");
    await expect(readChanges(gitDir, head, "1".repeat(40))).rejects.toThrow("git ls-tree");
  });

  test("a ref that puts another file in a file's place changes nothing", async () => {
    put("r.ts", "old\n");
    const base = commit();
    put("r.ts", "bad\n");
    const head = commit();
    const bad = git("rev-parse", "HEAD:r.ts");
    git("replace", bad, git("rev-parse", `${base}:r.ts`));
    const [c] = await readChanges(gitDir, base, head);
    expect(c?.after?.text).toBe("bad\n");
    git("replace", "-d", bad);
  });

  test("another repository that a config says to ignore is still a change", async () => {
    const at = (id: string) =>
      git("update-index", "--add", "--cacheinfo", `160000,${id.repeat(40)},s`);
    put(".gitmodules", '[submodule "s"]\n\tpath = s\n\turl = x\n\tignore = all\n');
    git("config", "diff.ignoreSubmodules", "all");
    git("add", "-A");
    at("1");
    git("commit", "-q", "-m", "c");
    const base = git("rev-parse", "HEAD");
    at("2");
    const head = git("commit-tree", git("write-tree"), "-p", base, "-m", "c");
    expect((await readChanges(gitDir, base, head)).map((c) => c.path)).toEqual(["s"]);
    git("config", "--unset", "diff.ignoreSubmodules");
    git("update-index", "--force-remove", "s");
  });

  test("a name that is in a folder twice throws", async () => {
    const base = commit();
    const entry = (text: string) =>
      Buffer.concat([
        Buffer.from("100644 a.ts\0"),
        Buffer.from(gitOn(text, "hash-object", "-w", "--stdin"), "hex"),
      ]);
    const tree = gitOn(
      Buffer.concat([entry("good\n"), entry("bad\n")]),
      ...["hash-object", "-w", "-t", "tree", "--literally", "--stdin"],
    );
    const head = git("commit-tree", tree, "-p", base, "-m", "c");
    await expect(readChanges(gitDir, base, head)).rejects.toThrow('has "a.ts" twice');
  });

  test("a name that is a folder and a file throws", async () => {
    put("both/a.test.ts", "1\n");
    const base = commit();
    const entry = (mode: string, id: string) =>
      Buffer.concat([Buffer.from(`${mode} both\0`), Buffer.from(id, "hex")]);
    const tree = gitOn(
      Buffer.concat([
        entry("40000", git("rev-parse", "HEAD:both")),
        entry("100644", gitOn("x\n", "hash-object", "-w", "--stdin")),
      ]),
      ...["hash-object", "-w", "-t", "tree", "--literally", "--stdin"],
    );
    const head = git("commit-tree", tree, "-p", base, "-m", "c");
    await expect(readChanges(gitDir, base, head)).rejects.toThrow('has "both" twice');
  });

  test("a path that is no text throws", async () => {
    const base = commit();
    const id = git("rev-parse", "HEAD:a.ts");
    const name = Buffer.from([233, 10]);
    const tree = gitOn(Buffer.concat([Buffer.from(`100644 blob ${id}\t`), name]), "mktree");
    const head = git("commit-tree", tree, "-p", base, "-m", "c");
    await expect(readChanges(gitDir, base, head)).rejects.toThrow("no text");
  });

  test("a file over the limit is not read", async () => {
    const base = commit();
    put("big.ts", "a".repeat(MAX_BYTES + 1));
    put("small.ts", "1\n");
    const got = await readChanges(gitDir, base, commit());
    expect(got.map((c) => [c.path, c.after?.text])).toEqual([
      ["big.ts", null],
      ["small.ts", "1\n"],
    ]);
  });

  test("files that are too large together throw", async () => {
    const base = commit();
    for (let i = 0; i < 21; i++) put(`many/${i}.txt`, String(i).padEnd(4_900_000, "a"));
    const head = commit();
    // A git that writes down what it was asked: none of it may be read first.
    const bin = mkdtempSync(join(tmpdir(), "git-"));
    const path = process.env.PATH;
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\necho "$@" >> ${bin}/asked\nPATH='${path}' exec git "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${path}`;
    try {
      await expect(readChanges(gitDir, base, head)).rejects.toThrow("over 100000000 bytes");
    } finally {
      process.env.PATH = path;
    }
    const asked = readFileSync(join(bin, "asked"), "utf8");
    rmSync(bin, { recursive: true });
    expect(asked).toContain("--batch-check\n");
    expect(asked).not.toContain("--batch\n");
  });

  test("a new file names the ones there that an import could mean as well", async () => {
    for (const path of ["t/h.ts", "t/d/index.ts", "t/moved.js", "t/h.css"]) put(path, `${path}\n`);
    const base = commit();
    for (const path of ["t/h.tsx", "t/d.ts", "t/moved.ts", "t/h.test.ts", "t/n.ts", "t/n.tsx"])
      put(path, `${path}\n`);
    put("t/h.ts", "2\n");
    rmSync(join(dir, "t/moved.js"));
    const got = await readChanges(gitDir, base, commit());
    expect(got.filter((c) => c.twins?.length).map((c) => [c.path, c.twins])).toEqual([
      ["t/d.ts", ["t/d/index.ts"]],
      ["t/h.tsx", ["t/h.ts"]],
    ]);
  });
});

describe("secretsIn", () => {
  const secret = keepSecret("a-credential-0123456789");
  const found = async (base: string) => await secretsIn(gitDir, base, commit());
  const none = { held: [], unread: [] };

  test("finds one in a new file, in what is no text, in a name and in the message", async () => {
    const base = commit();
    put("app/a.ts", `export const key = "${secret}";\n`);
    put("app/b.bin", Buffer.concat([Buffer.from([0, 255, 254]), Buffer.from(secret)]));
    put(`app/${Buffer.from(secret).toString("hex")}.ts`, "1;\n");
    put("app/clean.ts", "1;\n");
    const head = commit();
    const first = await secretsIn(gitDir, base, head);
    expect(first.unread).toEqual([]);
    expect(first.held.sort()).toEqual([
      "app/a.ts: holds a secret",
      "app/b.bin: holds a secret",
      "the name of a file holds a secret",
    ]);
    const module = `160000,${head},app/${secret}`;
    git("update-index", "--add", "--cacheinfo", module);
    git("commit", "-q", "-m", "a module");
    const named = await secretsIn(gitDir, head, git("rev-parse", "HEAD"));
    expect(named).toEqual({ held: ["the name of a file holds a secret"], unread: [] });
    git("reset", "-q", "--hard", head);
    git("commit", "-q", "--amend", "-m", `it is ${secret}`);
    const said = await secretsIn(gitDir, base, git("rev-parse", "HEAD"));
    expect(said.held).toContain("the commit's message holds a secret");
  });

  test("what was there before and goes is none, and what is too large was not searched", async () => {
    put("app/old.ts", secret);
    const base = commit();
    rmSync(join(dir, "app/old.ts"));
    expect(await found(base)).toEqual(none);
    put("app/whole.txt", "a".repeat(MAX_BYTES + 1));
    expect(await found(base)).toEqual({
      ...none,
      unread: ["app/whole.txt: cannot be searched for a secret, or is too large for it"],
    });
    rmSync(join(dir, "app/whole.txt"));
    for (let i = 0; i < 6; i++) put(`app/${i}.txt`, `${i}${"a".repeat(MAX_BYTES - 1)}`);
    expect(await found(base)).toEqual({
      ...none,
      unread: [
        "the files that differ have over 100000000 bytes, too much to be searched for a secret",
      ],
    });
  });

  test("a search that git fails is no answer", async () => {
    const base = commit();
    put("app/gone.ts", "export const gone = 1;\n");
    const head = commit();
    const id = git("rev-parse", `${head}:app/gone.ts`);
    rmSync(join(gitDir, "objects", id.slice(0, 2), id.slice(2)));
    try {
      await expect(secretsIn(gitDir, base, head)).rejects.toThrow("git cat-file said");
    } finally {
      // The tests after this one commit in the same repo.
      git("hash-object", "-w", "app/gone.ts");
    }
  });
});

describe("checkCommit", () => {
  const target = {
    ...{ guardedPaths: ["x/**"], testFiles: ["**/*.test.ts"], browserTests: [] },
    migrations: ["m/*.sql"],
    languages: ["typescript" as const],
  };
  const limits = { workspaces: ["app"], excludedPaths: [], unlockPaths: [] };
  const check = (base: string, head: string, ms?: number) =>
    checkCommit(gitDir, { base, head }, limits, target, ms);

  test("says what the guard says", async () => {
    put("app/a.test.ts", 'test("a", () => { expect(a).toBe(1); });\n');
    const base = commit();
    put("app/b.ts", "1;\n");
    const good = commit();
    expect(await check(base, good)).toEqual([]);
    put("app/a.test.ts", 'test("a", () => {});\n');
    put("c.ts", "1;\n");
    const found = await check(good, commit());
    expect(found.map((v) => `${v.rule} ${v.path}`)).toEqual([
      "workspace c.ts",
      "weaker-test app/a.test.ts",
    ]);
  });

  test("on its own pull request, a test is judged against the protected branch", async () => {
    // 2026-12-20: a follow-up could not fix a line its own run wrote.
    put("app/kept.test.ts", 'test("k", () => { expect(k).toBe(1); });\n');
    const main = commit();
    put("app/own.test.ts", 'test("o", () => { expect(o).toBe(1); });\n');
    const pr = commit();
    put("app/own.test.ts", 'test("o", () => { expect(o).toBeTruthy(); });\n');
    put("app/kept.test.ts", 'test("k", () => {});\n');
    const head = commit();
    const since = (s?: string) =>
      checkCommit(gitDir, { base: pr, head, ...(s ? { since: s } : {}) }, limits, target);
    expect((await since()).map((v) => v.path)).toEqual(["app/kept.test.ts", "app/own.test.ts"]);
    expect((await since(main)).map((v) => v.path)).toEqual(["app/kept.test.ts"]);
    expect(await forkIn(gitDir, main, head)).toBe(main);
  });

  test("a test the pull request added may go again, and only then", async () => {
    put("app/main.test.ts", 'test("m", () => { expect(m).toBe(1); });\n');
    const main = commit();
    put("app/gone.test.ts", 'test("g", () => { expect(g).toBe(1); });\n');
    put("app/b.ts", "1;\n");
    const pr = commit();
    rmSync(join(dir, "app/gone.test.ts"));
    rmSync(join(dir, "app/main.test.ts"));
    const head = commit();
    const found = await checkCommit(gitDir, { base: pr, head, since: main }, limits, target);
    expect(found.map((v) => `${v.rule} ${v.path}`)).toEqual(["deleted-test app/main.test.ts"]);
  });

  test("only the factory's own commits above the fork are its own to change", async () => {
    const factory = "agent-bot@example.com";
    const person = "person@example.com";
    // A commit of the tree as it is, with these parents, written and committed by these.
    const made = (author: string, committer: string, ...parents: string[]) => {
      git("add", "-A");
      const tree = git("write-tree");
      const env = {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const who = { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: author, GIT_COMMITTER_NAME: "a" };
      const p = Bun.spawnSync(
        ["git", "-C", dir, "commit-tree", tree, ...parents.flatMap((x) => ["-p", x]), "-m", "c"],
        { env: { ...env, ...who, GIT_COMMITTER_EMAIL: committer } },
      );
      return p.stdout.toString().trim();
    };
    put("app/m.test.ts", 'test("m", () => { expect(m).toBe(1); });\n');
    const main = made(person, person);
    put("app/f.test.ts", 'test("f", () => { expect(f).toBe(1); });\n');
    const first = made(factory, factory, main);
    expect(await ownSince(gitDir, main, first, factory)).toBe(main);
    put("app/p.test.ts", 'test("p", () => { expect(p).toBe(1); });\n');
    const pushed = made(person, person, first);
    put("app/g.ts", "1;\n");
    const second = made(factory, factory, pushed);
    // A person's commit, and all below it, stays as the branch it is on.
    expect(await ownSince(gitDir, main, second, factory)).toBe(pushed);
    expect(await ownSince(gitDir, main, main, factory)).toBe(main);
    // An amend or a fixup by a person keeps the factory as the author.
    put("app/f.test.ts", 'test("f", () => { expect(f).toBe(2); });\n');
    const amended = made(factory, person, main);
    expect(await ownSince(gitDir, main, amended, factory)).toBe(amended);
    // And one a person wrote that the factory committed, as a pick of it would be.
    const picked = made(person, factory, main);
    expect(await ownSince(gitDir, main, picked, factory)).toBe(picked);
    // A merge the factory made is walked past; one a person made is not.
    const theirs = made(person, person, main);
    const forged = made(factory, factory, first, theirs);
    expect(await ownSince(gitDir, theirs, forged, factory)).toBe(theirs);
    const personMerge = made(person, person, first, theirs);
    expect(await ownSince(gitDir, theirs, personMerge, factory)).toBe(personMerge);
  });

  test("after the forge merges main in, the factory's lines stay its own and main's are kept", async () => {
    put("app/fm-main.test.ts", 'test("m", () => { expect(m).toBe(1); });\n');
    const old = commit();
    put("app/fm-own.test.ts", 'test("f", () => { expect(f).toBe(1); });\n');
    const own = commit();
    git("checkout", "-q", "--detach", old);
    put("app/fm-new.test.ts", 'test("n", () => { expect(n).toBe(1); });\n');
    const main = commit();
    git("checkout", "-q", "--detach", own);
    git("merge", "-q", "--no-edit", main);
    const merged = git("rev-parse", "HEAD");
    put("app/fm-own.test.ts", 'test("f", () => { expect(f).toBeDefined(); });\n');
    put("app/fm-new.test.ts", 'test("n", () => { expect(n).toBeDefined(); });\n');
    const head = commit();
    // The fork is main as it was merged in; below the merge, the old fork is the factory's start.
    const fork = await forkIn(gitDir, main, merged);
    const found = await checkCommit(
      gitDir,
      { base: merged, head, since: [fork, old] },
      limits,
      target,
    );
    expect(found.map((v) => v.path)).toEqual(["app/fm-new.test.ts"]);
  });

  test("git ended by its time limit is no answer of git's", async () => {
    // A command that says nothing and outlasts its limit: only the signal can end it.
    const slow = ["-c", "alias.slow=!sleep 5", "slow"];
    const killed = await gitIn(gitDir, slow, "", 200).catch((e) => e);
    expect(killed).toBeInstanceOf(GitFailed);
    expect(killed.code).toBeNull();
    expect(isSilent(killed, "-c")).toBe(false);
    // Its silent no is one.
    const one = commit();
    const other = git("commit-tree", `${one}^{tree}`, "-m", "other");
    const no = await gitIn(gitDir, ["merge-base", "--is-ancestor", other, one]).catch((e) => e);
    expect(isSilent(no, "merge-base")).toBe(true);
  });

  test("a twin judged from the fork keeps what the commit's own look found", async () => {
    put("app/h.test.ts", 'test("h", () => { expect(h).toBe(1); });\n');
    const main = commit();
    put("app/__tests__/helpers.ts", "export const h = 1;\n");
    const pr = commit();
    put("app/__tests__/helpers.tsx", "export const h = 2;\n");
    const head = commit();
    const wide = { ...target, testFiles: [...target.testFiles, "**/__tests__/**"] };
    const found = await checkCommit(gitDir, { base: pr, head, since: main }, limits, wide);
    expect(found.map((v) => `${v.rule} ${v.path}`)).toContain(
      "hidden-file app/__tests__/helpers.tsx",
    );
  });

  test("a commit that is not below the change is no place to judge its tests from", async () => {
    put("app/t.test.ts", 'test("t", () => { expect(t).toBe(1); });\n');
    const base = commit();
    put("app/t.test.ts", 'test("t", () => {});\n');
    const head = commit();
    const elsewhere = git("commit-tree", `${base}^{tree}`, "-m", "elsewhere");
    const judged = checkCommit(gitDir, { base, head, since: elsewhere }, limits, target);
    await expect(judged).rejects.toThrow(`${elsewhere} is not below ${head}`);
  });

  test("two commits, none, one below the base, a merge or an empty one throws", async () => {
    const base = commit();
    put("app/two.ts", "1;\n");
    const one = commit();
    put("app/two.ts", "2;\n");
    const two = commit();
    const merge = git("commit-tree", `${two}^{tree}`, "-p", base, "-p", one, "-m", "c");
    for (const [b, h] of [
      [base, two],
      [two, two],
      [one, base],
      [base, merge],
    ] as const)
      await expect(check(b, h)).rejects.toThrow("is not one commit on top of");
    await expect(check(two, commit())).rejects.toThrow("changes nothing");
  });

  test("the files that differ between two commits, with both places of a moved one", async () => {
    put("app/old name.ts", "1;\n");
    const one = commit();
    git("mv", "app/old name.ts", "app/new.ts");
    put("app/é.ts", "2;\n");
    const two = commit();
    expect((await changedIn(gitDir, one, two)).sort()).toEqual([
      ...["app/new.ts", "app/old name.ts", "app/é.ts"],
    ]);
    expect(await changedIn(gitDir, two, two)).toEqual([]);
    await expect(changedIn(gitDir, "main", two)).rejects.toThrow("is not a full commit id");
  });

  test("two commits with the same files have the same tree", async () => {
    const one = commit();
    const same = commit();
    put("app/more.ts", "1;\n");
    const other = commit();
    const [a, b, c] = await Promise.all([one, same, other].map((x) => treeOf(gitDir, x)));
    expect(a).toBe(git("rev-parse", `${one}^{tree}`));
    expect([b === a, c === a]).toEqual([true, false]);
    await expect(treeOf(gitDir, "HEAD")).rejects.toThrow("is not a full commit id");
    // What a restored host says of work from before: no such commit, or no mirror yet.
    await expect(treeOf(gitDir, "a".repeat(40))).rejects.toBeInstanceOf(CommitGone);
    await expect(treeOf(`${gitDir}/nowhere`, one)).rejects.toBeInstanceOf(CommitGone);
    // Any other trouble says nothing about the commit.
    const path = process.env.PATH;
    process.env.PATH = "/nowhere";
    const failed = await treeOf(gitDir, one).catch((e) => e);
    process.env.PATH = path;
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(CommitGone);
  });

  test("what git says is cut without leaving half a secret", async () => {
    const nowhere = `${"/x".repeat(130)}/${keepSecret("changes-secret-0123")}`;
    const failed = readChanges(nowhere, "a".repeat(40), "b".repeat(40));
    await expect(failed).rejects.toThrow("not a git repository");
    await expect(failed).rejects.not.toThrow("changes-");
  });

  test("what the guard says as it dies holds no secret", async () => {
    const base = commit();
    put("app/dies.ts", "1;\n");
    const head = commit();
    const dies = () => checkCommit(gitDir, { base, head }, null as never, null as never);
    // The last line of every error that Bun prints.
    const said = `Bun v${Bun.version} (`;
    expect((await dies())[0]?.what).toContain(said);
    keepSecret(said);
    expect((await dies())[0]?.what).toContain("the guard ended with 1: [REDACTED]");
  });

  test("a file that breaks the guard is refused, and one that takes too long", async () => {
    const base = commit();
    put("app/deep.test.ts", `f(${"[".repeat(20_000)}${"]".repeat(20_000)});\n`);
    const deep = commit();
    const env = Bun.spawnSync([
      "sh",
      "-c",
      "ulimit -a; cat /proc/sys/kernel/core_pattern; nproc; free -m",
    ]);
    console.log(`DIAG env\n${env.stdout.toString()}`);
    let t = Date.now();
    const d1 = await check(base, deep, 25_000);
    console.log(`DIAG deep ms=${Date.now() - t} ${JSON.stringify(d1).slice(0, 1500)}`);
    expect(d1.map((v) => v.rule)).toEqual(["unreadable"]);
    put("app/fine.ts", "1;\n");
    const fine = commit();
    t = Date.now();
    const d2 = await check(deep, fine, 25_000);
    console.log(`DIAG fine ms=${Date.now() - t} ${JSON.stringify(d2).slice(0, 1500)}`);
    expect(d2).toEqual([]);
    expect(await check(deep, fine, 1)).toEqual([
      { rule: "unreadable", path: "", what: expect.stringContaining("the guard ended with 137") },
    ]);
  });
});
