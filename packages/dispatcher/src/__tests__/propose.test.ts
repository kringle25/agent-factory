/**
 * When a proposal is begun, and what becomes of one that comes to nothing. What
 * an agent makes of a ticket in a worker, and what a person does with it, is in
 * whole-way.test.ts.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, parseBundle, simpleLayer } from "@agent-factory/context";
import { UpstreamFailed } from "../agent-call";
import { ForgeError } from "../forge";
import { AgentFailed } from "../phases";
import { type ProposeOptions, Proposer } from "../propose";
import { NoRoom, newStarts } from "../proxmox/workers";
import { type Lent, NeedsPerson, NoCredential } from "../runner";
import { type Job, openDb, Store } from "../store";
import { ToolchainDrift } from "../toolchain";
import { type Ticket, TooManyLinks, TrackerError, versionOf } from "../tracker";
import { UploadTokens } from "../upload";
import { CERT, CFG, FakeCluster, POOL, runs, type WANT, workers } from "./fake-cluster";
import { CLASSES, FakeForge, FakeTracker, INVARIANTS, MAIN, READY_TEXT } from "./fakes";
import { adapter, RULES, WORK } from "./target";

const DECISIONS = { docs: ["docs/**/*.md"], decider: "00000000-0000-4000-8000-000000000001" };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let root: string;
let db: Database;
let clock: number;
let store: Store;
let forge: FakeForge;
let tracker: FakeTracker;
let pve: FakeCluster;
let lines: string[];
let rebuilds: string[];
/** The VMs that a profile was lent to. */
let lent: string[];
let isFree: boolean;
/** Comes first in a worker's start, so what it throws is how a try ends. */
let toolchain: (commit: string) => Promise<typeof WANT>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "af-propose-"));
  clock = 20 * DAY + HOUR;
  db = openDb(":memory:");
  store = new Store(db, () => clock);
  [lines, rebuilds, lent, isFree] = [[], [], [], true];
  forge = new FakeForge();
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

const make = (over: Partial<ProposeOptions> = {}) =>
  new Proposer({
    ...{ store, forge, tracker, mirror: join(root, "none.git"), uploads: root },
    ...{ protectedBranch: "main", tokens: new UploadTokens(db, () => clock), tokenMinutes: 5 },
    workers: {
      ...{ pve, pool: POOL, net: workers.network, cfg: CFG },
      ...{ dispatcherCert: CERT, starts: newStarts() },
    },
    toolchain: (commit) => toolchain(commit),
    rebuild: async (why) => void rebuilds.push(why),
    runner: {
      lend: <T>(of: { id: string; job_id: number }, act: (as: Lent) => Promise<T>) => {
        if (!isFree) return null;
        lent.push(of.id);
        // As after a call of its agent: only those count for the day.
        const called = (call: string) => store.called(of, { profile: "p1", call, status: "ok" });
        called("propose-1");
        return act({ profile: "p1", credential: { name: "KEY", value: "x" }, called });
      },
    },
    invariants: async () => INVARIANTS,
    context: parseBundle(bundle(simpleLayer("Keep it simple.\n"), new Date())),
    target: { classes: CLASSES, rules: RULES, agents: {}, work: WORK, decisions: DECISIONS },
    ...{ agents: {}, transcripts: { dir: root, keepDays: 1 }, perDay: 5 },
    profiles: { p1: { adapter, call: { model: "m" }, minutes: 5 } },
    ...{ now: () => clock, log: (m: string) => void lines.push(m) },
    ...over,
  });
