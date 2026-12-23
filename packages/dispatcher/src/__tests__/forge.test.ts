import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forge, ForgeError, PUSH_SEEN_MS, PullGone } from "../forge";
import { keepSecret, redact } from "../secrets";
import { CHECKS, Forgejo, git, type Pull, REPO, TOKEN } from "./forgejo";

const BRANCH = "agent/eng-1";

let root: string;
let mirror: string;
/** Commits: `first` is the start, `second` and `other` both follow it. */
let first: string;
let second: string;
let other: string;

let fake: Forgejo;

const remote = () => git(fake.origin, "for-each-ref", "--format=%(refname) %(objectname)");

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "af-forge-"));
  const work = join(root, "work");
  mirror = join(root, "mirror.git");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "commit", "-q", "--allow-empty", "-m", "first");
  first = git(work, "rev-parse", "HEAD");
  git(work, "commit", "-q", "--allow-empty", "-m", "second");
  second = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "-b", "other", first);
  git(work, "commit", "-q", "--allow-empty", "-m", "other");
  other = git(work, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--mirror", work, mirror);
  // A hook in the mirror is not the dispatcher's, and would see the token.
  mkdirSync(join(mirror, "hooks"), { recursive: true });
  writeFileSync(join(mirror, "hooks", "pre-push"), `#!/bin/sh\ntouch ${root}/hook-ran\n`);
  chmodSync(join(mirror, "hooks", "pre-push"), 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  fake = new Forgejo(mkdtempSync(join(root, "origin-")), () => second);
  git(mirror, "push", "-q", "--no-verify", fake.origin, `${first}:refs/heads/main`);
});
afterEach(() => fake.stop());

const forge = (over: object = {}) =>
  new Forge({
    ...fake.access,
    mirror,
    ...over,
  });

/** The error of a call that has to fail. */
async function failure(call: Promise<unknown>): Promise<ForgeError> {
  const e = await call.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(e instanceof ForgeError)) throw new Error(`expected a ForgeError, got ${e}`);
  return e;
}

describe("forge: pushing", () => {
  test("puts a new branch there, then adds to it, with the token in a header", async () => {
    expect(await forge().push(BRANCH, first, null)).toBe(true);
    expect(await forge().push(BRANCH, second, first)).toBe(true);
    expect(remote()).toBe(`refs/heads/${BRANCH} ${second}\nrefs/heads/main ${first}`);
    for (const a of fake.asked) {
      expect(a.auth).toBe(`token ${TOKEN}`);
      expect(a.what).not.toContain(TOKEN);
    }
    expect(await Bun.file(join(root, "hook-ran")).exists()).toBe(false);
  });

  test("asked again, it sends nothing", async () => {
    await forge().push(BRANCH, second, null);
    fake.asked = [];
    expect(await forge().push(BRANCH, second, null)).toBe(true);
    expect(fake.asked.some((a) => a.what.includes("receive-pack"))).toBe(false);
  });

  test("leaves a branch that somebody else has changed", async () => {
    const there = `refs/heads/${BRANCH}`;
    git(mirror, "push", "-q", "--no-verify", fake.origin, `${other}:${there}`);
    expect(await forge().push(BRANCH, second, first)).toBe(false);
    expect(await forge().push(BRANCH, second, null)).toBe(false);
    expect(remote()).toContain(`${there} ${other}`);
    expect(fake.asked.some((a) => a.what.includes("receive-pack"))).toBe(false);
    git(fake.origin, "update-ref", "-d", there);
    expect(await forge().push(BRANCH, second, first)).toBe(false);
    expect(remote()).not.toContain(there);
  });

  test("leaves one that changes between the look and the push", async () => {
    const there = `refs/heads/${BRANCH}`;
    for (const [was, theirs] of [
      [null, first],
      [first, other],
    ] as const) {
      if (was) git(fake.origin, "update-ref", there, was);
      fake.instead = [
        (what) => {
          if (!what.includes("service=git-receive-pack")) return undefined;
          git(mirror, "push", "-q", "--no-verify", "--force", fake.origin, `${theirs}:${there}`);
          fake.instead = [];
          return undefined;
        },
      ];
      expect(await forge().push(BRANCH, second, was)).toBe(false);
      expect(remote()).toContain(`${there} ${theirs}`);
    }
  });

  test("a push whose answer got lost counts as done", async () => {
    fake.instead = [
      (what) => {
        if (!what.startsWith("POST") || !what.includes("git-receive-pack")) return undefined;
        git(mirror, "push", "-q", "--no-verify", fake.origin, `${second}:refs/heads/${BRANCH}`);
        return new Response("gone", { status: 502 });
      },
    ];
    expect(await forge().push(BRANCH, second, null)).toBe(true);
  });

  test("never drops commits, and never touches a branch that is not an agent's", async () => {
    await forge().push(BRANCH, second, null);
    expect((await failure(forge().push(BRANCH, other, second))).message).toContain("would drop");
    for (const b of ["main", "agent/", "agent/../main", "agent/a:refs/heads/main", "x/agent/a"])
      await expect(forge().push(b, second, null)).rejects.toThrow("not an agent's branch");
    for (const was of [null, first])
      await expect(forge().push(BRANCH, "main", was)).rejects.toThrow("not a full commit id");
    await expect(forge().push(BRANCH, second, "main")).rejects.toThrow("not a full commit id");
  });

  test("does not push over a commit it cannot compare with", async () => {
    const theirs = git(fake.origin, "commit-tree", "-m", "theirs", "-p", first, `${first}^{tree}`);
    git(fake.origin, "update-ref", `refs/heads/${BRANCH}`, theirs);
    expect((await failure(forge().push(BRANCH, second, theirs))).later).toBeNull();
    expect(remote()).toContain(theirs);
  });

  test("a commit the mirror does not have is an error that waiting does not fix", async () => {
    const e = await failure(forge().push(BRANCH, "a".repeat(40), null));
    expect(e.later).toBeNull();
  });

  test("a refused token does not wait, a forge that is down or slow does", async () => {
    const e = await failure(
      forge({ token: "a-another-token-altogether" }).push(BRANCH, second, null),
    );
    expect(e.later).toBeNull();
    const refs = (make: () => Response | Promise<Response>) => (what: string) =>
      what.includes("/info/refs") ? make() : undefined;
    fake.instead.push(refs(() => new Response("", { status: 503 })));
    expect((await failure(forge().push(BRANCH, second, null))).later).toEqual({ afterMs: 60_000 });
    fake.instead.push(refs(() => new Promise<Response>(() => {})));
    const slow = await failure(forge({ timeoutMs: 300 }).push(BRANCH, second, null));
    expect(slow.later).toEqual({ afterMs: 60_000 });
    const down = forge();
    fake.stop();
    expect((await failure(down.push(BRANCH, second, null))).later).toEqual({ afterMs: 60_000 });
  });

  test("does not take the token along to another address", async () => {
    const seen: (string | null)[] = [];
    using elsewhere = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen.push(req.headers.get("Authorization"));
        return Response.json([]);
      },
    });
    const to = () => Response.redirect(`http://127.0.0.1:${elsewhere.port}/x/info/refs`, 302);
    fake.instead.push(to, to);
    expect((await failure(forge().push(BRANCH, second, null))).later).toBeNull();
    expect((await failure(forge().find(BRANCH))).later).toBeNull();
    expect(seen).toEqual([]);
  });

  test("refuses a wrong address or token without repeating it", () => {
    const said = (over: object) => {
      try {
        forge(over);
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(
      said({ cloneUrl: Object.assign(new URL("http://x@host/a.git"), { password: TOKEN }).href }),
    ).toBe("cloneUrl is not a plain web address");
    expect(said({ api: "git.example.com" })).toBe("api is not a plain web address");
    expect(said({ api: "http://host:99999/x" })).toBe("api is not a plain web address");
    for (const token of ["", "a\n", "a b", "é"])
      expect(said({ token })).toBe("token is empty or not usable");
  });

  test("an answer that is not git's is none, not a branch that is gone", async () => {
    const refs = (body: string) => (what: string) =>
      what.includes("/info/refs") ? new Response(body) : undefined;
    for (const body of ["", "<html>we will be back</html>"])
      for (const was of [null, first]) {
        fake.instead = [refs(body)];
        const e = await failure(forge().push(BRANCH, second, was));
        expect(e.later).toEqual({ afterMs: 60_000 });
      }
  });

  test("a ref that only ends like the branch is another one", async () => {
    const longer = `${second}:refs/heads/refs/heads/${BRANCH}`;
    git(mirror, "push", "-q", "--no-verify", fake.origin, longer);
    expect(await forge().push(BRANCH, second, null)).toBe(true);
    expect(remote()).toContain(`\nrefs/heads/${BRANCH} ${second}`.trim());
    expect(git(fake.origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(second);
  });

  test("a connection that breaks off may work later, for git as for the API", async () => {
    for (const start of ["", "HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n001e"]) {
      using cut = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data(socket) {
            socket.end(start);
          },
        },
      });
      const at = `http://127.0.0.1:${cut.port}`;
      const broken = forge({ api: `${at}/api/v1`, cloneUrl: `${at}/Org/app.git` });
      for (const call of [() => broken.push(BRANCH, second, null), () => broken.pull(1)])
        expect((await failure(call())).later).toEqual({ afterMs: 60_000 });
    }
  });

  test.each([
    [302, null, true],
    [401, null, true],
    [403, null, true],
    [404, null, true],
    [410, null, false],
    [408, { afterMs: 60_000 }, false],
    [429, { afterMs: 60_000 }, false],
    [503, { afterMs: 60_000 }, false],
  ])("git's %d is judged by itself, whatever the address is called", async (status, later, all) => {
    const cloneUrl = fake.access.cloneUrl.replace("app", "certificate");
    fake.instead = [
      (what) => (what.includes("info/refs") ? new Response("", { status }) : undefined),
    ];
    const e = await failure(forge({ cloneUrl }).push(BRANCH, second, null));
    expect(e.later).toEqual(later);
    expect(e.refused).toBe(all);
  });

  describe("a push that the forge's side turns down", () => {
    const hook = (says: string) => {
      const path = join(fake.origin, "hooks", "pre-receive");
      mkdirSync(join(fake.origin, "hooks"), { recursive: true });
      writeFileSync(path, `#!/bin/sh\necho "${says}" >&2\nexit 1\n`);
      chmodSync(path, 0o755);
    };

    test("by its rules is turned down for good", async () => {
      hook("Forgejo: Not allowed to push to protected branch");
      const e = await failure(forge().push(BRANCH, second, null));
      expect(e.message).toContain("[remote rejected]");
      expect(e.later).toBeNull();
      expect(e.refused).toBe(false);
    });

    test("because its own service does not answer may work later", async () => {
      hook("Forgejo: Internal Server Connection Error");
      const e = await failure(forge().push(BRANCH, second, null));
      expect(e.message).toContain("[remote rejected]");
      expect(e.later).toEqual({ afterMs: 60_000 });
    });

    test("because another push holds the branch may work later", async () => {
      const lock = join(fake.origin, "refs", "heads", `${BRANCH}.lock`);
      mkdirSync(join(lock, ".."), { recursive: true });
      writeFileSync(lock, "");
      const e = await failure(forge().push(BRANCH, second, null));
      expect(e.message).toContain("cannot lock ref");
      expect(e.later).toEqual({ afterMs: 60_000 });
      rmSync(lock);
      expect(await forge().push(BRANCH, second, null)).toBe(true);
    });
  });

  test("a push the forge answers with an error and does not make may work later", async () => {
    fake.instead = [
      (what) =>
        what.startsWith("POST") && what.includes("git-receive-pack")
          ? new Response("", { status: 502 })
          : undefined,
    ];
    expect((await failure(forge().push(BRANCH, second, null))).later).toEqual({ afterMs: 60_000 });
    expect(remote()).not.toContain(BRANCH);
  });

  test("a mirror that is not there says so", async () => {
    const e = await failure(forge({ mirror: join(root, "nowhere") }).push(BRANCH, second, null));
    expect(e.message).toContain("not a git repository");
    expect(e.later).toBeNull();
  });
});

