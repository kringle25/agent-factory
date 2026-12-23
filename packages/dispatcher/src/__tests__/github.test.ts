import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubForge, RECORDINGS, statusOf } from "../github";
import { ForgeError, PullGone } from "../providers";
import { GitHub, git, REPO, TOKEN } from "./github-fake";

const root = mkdtempSync(join(tmpdir(), "af-github-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let gh: GitHub;
let forge: GitHubForge;
let main: string;
let n = 0;

/** A commit of `parent` with one more file, made in the origin itself. */
const commitOn = (parent: string, name: string): string => {
  const work = join(root, `work-${++n}`);
  git(root, "clone", "-q", gh.origin, work);
  git(work, "checkout", "-q", parent);
  Bun.spawnSync(["sh", "-c", `echo ${name} > ${name}`], { cwd: work });
  git(work, "add", name);
  git(work, "commit", "-q", "-m", name);
  const sha = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", gh.origin, `HEAD:refs/heads/tmp-${n}`);
  return sha;
};

beforeEach(async () => {
  gh?.stop();
  gh = new GitHub(join(root, `origin-${++n}`));
  const work = join(root, `seed-${n}`);
  git(root, "init", "-q", "-b", "main", work);
  Bun.spawnSync(["sh", "-c", "echo hi > README"], { cwd: work });
  git(work, "add", "README");
  git(work, "commit", "-q", "-m", "first");
  git(work, "push", "-q", gh.origin, "main");
  main = git(work, "rev-parse", "HEAD");
  forge = new GitHubForge({ ...gh.access, mirror: join(root, `mirror-${n}.git`) });
  // GitHub merges after its 202 in seconds; the stand-in at once.
  (forge as unknown as { updateWait: { tries: number; everyMs: number } }).updateWait = {
    tries: 2,
    everyMs: 1,
  };
  await forge.fetch();
});

/** The first pull request of the stand-in, which each test that reads it has made. */
const pull0 = () => {
  const p = gh.pulls[0];
  if (!p) throw new Error("the stand-in has no pull request");
  return p;
};
const eventsOf = (number: number) => {
  gh.events[number] ??= [];
  return gh.events[number];
};

/** A branch of the factory's at a commit of its own, pushed by the forge, and a pull request of it. */
const opened = async (branch = "agent/eng-1", draft = true) => {
  const commit = commitOn(main, branch.replaceAll("/", "-"));
  await forge.fetch();
  git(gh.origin, "update-ref", `refs/heads/${branch}`, commit);
  gh.pulls.push({
    number: gh.pulls.length + 1,
    title: "Make it",
    state: "open",
    merged: false,
    draft,
    ref: branch,
  });
  return { commit, number: gh.pulls.length };
};

describe("the client", () => {
  test.each([
    [{ api: "ftp://x" }, "api is not a plain web address"],
    [{ cloneUrl: "https://u:p@github.com/x" }, "cloneUrl is not a plain web address"],
    [{ token: "" }, "token is empty"],
    [{ repo: "no-slash" }, "repo is not owner/name"],
  ])("refuses %p", (change, says) => {
    expect(() => new GitHubForge({ ...gh.access, mirror: "/tmp/m", ...change })).toThrow(says);
  });

  test("a run's state is told in the dispatcher's words", () => {
    expect(statusOf("queued", null)).toBe("waiting");
    expect(statusOf("in_progress", null)).toBe("running");
    for (const c of ["success", "skipped", "cancelled"]) expect(statusOf("completed", c)).toBe(c);
    for (const c of ["failure", "timed_out", "startup_failure", "action_required", null])
      expect(statusOf("completed", c)).toBe("failure");
  });
});

describe("branches", () => {
  test("pushes an agent's branch with git's Basic token, and only an agent's", async () => {
    const commit = commitOn(main, "a");
    await forge.fetch();
    expect(await forge.push("agent/eng-1", commit, null)).toBe(true);
    expect(await forge.headOf("agent/eng-1")).toBe(commit);
    // Again, it is there already.
    expect(await forge.push("agent/eng-1", commit, null)).toBe(true);
    await expect(forge.push("main", commit, null)).rejects.toThrow("not an agent's branch");
    await expect(forge.push("agent/eng-1", "abc", null)).rejects.toThrow("not a full commit id");
    const gitAsked = gh.asked.filter((a) => a.what.includes(".git/"));
    expect(gitAsked.every((a) => a.auth?.startsWith("Basic "))).toBe(true);
  });

  test("a branch somebody else moved stays as it is", async () => {
    const mine = commitOn(main, "mine");
    const theirs = commitOn(main, "theirs");
    await forge.fetch();
    git(gh.origin, "update-ref", "refs/heads/agent/eng-2", theirs);
    expect(await forge.push("agent/eng-2", mine, main)).toBe(false);
    expect(await forge.headOf("agent/eng-2")).toBe(theirs);
  });

  test("deletes a branch of its own, and nothing else", async () => {
    git(gh.origin, "update-ref", "refs/heads/agent/eng-3", main);
    expect(await forge.dropBranch("agent/eng-3")).toBe("deleted");
    expect(await forge.dropBranch("agent/eng-3")).toBe("gone");
    await expect(forge.dropBranch("main")).rejects.toThrow("not the factory's to delete");
    await expect(forge.dropBranch(RECORDINGS)).rejects.toThrow("not the factory's to delete");
  });
});

describe("pull requests", () => {
  test("opens one as GitHub's draft, without a mark in its title, and once", async () => {
    git(gh.origin, "update-ref", "refs/heads/agent/eng-4", main);
    const pr = await forge.open("agent/eng-4", "WIP: Make it", "body");
    expect(pr).toMatchObject({ draft: true, title: "Make it", open: true, branch: "agent/eng-4" });
    expect((await forge.open("agent/eng-4", "Make it", "x")).number).toBe(pr.number);
    expect(gh.pulls).toHaveLength(1);
    expect(await forge.find("agent/eng-4")).toMatchObject({ number: pr.number });
    expect(await forge.newestOf("agent/eng-4")).toMatchObject({ number: pr.number });
    expect(await forge.openOf("agent/eng-4")).toHaveLength(1);
  });

  test("one opened meanwhile is the one", async () => {
    const { number } = await opened("agent/eng-5", true);
    gh.instead.push((w) =>
      w.startsWith("GET /repos/org/app/pulls?") ? Response.json([]) : undefined,
    );
    expect((await forge.open("agent/eng-5", "Make it", "b")).number).toBe(number);
  });

  test("a number that is not there is PullGone, while the repo answers", async () => {
    await expect(forge.pull(99)).rejects.toBeInstanceOf(PullGone);
  });

  test("puts on only the labels the repo has, and never makes one", async () => {
    const { number } = await opened();
    expect(await forge.label(number, ["agent-made", "bug", "no-such"])).toEqual(["no-such"]);
    expect(gh.labels).not.toContain("no-such");
    expect(gh.pullLabels[number]).toEqual(["agent-made", "Bug"]);
    expect(await forge.label(number, ["no-such"])).toEqual(["no-such"]);
  });

  test("attaches a file on its recordings branch, and links it once", async () => {
    const { number } = await opened();
    const file = join(root, "rec.webm");
    await Bun.write(file, "video");
    await forge.attach(number, "rec.webm", file);
    await forge.attach(number, "rec.webm", file);
    expect(await forge.headOf(RECORDINGS)).toBe(main);
    expect(gh.contents.get(`${RECORDINGS}:pr-${number}/rec.webm`)).toBe(
      Buffer.from("video").toString("base64"),
    );
    const said = gh.comments.get(number) ?? [];
    expect(said).toHaveLength(1);
    expect(said[0]?.body).toContain(`Attached by the factory: [rec.webm](`);
    await expect(forge.attach(number, "gone.webm", join(root, "none"))).rejects.toThrow(
      "is not on this host any more",
    );
    await expect(forge.attach(number, "../x", file)).rejects.toThrow("not a plain file name");
  });

  test("promotes a draft by GitHub's own mark, and sees that its full run started", async () => {
    const { number } = await opened();
    pull0().title = "WIP: Make it";
    expect(await forge.promote(number)).toBe(true);
    expect(gh.pulls[0]).toMatchObject({ draft: false, title: "Make it" });
    const marks = () => gh.asked.filter((a) => a.what === "POST /graphql").length;
    expect(marks()).toBe(1);
    // Ready already, with its run: nothing more is asked of GitHub.
    expect(await forge.promote(number)).toBe(true);
    expect(marks()).toBe(1);
  });

  test("ready without a run of its own: waited for, then a close and a reopen starts one", async () => {
    const { number } = await opened();
    gh.runsOnReady = false;
    const e = await forge.promote(number).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.later).not.toBeNull();
    expect(e.message).toContain("no full CI run");
    // Long after it was marked ready, the reopen is what is left.
    for (const ev of gh.events[number] ?? []) ev.created_at = "2026-01-01T00:00:00Z";
    expect(await forge.promote(number)).toBe(true);
    expect(gh.events[number]?.map((ev) => ev.event)).toEqual([
      "ready_for_review",
      "closed",
      "reopened",
    ]);
  });

  test("a merged one, or one somebody else closed, is not promoted", async () => {
    const { number } = await opened();
    pull0().merged = true;
    pull0().state = "closed";
    expect(await forge.promote(number)).toBe(false);
    pull0().merged = false;
    gh.events[number] = [{ id: 1, event: "closed", actor: { login: "a-person" } }];
    expect(await forge.promote(number)).toBe(false);
    // The factory's own close it may undo.
    eventsOf(number).push({ id: 2, event: "closed", actor: { login: "agent-bot" } });
    expect(await forge.promote(number)).toBe(true);
    expect(gh.pulls[0]?.state as string).toBe("open");
  });

  test.each<
    [
      { status: number; message?: string; moves?: boolean },
      Awaited<ReturnType<GitHubForge["updateBranch"]>>,
    ]
  >([
    [{ status: 202, moves: true }, "merged"],
    [{ status: 422, message: "There are no new commits on the base branch." }, "current"],
    [{ status: 422, message: "merge conflict between base and head" }, "conflict"],
    [{ status: 403, message: "Resource not accessible by integration" }, "refused"],
  ])("updates its branch: %p is %p", async (answer, is) => {
    const { number } = await opened();
    gh.update = answer;
    expect(await forge.updateBranch(number)).toBe(is);
  });

  test("a closed one's branch is not updated: GitHub would say conflict", async () => {
    const { number } = await opened();
    pull0().state = "closed";
    expect(await forge.updateBranch(number)).toBe("over");
  });

  test("starts CI anew by a close and a reopen", async () => {
    const { number } = await opened();
    expect(await forge.reopen(number)).toBe(true);
    expect(gh.events[number]?.map((e) => e.event)).toEqual(["closed", "reopened"]);
    pull0().merged = true;
    expect(await forge.reopen(number)).toBe(false);
  });

  test("takes one back: closes it, says why once, and deletes its branch", async () => {
    const { number } = await opened();
    expect(await forge.withdraw(number, "its ticket was closed")).toEqual({
      pr: "closed",
      branch: "deleted",
      said: true,
    });
    expect(gh.comments.get(number)?.[0]?.body).toContain(
      "Closed by the factory: its ticket was closed",
    );
    expect(await forge.withdraw(number, "its ticket was closed")).toMatchObject({
      pr: "closed",
      branch: "gone",
    });
    expect(gh.comments.get(number)).toHaveLength(1);
  });

  test("never takes back one on a branch that is not its own", async () => {
    gh.pulls.push({
      number: 1,
      title: "x",
      state: "open",
      merged: false,
      draft: false,
      ref: "main",
    });
    await expect(forge.withdraw(1, "why")).rejects.toThrow("not the factory's");
  });
});

describe("CI", () => {
  test("required checks come from the branch's protection and its rulesets together", async () => {
    gh.protection = { required_status_checks: { contexts: ["build"] } };
    gh.rules = [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "gate" }] },
      },
      { type: "pull_request" },
    ];
    expect((await forge.required()).toSorted()).toEqual(["build", "gate"]);
    gh.protection = null;
    gh.rules = [];
    await expect(forge.required()).rejects.toThrow("has no required checks");
  });

  test("a run's number is its id, and whether it was a draft's is what its pull request was then", async () => {
    const { commit, number } = await opened();
    gh.events[number] = [
      { id: 1, event: "ready_for_review", actor: null, created_at: "2026-12-23T07:30:00Z" },
    ];
    // The draft's run of a workflow whose gate passes on drafts: by its outcome a full run.
    gh.addRun(commit, { created_at: "2026-12-23T07:00:00Z" });
    gh.addRun(commit, {
      status: "in_progress",
      conclusion: null,
      created_at: "2026-12-23T08:00:00Z",
    });
    gh.addRun(commit, { event: "push", created_at: "2026-12-23T08:00:00Z" });
    gh.addRun(commit, { pull_requests: [], created_at: "2026-12-23T08:00:00Z" });
    const runs = await forge.runs(commit);
    expect(runs.map((r) => [r.number === r.id, r.status, r.draft])).toEqual([
      [true, "success", true],
      [true, "success", null],
      [true, "running", false],
      [true, "success", true],
    ]);
    expect(runs[0]?.workflow).toBe("ci.yml");
  });

  test("a pull request turned back into a draft has draft runs after that", async () => {
    const { commit, number } = await opened("agent/eng-9", false);
    gh.events[number] = [
      { id: 1, event: "convert_to_draft", actor: null, created_at: "2026-12-23T07:30:00Z" },
    ];
    gh.addRun(commit, { created_at: "2026-12-23T07:00:00Z" });
    gh.addRun(commit, { created_at: "2026-12-23T08:00:00Z" });
    expect((await forge.runs(commit)).map((r) => r.draft)).toEqual([true, false]);
  });

  test("a draft's checks speak for nothing, even one that passed, and the full run's do", async () => {
    const { commit, number } = await opened();
    gh.events[number] = [
      { id: 1, event: "ready_for_review", actor: null, created_at: "2026-12-23T07:30:00Z" },
    ];
    const draft = gh.addRun(commit, { created_at: "2026-12-23T07:00:00Z" });
    gh.checkRuns = [
      {
        id: 1,
        name: "gate",
        status: "completed",
        conclusion: "success",
        details_url: `${draft.html_url}/job/1`,
      },
    ];
    expect(await forge.checks(commit, ["gate"])).toMatchObject({
      state: "waiting",
      waiting: ["gate"],
    });
    expect(gh.asked.some((a) => a.what.includes("/check-runs?filter=all"))).toBe(true);
    const full = gh.addRun(commit, { created_at: "2026-12-23T08:00:00Z" });
    gh.checkRuns.push({
      id: 2,
      name: "gate",
      status: "completed",
      conclusion: "failure",
      details_url: `${full.html_url}/job/2`,
    });
    expect(await forge.checks(commit, ["gate"])).toEqual({
      state: "failed",
      failed: [{ name: "gate", status: "failure", run: full.id }],
      waiting: [],
    });
    gh.checkRuns.push({
      id: 3,
      name: "gate",
      status: "completed",
      conclusion: "success",
      details_url: `${full.html_url}/job/3`,
    });
    expect((await forge.checks(commit, ["gate"])).state).toBe("passed");
  });

  test("a pull request's run speaks for a name before a push's run of the same job", async () => {
    const { commit } = await opened("agent/eng-10", false);
    const pull = gh.addRun(commit);
    const push = gh.addRun(commit, { event: "push" });
    // The push's job reported first, with the smaller id.
    gh.checkRuns = [
      {
        id: 1,
        name: "test",
        status: "completed",
        conclusion: "success",
        details_url: `${push.html_url}/job/1`,
      },
      {
        id: 2,
        name: "test",
        status: "completed",
        conclusion: "failure",
        details_url: `${pull.html_url}/job/2`,
      },
    ];
    expect((await forge.checks(commit, ["test"])).state).toBe("failed");
  });

  test("of one name in a check run and a status, the worse counts; neutral and skipped pass", async () => {
    const { commit } = await opened("agent/eng-11", false);
    const run = gh.addRun(commit);
    gh.checkRuns = [
      {
        id: 1,
        name: "build",
        status: "completed",
        conclusion: "failure",
        details_url: `${run.html_url}/job/1`,
      },
      {
        id: 2,
        name: "docs",
        status: "completed",
        conclusion: "neutral",
        details_url: `${run.html_url}/job/2`,
      },
      {
        id: 3,
        name: "paths",
        status: "completed",
        conclusion: "skipped",
        details_url: `${run.html_url}/job/3`,
      },
    ];
    // A status with a larger id says nothing about being newer: its ids are of their own.
    gh.statuses = [{ id: 999, context: "build", state: "success", target_url: null }];
    expect(await forge.checks(commit, ["build"])).toMatchObject({ state: "failed" });
    expect(await forge.checks(commit, ["docs", "paths"])).toMatchObject({ state: "passed" });
  });

  test("a commit status counts as a check run does, and only the others asked for", async () => {
    gh.statuses = [
      { id: 1, context: "deploy", state: "success", target_url: null },
      { id: 2, context: "lint", state: "error", target_url: null },
      { id: 3, context: "extra", state: "pending", target_url: null },
    ];
    expect(await forge.checks(main, ["deploy"])).toMatchObject({ state: "passed" });
    expect(
      await forge.checks(main, ["deploy"], (n) => n === "lint" || n === "extra"),
    ).toMatchObject({
      state: "failed",
      failed: [{ name: "lint", status: "failure" }],
      waiting: ["extra"],
    });
    await expect(forge.checks(main, [])).rejects.toThrow("without a required check");
  });

  test("runs of the protected branch leave out those of pull requests", async () => {
    gh.addRun(main, { event: "push" });
    gh.addRun(main, { event: "pull_request" });
    const runs = await forge.branchRuns("ci.yml");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ commit: main, status: "success" });
  });

  test("jobs, and the end of a log that comes from elsewhere, without the token", async () => {
    const run = gh.addRun(main, { conclusion: "failure" });
    gh.jobs[run.id] = [
      {
        id: 71,
        name: "test",
        status: "completed",
        conclusion: "failure",
        run_attempt: 2,
        runner_name: "r1",
        started_at: "x",
        html_url: "u",
      },
      {
        id: 72,
        name: "gate",
        status: "completed",
        conclusion: "skipped",
        run_attempt: 2,
        runner_name: null,
        started_at: null,
        html_url: "u",
      },
    ];
    expect(await forge.jobs(run.id)).toEqual([
      { id: 71, name: "test", status: "failure", attempt: 2, ran: true, url: "u" },
      { id: 72, name: "gate", status: "skipped", attempt: 2, ran: false, url: "u" },
    ]);
    gh.logs[71] = `${"x".repeat(100)}the end`;
    expect(await forge.log(71, 7)).toBe("the end");
    const blob = gh.asked.find((a) => a.what.startsWith("GET /blob/"));
    expect(blob?.auth).toBeNull();
  });

  test("runs a finished run again once, after the attempt it was at", async () => {
    const run = gh.addRun(main, { conclusion: "failure" });
    await forge.rerun(run.id, 1);
    expect(run.run_attempt).toBe(2);
    // It ran again already.
    await forge.rerun(run.id, 1);
    expect(run.run_attempt).toBe(2);
    await expect(forge.rerun(run.id, 2)).rejects.toThrow("not finished");
  });

  test("a pull request's commits, each with its lines", async () => {
    const { commit, number } = await opened();
    gh.commitStats[commit] = 12;
    expect(await forge.commits(number)).toEqual([
      { by: "agent-bot@example.invalid", lines: 12, isMerge: false },
    ]);
  });
});

