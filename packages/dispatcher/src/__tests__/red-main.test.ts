import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ForgeError } from "../forge";
import { kindOf, MainWatch, type MainWatchOptions } from "../red-main";
import { openDb, Store } from "../store";
import { TrackerError } from "../tracker";
import { exited, FakeForge, FakeTracker, later } from "./fakes";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A push does not run the tests of the code, and the nightly run does. */
const PUSH = "Build|success";
const GREEN = ["Build|success", "Quality|success", "Test (1)|success", "Test (2)|success"];
const RED = ["Build|success", "Quality|failure", "Test (1)|success", "Test (2)|success"];

let db: Database;
let store: Store;
let forge: FakeForge;
let tracker: FakeTracker;
let clock: number;
let lines: string[];
let merged: { commit: string; title: string }[];
/** Between which commits it asked for what was merged. */
let asked: [string | null, string][];

beforeEach(() => {
  clock = 100 * DAY;
  db = openDb(":memory:");
  store = new Store(db, () => clock);
  forge = new FakeForge();
  tracker = new FakeTracker();
  [lines, asked] = [[], []];
  merged = [{ commit: "abc1234", title: "Merge pull request 'One' (#7) from one into main" }];
  forge.logs = { Quality: exited("lint failed"), "Test (1)": exited("a"), "Test (2)": exited("b") };
});
afterEach(() => db.close());

const make = (over: Partial<MainWatchOptions> = {}) =>
  new MainWatch({
    ...{ store, forge, tracker, protectedBranch: "main", now: () => clock },
    log: (m) => void lines.push(m),
    target: {
      ...{ name: "app", url: "https://forge.example/o/app", decider: "d1" },
      ...{ ci: { workflow: "ci.yml", ignoreJobs: /^Deploy/ }, gateJobs: /^Gate$/ },
    },
    merges: async (after, to) => {
      asked.push([after, to]);
      return merged;
    },
    ...over,
  });
/** The next run of the branch, an hour after the one before it. */
const run = (...jobs: string[]) => {
  clock += HOUR;
  return forge.mainRun(clock, ...jobs);
};
const pass = () => make().pass();
const paused = () => store.pauses().map((p) => [p.source, p.reason]);
const kinds = () => store.redMain()?.jobs.map((j) => j.kind);
const tickets = () => [...tracker.troubles.values()];

