/** A history is recorded as the dispatcher records it, and then each number is read. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ForgeError, type PullCommit } from "../forge";
import { didIn, Numbers, parseReportConfig, readPeople } from "../numbers";
import { type Job, type Lease, openDb, PULL_CLOSED, RED_MAIN, Store } from "../store";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-12T13:00:00Z");
const CONFIG = { hour: 13, last: 10, peoplePercent: 30, maxRewrittenPercent: 30 };
const SHA = "a".repeat(40);

let now: number;
let db: ReturnType<typeof openDb>;
let store: Store;
let lastTurn: number | null;

beforeEach(() => {
  now = T0;
  lastTurn = T0;
  db = openDb(":memory:");
  store = new Store(db, () => now);
});
afterEach(() => db.close());

const numbers = (over: Partial<typeof CONFIG> = {}, classes = ["small"]) =>
  new Numbers({
    ...{ store, config: { ...CONFIG, ...over }, classes, cases: ["ENG-2"], stuckMs: 3 * HOUR },
    ...{ lastTurn: () => lastTurn, now: () => now },
  });
const did = (from = T0, to = T0 + DAY) => didIn(store.past(), from, to);

let count = 0;
const job = (ticket: string) => store.newest(ticket) as Job;
const add = (ticket: string, cls = "small") =>
  store.enqueue({ ticket, target: "t", class: cls }) as Job;
/** A run of the next job that opens a pull request, half an hour later. */
const opens = (pull = ++count): Lease => {
  const l = store.claim({ owner: "me", leaseMs: DAY, limit: 9 }) as Lease;
  store.startRun(l, `r-${++count}`, "p1");
  now += 30 * MIN;
  store.opened(l, pull);
  store.release(l, { state: "full_ci", run: { result: "done" } });
  return l;
};
/** Merged work of which so many lines are by the factory and so many by people. */
const merged = (ticket: string, factory: number, people: number, cls = "small") => {
  const { id } = add(ticket, cls);
  opens();
  now += 30 * MIN;
  store.move(id, "full_ci", "in_review");
  store.move(id, "in_review", "done");
  store.readPull(id, { factory, people });
};
const dropped = (ticket: string) => {
  const { id } = add(ticket);
  opens();
  store.move(id, "full_ci", "closed", PULL_CLOSED);
};

describe("the tickets that the factory proposed", () => {
  const spec = { ticketClass: "small", acceptance: ["a"] };
  const propose = (ticket: string, cls = "small") => {
    const { id } = store.enqueue({ ticket, target: "t", class: "none", gaps: "no" }) as Job;
    const t = { title: "x", text: "", spec: { ...spec, ticketClass: cls }, after: [], whole: true };
    store.endProposal(id, "proposed", "x", [t]);
  };
  /** What was proposed for it was taken, and work began. */
  const begun = (ticket: string, acceptance = ["a"]) => {
    const proposal = store.newest(ticket);
    if (proposal) store.acceptedProposal(proposal.id, false);
    store.enqueue({ ticket, target: "t", class: "small", spec: { ...spec, acceptance } });
    opens();
    const { id } = job(ticket);
    store.move(id, "full_ci", "in_review");
    store.move(id, "in_review", "done");
    return id;
  };
  const status = (n = numbers()) => n.status().find((s) => s.class === "small")?.proposed;
  const report = () => numbers().report(T0, now + 1);

  test("are counted by how they were taken, and by what became of their work", () => {
    expect(report()).not.toContain("proposed");
    for (const n of [1, 2, 3, 4]) propose(`ENG-${n}`);
    propose("ENG-5", "large");
    expect(report()).toContain(
      "• of the last 4 tickets proposed: 0 begun as proposed, 0 changed first, 4 not taken",
    );
    store.readPull(begun("ENG-1"), { factory: 10, people: 0 });
    store.readPull(begun("ENG-2"), { factory: 10, people: 90 });
    // What people changed in its work is not known yet.
    begun("ENG-3", ["b"]);
    expect(status()).toEqual({
      ...{ tickets: 4, begun_as_they_were: 2, begun_changed: 1, not_begun: 1 },
      merged_as_they_were: { n: 1, of: 2, percent: 50 },
      outcome_unknown: 1,
    });
    // What is not known is said, and not left out of a share that looks whole.
    expect(report()).toContain(
      "• of the last 4 tickets proposed: 2 begun as proposed, 1 changed first, 1 not taken; merged much as they were: 1 of 2, and of 1 it is not known yet",
    );
    // Only the last few, as for the other rates.
    expect(status(numbers({ last: 2 }))).toMatchObject({ tickets: 2, begun_changed: 1 });
  });
});