describe("reviews", () => {
  test("stands: the last approval or request for changes of one who may write, not dismissed", async () => {
    const { number } = await opened();
    gh.permissions = { maintainer: "write", reader: "read", gone: "admin" };
    gh.reviews[number] = [
      { id: 1, user: { login: "maintainer" }, state: "CHANGES_REQUESTED", body: "fix it" },
      { id: 2, user: { login: "reader" }, state: "CHANGES_REQUESTED", body: "nope" },
      { id: 3, user: { login: "maintainer" }, state: "COMMENTED", body: "and" },
      { id: 4, user: { login: "agent-bot" }, state: "APPROVED", body: "" },
      { id: 5, user: { login: "gone" }, state: "CHANGES_REQUESTED", body: "x" },
      { id: 6, user: { login: "gone" }, state: "DISMISSED", body: "" },
      { id: 7, user: { login: "stranger" }, state: "APPROVED", body: "" },
      { id: 8, user: null, state: "PENDING", body: "" },
    ];
    const stand = (await forge.reviews(number)).map((r) => [r.id, r.stands, r.asks]);
    expect(stand).toEqual([
      [1, true, true],
      [2, false, false],
      [3, false, false],
      [4, false, false],
      [5, false, false],
      [6, false, false],
      [7, false, false],
    ]);
  });

  test("threads: those the review began, unresolved, with every answer", async () => {
    const { number } = await opened();
    const said = (review: number, body: string) => ({
      author: { login: "maintainer" },
      body,
      pullRequestReview: { databaseId: review },
    });
    gh.threads[number] = [
      {
        isResolved: false,
        path: "a.ts",
        line: 3,
        originalLine: 3,
        diffSide: "RIGHT",
        comments: { nodes: [said(9, "why"), said(10, "because")] },
      },
      {
        isResolved: true,
        path: "b.ts",
        line: 1,
        originalLine: 1,
        diffSide: "RIGHT",
        comments: { nodes: [said(9, "done")] },
      },
      {
        isResolved: false,
        path: "c.ts",
        line: null,
        originalLine: 5,
        diffSide: "LEFT",
        comments: { nodes: [said(9, "gone line")] },
      },
      {
        isResolved: false,
        path: "d.ts",
        line: 2,
        originalLine: 2,
        diffSide: "RIGHT",
        comments: { nodes: [said(11, "other")] },
      },
    ];
    expect(await forge.threads(number, 9)).toEqual([
      {
        path: "a.ts",
        line: 3,
        removed: false,
        said: [
          { by: "maintainer", text: "why" },
          { by: "maintainer", text: "because" },
        ],
      },
      { path: "c.ts", line: 5, removed: true, said: [{ by: "maintainer", text: "gone line" }] },
    ]);
  });
});

