/**
 * What the check on staging does when it cannot be done. That it finds what
 * holds and what does not, in a worker, is in whole-way.test.ts.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoRoom, newStarts } from "../proxmox/workers";
import { type OnSite, onTheSite, REACH, Rechecker, type RecheckOptions } from "../recheck";
import { openDb, STEPS, Store } from "../store";
import { ToolchainDrift } from "../toolchain";
import { TrackerError } from "../tracker";
import { UploadTokens } from "../upload";
import { CERT, CFG, FakeCluster, POOL, runs, WANT, workers } from "./fake-cluster";
import { FakeForge, FakeTracker, later, REVIEWED } from "./fakes";
import { git, put, WORK } from "./target";

const MIN = 60_000;
const HOUR = 60 * MIN;
const CHECK = "CI / Staging";
let root: string;
let mirror: string;
let db: Database;
let clock: number;
let store: Store;
let forge: FakeForge & { fetch: () => Promise<void> };
let tracker: FakeTracker;
let pve: FakeCluster;
let lines: string[];
let rebuilds: string[];
/** The commits that staging is known to have run. */
let ran: string[];
/** Main's commits: before the merge, the merge, and two after it. */
let commits: string[];
let toolchain: (commit: string) => Promise<typeof WANT>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "af-recheck-"));
  mirror = join(root, "work");
  mkdirSync(mirror);
  git(mirror, "init", "-q", "-b", "main");
  commits = ["a", "b", "c", "d"].map((f) => {
    put(mirror, { [f]: f });
    git(mirror, "add", "-A");
    git(mirror, "commit", "-qm", f);
    return git(mirror, "rev-parse", "HEAD");
  });
  mirror = join(mirror, ".git");
  clock = 1_000_000;
  db = openDb(":memory:");
  store = new Store(db, () => clock);
  [lines, rebuilds, ran] = [[], [], []];
  forge = Object.assign(new FakeForge(), { fetch: async () => {} });
  forge.checks = async (commit, required) => {
    expect(required).toEqual([CHECK]);
    const state = ran.includes(commit) ? "passed" : "waiting";
    return { state, failed: [], waiting: [] };
  };
  forge.branches.set("main", commits[3] as string);
  tracker = new FakeTracker();
  pve = new FakeCluster();
  toolchain = async () => {
    throw new Error("the forge is down");
  };
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const make = (over: Partial<RecheckOptions> = {}) =>
  new Rechecker({
    ...{ store, forge, tracker, mirror, uploads: root, protectedBranch: "main" },
    ...{ tokens: new UploadTokens(db, () => clock), tokenMinutes: 5 },
    workers: {
      ...{ pve, pool: POOL, net: workers.network, cfg: CFG },
      ...{ dispatcherCert: CERT, starts: newStarts() },
    },
    toolchain: (commit) => toolchain(commit),
    rebuild: async (why) => void rebuilds.push(why),
    target: {
      ...{ staging: { check: CHECK, waitMs: 24 * HOUR }, work: WORK },
      ...{ services: "compose.yml", past: { images: {}, hosts: {} }, browserTests: [] },
    },
    ...{ now: () => clock, log: (m: string) => void lines.push(m) },
    ...over,
  });
/** A job of ENG-n whose pull request is merged. */
const merged = (n = 1, review: object | null = REVIEWED): number => {
  const ticket = `ENG-${n}`;
  tracker.add(ticket, { state: "Done", labels: [] });
  store.enqueue({ ticket, target: "app", class: "backend" });
  const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
  if (!l) throw new Error("nothing to claim");
  store.startRun(l, `pro-${n}-run`, "p1");
  for (const s of STEPS)
    if (s === "review" && review) store.step(l, s, "done", { ...review });
    else store.step(l, s, "done");
  const pr = forge.addPull({ open: false, merged: true, mergeCommit: commits[1] as string });
  store.opened(l, pr.number);
  store.release(l, { state: "done", run: { result: "done" } });
  return l.job.id;
};
/** A pass, and all that it has begun. */
const pass = async (r: Rechecker) => {
  await r.pass();
  await (r as unknown as { going: Promise<void> | null }).going;
};
const said = (n = 1) => [...tracker.comments.values()].filter((_, i) => i === n - 1).join();

