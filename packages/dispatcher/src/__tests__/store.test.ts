import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepSecret } from "../secrets";
import {
  type AgentCalled,
  type Job,
  type JobState,
  type Lease,
  LeaseLost,
  MIGRATIONS,
  openDb,
  PULL_CLOSED,
  STEPS,
  type Step,
  Store,
  WORKED_AS_IT_IS,
} from "../store";

const MIN = 60_000;
let dir: string;
let file: string;
let db: Database;
let clock: number;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-store-"));
  file = join(dir, "state.sqlite");
  clock = 1_000_000;
  db = openDb(file);
  store = new Store(db, () => clock);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const add = (ticket: string) => store.enqueue({ ticket, target: "t", class: "backend" });
// Every claim names the same owner, as one dispatcher's do: only the lease tells them apart.
const claim = (limit = 2) => store.claim({ owner: "host", leaseMs: 5 * MIN, limit });
/** Claims and insists on getting something. */
const take = (): Lease => {
  const l = claim(9);
  if (!l) throw new Error("nothing to claim");
  return l;
};
const begin = (ticket: string): Lease => {
  add(ticket);
  return take();
};
const beginRun = (ticket: string, runId: string): Lease => {
  const l = begin(ticket);
  store.startRun(l, runId, "p");
  return l;
};
/** A job that has ended well, with a pull request that is merged or without one. */
const isDone = (ticket: string, pull?: number): number => {
  const l = begin(ticket);
  store.startRun(l, `r-${l.job.id}`, "p");
  if (pull) store.opened(l, pull);
  store.release(l, { state: "done", run: { result: "done" } });
  return l.job.id;
};
/** Records every step up to and including `last` as done. */
const through = (l: Lease, last: Step) => {
  for (const s of STEPS.slice(0, STEPS.indexOf(last) + 1)) store.step(l, s, "done");
};
const runs = () => db.query("SELECT id, phase, result FROM runs ORDER BY started_at, id").all();

test("of two pauses of a profile the longer one stays", () => {
  const now = Date.now();
  const paused = () => store.overview(0).profiles.paused.map((p) => [p.until, p.reason]);
  const [soon, late] = [now + 1e6, now + 2e6];
  store.pauseProfile("p", soon, "soon");
  store.pauseProfile("p", late, "late");
  store.pauseProfile("p", soon, "soon");
  expect(paused()).toEqual([[late, "late"]]);
  store.pauseProfile("p", null, "a person");
  store.pauseProfile("p", late, "late");
  expect(paused()).toEqual([[null, "a person"]]);
  expect([store.resumeProfile("p"), store.resumeProfile("p")]).toEqual([true, false]);
  store.pauseProfile("p", soon, "soon");
  expect(paused()).toEqual([[soon, "soon"]]);
});

test("what a call used is kept also when the run has lost its job", () => {
  const l = beginRun("T-1", "r1");
  store.release(l, { state: "blocked", reason: "x", run: { result: "x" } });
  const run = { id: "r1", job_id: l.job.id };
  store.called(run, { profile: "p", call: "plan-1", status: "ok", costUsd: 2 });
  expect(store.used(0)).toMatchObject([{ profile: "p", calls: 1, costUsd: 2, uncosted: 0 }]);
});

test("a call that names no cost is free only if its provider never answered", () => {
  const l = beginRun("T-1", "r1");
  const uncosted = (data: object) => {
    const before = store.used(0)[0]?.uncosted ?? 0;
    store.called(
      { id: "r1", job_id: l.job.id },
      { profile: "p", call: "c", status: "ok", ...data },
    );
    return (store.used(0)[0]?.uncosted ?? 0) - before;
  };
  expect(uncosted({ inputTokens: 7, outputTokens: 3 })).toBe(1);
  expect(uncosted({ status: "failed" })).toBe(1);
  expect(uncosted({ status: "limit" })).toBe(1);
  expect(uncosted({ status: "upstream_error", answered: true })).toBe(1);
  expect(uncosted({ status: "upstream_error" })).toBe(0);
  expect(uncosted({ costUsd: 0 })).toBe(0);
});

test("what the calls used is found without reading every event", () => {
  const plan = db
    .query("EXPLAIN QUERY PLAN SELECT count(*) FROM events WHERE step = 'agent' AND at >= 1")
    .all() as { detail: string }[];
  expect(plan.map((p) => p.detail).join()).toContain("events_of_agents");
});

test("no text it is given brings a secret into the file", () => {
  const secret = keepSecret("store-secret-0123");
  const said = `it says ${secret}`;
  store.enqueue({ ticket: "T-1", target: "t", class: "backend", gaps: said });
  const l = beginRun("T-2", "r1");
  store.pause("target", said);
  store.step(l, "context", "failed", { error: said });
  store.effect(l, "x", "done", { said });
  store.called({ id: "r1", job_id: l.job.id }, { profile: "p", call: said, status: "ok" });
  store.pauseProfile("p", null, said);
  store.release(l, { state: "blocked", reason: said, run: { result: said } });
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(db.query("SELECT count(*) AS n FROM events WHERE data LIKE '%[REDACTED]%'").get()).toEqual(
    {
      n: 6,
    },
  );
  expect(store.job(1)?.reason).toBe("it says [REDACTED]");
  expect(store.pauses()[0]?.reason).toBe("it says [REDACTED]");
  expect(Buffer.from(db.serialize()).includes("store-secret")).toBe(false);
});

test("what is taken out of an event leaves the event readable", () => {
  keepSecret("nstore-secret-4567");
  const l = beginRun("T-1", "r1");
  const data = { said: "a\nstore-secret-4567 nstore-secret-4567" };
  store.effect(l, "x", "done", data);
  const said = "a\nstore-secret-4567 [REDACTED]";
  expect(store.events(l.job.id).at(-1)?.data).toEqual({ said });
});