describe("what GitHub answers when it does not do it", () => {
  test("a rate limit is for later, by when it resets", async () => {
    gh.instead.push(() =>
      Response.json(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": `${Math.floor(Date.now() / 1000) + 600}`,
          },
        },
      ),
    );
    const e = await forge.pull(1).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.later.afterMs).toBeGreaterThan(500_000);
    expect(e.refused).toBe(false);
  });

  test("a 429 says when to come back, and a 5xx is for soon", async () => {
    gh.instead.push(() => new Response("slow", { status: 429, headers: { "Retry-After": "7" } }));
    expect((await forge.pull(1).catch((x) => x)).later.afterMs).toBe(7000);
    gh.instead.push(() => new Response("down", { status: 502 }));
    expect((await forge.pull(1).catch((x) => x)).later.afterMs).toBe(60_000);
  });

  test("a refused token is the factory's access, and so is a hidden repo", async () => {
    gh.instead.push(() => Response.json({ message: "Bad credentials" }, { status: 401 }));
    expect((await forge.pull(1).catch((x) => x)).refused).toBe(true);
    // The pull request and the repo both answer 404: the repo is hidden from it.
    gh.instead.push(
      () => Response.json({ message: "Not Found" }, { status: 404 }),
      () => Response.json({ message: "Not Found" }, { status: 404 }),
    );
    const e = await forge.pull(1).catch((x) => x);
    expect(e).not.toBeInstanceOf(PullGone);
    expect(e.refused).toBe(true);
  });

  test("a GraphQL error is told, and no token reaches an error message", async () => {
    const { number } = await opened();
    pull0().number = 77;
    gh.instead.push((w) =>
      w === `GET /repos/${REPO}/pulls/${number}`
        ? Response.json({ ...gh.node({ ...pull0(), number }), node_id: "PR_404" })
        : undefined,
    );
    const e = await forge.promote(number).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(`${e.message}`).not.toContain(TOKEN);
  });
});