describe("checking merged work on staging", () => {
  test("takes the newest commit since the merge that staging is known to have run", async () => {
    merged();
    const asked: string[] = [];
    toolchain = async (commit) => {
      asked.push(commit);
      throw new Error("no");
    };
    // Staging ran only what was there before the merge.
    ran = [commits[0] as string];
    await pass(make());
    expect(asked).toEqual([]);
    ran.push(commits[1] as string, commits[2] as string);
    await pass(make());
    expect(asked).toEqual([commits[2] as string]);
  });

  test("waits for staging no longer than it may, and then says that it is not known", async () => {
    merged();
    const r = make();
    clock += 24 * HOUR - 1;
    await pass(r);
    expect(store.toRecheck().length).toBe(1);
    clock += 1;
    await pass(r);
    expect(store.notHeld(0)).toMatchObject([{ ticket: "ENG-1", result: "unknown" }]);
    await pass(r);
    expect(said()).toContain(
      "isn't known yet whether this still does what was asked for on staging: Staging is not known to have run the merge.",
    );
    // It is told once, and its ticket stays as it is.
    tracker.calls = [];
    await pass(r);
    expect(tracker.calls).toEqual([]);
    expect(tracker.tickets.get("ENG-1")?.state).toBe("Done");
  });

  test("a forge that does not answer is no word on staging", async () => {
    merged();
    ran = [commits[3] as string];
    forge.fail.pull = later("the forge is down");
    const r = make();
    await pass(r);
    expect(store.toRecheck().length).toBe(1);
    expect(lines.join()).toContain("cannot tell whether staging runs it: the forge is down");
    delete forge.fail.pull;
    Object.assign(forge.pulls[0] as object, { mergeCommit: null });
    clock += 24 * HOUR;
    await pass(r);
    expect(store.notHeld(0)[0]?.what).toContain("does not name the merge of PR 1");
  });

  test("one that keeps failing is tried four times, and then a person is told why", async () => {
    merged();
    ran = [commits[3] as string];
    const r = make();
    for (let i = 1; i <= 4; i++) {
      await pass(r);
      // Not at once again.
      await pass(r);
      expect(lines.filter((l) => l.endsWith(`again, on ${ran[0]}`)).length).toBe(i);
      clock += 10 * MIN;
    }
    await pass(r);
    expect(store.notHeld(0)).toMatchObject([
      { result: "unknown", what: "It couldn't be checked: the forge is down" },
    ]);
    expect(store.job(1)?.state).toBe("done");
    expect(runs(pve)).toEqual([]);
  });

  test("one that ends its dispatcher each time is given up too", async () => {
    const id = merged();
    ran = [commits[3] as string];
    for (const n of [1, 2, 3, 4]) store.beginAside("rechecks", id, `eng-1-1-staging-${n}`, clock);
    await pass(make());
    expect(store.notHeld(0)[0]?.what).toBe("It was started 4 times and never finished.");
  });

  test("a full cluster costs no try, but has an end as well", async () => {
    merged();
    ran = [commits[3] as string];
    toolchain = async () => {
      throw new NoRoom("no node has room");
    };
    const r = make();
    for (let i = 0; i < 6; i++) {
      await pass(r);
      clock += 10 * MIN;
    }
    expect(store.toRecheck()).toMatchObject([{ begun: 6, tries: 0 }]);
    clock += 24 * HOUR;
    await pass(r);
    expect(store.notHeld(0)[0]?.what).toContain("no node has room");
  });

  test("an old template is asked to be rebuilt, and gets an hour", async () => {
    merged();
    ran = [commits[3] as string];
    toolchain = async () => {
      throw new ToolchainDrift("bun 1 is not bun 2");
    };
    const r = make();
    await pass(r);
    expect(rebuilds).toEqual(["bun 1 is not bun 2"]);
    clock += HOUR - 1;
    expect(store.toRecheck()).toEqual([]);
    clock += 1;
    expect(store.toRecheck().length).toBe(1);
  });

  test("what could not be run and what is gone are told together", async () => {
    merged();
    ran = [commits[3] as string];
    toolchain = async () => WANT;
    const r = make({
      tryIn: async () => ({ failed: [], gone: ["B is gone"], unrun: ["A hangs"] }),
    });
    for (let i = 0; i < 5; i++) {
      await pass(r);
      clock += 10 * MIN;
    }
    expect(store.notHeld(0)).toMatchObject([
      { result: "unknown", what: "It couldn't be checked: A hangs\nB is gone" },
    ]);
    // Each try had a worker, and left none.
    expect(pve.calls.filter((c) => c.endsWith("/clone")).length).toBe(4);
    expect(runs(pve)).toEqual([]);
  });

  test("of a job that only carried on an earlier one's pull request, goes by that one's review", async () => {
    // The job that built and reviewed the pull request, then stopped for a person.
    tracker.add("ENG-1", { state: "Done", labels: [] });
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    const first = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!first) throw new Error("nothing to claim");
    store.startRun(first, "eng-1-1-1", "p1");
    for (const step of STEPS)
      if (step === "review") store.step(first, step, "done", { ...REVIEWED });
      else store.step(first, step, "done");
    const pr = forge.addPull({ open: false, merged: true, mergeCommit: commits[1] as string });
    store.opened(first, pr.number);
    store.release(first, {
      state: "blocked",
      reason: "CI is still red",
      run: { result: "failed" },
    });
    // Another go, which sent no agent and had CI judge the pull request again, and was merged.
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    const again = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!again) throw new Error("nothing to claim");
    store.startRun(again, "eng-1-2-1", "p1");
    store.inherits(again, pr.number);
    store.release(again, { state: "done", run: { result: "moved" } });
    ran = [commits[3] as string];
    toolchain = async () => WANT;
    await pass(make());
    expect(store.notHeld(0)[0]?.what ?? "").not.toBe(
      "Nothing here says which tests show its criteria.",
    );
    expect(pve.calls.some((c) => c.endsWith("/clone"))).toBe(true);
  });

  test("does not go by a review whose work never went to the forge", async () => {
    tracker.add("ENG-1", { state: "Done", labels: [] });
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    const first = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!first) throw new Error("nothing to claim");
    store.startRun(first, "eng-1-1-1", "p1");
    // Reviewed, then stopped before its push: its tests are of a change nobody merged.
    for (const step of STEPS.slice(0, STEPS.indexOf("review") + 1))
      if (step === "review") store.step(first, step, "done", { ...REVIEWED });
      else store.step(first, step, "done");
    const pr = forge.addPull({ open: false, merged: true, mergeCommit: commits[1] as string });
    store.inherits(first, pr.number);
    store.release(first, { state: "blocked", reason: "A secret", run: { result: "failed" } });
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    const again = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!again) throw new Error("nothing to claim");
    store.startRun(again, "eng-1-2-1", "p1");
    store.inherits(again, pr.number);
    store.release(again, { state: "done", run: { result: "moved" } });
    ran = [commits[3] as string];
    toolchain = async () => WANT;
    await pass(make());
    expect(store.notHeld(0)[0]?.what).toBe("Nothing here says which tests show its criteria.");
  });

  test("goes by the review that was pushed, not a later one that was stopped before its push", async () => {
    tracker.add("ENG-1", { state: "Done", labels: [] });
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "eng-1-1-1", "p1");
    for (const step of STEPS)
      if (step === "review") store.step(l, step, "done", { ...REVIEWED });
      else store.step(l, step, "done");
    const pr = forge.addPull({ open: false, merged: true, mergeCommit: commits[1] as string });
    store.opened(l, pr.number);
    // A later review in the same job, of a change that never went to the forge.
    store.step(l, "review", "done", { criteria: [] });
    store.release(l, { state: "done", run: { result: "done" } });
    ran = [commits[3] as string];
    toolchain = async () => WANT;
    await pass(make());
    expect(store.notHeld(0)[0]?.what ?? "").not.toBe(
      "Nothing here says which tests show its criteria.",
    );
    expect(pve.calls.some((c) => c.endsWith("/clone"))).toBe(true);
  });

  test("goes by the review of a run that took over a pull request its lost run had pushed", async () => {
    tracker.add("ENG-1", { state: "Done", labels: [] });
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "eng-1-1-1", "p1");
    for (const step of STEPS.slice(0, STEPS.indexOf("review") + 1))
      if (step === "review") store.step(l, step, "done", { ...REVIEWED });
      else store.step(l, step, "done");
    const pr = forge.addPull({ open: false, merged: true, mergeCommit: commits[1] as string });
    store.inherits(l, pr.number);
    store.release(l, { state: "done", run: { result: "took_over" } });
    ran = [commits[3] as string];
    toolchain = async () => WANT;
    await pass(make());
    expect(pve.calls.some((c) => c.endsWith("/clone"))).toBe(true);
  });

  test("without a criterion to try, nothing is claimed", async () => {
    merged(1, null);
    ran = [commits[3] as string];
    await pass(make());
    expect(store.notHeld(0)[0]?.what).toBe("Nothing here says which tests show its criteria.");
  });

  test("one at a time, and none while new work is held back", async () => {
    merged(1);
    merged(2);
    ran = [commits[3] as string];
    // What is merged may be what broke the branch.
    store.pause("red-main", "main is red");
    store.pause("operator", "maintenance");
    const r = make();
    await pass(r);
    expect(store.toRecheck()).toMatchObject([{ begun: 0 }, { begun: 0 }]);
    store.resume("operator");
    const { promise, resolve } = Promise.withResolvers<typeof WANT>();
    toolchain = () => promise;
    await r.pass();
    await r.pass();
    expect(store.toRecheck()).toMatchObject([{ job: { ticket: "ENG-2" }, begun: 0 }]);
    expect(store.runState("eng-1-1-staging-1")).toBe("running");
    // Stopped, it counts for nothing and is there for the next start.
    const stopped = r.stop();
    resolve(WANT);
    await stopped;
    expect(store.toRecheck()).toMatchObject([
      { begun: 1, tries: 0 },
      { begun: 0, tries: 0 },
    ]);
    expect(runs(pve)).toEqual([]);
    await pass(r);
    expect(store.toRecheck().length).toBe(2);
  });

  test("what came of it is told when the tracker is back, and a ticket that is gone holds up nothing", async () => {
    store.endRecheck(merged(1), "held", "All well.");
    store.endRecheck(merged(2), "held", "All well.");
    tracker.fail.comment = new TrackerError("the tracker is down", { afterMs: 1 });
    await expect(make().pass()).rejects.toThrow("the tracker is down");
    expect(store.untoldRechecks().length).toBe(2);
    // What is checked needs no tracker.
    merged(3);
    ran = [commits[3] as string];
    const r = make();
    await expect(r.pass()).rejects.toThrow("the tracker is down");
    await r.ended();
    expect(lines.join()).toContain("checks ENG-3 again");
    delete tracker.fail.comment;
    tracker.tickets.delete("ENG-1");
    await pass(make());
    expect(store.untoldRechecks()).toEqual([]);
    expect(lines.join()).toContain("ENG-1: no ticket ENG-1; not shown there");
    expect(said()).toContain("Checked again after the merge");
  });
});