describe("forge: the mirror", () => {
  let mine: string;
  const refs = () => git(mine, "for-each-ref", "--format=%(refname) %(objectname)");
  beforeEach(() => {
    mine = join(fake.origin, "mine.git");
  });

  test("is made the first time, then brought up to date, and keeps the runs' own refs", async () => {
    const f = forge({ mirror: mine });
    await f.fetch();
    expect(refs()).toBe(`refs/heads/main ${first}`);

    git(mine, "update-ref", "refs/factory/r-1/work", first);
    git(mirror, "push", "-q", "--no-verify", fake.origin, `${other}:refs/heads/new`);
    git(mirror, "push", "-q", "--no-verify", fake.origin, `${second}:refs/heads/main`);
    await f.fetch();
    expect(refs()).toBe(
      `refs/factory/r-1/work ${first}\nrefs/heads/main ${second}\nrefs/heads/new ${other}`,
    );

    git(fake.origin, "update-ref", "-d", "refs/heads/new");
    git(fake.origin, "update-ref", "refs/heads/main", first);
    await f.fetch();
    expect(refs()).toBe(`refs/factory/r-1/work ${first}\nrefs/heads/main ${first}`);
    for (const a of fake.asked) expect(a.auth).toBe(`token ${TOKEN}`);
  });

  test("is brought up to date by one at a time, and a failed one does not stop the next", async () => {
    const f = forge({ mirror: mine });
    let busy = 0;
    let most = 0;
    const wait = async (what: string) => {
      if (!what.includes("/info/refs")) return undefined;
      most = Math.max(most, ++busy);
      await Bun.sleep(50);
      busy--;
      return new Response("", { status: 503 });
    };
    fake.instead = [wait, wait];
    const [one, two, three] = await Promise.allSettled([f.fetch(), f.fetch(), f.fetch()]);
    expect([one?.status, two?.status, three?.status]).toEqual([
      "rejected",
      "rejected",
      "fulfilled",
    ]);
    expect((one as PromiseRejectedResult).reason.later).toEqual({ afterMs: 60_000 });
    expect(most).toBe(1);
  });

  test("that the forge refuses to give says so", async () => {
    const e = await failure(forge({ mirror: mine, token: "another-token-altogether" }).fetch());
    expect(e.later).toBeNull();
    expect(e.message).not.toContain("another-token-altogether");
  });
});