describe("the review's cases", () => {
  test("an update GitHub took but has not merged yet is for later, never merged", async () => {
    const { number } = await opened();
    gh.update = { status: 202, moves: false };
    const e = await forge.updateBranch(number).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.later).not.toBeNull();
  });

  test("a head that moved under the update is for later, and a rate limit is no refusal", async () => {
    const { number } = await opened();
    gh.update = { status: 422, message: "expected head sha didn't match current head ref." };
    expect((await forge.updateBranch(number).catch((x) => x)).later).not.toBeNull();
    gh.update = { status: 202, moves: true };
    gh.instead.push((w) =>
      w.includes("/update-branch")
        ? Response.json(
            { message: "You have exceeded a secondary rate limit" },
            { status: 403, headers: { "Retry-After": "30" } },
          )
        : undefined,
    );
    const limited = await forge.updateBranch(number).catch((x) => x);
    expect(limited).toBeInstanceOf(ForgeError);
    expect(limited.later.afterMs).toBe(30_000);
  });

  test("a 404 while the repo's own probe is rate limited is for later, not the factory's access", async () => {
    gh.instead.push(
      (w) =>
        w.startsWith(`GET /repos/${REPO}/pulls/5`)
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
      () => new Response("slow", { status: 429, headers: { "Retry-After": "9" } }),
    );
    const e = await forge.pull(5).catch((x) => x);
    expect(e.refused).toBe(false);
    expect(e.later.afterMs).toBe(9000);
  });

  test("a rate limit is known by its headers alone, or by its text alone", async () => {
    gh.instead.push(() =>
      Response.json(
        { message: "nope" },
        { status: 403, headers: { "x-ratelimit-remaining": "0" } },
      ),
    );
    expect((await forge.pull(1).catch((x) => x)).later).not.toBeNull();
    gh.instead.push(() =>
      Response.json({ message: "API rate limit exceeded for user" }, { status: 403 }),
    );
    expect((await forge.pull(1).catch((x) => x)).later).not.toBeNull();
    gh.instead.push(() => Response.json({ message: "Must have admin rights" }, { status: 403 }));
    const refused = await forge.pull(1).catch((x) => x);
    expect([refused.later, refused.refused]).toEqual([null, true]);
  });

  test("a repo that moved answers every call with a redirect: the factory's access", async () => {
    gh.instead.push(
      () =>
        new Response(null, {
          status: 301,
          headers: { Location: "https://api.github.com/repositories/1" },
        }),
      () =>
        new Response(null, {
          status: 301,
          headers: { Location: "https://api.github.com/repositories/1" },
        }),
    );
    expect((await forge.pull(1).catch((x) => x)).refused).toBe(true);
  });

  test("GraphQL says what kind of failure: gone, not allowed, or limited", async () => {
    const { number } = await opened();
    const said = (type: string) => () => Response.json({ errors: [{ type, message: type }] });
    gh.instead.push((w) => (w === "POST /graphql" ? said("NOT_FOUND")() : undefined));
    const gone = await forge.promote(number).catch((x) => x);
    expect([gone.status, gone.later]).toEqual([404, null]);
    gh.instead.push((w) => (w === "POST /graphql" ? said("FORBIDDEN")() : undefined));
    const forbidden = await forge.promote(number).catch((x) => x);
    expect([forbidden.refused, forbidden.later]).toEqual([true, null]);
    gh.instead.push((w) => (w === "POST /graphql" ? said("RATE_LIMITED")() : undefined));
    expect((await forge.promote(number).catch((x) => x)).later).not.toBeNull();
  });

  test("a log GitHub no longer keeps is empty; a refused one is the factory's access", async () => {
    gh.instead.push((w) =>
      w.includes("/actions/jobs/81/logs") ? new Response("Gone", { status: 410 }) : undefined,
    );
    expect(await forge.log(81)).toBe("");
    gh.instead.push((w) =>
      w.includes("/actions/jobs/82/logs")
        ? Response.json({ message: "Bad credentials" }, { status: 401 })
        : undefined,
    );
    expect((await forge.log(82).catch((x) => x)).refused).toBe(true);
  });

  test("no token reaches a message, whatever GitHub said back", async () => {
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    gh.instead.push(() =>
      Response.json({ message: `echo ${TOKEN} and ${basic}` }, { status: 400 }),
    );
    const e = await forge.pull(1).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain(basic);
  });

  test("threads past the first hundred are read, and a thread too long to read is said", async () => {
    const { number } = await opened();
    const one = (i: number, review: number) => ({
      isResolved: false,
      path: `f${i}.ts`,
      line: 1,
      originalLine: 1,
      diffSide: "RIGHT",
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { author: { login: "m" }, body: `t${i}`, pullRequestReview: { databaseId: review } },
        ],
      },
    });
    gh.threads[number] = [...Array.from({ length: 150 }, (_, i) => one(i, 1)), one(150, 2)];
    expect((await forge.threads(number, 2)).map((t) => t.path)).toEqual(["f150.ts"]);
    expect(await forge.threads(number, 1)).toHaveLength(150);
    const long = one(0, 3);
    long.comments.pageInfo.hasNextPage = true;
    gh.threads[number + 1] = [long];
    await expect(forge.threads(number + 1, 3)).rejects.toThrow("more than 100 comments");
  });

  test("a review dismissed in place stands no more, and the factory's own never does", async () => {
    const { number } = await opened();
    gh.permissions = { "agent-bot": "admin", maintainer: "write" };
    gh.reviews[number] = [
      { id: 1, user: { login: "maintainer" }, state: "DISMISSED", body: "was changes" },
      { id: 2, user: { login: "agent-bot" }, state: "APPROVED", body: "" },
    ];
    expect((await forge.reviews(number)).map((r) => r.stands)).toEqual([false, false]);
  });

  test("a file put there by a try whose answer was lost is linked, not failed; nor is a huge one put", async () => {
    const { number } = await opened();
    const file = join(root, "again.webm");
    await Bun.write(file, "v");
    gh.contents.set(`${RECORDINGS}:pr-${number}/again.webm`, "dg==");
    git(gh.origin, "update-ref", `refs/heads/${RECORDINGS}`, main);
    gh.instead.push((w) =>
      w.startsWith(`GET /repos/${REPO}/contents/`)
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : undefined,
    );
    await forge.attach(number, "again.webm", file);
    expect(gh.comments.get(number)?.[0]?.body).toContain("again.webm");
  });

  test("the recordings branch takes no push, and the mirror leaves it out", async () => {
    const commit = commitOn(main, "rec");
    await forge.fetch();
    await expect(forge.push(RECORDINGS, commit, null)).rejects.toThrow("not an agent's branch");
    git(gh.origin, "update-ref", `refs/heads/${RECORDINGS}`, commit);
    await forge.fetch();
    const mirror = join(root, `mirror-${n}.git`);
    expect(() => git(mirror, "rev-parse", "--verify", `refs/heads/${RECORDINGS}`)).toThrow();
  });

  test("a plan without rulesets falls back to the branch's protection", async () => {
    gh.protection = { required_status_checks: { contexts: ["build"] } };
    gh.instead.push((w) =>
      w.includes("/rules/branches/")
        ? Response.json(
            {
              message:
                "Upgrade to GitHub Pro or make this repository public to enable this feature.",
            },
            { status: 403 },
          )
        : undefined,
    );
    expect(await forge.required()).toEqual(["build"]);
  });

  test("a pull request of more commits than its list gives is said, not cut short", async () => {
    const { number } = await opened();
    pull0().commits = 251;
    await expect(forge.commits(number)).rejects.toThrow("1 of its 251 commits came");
  });

  test("a list shorter than it says it is was not read whole", async () => {
    const { commit } = await opened("agent/eng-12", false);
    gh.instead.push((w) =>
      w.includes("/check-runs") ? Response.json({ total_count: 5, check_runs: [] }) : undefined,
    );
    await expect(forge.checks(commit, ["gate"])).rejects.toThrow("0 of 5 came");
  });
});