/** A ticket that was sent back, and knows it. */
const sentBack = (n = 1): number => {
  const ticket = `ENG-${n}`;
  tracker.add(ticket, { description: "It is slow.", labels: ["agent:needs-spec"] });
  const j = store.enqueue({ ticket, target: "app", class: "none", gaps: "no" }) as Job;
  store.announced(store.job(j.id) as Job);
  return j.id;
};
/** A pass, and all that it has begun. */
const pass = async (p: Proposer) => {
  await p.pass();
  await p.ended();
};
const comments = () => [...tracker.comments.values()];
const versionNow = () => versionOf(tracker.tickets.get("ENG-1") as Ticket);
const PROPOSED = { title: "x", text: "", spec: {}, after: [], whole: true };
/** What a ticket is told when nothing came of it. */
const unknown = (why: string) =>
  `The factory tried to work out what this ticket is missing, but couldn't: ${why}\n\nAdd the \`agent:ready\` label to have it try again, or fill in what's missing in the ticket first.`;

describe("a proposal is begun", () => {
  test("on the protected branch as it is, for one ticket after the other", async () => {
    const asked: string[] = [];
    toolchain = async (commit) => {
      asked.push(commit);
      throw new NeedsPerson("no");
    };
    sentBack(1);
    sentBack(2);
    const p = make();
    await p.pass();
    // The second waits, also when there would be room.
    await p.pass();
    await p.ended();
    expect(lent).toEqual(["eng-1-1-proposal-1"]);
    await pass(p);
    expect(lent).toEqual(["eng-1-1-proposal-1", "eng-2-2-proposal-1"]);
    expect(asked).toEqual([MAIN, MAIN]);
    expect(forge.calls).toContain("fetch");
    expect(runs(pve)).toEqual([]);
  });

  test("only so many times a day, and not at all at 0", async () => {
    for (const n of [1, 2, 3]) sentBack(n);
    await pass(make({ perDay: 0 }));
    expect(lent).toEqual([]);
    toolchain = async () => {
      throw new NeedsPerson("no");
    };
    const p = make({ perDay: 2 });
    for (let i = 0; i < 4; i++) await pass(p);
    expect(lent.length).toBe(2);
    clock += DAY;
    await pass(p);
    expect(lent.length).toBe(3);
  });

  test("not while the factory is held back, or no profile is free", async () => {
    sentBack();
    const p = make();
    store.pause("forge", "down");
    await pass(p);
    store.resume("forge");
    isFree = false;
    await pass(p);
    expect([lent, store.toPropose().length]).toEqual([[], 1]);
    isFree = true;
    await pass(p);
    expect(lent.length).toBe(1);
  });

  test.each<[string, Partial<Ticket> | null]>([
    ["is closed", { closed: true }],
    ["is gone", { gone: true }],
    ["is not there any more", null],
    ["is taken back by a person", { labels: [] }],
  ])("not for a ticket that %s, and nothing is said there", async (_, is) => {
    sentBack();
    clock += MIN;
    if (is) Object.assign(tracker.tickets.get("ENG-1") as Ticket, is);
    else tracker.tickets.clear();
    const p = make();
    await pass(p);
    await pass(p);
    expect([lent, comments(), store.toPropose()]).toEqual([[], [], []]);
    // Opened again, it would say for ever that work begins by itself.
    if (is?.closed) expect(tracker.tickets.get("ENG-1")?.labels).toEqual([]);
  });

  test.each([
    ["before an agent began", false],
    ["while an agent was at work", true],
  ])(
    "not for a ticket that its author completed %s: it is started on as it is",
    async (_, isLate) => {
      const id = sentBack();
      const was = tracker.tickets.get("ENG-1") as Ticket;
      if (isLate) store.endProposal(id, "proposed", "take this", [PROPOSED], false, versionOf(was));
      was.description = READY_TEXT;
      tracker.fail.label = new TrackerError("down", { afterMs: 1 });
      await expect(make().pass()).rejects.toThrow("down");
      tracker.fail = {};
      await pass(make());
      expect(was).toMatchObject({ labels: ["agent:ready"], description: READY_TEXT });
      expect([lent, comments(), store.toPropose(), store.untoldProposals()]).toEqual([
        ...[[], [], [], []],
      ]);
    },
  );

  test.each([
    ["has another label", null],
    ["does not take it", new TrackerError("no label here", null, "ticket")],
  ])("and one that was completed and %s is told that no agent starts", async (_, fails) => {
    sentBack();
    const t = tracker.tickets.get("ENG-1") as Ticket;
    t.description = READY_TEXT;
    if (fails) tracker.fail.label = fails;
    else t.labels.push("agent:blocked");
    const p = make();
    for (let i = 0; i < 2; i++) await pass(p);
    expect(comments()).toEqual([
      expect.stringContaining(fails ? "no label here" : "another `agent:` label"),
    ]);
    expect([lent, store.toPropose()]).toEqual([[], []]);
  });

  test("and one that lacked a link only is left to its author, who was asked to say when", async () => {
    tracker.add("ENG-1", { labels: ["agent:needs-spec"] });
    const gaps = "ENG-2 blocks this ticket";
    const j = store.enqueue({ ticket: "ENG-1", target: "app", class: "backend", gaps }) as Job;
    store.announced(store.job(j.id) as Job);
    await pass(make());
    expect(tracker.tickets.get("ENG-1")?.labels).toEqual(["agent:needs-spec"]);
    expect([lent, store.toPropose()]).toEqual([[], []]);
  });

  test("later when the ticket does not show yet that it was sent back", async () => {
    sentBack();
    const t = tracker.tickets.get("ENG-1") as Ticket;
    t.labels = ["agent:ready"];
    await pass(make());
    expect([lent, store.toPropose().length]).toEqual([[], 1]);
    t.labels = ["agent:needs-spec"];
    await pass(make());
    expect(lent.length).toBe(1);
  });

  test("not while the tracker is down, which fails the pass", async () => {
    sentBack();
    tracker.fail.ticket = new TrackerError("down", { afterMs: 1 });
    await expect(make().pass()).rejects.toThrow("down");
    expect(store.toPropose().length).toBe(1);
  });

  test("one whose blockers are too many to read is said and kept, not dropped as seen to", async () => {
    sentBack(1);
    tracker.ticket = async () => {
      throw new TooManyLinks("ENG-1: more than 250 tickets block it");
    };
    await expect(make().pass()).rejects.toThrow("more than 250 tickets block it");
    expect(store.toPropose()).toHaveLength(1);
    expect(lines.some((l) => l.includes("ENG-1: more than 250 tickets block it"))).toBe(true);
  });

  test("one whose ticket cannot be read keeps none after it waiting, and fails the pass", async () => {
    sentBack(1);
    sentBack(2);
    const real = tracker.ticket.bind(tracker);
    tracker.ticket = async (key: string) => {
      if (key === "ENG-1") throw new TrackerError("no rights to it", { afterMs: 1 });
      return real(key);
    };
    const p = make();
    await expect(p.pass()).rejects.toThrow("no rights to it");
    expect(lent).toEqual([expect.stringContaining("eng-2-")]);
    expect(lines.some((l) => l.includes("ENG-1: no rights to it"))).toBe(true);
  });
});