describe("forge: pull requests", () => {
  test("names the commit of a merge, and of nothing else", async () => {
    const p = { number: 1, title: "x", ref: BRANCH, from: REPO, deleted: second };
    fake.pulls = [
      { ...p, state: "closed", merged: true, made: first },
      { ...p, number: 2, state: "open", merged: false, made: first },
      { ...p, number: 3, state: "closed", merged: true },
    ];
    const made = async (n: number) => (await forge().pull(n)).mergeCommit;
    expect([await made(1), await made(2), await made(3)]).toEqual([first, null, null]);
  });

  test("opens one as a draft, once per branch", async () => {
    const made = await forge().open(BRANCH, "ENG-1: a title", "the body");
    expect(made).toEqual({
      number: 1,
      mergeCommit: null,
      url: "https://forge.example/Org/app/pulls/1",
      title: "WIP: ENG-1: a title",
      open: true,
      merged: false,
      draft: true,
      branch: BRANCH,
      head: second,
    });
    expect(fake.writes).toEqual([
      `POST /pulls ${JSON.stringify({ base: "main", head: BRANCH, title: "WIP: ENG-1: a title", body: "the body" })}`,
    ]);
    expect(await forge().open(BRANCH, "another", "another")).toEqual(made);
    expect(fake.writes.length).toBe(1);
  });

  test("does not take another branch's, a fork's or a closed one for it", async () => {
    const p = { number: 1, title: "x", state: "open", merged: false, ref: BRANCH, from: REPO };
    fake.pulls = [
      { ...p, from: "Somebody/app" },
      { ...p, number: 2, state: "closed" },
    ];
    expect(await forge().find(BRANCH)).toBeNull();
    fake.instead.push((what) =>
      what.startsWith("GET /pulls?")
        ? Response.json([fake.node({ ...p, ref: "agent/eng-11" })])
        : undefined,
    );
    expect(await forge().find(BRANCH)).toBeNull();
    fake.pulls.push({ ...p, number: 3, base: "other" });
    expect(await forge().find(BRANCH)).toBeNull();
    fake.pulls.pop();
    expect((await forge().open(BRANCH, "t", "b")).number).toBe(3);
  });

  test("finds the newest of a ticket, whatever became of it", async () => {
    const p = { number: 1, title: "x", state: "open", merged: false, ref: BRANCH, from: REPO };
    expect(await forge().newestOf(BRANCH)).toBeNull();
    // Its branch is deleted.
    fake.pulls = [{ ...p, number: 3, state: "closed", merged: true, deleted: second }];
    expect(await forge().newestOf(BRANCH)).toMatchObject({ number: 3, open: false, merged: true });
    git(fake.origin, "update-ref", `refs/heads/${BRANCH}-7`, first);
    git(fake.origin, "update-ref", `refs/heads/${BRANCH}-x`, first);
    fake.pulls.push(
      { ...p, number: 5, ref: `${BRANCH}-7` },
      { ...p, number: 6, ref: `${BRANCH}-x` },
      { ...p, number: 7, ref: `${BRANCH}1`, deleted: second },
      { ...p, number: 8, from: "Somebody/app", deleted: second },
      { ...p, number: 9, base: "other", deleted: second },
    );
    expect(await forge().newestOf(BRANCH)).toMatchObject({ number: 5, branch: `${BRANCH}-7` });
  });

  test("one that could not be read is no proof that there is none", async () => {
    const p = { number: 1, title: "x", state: "open", merged: false, ref: BRANCH, from: REPO };
    const list = (...rows: unknown[]) => {
      fake.instead = [(what) => (what.startsWith("GET /pulls?") ? Response.json(rows) : undefined)];
    };
    list(null, fake.node({ ...p, ref: "agent/eng-11" }));
    expect((await failure(forge().open(BRANCH, "t", "b"))).later).toEqual({ afterMs: 60_000 });
    expect(fake.writes).toEqual([]);
    list(null, fake.node(p));
    expect((await failure(forge().newestOf(BRANCH))).later).toEqual({ afterMs: 60_000 });
    list(null, fake.node({ ...p, from: "org/APP" }));
    expect((await forge().find(BRANCH))?.number).toBe(1);
  });

  test("a title with a draft mark gets one, not two", async () => {
    for (const title of ["wip: [WIP] t", "t"]) {
      fake.pulls = [];
      expect((await forge().open(BRANCH, title, "b")).title).toBe("WIP: t");
    }
  });

  test("one opened in the meantime is found, another refusal is an error", async () => {
    fake.instead = [
      (what) => {
        if (what !== "POST /pulls") return undefined;
        fake.pulls.push({
          number: 1,
          title: "x",
          state: "open",
          merged: false,
          ref: BRANCH,
          from: REPO,
        });
        fake.instead = [];
        return undefined;
      },
    ];
    expect((await forge().open(BRANCH, "t", "b")).number).toBe(1);
    fake.pulls = [];
    fake.instead = [
      (what) =>
        what === "POST /pulls" ? Response.json({ message: "no" }, { status: 422 }) : undefined,
    ];
    const e = await failure(forge().open(BRANCH, "t", "b"));
    expect(e).toMatchObject({ status: 422, later: null });
  });
});

describe("forge: the commits of a pull request", () => {
  const commit = (over: object = {}) => ({
    ...{ commit: { author: { email: "a@b.c" } }, parents: [{}], stats: { total: 3 } },
    ...over,
  });

  test("are read to the last page, each with its author and its lines", async () => {
    fake.pulls = [
      { number: 1, title: "x", ref: BRANCH, from: REPO, state: "closed", merged: true },
    ];
    fake.commits = Array.from({ length: 60 }, () => commit());
    fake.commits.push(commit({ parents: [{}, {}], stats: { total: 0 } }));
    const all = await forge().commits(1);
    expect(all.length).toBe(61);
    expect([all[0], all[60]]).toEqual([
      { by: "a@b.c", lines: 3, isMerge: false },
      { by: "a@b.c", lines: 0, isMerge: true },
    ]);
  });

  test("one that cannot be read is an error, and asking again does not help", async () => {
    fake.pulls = [
      { number: 1, title: "x", ref: BRANCH, from: REPO, state: "closed", merged: true },
    ];
    for (const bad of [{ stats: null }, { parents: null }, { commit: null }, { stats: {} }]) {
      fake.commits = [commit(), commit(bad)];
      const e = await failure(forge().commits(1));
      expect([e.message, e.later]).toEqual([
        expect.stringContaining("one could not be read"),
        null,
      ]);
    }
  });
});