describe("a protected branch that is red", () => {
  test("holds back new work until a green run, and is told of once", async () => {
    const green = run(...GREEN);
    run(PUSH);
    await pass();
    expect([paused(), tickets()]).toEqual([[], []]);
    const red = run(...RED);
    await pass();
    const said = `main is red at ${red.commit.slice(0, 10)} (ENG-801): Quality`;
    expect(paused()).toEqual([["red-main", said]]);
    expect(asked).toEqual([[green.commit, red.commit]]);
    // Also by a dispatcher that has just started.
    const same = make();
    await same.pass();
    await same.pass();
    expect(paused()).toEqual([["red-main", said]]);
    expect(tickets().length).toBe(1);

    run(...GREEN);
    await pass();
    expect(paused()).toEqual([]);
    expect([...tracker.comments]).toEqual([
      ["red-main-1/green", "`main` is green again, and the factory takes on new work."],
    ]);
    // The next one is another.
    run(...RED);
    await pass();
    expect([paused().length, tickets().length]).toEqual([1, 2]);
  });

  test("gets a ticket that says what failed, where, and what was merged", async () => {
    const green = run(...GREEN);
    const { id, commit } = run(...RED);
    await pass();
    expect(tickets()).toMatchObject([{ title: "app: main is red: Quality", assignee: "d1" }]);
    const body = tickets()[0]?.body ?? "";
    expect(body).toContain(`\`${commit.slice(0, 10)}\``);
    expect(body).toContain(`- [Quality](https://forge.example/jobs/${id * 100 + 1})`);
    expect(body).toContain(`since \`${green.commit.slice(0, 10)}\``);
    // A bare number would be another pull request wherever this is read.
    expect(body).toContain(
      "- `abc1234` Merge pull request 'One' ([app PR 7](https://forge.example/o/app/pulls/7)) from",
    );
    // An advisory published today turns an audit red, whatever was merged.
    expect(body).toContain("The cause isn't necessarily one of these merges");
    expect(body).toContain("a security advisory published after the last green run");
    expect(body).not.toContain("red by the code");
  });

  test("has the merges in its ticket up to a number, and says so when there are more", async () => {
    const green = run(...GREEN);
    const { commit } = run(...RED);
    merged = Array.from({ length: 51 }, (_, i) => ({ commit: `c${i}`, title: "x" }));
    await pass();
    const body = tickets()[0]?.body ?? "";
    expect([body.includes("`c49`"), body.includes("`c50`")]).toEqual([true, false]);
    const range = `${green.commit.slice(0, 10)}..${commit.slice(0, 10)}`;
    expect(body).toContain(`not listed here: \`git log --first-parent ${range}\``);
  });

  test("with no green run before it says that none is known", async () => {
    run(...RED);
    await pass();
    expect(asked[0]?.[0]).toBeNull();
    expect(tickets()[0]?.body).toContain("no earlier run in which these jobs were green is known");
  });

  test("does not become green by a run that skipped what failed", async () => {
    run(...GREEN);
    run(...RED);
    run(PUSH, "Quality|skipped");
    await pass();
    expect(paused().length).toBe(1);
    run(PUSH);
    await pass();
    expect(paused().length).toBe(1);
  });

  test("becomes green also by the same run, when it is run again", async () => {
    const red = run(...RED);
    const watch = make();
    await watch.pass();
    expect(paused().length).toBe(1);
    Object.assign(red, { status: "success", updated: "2", jobs: GREEN });
    await watch.pass();
    expect(paused()).toEqual([]);
  });

  test("stays red while the failed run goes again, and is told of anew when it fails later", async () => {
    run(...GREEN);
    const red = run(...RED);
    const watch = make();
    await watch.pass();
    // Only the older one has ended now, and that was green.
    Object.assign(red, { status: "running", updated: "2" });
    await watch.pass();
    await make().pass();
    expect([paused().length, tracker.comments.size]).toEqual([1, 0]);
    Object.assign(red, { status: "success", updated: "3", jobs: GREEN });
    await watch.pass();
    expect(paused()).toEqual([]);
    // The ticket from before may be closed by now.
    Object.assign(red, { status: "failure", updated: "4", jobs: RED });
    await watch.pass();
    expect([paused().length, tickets().length]).toEqual([1, 2]);
  });

  test("stays red however long that takes, and until all that failed is green", async () => {
    run("Quality|failure", "Build|failure");
    forge.logs.Build = exited("it does not compile");
    await pass();
    clock += 9 * DAY;
    run("Build|success");
    await pass();
    expect([kinds(), paused()[0]?.[1]]).toEqual([["Quality"], expect.stringMatching(/: Quality$/)]);
    run("Quality|success");
    await pass();
    expect(paused()).toEqual([]);
  });

  test("that breaks in more says so on the same ticket", async () => {
    run(...RED);
    await pass();
    forge.logs.Build = exited("it does not compile");
    const more = run("Build|failure");
    await pass();
    await pass();
    expect(tickets().length).toBe(1);
    expect([...tracker.comments.values()]).toEqual([
      `More has failed:\n\n- [Build](https://forge.example/jobs/${more.id * 100})`,
    ]);
    expect(paused()[0]?.[1]).toEndWith("(ENG-801): Quality; Build");
    run("Build|success");
    await pass();
    expect(kinds()).toEqual(["Quality"]);
    expect(paused()[0]?.[1]).toEndWith("(ENG-801): Quality");
  });

  test("is judged by the kind of job, whichever part of it fails", async () => {
    run("Test (1)|success", "Test (2)|failure");
    run("Test (1)|failure", "Test (2)|success");
    await pass();
    expect(kinds()).toEqual(["Test"]);
    run("Test (1)|success", "Test (2)|success", "Test (3)|success");
    await pass();
    expect(paused()).toEqual([]);
    expect(["Test shard (4)", "Image push-7", "Build"].map(kindOf)).toEqual([
      ...["Test shard", "Image push", "Build"],
    ]);
  });
});