describe("what came of the tickets", () => {
  test("counts each from its label to its merge", () => {
    merged("ENG-1", 10, 0);
    const { id } = add("ENG-2");
    opens();
    store.move(id, "full_ci", "follow_up", "CI is red", { commit: SHA });
    opens(job("ENG-2").pull as number);
    now += HOUR;
    store.move(id, "full_ci", "in_review");
    expect(did()).toEqual({
      ...{ taken: ["ENG-1", "ENG-2"], sentBack: [], green: ["ENG-1", "ENG-2"] },
      firstTry: { n: 1, of: 2, percent: 50 },
      // One after 60 minutes, and one after two runs and an hour.
      minutesToGreen: 90,
      ...{ merged: ["ENG-1"], closed: [], blocked: [], takenBack: [], runsPerTicket: 1 },
    });
  });

  test("a ticket that came in again is one ticket, with all its runs", () => {
    add("ENG-1");
    const l = opens();
    store.move(l.job.id, "full_ci", "blocked", "red for the last time");
    now += DAY;
    merged("ENG-1", 1, 0);
    expect(did(T0 + DAY, T0 + 2 * DAY)).toMatchObject({
      ...{ taken: ["ENG-1"], merged: ["ENG-1"], runsPerTicket: 2 },
      // Its first try was settled the day before.
      firstTry: { n: 0, of: 0, percent: null },
    });
    expect(did().firstTry).toEqual({ n: 0, of: 1, percent: 0 });
  });

  test("what a person asks for before CI has ended says nothing of CI", () => {
    const { id } = add("ENG-1");
    opens();
    store.move(id, "full_ci", "follow_up", "please rename it", { reviews: [1] });
    expect(did().firstTry.of).toBe(0);
    opens(job("ENG-1").pull as number);
    store.move(id, "full_ci", "in_review");
    expect(did().firstTry).toEqual({ n: 1, of: 1, percent: 100 });
  });

  test("a ticket that was sent back waited for its author until it came again", () => {
    store.enqueue({ ticket: "ENG-1", target: "t", class: "small", gaps: "no criteria" });
    expect(did()).toMatchObject({ taken: [], sentBack: ["ENG-1"] });
    store.close(job("ENG-1").id, "it came again");
    now += 5 * HOUR;
    merged("ENG-1", 1, 0);
    expect(did().minutesToGreen).toBe(60);
  });

  test("a closed pull request and a ticket that was taken back are two things", () => {
    dropped("ENG-1");
    add("ENG-2");
    store.close(job("ENG-2").id, "the label is gone");
    expect(did()).toMatchObject({
      ...{ closed: ["ENG-1"], takenBack: ["ENG-2"] },
      // Nobody needs to wait for CI to know what came of the first; the second says nothing.
      firstTry: { n: 0, of: 1, percent: 0 },
    });
  });

  test("says where each blocked one stopped, and not in whose words", () => {
    const why = "the agent says: s3cret words of the ticket";
    const blocks = (ticket: string, act: (l: Lease) => void) => {
      add(ticket);
      act(store.claim({ owner: "me", leaseMs: MIN, limit: 9 }) as Lease);
    };
    blocks("ENG-1", (l) => {
      store.startRun(l, "b-1", "p1");
      store.step(l, "implement", "failed", { error: why });
      store.release(l, { state: "blocked", reason: why, run: { result: "failed" } });
    });
    blocks("ENG-2", (l) => store.release(l, { state: "blocked", reason: why }));
    blocks("ENG-3", () => {
      now += 2 * MIN;
      store.recover(1);
    });
    add("ENG-4");
    store.move(opens().job.id, "full_ci", "blocked", why);
    merged("ENG-5", 1, 0);
    store.endRecheck(job("ENG-5").id, "failed", why);
    // Its worker was gone, which is the fault of no step.
    blocks("ENG-6", (l) => {
      store.startRun(l, "b-6", "p1");
      store.release(l, { state: "blocked", reason: why, run: { result: "lost" } });
    });
    expect(did().blocked).toEqual([
      { ticket: "ENG-1", cause: "the step implement" },
      { ticket: "ENG-2", cause: "before a run" },
      { ticket: "ENG-3", cause: "its dispatcher died on it" },
      { ticket: "ENG-4", cause: "CI" },
      { ticket: "ENG-5", cause: "does not hold on staging" },
      { ticket: "ENG-6", cause: "its run" },
    ]);
    expect(numbers().report(T0, T0 + DAY)).not.toContain("s3cret");
    expect(JSON.stringify(numbers().status())).not.toContain("s3cret");
  });

  test("the end of one day is the beginning of the next", () => {
    add("ENG-1");
    expect(did(T0 - DAY, T0).taken).toEqual([]);
    expect(did(T0, T0 + 1).taken).toEqual(["ENG-1"]);
  });
});