describe("forge: reviews", () => {
  const review = (id: number, login: string | null, state: string, over: object = {}) => ({
    ...{ id, user: login === null ? null : { login }, state, body: `${id}` },
    ...{ official: true, dismissed: false, ...over },
  });

  test("count when the forge says so, stand, and are of a person", async () => {
    fake.reviews = [
      review(9, "alice", "REQUEST_CHANGES"),
      review(1, "bob", "APPROVED"),
      review(2, "bob", "REQUEST_REVIEW"),
      review(3, "someone", "REQUEST_CHANGES", { official: false }),
      review(4, "alice", "REQUEST_CHANGES", { dismissed: true }),
      review(5, "Agent-Bot", "REQUEST_CHANGES"),
      review(6, null, "REQUEST_CHANGES"),
      review(7, "bob", "COMMENT", { official: false, body: null }),
      review(8, "bob", "PENDING"),
    ];
    const all = await forge().reviews(1);
    expect(all.map((r) => r.id)).toEqual([1, 3, 4, 5, 6, 7, 9]);
    expect(all.filter((r) => r.stands).map((r) => r.id)).toEqual([1, 9]);
    expect(all.filter((r) => r.asks)).toEqual([
      { id: 9, by: "alice", body: "9", stands: true, asks: true },
    ]);
  });

  test("are read to the last page, and none is passed over", async () => {
    fake.reviews = Array.from({ length: 60 }, (_, i) => review(i + 1, "alice", "APPROVED"));
    expect((await forge().reviews(1)).length).toBe(60);
    const { official, dismissed, ...rest } = review(61, "alice", "REQUEST_CHANGES");
    for (const bad of [{ official }, { dismissed }]) {
      fake.reviews[60] = { ...rest, ...bad };
      expect((await failure(forge().reviews(1))).message).toContain("one could not be read");
    }
  });

  test("give their threads that nobody resolved, each with its answers", async () => {
    const at = (path: string, position: number, original_position = 0) => ({
      ...{ path, position, original_position, resolver: null },
    });
    fake.remarks[3] = [
      { id: 3, user: { login: "bob" }, body: "Yes.", ...at("a.ts", 4) },
      { id: 1, user: { login: "alice" }, body: "Why?", ...at("a.ts", 4) },
      { id: 2, user: { login: "alice" }, body: "Gone", ...at("a.ts", 0, 4) },
      { id: 4, user: { login: "alice" }, body: "Done", ...at("b.ts", 1), resolver: { id: 1 } },
      { id: 5, user: null, body: "It is", ...at("b.ts", 1) },
    ];
    expect(await forge().threads(1, 3)).toEqual([
      {
        ...{ path: "a.ts", line: 4, removed: false },
        said: [
          { by: "alice", text: "Why?" },
          { by: "bob", text: "Yes." },
        ],
      },
      { path: "a.ts", line: 4, removed: true, said: [{ by: "alice", text: "Gone" }] },
    ]);
    expect(await forge().threads(1, 4)).toEqual([]);
  });
});

describe("forge: attachments", () => {
  const file = () => {
    const path = join(root, "x.webm");
    writeFileSync(path, "a page\0 and more");
    return path;
  };

  test("puts a file there under its name, once for each pull request", async () => {
    await forge().attach(3, "criterion-1.webm", file());
    const its = { name: "criterion-1.webm", text: "a page\0 and more" };
    expect(fake.assets).toEqual([{ pull: 3, ...its }]);
    await forge().attach(3, "criterion-1.webm", "/not/there");
    expect(fake.assets).toHaveLength(1);
    await forge().attach(4, "criterion-1.webm", file());
    expect(fake.assets.map((a) => a.pull)).toEqual([3, 4]);
    expect(fake.asked.every((a) => a.auth === `token ${TOKEN}`)).toBe(true);
  });

  test("one that arrived, though the answer was lost, is not sent again", async () => {
    fake.instead = [
      (what) => {
        if (!what.startsWith("POST")) return undefined;
        fake.assets.push({ pull: 3, name: "a.webm", text: "x" });
        return new Response("gone", { status: 502 });
      },
    ];
    expect((await failure(forge().attach(3, "a.webm", file()))).later).not.toBeNull();
    await forge().attach(3, "a.webm", file());
    expect(fake.assets).toHaveLength(1);
  });

  test("a file that is gone, or that the forge does not take, is an error that waiting does not fix", async () => {
    const gone = await failure(forge().attach(3, "a.webm", join(root, "gone.webm")));
    expect(gone).toMatchObject({ later: null, refused: false });
    expect(gone.message).toContain("a.webm for PR 3 is not on this host any more");
    const refuses = (status: number) => [
      (what: string) =>
        what.startsWith("POST") ? new Response("too large", { status }) : undefined,
    ];
    fake.instead = refuses(413);
    expect((await failure(forge().attach(3, "a.webm", file()))).later).toBeNull();
    fake.instead = [
      (what) => (what.startsWith("POST") ? Response.json({ name: "b.webm" }) : undefined),
    ];
    expect((await failure(forge().attach(3, "a.webm", file()))).message).toContain(
      "was not attached under its name",
    );
    fake.instead = [() => Response.json({ message: "no list" })];
    expect((await failure(forge().attach(3, "a.webm", file()))).later).not.toBeNull();
  });
});

describe("forge: labels", () => {
  test("are put on a pull request by name, and those the repo lacks are named", async () => {
    await forge().open(BRANCH, "ENG-1: a title", "b");
    fake.repoLabels = ["needs-design", "other"];
    expect(await forge().label(1, ["needs-design"])).toEqual([]);
    expect(fake.labels[1]).toEqual(["needs-design"]);
    expect(await forge().label(1, ["needs-design", "no-such"])).toEqual(["no-such"]);
    expect(fake.labels[1]).toEqual(["needs-design"]);
  });

  test("count what the pull request has, its other labels and another case too", async () => {
    await forge().open(BRANCH, "ENG-1: a title", "b");
    fake.repoLabels = ["Needs-Design", "other"];
    fake.labels[1] = ["other"];
    expect(await forge().label(1, ["needs-design"])).toEqual([]);
    expect(fake.labels[1]).toEqual(["other", "Needs-Design"]);
  });

  test("are not taken as put on when the forge's answer is no list of them", async () => {
    await forge().open(BRANCH, "ENG-1: a title", "b");
    for (const odd of [{}, null, "x"]) {
      fake.labelAnswer = odd;
      await expect(forge().label(1, ["needs-design"])).rejects.toThrow("labels");
    }
  });
});

describe("forge: bringing a pull request up to its branch", () => {
  beforeEach(async () => {
    await forge().open(BRANCH, "ENG-1: a title", "b");
  });
  const answer = (status: number, then?: () => void) => {
    fake.instead = [
      (what) => {
        if (!what.startsWith("POST /pulls/1/update")) return undefined;
        then?.();
        return new Response(status === 200 ? "" : "{}", { status });
      },
    ];
  };

  test("is merged when the head moves, and current when the forge did nothing", async () => {
    // The merge moves the branch on: the fake shows a head that is set like this.
    answer(200, () => Object.assign(fake.pulls[0] as Pull, { deleted: first }));
    expect(await forge().updateBranch(1)).toBe("merged");
    answer(200);
    expect(await forge().updateBranch(1)).toBe("current");
  });

  test("says a conflict, a refusal and an ending apart, and a refusal pauses nothing", async () => {
    for (const [status, came] of [
      [409, "conflict"],
      [403, "refused"],
      [422, "over"],
    ] as const) {
      answer(status);
      expect(await forge().updateBranch(1)).toBe(came);
    }
    answer(503);
    expect((await failure(forge().updateBranch(1))).later).toEqual({ afterMs: 60_000 });
  });
});