describe("the second review's cases", () => {
  test("a run made seconds after the ready mark whose gate was skipped is no tested commit", async () => {
    const { commit, number } = await opened();
    gh.runsOnReady = false;
    const ready = Date.now();
    gh.events[number] = [
      { id: 1, event: "ready_for_review", actor: null, created_at: new Date(ready).toISOString() },
    ];
    pull0().draft = false;
    // Pushed while a draft; GitHub made its run three seconds after the mark.
    const late = gh.addRun(commit, {
      conclusion: "skipped",
      created_at: new Date(ready + 3000).toISOString(),
    });
    gh.checkRuns = [
      {
        id: 1,
        name: "gate",
        status: "completed",
        conclusion: "skipped",
        details_url: `${late.html_url}/job/1`,
      },
    ];
    expect((await forge.checks(commit, ["gate"])).state).not.toBe("passed");
    const e = await forge.promote(number).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.message).toContain("no full CI run");
  });

  test("threads read before a new review do not stand in for its own", async () => {
    const { number } = await opened();
    const thread = (review: number) => ({
      isResolved: false,
      path: "a.ts",
      line: 1,
      originalLine: 1,
      diffSide: "RIGHT",
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [{ author: { login: "m" }, body: "x", pullRequestReview: { databaseId: review } }],
      },
    });
    gh.threads[number] = [thread(1)];
    expect(await forge.threads(number, 1)).toHaveLength(1);
    gh.threads[number] = [thread(1), thread(2)];
    gh.reviews[number] = [{ id: 2, user: { login: "m" }, state: "COMMENTED", body: "see" }];
    await forge.reviews(number);
    expect(await forge.threads(number, 2)).toHaveLength(1);
  });

  test("a commit count that does not match yet is for later; only a list at its limit is for good", async () => {
    const { number } = await opened();
    pull0().commits = 2;
    expect((await forge.commits(number).catch((x) => x)).later).not.toBeNull();
  });

  test("a pull request it just opened again is not closed again for the run that is on its way", async () => {
    const { number } = await opened();
    gh.runsOnReady = false;
    pull0().draft = false;
    pull0().state = "closed";
    gh.events[number] = [
      { id: 1, event: "closed", actor: { login: "agent-bot" }, created_at: "2026-01-01T00:00:00Z" },
    ];
    const e = await forge.promote(number).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.later).not.toBeNull();
    expect(gh.events[number]?.map((ev) => ev.event)).toEqual(["closed", "reopened"]);
  });

  test("a job's log the API cannot find is asked of the repo, not taken for an empty one", async () => {
    gh.instead.push(
      (w) =>
        w.includes("/actions/jobs/83/logs")
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
      () => Response.json({ message: "Not Found" }, { status: 404 }),
    );
    const e = await forge.log(83).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.refused).toBe(true);
  });

  test("a 422 for anything but a file there already is told as it is", async () => {
    const { number } = await opened();
    const file = join(root, "bad.webm");
    await Bun.write(file, "v");
    git(gh.origin, "update-ref", `refs/heads/${RECORDINGS}`, main);
    gh.instead.push((w) =>
      w.startsWith(`PUT /repos/${REPO}/contents/`)
        ? Response.json({ message: "content is not valid Base64" }, { status: 422 })
        : undefined,
    );
    await expect(forge.attach(number, "bad.webm", file)).rejects.toThrow("not valid Base64");
  });

  test("a head moved by a person, not by GitHub's merge, is not taken for the update", async () => {
    const { number } = await opened();
    gh.update = { status: 202, moves: false };
    const theirs = commitOn(main, "theirs-push");
    // GitHub takes the update, and a person's push lands while it would merge.
    gh.instead.push((w) => {
      if (!w.includes("/update-branch")) return undefined;
      git(gh.origin, "update-ref", "refs/heads/agent/eng-1", theirs);
      return Response.json({ message: "Updating" }, { status: 202 });
    });
    const e = await forge.updateBranch(number).catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.later).not.toBeNull();
  });

  test("a branch that answers with a redirect is that branch's matter while the repo answers", async () => {
    git(gh.origin, "update-ref", "refs/heads/agent/eng-13", main);
    gh.instead.push((w) =>
      w.includes("/branches/agent")
        ? new Response(null, { status: 301, headers: { Location: "/x" } })
        : undefined,
    );
    const e = await forge.dropBranch("agent/eng-13").catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e.refused).toBe(false);
  });
});