describe("a class of which people rewrite too much", () => {
  test("stops with the fourth of ten, and not with the third", () => {
    for (const t of ["ENG-1", "ENG-2"]) merged(t, 60, 40);
    merged("ENG-3", 70, 30);
    dropped("ENG-4");
    // The third is just at the limit, and that is not above it.
    expect(numbers().stopped()).toEqual(new Map());
    merged("ENG-5", 69, 31, "other");
    expect(numbers().stopped()).toEqual(new Map());
    merged("ENG-6", 6959, 3041);
    expect(numbers().stopped()).toEqual(new Map([["small", ["ENG-1", "ENG-2", "ENG-4", "ENG-6"]]]));
  });

  test("only its last ones count", () => {
    for (let i = 1; i <= 3; i++) merged(`ENG-${i}`, 0, 1);
    for (let i = 4; i <= 11; i++) merged(`ENG-${i}`, 1, 0);
    dropped("ENG-12");
    // The first two are none of the last ten.
    expect(numbers().stopped().size).toBe(0);
    expect(numbers().status()[0]?.last.rewritten).toEqual({
      ...{ n: 2, of: 10, percent: 20 },
      pulls: ["ENG-3", "ENG-12"],
    });
  });

  test("of which that is not known has its own number, and stops nothing", () => {
    for (let i = 1; i <= 4; i++) {
      const { id } = add(`ENG-${i}`);
      opens();
      store.move(id, "full_ci", "done");
      if (i > 1) store.readPull(id, "it is gone");
    }
    expect(numbers().stopped().size).toBe(0);
    expect(numbers().status()[0]?.last).toMatchObject({
      rewritten: { n: 0, of: 0, percent: null },
      people_unknown: 4,
    });
    expect(numbers().report(T0, T0 + DAY)).toContain(
      "rewritten or closed by people: no pull request to count yet, and of 4 more that is not known",
    );
  });

  test("one that was merged all the same is asked for as a case of the benchmark", () => {
    expect(numbers().report(T0, T0 + DAY)).not.toContain("no case");
    merged("ENG-1", 1, 9);
    // It is one already; nobody rewrote this; and there is no fix of that.
    merged("ENG-2", 1, 9);
    merged("ENG-3", 9, 1);
    dropped("ENG-4");
    expect(numbers().report(T0, T0 + DAY)).toContain(
      `no case of the benchmark yet: ENG-1 (${job("ENG-1").pull}); `,
    );
  });

  test("a person opens it again, and what was before counts no more", () => {
    for (let i = 1; i <= 4; i++) dropped(`ENG-${i}`);
    // Its merge is read late, and is from before all the same.
    const { id } = add("ENG-5");
    opens();
    store.move(id, "full_ci", "done");
    expect(numbers().stopped().has("small")).toBe(true);
    now += MIN;
    expect(numbers().openAgain("small")).toBe(true);
    store.readPull(id, { factory: 0, people: 9 });
    expect(numbers().stopped().size).toBe(0);
    expect(numbers().openAgain("small")).toBe(false);
    now += MIN;
    for (let i = 6; i <= 8; i++) dropped(`ENG-${i}`);
    expect(numbers().stopped().size).toBe(0);
    dropped("ENG-9");
    expect(numbers().stopped().get("small")?.length).toBe(4);
  });

  test("opening one that had not stopped forgets nothing", () => {
    for (let i = 1; i <= 3; i++) dropped(`ENG-${i}`);
    expect(numbers().openAgain("small")).toBe(false);
    now += MIN;
    dropped("ENG-4");
    expect(numbers().stopped().has("small")).toBe(true);
  });
});