describe("openDb", () => {
  test("is durable WAL with foreign keys on", () => {
    const pragma = (name: string) => Object.values(db.query(`PRAGMA ${name}`).get() as object)[0];
    expect(pragma("journal_mode")).toBe("wal");
    expect(pragma("synchronous")).toBe(2);
    expect(pragma("foreign_keys")).toBe(1);
    expect(() => store.effect(99, "x", "done")).toThrow(/FOREIGN KEY/);
  });

  test("a reopened file keeps its jobs and is not migrated again", () => {
    add("T-1");
    const again = openDb(file);
    expect(new Store(again).job(1)?.ticket).toBe("T-1");
    again.close();
  });

  test("an older file is brought forward with its rows, even when a table is rebuilt", () => {
    beginRun("T-1", "r-1");
    const rebuild = `CREATE TABLE jobs_new AS SELECT *, 'x' AS extra FROM jobs;
      DROP TABLE jobs;
      CREATE TABLE jobs (id INTEGER PRIMARY KEY, ticket TEXT, extra TEXT);
      INSERT INTO jobs SELECT id, ticket, extra FROM jobs_new;
      DROP TABLE jobs_new;`;
    const next = openDb(file, [...MIGRATIONS, rebuild]);
    expect(next.query("SELECT * FROM jobs").all()).toEqual([{ id: 1, ticket: "T-1", extra: "x" }]);
    expect(next.query("SELECT id, job_id FROM runs").all()).toEqual([{ id: "r-1", job_id: 1 }]);
    expect(next.query("PRAGMA user_version").get()).toEqual({
      user_version: MIGRATIONS.length + 1,
    });
    next.close();
    expect(() => openDb(file)).toThrow(/deploy the version that wrote it/);
  });

  test("a pause from before the column for it began when it was last found", () => {
    const old = join(dir, "old.sqlite");
    const before = openDb(old, MIGRATIONS.slice(0, 2));
    before.run("INSERT INTO pauses (source, reason, at) VALUES ('forge', 'down', 7)");
    before.close();
    const now = openDb(old);
    expect(new Store(now).pauses()).toEqual([{ source: "forge", reason: "down", at: 7, since: 7 }]);
    now.close();
  });

  test("merged work is checked on staging by one at a time, until something came of it", () => {
    const ids = () => store.toRecheck().map((r) => [r.job.ticket, r.begun, r.tries]);
    const id = isDone("T-1", 7);
    isDone("T-2");
    expect(ids()).toEqual([["T-1", 0, 0]]);
    const until = clock + MIN;
    store.beginAside("rechecks", id, "t-1-staging-1", until);
    expect(ids()).toEqual([]);
    expect(store.runState("t-1-staging-1")).toBe("running");
    expect(store.aside()).toEqual(["T-1"]);
    store.putBackAside("rechecks", id, 0, false);
    expect(store.runState("t-1-staging-1")).toBe("finished");
    expect(store.aside()).toEqual([]);
    expect(store.runState("t-1-staging-9")).toBe("unknown");
    // Its names are never used twice, also when a try does not count.
    expect(ids()).toEqual([["T-1", 1, 0]]);
    store.putBackAside("rechecks", id, until, true);
    expect(ids()).toEqual([]);
    // Its dispatcher died on this one.
    store.putBackAside("rechecks", id, 0, true);
    store.beginAside("rechecks", id, "t-1-staging-2", clock);
    expect(ids()).toEqual([["T-1", 2, 1]]);
    store.endRecheck(id, "unknown", "no room");
    expect(ids()).toEqual([]);
    expect(store.job(id)?.state).toBe("done");
    expect(store.untoldRechecks()).toMatchObject([{ job: { id }, what: "no room" }]);
    store.toldAside("rechecks", id);
    expect(store.untoldRechecks()).toEqual([]);
    expect(store.notHeld(0)).toEqual([{ ticket: "T-1", result: "unknown", what: "no room" }]);
    expect(store.notHeld(clock + 1)).toEqual([]);
    expect(() => store.beginAside("rechecks", id, "Bad Id", until)).toThrow("bad run id");
  });

  test("work that fails on staging blocks its job, unless the ticket has a newer one", () => {
    const id = isDone("T-1", 7);
    store.endRecheck(id, "failed", "it is broken");
    expect(store.job(id)).toMatchObject({ state: "blocked", reason: "it is broken" });
    expect(store.hasFailedThere(id)).toBe(true);
    expect(store.unannounced().map((j) => j.id)).toEqual([id]);
    // That tells the ticket already.
    expect(store.untoldRechecks()).toEqual([]);
    expect(store.notHeld(0).length).toBe(1);
    store.enqueue({ ticket: "T-1", target: "app", class: "backend" });
    expect([store.notHeld(0), store.toRecheck()]).toEqual([[], []]);
    expect(store.hasFailedThere(id + 1)).toBe(false);
  });

  test("work that fails there while its ticket has a newer job is told, and blocks nothing", () => {
    const id = isDone("T-1", 7);
    store.beginAside("rechecks", id, "t-1-staging-1", clock + MIN);
    store.enqueue({ ticket: "T-1", target: "app", class: "backend" });
    store.endRecheck(id, "failed", "it is broken");
    expect(store.job(id)?.state).toBe("done");
    expect(store.untoldRechecks()).toMatchObject([{ job: { id }, result: "failed" }]);
  });

  describe("what is proposed for a ticket that was sent back", () => {
    const sentBack = (ticket = "T-1", ticketId = `id-${ticket}`) => {
      const j = store.enqueue({ ticket, ticketId, target: "app", class: "none", gaps: "no" });
      if (!j) throw new Error("not enqueued");
      store.announced(store.job(j.id) as Job);
      return j.id;
    };
    const SPEC = { ticketClass: "backend", acceptance: ["a"] };
    const t = (spec: object = SPEC, after: number[] = [], whole = true) => ({
      ...{ title: "x", text: "", spec, after, whole },
    });
    const taken = () => store.proposed().map((p) => [p.ticket, p.taken]);
    const ready = (ticket: string, spec: object = SPEC) =>
      store.enqueue({ ticket, target: "app", class: "backend", spec }) as Job;

    test("is asked for once the ticket knows, by one at a time, until something came of it", () => {
      store.enqueue({ ticket: "T-0", target: "app", class: "none", gaps: "no" });
      expect(store.toPropose()).toEqual([]);
      const id = sentBack();
      const due = () => store.toPropose().map((p) => [p.job.ticket, p.begun, p.tries]);
      expect(due()).toEqual([["T-1", 0, 0]]);
      store.beginAside("proposals", id, "t-1-proposal-1", clock + MIN);
      expect([due(), store.aside()]).toEqual([[], ["T-1"]]);
      expect(store.runState("t-1-proposal-1")).toBe("running");
      store.putBackAside("proposals", id, 0, true);
      expect(store.runState("t-1-proposal-1")).toBe("finished");
      expect(due()).toEqual([["T-1", 1, 1]]);
      store.endProposal(id, "proposed", "take this", [t()]);
      expect(due()).toEqual([]);
      expect(store.untoldProposals()).toMatchObject([
        { job: { id }, result: "proposed", what: "take this" },
      ]);
      // Nobody can have read it yet.
      expect(store.proposalFor("T-1")).toBeNull();
      store.toldAside("proposals", id);
      expect(store.untoldProposals()).toEqual([]);
      expect(store.proposalFor("T-1")).toEqual({
        ...{ jobId: id, madeFrom: null, tickets: [t()], filed: [], questions: [] },
      });
      // It does not move the job.
      expect(store.job(id)?.state).toBe("needs_spec");
    });

    test("is not asked for when the ticket came in again, and nothing is told of none", () => {
      const id = sentBack();
      ready("T-1");
      expect(store.toPropose()).toEqual([]);
      store.endProposal(id, "none", "nothing", [], true);
      expect([store.untoldProposals(), store.proposalFor("T-1")]).toEqual([[], null]);
    });

    test("is known to have been taken as it was, or changed, when work begins", () => {
      const ids = [1, 2, 3, 4].map((n) => {
        const id = sentBack(`T-${n}`);
        store.endProposal(id, "proposed", "x", [t()]);
        return id;
      });
      // A person took the first three; the fourth nobody took, and its ticket was written anew.
      for (const id of ids.slice(0, 3)) store.acceptedProposal(id, false);
      ready("T-4", { acceptance: ["a"], ticketClass: "backend" });
      ready("T-1", { acceptance: ["a"], ticketClass: "backend" });
      ready("T-2", { ...SPEC, acceptance: ["b"] });
      // Sent back once more, nobody has begun.
      store.enqueue({ ticket: "T-3", target: "app", class: "none", gaps: "no" });
      expect(taken()).toEqual([
        ["T-1", "as_it_was"],
        ["T-2", "changed"],
        ["T-3", null],
        ["T-4", null],
      ]);
      expect(store.proposed()[0]?.class).toBe("backend");
      // What a person changes for a later try says nothing of it.
      store.close((store.newest("T-1") as Job).id, "again");
      ready("T-1", { ...SPEC, acceptance: ["c"] });
      expect(taken()[0]).toEqual(["T-1", "as_it_was"]);
    });

    test("kept with one workspace, before tickets could name several, is taken as it was", () => {
      const id = sentBack();
      const spec = { ...SPEC, workspace: "apps/api" };
      store.endProposal(id, "proposed", "x", [t(spec)]);
      store.acceptedProposal(id, false);
      ready("T-1", { ...SPEC, workspaces: ["apps/api"] });
      expect(taken()).toEqual([["T-1", "as_it_was"]]);
    });

    test("as several has no keys until they are filed, and follows a ticket that moves", () => {
      const id = sentBack();
      store.endProposal(id, "proposed", "x", [t(SPEC, [], false), t(SPEC, [1], false)], true);
      expect(taken()).toEqual([
        [null, null],
        [null, null],
      ]);
      expect(store.proposalFor("T-1")?.tickets.length).toBe(2);
      store.filedProposal(id, 1, "T-8");
      expect(store.proposalFor("T-1")?.filed).toEqual(["T-8"]);
      store.filedProposal(id, 2, "T-9");
      ready("T-9");
      expect(taken()).toEqual([
        ["T-8", null],
        ["T-9", "as_it_was"],
      ]);
      const other = sentBack("T-2", "uuid");
      store.endProposal(other, "proposed", "x", [t()]);
      store.renamed("uuid", "OPS-2");
      expect(taken().at(-1)).toEqual(["OPS-2", null]);
    });

    test("as several has its parts renamed and ended by their own rows, never a ticket's own", () => {
      const id = sentBack();
      store.endProposal(id, "proposed", "x", [t(SPEC, [], false), t(SPEC, [1], false)], true);
      store.filedProposal(id, 1, "T-8");
      store.filedProposal(id, 2, "T-9");
      // A ticket whose proposal went into it: its own row, of a job with no ticket id.
      store.endProposal(sentBack("T-2"), "proposed", "x", [t()]);
      store.partRenamed("T-2", "OPS-2");
      store.partRenamed("T-8", "OPS-8");
      expect(taken().map(([k]) => k)).toEqual(["OPS-8", "T-9", "T-2"]);
      expect(store.partEnded("T-2", 5)).toBe(false);
      expect(store.partsWithoutJob(10, 7)).toEqual(["OPS-8", "T-9"]);
      expect(store.partEnded("T-9", 5)).toBe(true);
      expect(store.partEnded("T-9", 6)).toBe(false);
      // Read again once the time has passed, and at each poll once open again.
      expect(store.partsWithoutJob(10, 7)).toEqual(["OPS-8"]);
      expect(store.partsWithoutJob(13, 7)).toEqual(["OPS-8", "T-9"]);
      expect(store.partEnded("T-9", null)).toBe(true);
      expect(store.partsWithoutJob(10, 7)).toEqual(["OPS-8", "T-9"]);
    });

    test("as one that is not all of it gets no key either until it is filed", () => {
      store.endProposal(sentBack(), "proposed", "x", [t(SPEC, [], false)], true);
      expect(taken()).toEqual([[null, null]]);
    });

    test("is to be taken once it is on the ticket, until that is done", () => {
      const [a, b] = [sentBack("T-1"), sentBack("T-2")];
      for (const id of [a, b]) store.endProposal(id, "proposed", "x", [t()], false, "v1");
      store.endProposal(sentBack("T-3"), "none", "nothing", [], true);
      expect(store.toTake()).toEqual([]);
      for (const id of [b, a]) store.toldAside("proposals", id);
      expect(store.toTake()).toEqual(["T-1", "T-2"]);
      store.tookProposal(a, null);
      expect(store.toTake()).toEqual(["T-2"]);
      // It came in again, so what was proposed is for a ticket of before.
      ready("T-2");
      expect(store.toTake()).toEqual([]);
      expect(store.events(a).at(-1)).toMatchObject({ step: "proposal-taken", data: { why: null } });
    });

    test("from before work began by it without a person is nobody's to take", () => {
      const before = openDb(
        join(dir, "before.sqlite"),
        MIGRATIONS.slice(
          0,
          MIGRATIONS.findIndex((m) => m.includes("made_from")),
        ),
      );
      const was = new Store(before, () => clock);
      const j = was.enqueue({ ticket: "T-1", target: "app", class: "none", gaps: "no" }) as Job;
      before.run(
        "INSERT INTO proposals (job_id, result, what, ended_at, told) VALUES (?, 'proposed', 'x', 1, 1)",
        [j.id],
      );
      before.close();
      const now = openDb(join(dir, "before.sqlite"));
      expect(new Store(now, () => clock).toTake()).toEqual([]);
      expect(new Store(now, () => clock).proposalFor("T-1")?.madeFrom).toBeNull();
      now.close();
    });

    test("is not asked for when the ticket is sent back to a person", () => {
      const j = { ticket: "T-1", target: "app", class: "none", gaps: "no" };
      const id = (store.enqueue({ ...j, noProposal: "It was worked out already." }) as Job).id;
      expect([store.hasProposal(id), store.toPropose(), store.untoldProposals()]).toEqual([
        ...[true, [], []],
      ]);
    });

    test("is asked for anew when the ticket says something else, and not at once", () => {
      const id = sentBack();
      for (let i = 0; i < 4; i++) store.beginAside("proposals", id, `t-1-proposal-${i + 1}`, 0);
      expect(store.hasProposal(id)).toBe(false);
      store.endProposal(id, "proposed", "x", [t()], true, "v1");
      expect([store.hasProposal(id), store.proposalFor("T-1")?.madeFrom]).toEqual([true, "v1"]);
      store.proposeAnew(id, clock + MIN);
      expect([store.proposalFor("T-1"), store.proposed(), store.toPropose()]).toEqual([
        ...[null, [], []],
      ]);
      clock += MIN;
      // All of its tries are to be had again, and the next run has a name of its own.
      expect(store.toPropose()).toMatchObject([{ begun: 4, tries: 0 }]);
    });

    test("is over once the work on each that was filed for it has ended, and that is told once", () => {
      const id = sentBack();
      store.endProposal(id, "proposed", "x", [t(SPEC, [], false), t(SPEC, [1], false)], true, "v");
      for (const [i, key] of ["T-8", "T-9"].entries()) store.filedProposal(id, i + 1, key);
      const close = (key: string) => store.close(ready(key).id, "given up");
      close("T-8");
      expect(store.partsOver()).toEqual([]);
      close("T-9");
      // Not all of it was begun as planned: its ticket was told that instead.
      expect([store.wasTaken(id), store.partsOver()]).toEqual([false, []]);
      store.tookProposal(id, null);
      expect(store.wasTaken(id)).toBe(true);
      expect(store.partsOver()).toMatchObject([
        { job: { id }, parts: ["T-8", "T-9"].map((ticket) => ({ ticket, end: "closed" })) },
      ]);
      // Sent back, only the ticket can say whether that is over. One in the queue goes on.
      store.enqueue({ ticket: "T-9", target: "app", class: "backend", gaps: "no" });
      expect(store.partsOver()[0]?.parts.map((p) => p.end)).toEqual(["closed", null]);
      const again = ready("T-8");
      expect(store.partsOver()).toEqual([]);
      store.close(again.id, "given up");
      expect(store.partsOver().length).toBe(1);
      store.toldParts(id);
      expect(store.partsOver()).toEqual([]);
      // A part merged since, by whatever way, has the ticket told again, once.
      const anew = ready("T-8");
      expect(store.partsOver()).toEqual([]);
      store.move(anew.id, anew.state, "done");
      expect(store.partsOver()[0]?.parts.map((p) => p.end)).toEqual(["done", null]);
      expect(store.partsRetold(id)).toBe(1);
      // Told it is done, or not all merged, it waits for nothing: newer work ending is no news.
      store.toldParts(id);
      expect(store.partsOver()).toEqual([]);
      const reopened = store.enqueue({ ticket: "T-1", target: "app", class: "backend" }) as Job;
      store.move(reopened.id, reopened.state, "done");
      expect(store.partsRetold(id)).toBe(1);
      // Told to wait for newer work on the ticket itself, it hears again once a read that found
      // nothing is on the ticket, or that work is merged; not when it is closed (a person did it).
      store.toldParts(id, true);
      const read = store.enqueue({
        ticket: "T-1",
        target: "app",
        class: "none",
        gaps: "no",
      }) as Job;
      store.beginAside("proposals", read.id, "t-1-read", clock + MIN);
      store.endProposal(read.id, "none", "Nothing more for an agent.");
      expect(store.partsRetold(id)).toBe(1);
      store.toldAside("proposals", read.id);
      expect(store.partsRetold(id)).toBe(2);
      expect(store.partsOver().length).toBe(1);
      store.toldParts(id, true);
      const closed = store.enqueue({ ticket: "T-1", target: "app", class: "backend" }) as Job;
      store.close(closed.id, "agent:ready was taken off");
      expect(store.partsRetold(id)).toBe(2);
      const merged = store.enqueue({ ticket: "T-1", target: "app", class: "backend" }) as Job;
      store.move(merged.id, merged.state, "done");
      expect(store.partsRetold(id)).toBe(3);
      // A read that found the ticket has all it needs is work about to begin, not an end.
      store.toldParts(id, true);
      const ready_ = store.enqueue({
        ticket: "T-1",
        target: "app",
        class: "none",
        gaps: "no",
      }) as Job;
      store.beginAside("proposals", ready_.id, "t-1-ready", clock + MIN);
      store.endProposal(ready_.id, "none", WORKED_AS_IT_IS);
      store.toldAside("proposals", ready_.id);
      expect(store.partsRetold(id)).toBe(3);
      // Its own round ending is no news to it.
      expect(store.partsRetold(read.id)).toBe(0);
    });

    test("holds no secret, and is counted by the day with what its agent used", () => {
      keepSecret("a-secret-of-the-store-0123");
      const id = sentBack();
      store.endProposal(id, "proposed", "a-secret-of-the-store-0123", [
        { ...t(), text: "a-secret-of-the-store-0123" },
      ]);
      const said = store.untoldProposals();
      store.toldAside("proposals", id);
      const kept = JSON.stringify([said, store.proposalFor("T-1")]);
      expect(kept).toContain('"text"');
      expect(kept).not.toContain("a-secret");
      const call = { call: "propose-1", profile: "p", status: "ok" } satisfies AgentCalled;
      store.called({ id: "t-1-proposal-1", job_id: id }, call);
      store.called({ id: "t-1-proposal-1", job_id: id }, call);
      store.called({ id: "t-1-proposal-2", job_id: id }, call);
      // The second try is another one; two calls of the same are not.
      expect(store.proposedSince(clock)).toBe(2);
      expect(store.proposedSince(clock + 1)).toBe(0);
      beginRun("T-5", "r-5");
      store.called({ id: "r-5", job_id: id }, call);
      expect(store.proposedSince(clock)).toBe(2);
    });
  });

  test("a migration that would orphan rows is undone", () => {
    beginRun("T-1", "r-1");
    expect(() => openDb(file, [...MIGRATIONS, "DELETE FROM jobs"])).toThrow(/broke references/);
    expect(store.job(1)?.ticket).toBe("T-1");
  });

  test("a file from a newer version is refused and left alone", () => {
    const newer = join(dir, "newer.sqlite");
    const raw = new Database(newer, { create: true });
    raw.run("PRAGMA user_version = 99");
    expect(() => openDb(newer)).toThrow(/has schema 99, this version knows \d+/);
    expect(raw.query("SELECT name FROM sqlite_master").all()).toEqual([]);
    expect(raw.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    raw.close();
  });

  test("a migration that fails leaves nothing behind", () => {
    const half = join(dir, "half.sqlite");
    const raw = new Database(half, { create: true });
    raw.run("CREATE TABLE runs (id TEXT)"); // the first migration will trip over it
    expect(() => openDb(half)).toThrow(/already exists/);
    expect(raw.query("SELECT name FROM sqlite_master").values()).toEqual([["runs"]]);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    raw.close();
  });
});

describe("a job whose pull request was closed", () => {
  /** Job 1 with pull request 7, in follow-up for red CI, then closed by its pull request's close. */
  const closed = () => {
    store.enqueue({ ticket: "T-1", target: "app", class: "backend" });
    db.run("UPDATE jobs SET state = 'full_ci', pull = 7 WHERE id = 1");
    store.move(1, "full_ci", "follow_up", "CI failed: Build", { commit: "c1", brief: "B" });
    store.move(1, "follow_up", "closed", PULL_CLOSED);
  };

  test("goes back to where it was, with what that was about", () => {
    closed();
    expect(store.reopen(1)).toBe("follow_up");
    expect(store.job(1)).toMatchObject({ state: "follow_up", reason: "CI failed: Build" });
    const last = store.events(1).findLast((e) => e.step === "state");
    expect(last?.data).toMatchObject({ state: "follow_up", commit: "c1", brief: "B" });
    // Done once: it is no closed job any more.
    expect(store.reopen(1)).toBeNull();
  });

  test("is found to be opened again only while it is its ticket's newest, and closed since then", () => {
    closed();
    expect(store.closedByPull(clock - MIN).map((j) => j.id)).toEqual([1]);
    expect(store.closedByPull(clock + 1)).toEqual([]);
    store.enqueue({ ticket: "T-1", target: "app", class: "backend" });
    expect(store.closedByPull(clock - MIN)).toEqual([]);
  });

  test("closed from a state it cannot go back to is not asked about", () => {
    store.enqueue({ ticket: "T-1", target: "app", class: "backend" });
    db.run("UPDATE jobs SET pull = 7 WHERE id = 1");
    // From queued, as a recovered run that had found its pull request is closed.
    store.move(1, "queued", "closed", PULL_CLOSED);
    expect(store.closedByPull(clock - MIN)).toEqual([]);
    expect(store.reopen(1)).toBeNull();
  });

  test("closed for another reason is not brought back", () => {
    store.enqueue({ ticket: "T-1", target: "app", class: "backend" });
    db.run("UPDATE jobs SET state = 'full_ci', pull = 7 WHERE id = 1");
    store.move(1, "full_ci", "closed", "the ticket was closed");
    expect(store.closedByPull(clock - MIN)).toEqual([]);
    expect(store.reopen(1)).toBeNull();
  });
});

describe("events", () => {
  test("cannot be changed, replaced or deleted", () => {
    add("T-1");
    const before = store.events(1);
    expect(before).toHaveLength(1);
    for (const sql of [
      "UPDATE events SET status = 'failed'",
      "DELETE FROM events",
      "INSERT OR REPLACE INTO events (id, job_id, step, status, at) VALUES (1, 1, 'x', 'note', 1)",
    ])
      expect(() => db.run(sql)).toThrow("events is append-only");
    expect(store.events(1)).toEqual(before);
  });

  test("say all that happened, to which run", () => {
    const l = beginRun("T-1", "r-1");
    store.step(l, "pr", "started", { branch: "agent/t-1" });
    store.step(l, "pr", "failed", { error: "403" });
    store.release(l, { state: "blocked", reason: "why", run: { result: "failed" } });
    add("T-2");
    expect(store.events(1).map((e) => [e.run_id, e.step, e.status, e.data])).toEqual([
      [null, "state", "note", { state: "queued" }],
      [null, "claim", "note", { owner: "host" }],
      ["r-1", "run", "started", { phase: "implement", profile: "p" }],
      ["r-1", "pr", "started", { branch: "agent/t-1" }],
      ["r-1", "pr", "failed", { error: "403" }],
      ["r-1", "run", "done", { result: "failed" }],
      [null, "state", "note", { state: "blocked", reason: "why" }],
    ]);
  });

  test("an outside write is kept for the job's next run, with no worker on it", () => {
    add("T-1");
    store.effect(1, "ci-rerun", "started");
    store.effect(1, "ci-rerun", "done", { run: 7 });
    expect(store.events(1).filter((e) => e.step === "effect:ci-rerun")).toMatchObject([
      { status: "started", data: null },
      { status: "done", data: { run: 7 } },
    ]);
  });

  test("an outside write for a job with a worker is that worker's alone", () => {
    const l = begin("T-1");
    expect(() => store.effect(1, "decision", "started")).toThrow("has a worker");
    store.effect(l, "decision", "started");
    store.close(1, "closed by a person");
    expect(() => store.effect(l, "decision", "started")).toThrow(LeaseLost);
    expect(store.events(1).filter((e) => e.step === "effect:decision")).toHaveLength(1);
  });
});

describe("the inbox", () => {
  const ticket = (subject: string) => ({ kind: "ticket" as const, subject });

  test("takes a delivery once, whoever else uses the same id", () => {
    expect(store.receive("tracker", "d-1", ticket("T-1"))).toBe(true);
    expect(store.receive("tracker", "d-1", ticket("T-1"))).toBe(false);
    expect(store.receive("forge", "d-1", { kind: "pull", subject: "o/r#1" })).toBe(true);
    expect(store.inbox()).toMatchObject([
      { kind: "ticket", subject: "T-1", at: clock },
      { kind: "pull", subject: "o/r#1" },
    ]);
  });

  test("has a thing once however often it changed, and again when it changes while being looked at", () => {
    store.receive("tracker", "d-1", ticket("T-1"));
    store.receive("tracker", "d-2", ticket("T-1"));
    const [first, ...more] = store.inbox();
    if (!first) throw new Error("the inbox is empty");
    expect(more).toEqual([]);
    store.receive("tracker", "d-3", ticket("T-1"));
    store.settled(first);
    store.receive("tracker", "d-4", ticket("T-0"));
    store.receive("tracker", "d-5", ticket("T-1")); // changed again, so behind T-0 now
    expect(store.inbox().map((w) => w.subject)).toEqual(["T-0", "T-1"]);
    for (const w of store.inbox()) store.settled(w);
    expect(store.inbox()).toEqual([]);
  });

  test("a delivery that failed to go in is new again", () => {
    const bad = { kind: "other", subject: "x" } as never;
    expect(() => store.receive("tracker", "d-1", bad)).toThrow(/CHECK/);
    expect(store.receive("tracker", "d-1", ticket("T-1"))).toBe(true);
  });
});

describe("enqueue", () => {
  test("a ticket has one open job, and a new one once that has ended", () => {
    expect(add("T-1")).toMatchObject({ id: 1, state: "queued", runs: 0 });
    expect(add("T-1")).toBeNull();
    store.release(take(), { state: "blocked", reason: "x" });
    const second = add("T-1");
    expect(second).toMatchObject({ ticket: "T-1", state: "queued" });
    expect(second?.id).not.toBe(1);
  });
});

describe("claim", () => {
  test("oldest first, never past the limit", () => {
    for (const t of ["T-1", "T-2", "T-3"]) add(t);
    expect(claim()?.job).toMatchObject({ ticket: "T-1", state: "running" });
    const second = claim();
    expect(second?.job.ticket).toBe("T-2");
    expect(claim()).toBeNull();
    store.release(second as Lease, { state: "full_ci" });
    expect(claim()?.job.ticket).toBe("T-3");
  });

  test("work already begun goes before older new work", () => {
    add("T-1");
    add("T-2");
    store.release(take(), { state: "queued", notBefore: clock + MIN });
    store.release(take(), { state: "in_review" });
    expect(store.move(2, "in_review", "follow_up")).toBe("moved");
    clock += MIN;
    expect(take().job).toMatchObject({ ticket: "T-2", state: "follow_up" });
    expect(take().job.ticket).toBe("T-1");
  });

  test("processes claiming at the same moment never share a job, or pass the limit", async () => {
    for (let i = 0; i < 9; i++) add(`T-${i}`);
    const script = join(dir, "claimer.ts");
    await Bun.write(
      script,
      `import { openDb, Store } from ${JSON.stringify(join(import.meta.dir, "../store.ts"))};
       const s = new Store(openDb(process.argv[2]!));
       console.log("open");
       for await (const _ of process.stdin) break;
       console.log("claims");
       console.log(s.claim({ owner: "x", leaseMs: 60000, limit: 2 })?.job.id ?? 0);
       process.exit(0);`,
    );
    const children = await Promise.all(
      [1, 2, 3, 4].map(async () => {
        const p = Bun.spawn([process.execPath, script, file], { stdin: "pipe", stderr: "inherit" });
        const out = p.stdout.getReader();
        await out.read();
        return { p, out };
      }),
    );
    // While this holds the database, none can take a job and all of them try to.
    // One that had looked before it waited would go on with what it saw then.
    db.run("BEGIN IMMEDIATE");
    for (const { p } of children) {
      p.stdin.write("go\n");
      p.stdin.flush();
    }
    for (const { out } of children)
      expect(new TextDecoder().decode((await out.read()).value)).toBe("claims\n");
    await Bun.sleep(200);
    db.run("COMMIT");
    const got = await Promise.all(
      children.map(async ({ p, out }) => {
        const { value } = await out.read();
        expect(await p.exited).toBe(0);
        return Number(new TextDecoder().decode(value));
      }),
    );
    expect(got.sort()).toEqual([0, 0, 1, 2]);
  });

  test("a job put off is not taken before its time", () => {
    add("T-1");
    store.release(take(), { state: "queued", reason: "provider down", notBefore: clock + MIN });
    expect(claim()).toBeNull();
    clock += MIN;
    expect(take().job.ticket).toBe("T-1");
  });

  test("a limit that is no number is refused, not read as full", () => {
    add("T-1");
    expect(() => claim(Number.NaN)).toThrow(RangeError);
    expect(() => store.claim({ owner: "host", leaseMs: Number.NaN, limit: 1 })).toThrow(RangeError);
    expect(() => store.recover(Number.NaN)).toThrow(RangeError);
  });
});

describe("a pause", () => {
  test("holds until every source has taken its own back", () => {
    add("T-1");
    store.pause("operator", "maintenance");
    clock++;
    store.pause("main", "main is red");
    expect(store.pauses().map((p) => [p.source, p.reason])).toEqual([
      ["operator", "maintenance"],
      ["main", "main is red"],
    ]);
    expect(store.resume("main")).toBe(true);
    expect(store.resume("main")).toBe(false);
    expect(claim()).toBeNull();
    store.resume("operator");
    expect(store.pauses()).toEqual([]);
    expect(take().job.ticket).toBe("T-1");
  });

  test("needs a reason", () => {
    expect(() => store.pause("operator", "")).toThrow(/CHECK/);
  });

  test("lets a run already begun finish, and starts no new one", () => {
    const l = beginRun("T-1", "r-1");
    through(l, "handback");
    store.release(l, { state: "draft_open" });
    add("T-2");
    store.release(take(), { state: "draft_open" });
    store.release(take(), { state: "full_ci", run: { result: "ok" } });
    store.move(1, "full_ci", "follow_up");
    store.pause("main", "red");
    expect(claim()).toBeNull(); // the follow-up and T-2 both need a new run
    store.resume("main");
    const f = take();
    store.startRun(f, "r-2", "p");
    through(f, "handback");
    store.release(f, { state: "follow_up" });
    store.pause("main", "red");
    expect(take().resume?.run.id).toBe("r-2");
    expect(claim(9)).toBeNull();
  });
});

describe("a pause that another has replaced", () => {
  test("is not lifted by what was known before", () => {
    const began = clock;
    store.pause("proxmox", "cloning failed");
    expect(store.resume("proxmox", began)).toBe(false);
    expect(store.resume("proxmox", began + 1)).toBe(true);
  });
});

describe("a ticket that gets another key", () => {
  test("takes its jobs along, and no others", () => {
    const other = { target: "t", class: "backend" };
    store.enqueue({ ticket: "T-1", ticketId: "one", ...other });
    store.enqueue({ ticket: "T-2", ticketId: "two", ...other });
    add("T-3");
    store.renamed("one", "U-9");
    expect(store.open().map((j) => j.ticket)).toEqual(["U-9", "T-2", "T-3"]);
    expect(store.enqueue({ ticket: "U-9", ticketId: "one", ...other })).toBeNull();
  });
});

describe("a lease", () => {
  test("that ran out stops every write, and the job is not claimed over", () => {
    const l = beginRun("T-1", "r-1");
    const before = store.events(1);
    clock += 5 * MIN;
    expect(() => store.renew(l, MIN)).toThrow(LeaseLost);
    expect(() => store.step(l, "pr", "started")).toThrow(LeaseLost);
    expect(() => store.placed(l, "n", 1)).toThrow(LeaseLost);
    expect(() => store.startRun(l, "r-2", "p")).toThrow(LeaseLost);
    expect(() => store.release(l, { state: "done", run: { result: "ok" } })).toThrow(LeaseLost);
    expect(claim()).toBeNull();
    expect(store.events(1)).toEqual(before);
  });

  test("renewed in time goes on holding", () => {
    const l = begin("T-1");
    clock += 4 * MIN;
    store.renew(l, 5 * MIN);
    clock += 4 * MIN;
    store.startRun(l, "r-1", "p");
    expect(store.recover(3)).toEqual([]);
  });

  test("is refused once the same dispatcher has claimed the job again", () => {
    const first = beginRun("T-1", "r-1");
    clock += 5 * MIN;
    store.recover(3);
    store.startRun(take(), "r-2", "p");
    expect(() => store.renew(first, MIN)).toThrow(LeaseLost);
    expect(() => store.step(first, "handback", "done")).toThrow(LeaseLost);
    expect(() => store.release(first, { state: "done", run: { result: "ok" } })).toThrow(LeaseLost);
    expect(store.runState("r-2")).toBe("running");
  });
});

describe("runs", () => {
  test("a job has one open run at a time, with a usable id", () => {
    const l = begin("T-1");
    expect(() => store.startRun(l, "../x", "p")).toThrow("bad run id");
    expect(() => store.step(l, "plan", "started")).toThrow("has no open run");
    expect(() => store.placed(l, "n", 1)).toThrow("has no open run");
    expect(() => store.release(l, { state: "done", run: { result: "ok" } })).toThrow(
      "has no open run",
    );
    store.startRun(l, "r-1", "p");
    expect(() => store.startRun(l, "r-2", "p")).toThrow(/UNIQUE/);
    expect(store.job(1)?.runs).toBe(1); // the refused one is not counted
    store.placed(l, "node-a", 9200);
    store.release(l, { state: "queued", run: { result: "limit" } });
    expect(db.query("SELECT node, vmid, result FROM runs").all()).toEqual([
      { node: "node-a", vmid: 9200, result: "limit" },
    ]);
  });

  test("cannot be left open unless the work is handed back, nor carried on when there is none", () => {
    const l = begin("T-1");
    expect(() => store.release(l, { state: "draft_open" })).toThrow("without an open run");
    store.startRun(l, "r-1", "p");
    through(l, "commit");
    expect(() => store.release(l, { state: "draft_open" })).toThrow("with run r-1 open");
    store.step(l, "handback", "done");
    expect(() => store.release(l, { state: "queued" })).toThrow("with run r-1 open");
    store.release(l, { state: "draft_open" });
    expect(take().resume).toMatchObject({ run: { id: "r-1" }, from: "destroy" });
  });

  test.each(["done", "failed"] as const)(
    "have their VM to themselves until destroying it is %s",
    (how) => {
      expect(store.runState("r-1")).toBe("unknown");
      const l = beginRun("T-1", "r-1");
      through(l, "handback");
      store.step(l, "destroy", "started");
      expect(store.runState("r-1")).toBe("running");
      store.step(l, "destroy", ...(how === "failed" ? [how, { error: "x" }] : [how]));
      expect(store.runState("r-1")).toBe("finished");
      store.release(l, { state: "queued", run: { result: "failed" } });
      store.startRun(take(), "r-2", "p");
      expect(store.runState("r-2")).toBe("running");
    },
  );

  test("use their profile only until their work is handed back", () => {
    const l = beginRun("T-1", "r-1");
    store.startRun(begin("T-2"), "r-2", "p");
    through(l, "commit");
    expect(store.using("p")).toBe(2);
    store.step(l, "handback", "done");
    expect(store.using("p")).toBe(1);
  });
});

describe("move and close", () => {
  test("a move is only from the state named, and never under a worker", () => {
    const l = begin("T-1");
    expect(store.move(9, "running", "done")).toBe("elsewhere");
    expect(store.move(1, "running", "done")).toBe("held");
    // CI can fail before the worker that started it has said so.
    expect(store.move(1, "full_ci", "follow_up")).toBe("held");
    store.release(l, { state: "full_ci" });
    expect(store.move(1, "in_review", "done")).toBe("elsewhere");
    expect(store.move(1, "full_ci", "in_review")).toBe("moved");
    expect(store.job(1)?.state).toBe("in_review");
  });

  test("a move ends the open run, so a follow-up gets its own", () => {
    const l = beginRun("T-1", "r-1");
    through(l, "pr");
    store.release(l, { state: "draft_open" });
    store.move(1, "draft_open", "follow_up");
    const f = take();
    expect(f.resume).toBeNull();
    clock++;
    expect(store.startRun(f, "r-2", "p").phase).toBe("follow_up");
    expect(runs()).toEqual([
      { id: "r-1", phase: "implement", result: "moved to follow_up" },
      { id: "r-2", phase: "follow_up", result: null },
    ]);
  });

  test("a follow-up that has to wait does not go back to being a first attempt", () => {
    store.release(begin("T-1"), { state: "full_ci" });
    store.move(1, "full_ci", "follow_up");
    const l = take();
    store.startRun(l, "r-1", "p");
    const run = { result: "limit" };
    expect(() => store.release(l, { state: "queued", run })).toThrow("tries again as follow_up");
    store.release(l, { state: "follow_up", run, notBefore: clock + MIN });
    expect(claim()).toBeNull();
    clock += MIN;
    expect(store.startRun(take(), "r-2", "p").phase).toBe("follow_up");
  });

  test("closing a ticket says what its run was in the middle of", () => {
    const l = beginRun("T-1", "r-1");
    through(l, "push");
    store.step(l, "pr", "started");
    store.close(1, "closed by a person");
    expect(store.job(1)?.reason).toBe(
      "closed by a person; run r-1 stopped during pr, which may have happened",
    );
  });

  test("closing a ticket takes the job from its worker, and its VM", () => {
    const l = beginRun("T-1", "r-1");
    expect(store.close(1, "closed by a person")).toBe(true);
    expect(() => store.step(l, "push", "started")).toThrow(LeaseLost);
    expect(store.runState("r-1")).toBe("finished");
    expect(store.job(1)).toMatchObject({
      state: "closed",
      reason: "closed by a person; run r-1 stopped before its first step",
    });
    expect(store.close(1, "again")).toBe(false);
    expect(store.close(9, "no such job")).toBe(false);
    expect(store.recover(3)).toEqual([]);
  });

  test("a ticket is not blocked or sent back without a reason", () => {
    const l = begin("T-1");
    expect(() => store.release(l, { state: "blocked" })).toThrow(/CHECK/);
    expect(() => store.release(l, { state: "needs_spec", reason: "" })).toThrow(/CHECK/);
  });
});

describe("unannounced", () => {
  /** Says the tracker now shows everything in the list. */
  const tell = () => {
    for (const j of store.unannounced()) store.announced(j);
  };
  const states = () => store.unannounced().map((j) => [j.id, j.state]);

  test("keeps a job until the tracker has been told its latest state", () => {
    add("T-1");
    expect(states()).toEqual([[1, "queued"]]);
    tell();
    expect(states()).toEqual([]);
    const l = take();
    const late = store.unannounced();
    expect(late).toMatchObject([{ id: 1, state: "running" }]);
    store.release(l, { state: "blocked", reason: "x" });
    for (const j of late) store.announced(j); // it is blocked by now
    expect(store.unannounced()).toMatchObject([{ id: 1, state: "blocked", reason: "x" }]);
    tell();
    for (const j of late) store.announced(j); // an old one does not undo a newer one
    expect(states()).toEqual([]);
    expect(() => store.announced({ id: 9, change: 1 })).toThrow("no job 9");
  });

  test("still has a job that recovery blocked before its dispatcher died again", () => {
    begin("T-1");
    tell();
    clock += 5 * MIN;
    store.recover(1);
    expect(store.recover(1)).toEqual([]);
    expect(states()).toEqual([[1, "blocked"]]);
  });

  test("has a job that came back to the state last recorded as told", () => {
    add("T-1");
    tell();
    take(); // the tracker is told "running", and the dispatcher dies before it records that
    clock += 5 * MIN;
    store.recover(3);
    expect(states()).toEqual([[1, "queued"]]);
  });

  test("leaves out what a ticket's newer job has overtaken, and has the newer one", () => {
    store.release(begin("T-1"), { state: "blocked", reason: "x" });
    add("T-2");
    add("T-1");
    expect(states()).toEqual([
      [2, "queued"],
      [3, "queued"],
    ]);
  });
});

describe("recover", () => {
  /** A worker that dies after `last`. */
  const crash = (runId: string, last: Step | null) => {
    const l = take();
    if (!l.resume) store.startRun(l, runId, "p");
    if (last) through(l, last);
    clock += 5 * MIN;
  };
  const recover = (max = 3) => store.recover(max)[0];

  test("leaves a live lease alone", () => {
    begin("T-1");
    clock += 5 * MIN - 1;
    expect(store.recover(3)).toEqual([]);
  });

  test("leaves a follow-up what it is to fix", () => {
    const l = beginRun("T-1", "r-1");
    through(l, "pr");
    store.opened(l, 7);
    store.release(l, { state: "full_ci", run: { result: "done" } });
    store.move(1, "full_ci", "follow_up", "CI failed: Gate");
    for (const run of ["r-2", "r-3"]) {
      crash(run, "plan");
      expect(recover()).toMatchObject({ action: "retry" });
      expect(store.job(1)).toMatchObject({ state: "follow_up", reason: "CI failed: Gate" });
    }
    crash("r-4", "plan");
    recover();
    expect(store.job(1)?.reason).toContain("died or lost hold of it (3 of 3)");
  });

  test("queues a job again when its run never began, until the last time allowed", () => {
    add("T-1");
    for (const action of ["retry", "retry", "blocked"]) {
      take();
      clock += 5 * MIN;
      expect(recover()).toMatchObject({ action, run: null });
    }
    expect(store.job(1)).toMatchObject({
      state: "blocked",
      reason: expect.stringContaining("never began"),
    });
  });

  test("starts over when the work was only in the VM", () => {
    add("T-1");
    crash("r-1", "commit");
    expect(recover()).toMatchObject({ action: "retry", run: "r-1" });
    expect(store.runState("r-1")).toBe("finished"); // so the janitor takes the VM
    expect(runs()).toMatchObject([{ id: "r-1", result: "lost" }]);
    const l = take();
    expect(l.job).toMatchObject({ state: "running", reason: expect.stringContaining("r-1") });
    expect(l.resume).toBeNull();
  });

  test("carries on after the hand-back, from the step after the last finished", () => {
    add("T-1");
    crash("r-1", "push");
    expect(recover()).toMatchObject({ action: "resume", run: "r-1" });
    expect(take().resume).toMatchObject({ run: { id: "r-1" }, from: "pr" });
  });

  test("a step that began and did not end is done again, and is named", () => {
    const l = beginRun("T-1", "r-1");
    through(l, "push");
    store.step(l, "pr", "started");
    clock += 5 * MIN;
    const why = recover()?.why;
    expect(why).toContain("during pr, which may have happened");
    expect(store.events(1).find((e) => e.step === "recover")).toMatchObject({
      run_id: "r-1",
      data: { action: "resume", why, owner: "host" },
    });
    expect(take().resume?.from).toBe("pr");
  });

  test("says when the last step had failed, or none had begun", () => {
    const l = beginRun("T-1", "r-1");
    store.step(l, "plan", "failed", { error: "no plan" });
    clock += 5 * MIN;
    expect(recover()?.why).toContain("after plan failed");
    crash("r-2", null);
    expect(recover()?.why).toContain("before its first step");
  });

  test("a run with every step done has nothing left", () => {
    add("T-1");
    crash("r-1", "promote");
    recover();
    expect(take().resume?.from).toBeNull();
  });

  test("gives up the last time allowed, whichever way it keeps dying", () => {
    add("T-1");
    for (const n of [1, 2]) {
      crash(`r-${n}`, "plan");
      expect(recover()?.action).toBe("retry");
    }
    crash("r-3", "plan");
    expect(recover()).toMatchObject({ action: "blocked", job: { state: "blocked" } });

    add("T-2");
    for (const _ of [1, 2]) {
      crash("r-4", "push");
      expect(recover()?.action).toBe("resume");
    }
    crash("r-4", "push");
    expect(recover()).toMatchObject({ action: "blocked", job: { state: "blocked" } });
    expect(claim()).toBeNull();
    // Its work is still there, unlike a lost run's.
    expect(runs().at(-1)).toMatchObject({ id: "r-4", result: "gave_up" });
  });

  test("counts deaths in a row whichever way each one ended", () => {
    add("T-1");
    crash("r-1", "plan");
    expect(recover()).toMatchObject({ action: "retry" });
    crash("r-2", "push");
    expect(recover()).toMatchObject({ action: "resume" });
    crash("r-2", null);
    const last = recover();
    expect(last?.action).toBe("blocked");
    expect(last?.why).toContain("(3 of 3)");
  });

  test("starts the count again when a worker ends its turn itself", () => {
    add("T-1");
    crash("r-1", "push");
    recover(2);
    store.release(take(), { state: "draft_open" });
    crash("r-1", null);
    expect(recover(2)).toMatchObject({ action: "resume" });
  });

  test("a follow-up goes on being one, and deaths before the PR do not count against it", () => {
    add("T-1");
    crash("r-1", "plan");
    recover(2);
    const l = take();
    store.startRun(l, "r-2", "p");
    store.release(l, { state: "in_review", run: { result: "ok" } });
    store.move(1, "in_review", "follow_up");
    crash("r-3", "plan");
    expect(recover(2)).toMatchObject({ action: "retry", job: { state: "follow_up" } });
    crash("r-4", "plan");
    expect(recover(2)).toMatchObject({ action: "blocked" });
  });
});

describe("what the loop asks", () => {
  const end = (state: JobState, result = "done") => {
    const l = take();
    store.startRun(l, `r-${l.job.id}-${l.job.runs + 1}`, "p");
    store.release(l, { state, run: { result } });
  };

  test("a ticket that is not ready is recorded and never waits for a worker", () => {
    const job = store.enqueue({ ticket: "T-1", target: "t", class: "none", gaps: "a\nb" });
    expect(job).toMatchObject({ state: "needs_spec", reason: "a\nb" });
    expect(claim()).toBeNull();
    expect(store.open()).toEqual([]);
    expect(store.unannounced().length).toBe(1);
    expect(store.newest("T-1")?.id).toBe(1);
    expect(store.newest("T-1", "open")).toBeNull();
    add("T-1");
    expect(store.newest("T-1", "open")?.id).toBe(2);
    expect(store.open().map((j) => j.id)).toEqual([2]);
  });

  test("claims only the classes a run can start for, but carries any run on", () => {
    store.enqueue({ ticket: "T-1", target: "t", class: "a" });
    store.enqueue({ ticket: "T-2", target: "t", class: "b" });
    const only = (classes: string[]) =>
      store.claim({ owner: "host", leaseMs: MIN, limit: 9, classes });
    expect(only([])).toBeNull();
    const l = only(["b"]) as Lease;
    expect(l.job.ticket).toBe("T-2");
    store.startRun(l, "r-1", "p");
    store.step(l, "handback", "done");
    store.release(l, { state: "running" });
    expect(only([])?.resume?.run.id).toBe("r-1");
  });

  test("gives a profile no more runs than its limit", () => {
    add("T-1");
    add("T-2");
    const [a, b] = [take(), take()];
    store.startRun(a, "r-1", "p", 1);
    expect(store.using("p")).toBe(1);
    expect(() => store.startRun(b, "r-2", "p", 1)).toThrow("profile p already has 1 open runs");
    store.startRun(b, "r-2", "q", 1);
    store.release(a, { state: "full_ci", run: { result: "done" } });
    expect(store.using("p")).toBe(0);
    expect(store.run("r-1")?.result).toBe("done");
    expect(store.run("r-9")).toBeNull();
  });

  test("counts the failures since the last success, and the fixes that were made", () => {
    add("T-1");
    end("queued", "failed");
    end("queued", "lost");
    expect(store.tally(1)).toEqual({ failed: 1, repairs: 0, drifts: 0, guests: 0 });
    end("full_ci");
    expect(store.tally(1)).toEqual({ failed: 0, repairs: 0, drifts: 0, guests: 0 });
    store.move(1, "full_ci", "follow_up");
    end("follow_up", "failed");
    end("full_ci");
    expect(store.tally(1)).toEqual({ failed: 0, repairs: 1, drifts: 0, guests: 0 });
  });

  test("counts the repairs of a red CI anew when a person asks for changes", () => {
    add("T-1");
    end("full_ci");
    for (const _ of [1, 2]) {
      store.move(1, "full_ci", "follow_up", "CI failed", { commit: "c1", brief: "a log" });
      end("full_ci");
    }
    expect(store.tally(1).repairs).toBe(2);
    expect(store.redAt(1)).toBe("c1");
    store.move(1, "full_ci", "follow_up", "alice asked", { reviews: [4, 6], brief: "say 2" });
    // It holds for any commit, so no branch is taken for moved on under it.
    expect([store.redAt(1), store.brief(1)]).toEqual([null, "say 2"]);
    end("follow_up", "failed");
    expect(store.brief(1)).toBe("say 2");
    expect(store.tally(1).repairs).toBe(0);
    end("full_ci");
    expect(store.tally(1).repairs).toBe(0);
    store.move(1, "full_ci", "follow_up", "CI failed", { commit: "c2" });
    end("full_ci");
    expect(store.tally(1).repairs).toBe(1);
  });

  test("knows the reviews that a pull request had a follow-up for, in any of the ticket's jobs", () => {
    const l = beginRun("T-1", "r-1");
    store.opened(l, 7);
    store.release(l, { state: "full_ci", run: { result: "done" } });
    expect(store.reviewed(7)).toEqual([]);
    store.move(1, "full_ci", "follow_up", "alice asked", { reviews: [4, 6] });
    expect(store.reviewed(7).toSorted()).toEqual([4, 6]);
    expect(store.reviewed(8)).toEqual([]);
    store.close(1, "over");
    const next = beginRun("T-1", "r-2");
    store.opened(next, 7);
    store.release(next, { state: "full_ci", run: { result: "done" } });
    expect(store.reviewed(7).toSorted()).toEqual([4, 6]);
  });

  test("knows the reviews that the ticket's earlier jobs left undone, until a run did them", () => {
    const first = beginRun("T-1", "r-1");
    store.opened(first, 7);
    store.release(first, { state: "full_ci", run: { result: "done" } });
    store.move(1, "full_ci", "follow_up", "alice asked", { reviews: [4] });
    store.close(1, "over");
    const other = beginRun("T-2", "r-o");
    store.inherits(other, 7);
    expect(store.undone(other.job.id)).toEqual([]);
    store.step(other, "commit", "done", { commit: "o" });
    store.release(other, { state: "closed", reason: "over", run: { result: "done" } });
    const next = beginRun("T-1", "r-2");
    expect(store.undone(next.job.id)).toEqual([]);
    store.inherits(next, 7);
    expect(store.undone(next.job.id)).toEqual([4]);
    store.release(next, { state: "blocked", reason: "no", run: { result: "failed" } });
    const third = beginRun("T-1", "r-3");
    store.inherits(third, 7);
    expect(store.undone(third.job.id)).toEqual([4]);
    store.step(third, "commit", "done", { commit: "c" });
    store.release(third, { state: "full_ci", run: { result: "done" } });
    expect(store.undone(third.job.id)).toEqual([]);
  });

  test("counts the old templates it met in a row", () => {
    add("T-1");
    expect(store.tally(1).drifts).toBe(0);
    end("queued", "drift");
    end("queued", "drift");
    expect(store.tally(1).drifts).toBe(2);
    end("queued", "lost");
    expect(store.tally(1).drifts).toBe(0);
    end("queued", "drift");
    expect(store.tally(1)).toEqual({ failed: 0, repairs: 0, drifts: 1, guests: 0 });
  });

  test("counts the runs in a row whose guest agent lost the command", () => {
    add("T-1");
    end("queued", "guest");
    end("queued", "guest");
    expect(store.tally(1).guests).toBe(2);
    expect(store.tally(1).failed).toBe(0);
    end("queued", "failed");
    expect(store.tally(1).guests).toBe(0);
  });

  test("passes over runs that never reached an agent when it counts guest faults in a row", () => {
    add("T-1");
    end("queued", "guest");
    end("queued", "no_room");
    end("queued", "guest");
    end("queued", "stopped");
    expect(store.tally(1).guests).toBe(2);
  });

  test("a stopped job's pull request is watched only while it is its ticket's newest job", () => {
    const l = beginRun("T-1", "r-1");
    store.opened(l, 7);
    store.release(l, { state: "full_ci", run: { result: "done" } });
    store.move(1, "full_ci", "blocked", "x");
    expect(store.stoppedWithPull().map((j) => j.id)).toEqual([1]);
    add("T-1");
    expect(store.stoppedWithPull()).toEqual([]);
  });

  test("a job keeps its pull request, and the ticket's next one finds it", () => {
    const l = beginRun("T-1", "r-1");
    expect(store.lastPull("T-1")).toBeNull();
    store.opened(l, 7);
    expect(store.job(1)).toMatchObject({ state: "draft_open", pull: 7 });
    // Told again after a crash, it is no new state.
    expect(store.events(1).at(-1)?.data).toEqual({ state: "draft_open", pull: 7 });
    const { change } = store.job(1) as Job;
    store.opened(l, 7);
    expect(store.job(1)?.change).toBe(change);
    expect(store.resting()).toEqual([]);
    store.release(l, { state: "full_ci", run: { result: "done" } });
    expect(store.resting().map((j) => j.id)).toEqual([1]);
    store.move(1, "full_ci", "follow_up");
    const again = take();
    expect(store.resting()).toEqual([]);
    store.startRun(again, "r-2", "p");
    store.opened(again, 7);
    expect(store.job(1)?.state).toBe("follow_up");
    store.step(again, "handback", "done");
    store.release(again, { state: "follow_up" });
    // Nobody has it, but its run is to be carried on with.
    expect(store.resting()).toEqual([]);
    store.move(1, "follow_up", "blocked", "x");
    expect(store.resting()).toEqual([]);
    // Blocked, or waiting for a spec, its pull request is still watched for a merge.
    expect(store.stoppedWithPull().map((j) => j.id)).toEqual([1]);
    store.move(1, "blocked", "needs_spec", "x");
    expect(store.stoppedWithPull().map((j) => j.id)).toEqual([1]);
    store.move(1, "needs_spec", "blocked", "x");
    // Done once, and stopped since by a recheck: its merge is no news.
    store.move(1, "blocked", "done");
    store.move(1, "done", "blocked", "criterion 1 fails on staging");
    expect(store.stoppedWithPull()).toEqual([]);
    add("T-1");
    expect(store.lastPull("T-1")).toBe(7);
    expect(store.lastPull("T-2")).toBeNull();
  });
});

test("a red branch keeps no secret of its jobs' logs, and can be read whatever a secret looks like", () => {
  const secret = keepSecret("store-secret-of-a-log");
  // Taken out of the JSON, this would take a quote of its own along.
  keepSecret('"- x of a list');
  const job = { kind: "Quality", run: 7, what: `Quality: ${secret}`, links: "- x of a list" };
  const red = { run: 7, commit: "c", after: null, jobs: [job], newest: 7 };
  const clean = [{ ...job, what: "Quality: [REDACTED]" }];
  store.beginRed(red, "red");
  expect(store.redMain()?.jobs).toEqual(clean);
  store.changeRed(store.redMain()?.id ?? 0, { ...red, ticket: null }, "red");
  expect(store.redMain()?.jobs).toEqual(clean);
});

describe("firsts", () => {
  test("the first sign-in is kept, whatever a later start says", () => {
    expect(store.first("tracker app sign-in", 100)).toBe(100);
    expect(store.first("tracker app sign-in", 900)).toBe(100);
  });
});