const SITE = {
  url: "https://staging.example.test",
  health: "/api/health",
  capable: 'is-site "$1"',
  test: 'E2E_TARGET_URL=https://staging.example.test t "./$1" "$2" "$3"',
  minutes: 5,
};
const OPEN = [{ name: "staging", dest: ["203.0.113.10"], proto: "tcp" as const, port: 443 }];
const crit = (n: number, path: string) => ({ criterion: n, path, name: `c${n}` });
const label = (n: number, path: string) => `criterion ${n} ("c${n}" in \`${path}\`)`;

describe("checking merged work on the staging site itself", () => {
  /** A rechecker of a target with a staging site, and a way to it unless `open` is false. */
  const withSite = (over: Partial<RecheckOptions> = {}, open = true) =>
    make({
      workers: {
        ...{ pve, pool: POOL, cfg: CFG, dispatcherCert: CERT, starts: newStarts() },
        net: { ...workers.network, recheckAllowlist: open ? OPEN : [] },
      },
      target: {
        ...{ staging: { check: CHECK, waitMs: 24 * HOUR, site: SITE }, work: WORK },
        ...{ services: "compose.yml", past: { images: {}, hosts: {} }, browserTests: [] },
      },
      ...over,
    });
  const ready = () => {
    merged();
    ran = [commits[3] as string];
    toolchain = async () => WANT;
  };
  const rows = () =>
    (store as unknown as { db: { query: (q: string) => { all: () => unknown[] } } }).db
      .query("SELECT result, what FROM rechecks")
      .all() as { result: string; what: string }[];
  const clean = async () => ({ failed: [], gone: [], unrun: [] });
  const site = (o: Partial<OnSite>): OnSite => ({
    ...{ failed: [], unrun: [], checked: [], notOnSite: [] },
    ...o,
  });
  const fivePasses = async (r: Rechecker) => {
    for (let i = 0; i < 5; i++) {
      await pass(r);
      clock += 10 * MIN;
    }
  };

  test("a test that fails on the site fails the merged work, and the ones that did not run are told too", async () => {
    ready();
    await pass(
      withSite({
        tryIn: clean,
        trySite: async () =>
          site({ failed: ["The test of criterion 1 fails."], unrun: ["B did not run."] }),
      }),
    );
    expect(store.notHeld(0)).toMatchObject([{ result: "failed" }]);
    const { what } = store.notHeld(0)[0] ?? { what: "" };
    expect(what).toContain("on the staging site (https://staging.example.test)");
    expect(what).toContain("The test of criterion 1 fails.\nB did not run.");
  });

  test("a site failure while a later commit is on the branch is tried again, without using up a try", async () => {
    ready();
    // Staging is known to run commits[2], and commits[3] came after it: what the site served
    // while the tests ran may be either.
    ran = [commits[2] as string];
    await fivePasses(
      withSite({
        tryIn: clean,
        trySite: async () => site({ failed: ["The test of criterion 1 fails."] }),
      }),
    );
    // Put back each time for another try, never ended, and never at the limit of tries.
    expect(rows().map((x) => x.result as string | null)).toEqual([null]);
    expect(lines.join("\n")).toContain("landed after");
  });

  test("a site test that could not run is tried again, and never taken for held", async () => {
    ready();
    await fivePasses(
      withSite({
        tryIn: clean,
        trySite: async () => site({ unrun: ["The site did not answer."] }),
      }),
    );
    expect(rows().map((x) => x.result)).toEqual(["unknown"]);
    expect(rows()[0]?.what).toContain("on the staging site: The site did not answer.");
  });

  test("a site step that could not find out is tried again, and never taken for held", async () => {
    ready();
    await fivePasses(
      withSite({
        tryIn: clean,
        trySite: async () => {
          throw new Error(
            "whether `e2e/a.e2e.test.ts` can run against the staging site is not known",
          );
        },
      }),
    );
    expect(rows().map((x) => x.result)).toEqual(["unknown"]);
  });

  test("when no test could run there, the held work says so and that nothing held there", async () => {
    ready();
    await pass(
      withSite({
        tryIn: clean,
        trySite: async () => site({ notOnSite: [label(1, "a.test.ts"), label(2, "b.test.ts")] }),
      }),
    );
    expect(rows().map((x) => x.result)).toEqual(["held"]);
    expect(rows()[0]?.what).toContain(
      `Not checked on the staging site (https://staging.example.test), for their tests cannot run against a deployed site: ${label(1, "a.test.ts")}, ${label(2, "b.test.ts")}.`,
    );
    expect(rows()[0]?.what).not.toContain("held too");
  });

  test("the held work names what held on the site and what was not asked there", async () => {
    ready();
    await pass(
      withSite({
        tryIn: clean,
        trySite: async () =>
          site({ checked: [label(1, "e2e/a.e2e.test.ts")], notOnSite: [label(2, "b.test.ts")] }),
      }),
    );
    const what = rows()[0]?.what ?? "";
    expect(what).toContain(
      `On the staging site (https://staging.example.test) these held too: ${label(1, "e2e/a.e2e.test.ts")}.`,
    );
    expect(what).toContain(`deployed site: ${label(2, "b.test.ts")}.`);
  });

  test("the site is asked only once the tests pass on the commit", async () => {
    ready();
    let asked = 0;
    await pass(
      withSite({
        tryIn: async () => ({ failed: ["A fails."], gone: [], unrun: [] }),
        trySite: async () => {
          asked++;
          return site({});
        },
      }),
    );
    expect(asked).toBe(0);
    expect(store.notHeld(0)).toMatchObject([{ result: "failed" }]);
  });

  test("with no way to the site it is never asked, and the held work says it was not checked there", async () => {
    ready();
    let asked = 0;
    await pass(
      withSite(
        {
          tryIn: clean,
          trySite: async () => {
            asked++;
            return site({});
          },
        },
        false,
      ),
    );
    expect(asked).toBe(0);
    expect(rows()[0]?.what).toContain(
      "Not checked on the staging site (https://staging.example.test): the factory opens no way to it.",
    );
  });

  test("with a way to the site and passing tests, the site is asked with the criteria", async () => {
    ready();
    const asked: number[] = [];
    await pass(
      withSite({
        tryIn: clean,
        trySite: async (_w, cs) => {
          asked.push(cs.length);
          return site({});
        },
      }),
    );
    expect(asked).toEqual([1]);
  });
});

