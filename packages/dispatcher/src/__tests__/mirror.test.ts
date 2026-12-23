import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedSince,
  commitsSince,
  dropRun,
  filesAt,
  mergesAfter,
  packFor,
  takeWork,
} from "../mirror";

// Each test starts dozens of real commands, which a busy machine takes its time for.
setDefaultTimeout(60_000);

const RUN = "r-1";
const BRANCH = "agent/ab-1";
let root: string;
/** Where the work is done, as a worker would. */
let dir: string;
let mirror: string;
let file: string;
let base: string;

const git = (where: string, ...args: string[]): string => {
  const p = Bun.spawnSync(["git", "-C", where, ...args], {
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
  if (p.exitCode !== 0) throw new Error(`git ${args}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
const commit = (path: string, text = `${path}\n`): string => {
  writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", path);
  return git(dir, "rev-parse", "HEAD");
};
const refs = () => git(mirror, "for-each-ref", "--format=%(refname)", "refs/factory");
const bundle = (...what: string[]) => git(dir, "bundle", "create", "-q", file, ...what);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mirror-"));
  dir = join(root, "work");
  mirror = join(root, "mirror.git");
  file = join(root, "file");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  base = commit("a.ts");
  git(root, "clone", "-q", "--bare", dir, mirror);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("commitsSince", () => {
  test("names the merge and what landed after it, newest first, without what was merged in", async () => {
    git(dir, "checkout", "-q", "-b", "other", base);
    commit("x.ts");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "--no-edit", "other");
    const merge = git(dir, "rev-parse", "HEAD");
    const head = commit("y.ts");
    git(dir, "push", "-q", mirror, "main", "other");
    expect(await commitsSince(mirror, merge, head)).toEqual([head, merge]);
    expect(await commitsSince(mirror, merge, merge)).toEqual([merge]);
    // The branch was put back to before it.
    await expect(commitsSince(mirror, merge, base)).rejects.toThrow("merge-base");
    await expect(commitsSince(mirror, "main", head)).rejects.toThrow("full commit id");
  });
});

describe("mergesAfter", () => {
  test("names what landed after a commit, newest first, without what was merged in", async () => {
    git(dir, "checkout", "-q", "-b", "other", base);
    commit("x.ts");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "Merge 'a | b' (#7)", "other");
    const merge = git(dir, "rev-parse", "HEAD");
    const head = commit("y.ts");
    git(dir, "push", "-q", mirror, "main", "other");
    const short = (c: string) => git(dir, "rev-parse", "--short", c);
    const [first, second] = await mergesAfter(mirror, base, head, 9);
    expect(second).toEqual({ commit: short(merge), title: "Merge 'a | b' (#7)" });
    expect(first?.commit).toBe(short(head));
    expect((await mergesAfter(mirror, base, head, 9)).length).toBe(2);
    expect(await mergesAfter(mirror, base, head, 1)).toEqual([
      first as { commit: string; title: string },
    ]);
    expect(await mergesAfter(mirror, head, head, 9)).toEqual([]);
    // Where none is known before it, the last ones.
    expect((await mergesAfter(mirror, null, head, 9)).length).toBe(3);
    await expect(mergesAfter(mirror, "main", head, 9)).rejects.toThrow("full commit id");
    await expect(mergesAfter(mirror, base, "--all", 9)).rejects.toThrow("full commit id");
  });
});

describe("packFor", () => {
  test("gives a worker the commits that it lacks, and it has them then", async () => {
    const main = commit("b.ts");
    git(dir, "checkout", "-q", "-b", "other", base);
    const other = commit("c.ts");
    git(dir, "push", "-q", mirror, "main", "other");
    const worker = join(root, "worker");
    git(root, "clone", "-q", "--single-branch", "-b", "main", mirror, worker);
    git(worker, "reset", "-q", "--hard", base);

    expect(await packFor(mirror, RUN, { needs: [main, other], has: base }, file)).toBe(true);
    git(worker, "fetch", "-q", file, "+refs/factory/*:refs/factory/*");
    git(worker, "checkout", "-q", other);
    expect(git(worker, "log", "--format=%H", "-2")).toBe(`${other}\n${base}`);
    expect(refs()).toBe("refs/factory/r-1/needs-0\nrefs/factory/r-1/needs-1");
  });

  test("makes no file when it lacks none, an older base included", async () => {
    const main = commit("b.ts");
    git(dir, "push", "-q", mirror, "main");
    expect(await packFor(mirror, RUN, { needs: [main, base], has: main }, file)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  test("takes full commit ids and a run id only", async () => {
    const needs = [base];
    await expect(packFor(mirror, RUN, { needs: ["main"], has: base }, file)).rejects.toThrow(
      '"main" is not a full commit id',
    );
    await expect(packFor(mirror, "../x", { needs, has: base }, file)).rejects.toThrow("bad run id");
    await expect(
      packFor(mirror, RUN, { needs, has: "0".repeat(39).concat("1") }, file),
    ).rejects.toThrow();
  });
});

describe("takeWork", () => {
  const take = (c: string) => takeWork(mirror, RUN, { file, branch: BRANCH, base, commit: c });

  test("takes the run's branch, and no other ref that is in the file", async () => {
    git(dir, "tag", "v1");
    git(dir, "checkout", "-q", "-b", BRANCH);
    const work = commit("b.ts");
    bundle(BRANCH, "main", "v1");
    await take(work);
    expect(git(mirror, "rev-parse", "refs/factory/r-1/work")).toBe(work);
    expect(git(mirror, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/factory/r-1/work\nrefs/heads/main",
    );
  });

  test("refuses another commit than the one that was made, and more than one", async () => {
    git(dir, "checkout", "-q", "-b", BRANCH);
    const one = commit("b.ts");
    const two = commit("c.ts");
    bundle(BRANCH, `^${base}`);
    await expect(take(one)).rejects.toThrow(`the worker handed back ${two} and not ${one}`);
    await expect(take(two)).rejects.toThrow(`${two} is not one commit on top of ${base}`);
  });

  test("refuses a file without the branch, and one that is no bundle", async () => {
    bundle("main");
    await expect(take(base)).rejects.toThrow("agent/ab-1");
    writeFileSync(file, "nothing");
    await expect(take(base)).rejects.toThrow();
  });

  test("refuses what git's own check of an object finds wrong", async () => {
    git(dir, "checkout", "-q", "-b", BRANCH);
    const blob = git(dir, "rev-parse", "HEAD:a.ts");
    const tree = Bun.spawnSync(["git", "-C", dir, "mktree"], {
      stdin: Buffer.from(`100644 blob ${blob}\t.GIT\n`),
    });
    const bad = git(dir, "commit-tree", "-p", base, "-m", "x", tree.stdout.toString().trim());
    git(dir, "update-ref", `refs/heads/${BRANCH}`, bad);
    bundle(BRANCH, `^${base}`);
    await expect(take(bad)).rejects.toThrow("hasDotgit");
  });
});

test("changedSince names all of a pull request's files, and none of its branch's", async () => {
  git(dir, "checkout", "-q", "-b", BRANCH, base);
  commit("screen.tsx");
  git(dir, "checkout", "-q", "main");
  commit("theirs.ts");
  git(dir, "checkout", "-q", BRANCH);
  git(dir, "merge", "-q", "--no-edit", "main");
  // A later run's commit: what the first one changed is still the pull request's.
  const later = commit("b.test.ts");
  git(dir, "push", "-q", mirror, "main", BRANCH);
  expect((await changedSince(mirror, "main", later)).sort()).toEqual(["b.test.ts", "screen.tsx"]);
  await expect(changedSince(mirror, "main", BRANCH)).rejects.toThrow("is not a full commit id");
  await expect(changedSince(mirror, "none", later)).rejects.toThrow("merge-base");
});

test("dropRun lets go of one run's refs and leaves another's", async () => {
  await packFor(mirror, RUN, { needs: [base], has: base }, file);
  await packFor(mirror, "r-12", { needs: [base], has: base }, file);
  await dropRun(mirror, RUN);
  expect(refs()).toBe("refs/factory/r-12/needs-0");
  await dropRun(mirror, RUN);
  // The sweep asks for whatever is among the uploads.
  await dropRun(mirror, "lost+found");
});

test("filesAt reads a commit's files as they are, and says when one is not there", async () => {
  const next = commit("é b.ts", "\n two \n");
  git(dir, "push", "-q", mirror, "main");
  const { paths, textOf } = await filesAt(mirror, next);
  expect([...paths].sort()).toEqual(["a.ts", "é b.ts"]);
  expect(await textOf("é b.ts")).toBe("\n two \n");
  expect(await textOf("nope.ts")).toBeNull();
  expect((await filesAt(mirror, base)).paths.has("é b.ts")).toBe(false);
});