describe("a proposal that comes to nothing", () => {
  const fails = (e: Error) => {
    toolchain = async () => {
      throw e;
    };
  };

  test.each([
    ["the agent wrote nothing that can be used", new NeedsPerson("two tries led to nothing")],
    ["the agent ran out of time", new AgentFailed("two tries led to nothing")],
  ])("is said on the ticket once when %s", async (_, e) => {
    sentBack();
    fails(e);
    const p = make();
    for (let i = 0; i < 3; i++) await pass(p);
    expect(lent.length).toBe(1);
    expect(comments()).toEqual([unknown("two tries led to nothing")]);
    expect([...tracker.comments.keys()]).toEqual([expect.stringMatching(/^job-1\/proposal\/\w+$/)]);
  });

  test("is begun again later, at most four times, when something was in its way", async () => {
    sentBack();
    const p = make();
    await pass(p);
    await pass(p);
    expect(lent.length).toBe(1);
    for (let i = 0; i < 6; i++) {
      clock += 10 * MIN;
      await pass(p);
    }
    expect(lent).toEqual([1, 2, 3, 4].map((n) => `eng-1-1-proposal-${n}`));
    expect(comments().join()).toContain("couldn't: the forge is down");
  });

  test("does not count when the cluster or a provider was in its way", async () => {
    sentBack();
    const p = make({ perDay: 50 });
    for (const e of [
      new NoRoom("full"),
      new UpstreamFailed({ status: "upstream_error", why: "limit", needsPerson: false }),
    ])
      for (let i = 0; i < 4; i++) {
        fails(e);
        await pass(p);
        clock += 10 * MIN;
      }
    expect(lent.length).toBe(8);
    expect([store.toPropose()[0]?.tries, comments()]).toEqual([0, []]);
  });

  test("asks for new templates when these do not fit, and waits for them", async () => {
    sentBack();
    fails(new ToolchainDrift("bun is 1.4.4"));
    const p = make();
    await pass(p);
    expect(rebuilds).toEqual(["bun is 1.4.4"]);
    clock += 59 * MIN;
    expect(store.toPropose()).toEqual([]);
    clock += MIN;
    expect(store.toPropose().length).toBe(1);
  });

  test("whose dispatcher died each time ends too", async () => {
    const id = sentBack();
    for (const n of [1, 2, 3, 4]) store.beginAside("proposals", id, `eng-1-1-proposal-${n}`, clock);
    const p = make();
    await pass(p);
    await pass(p);
    expect(lent).toEqual([]);
    expect(comments().join()).toContain("it was begun 4 times and never ended");
  });

  test("is put back when the dispatcher stops, and begun by the next one", async () => {
    sentBack();
    const begun = Promise.withResolvers<void>();
    toolchain = () => {
      begun.resolve();
      return new Promise(() => {});
    };
    const p = make();
    await p.pass();
    await begun.promise;
    expect(store.aside()).toEqual(["ENG-1"]);
    await p.stop();
    expect(store.aside()).toEqual([]);
    expect(store.toPropose()).toMatchObject([{ begun: 1, tries: 0 }]);
    await pass(p);
    expect(lent.length).toBe(1);
  });

  test("is ended after three days of waiting for room, and not for its age", async () => {
    const id = sentBack();
    fails(new NoRoom("the cluster is full"));
    const p = make();
    clock += 4 * DAY;
    await pass(p);
    await pass(p);
    expect(comments()).toEqual([]);
    for (let n = 1; n < 432; n++) {
      store.beginAside("proposals", id, `r-${n}`, 0);
      store.putBackAside("proposals", id, 0, false);
    }
    await pass(p);
    await pass(p);
    expect([lent.length, comments().join()]).toEqual([2, unknown("the cluster is full")]);
  });

  test("counts a wait also when its credential could not be had, before it began", async () => {
    sentBack();
    const lend = <T>(of: { id: string; job_id: number }, _act: (as: Lent) => Promise<T>) => {
      lent.push(of.id);
      return Promise.reject(new NoCredential("the secret file is gone")) as Promise<T>;
    };
    const p = make({ runner: { lend } });
    await pass(p);
    await p.ended();
    // One wait that does not count against its tries: three days of them end it.
    expect(store.toPropose()).toEqual([]);
    clock += 10 * MIN;
    expect(store.toPropose()).toMatchObject([{ begun: 1, tries: 0 }]);
  });

  test.each([
    [new Error("there is none"), 1],
    [new ForgeError("no answer", { afterMs: 1 }), 0],
  ])("waits also when it fails at the start: %p", async (e, tries) => {
    sentBack();
    const down = async () => {
      throw e;
    };
    const p = make({ forge: { headOf: down, fetch: down } });
    await pass(p);
    await pass(p);
    expect(lent.length).toBe(1);
    clock += 10 * MIN;
    expect(store.toPropose()).toMatchObject([{ begun: 1, tries }]);
  });

  test("that cannot be told yet keeps no other from being told", async () => {
    for (const n of [1, 2]) store.endProposal(sentBack(n), "none", `Which of the two, ENG-${n}?`);
    const ticket = tracker.ticket.bind(tracker);
    tracker.ticket = async (key) => {
      if (key === "ENG-1") throw new TrackerError("down", { afterMs: 1 });
      return ticket(key);
    };
    const p = make();
    await expect(p.pass()).rejects.toThrow("down");
    expect(comments()).toEqual(["Which of the two, ENG-2?"]);
    expect(store.untoldProposals().map((u) => u.job.ticket)).toEqual(["ENG-1"]);
  });

  test("is not told on a ticket that a person has seen to meanwhile", async () => {
    const id = sentBack();
    store.endProposal(id, "proposed", "take this", [PROPOSED], false, versionNow());
    clock += MIN;
    Object.assign(tracker.tickets.get("ENG-1") as Ticket, { labels: ["agent:ready"] });
    await pass(make());
    expect([comments(), store.untoldProposals()]).toEqual([[], []]);
    expect([store.proposalFor("ENG-1"), store.proposed()]).toEqual([null, []]);
  });

  test.each<["proposed" | "none", Partial<Ticket> | null]>([
    ["proposed", { description: "It is slow, but only the import." }],
    ["proposed", { title: "Another thing" }],
    ["none", { description: "The first of the two." }],
    // From before that was kept: it says that a person has to start it.
    ["proposed", null],
  ])(
    "is worked out anew when the ticket was changed since an agent read it: %s, %j",
    async (result, is) => {
      const id = sentBack();
      const from = is && versionNow();
      store.endProposal(id, result, "x", result === "proposed" ? [PROPOSED] : [], false, from);
      Object.assign(tracker.tickets.get("ENG-1") as Ticket, is);
      const p = make();
      await pass(p);
      // Its author may be at it still.
      expect([comments(), lent, store.untoldProposals()]).toEqual([[], [], []]);
      clock += 10 * MIN;
      await pass(p);
      expect(lent.length).toBe(1);
    },
  );

  test("of a changed ticket is given up, and that is said, where none is worked out any more", async () => {
    const id = sentBack();
    store.endProposal(id, "proposed", "x", [PROPOSED], false, versionNow());
    (tracker.tickets.get("ENG-1") as Ticket).description = "Another thing.";
    const p = make({ perDay: 0 });
    for (let i = 0; i < 2; i++) await pass(p);
    expect(comments()).toEqual([
      expect.stringContaining("the ticket was changed since an agent read it"),
    ]);
    expect([store.toPropose(), store.toTake()]).toEqual([[], []]);
  });

  test("that the tracker will never take begins no work, and the ticket says why", async () => {
    const id = sentBack();
    store.endProposal(id, "proposed", "take this", [PROPOSED], false, versionNow());
    tracker.fail.comment = new TrackerError("the text is too long", null, "ticket");
    const p = make();
    await pass(p);
    tracker.fail = {};
    await pass(p);
    expect(comments()).toEqual([
      unknown("the tracker does not take what came of it: the text is too long"),
    ]);
    expect([store.proposalFor("ENG-1"), store.toTake()]).toEqual([null, []]);
  });

  test("is told later when the tracker is down, and never when the ticket refuses it", async () => {
    const id = sentBack();
    store.endProposal(id, "none", "Which of the two?");
    tracker.fail.comment = new TrackerError("down", { afterMs: 1 });
    const p = make();
    await expect(p.pass()).rejects.toThrow("down");
    expect(store.untoldProposals().length).toBe(1);
    tracker.fail.comment = new TrackerError("no comments here", null, "ticket");
    await pass(p);
    expect(store.untoldProposals()).toEqual([]);
    expect(lines.join()).toContain("not shown there: Which of the two?");
    expect(lines.join()).not.toContain("does not take");
  });
});