describe("forge: taking a pull request back", () => {
  const pr = () => fake.pulls[0] as Pull;
  const why = "the ticket was closed";
  beforeEach(async () => {
    git(mirror, "push", "-q", "--no-verify", fake.origin, `${second}:refs/heads/${BRANCH}`);
    await forge().open(BRANCH, "ENG-1: a title", "b");
    fake.writes = [];
  });
  const branchThere = () => remote().includes(`refs/heads/${BRANCH} `);

  test("says why on it, closes it and deletes its branch", async () => {
    expect(await forge().withdraw(1, why)).toEqual({ pr: "closed", branch: "deleted", said: true });
    // Closed first, then said once: a retry after a failed close says it no second time.
    expect(fake.writes).toEqual([
      `PATCH /pulls/1 {"state":"closed"}`,
      `POST /issues/1/comments {"body":"Closed by the factory: ${why}, so this pull request will not be merged."}`,
      `DELETE /branches/agent%2Feng-1 {}`,
    ]);
    expect(pr().state).toBe("closed");
    expect(branchThere()).toBe(false);
  });

  test("a branch a person deleted between its read and its delete is gone, not an error", async () => {
    fake.instead = [
      (what) => {
        if (!what.startsWith("DELETE /branches/")) return undefined;
        git(fake.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
        return new Response("not found", { status: 404 });
      },
    ];
    expect(await forge().dropBranch(BRANCH)).toBe("gone");
  });

  test("a branch in a repo the forge hides from the factory is not taken for one that is gone", async () => {
    const e = await failure(forge({ repo: "Org/other" }).dropBranch(BRANCH));
    expect(e).toMatchObject({ status: 404, refused: true });
    // Its own repo, a branch that is not there: gone, and nothing is deleted.
    expect(await forge().dropBranch("agent/eng-9")).toBe("gone");
    expect(fake.writes).toEqual([]);
    // Not the factory's own: refused before anything is asked.
    expect((await failure(forge().dropBranch("main"))).later).toBeNull();
  });

  test("one a person closed only loses its branch, said as that, and a branch gone already is fine", async () => {
    pr().state = "closed";
    fake.timeline.push({
      id: 900,
      type: "close",
      at: "2026-01-01T00:00:09Z",
      user: { login: "alice" },
    });
    expect(await forge().withdraw(1, why)).toEqual({
      pr: "was-closed",
      branch: "deleted",
      said: true,
    });
    expect(fake.writes).toEqual([
      `POST /issues/1/comments {"body":"Branch removed by the factory: ${why}, so its branch was deleted."}`,
      "DELETE /branches/agent%2Feng-1 {}",
    ]);
    // Again: said already, and the branch is gone.
    expect(await forge().withdraw(1, why)).toEqual({
      pr: "was-closed",
      branch: "gone",
      said: true,
    });
    expect(fake.writes).toHaveLength(2);
  });

  test("one the factory closed on a try whose comment did not get there is said as its own close", async () => {
    pr().state = "closed";
    fake.timeline.push({
      id: 900,
      type: "close",
      at: "2026-01-01T00:00:09Z",
      user: { login: "agent-bot" },
    });
    expect(await forge().withdraw(1, why)).toEqual({ pr: "closed", branch: "deleted", said: true });
    expect(fake.writes[0]).toContain("Closed by the factory:");
  });

  test("one whose comment the forge will not take still loses its branch, and says so", async () => {
    fake.instead = [
      (what) =>
        what.startsWith("POST /issues/1/comments")
          ? new Response("locked", { status: 422 })
          : undefined,
    ];
    expect(await forge().withdraw(1, why)).toEqual({
      pr: "closed",
      branch: "deleted",
      said: false,
    });
    expect(branchThere()).toBe(false);
  });

  test("one merged between its read and its close is left as it is", async () => {
    fake.instead = [
      (what) => {
        if (!what.startsWith("PATCH /pulls/1")) return undefined;
        pr().merged = true;
        return new Response("merged", { status: 412 });
      },
    ];
    expect(await forge().withdraw(1, why)).toEqual({ pr: "merged", branch: "gone", said: false });
    expect(branchThere()).toBe(true);
  });

  test("one that was merged is left as it is", async () => {
    pr().merged = true;
    expect(await forge().withdraw(1, why)).toEqual({ pr: "merged", branch: "gone", said: false });
    expect(fake.writes).toEqual([]);
    expect(branchThere()).toBe(true);
  });

  test("one on a branch that is not the factory's is refused, and nothing is changed", async () => {
    pr().ref = "main";
    await expect(forge().withdraw(1, why)).rejects.toThrow("not the factory's");
    expect(fake.writes).toEqual([]);
  });
});

describe("forge: promotion", () => {
  const pr = () => fake.pulls[0] as Pull;
  beforeEach(async () => {
    await forge().open(BRANCH, "ENG-1: a title", "b");
    fake.addRun(second, true);
    fake.writes = [];
  });
  const states = () => fake.writes.map((w) => w.replace("PATCH /pulls/1 ", ""));
  const ALL = ['{"title":"ENG-1: a title"}', '{"state":"closed"}', '{"state":"open"}'];

  test("takes the mark off, then closes and reopens", async () => {
    expect(await forge().promote(1)).toBe(true);
    expect(states()).toEqual(ALL);
    expect(fake.runs.at(-1)?.event_payload).toBe(
      '{"action":"reopened","pull_request":{"draft":false}}',
    );
  });

  test("done once, it changes nothing", async () => {
    await forge().promote(1);
    fake.writes = [];
    expect(await forge().promote(1)).toBe(true);
    expect(fake.writes).toEqual([]);
  });

  for (const action of ["edited", "labeled"])
    test(`a run that a change of kind "${action}" started is not the full one`, async () => {
      pr().title = "ENG-1: a title";
      fake.addRun(second, false, "pull_request", action);
      expect(await forge().promote(1)).toBe(true);
      expect(states()).toEqual(ALL.slice(1));
    });

  test("one the forge has started no run for, just after the push, is not closed: it is asked again", async () => {
    pr().title = "ENG-1: a title";
    fake.runs = [];
    const e = await failure(forge().promote(1, { pushedMsAgo: 5_000 }));
    expect(e.later).toEqual({ afterMs: 60_000 });
    expect(e.message).toContain("started no CI");
    expect(states()).toEqual([]);
  });

  test("one that no run has tested long after the push is closed and opened, which starts one", async () => {
    pr().title = "ENG-1: a title";
    fake.runs = [];
    expect(await forge().promote(1, { pushedMsAgo: PUSH_SEEN_MS })).toBe(true);
    expect(states()).toEqual(ALL.slice(1));
  });

  test("one with a draft's run just after the push is closed and opened at once: the forge has the push", async () => {
    pr().title = "ENG-1: a title";
    expect(await forge().promote(1, { pushedMsAgo: 5_000 })).toBe(true);
    expect(states()).toEqual(ALL.slice(1));
  });

  test("one with only a push's run just after the push waits: that run may come before the pull request has it", async () => {
    pr().title = "ENG-1: a title";
    fake.runs = [];
    fake.addRun(second, false, "push", null as unknown as string);
    const e = await failure(forge().promote(1, { pushedMsAgo: 5_000 }));
    expect(e.later).toEqual({ afterMs: 60_000 });
    expect(states()).toEqual([]);
  });

  test("a full run before a newer draft's is not the last word", async () => {
    fake.addRun(second, false, "pull_request", "synchronized");
    fake.addRun(second, true, "pull_request", "reopened");
    expect(await forge().promote(1)).toBe(true);
    expect(states()).toEqual(ALL);
  });

  for (const action of ["opened", "reopened", "synchronized"])
    test(`a full run that was ${action} is enough`, async () => {
      pr().title = "ENG-1: a title";
      fake.addRun(second, false, "pull_request", action);
      expect(await forge().promote(1)).toBe(true);
      expect(states()).toEqual([]);
    });

  for (const [name, step, result] of [
    ["closes it before the title changes", 1, "closed"],
    ["closes it before the close", 2, "closed"],
    ["merges it before the title changes", 1, "merged"],
    ["merges it before the close", 2, "merged"],
    ["merges it before the reopen", 3, "merged"],
  ] as const)
    test(`if somebody ${name}, that stays`, async () => {
      let n = 0;
      fake.instead = [
        (what) => {
          if (what !== "PATCH /pulls/1" || ++n < step) return undefined;
          fake.instead = [];
          Object.assign(pr(), { state: "closed", merged: result === "merged" });
          const user = { login: "somebody" };
          fake.timeline.push({ id: 900, type: "close", at: "2026-01-01T00:00:09Z", user });
          return undefined;
        },
      ];
      expect(await forge().promote(1)).toBe(false);
      expect(pr().state).toBe("closed");
      expect(fake.timeline.some((e) => e.type === "reopen")).toBe(false);
    });

  for (const [name, path, body] of [
    ["the pull request", "GET /pulls/1", null],
    ["when it was closed", "GET /pulls/1", "no date"],
    ["its history", "GET /issues/1/timeline", null],
    ["a close in its history", "GET /issues/1/timeline", []],
  ] as const)
    test(`closed, and the forge does not say ${name}: an error, and the next try does the rest`, async () => {
      fake.instead = [
        (what) => {
          if (pr().state !== "closed" || !what.startsWith(path)) return undefined;
          return Response.json(body === "no date" ? { ...fake.node(pr()), closed_at: null } : body);
        },
      ];
      expect((await failure(forge().promote(1))).later).toEqual({ afterMs: 60_000 });
      fake.instead = [];
      expect(await forge().promote(1)).toBe(true);
      expect(states()).toEqual(ALL);
    });

  test("somebody reopening it right after the close is no other ending", async () => {
    fake.instead = [
      (what) => {
        if (what === "GET /pulls/1" && pr().state === "closed") pr().state = "open";
        return undefined;
      },
    ];
    expect(await forge().promote(1)).toBe(true);
    expect(pr().state).toBe("open");
  });

  test("a change the forge turns down is an error, unless it is merged", async () => {
    fake.instead = [
      (what) =>
        what === "PATCH /pulls/1" && !pr().title.startsWith("WIP")
          ? new Response("has open dependencies", { status: 412 })
          : undefined,
    ];
    const e = await failure(forge().promote(1));
    expect([e.status, e.later]).toEqual([412, null]);
  });

  test("one that does not open again is an error", async () => {
    let n = 0;
    fake.instead = [
      (what) =>
        what === "PATCH /pulls/1" && ++n === 3
          ? Response.json(fake.node({ ...pr(), state: "closed" }))
          : undefined,
    ];
    expect((await failure(forge().promote(1))).later).toEqual({ afterMs: 60_000 });
  });

  for (const left of [1, 2])
    test(`stopped after step ${left}, it does the rest`, async () => {
      let n = 0;
      fake.instead = [
        (what) =>
          what === "PATCH /pulls/1" && ++n > left ? new Response("", { status: 502 }) : undefined,
      ];
      expect((await failure(forge().promote(1))).later).not.toBeNull();
      expect(fake.writes.length).toBe(left);
      expect(await forge().promote(1)).toBe(true);
      expect(states()).toEqual(ALL);
    });

  test("leaves one that is merged or that somebody else closed", async () => {
    pr().state = "closed";
    const at = "2026-01-01T00:00:09Z";
    fake.timeline = [
      { id: 1, type: "close", at, user: { login: "agent-bot" } },
      { id: 2, type: "reopen", at, user: { login: "agent-bot" } },
      { id: 3, type: "close", at, user: { login: "somebody" } },
      { id: 4, type: "comment", at, user: { login: "agent-bot" } },
    ];
    expect(await forge().promote(1)).toBe(false);
    // An account that is gone was not this one.
    fake.timeline = [{ id: 3, type: "close", at, user: null }];
    expect(await forge().promote(1)).toBe(false);
    pr().state = "open";
    pr().merged = true;
    expect(await forge().promote(1)).toBe(false);
    expect(fake.writes).toEqual([]);
  });

  test("a run that a push started does not count as the full one", async () => {
    fake.addRun(second, false, "push");
    pr().title = "ENG-1: a title";
    await forge().promote(1);
    expect(states()).toEqual(ALL.slice(1));
  });

  test("sees who closed it behind any number of comments, in any spelling", async () => {
    pr().title = "ENG-1: a title";
    pr().state = "closed";
    const comment = { type: "inline", at: "2026-01-01T00:00:01Z", user: { login: "somebody" } };
    const close = { type: "close", at: "2026-01-01T00:00:09Z", user: { login: "somebody" } };
    fake.timeline = [
      { id: 1, ...close, at: "2026-01-01T00:00:01Z", user: { login: "agent-bot" } },
      ...Array.from({ length: 120 }, (_, i) => ({ id: i + 2, ...comment })),
      { id: 200, ...close },
    ];
    expect(await forge().promote(1)).toBe(false);
    expect(fake.writes).toEqual([]);
    fake.timeline.push({ id: 201, ...close, user: { login: "Agent-Bot" } });
    expect(await forge().promote(1)).toBe(true);
    expect(states()).toEqual(['{"state":"open"}']);
  });

  test("takes every mark off at once", async () => {
    pr().title = "WIP: [wip] wip:x";
    expect(await forge().promote(1)).toBe(true);
    expect(pr().title).toBe("x");
  });

  test("a title that still makes it a draft is an error, not a reopened draft", async () => {
    fake.instead = [
      (what) =>
        what === "PATCH /pulls/1"
          ? Response.json(fake.node({ ...pr(), title: "WIP: another mark" }))
          : undefined,
    ];
    expect((await failure(forge().promote(1))).message).toContain("still a draft");
    expect(pr().state).toBe("open");
  });
});

describe("forge: checks", () => {
  test("reads the required ones from the forge", async () => {
    expect(await forge().required()).toEqual(CHECKS);
  });

  test("none, or a pattern, is an error: every commit would pass", async () => {
    for (const p of [
      { enable_status_check: false, status_check_contexts: CHECKS },
      { enable_status_check: true, status_check_contexts: null },
      { enable_status_check: true, status_check_contexts: [] },
      { enable_status_check: true },
    ]) {
      fake.protection = p;
      expect((await failure(forge().required())).message).toContain("no required checks");
    }
    for (const pattern of ["CI / *", "CI ?", "CI [a]", "{CI}", "CI\\"]) {
      fake.protection = { enable_status_check: true, status_check_contexts: [CHECKS[0], pattern] };
      expect((await failure(forge().required())).message).toContain("is a pattern");
    }
  });

  test("without a required check, or a commit, there is no answer", async () => {
    await expect(forge().checks(second, [])).rejects.toThrow("every commit would pass");
    await expect(forge().checks("main", CHECKS)).rejects.toThrow("not a full commit id");
  });

  test("what a draft's run said is no word on the commit", async () => {
    fake.addRun(second, true);
    expect(await say([build, "success"], [gate, "failure"])).toEqual({
      state: "waiting",
      failed: [],
      waiting: CHECKS,
    });
    fake.addRun(second, false, "pull_request", "reopened");
    const target_url = `/${REPO}/actions/runs/102/jobs/1`;
    const full = CHECKS.map((context, i) => ({
      id: i + 11,
      context,
      status: "success",
      target_url,
    }));
    fake.statuses.push(...full);
    expect((await forge().checks(second, CHECKS)).state).toBe("passed");
    (fake.statuses.at(-1) as { status: string }).status = "failure";
    expect((await forge().checks(second, CHECKS)).failed).toEqual([
      { name: gate, status: "failure", run: 102 },
    ]);
  });

  test("a check from somewhere else counts too", async () => {
    await say([build, "success"], [gate, "success"]);
    for (const s of fake.statuses) s.target_url = "";
    expect((await forge().checks(second, CHECKS)).state).toBe("passed");
    (fake.statuses[0] as { status: string }).status = "failure";
    expect((await forge().checks(second, CHECKS)).failed).toEqual([
      { name: build, status: "failure", run: null },
    ]);
  });

  const say = (...rows: [string, string][]) => {
    const target_url = `/${REPO}/actions/runs/101/jobs/1`;
    fake.statuses = rows.map(([context, status], i) => ({
      id: i + 1,
      context,
      status,
      target_url,
    }));
    return forge().checks(second, CHECKS);
  };
  const [build, gate] = CHECKS as [string, string];

  test("passed only when every required one says success", async () => {
    expect(await say([build, "success"], [gate, "success"], ["CI / Other", "failure"])).toEqual({
      state: "passed",
      failed: [],
      waiting: [],
    });
    expect(await say([build, "success"])).toEqual({
      state: "waiting",
      failed: [],
      waiting: [gate],
    });
    expect((await say([build, "success"], [gate, "pending"])).waiting).toEqual([gate]);
  });

  test("what else has spoken counts too where it is asked for", async () => {
    const all = async (...others: [string, string][]) => {
      await say([build, "success"], [gate, "success"], ...others);
      return forge().checks(second, CHECKS, (name) => name !== "Slow / Page (non-blocking)");
    };
    expect((await all(["Slow / Page (non-blocking)", "failure"])).state).toBe("passed");
    expect((await all()).state).toBe("passed");
    expect((await all(["PHP / Unit", "success"], ["PHP / Lint", "skipped"])).state).toBe("passed");
    expect((await all(["PHP / Unit", "warning"])).state).toBe("passed");
    expect(await all(["PHP / Unit", "pending"])).toEqual({
      ...{ state: "waiting", failed: [], waiting: ["PHP / Unit"] },
    });
    for (const status of ["failure", "error"])
      expect(await all(["PHP / Unit", status], ["PHP / Lint", "pending"])).toEqual({
        ...{ state: "failed", waiting: ["PHP / Lint"] },
        failed: [{ name: "PHP / Unit", status, run: 101 }],
      });
  });

  test("of the others, what the newest full run of its workflow says counts", async () => {
    const runOf = (n: number) => `/${REPO}/actions/runs/${n}/jobs/1`;
    const php = "PHP / Unit";
    const ask = () => forge().checks(second, CHECKS, () => true);
    const is = (...rows: [string, string, number][]) => {
      fake.statuses = rows.map(([context, status, run], i) => ({
        ...{ id: i + 1, context, status, target_url: runOf(run) },
      }));
    };
    const draft = fake.addRun(second, true, "pull_request", "opened", "php.yml").index_in_repo;
    const full = fake.addRun(second, false, "pull_request", "reopened", "php.yml").index_in_repo;
    const ci = fake.addRun(second, false).index_in_repo;
    const green: [string, string, number][] = [
      [build, "success", ci],
      [gate, "success", ci],
    ];
    // A draft's run that ends last does not hide what the full one said.
    is(...green, [php, "failure", full], [php, "failure", draft]);
    expect((await ask()).failed).toEqual([{ name: php, status: "failure", run: full }]);
    // A job that only an older run had is nobody's word any more, and one of another workflow stays.
    is(...green, ["PHP / Shard (6)", "failure", full], [php, "pending", full]);
    const later = fake.addRun(second, false, "pull_request", "reopened", "php.yml").index_in_repo;
    expect((await ask()).state).toBe("passed");
    is(...green, ["PHP / Shard (6)", "failure", full], [php, "error", later]);
    expect((await ask()).failed).toEqual([{ name: php, status: "error", run: later }]);
  });

  test("anything else is a failure, also while others are waiting", async () => {
    for (const status of ["failure", "error", "warning", "skipped"])
      expect(await say([build, status])).toEqual({
        state: "failed",
        failed: [{ name: build, status, run: 101 }],
        waiting: [gate],
      });
  });

  test("the newest word on a check counts, in whatever order they come", async () => {
    expect((await say([build, "failure"], [gate, "success"], [build, "success"])).state).toBe(
      "passed",
    );
    fake.statuses.reverse();
    expect((await forge().checks(second, CHECKS)).state).toBe("passed");
  });

  test("reads past the first page", async () => {
    const many = Array.from({ length: 120 }, (_, i): [string, string] => [`x${i}`, "success"]);
    expect((await say(...many, [build, "success"], [gate, "failure"])).state).toBe("failed");
  });

  test("a forge whose pages never end is an error", async () => {
    fake.instead = Array.from({ length: 101 }, () => () => Response.json([{ id: 1 }]));
    expect((await failure(forge().checks(second, CHECKS))).message).toContain("no end");
  });
});

describe("forge: runs, jobs and logs", () => {
  test("lists a commit's runs, newest first, and which skipped the tests as a draft", async () => {
    fake.addRun(second, true);
    fake.addRun(second, false);
    fake.addRun(second, false, "push");
    const workflow = "ci.yml";
    const opened = { event: "pull_request", action: "opened", status: "running", workflow };
    expect(await forge().runs(second)).toEqual([
      { ...opened, id: 3, number: 103, event: "push", action: null, draft: null },
      { ...opened, id: 2, number: 102, draft: false },
      { ...opened, id: 1, number: 101, draft: true },
    ]);
    expect(await forge().runs(first)).toEqual([]);
  });

  test("lists the runs of the protected branch, the newest hundred, without pull requests'", async () => {
    const run = (id: number, over = {}) => ({
      ...{ id, status: "failure", commit_sha: second, trigger_event: "push" },
      ...{ created: "2026-12-13T11:30:00Z", updated: "2026-12-13T12:30:00Z" },
      ...{ html_url: `https://f/runs/${id}`, ...over },
    });
    fake.onMain = [
      run(202, { trigger_event: "schedule" }),
      run(201, { trigger_event: "pull_request" }),
      ...Array.from({ length: 150 }, (_, i) => run(200 - i)),
    ];
    const runs = await forge().branchRuns("ci.yml");
    expect(runs[0]).toEqual({
      ...{ id: 202, commit: second, status: "failure", url: "https://f/runs/202" },
      ...{ at: Date.parse("2026-12-13T11:30:00Z"), updated: "2026-12-13T12:30:00Z" },
    });
    expect([runs.length, runs[1]?.id]).toEqual([99, 200]);
    // One more has started between the two pages, so one is on both.
    const page = fake.onMain.slice(49, 99);
    fake.instead = [];
    fake.onMain = [...fake.onMain.slice(0, 50), ...page];
    expect((await forge().branchRuns("ci.yml")).length).toBe(98);
    for (const wrong of [{ id: "1" }, { commit_sha: "" }, { status: null }, { created: "x" }]) {
      fake.onMain = [run(1, wrong)];
      expect((await failure(forge().branchRuns("ci.yml"))).later).toEqual({ afterMs: 60_000 });
    }
  });

  test.each(["task_id", "attempt"])("does not take a job without its %s for one", async (field) => {
    fake.instead.push(() => Response.json([{ id: 1, attempt: 1, task_id: 1, [field]: undefined }]));
    expect((await failure(forge().jobs(7))).message).toContain("one could not be read");
  });

  test("lists a run's jobs", async () => {
    expect(await forge().jobs(7)).toEqual([
      { id: 70, name: "Build", status: "failure", attempt: 1, ran: true, url: "https://f/70" },
      { id: 71, name: "Gate", status: "skipped", attempt: 1, ran: false, url: "https://f/71" },
    ]);
  });

  test("reads the end of a log, up to the limit, also when the forge sends all of it", async () => {
    fake.logs = { 70: `${"x".repeat(100)}the end`, 71: "" };
    expect(await forge().log(70, 7)).toBe("the end");
    expect(await forge().log(71)).toBe("");
    fake.instead.push(() => new Response(`${"x".repeat(100)}the end`));
    expect(await forge().log(70, 7)).toBe("the end");
    expect((await failure(forge().log(72))).status).toBe(404);
  });

  test("reruns a whole run, once per attempt", async () => {
    await forge().rerun(7, 1);
    expect(fake.writes).toEqual(["POST /actions/runs/7/rerun {}"]);
    await forge().rerun(7, 1);
    fake.seven.status = "failure";
    await forge().rerun(7, 1);
    expect(fake.writes.length).toBe(1);
    await forge().rerun(7, 2);
    expect(fake.writes.length).toBe(2);
  });

  test("a run that is still going can be run again later", async () => {
    for (const status of ["running", "waiting", "blocked", "unknown"]) {
      fake.seven = { attempt: 1, status };
      expect((await failure(forge().rerun(7, 1))).later).toEqual({ afterMs: 60_000 });
    }
    expect(fake.writes).toEqual([]);
  });

  test("a run that does not say what started it is an error, and so is no commit", async () => {
    for (const payload of ["", "null", "{", "{}", '{"pull_request":null}']) {
      fake.addRun(second, false).event_payload = payload;
      expect((await failure(forge().runs(second))).later).toEqual({ afterMs: 60_000 });
      fake.runs = [];
    }
    await expect(forge().runs("")).rejects.toThrow("not a full commit id");
  });
});

describe("forge: failures", () => {
  const PULL = { number: 1, title: "x", state: "open", merged: false, ref: BRANCH, from: REPO };
  const after = (make: () => Response) => {
    fake.instead.push(make);
    return failure(forge().pull(1));
  };

  test("say whether waiting helps, and how long", async () => {
    for (const status of [408, 429, 500, 503])
      expect((await after(() => new Response("", { status }))).later).toEqual({ afterMs: 60_000 });
    const limited = { status: 429, headers: { "Retry-After": "7" } };
    expect((await after(() => new Response("", limited))).later).toEqual({ afterMs: 7_000 });
    expect((await after(() => new Response("<html>"))).later).toEqual({ afterMs: 60_000 });
    fake.instead.push(() => new Promise<Response>(() => {}));
    const slow = await failure(forge({ timeoutMs: 200 }).pull(1));
    fake.instead = [];
    expect(slow.message).toContain("no answer");
    expect(slow.later).toEqual({ afterMs: 60_000 });
    for (const status of [401, 403, 404, 422])
      expect(await after(() => new Response("why", { status }))).toMatchObject({
        status,
        later: null,
      });
  });

  test("say whether the factory is refused, or only what was asked for", async () => {
    for (const [status, refused] of [
      [302, true],
      [401, true],
      [403, true],
      [404, false],
      [409, false],
      [422, false],
    ] as const) {
      fake.instead.push(() => new Response("why", { status }));
      expect((await failure(forge().jobs(7))).refused).toBe(refused);
    }
  });

  test("a 404 is the factory's trouble only when the whole repo is hidden", async () => {
    const f = forge({ repo: "Org/other" });
    expect(await failure(f.jobs(7))).toMatchObject({ status: 404, later: null, refused: true });
    // The head branch was deleted before its pull request was opened.
    const none = (what: string) =>
      what === "POST /pulls" ? new Response("no head", { status: 404 }) : undefined;
    fake.instead = [none];
    const e = await failure(forge().open(BRANCH, "t", "b"));
    expect(e).toMatchObject({ status: 404, later: null, refused: false });
    // Without an answer about the repo, nothing is known.
    fake.instead = [
      (what) => (what.includes("/jobs") ? new Response("", { status: 404 }) : undefined),
      () => new Response("", { status: 503 }),
    ];
    expect((await failure(forge().jobs(7))).later).toEqual({ afterMs: 60_000 });
  });

  test("a pull request is not gone when the factory can see none at all", async () => {
    const off = () => new Response("off", { status: 404 });
    const list = (what: string) => (what.startsWith("GET /pulls?") ? off() : undefined);
    fake.instead = [off, list];
    const e = await failure(forge().pull(1));
    expect(e).not.toBeInstanceOf(PullGone);
    expect(e).toMatchObject({ later: null, refused: true });
    fake.instead = [off, (what) => (list(what) ? new Response("", { status: 502 }) : undefined)];
    expect((await failure(forge().pull(1))).later).toEqual({ afterMs: 60_000 });
  });

  test("a pull request is gone only when the forge still shows its repo", async () => {
    const gone = await failure(forge().pull(1));
    expect(gone).toBeInstanceOf(PullGone);
    expect(gone.later).toBeNull();
    const hidden = await failure(forge({ repo: "Org/other" }).pull(1));
    expect(hidden).not.toBeInstanceOf(PullGone);
    expect(hidden.refused).toBe(true);
    fake.pulls = [PULL];
    const down = await after(() => new Response("", { status: 503 }));
    expect(down).not.toBeInstanceOf(PullGone);
  });

  test("an answer in another shape is an error that names the request", async () => {
    const f = forge();
    const calls: [string, unknown[], () => Promise<unknown>][] = [
      [
        "/pulls/1",
        [null, {}, { number: 1 }, [], { ...fake.node(PULL), head: { sha: "" } }],
        () => f.pull(1),
      ],
      ["/pulls?", [null, {}, "x"], () => f.find(BRANCH)],
      ["/pulls", [null, {}], () => f.open(BRANCH, "t", "b")],
      ["/branches/main", [null, {}, []], () => f.required()],
      ["/statuses", [null, {}], () => f.checks(second, CHECKS)],
      ["/actions/runs?", [null, {}, { workflow_runs: null }], () => f.runs(second)],
      ["/actions/runs/7/jobs", [null, {}], () => f.jobs(7)],
      ["/actions/runs/7", [null, {}], () => f.rerun(7, 1)],
    ];
    for (const [path, bodies, call] of calls)
      for (const body of bodies) {
        const method = call.toString().includes("open") ? "POST" : "GET";
        const at = (what: string) =>
          what.startsWith(`${method} `) &&
          (path.endsWith("?")
            ? what.includes(path)
            : (what.split("?")[0] as string).endsWith(path));
        fake.instead = [(what) => (at(what) ? Response.json(body) : undefined)];
        const e = await failure(call());
        expect([path, e.later]).toEqual([path, { afterMs: 60_000 }]);
        expect(e.message).toContain(path.replace("?", ""));
      }
  });

  test("a web page is no log", async () => {
    fake.logs = { 70: "the end" };
    const headers = { "Content-Type": "text/html; charset=utf-8" };
    fake.instead.push(() => new Response("<html>we will be back</html>", { headers }));
    expect((await failure(forge().log(70))).later).toEqual({ afterMs: 60_000 });
  });

  test("a range the forge refuses is only an empty log when one was asked for", async () => {
    const e = await after(() => new Response("", { status: 416 }));
    expect([e.status, e.later]).toEqual([416, null]);
  });

  test("no message repeats the token, or goes on for pages", async () => {
    const e = await after(() => new Response(`bad ${TOKEN} ${"x".repeat(9_000)}`, { status: 400 }));
    expect(e.message).toStartWith("forge GET /pulls/1: 400 bad [REDACTED] x");
    expect(e.message.length).toBe(500);
    // Nor half of another secret, where it is cut.
    const half = `${"x".repeat(460)}${keepSecret("forge-other-secret-0123")}`;
    const cut = await after(() => new Response(half, { status: 400 }));
    expect(cut.message).not.toContain("forge-other");
    // And the token is known to all from the start, whoever read it.
    expect(redact(TOKEN)).toBe("[REDACTED]");
  });
});