describe("each pass-2 guard on its own", () => {
  test("a branch redirect while the repo redirects too is the factory's access", async () => {
    git(gh.origin, "update-ref", "refs/heads/agent/eng-14", main);
    const moved = () => new Response(null, { status: 301, headers: { Location: "/x" } });
    gh.instead.push(moved, moved);
    expect((await forge.dropBranch("agent/eng-14").catch((x) => x)).refused).toBe(true);
  });

  test("a reopen of an earlier try, still within its time, is not closed again", async () => {
    const { number } = await opened();
    gh.runsOnReady = false;
    pull0().draft = false;
    gh.events[number] = [
      {
        id: 1,
        event: "reopened",
        actor: { login: "agent-bot" },
        created_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ];
    expect((await forge.promote(number).catch((x) => x)).later).not.toBeNull();
    expect(gh.events[number]?.map((e) => e.event)).toEqual(["reopened"]);
  });

  test("a reopen of this call waits for its run though GitHub does not list it yet", async () => {
    const { number } = await opened();
    gh.runsOnReady = false;
    pull0().draft = false;
    pull0().state = "closed";
    gh.events[number] = [
      { id: 1, event: "closed", actor: { login: "agent-bot" }, created_at: "2026-01-01T00:00:00Z" },
    ];
    // The second read of the events, after the reopen, does not have it yet.
    let reads = 0;
    gh.instead.push((w) => {
      if (!w.includes(`/issues/${number}/events`)) return undefined;
      reads += 1;
      return reads === 2
        ? Response.json([
            {
              id: 1,
              event: "closed",
              actor: { login: "agent-bot" },
              created_at: "2026-01-01T00:00:00Z",
            },
          ])
        : undefined;
    });
    expect((await forge.promote(number).catch((x) => x)).later).not.toBeNull();
    expect(gh.events[number]?.map((e) => e.event)).toEqual(["closed", "reopened"]);
  });

  test("a 422 not about a file there already is told, though a file is there by then", async () => {
    const { number } = await opened();
    const file = join(root, "odd.webm");
    await Bun.write(file, "v");
    git(gh.origin, "update-ref", `refs/heads/${RECORDINGS}`, main);
    gh.contents.set(`${RECORDINGS}:pr-${number}/odd.webm`, "dg==");
    gh.instead.push(
      (w) =>
        w.startsWith(`GET /repos/${REPO}/contents/`)
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
      (w) =>
        w.startsWith(`PUT /repos/${REPO}/contents/`)
          ? Response.json({ message: "content is not valid Base64" }, { status: 422 })
          : undefined,
    );
    await expect(forge.attach(number, "odd.webm", file)).rejects.toThrow("not valid Base64");
  });
});