describe("the report", () => {
  test("says that there is no ticket, and not 0 %", () => {
    lastTurn = null;
    expect(numbers({}, ["small", "docs"]).report(T0 - DAY, T0)).toBe(
      [
        ":bar_chart: *The factory from 2026-12-11 13:00 to 2026-12-12 13:00 UTC*",
        "*small*: no ticket yet",
        "*docs*: no ticket yet",
        "*Agents*: no calls",
        "Now: the loop is off, so no ticket is worked on",
      ].join("\n"),
    );
    expect(numbers().status()).toMatchObject([
      {
        ...{ class: "small", stopped: null, tickets: 0 },
        last_30_days: { green_first_try: { percent: null }, minutes_to_green: null },
        last: { green_first_try: { percent: null }, rewritten: { percent: null } },
      },
    ]);
  });

  test("says each number of the day, and how it stands now", () => {
    merged("ENG-1", 10, 0);
    for (let i = 2; i <= 5; i++) dropped(`ENG-${i}`);
    add("ENG-6");
    const l = store.claim({ owner: "me", leaseMs: DAY, limit: 9 }) as Lease;
    const run = store.startRun(l, "r-now", "p1");
    const used = { inputTokens: 12_000, outputTokens: 340, costUsd: 1.5, error: null };
    store.called(run, { profile: "p1", purpose: "plan", ...used } as never);
    add("ENG-7");
    store.pause(RED_MAIN, "main is red: words of a job");
    now += 4 * HOUR;
    const said = numbers()
      .report(T0, T0 + DAY)
      .split("\n");
    expect(said).toEqual([
      ":bar_chart: *The factory from 2026-12-12 13:00 to 2026-12-13 13:00 UTC*",
      "*small*: 7 tickets taken on",
      "• green: ENG-1, 1 h 0 min after the ticket on average",
      "• merged: ENG-1",
      "• closed without a merge: ENG-2, ENG-3, ENG-4, ENG-5",
      "• runs for each ticket that ended: 1",
      "• green at the first try: 1 of the last 5 tickets (20 %)",
      "• rewritten or closed by people: 4 of the last 5 pull requests (80 %)",
      "• :no_entry: it takes no new runs, because too much was rewritten: ENG-2, ENG-3, ENG-4, ENG-5",
      "*p1*: 1 call, 12,000 tokens in, 340 out, 1.50 USD",
      "Now: 1 waiting, 0 in review, 1 being worked on; stuck: ENG-6; paused by red-main",
    ]);
    // Of another day it says so, and what was used then is not in it.
    const next = numbers().report(T0 + DAY, T0 + 2 * DAY);
    expect(next).toContain("*small*: nothing happened\n");
    expect(next).toContain("*Agents*: no calls");
    expect(numbers().report(T0 - DAY, T0)).toContain("*Agents*: no calls");
  });

  test("names the rest of what did not happen well, and not endlessly many", () => {
    store.enqueue({ ticket: "ENG-1", target: "t", class: "small", gaps: "x" });
    for (let i = 2; i <= 13; i++) {
      add(`ENG-${i}`);
      store.close(job(`ENG-${i}`).id, "gone");
    }
    add("ENG-20");
    const l = store.claim({ owner: "me", leaseMs: DAY, limit: 9 }) as Lease;
    store.release(l, { state: "blocked", reason: "x" });
    const said = numbers().report(T0, T0 + DAY);
    expect(said).toContain("• sent back, for something was missing: ENG-1\n");
    expect(said).toContain("ENG-10, ENG-11 and 2 more\n");
    expect(said).toContain("• blocked: ENG-20 (before a run)\n");
  });

  test("a class that is not set up any more keeps its numbers", () => {
    merged("ENG-1", 1, 0, "old");
    expect(numbers().report(T0, T0 + DAY)).toContain("*old*: 1 ticket taken on");
    expect(
      numbers()
        .status()
        .map((c) => c.class),
    ).toEqual(["small", "old"]);
  });
});