describe("what is no red branch", () => {
  const nothing = async () => {
    await pass();
    expect([paused(), tickets()]).toEqual([[], []]);
  };

  test("a fault of the machines, which ends no pause either", async () => {
    forge.logs.Quality = "it breaks off";
    run(...GREEN);
    run(...RED);
    run("Quality|failure|never");
    // What a log says is asked once.
    const watch = make();
    await watch.pass();
    await watch.pass();
    expect([paused(), tickets()]).toEqual([[], []]);
    expect(lines.filter((l) => l.includes("failed by its machines")).length).toBe(2);
    forge.logs.Quality = exited("lint failed");
    run(...RED);
    await watch.pass();
    expect(paused().length).toBe(1);
    forge.logs.Quality = "it breaks off";
    run(...RED);
    await watch.pass();
    expect(paused().length).toBe(1);
  });

  test("what only a command's words make one, unless it comes twice in a row", async () => {
    forge.logs.Quality = exited("npm error code EAI_AGAIN");
    run(...RED);
    run(...GREEN);
    run(...RED);
    await nothing();
    run(...RED);
    await pass();
    expect(paused().length).toBe(1);
  });

  test("a run that was cancelled, and jobs that do not judge the code", async () => {
    const stopped = run(...RED);
    stopped.status = "cancelled";
    run("Build|success", "Deploy Staging|failure", "Gate|failure");
    await nothing();
    expect(forge.calls.filter((c) => c.startsWith("log"))).toEqual([]);
  });

  test("what broke before anybody watched", async () => {
    run(...RED);
    clock += 2 * DAY + 1;
    run(PUSH);
    await nothing();
  });
});

describe("a dispatcher that dies, or whose outside is away", () => {
  test("has held back new work already, and files one ticket however it goes on", async () => {
    run(...RED);
    tracker.fail.file = new TrackerError("down", { afterMs: 1 });
    await pass();
    expect([paused().length, tickets().length]).toEqual([1, 0]);
    await pass();
    expect([paused().length, tickets().length]).toEqual([1, 0]);
    delete tracker.fail.file;
    // The ticket is there, and the dispatcher dies before it knows.
    const { file } = tracker;
    tracker.file = async (...a) => {
      await file.apply(tracker, a);
      throw new Error("the power is gone");
    };
    await expect(pass()).rejects.toThrow("the power is gone");
    expect([tickets().length, store.redMain()?.ticket]).toEqual([1, null]);
    tracker.file = file;
    await pass();
    expect([tickets().length, store.redMain()?.ticket]).toEqual([1, "ENG-801"]);
  });

  test("tells the ticket that it is green when the tracker is back, unless that cannot be", async () => {
    run(...RED);
    await pass();
    run(...GREEN);
    tracker.fail.comment = new TrackerError("away", { afterMs: 1 });
    await pass();
    expect([paused().length, tracker.comments.size]).toEqual([1, 0]);
    tracker.fail.comment = new TrackerError("down", null);
    await pass();
    expect(paused()).toEqual([]);
    expect(lines.join("\n")).toContain("ENG-801 was not told that it is green again: down");
  });

  test("waits with the ticket for the list of merges, unless that cannot be had", async () => {
    run(...RED);
    forge.fail.fetch = later("the forge is away");
    await pass();
    expect([paused().length, tickets().length]).toEqual([1, 0]);
    delete forge.fail.fetch;
    const merges = async () => {
      throw new Error("no such commit");
    };
    await make({ merges }).pass();
    expect(tickets()[0]?.body).toContain("- It could not be read");
  });

  test("looks again later when the forge is away, and fails when that does not help", async () => {
    run(...RED);
    forge.fail.branchRuns = later("away");
    await pass();
    expect(lines).toEqual(["main: its CI could not be followed: away"]);
    // It may be blind for an hour. Then the loop's turn fails, which people hear of.
    const watch = make();
    await watch.pass();
    clock += HOUR - 1;
    await watch.pass();
    clock += 1;
    await expect(watch.pass()).rejects.toThrow("away");
    delete forge.fail.branchRuns;
    await watch.pass();
    forge.fail.branchRuns = later("away");
    await watch.pass();
    forge.fail.branchRuns = new ForgeError("no such workflow", null, 404);
    await expect(pass()).rejects.toThrow("no such workflow");
  });
});

describe("a pause that a person ended", () => {
  test("does not come back for what was known then, and does for what breaks after it", async () => {
    run(...RED);
    await pass();
    expect(store.endRed("person")).toBe(true);
    await pass();
    run(PUSH);
    await pass();
    expect([paused(), tickets().length]).toEqual([[], 1]);
    run(...RED);
    await pass();
    expect([paused().length, tickets().length]).toEqual([1, 2]);
  });

  test("stays ended when that happens while it looks", async () => {
    run(...RED);
    await pass();
    const { log } = forge;
    forge.log = (id) => {
      store.endRed("person");
      return log.call(forge, id);
    };
    run("Build|failure");
    forge.logs.Build = exited("x");
    await pass();
    expect([paused(), store.redMain()]).toEqual([[], null]);
  });
});