describe("the site step in a worker", () => {
  const net = { ...workers.network, recheckAllowlist: OPEN };
  const worker = { node: "pve2", vmid: 9001, name: "w" };
  const posted: { path: string; rule: unknown }[] = [];
  let failPost = false;
  const pveLike = {
    post: async (path: string, rule: unknown) => {
      if (failPost) throw new Error("the firewall refused the rule");
      posted.push({ path, rule });
    },
  } as unknown as FakeCluster;
  const said: string[] = [];
  const o = {
    workers: { pve: pveLike, pool: POOL, net, cfg: CFG, dispatcherCert: CERT, starts: newStarts() },
    target: {
      ...{ staging: { check: CHECK, waitMs: HOUR, site: SITE }, work: WORK },
      ...{ services: "compose.yml", past: { images: {}, hosts: {} }, browserTests: [] },
    },
    log: (m: string) => void said.push(m),
  } as unknown as Parameters<typeof onTheSite>[0];
  type Io = Parameters<typeof onTheSite>[3] & object;
  /** The worker's side: which files can run on the site, whether it answers, and what fails. */
  const io = (o: {
    can?: (path: string) => number;
    late?: boolean;
    answers?: boolean[];
    fails?: Io["fails"];
  }) => {
    const asked: string[] = [];
    const answers = [...(o.answers ?? [true, true])];
    const it: Io = {
      run: async (_i, script, _m, arg = "") => {
        if (script === SITE.capable) {
          asked.push(arg);
          return { code: o.can?.(arg) ?? 0, isLate: o.late ?? false, said: "why" };
        }
        asked.push(`reach ${arg}`);
        return { code: answers.shift() ? 0 : 1, isLate: false, said: "no answer" };
      },
      fails: o.fails ?? (async () => ({ failed: [], unrun: [], gone: [] })),
    };
    return { it, asked };
  };
  beforeEach(() => {
    posted.splice(0);
    said.splice(0);
    failPost = false;
  });

  test("asks each file once, opens the way, waits for the site, and runs only what can run there", async () => {
    const ran: string[][] = [];
    const { it, asked } = io({
      can: (p) => (p.startsWith("e2e/") ? 0 : 1),
      fails: async (_i, cs) => {
        ran.push(cs.map((c) => c.path));
        return { failed: [], unrun: [], gone: ["the test is gone"] };
      },
    });
    const site = "e2e/site.e2e.test.ts";
    const out = await onTheSite(
      o,
      worker,
      [crit(1, site), crit(2, "apps/a.test.ts"), crit(3, site)],
      it,
    );
    expect(asked).toEqual([site, "apps/a.test.ts", `reach ${SITE.url}${SITE.health}`]);
    expect(ran).toEqual([[site, site]]);
    expect(posted).toEqual([
      {
        path: "/nodes/pve2/qemu/9001/firewall/rules",
        rule: {
          ...{ type: "out", action: "ACCEPT", dest: "203.0.113.10", proto: "tcp", dport: "443" },
          ...{ comment: "agent-factory: staging", enable: 1 },
        },
      },
    ]);
    expect(out).toEqual({
      failed: [],
      unrun: ["the test is gone"],
      checked: [label(1, site), label(3, site)],
      notOnSite: [label(2, "apps/a.test.ts")],
    });
    expect(said.join("\n")).toContain("`apps/a.test.ts` cannot run there: why");
  });

  test("opens no way to the site when no test can run there", async () => {
    const { it, asked } = io({ can: () => 1 });
    const out = await onTheSite(o, worker, [crit(1, "a.test.ts")], it);
    expect(posted).toEqual([]);
    expect(asked).toEqual(["a.test.ts"]);
    expect(out.notOnSite).toEqual([label(1, "a.test.ts")]);
    expect(out.checked).toEqual([]);
  });

  test.each([
    ["an end that is neither yes nor no", { can: () => 2 }],
    ["no answer in time", { late: true }],
  ])("%s about a file is not knowing, and nothing is opened", async (_, how) => {
    const { it } = io(how);
    await expect(onTheSite(o, worker, [crit(1, "e2e/a.e2e.test.ts")], it)).rejects.toThrow(
      "can run against the staging site is not known",
    );
    expect(posted).toEqual([]);
  });

  test("a site that does not answer the worker runs no test", async () => {
    let ran = false;
    const { it } = io({
      answers: [false],
      fails: async () => {
        ran = true;
        return { failed: [], unrun: [], gone: [] };
      },
    });
    await expect(onTheSite(o, worker, [crit(1, "e2e/a.e2e.test.ts")], it)).rejects.toThrow(
      "did not answer the worker",
    );
    expect(ran).toBe(false);
  });

  test("tests that fail while the site stopped answering are not taken for failed", async () => {
    const { it } = io({
      answers: [true, false],
      fails: async () => ({ failed: ["A fails."], unrun: [], gone: [] }),
    });
    await expect(onTheSite(o, worker, [crit(1, "e2e/a.e2e.test.ts")], it)).rejects.toThrow(
      "did not answer the worker",
    );
  });

  test("a firewall that refuses the rule is not knowing", async () => {
    failPost = true;
    const { it } = io({});
    await expect(onTheSite(o, worker, [crit(1, "e2e/a.e2e.test.ts")], it)).rejects.toThrow(
      "the firewall refused the rule",
    );
  });

  test("a target with no staging site is refused plainly", async () => {
    const bare = { ...o, target: { ...o.target, staging: { check: CHECK, waitMs: HOUR } } };
    await expect(onTheSite(bare, worker, [crit(1, "a.test.ts")], io({}).it)).rejects.toThrow(
      "names no staging site",
    );
  });
});