describe("who wrote what", () => {
  const SELF = "agent-bot@example.com";
  let commits: (pull: number) => PullCommit[];
  let log: string[];
  const read = () =>
    readPeople({
      ...{ store, self: SELF, log: (m) => log.push(m) },
      forge: { commits: async (pull) => commits(pull) },
    });
  beforeEach(() => {
    log = [];
    const { id } = add("ENG-1");
    opens();
    store.move(id, "full_ci", "done");
  });
  const lines = () => store.pulled()[0]?.lines;

  test("is counted by the author of each commit, without merges, and read once", async () => {
    commits = () => [
      { by: "Agent-Bot@example.com", lines: 50, isMerge: false },
      { by: "alice@example.com", lines: 7, isMerge: false },
      { by: "alice@example.com", lines: 900, isMerge: true },
    ];
    await read();
    expect(lines()).toEqual({ factory: 50, people: 7 });
    commits = () => {
      throw new Error("it is asked again");
    };
    await read();
    expect(log).toEqual([]);
  });

  test("is asked again when the forge cannot say it now, or refuses the factory", async () => {
    for (const e of [
      new ForgeError("502", { afterMs: 1 }),
      new ForgeError("403", null, 403, true),
      new Error("a mistake"),
    ]) {
      commits = () => {
        throw e;
      };
      await expect(read()).rejects.toBe(e);
      expect(store.toRead().length).toBe(1);
    }
  });

  test("one that the forge cannot say keeps nobody from asking for the next", async () => {
    const { id } = add("ENG-2");
    opens();
    store.move(id, "full_ci", "done");
    const bad = job("ENG-1").pull;
    const e = new ForgeError("502", { afterMs: 1 });
    commits = (pull) => {
      if (pull === bad) throw e;
      return [{ by: SELF, lines: 3, isMerge: false }];
    };
    await expect(read()).rejects.toBe(e);
    expect(store.toRead().map((j) => j.ticket)).toEqual(["ENG-1"]);
    expect(store.pulled().map((p) => p.lines)).toEqual([null, { factory: 3, people: 0 }]);
  });

  test("each that cannot be read is in the log, also behind another", async () => {
    const { id } = add("ENG-2");
    opens();
    store.move(id, "full_ci", "done");
    const bad = job("ENG-1").pull;
    commits = (pull) => {
      throw pull === bad
        ? new ForgeError("502", { afterMs: 1 })
        : new ForgeError("403", null, 403, true);
    };
    await expect(read()).rejects.toThrow("502");
    expect(log).toEqual([
      expect.stringMatching(/^ENG-1: its pull request \d+ could not be read: 502$/),
      expect.stringMatching(/^ENG-2: its pull request \d+ could not be read: 403$/),
    ]);
  });

  test("no commit at all is not taken for work that nobody touched", async () => {
    commits = () => [{ by: "alice@example.com", lines: 9, isMerge: true }];
    await read();
    expect([lines(), store.toRead()]).toEqual([null, []]);
    expect(log.join()).toContain("is not known: the forge names no commit of it");
  });

  test("is said to be unknown when the forge will never say it", async () => {
    commits = () => {
      throw new ForgeError("one could not be read", null);
    };
    await read();
    expect([lines(), store.toRead()]).toEqual([null, []]);
    expect(log).toEqual([
      expect.stringMatching(
        /^ENG-1: what people changed in .* is not known: one could not be read$/,
      ),
    ]);
  });
});

describe("the config", () => {
  const ok = { hour: 0, last: 10, people_percent: 30, max_rewritten_percent: 30 };

  test("the one in the repo is usable", async () => {
    const file = new URL("../../../../config/factory.yaml", import.meta.url);
    const { dispatcher } = Bun.YAML.parse(await Bun.file(file).text()) as {
      dispatcher: { report: unknown };
    };
    expect(parseReportConfig(dispatcher.report)).toEqual(CONFIG);
  });

  test("a key that is missing or wrong is named", () => {
    expect(parseReportConfig(ok).hour).toBe(0);
    expect(() => parseReportConfig(undefined)).toThrow("dispatcher.report.hour");
    for (const [key, value] of [
      ["hour", 24],
      ["hour", "13"],
      ["last", 0],
      ["last", 101],
      ["people_percent", 100],
      ["max_rewritten_percent", 1.5],
    ] as const)
      expect(() => parseReportConfig({ ...ok, [key]: value })).toThrow(`dispatcher.report.${key} `);
  });
});