describe("the script that asks whether the site answers the worker", () => {
  const servers: { stop: (force?: boolean) => void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });
  const answering = (status: number) => {
    const s = Bun.serve({ port: 0, fetch: () => new Response("x", { status }) });
    servers.push(s);
    return `http://127.0.0.1:${s.port}/api/health`;
  };
  /**
   * Its exit code and what it said, with one try and no wait between tries. Not spawnSync: that
   * would hold up the server in this same process that it asks.
   */
  const reach = async (url: string) => {
    const p = Bun.spawn(["bash", "-c", REACH, "-", url, "1", "0"], { stdout: "pipe" });
    const said = await new Response(p.stdout).text();
    return { code: await p.exited, said };
  };

  test("a 2xx answer is an answer", async () => {
    expect((await reach(answering(200))).code).toBe(0);
  });

  test.each([[403], [404], [302], [503]])(
    "%p is no answer from the site, and says so",
    async (status) => {
      const out = await reach(answering(status));
      expect(out.code).toBe(1);
      expect(out.said).toContain(String(status));
    },
  );

  test("a port nothing listens on is no answer, and says why", async () => {
    const s = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const url = `http://127.0.0.1:${s.port}/`;
    s.stop(true);
    const out = await reach(url);
    expect(out.code).toBe(1);
    expect(out.said).toContain("the last answer:");
  });
});
