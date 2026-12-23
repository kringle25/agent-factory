import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Decision } from "../decisions";
import { questionsTitle } from "../decisions";
import { Follower } from "../follow";
import { ForgeError } from "../forge";
import { bodyOf, type ProposedTicket } from "../proposal";
import { keepSecret } from "../secrets";
import {
  CI_JUDGES_AGAIN,
  type Job,
  type JobState,
  NOT_OURS,
  NOTHING_PROPOSED,
  openDb,
  PULL_GONE,
  STEPS,
  type Step,
  Store,
  WORKED_AS_IT_IS,
} from "../store";
import { type Ticket, TooManyLinks, TrackerError, versionOf } from "../tracker";
import {
  CLASSES,
  exited,
  FakeForge,
  FakeTracker,
  INVARIANTS,
  later,
  MAIN,
  READY_TEXT,
  STATES,
} from "./fakes";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GATES = /^CI Gate$/;
let db: Database;
let clock: number;
let store: Store;
let forge: FakeForge;
let tracker: FakeTracker;
let lines: string[];
let follower: Follower;
let invariants: () => Promise<ReadonlySet<string>>;
let deliveries: number;
let proposes: boolean;

beforeEach(async () => {
  proposes = false;
  clock = 10_000_000;
  db = openDb(":memory:");
  store = new Store(db, () => clock);
  forge = new FakeForge();
  tracker = new FakeTracker();
  tracker.now = () => clock;
  lines = [];
  deliveries = 0;
  invariants = async () => INVARIANTS;
  follower = make();
  await follower.start();
});
afterEach(() => db.close());

const make = () =>
  new Follower({
    store,
    tracker,
    forge,
    target: {
      name: "app",
      classes: CLASSES,
      testJobs: /^Test shard/,
      gateJobs: GATES,
      ignoreChecks: /^Slow \/ /,
      decider: "d1",
      team: "ENG",
    },
    invariants: () => invariants(),
    states: STATES,
    maxFollowUps: 2,
    proposes,
    ciStartMs: 5 * MIN,
    ciMaxMs: 60 * MIN,
    now: () => clock,
    log: (m) => lines.push(m),
  });

const hear = (kind: "ticket" | "pull" | "ci", subject: string) =>
  store.receive("test", `d-${++deliveries}`, { kind, subject });
const newest = (key = "ENG-1") => store.newest(key) as Job;
/** A run of the ticket's job that gets as far as an open pull request, and ends there. */
const finishRun = (state: JobState = "full_ci", decisions: Decision[] = []) => {
  const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
  if (!l) throw new Error("nothing to claim");
  store.startRun(l, `r-${l.job.id}-${l.job.runs + 1}`, "p");
  const data: Partial<Record<Step, object>> = {
    plan: { decisions },
    pr: { url: "https://forge.example/pulls/1", pull: 1 },
  };
  for (const s of STEPS) store.step(l, s, "done", { ...data[s] });
  store.opened(l, l.job.pull ?? forge.addPull().number);
  const why = state === "blocked" ? { reason: "it did not work" } : {};
  store.release(l, { state, ...why, run: { result: "done" } });
};
/** A ticket whose job is in full CI, with the tracker told. */
const inCi = async () => {
  tracker.add("ENG-1");
  await follower.pass(true);
  finishRun();
  await follower.pass(true);
  expect(newest().state).toBe("full_ci");
};

describe("what was proposed for a ticket that was sent back", () => {
  const spec = {
    ...{ ticketClass: "backend", workspaces: ["apps/api"], acceptance: ["it works"] },
    ...{ invariants: [], outOfBounds: [], unlockPaths: [] },
  };
  const part = (title: string, after: number[] = []): ProposedTicket => ({
    ...{ title, text: `${title} it.`, spec, after, whole: false },
  });
  const FIX = { ...part("Fix"), whole: true };
  const said = () => [...tracker.comments.values()];
  const ticket = (key = "ENG-1") => tracker.tickets.get(key) as Ticket;
  const propose = (...tickets: ProposedTicket[]) => {
    store.endProposal(newest().id, "proposed", "x", tickets, true, versionOf(ticket()));
  };
  /** Sent back, and the ticket shows it. */
  const sentBack = async (...tickets: ProposedTicket[]) => {
    proposes = true;
    follower = make();
    await follower.start();
    tracker.add("ENG-1", { description: "It is slow." });
    await follower.pass(true);
    expect(ticket().labels).toEqual(["agent:needs-spec"]);
    if (tickets.length > 0) propose(...tickets);
  };
  const SEVERAL = [part("First"), part("Second", [1])];

  test("goes into the ticket, and work begins by it without a person", async () => {
    await sentBack(FIX);
    clock += HOUR;
    await follower.pass(true);
    expect(ticket().description).toBe(`It is slow.\n\n${bodyOf(FIX)}`);
    expect(ticket().labels).toEqual(["agent:ready"]);
    await follower.pass(true);
    expect(newest().state).toBe("queued");
    expect(store.proposed()).toEqual([{ ticket: "ENG-1", class: "backend", taken: "as_it_was" }]);
    // It is acted on once.
    expect(store.toTake()).toEqual([]);
  });

  test("is not needed by a ticket that a person has completed meanwhile", async () => {
    await sentBack(FIX);
    clock += HOUR;
    const own = `It is slow.\n\n${bodyOf(FIX)}`.replace("it works", "it works well");
    ticket().description = own;
    await follower.pass(true);
    await follower.pass(true);
    expect([ticket().description, newest().state]).toEqual([own, "queued"]);
    expect(store.proposed()[0]?.taken).toBe("changed");
  });

  test.each([
    ["and did not say", false],
    ["and marked", true],
  ])(
    "as several is not filed for a ticket that a person has completed %s: that one is started on",
    async (_, marks) => {
      await sentBack(...SEVERAL);
      ticket().before = [{ key: "ENG-2", is: "open" }];
      await follower.pass(true);
      clock += HOUR;
      ticket().description = `It is slow.\n\n${bodyOf(FIX)}`;
      if (marks) ticket().labels.push("agent:ready");
      ticket().before = [{ key: "ENG-2", is: "done" }];
      await follower.pass(true);
      await follower.pass(true);
      expect(ticket().labels).toEqual(["agent:ready"]);
      expect([tracker.tickets.size, newest().state]).toEqual([1, "queued"]);
    },
  );

  test.each([
    ["one ticket", [FIX]],
    ["several", SEVERAL],
  ])(
    "as %s is worked out anew when the ticket was changed since, and not at once",
    async (_, all) => {
      await sentBack(...all);
      ticket().description = "It is slow, but only the import.";
      await follower.pass(true);
      expect(ticket()).toMatchObject({
        ...{ description: "It is slow, but only the import.", labels: ["agent:needs-spec"] },
      });
      expect([tracker.tickets.size, store.toTake(), store.toPropose(), said().length]).toEqual([
        ...[1, [], [], 1],
      ]);
      clock += HOUR;
      expect(store.toPropose().length).toBe(1);
      // Where none is worked out any more, a person has to know.
      propose(...all);
      ticket().title = "Another thing";
      proposes = false;
      follower = make();
      await refused("the ticket was changed since an agent read it.");
    },
  );

  test.each([
    ["took the label off", { labels: [] }],
    ["closed the ticket", { closed: true }],
  ])("is left when a person %s", async (_, over) => {
    await sentBack(FIX);
    clock += HOUR;
    Object.assign(ticket(), over);
    await follower.pass(true);
    expect(ticket()).toMatchObject({ description: "It is slow.", ...over });
    expect([store.newest("ENG-1", "open"), store.toTake()]).toEqual([null, []]);
    // Opened again, it would say for ever that work begins by itself.
    expect(ticket().labels).toEqual([]);
  });

  test("is not taken before the ticket shows it", async () => {
    await sentBack();
    store.endProposal(newest().id, "proposed", "x", [FIX], false, versionOf(ticket()));
    await follower.pass(true);
    expect(ticket()).toMatchObject({ description: "It is slow.", labels: ["agent:needs-spec"] });
  });

  test("that is less than was asked for is filed below it, so that its merge ends nothing", async () => {
    await sentBack(part("Half"));
    await follower.pass(true);
    expect(ticket()).toMatchObject({ description: "It is slow.", labels: [] });
    expect(ticket("ENG-11")).toMatchObject({ title: "Half", labels: ["agent:ready"] });
    expect(store.proposed().map((p) => p.ticket)).toEqual(["ENG-11"]);
  });

  test("as several tickets waits with them for what blocks the ticket", async () => {
    await sentBack(part("First"), part("Second", [1]));
    ticket().before = [{ key: "ENG-2", is: "open" }];
    await follower.pass(true);
    await follower.pass(true);
    expect(tracker.tickets.has("ENG-11")).toBe(false);
    expect(said().at(-1)).toContain("blocked by ENG-2");
    expect(said().at(-1)).toContain("Leave the `agent:needs-spec` label on.");
    expect(said().length).toBe(2);
    ticket().before = [{ key: "ENG-2", is: "done" }];
    await follower.pass(true);
    expect(ticket("ENG-11").labels).toEqual(["agent:ready"]);
  });

  test("as several tickets waits for a person when what blocks the ticket was dropped, and goes on then", async () => {
    await sentBack(...SEVERAL);
    ticket().before = [{ key: "ENG-2", is: "dropped" }];
    for (let i = 0; i < 2; i++) await follower.pass(true);
    expect(said().slice(1)).toEqual([
      expect.stringContaining("ENG-2 blocks this ticket but was closed without being finished"),
    ]);
    expect(said().at(-1)).toContain("are filed under this one automatically");
    expect(tracker.tickets.has("ENG-11")).toBe(false);
    ticket().before = [];
    await follower.pass(true);
    expect(ticket("ENG-11").labels).toEqual(["agent:ready"]);
  });

  test("is heard of when the work on all that was filed has ended, once", async () => {
    await sentBack(...SEVERAL);
    for (let i = 0; i < 2; i++) await follower.pass(true);
    const over = () => said().filter((c) => c.includes("split out from this one"));
    Object.assign(ticket("ENG-11"), { closed: true });
    ticket("ENG-12").before = [];
    for (let i = 0; i < 2; i++) await follower.pass(true);
    expect([newest("ENG-11").state, newest("ENG-12").state]).toEqual(["closed", "queued"]);
    expect(over()).toEqual([]);
    Object.assign(ticket("ENG-12"), { closed: true });
    for (let i = 0; i < 3; i++) await follower.pass(true);
    expect(over()).toEqual([expect.stringContaining("- ENG-11: given up\n- ENG-12: given up")]);
  });

  test("is not worked out again and again: what came of it and is refused once more is a person's", async () => {
    await sentBack(...SEVERAL);
    await follower.pass(true);
    clock += HOUR;
    // All of it would be filed twice.
    ticket().labels = ["agent:ready"];
    for (let i = 0; i < 2; i++) await follower.pass(true);
    expect([newest().id > 1, store.toPropose()]).toEqual([true, []]);
    expect(said().at(-1)).toContain("already split into smaller tickets: ENG-11 and ENG-12");
    // A person who asks once more gets it.
    clock += HOUR;
    ticket().labels = ["agent:ready"];
    for (let i = 0; i < 2; i++) await follower.pass(true);
    expect(store.toPropose().length).toBe(1);
    expect(said().at(-1)).toContain("There's nothing you need to do.");
    expect(said().at(-1)).not.toContain("already split");
  });

  test("is worked out for a ticket that a lost state had sent back", async () => {
    proposes = true;
    follower = make();
    await follower.start();
    tracker.add("ENG-1", { description: "It is slow.", labels: ["agent:needs-spec"] });
    for (let i = 0; i < 2; i++) await follower.pass(true);
    expect([newest().id, store.toPropose().length, ticket().labels]).toEqual([
      ...[1, 1, ["agent:needs-spec"]],
    ]);
  });

  test.each([
    ["nothing", []],
    ["another ticket", [{ key: "ENG-2", is: "open" as const }]],
  ])(
    "is not needed for a lost one that is complete by now and waits for %s: it is marked ready",
    async (_, before) => {
      proposes = true;
      follower = make();
      await follower.start();
      const description = `It is slow.\n\n${bodyOf(FIX)}`;
      tracker.add("ENG-1", { description, labels: ["agent:needs-spec"], before });
      for (let i = 0; i < 4; i++) {
        await follower.pass(true);
        clock += HOUR;
      }
      expect(ticket().labels).toEqual(["agent:ready"]);
      expect(store.newest("ENG-1", "open")?.state).toBe(before.length > 0 ? undefined : "queued");
    },
  );

  test("is not needed for a lost one that cannot be marked ready either, and that is said once", async () => {
    proposes = true;
    follower = make();
    await follower.start();
    const description = `It is slow.\n\n${bodyOf(FIX)}`;
    tracker.add("ENG-1", { description, labels: ["agent:needs-spec", "agent:blocked"] });
    for (let i = 0; i < 3; i++) await follower.pass(true);
    expect(said()).toEqual([expect.stringContaining("it has another `agent:` label")]);
    expect(store.newest("ENG-1")).toBeNull();
  });

  test.each([
    ["while it waited for the first", false],
    ["after the first was given up", true],
  ])("is heard of as over when a person closed a part without a job %s", async (_, isGivenUp) => {
    await sentBack(...SEVERAL);
    for (let i = 0; i < 2; i++) await follower.pass(true);
    const over = () => said().filter((c) => c.includes("split out from this one"));
    if (isGivenUp) {
      ticket("ENG-11").closed = true;
      ticket("ENG-12").before = [{ key: "ENG-11", is: "dropped" }];
      for (let i = 0; i < 2; i++) await follower.pass(true);
      expect([newest("ENG-12").state, over()]).toEqual(["needs_spec", []]);
      ticket("ENG-12").closed = true;
    } else {
      ticket("ENG-12").closed = true;
      for (let i = 0; i < 2; i++) await follower.pass(true);
      expect([store.newest("ENG-12"), over()]).toEqual([null, []]);
      ticket("ENG-11").gone = true;
    }
    for (let i = 0; i < 3; i++) await follower.pass(true);
    expect(over()).toEqual([expect.stringContaining("- ENG-11: given up\n- ENG-12: closed")]);
  });

  test("as several does not begin one that was filed for what the ticket said before", async () => {
    await sentBack(...SEVERAL);
    const real = tracker.split.bind(tracker);
    tracker.split = async (key, about, parts) => {
      await real(key, about, parts.slice(0, 1), () => {});
      throw new TrackerError("no answer", { afterMs: 1 });
    };
    await follower.pass(true);
    tracker.split = real;
    ticket().description = "It is slow, but only the import.";
    await follower.pass(true);
    propose(part("Import"), part("Its test", [1]));
    await follower.pass(true);
    expect(store.proposalFor("ENG-1")?.filed.map((k) => ticket(k).title)).toEqual([
      ...["Import", "Its test"],
    ]);
    const old = [...tracker.tickets.values()].filter((t) => t.title === "First");
    expect(old.map((t) => t.labels)).toEqual([[]]);
  });

  test("as several does not count one as begun that a person has thrown away", async () => {
    await sentBack(part("First"), part("Second"), part("Third"));
    const real = tracker.label.bind(tracker);
    tracker.label = async (key, ...a) => {
      if (key === "ENG-12") ticket(key).gone = true;
      if (key === "ENG-13") throw new TrackerError("no label here", null, "ticket");
      return real(key, ...a);
    };
    await follower.pass(true);
    expect(said().at(-1)).toContain("- Of those, marked for an agent: ENG-11\n");
  });

  test("of a closed ticket whose label cannot be taken off leaves a line that says so", async () => {
    await sentBack(FIX);
    ticket().closed = true;
    tracker.fail.label = new TrackerError("no label here", null, "ticket");
    await follower.pass(true);
    expect(lines.join("\n")).toContain("ENG-1: its label stays: no label here");
    expect(store.toTake()).toEqual([]);
  });

  test("stays when its ticket has too many links to read", async () => {
    await sentBack(FIX);
    const real = tracker.ticket.bind(tracker);
    tracker.ticket = async () => {
      throw new TooManyLinks("ENG-1: more than 250 tickets block it");
    };
    for (let i = 0; i < 2; i++) await follower.pass(true);
    expect(store.toTake()).toEqual(["ENG-1"]);
    // Only its people can put that right.
    expect(said().filter((c) => c.includes("more than 250 tickets block it")).length).toBe(1);
    tracker.ticket = real;
    await follower.pass(true);
    expect(ticket().labels).toEqual(["agent:ready"]);
  });

  test("that finds another label of the factory's is not taken for begun", async () => {
    await sentBack(FIX);
    ticket().labels.push("agent:blocked");
    await follower.pass(true);
    expect(said().at(-1)).toContain("it has another `agent:` label");
    expect(store.wasTaken(1)).toBe(false);
  });

  test("as several leaves no label on the ticket that would have it filed again", async () => {
    await sentBack(...SEVERAL);
    ticket().labels.push("agent:active");
    for (let i = 0; i < 3; i++) await follower.pass(true);
    expect([ticket().labels, newest().id]).toEqual([[], 1]);
  });

  test("as several tickets is filed below it, and each waits for those before it", async () => {
    await sentBack(part("First"), part("Second", [1]));
    await follower.pass(true);
    expect(ticket().labels).toEqual([]);
    expect(ticket().description).toBe("It is slow.");
    expect(ticket("ENG-12")).toMatchObject({
      ...{ title: "Second", description: bodyOf(part("Second")) },
      before: [{ key: "ENG-11", is: "open" }],
    });
    expect(store.proposed().map((p) => p.ticket)).toEqual(["ENG-11", "ENG-12"]);
    for (const key of ["ENG-11", "ENG-12"]) expect(ticket(key).labels).toEqual(["agent:ready"]);
    await follower.pass(true);
    expect(newest("ENG-11").state).toBe("queued");
    expect(store.newest("ENG-12")).toBeNull();
  });

  test("as several, for a ticket a person moved to another team, is worked there", async () => {
    await sentBack(part("First"));
    // Moved to OPS before it is split: Linear files the parts in OPS, and asks for labels in
    // the target's team only.
    const t = ticket();
    t.key = "OPS-7";
    tracker.tickets.set("OPS-7", t);
    const real = tracker.labelled.bind(tracker);
    tracker.labelled = async (label) => (await real(label)).filter((k) => k.startsWith("ENG-"));
    await follower.pass(true);
    expect(store.proposed().map((p) => p.ticket)).toEqual(["OPS-71"]);
    expect(ticket("OPS-71").labels).toEqual(["agent:ready"]);
    // From the poll, which looks at what the factory filed, and from a webhook about it.
    await follower.pass(true);
    expect(newest("OPS-71").state).toBe("queued");
  });

  test("as several, has a part a person moved to another team before its job worked there", async () => {
    await sentBack(part("First"));
    const real = tracker.labelled.bind(tracker);
    tracker.labelled = async (label) => (await real(label)).filter((k) => k.startsWith("ENG-"));
    await follower.pass(true);
    expect(store.proposed().map((p) => p.ticket)).toEqual(["ENG-11"]);
    expect(store.newest("ENG-11")).toBeNull();
    const t = ticket("ENG-11");
    Object.assign(t, { key: "OPS-9", labels: ["agent:ready"] });
    tracker.tickets.set("OPS-9", t);
    await follower.pass(true);
    expect(newest("OPS-9").state).toBe("queued");
    expect(store.proposed().map((p) => p.ticket)).toEqual(["OPS-9"]);
    expect(store.partsWithoutJob(clock, DAY)).toEqual([]);
  });

  test("as several, has a part closed before its job left by the poll, until it is opened", async () => {
    await sentBack(part("First"));
    await follower.pass(true);
    expect(store.partsWithoutJob(clock, DAY)).toEqual(["ENG-11"]);
    Object.assign(ticket("ENG-11"), { closed: true, labels: [] });
    await follower.pass(true);
    expect(store.partsWithoutJob(clock, DAY)).toEqual([]);
    expect(store.newest("ENG-11")).toBeNull();
    Object.assign(ticket("ENG-11"), { closed: false, labels: ["agent:ready"] });
    hear("ticket", "ENG-11");
    await follower.pass(false);
    expect(newest("ENG-11").state).toBe("queued");
  });

  test("as several, has a part closed in another team read once a day, by the poll alone", async () => {
    await sentBack(part("First"));
    const real = tracker.labelled.bind(tracker);
    tracker.labelled = async (label) => (await real(label)).filter((k) => k.startsWith("ENG-"));
    await follower.pass(true);
    const t = ticket("ENG-11");
    Object.assign(t, { key: "OPS-9", closed: true, labels: [] });
    tracker.tickets.set("OPS-9", t);
    const at = clock;
    await follower.pass(true);
    expect(store.partsWithoutJob(clock, DAY)).toEqual([]);
    expect(lines).toContain(
      "OPS-9: a part filed by the factory is closed, read once a day from now",
    );
    // Opened again there, with no webhook, as a factory that signs in without one would miss.
    Object.assign(t, { closed: false, labels: ["agent:ready"] });
    clock = at + DAY - MIN;
    await follower.pass(true);
    expect(store.newest("OPS-9")).toBeNull();
    clock = at + DAY;
    await follower.pass(true);
    expect(newest("OPS-9").state).toBe("queued");
  });

  test("as several, has a part it cannot read left to the poll, not ended", async () => {
    await sentBack(part("First"));
    await follower.pass(true);
    Object.assign(ticket("ENG-11"), { labels: [] });
    const read = tracker.ticket.bind(tracker);
    tracker.ticket = async (key) => {
      if (key === "ENG-11") throw new TrackerError("not found: no access", null, "ticket");
      return read(key);
    };
    await follower.pass(true);
    expect(store.partsWithoutJob(clock, DAY)).toEqual(["ENG-11"]);
  });

  test("as several, for a moved ticket, has its part taken from a webhook too", async () => {
    await sentBack(part("First"), part("Second"));
    const t = ticket();
    t.key = "OPS-7";
    tracker.tickets.set("OPS-7", t);
    tracker.labelled = async () => [];
    await follower.pass(true);
    hear("ticket", "OPS-72");
    await follower.pass(false);
    expect(newest("OPS-72").state).toBe("queued");
  });

  test.each([
    ["one ticket", [FIX]],
    ["several", [part("First"), part("Second", [1])]],
  ])("as %s is taken after a crash that came before the labels were changed", async (_, all) => {
    await sentBack(...all);
    clock += HOUR;
    tracker.fail.label = new TrackerError("down", { afterMs: 1 });
    await follower.pass(true);
    expect(ticket().labels).toEqual(["agent:needs-spec"]);
    const { description } = ticket();
    tracker.fail = {};
    await follower.pass(true);
    expect(ticket().description).toBe(description);
    expect(ticket().labels).toEqual(all.length === 1 ? ["agent:ready"] : []);
    expect([tracker.tickets.size, said().length]).toEqual([all.length === 1 ? 1 : 3, 1]);
    // Its own text was put in by the first try: that is not a ticket that lacked nothing.
    if (all.length === 1) await follower.pass(true);
    if (all.length === 1) expect(store.proposed()[0]?.taken).toBe("as_it_was");
  });

  /** Every write outside that taking it makes, each of which may fail, or land and lose its answer. */
  test.each([
    ["one ticket", [FIX], "before"],
    ["one ticket", [FIX], "after"],
    ["several", SEVERAL, "before"],
    ["several", SEVERAL, "after"],
  ] as const)(
    "as %s %# ends the same when a write fails at any place (%s)",
    async (_, all, when) => {
      const end = () => [
        [...tracker.tickets.values()].map((t) => [t.key, t.description, t.labels, t.before]),
        store.proposed().map((p) => p.ticket),
        store.toTake(),
      ];
      const names = ["label", "describe", "split", "comment"] as const;
      let wanted: ReturnType<typeof end> | undefined;
      let places = 0;
      for (let at = 0; at === 0 || at <= places; at++) {
        db.close();
        db = openDb(":memory:");
        store = new Store(db, () => clock);
        tracker = new FakeTracker();
        await sentBack(...all);
        let n = 0;
        for (const name of names) {
          const real = tracker[name].bind(tracker) as (...a: unknown[]) => Promise<unknown>;
          const faulty = async (...a: unknown[]) => {
            const isIt = ++n === at;
            if (isIt && when === "before") throw new TrackerError("down", { afterMs: 1 });
            const got = await real(...a);
            if (isIt) throw new TrackerError("no answer", { afterMs: 1 });
            return got;
          };
          Object.assign(tracker, { [name]: faulty });
        }
        await follower.pass(true);
        if (at === 0) [wanted, places] = [end(), n];
        // Another process: it knows only what is in the state and on the tickets.
        follower = make();
        await follower.start();
        if (at > 0) await follower.pass(true);
        expect({ at, is: end() }).toEqual({ at, is: wanted as ReturnType<typeof end> });
      }
      expect(places).toBe(all.length === 1 ? 2 : 4);
    },
  );

  test("as several is not begun when its ticket is closed while they are filed, and that is said", async () => {
    await sentBack(...SEVERAL);
    const real = tracker.split.bind(tracker);
    tracker.split = async (...a) => {
      ticket().closed = true;
      return real(...a);
    };
    for (let i = 0; i < 2; i++) await follower.pass(true);
    for (const key of ["ENG-11", "ENG-12"]) expect(ticket(key).labels).toEqual([]);
    expect(said().at(-1)).toContain("These tickets were split out from this one: ENG-11, ENG-12.");
    expect([store.toTake(), store.wasTaken(1)]).toEqual([[], false]);
  });

  test("as several that is refused halfway says what is there, and what to do with it", async () => {
    await sentBack(...SEVERAL);
    const real = tracker.split.bind(tracker);
    tracker.split = async (key, about, parts, isFiled) => {
      await real(key, about, parts.slice(0, 1), isFiled);
      throw new TrackerError("the title is too long", null, "ticket");
    };
    for (let i = 0; i < 2; i++) await follower.pass(true);
    const last = said().at(-1);
    expect(last).toContain("all that it worked out for this ticket: the title is too long");
    expect(last).toContain("- Filed below it: ENG-11\n- Of those, marked for an agent: none");
    expect(last).toContain('- Not filed: "Second"');
    // A dispatcher without its state would have all of it filed again.
    expect(ticket().labels).toEqual([]);
    expect(store.proposed().map((p) => p.ticket)).toEqual(["ENG-11", null]);
    expect(store.toTake()).toEqual([]);
  });

  test("as several of which one cannot be marked says which are begun", async () => {
    await sentBack(...SEVERAL);
    const real = tracker.label.bind(tracker);
    tracker.label = async (key, ...a) => {
      if (key === "ENG-12") throw new TrackerError("no label here", null, "ticket");
      return real(key, ...a);
    };
    await follower.pass(true);
    expect(said().at(-1)).toContain("- Of those, marked for an agent: ENG-11\n\nAdd");
    expect(said().at(-1)).not.toContain("No agent will start");
  });

  /** It is said once, and not tried again. */
  const refused = async (why: string) => {
    await follower.pass(true);
    await follower.pass(true);
    expect(said().filter((c) => c.includes("No agent will start on the plan"))).toEqual([
      expect.stringContaining(`made for this ticket: ${why}`),
    ]);
    expect(said().at(-1)).toEndWith("Add the `agent:ready` label to have it planned again.");
    expect(ticket().labels).toEqual(["agent:needs-spec"]);
    expect(store.toTake()).toEqual([]);
  };

  test("is not taken any more once the ticket was sent back again", async () => {
    await sentBack(FIX);
    store.enqueue({ ticket: "ENG-1", target: "app", class: "none", gaps: "no" });
    await follower.pass(true);
    expect(newest().id).toBe(2);
    expect(ticket()).toMatchObject({ description: "It is slow.", labels: ["agent:needs-spec"] });
  });

  test("is not taken when it does not fit any more", async () => {
    await sentBack({ ...FIX, spec: { ...spec, invariants: ["gone.rule"] } });
    await refused("it does not fit any more.\n\n- ");
    expect(ticket().description).toBe("It is slow.");
  });

  test("that is refused on a ticket that takes no comment is in the log", async () => {
    await sentBack({ ...FIX, spec: { ...spec, invariants: ["gone.rule"] } });
    tracker.fail.comment = new TrackerError("no comments here", null, "ticket");
    await follower.pass(true);
    expect(lines.join("\n")).toContain("no comments here; not shown there: No agent will start");
    expect(store.toTake()).toEqual([]);
  });

  test("that is refused in words that the ticket does not take says so in others", async () => {
    await sentBack({ ...FIX, spec: { ...spec, invariants: ["gone.rule"] } });
    const real = tracker.comment.bind(tracker);
    tracker.comment = async (key, about, body) => {
      if (body.includes("gone.rule")) throw new TrackerError("not that", null, "ticket");
      return real(key, about, body);
    };
    await follower.pass(true);
    expect(said().at(-1)).toBe(
      "The work the factory planned for this ticket didn't start as expected. The reason couldn't be posted here; it's in the dispatcher's log.",
    );
  });

  test("waits for a person who is writing in the ticket", async () => {
    await sentBack(FIX);
    tracker.fail.describe = new TrackerError("just changed", { afterMs: 1 }, "ticket");
    await follower.pass(true);
    expect([store.toTake(), said().length]).toEqual([["ENG-1"], 1]);
    tracker.fail = {};
    await follower.pass(true);
    expect(ticket().labels).toEqual(["agent:ready"]);
  });

  test("is announced, and a dropped link is left until the rest is known", async () => {
    proposes = true;
    follower = make();
    await follower.start();
    tracker.add("ENG-1", {
      description: "It is slow.",
      before: [{ key: "ENG-2", is: "dropped" }],
    });
    await follower.pass(true);
    const [first] = said();
    expect(first).toContain("There's nothing you need to do.");
    expect(first).toContain("doesn't say yet: which part of the repo it changes;");
    expect(first).not.toContain("ENG-2");
    propose(FIX);
    clock += HOUR;
    for (let i = 0; i < 3; i++) await follower.pass(true);
    expect(newest().id).toBe(2);
    // Only a person can put that right.
    expect(said().at(-1)).toContain("ENG-2 blocks this ticket but was closed");
    expect(said().at(-1)).toContain("add the `agent:ready` label again");
  });

  test("that the tracker refuses for good is said, and not tried for ever", async () => {
    await sentBack(part("First"), part("Second"));
    tracker.fail.split = new TrackerError("the title is too long", null, "ticket");
    await refused("the title is too long");
    expect(store.pauses()).toEqual([]);
  });

  test("waits while the target's rules cannot be read", async () => {
    await sentBack(FIX);
    const was = invariants;
    invariants = async () => {
      throw new Error("the forge is down");
    };
    await follower.pass(true);
    expect(ticket().labels).toEqual(["agent:needs-spec"]);
    expect(store.pauses().map((p) => p.source)).toEqual(["invariants"]);
    invariants = was;
    await follower.pass(true);
    expect(ticket().labels).toEqual(["agent:ready"]);
  });

  // F9: one DECISION ticket for its person, and the work goes on by itself.
  describe("with questions for its person", () => {
    const Q = (question: string): Decision => ({
      ...{ question, options: ["Yes", "No"], kind: "product" },
      ...{ found: "The documents leave it open.", docsSearched: [{ path: "docs/a.md" }] },
      ...{ sources: [], blocking: true },
    });
    const sentBackAsking = async (
      tickets: ProposedTicket[],
      questions: Decision[],
      over: Partial<Ticket> = {},
    ) => {
      proposes = true;
      follower = make();
      await follower.start();
      tracker.add("ENG-1", { description: "It is slow.", ...over });
      await follower.pass(true);
      store.endProposal(
        newest().id,
        "proposed",
        "x",
        tickets,
        true,
        versionOf(ticket()),
        questions,
      );
      clock += HOUR;
    };
    // As the tracker gets it: a ticket's key in a title is broken up, so that nothing links it.
    const TITLE = questionsTitle([Q("One?"), Q("Two?")], "ENG-1");
    const askKey = () => store.openAsks()[0]?.key as string;

    test("goes into the ticket all the same, and asks them in one DECISION ticket for who filed it", async () => {
      await sentBackAsking([FIX], [Q("One?"), Q("Two?")], { creator: "bob" });
      await follower.pass(true);
      expect(ticket().description).toBe(`It is slow.\n\n${bodyOf(FIX)}`);
      expect(ticket().labels).toEqual(["agent:ready"]);
      expect([...tracker.filed.keys()]).toEqual([TITLE]);
      const asked = tracker.filed.get(TITLE);
      expect(asked?.decider).toBe("bob");
      for (const part of ["## 1. One?", "## 2. Two?", "## How to answer", "move it to Done"])
        expect(asked?.body).toContain(part);
      expect(store.openAsks()).toMatchObject([
        { key: asked?.key, ticket: "ENG-1", kind: "proposal" },
      ]);
      // Asked once, however often it is looked at, and nothing is filed below the ticket.
      await follower.pass(true);
      await follower.pass(true);
      expect(tracker.filed.size).toBe(1);
      expect([...tracker.tickets.keys()]).toEqual(["ENG-1", asked?.key as string]);
    });

    test.each([
      ["the factory", "factory-user"],
      ["nobody Linear names", null],
    ])("filed by %s is asked of the target's decider", async (_, creator) => {
      await sentBackAsking([FIX], [Q("One?")], { creator });
      await follower.pass(true);
      expect(tracker.filed.get("One?")?.decider).toBe("d1");
    });

    test("is held at In Review after its merge while it is asked, and goes on by itself once answered", async () => {
      await sentBackAsking([FIX], [Q("One?")], { creator: "bob" });
      await follower.pass(true);
      await follower.pass(true);
      expect(newest().state).toBe("queued");
      finishRun();
      await follower.pass(true);
      Object.assign(forge.pulls[0] as object, { open: false, merged: true });
      hear("pull", "app#1");
      await follower.pass(false);
      expect(newest().state).toBe("done");
      expect(ticket().state).toBe("In Review");
      const key = askKey();
      // The ticket's one comment, under the first of its jobs that had a run: the proposal had none.
      expect(tracker.progresses.get(`job-${newest().id}/progress`)).toContain(
        `stays open until [${key}]`,
      );
      tracker.answer(key, "Ask it on each property.");
      await follower.pass(true);
      expect(ticket().description).toContain(`## Decided in [${key}](`);
      expect(ticket().description).toContain("> Ask it on each property.");
      expect(ticket().labels).toEqual(["agent:ready"]);
      expect(store.openAsks()).toEqual([]);
      expect(lines).toContain(`ENG-1: ${key} is answered, and the work goes on`);
      const done = newest().id;
      // A label is believed once it has settled.
      clock += HOUR;
      await follower.pass(true);
      expect(newest()).toMatchObject({ state: "queued" });
      expect(newest().id).toBeGreaterThan(done);
    });

    test("stopped before what was worked out is taken asks nobody, and starts nothing", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      ticket().labels.push("agent:stop");
      await follower.pass(true);
      await follower.pass(true);
      expect(store.openAsks()).toEqual([]);
      expect([...tracker.filed.keys()]).toEqual([]);
      expect(store.toTake()).toEqual([]);
      expect(store.open()).toEqual([]);
    });

    test("split, stopped, and made ready again is no new round of working it out", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      expect(store.filedFor("ENG-1").length).toBeGreaterThan(1);
      ticket().labels.push("agent:stop");
      await follower.pass(true);
      expect(newest().state).toBe("closed");
      const stopped = newest().id;
      ticket().labels.push("agent:ready");
      // A label is believed once it has settled.
      clock += HOUR;
      await follower.pass(true);
      expect(newest().id).toBeGreaterThan(stopped);
      const p = db.query("SELECT result FROM proposals WHERE job_id = ?").get(newest().id) as {
        result: string;
      } | null;
      expect(p?.result).toBe("none");
    });

    test("stopped by a person is not started again by an answer", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      await follower.pass(true);
      const key = askKey();
      ticket().labels.push("agent:stop");
      await follower.pass(true);
      expect(store.openAsks()).toEqual([]);
      tracker.answer(key, "Yes.");
      clock += HOUR;
      await follower.pass(true);
      await follower.pass(true);
      expect(ticket().labels.filter((l) => l.startsWith("agent:"))).toEqual([]);
      expect(store.open()).toEqual([]);
    });

    test("answered while a job has the ticket gets the answer at once, and goes on when the job ends", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      await follower.pass(true);
      await follower.pass(true);
      const key = askKey();
      tracker.answer(key, "Yes.");
      await follower.pass(true);
      expect(ticket().description).toContain("> Yes.");
      // The queued job has it: it is still watched, for the next step comes after that job.
      expect(store.openAsks().map((a) => a.key)).toEqual([key]);
      finishRun();
      await follower.pass(true);
      Object.assign(forge.pulls[0] as object, { open: false, merged: true });
      hear("pull", "app#1");
      await follower.pass(false);
      await follower.pass(true);
      expect(store.openAsks()).toEqual([]);
      expect(ticket().description.match(/## Decided in/g)).toHaveLength(1);
    });

    test("that is cancelled tells the ticket, and is not watched any more", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      await follower.pass(true);
      const key = askKey();
      tracker.answer(key, null, "dropped");
      await follower.pass(true);
      expect(tracker.comments.get(`asked/${key}/dropped`)).toContain(
        "was cancelled, so its question was never settled",
      );
      expect(store.openAsks()).toEqual([]);
    });

    test("that is done without an answer is asked for one, once, and read once it is there", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      await follower.pass(true);
      const key = askKey();
      tracker.answer(key, null);
      await follower.pass(true);
      await follower.pass(true);
      expect(tracker.comments.get("decision/no-answer")).toContain("marked Done without an answer");
      expect(tracker.calls.filter((c) => c === `comment ${key} decision/no-answer`)).toHaveLength(
        1,
      );
      expect(store.openAsks()).toHaveLength(1);
      tracker.said.set(key, ["No."]);
      await follower.pass(true);
      // Written in at once; still watched, for the job that has the ticket comes first.
      expect(ticket().description).toContain("> No.");
      expect(store.openAsks()).toHaveLength(1);
    });

    test("that are all there is wait blocked, and the ticket is worked out anew once answered", async () => {
      await sentBackAsking([], [Q("One?")]);
      await follower.pass(true);
      expect(ticket().labels).toEqual(["agent:blocked"]);
      expect(tracker.filed.size).toBe(1);
      const first = newest().id;
      tracker.answer(askKey(), "Yes.");
      await follower.pass(true);
      expect(ticket().labels).toEqual(["agent:ready"]);
      clock += HOUR;
      await follower.pass(true);
      // Not taken for a second round of the same: the answer is new, so an agent works it out.
      expect(newest()).toMatchObject({ state: "needs_spec" });
      expect(newest().id).toBeGreaterThan(first);
      expect(store.hasProposal(newest().id)).toBe(false);
    });

    // Review 2026-12-19: a later round with as many questions got the old, answered ticket.
    test("asked again after an answer files a new DECISION ticket, and watches it", async () => {
      await sentBackAsking([], [Q("One?"), Q("Two?")]);
      await follower.pass(true);
      const first = askKey();
      tracker.answer(first, "Yes to both.");
      await follower.pass(true);
      clock += HOUR;
      await follower.pass(true);
      // Worked out anew, it asks two other questions.
      store.endProposal(newest().id, "proposed", "x", [], true, versionOf(ticket()), [
        ...[Q("Three?"), Q("Four?")],
      ]);
      clock += HOUR;
      await follower.pass(true);
      const open = store.openAsks();
      expect(open).toHaveLength(1);
      expect(open[0]?.key).not.toBe(first);
      expect(ticket().labels).toEqual(["agent:blocked"]);
    });

    test("whose answer comes after a merge closed the ticket opens it again, and goes on", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      await follower.pass(true);
      await follower.pass(true);
      finishRun();
      await follower.pass(true);
      Object.assign(forge.pulls[0] as object, { open: false, merged: true });
      hear("pull", "app#1");
      await follower.pass(false);
      // Something else that watches the forge closed it on the merge.
      Object.assign(tracker.tickets.get("ENG-1") as object, {
        closed: true,
        end: "done",
        state: "Done",
      });
      tracker.answer(askKey(), "Yes.");
      await follower.pass(true);
      expect(ticket().state).toBe("In Review");
      expect(ticket().description).toContain("> Yes.");
      expect(ticket().labels).toEqual(["agent:ready"]);
    });

    test("whose ticket was closed in another state that ends it is told the answer there", async () => {
      await sentBackAsking([FIX], [Q("One?")]);
      await follower.pass(true);
      await follower.pass(true);
      finishRun();
      await follower.pass(true);
      Object.assign(forge.pulls[0] as object, { open: false, merged: true });
      hear("pull", "app#1");
      await follower.pass(false);
      // Moved on to a state of its own, that ends it like Done.
      Object.assign(ticket(), { closed: true, end: "done", state: "Released" });
      const key = askKey();
      tracker.answer(key, "Yes.");
      await follower.pass(true);
      expect(tracker.comments.get(`asked/${key}/closed`)).toContain("> Yes.");
      expect(store.openAsks()).toEqual([]);
    });

    test("whose answer is in the ticket already, after a crash, is not written twice", async () => {
      await sentBackAsking([], [Q("One?")]);
      await follower.pass(true);
      const [ask] = store.openAsks();
      tracker.answer(ask?.key as string, "Yes.");
      // Written, and the crash came before it was kept.
      ticket().description += `\n\n## Decided in [${ask?.key}](${ask?.url})\n\n> Yes.\n`;
      const before = ticket().description;
      await follower.pass(true);
      expect(ticket().description).toBe(before);
    });

    test("whose ticket has another agent label is told what to do, and not left waiting", async () => {
      await sentBackAsking([], [Q("One?")]);
      await follower.pass(true);
      // Somebody put a label of the factory's on it that no job has.
      ticket().labels = ["agent:active"];
      const key = askKey();
      tracker.answer(key, "Yes.");
      await follower.pass(true);
      expect(store.openAsks()).toEqual([]);
      expect(tracker.comments.get(`asked/${key}/not-begun`)).toContain("Remove it and add");
      expect(lines).toContain(`ENG-1: ${key} is answered, and the ticket was told what to do`);
    });

    test("whose answer the tracker refuses for good is told on the ticket, and not tried every poll", async () => {
      await sentBackAsking([], [Q("One?")]);
      await follower.pass(true);
      const key = askKey();
      tracker.answer(key, "Yes.");
      tracker.fail.describe = new TrackerError("no such field", null, "ticket");
      await follower.pass(true);
      expect(store.openAsks()).toEqual([]);
      expect(tracker.comments.get(`asked/${key}/refused`)).toContain(
        "couldn't be copied here automatically",
      );
      const calls = tracker.calls.filter((c) => c === "describe ENG-1").length;
      await follower.pass(true);
      expect(tracker.calls.filter((c) => c === "describe ENG-1").length).toBe(calls);
    });

    test("split for size and asked, has the answer go into each part, and is not sent around again", async () => {
      await sentBackAsking(SEVERAL, [Q("One?")], { creator: "bob" });
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      expect(parts.length).toBe(2);
      const [first, second] = parts as [string, string];
      for (const p of parts) (tracker.tickets.get(p) as Ticket).before = [];
      await follower.pass(true);
      // The first part's work has begun: what it went by came before the answer.
      const begun = store.newest(first) as Job;
      db.run("UPDATE jobs SET state = 'full_ci' WHERE id = ?", [begun.id]);
      const jobs = store.jobsOf("ENG-1").length;
      const key = askKey();
      tracker.answer(key, "High.");
      await follower.pass(true);
      for (const p of [first, second])
        expect((tracker.tickets.get(p) as Ticket).description).toContain(`## Decided in [${key}](`);
      expect(tracker.comments.get(`asked/${key}/begun/${first}`)).toContain(
        "work on this ticket had already started",
      );
      expect(tracker.comments.get(`asked/${key}/begun/${second}`)).toBeUndefined();
      expect(ticket().description).toContain(`## Decided in [${key}](`);
      expect(ticket().labels).not.toContain("agent:ready");
      expect(store.openAsks()).toEqual([]);
      await follower.pass(true);
      expect(store.jobsOf("ENG-1").length).toBe(jobs);
    });

    /** Split in two and asked, each part with a job of its own, and the question's key. */
    const splitAsked = async () => {
      await sentBackAsking(SEVERAL, [Q("One?")], { creator: "bob" });
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key) as [string, string];
      for (const p of parts) (tracker.tickets.get(p) as Ticket).before = [];
      await follower.pass(true);
      return { parts, key: askKey() };
    };
    const descriptionOf = (key: string) => (tracker.tickets.get(key) as Ticket).description;

    test("split for size and asked, with every part merged already, has the ticket go on by the answer", async () => {
      const { parts, key } = await splitAsked();
      for (const p of parts) {
        const part = store.newest(p) as Job;
        db.run("UPDATE jobs SET state = 'done', pull = 7 WHERE id = ?", [part.id]);
      }
      tracker.answer(key, "High.");
      await follower.pass(true);
      // What was merged went by the earlier text: each part says so.
      for (const p of parts)
        expect(tracker.comments.get(`asked/${key}/begun/${p}`)).toContain("had already started");
      expect(ticket().description).toContain(`## Decided in [${key}](`);
      expect(ticket().labels).toEqual(["agent:ready"]);
    });

    test("split for size and asked, with one part refusing the answer, gives it to the other and says which", async () => {
      const { parts, key } = await splitAsked();
      const [first, second] = parts;
      const describe = tracker.describe.bind(tracker);
      tracker.describe = async (k, text, was) => {
        if (k === first) throw new TrackerError("not ours to write", null, "ticket");
        return describe(k, text, was);
      };
      tracker.answer(key, "High.");
      await follower.pass(true);
      expect(descriptionOf(second)).toContain(`## Decided in [${key}](`);
      expect(tracker.comments.get(`asked/${key}/refused-parts`)).toContain(first);
      expect(store.openAsks()).toEqual([]);
    });

    test("split for size and asked, has the answer go into the parts also when a person closed the ticket", async () => {
      const { parts, key } = await splitAsked();
      Object.assign(ticket(), { closed: true, end: "dropped" });
      tracker.answer(key, "High.");
      await follower.pass(true);
      for (const p of parts) expect(descriptionOf(p)).toContain(`## Decided in [${key}](`);
    });

    test("split for size and asked, writes the answer into a part once, also when a write fails in between", async () => {
      const { parts, key } = await splitAsked();
      const [first, second] = parts;
      const describe = tracker.describe.bind(tracker);
      let failed = false;
      tracker.describe = async (k, text, was) => {
        if (k === second && !failed) {
          failed = true;
          throw new TrackerError("later", { afterMs: 1 }, "ticket");
        }
        return describe(k, text, was);
      };
      tracker.answer(key, "High.");
      await follower.pass(true);
      expect(store.openAsks().length).toBe(1);
      await follower.pass(true);
      expect(store.openAsks()).toEqual([]);
      for (const p of [first, second])
        expect(descriptionOf(p).split(`## Decided in [${key}](`).length).toBe(2);
    });

    test("split for size and sent back again, says its work goes on in its parts, by their keys", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      expect(parts.length).toBeGreaterThan(1);
      // One more part was worked out but never filed: there is no ticket to name for it.
      const first = db.query("SELECT job_id, is_as FROM proposed_tickets LIMIT 1").get() as {
        job_id: number;
        is_as: string;
      };
      db.run("INSERT INTO proposed_tickets (job_id, nth, ticket, is_as) VALUES (?, 99, NULL, ?)", [
        first.job_id,
        first.is_as,
      ]);
      // Marked ready again, still lacking what it lacked: the parts carry the work.
      const again = store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing: x." },
        noProposal: "It was worked out already.",
      }) as Job;
      await follower.pass(true);
      const said = tracker.comments.get(`job-${again.id}/needs-spec`) ?? "";
      expect(said).toContain("already split into smaller tickets");
      for (const key of parts) expect(said).toContain(key);
      expect(said).not.toContain("null");
      expect(said).toContain("- `workspace` is missing: x.");
    });

    /** Split, its parts filed; then marked ready again, a round the factory ends itself. */
    const splitThenRound = async (between: (parts: string[]) => Promise<void> | void) => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      await between(parts);
      const again = store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing: x." },
        noProposal: "It was worked out already.",
      }) as Job;
      await follower.pass(true);
      return { parts, said: tracker.comments.get(`job-${again.id}/needs-spec`) ?? "" };
    };
    const endPart = (key: string, state: "done" | "closed") => {
      const part = store.enqueue({ ticket: key, target: "app", class: "backend" }) as Job;
      store.close(part.id, "x");
      db.run("UPDATE jobs SET state = ? WHERE id = ?", [state, part.id]);
    };

    test("split for size and sent back again names only the parts still worked on", async () => {
      const { parts, said } = await splitThenRound((p) => endPart(p[0] as string, "closed"));
      expect(said).toContain(`split into smaller tickets: ${parts[0]} and ${parts[1]}.`);
      expect(said).toContain(`The work goes on in ${parts[1]},`);
    });

    test("split for size and sent back again does not name a part a person closed with no job of its own", async () => {
      const { parts, said } = await splitThenRound((p) => {
        // No job for it: only its ticket says it was given up.
        for (const key of p) {
          const j = store.newest(key);
          if (j) db.run("DELETE FROM events WHERE job_id = ?", [j.id]);
          if (j) db.run("DELETE FROM jobs WHERE id = ?", [j.id]);
        }
        Object.assign(tracker.tickets.get(p[0] as string) as Ticket, { closed: true });
      });
      expect(said).toContain(`The work goes on in ${parts[1]},`);
    });

    test("split for size and sent back again, with its parts told over already, is told what it lacks", async () => {
      const { said } = await splitThenRound(async (p) => {
        for (const key of p) endPart(key, "closed");
        // Told its parts are over: nothing more will be said of them.
        for (let i = 0; i < 2; i++) await follower.pass(true);
        // One part is opened again afterwards: nothing will report on it here, so it is not named.
        store.enqueue({ ticket: p[0] as string, target: "app", class: "backend" });
      });
      expect(said).not.toContain("already split");
      expect(said).toContain("missing some details");
    });

    test("split for size, then planned as a whole, is not told of the old parts", async () => {
      const { said } = await splitThenRound(() => {
        // A newer plan, the ticket as one, that work began by.
        const whole = store.enqueue({
          ticket: "ENG-1",
          target: "app",
          class: "none",
          gaps: "x",
        }) as Job;
        db.run(
          "INSERT INTO proposals (job_id, result, what, ended_at) VALUES (?, 'proposed', 'x', 1)",
          [whole.id],
        );
        db.run(
          "INSERT INTO proposed_tickets (job_id, nth, ticket, is_as) VALUES (?, 1, 'ENG-1', ?)",
          [whole.id, JSON.stringify({ whole: true })],
        );
        store.tookProposal(whole.id, null);
        store.close(whole.id, "x");
      });
      expect(said).not.toContain("already split");
    });

    test("split for size, then a newer plan that only asked a question, is still told of its parts", async () => {
      const { parts, said } = await splitThenRound(() => {
        const asked = store.enqueue({
          ticket: "ENG-1",
          target: "app",
          class: "none",
          gaps: "x",
        }) as Job;
        db.run(
          "INSERT INTO proposals (job_id, result, what, ended_at) VALUES (?, 'proposed', 'x', 1)",
          [asked.id],
        );
        store.tookProposal(asked.id, null);
        store.close(asked.id, "x");
      });
      for (const key of parts) expect(said).toContain(key);
    });

    test("split for size, then a newer plan that could not be taken, is still told of its parts", async () => {
      const { parts, said } = await splitThenRound(() => {
        const refused = store.enqueue({
          ticket: "ENG-1",
          target: "app",
          class: "none",
          gaps: "x",
        }) as Job;
        db.run(
          "INSERT INTO proposals (job_id, result, what, ended_at) VALUES (?, 'proposed', 'x', 1)",
          [refused.id],
        );
        // A split of its own, worked out and then refused: nothing of it was filed.
        db.run("INSERT INTO proposed_tickets (job_id, nth, ticket, is_as) VALUES (?, 1, NULL, ?)", [
          refused.id,
          JSON.stringify({ whole: false }),
        ]);
        store.tookProposal(refused.id, "the tracker refused it");
        store.close(refused.id, "x");
      });
      for (const key of parts) expect(said).toContain(key);
    });

    test("split for size, then marked ready with a class and still lacking, is told what it lacks", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      // No round the factory ended: a person's own try, with nothing worked out for it.
      const again = store.enqueue({
        ...{
          ticket: "ENG-1",
          target: "app",
          class: "backend",
          gaps: "`acceptance` is missing: x.",
        },
      }) as Job;
      await follower.pass(true);
      const said = tracker.comments.get(`job-${again.id}/needs-spec`) ?? "";
      expect(said).toContain("missing some details");
      expect(said).not.toContain("already split");
    });

    test("split for size is not done by its parts while newer work on it goes on", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      await follower.pass(true);
      // Both parts are merged...
      for (const key of parts) {
        const part = store.newest(key) as Job;
        expect(part.state).toBe("queued");
        store.close(part.id, "x");
        db.run("UPDATE jobs SET state = 'done' WHERE id = ?", [part.id]);
      }
      // ...and more work on the ticket itself began meanwhile.
      store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
      await follower.pass(true);
      expect(ticket().state).toBe("In Progress");
      expect([...tracker.comments.values()].join()).toContain(
        "More work on this ticket has started since then",
      );
    });

    test("split for size is done by its parts once newer work on it has ended", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      await follower.pass(true);
      for (const key of parts) {
        const part = store.newest(key) as Job;
        store.close(part.id, "x");
        db.run("UPDATE jobs SET state = 'done' WHERE id = ?", [part.id]);
      }
      // Newer work on it began, and was given up.
      const newer = store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" }) as Job;
      store.close(newer.id, "the ticket was closed");
      await follower.pass(true);
      expect(ticket().state).toBe("Done");
    });

    test("split for size is done by its parts when a later round, with no agent read, found nothing to do", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      await follower.pass(true);
      for (const key of parts) {
        const part = store.newest(key) as Job;
        store.close(part.id, "x");
        db.run("UPDATE jobs SET state = 'done' WHERE id = ?", [part.id]);
      }
      // Marked ready again meanwhile: read once more, and its parts had all of it.
      const again = store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing" },
        noProposal: "Everything it asks for is in a ticket filed under it.",
      });
      expect(again).not.toBeNull();
      await follower.pass(true);
      // The factory wrote that round itself: no read says anything is left.
      expect(ticket().state).toBe("Done");
    });

    test("split for size, with every part merged and an agent's later read finding nothing, goes to review for a person", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      await follower.pass(true);
      for (const key of parts) {
        const part = store.newest(key) as Job;
        store.close(part.id, "x");
        db.run("UPDATE jobs SET state = 'done' WHERE id = ?", [part.id]);
      }
      // Read again by an agent, which found nothing for agents: its words may name a person's step.
      const again = store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing" },
      }) as Job;
      store.beginAside("proposals", again.id, "eng-1-read", clock + MIN);
      store.endProposal(again.id, "none", "A run on staging is left for a person.", [], true);
      await follower.pass(true);
      expect(ticket().state).toBe("In Review");
      expect([...tracker.comments.values()].join()).toContain(
        "it's in review for a person to finish. The factory read this ticket again and found nothing more for an agent",
      );
      expect([...tracker.comments.values()].join()).toContain(
        "once every acceptance criterion is met",
      );
    });

    test("split for size, left for a person while it sits where a person put it, stays there and says so", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      await follower.pass(true);
      for (const key of parts) {
        const part = store.newest(key) as Job;
        store.close(part.id, "x");
        db.run("UPDATE jobs SET state = 'done' WHERE id = ?", [part.id]);
      }
      const again = store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing" },
      }) as Job;
      store.beginAside("proposals", again.id, "eng-1-read", clock + MIN);
      store.endProposal(again.id, "none", "A run on staging is left for a person.", [], true);
      ticket().state = "Paused";
      await follower.pass(true);
      expect(ticket().state).toBe("Paused");
      const all = [...tracker.comments.values()].join();
      expect(all).toContain("All of it has been merged, and it's for a person to finish.");
      expect(all).not.toContain("in review");
      expect(lines.join("\n")).toContain("ENG-1: stays where a person put it, not In Review");
    });

    test("split for size is not held for a person by a read nobody was shown", () => {
      const again = store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing" },
      }) as Job;
      store.beginAside("proposals", again.id, "eng-1-read", clock + MIN);
      store.endProposal(again.id, "none", "A run on staging is left for a person.");
      expect(store.readFoundNothing(again.id)).toBe(false);
      store.toldAside("proposals", again.id);
      expect(store.readFoundNothing(again.id)).toBe(true);
      // One a person's change made moot was never shown either.
      store.endProposal(again.id, "none", NOTHING_PROPOSED, [], true);
      expect(store.readFoundNothing(again.id)).toBe(false);
    });

    test("split for size stays open when a later read found it has all it needs, as that is worked on next", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      await follower.pass(true);
      for (const key of parts) {
        const part = store.newest(key) as Job;
        store.close(part.id, "x");
        db.run("UPDATE jobs SET state = 'done' WHERE id = ?", [part.id]);
      }
      store.enqueue({
        ...{ ticket: "ENG-1", target: "app", class: "none", gaps: "`workspace` is missing" },
        noProposal: WORKED_AS_IT_IS,
      });
      await follower.pass(true);
      expect(ticket().state).toBe("In Progress");
    });

    test("filed below it and given up is no longer said to be done by others", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const [first] = store.filedFor("ENG-1").map((f) => f.key);
      const j = store.enqueue({ ticket: first as string, target: "app", class: "backend" }) as Job;
      store.close(j.id, "the ticket was closed");
      expect(store.filedFor("ENG-1").map((f) => f.key)).not.toContain(first);
    });

    test("split for size moves it to In Progress from In Review, where a question of an earlier round left it", async () => {
      await sentBackAsking(SEVERAL, []);
      ticket().state = "In Review";
      await follower.pass(true);
      expect(store.filedFor("ENG-1")).toHaveLength(2);
      expect(ticket().state).toBe("In Progress");
    });

    test("split for size leaves a ticket in a state a person chose, and says so", async () => {
      await sentBackAsking(SEVERAL, []);
      ticket().state = "Paused";
      await follower.pass(true);
      expect(store.filedFor("ENG-1")).toHaveLength(2);
      expect(ticket().state).toBe("Paused");
      expect(lines.join("\n")).toContain("ENG-1: stays where a person put it, not In Progress");
    });

    test("split for size moves the ticket to In Progress, and to Done once every part is merged", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      expect(ticket().state).toBe("In Progress");
      expect(ticket().labels).toEqual([]);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      expect(parts).toHaveLength(2);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      for (const _ of parts) {
        await follower.pass(true);
        finishRun();
        await follower.pass(true);
        const pr = forge.pulls.at(-1) as { number: number };
        Object.assign(pr, { open: false, merged: true });
        hear("pull", `app#${pr.number}`);
        await follower.pass(false);
      }
      await follower.pass(true);
      expect(ticket().state).toBe("Done");
      expect([...tracker.comments.values()].join()).toContain(
        "All of it has been merged, so this ticket is done.",
      );
    });

    test("split for size, with a stopped part's ticket closed and its pull request merged later, tells the ticket again", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      for (const [n] of parts.entries()) {
        await follower.pass(true);
        finishRun();
        await follower.pass(true);
        const pr = forge.pulls.at(-1) as { number: number };
        if (n === 0) {
          const job = store.newest(parts[0] as string) as Job;
          store.move(job.id, job.state, "blocked", "the red is not this change's");
          // A person closes the stopped part's ticket, leaving its pull request open.
          Object.assign(tracker.tickets.get(parts[0] as string) as object, { closed: true });
          continue;
        }
        Object.assign(pr, { open: false, merged: true });
        hear("pull", `app#${pr.number}`);
        await follower.pass(false);
      }
      await follower.pass(true);
      expect([...tracker.comments.values()].join()).toContain("Not all of it was merged.");
      expect(ticket().state).toBe("In Progress");
      Object.assign(forge.pulls[0] as object, { open: false, merged: true });
      await follower.pass(true);
      await follower.pass(true);
      expect(store.newest(parts[0] as string)?.state).toBe("done");
      expect([...tracker.comments.keys()].some((k) => k.endsWith("/parts-over-1"))).toBe(true);
      expect(ticket().state).toBe("Done");
    });

    test("split for size, with a part merged by a person after it stopped, tells the ticket again and it is Done", async () => {
      await sentBackAsking(SEVERAL, []);
      await follower.pass(true);
      const parts = store.filedFor("ENG-1").map((f) => f.key);
      for (const key of parts) (tracker.tickets.get(key) as Ticket).before = [];
      for (const [n] of parts.entries()) {
        await follower.pass(true);
        finishRun();
        await follower.pass(true);
        const pr = forge.pulls.at(-1) as { number: number };
        if (n === 0) {
          // The first part's agent gives up: its pull request is left for a person.
          const job = store.newest(parts[0] as string) as Job;
          store.move(job.id, job.state, "blocked", "the red is not this change's");
          continue;
        }
        Object.assign(pr, { open: false, merged: true });
        hear("pull", `app#${pr.number}`);
        await follower.pass(false);
      }
      await follower.pass(true);
      // Its ticket open, the stopped part holds the ticket back: nothing is said yet.
      expect(ticket().state).toBe("In Progress");
      expect([...tracker.comments.keys()].some((k) => k.endsWith("/parts-over"))).toBe(false);
      Object.assign(forge.pulls[0] as object, { open: false, merged: true });
      await follower.pass(true);
      await follower.pass(true);
      expect(store.newest(parts[0] as string)?.state).toBe("done");
      expect(ticket().state).toBe("Done");
      expect([...tracker.comments.values()].join()).toContain(
        "All of it has been merged, so this ticket is done.",
      );
    });
  });
});

describe("what only a person can settle", () => {
  const open: Decision = {
    question: "Is it kept for a day?",
    options: ["Yes", "No"],
    kind: "product",
    found: "The documents leave it open.",
    sources: [],
    docsSearched: [{ path: "docs/a.md" }],
    blocking: false,
    proposedReading: "Yes",
  };
  const { proposedReading: _, ...rest } = open;
  const blocking: Decision = { ...rest, question: "Is it kept at all?", blocking: true };
  /** A run that stopped after its plan. */
  const stop = async (...decisions: Decision[]) => {
    tracker.add("ENG-1");
    await follower.pass(true);
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "r-1", "p");
    store.step(l, "plan", "done", { decisions });
    store.release(l, { state: "blocked", reason: "the question", run: { result: "failed" } });
  };

  test("that stops the work gets a ticket, which the run's own links", async () => {
    await stop(blocking, open);
    await follower.pass(true);
    // The other is for a pull request that there will not be.
    expect([...tracker.filed.keys()]).toEqual([blocking.question]);
    expect(tracker.filed.get(blocking.question)).toMatchObject({ decider: "d1" });
    expect(tracker.filed.get(blocking.question)?.body).toContain("Work on ENG-1 is paused");
    const said = tracker.comments.get("job-1/blocked");
    // The other, filed nowhere as its run ended first, is named here.
    expect(said).toContain(
      "the question\n\nThe agent also had a question that was never filed as a ticket:\n\n- Is it kept for a day?\n\nTo answer it, add the answer to this ticket's description: the work that comes next reads it there.\n\nThe question is here:\n\n- [ENG-901](https://linear.example/ENG-901)\n",
    );
    // Answering is all a person does: the factory carries the answer back and goes on.
    expect(said).toEndWith(
      "the factory copies the answer into this ticket and picks the work back up on its own.",
    );
    expect(said).not.toContain("agent:ready");
    expect([...tracker.comments.keys()]).toEqual(["job-1/blocked"]);
    expect(tracker.tickets.get("ENG-1")?.labels).toEqual(["agent:blocked"]);
  });

  test("that is settled already is named as that", async () => {
    await stop(blocking);
    const filed = { key: "ENG-5", url: "https://linear.example/ENG-5", closed: true };
    tracker.filed.set(blocking.question, { ...filed, body: "", decider: "" });
    await follower.pass(true);
    expect(tracker.comments.get("job-1/blocked")).toContain("ENG-5), which is already closed");
  });

  test("is filed later when the tracker is away, and once", async () => {
    await stop(blocking);
    tracker.fail.decision = new TrackerError("away", { afterMs: MIN });
    await follower.pass(true).catch(() => {});
    expect(tracker.comments.size).toBe(0);
    expect(store.unannounced()).toHaveLength(1);
    tracker.fail = {};
    await follower.pass(true);
    await follower.pass(true);
    expect(tracker.filed.size).toBe(1);
    expect(tracker.comments.get("job-1/blocked")).toContain("ENG-901");
    expect(store.unannounced()).toHaveLength(0);
  });

  test.each(["ticket", "factory"] as const)(
    "that is refused for good, as the %s's own fault, is asked on the ticket itself",
    async (whose) => {
      const other = { ...blocking, question: "Is it kept for good?" };
      await stop(blocking, other);
      const decision = tracker.decision.bind(tracker);
      tracker.decision = async (key, q) => {
        if (q.question === blocking.question) throw new TrackerError("no such person", null, whose);
        return decision(key, q);
      };
      await follower.pass(true);
      const asked = tracker.comments.get(`job-1/decision/${blocking.question}/refused`);
      expect(asked).toContain("be filed as a ticket of its own (no such person)");
      expect(asked).toContain("- Yes\n- No");
      expect(tracker.comments.get("job-1/blocked")).toContain(
        "- a comment on this ticket\n- [ENG-901]",
      );
      expect([...tracker.filed.keys()]).toEqual([other.question]);
      expect(lines.join()).toContain("a DECISION ticket was refused: no such person");
      expect(store.unannounced()).toEqual([]);
      expect(store.pauses()).toEqual([]);
    },
  );

  test("that nobody can be asked is in the log, and the reason is on the ticket", async () => {
    await stop(blocking);
    const no = new TrackerError("too long", null, "ticket");
    tracker.fail.decision = no;
    const comment = tracker.comment.bind(tracker);
    tracker.comment = async (key, about, body) => {
      if (about.includes("decision")) throw no;
      return comment(key, about, body);
    };
    await follower.pass(true);
    expect(lines.join()).toContain("ENG-1 cannot show that job 1 is blocked: too long");
    // The question the tracker refused to file is named, so it is not lost.
    expect(tracker.comments.get("job-1/blocked")).toContain(
      "never filed as a ticket:\n\n- Is it kept at all?\n\n",
    );
    expect(tracker.comments.get("job-1/blocked")).toContain("Once that's sorted out");
  });

  test("closed with its pull request names what an earlier run asked and no ticket holds", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    // A first run asked, and ended before any pull request; the next one opened it.
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "r-1", "p");
    store.step(l, "plan", "done", { decisions: [open] });
    store.release(l, { state: "queued", run: { result: "failed" } });
    finishRun();
    await follower.pass(true);
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    expect(newest().state).toBe("closed");
    const said = [...tracker.comments.entries()].find(([about]) => about.endsWith("/closed"))?.[1];
    expect(said).toContain("never filed as a ticket:\n\n- Is it kept for a day?");
  });

  test("filed, though the tracker refused the comment that goes with it, is not named as filed nowhere", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked", [open]);
    const comment = tracker.comment.bind(tracker);
    tracker.comment = async (key, about, body) => {
      if (about.includes("/decision/")) throw new TrackerError("too long", null, "ticket");
      return comment(key, about, body);
    };
    await follower.pass(true);
    expect([...tracker.filed.keys()]).toEqual([open.question]);
    expect(lines.join()).toContain("is not on the ticket: too long");
    expect(tracker.comments.get(`job-${newest().id}/blocked`)).not.toContain("never filed");
  });

  test("and does not stop the work is filed with the pull request that goes by it", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("full_ci", [open]);
    await follower.pass(true);
    const filed = tracker.filed.get(open.question);
    expect(filed?.body).toContain("**Proposed answer (not yet decided):** Yes");
    expect(filed?.body).toContain("https://forge.example/pulls/1");
    const said = tracker.comments.get(`job-1/decision/${open.question}`);
    expect(said).toContain("ENG-901");
    expect(said).toContain("No one has decided it yet.");
    expect(newest().state).toBe("full_ci");
  });

  test("and was refused at first is linked once it has its ticket", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("full_ci", [open]);
    tracker.fail.decision = new TrackerError("no such person", null, "factory");
    await follower.pass(true);
    const about = `job-1/decision/${open.question}`;
    expect([...tracker.comments.keys()]).toContain(`${about}/refused`);
    expect(tracker.comments.get(about)).toBeUndefined();
    tracker.fail = {};
    store.move(1, "full_ci", "in_review");
    await follower.pass(true);
    expect(tracker.comments.get(about)).toContain("ENG-901");
  });

  test("and did not stop the work is not what a blocked job waits for", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked", [open]);
    await follower.pass(true);
    expect(tracker.filed.size).toBe(1);
    expect(tracker.comments.get("job-1/blocked")).not.toContain("Asked in");
  });

  test("is not asked when the job went on without an answer", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("full_ci", [blocking]);
    await follower.pass(true);
    expect(tracker.filed.size).toBe(0);
  });

  test("is nobody's question when its ticket is gone", async () => {
    await stop(blocking);
    tracker.decision = async () => null as never;
    await follower.pass(true);
    expect(tracker.comments.get("job-1/blocked")).not.toContain("Asked in");
    expect(store.unannounced()).toEqual([]);
  });

  test("and was decided before is for a person to compare", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    const filed = { key: "ENG-5", url: "https://linear.example/ENG-5", closed: true };
    tracker.filed.set(open.question, { ...filed, body: "", decider: "" });
    finishRun("full_ci", [open]);
    await follower.pass(true);
    const said = tracker.comments.get(`job-1/decision/${open.question}`);
    expect(said).toContain("That ticket is already closed");
  });

  test("is asked without the secrets in it", async () => {
    const secret = "the-key-of-this-test-456";
    await stop({ ...blocking, question: `Is ${secret} kept?` });
    // The store takes out what it knows; this one came to be a secret later.
    keepSecret(secret);
    await follower.pass(true);
    expect([...tracker.filed.keys()]).toEqual(["Is [REDACTED] kept?"]);
  });
});

describe("a question of a run", () => {
  test("asked again by a later job is a ticket of its own, which is watched", async () => {
    const asked: Decision = {
      ...{ question: "Is it kept?", options: ["Yes", "No"], kind: "product", blocking: true },
      ...{ found: "Nothing says.", docsSearched: [{ path: "docs/a.md" }], sources: [] },
    };
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked", [asked]);
    await follower.pass(true);
    const [first] = store.openAsks();
    tracker.answer(first?.key as string, "Yes.");
    await follower.pass(true);
    clock += HOUR;
    await follower.pass(true);
    finishRun("blocked", [asked]);
    await follower.pass(true);
    const open = store.openAsks();
    expect(open).toHaveLength(1);
    expect(open[0]?.key).not.toBe(first?.key);
  });

  test("that was asked and closed before is watched all the same, and its answer goes on", async () => {
    const asked: Decision = {
      ...{ question: "Is it kept?", options: ["Yes", "No"], kind: "product", blocking: true },
      ...{ found: "Nothing says.", docsSearched: [{ path: "docs/a.md" }], sources: [] },
    };
    tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked", [asked]);
    // Filed before a crash kept that it was, and answered there meanwhile, long before now.
    const filed = await tracker.decision("ENG-1", {
      ...{ question: "Is it kept?", body: "", decider: "d1" },
      about: "job-1/decision/Is it kept?",
    });
    tracker.answer(filed.key, "Yes, kept.");
    clock += 24 * HOUR;
    await follower.pass(true);
    await follower.pass(true);
    expect(store.openAsks()).toEqual([]);
    expect((tracker.tickets.get("ENG-1") as Ticket).description).toContain("> Yes, kept.");
  });
});

describe("a ticket", () => {
  test("that is ready gets a job, from a webhook or from the poll", async () => {
    tracker.add("ENG-1");
    tracker.add("ENG-2");
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest()).toMatchObject({ state: "queued", target: "app", class: "backend" });
    expect(store.newest("ENG-2")).toBeNull();
    expect(store.inbox()).toEqual([]);
    await follower.pass(true);
    expect(newest("ENG-2").state).toBe("queued");
    await follower.pass(true);
    expect(store.open().length).toBe(2);
  });

  test("with agent:stop ends its job, takes its labels and the stop off, and says why", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    expect(newest().state).toBe("queued");
    t.labels.push("agent:stop");
    await follower.pass(true);
    expect(newest()).toMatchObject({
      state: "closed",
      reason: "a person added the `agent:stop` label",
    });
    expect(t.labels.filter((l) => l.startsWith("agent:"))).toEqual([]);
    expect(tracker.comments.get("job-1/stopped")).toBe(
      "The agent stopped working on this ticket, as `agent:stop` asked. Nothing more is done here until someone adds the `agent:ready` label.",
    );
  });

  test("stopped a second time says so a second time, and stops nothing it stopped before", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    t.labels.push("agent:stop");
    await follower.pass(true);
    const id = newest().id;
    t.labels.push("agent:ready", "agent:stop");
    await follower.pass(true);
    expect(newest().id).toBe(id);
    expect(t.labels.filter((l) => l.startsWith("agent:"))).toEqual([]);
    expect([...tracker.comments.keys()]).toEqual([`job-${id}/stopped`, `job-${id}/stop-idle-2`]);
  });

  test("with agent:stop and agent:ready together starts nothing, and both come off", async () => {
    const t = tracker.add("ENG-1", { labels: ["agent:ready", "agent:stop", "bug"] });
    await follower.pass(true);
    expect(store.newest("ENG-1")).toBeNull();
    expect(t.labels).toEqual(["bug"]);
    expect(tracker.comments.get("job-0/stop-idle")).toBe(
      "`agent:stop` was added, and no agent was working on this ticket, so the factory's labels came off. Nothing more is done here until someone adds the `agent:ready` label.",
    );
    expect(tracker.comments.has("job-0/stopped")).toBe(false);
  });

  test("with agent:stop while its run goes on ends the run, so the worker's next write is refused", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "r-1", "p");
    t.labels.push("agent:stop");
    await follower.pass(true);
    expect(newest().state).toBe("closed");
    expect(newest().reason).toStartWith("a person added the `agent:stop` label; run ");
    expect(() => store.step(l, "plan", "done", {})).toThrow();
    expect(tracker.comments.get(`job-${l.job.id}/stopped`)).toBe(
      "The agent stopped working on this ticket, as `agent:stop` asked. A pull request its run had begun to open stays open too. Nothing more is done here until someone adds the `agent:ready` label.",
    );
  });

  test("with agent:stop while blocked ends the job, keeps its pull request, and a merge of it is still the work done", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked");
    const pull = newest().pull as number;
    t.labels.push("agent:stop");
    await follower.pass(true);
    expect(newest()).toMatchObject({
      state: "closed",
      reason: "a person added the `agent:stop` label",
    });
    expect(tracker.comments.get(`job-${newest().id}/stopped`)).toBe(
      `The agent stopped working on this ticket, as \`agent:stop\` asked. Its pull request (${pull}) stays open. Nothing more is done here until someone adds the \`agent:ready\` label.`,
    );
    expect(t.labels.filter((l) => l.startsWith("agent:"))).toEqual([]);
    // Days on, with the ticket open, the pull request stays.
    clock += 3 * 24 * 60 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    Object.assign(forge.pulls.find((p) => p.number === pull) as object, {
      open: false,
      merged: true,
    });
    await follower.pass(true);
    expect(newest().state).toBe("done");
  });

  test("with agent:stop, and its ticket closed later, has its pull request taken back a day on", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked");
    const pull = newest().pull as number;
    t.labels.push("agent:stop");
    await follower.pass(true);
    clock += 3 * 24 * 60 * MIN;
    await follower.pass(true);
    t.closed = true;
    clock += 16 * MIN;
    await follower.pass(true);
    // Its next look finds the ticket closed, and its day begins then.
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([{ number: pull, why: "the ticket was closed" }]);
  });

  test("with agent:stop says so on the next pass when a tracker write was refused, and once", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    t.labels.push("agent:stop");
    tracker.fail.label = new TrackerError("rate limited", { afterMs: 1 });
    await follower.pass(true);
    expect(newest().state).toBe("closed");
    expect(tracker.comments.size).toBe(0);
    delete tracker.fail.label;
    await follower.pass(true);
    await follower.pass(true);
    expect([...tracker.comments.keys()]).toEqual([`job-${newest().id}/stopped`]);
    expect(t.labels.filter((l) => l.startsWith("agent:"))).toEqual([]);
  });

  test("with agent:stop that cannot be taken off says so once, and asks for it to be taken off by hand", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    t.labels.push("agent:stop");
    tracker.fail.unstop = new TrackerError("no such label", null, "ticket");
    await follower.pass(true);
    await follower.pass(true);
    expect(tracker.comments.get(`job-${newest().id}/unstop-refused`)).toBe(
      "The factory couldn't take `agent:stop` off this ticket: no such label. Take it off by hand before adding `agent:ready`, or the agent stops again at once.",
    );
    const said = "ENG-1: agent:stop: could not be taken off: no such label";
    expect(lines.filter((l) => l === said)).toEqual([said]);
    expect(store.inbox()).toEqual([]);
  });

  test("with agent:stop whose comment the tracker refuses for good still takes the stop off", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    t.labels.push("agent:stop");
    tracker.fail.comment = new TrackerError("comments are off", null, "ticket");
    await follower.pass(true);
    expect(t.labels.filter((l) => l.startsWith("agent:"))).toEqual([]);
    expect(lines).toContain(
      "ENG-1: the stop: the tracker refused a comment about it: comments are off",
    );
  });

  test("closed with agent:stop on it has the stop taken off, and is closed as a closed one is", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    t.labels.push("agent:stop");
    t.closed = true;
    await follower.pass(true);
    expect(t.labels).not.toContain("agent:stop");
    expect(newest()).toMatchObject({ state: "closed", reason: "the ticket was closed" });
    // Not read again for it: the next poll does not list it.
    tracker.calls.length = 0;
    await follower.pass(true);
    expect(tracker.calls.filter((c) => c.startsWith("unstop"))).toEqual([]);
  });

  test("with agent:stop, and its ticket closed just before a look, still has a day before its pull request is taken back", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked");
    const pull = newest().pull as number;
    t.labels.push("agent:stop");
    await follower.pass(true);
    // Closed ten minutes before the day since the stop is out, when the job is looked at again.
    clock += 24 * 60 * MIN - 10 * MIN;
    t.closed = true;
    clock += 11 * MIN;
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    clock += 24 * 60 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([{ number: pull, why: "the ticket was closed" }]);
  });

  test("with agent:stop after its merge has nothing taken back, and is not made done again", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked");
    const id = newest().id;
    // Merged, then a recheck on staging stopped it.
    expect(store.move(id, "blocked", "done")).toBe("moved");
    expect(store.move(id, "done", "blocked", "the recheck on staging failed")).toBe("moved");
    t.labels.push("agent:stop");
    await follower.pass(true);
    expect(newest().state).toBe("closed");
    t.closed = true;
    for (const _ of [1, 2, 3]) {
      clock += 24 * 60 * MIN;
      await follower.pass(true);
    }
    expect(forge.withdrawn).toEqual([]);
    expect(newest().state).toBe("closed");
  });

  test("that is made ready with an old label still on it keeps only the new one", async () => {
    const t = tracker.add("ENG-1", { labels: ["agent:blocked", "bug", "agent:ready"] });
    await follower.pass(true);
    expect(t.labels).toEqual(["bug", "agent:ready"]);
  });

  test("without the label, closed, gone or unknown gets none", async () => {
    tracker.add("ENG-1", { labels: [] });
    tracker.add("ENG-2", { closed: true });
    tracker.add("ENG-3", { gone: true });
    for (const n of [1, 2, 3, 4]) hear("ticket", `ENG-${n}`);
    await follower.pass(true);
    expect(store.open()).toEqual([]);
    expect(store.inbox()).toEqual([]);
    expect(store.pauses()).toEqual([]);
  });

  test("that does not say enough is told every gap once, and can be made ready again", async () => {
    tracker.add("ENG-1", { description: READY_TEXT.replace("apps/api", "apps/web") });
    await follower.pass(true);
    expect(newest().state).toBe("needs_spec");
    expect(tracker.tickets.get("ENG-1")).toMatchObject({
      labels: ["agent:needs-spec"],
      state: "Todo",
    });
    expect(tracker.comments.get("job-1/needs-spec")).toContain("do not work in `apps/web` yet");
    tracker.add("ENG-1");
    await follower.pass(true);
    // It may be the label from before, which the tracker still shows for a moment.
    expect(newest().id).toBe(1);
    clock += MIN;
    await follower.pass(true);
    expect(newest()).toMatchObject({ id: 2, state: "queued" });
  });

  test("that comes after others starts once they are all done, and says so once", async () => {
    const t = tracker.add("ENG-1", {
      before: [
        { key: "ENG-2", is: "open" },
        { key: "ENG-3", is: "done" },
      ],
    });
    await follower.pass(true);
    await follower.pass(true);
    expect(store.newest("ENG-1")).toBeNull();
    expect([...tracker.comments]).toEqual([
      [
        "waits/ENG-2",
        expect.stringContaining("blocked by ENG-2. An agent will start on it once that"),
      ],
    ]);
    expect(tracker.calls.filter((c) => c.startsWith("comment"))).toHaveLength(1);
    expect(t.labels).toEqual(["agent:ready"]);
    t.before = [{ key: "ENG-2", is: "done" }];
    await follower.pass(true);
    expect(newest().state).toBe("queued");
  });

  test("that comes after several is told so once, in whatever order they are read", async () => {
    const t = tracker.add("ENG-1", {
      before: [
        { key: "ENG-3", is: "open" },
        { key: "ENG-2", is: "open" },
      ],
    });
    await follower.pass(true);
    t.before.reverse();
    await follower.pass(true);
    expect([...tracker.comments.keys()]).toEqual(["waits/ENG-2, ENG-3"]);
    expect(tracker.comments.get("waits/ENG-2, ENG-3")).toContain("once those are done");
  });

  test("that comes after others hears at once what else lacks", async () => {
    tracker.add("ENG-1", { description: "nothing", before: [{ key: "ENG-2", is: "open" }] });
    await follower.pass(true);
    expect(newest().state).toBe("needs_spec");
    expect(tracker.comments.has("waits/ENG-2")).toBe(false);
  });

  test("that comes after work which will not come goes back to its people", async () => {
    tracker.add("ENG-1", { before: [{ key: "ENG-2", is: "dropped" }] });
    await follower.pass(true);
    expect(newest().state).toBe("needs_spec");
    expect(tracker.comments.get("job-1/needs-spec")).toContain("ENG-2 blocks this ticket but was");
  });

  test("is not judged by the label its last job ended with, until that is taken off", async () => {
    tracker.add("ENG-1", { description: "nothing" });
    tracker.fail.label = new TrackerError("down", { afterMs: 1 });
    await follower.pass(true);
    clock += 10 * MIN;
    hear("ticket", "ENG-1");
    await follower.pass(true);
    expect(newest().id).toBe(1);
    expect(store.inbox().length).toBe(1);
    tracker.fail = {};
    await follower.pass(true);
    expect(tracker.tickets.get("ENG-1")?.labels).toEqual(["agent:needs-spec"]);
  });

  test("whose label is taken off while it waits loses its job, but not at once", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    t.labels = [];
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest().state).toBe("queued");
    expect(store.inbox().length).toBe(1);
    clock += MIN;
    await follower.pass(false);
    expect(newest()).toMatchObject({ state: "closed", reason: "agent:ready was taken off" });
    expect(store.inbox()).toEqual([]);
    expect(tracker.tickets.get("ENG-1")?.labels).toEqual([]);
  });

  test("whose telling came late still has its moment to show the label", async () => {
    tracker.add("ENG-1", { description: "nothing" });
    tracker.fail.label = new TrackerError("down", { afterMs: 1 });
    await follower.pass(true);
    clock += 10 * MIN;
    tracker.fail = {};
    await follower.pass(true);
    // The tracker still shows the label from before.
    tracker.add("ENG-1", { description: "nothing" });
    clock += MIN - 1;
    await follower.pass(true);
    expect(newest().id).toBe(1);
    clock += 1;
    await follower.pass(true);
    expect(newest().id).toBe(2);
  });

  test("of another team that the factory never took gets no job, from a webhook or the poll", async () => {
    tracker.add("OPS-3");
    hear("ticket", "OPS-3");
    await follower.pass(false);
    expect(store.newest("OPS-3")).toBeNull();
    expect(store.inbox()).toEqual([]);
  });

  test("that moves to another team keeps its job", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    // The tracker finds it by both.
    t.key = "OPS-7";
    tracker.tickets.set("OPS-7", t);
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(store.inbox()).toEqual([]);
    await follower.pass(true);
    expect(store.open()).toMatchObject([{ id: 1, ticket: "OPS-7", state: "queued" }]);
  });

  test("whose label a person takes off before it was told does not get it back", async () => {
    const t = tracker.add("ENG-1");
    tracker.fail.label = new TrackerError("down", { afterMs: 1 });
    await follower.pass(true);
    t.labels = [];
    tracker.fail = {};
    await follower.pass(false);
    expect(t.labels).toEqual([]);
    expect(store.unannounced()).toEqual([]);
  });

  test("keeps its job when the label goes because work has begun", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: 99 * MIN, limit: 9 });
    await follower.pass(true);
    expect(tracker.tickets.get("ENG-1")).toMatchObject({
      labels: ["agent:active"],
      state: "In Progress",
    });
    clock += 5 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("running");
  });

  test.each([
    ["closed", { closed: true }, "the ticket was closed"],
    ["deleted", null, "the ticket is gone"],
  ])("that is %s ends its job, also under a worker", async (_, over, why) => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (over) Object.assign(t, over);
    else tracker.tickets.clear();
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest()).toMatchObject({ state: "closed", reason: why });
    // Who did that knows it.
    expect(tracker.comments.size).toBe(0);
  });

  test.each([
    ["closed", { closed: true }, "the ticket was closed"],
    ["deleted", null, "the ticket is gone"],
  ])("that is %s takes its open pull request back, with its branch", async (_, over, why) => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const pull = newest().pull as number;
    const branch = forge.pulls.find((p) => p.number === pull)?.branch as string;
    forge.branches.set(branch, "abc");
    if (over) Object.assign(t, over);
    else tracker.tickets.clear();
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest()).toMatchObject({ state: "closed", reason: why });
    // A person who opens the ticket again within a day goes on in its pull request.
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([{ number: pull, why }]);
    expect(forge.pulls.find((p) => p.number === pull)?.open).toBe(false);
    expect(forge.branches.has(branch)).toBe(false);
    // Once: a later pass, past when the ticket is read again, takes nothing back again.
    clock += 16 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toHaveLength(1);
  });

  test("stopped for a person, and its ticket closed, ends its job, and its pull request is taken back a day on", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun("blocked");
    expect(newest().state).toBe("blocked");
    const pull = newest().pull as number;
    // Still open, however long: a person may go on with it, so nothing is closed or taken back.
    clock += 10 * 24 * 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(forge.withdrawn).toEqual([]);
    t.closed = true;
    clock += 16 * MIN;
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "closed", reason: "the ticket was closed" });
    expect(forge.withdrawn).toEqual([]);
    // Opened again later, it would not read as waiting for a person.
    await follower.pass(true);
    expect(t.labels).not.toContain("agent:blocked");
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([{ number: pull, why: "the ticket was closed" }]);
  });

  test("closed and opened again within the day keeps its pull request, with or without agent:ready", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const pull = newest().pull as number;
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest()).toMatchObject({ state: "closed", reason: "the ticket was closed" });
    // Opened again: its person goes on in the pull request by hand.
    t.closed = false;
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    clock += 24 * 60 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    expect(forge.pulls.find((p) => p.number === pull)?.open).toBe(true);
  });

  test("closed before its pull request was recorded takes back an open one on its ticket's branch, and guesses no branch", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const pull = newest().pull as number;
    db.run("UPDATE jobs SET pull = NULL WHERE id = ?", [newest().id]);
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([{ number: pull, why: "the ticket was closed" }]);
  });

  test("merged before it could be taken back is done", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const pr = forge.pulls.find((p) => p.number === newest().pull) as {
      merged: boolean;
      open: boolean;
    };
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    // The merge watch saw it closed 12 hours before the take-back; a person merged it since.
    clock += 12 * 60 * MIN;
    Object.assign(pr, { open: false });
    await follower.pass(true);
    expect(newest().state).toBe("closed");
    Object.assign(pr, { merged: true });
    clock += 12 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(newest().state).toBe("done");
    expect(forge.withdrawn).toEqual([]);
  });

  test("closed again days after it was opened again has its own day before it is taken back", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    // Opened again by hand, without agent:ready: no new job, its person works in the pull request.
    t.closed = false;
    t.labels = [];
    clock += 2 * 24 * 60 * MIN;
    await follower.pass(true);
    t.closed = true;
    clock += 16 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    clock += 24 * 60 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toHaveLength(1);
  });

  test("whose take-back fails for a whole day is said on the ticket, as one refused", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    clock += 24 * 60 * MIN + MIN;
    forge.fail.withdraw = new ForgeError("PR 1 is closed, but its history does not say so", {
      afterMs: MIN,
    });
    await follower.pass(true);
    expect(store.events(newest().id).some((e) => e.step === "effect:taken-back")).toBe(false);
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    const taken = store.events(newest().id).filter((e) => e.step === "effect:taken-back");
    expect(taken.map((e) => e.status)).toEqual(["failed"]);
    expect([...tracker.comments.values()].join()).toContain("its history does not say so");
  });

  test("whose comment the forge will not take is taken back, and that is said on the ticket", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    forge.unsaid = true;
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toHaveLength(1);
    expect([...tracker.comments.values()].join()).toContain("the forge did not take it");
  });

  test("with a branch and no pull request open leaves the branch, and says so for a person", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const pr = forge.pulls.find((p) => p.number === newest().pull) as {
      open: boolean;
      branch: string;
    };
    forge.branches.set(pr.branch, "abc");
    Object.assign(pr, { open: false });
    db.run("UPDATE jobs SET pull = NULL WHERE id = ?", [newest().id]);
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    expect(forge.branches.has(pr.branch)).toBe(true);
    expect([...tracker.comments.values()].join()).toContain("which has no pull request open");
  });

  test("whose pull request is gone from the forge says what is left, and claims no branch gone", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const branch = forge.pulls.find((p) => p.number === newest().pull)?.branch as string;
    forge.branches.set(branch, "abc");
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    forge.pulls = [];
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    const taken = store.events(newest().id).find((e) => e.step === "effect:taken-back");
    expect(String(taken?.data?.did)).toContain("is gone from the forge");
    expect(String(taken?.data?.did)).not.toContain("its branch with it");
    expect([...tracker.comments.values()].join()).toContain("which has no pull request open");
  });

  test("whose agent:ready a person swaps for agent:needs-spec keeps that label when its job closes", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    expect(newest().state).toBe("queued");
    t.labels = ["agent:needs-spec"];
    clock += 2 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("closed");
    await follower.pass(true);
    expect(t.labels).toContain("agent:needs-spec");
  });

  test("that is closed while its pull request was merged meanwhile is done, and nothing is taken back", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    const pr = forge.pulls.find((p) => p.number === newest().pull) as {
      merged: boolean;
      open: boolean;
    };
    Object.assign(pr, { merged: true, open: false });
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(forge.withdrawn).toEqual([]);
    expect(newest().state).not.toBe("closed");
  });

  test("whose pull request cannot be taken back now is taken back by a later pass", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest()).toMatchObject({ state: "closed", reason: "the ticket was closed" });
    clock += 24 * 60 * MIN + MIN;
    forge.fail.withdraw = new ForgeError("forge down", { afterMs: MIN });
    await follower.pass(true);
    expect(forge.withdrawn).toEqual([]);
    expect(store.events(newest().id).some((e) => e.step === "effect:taken-back")).toBe(false);
    delete forge.fail.withdraw;
    clock += 16 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toHaveLength(1);
  });

  test("whose take-back the factory's own access refuses is the forge's trouble, tried again, not a person's", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    clock += 24 * 60 * MIN + MIN;
    forge.fail.withdraw = new ForgeError("token refused", null, 401, true);
    await follower.pass(true);
    expect(store.events(newest().id).some((e) => e.step === "effect:taken-back")).toBe(false);
    delete forge.fail.withdraw;
    clock += 16 * MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toHaveLength(1);
  });

  test("whose pull request the forge refuses to take back is left for a person, once, and said so", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    finishRun();
    t.closed = true;
    hear("ticket", "ENG-1");
    await follower.pass(false);
    clock += 24 * 60 * MIN + MIN;
    forge.fail.withdraw = new ForgeError("PR 1 is on main, which is not the factory's", null);
    await follower.pass(true);
    clock += 16 * MIN;
    await follower.pass(true);
    expect(lines.filter((l) => l.includes("needs a person")).length).toBe(1);
    const said = [...tracker.comments.values()].join();
    expect(said).toContain("the factory tried to close pull request");
    expect(said).toContain("It tries again once a day.");
    const taken = store.events(newest().id).filter((e) => e.step === "effect:taken-back");
    expect(taken.map((e) => e.status)).toEqual(["failed"]);
    // A day on, it is tried again, and then taken back.
    delete forge.fail.withdraw;
    clock += 24 * 60 * MIN + MIN;
    await follower.pass(true);
    expect(forge.withdrawn).toHaveLength(1);
  });

  test("that is closed lets go of it, so that it does not start by itself when opened again", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    await follower.pass(true);
    expect(t.labels).toEqual(["agent:active"]);
    t.closed = true;
    await follower.pass(true);
    expect(t.labels).toEqual([]);
    t.closed = false;
    clock += 5 * MIN;
    await follower.pass(true);
    expect(store.open()).toEqual([]);
  });

  test("that a person made ready again before it was let go stays ready", async () => {
    const t = tracker.add("ENG-1");
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    await follower.pass(true);
    store.close(1, "the ticket was closed");
    t.labels.push("agent:ready");
    await follower.pass(true);
    expect(t.labels).toContain("agent:ready");
    clock += 2 * MIN;
    await follower.pass(true);
    expect(newest()).toMatchObject({ id: 2, state: "queued" });
  });

  describe("that the state file is older than", () => {
    test("gets a job, for it says that it has one", async () => {
      const t = tracker.add("ENG-1", { labels: ["agent:active"], state: "In Progress" });
      await follower.pass(true);
      expect(newest()).toMatchObject({ id: 1, state: "queued" });
      // It is not shown as one that waits for the first time.
      expect(t.labels).toEqual(["agent:active"]);
      clock += 5 * MIN;
      await follower.pass(true);
      expect(store.open()).toMatchObject([{ id: 1, state: "queued" }]);
    });

    test("keeps the job that waits there, though its label has changed", async () => {
      const t = tracker.add("ENG-1");
      await follower.pass(true);
      t.labels = ["agent:active"];
      t.state = "In Review";
      clock += 5 * MIN;
      await follower.pass(true);
      expect(store.open()).toMatchObject([{ id: 1, state: "queued" }]);
    });

    test("is not taken again for a label that is only not off yet", async () => {
      await inCi();
      store.move(1, "full_ci", "done");
      tracker.fail.label = new TrackerError("down", { afterMs: 1 });
      await follower.pass(true);
      clock += 5 * MIN;
      await follower.pass(true);
      tracker.fail = {};
      await follower.pass(true);
      expect(tracker.tickets.get("ENG-1")?.labels).toEqual([]);
      clock += 5 * MIN;
      await follower.pass(true);
      expect(store.open()).toEqual([]);
      expect(newest().id).toBe(1);
    });
  });

  test("that a merge closed is done, not given up", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    Object.assign(tracker.tickets.get("ENG-1") as object, { closed: true, state: "Done" });
    hear("ticket", "ENG-1");
    await follower.pass(false);
    expect(newest().state).toBe("done");
  });

  test("that does not hold on staging is open again, and one that a person closed stays so", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    hear("pull", "app#1");
    await follower.pass(false);
    expect(tracker.tickets.get("ENG-1")).toMatchObject({ state: "Done", labels: [] });
    store.endRecheck(newest().id, "failed", "criterion 1 fails");
    await follower.pass(false);
    const t = tracker.tickets.get("ENG-1");
    expect(t).toMatchObject({ state: "In Progress", labels: ["agent:blocked"] });
    expect([...tracker.comments.values()].join()).toContain(
      "This ticket was reopened, and the agent needs a person before it can go on. Here's what happened:\n\ncriterion 1 fails",
    );

    tracker.add("ENG-2");
    await follower.pass(true);
    finishRun("blocked");
    Object.assign(tracker.tickets.get("ENG-2") as object, { state: "Done" });
    await follower.pass(false);
    expect(tracker.tickets.get("ENG-2")?.state).toBe("Done");
  });

  test("of a job that a retry put back in the queue shows so", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    await follower.pass(true);
    store.startRun(l, "r-1", "p");
    store.release(l, { state: "queued", run: { result: "failed" } });
    await follower.pass(true);
    expect(tracker.tickets.get("ENG-1")?.labels).toEqual(["agent:ready"]);
    clock += 2 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("queued");
  });
});

describe("a ticket that was told nothing of its job so far", () => {
  test.each([
    ["in_review", "In Review", ["agent:active"]],
    ["done", "Done", []],
    ["blocked", "In Progress", ["agent:blocked"]],
    ["closed", "Todo", []],
  ] as const)("shows that it is %s", async (state, shown, labels) => {
    const t = tracker.add("ENG-1");
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    finishRun();
    if (state === "closed") Object.assign(forge.pulls[0] as object, { open: false });
    if (state === "closed") await follower.pass(true);
    else {
      store.move(1, "full_ci", state, "x");
      await follower.pass(false);
    }
    expect(newest().state).toBe(state);
    expect(t).toMatchObject({ state: shown, labels: [...labels] });
  });
});

describe("a pull request", () => {
  test("goes to review only once its tests ran and every check is green", async () => {
    await inCi();
    expect(tracker.tickets.get("ENG-1")?.state).toBe("In Progress");
    forge.addRun("running");
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    forge.green();
    hear("ci", `app@${MAIN}`);
    await follower.pass(false);
    expect(newest().state).toBe("in_review");
    expect(store.inbox()).toEqual([]);
    expect(tracker.tickets.get("ENG-1")?.state).toBe("In Review");
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    await follower.pass(true);
    expect(newest().state).toBe("done");
    expect(tracker.tickets.get("ENG-1")?.state).toBe("Done");
  });

  test("merged while its job is blocked has the job done and the ticket Done", async () => {
    await inCi();
    store.move(newest().id, newest().state, "blocked", "the red is not this change's");
    await follower.pass(true);
    expect(tracker.tickets.get("ENG-1")).toMatchObject({ labels: ["agent:blocked"] });
    // Not merged yet: it stays blocked.
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    const stopped = `job-${newest().id}/blocked`;
    expect(tracker.comments.has(stopped)).toBe(true);
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    await follower.pass(true);
    expect(newest().state).toBe("done");
    expect(tracker.tickets.get("ENG-1")).toMatchObject({ state: "Done", labels: [] });
    // Its own stop comment, which asked a person to step in, is folded away with it.
    await follower.pass(true);
    expect(tracker.resolved.has(stopped)).toBe(true);
  });

  test("merged while blocked, then stopped by a recheck on staging, says so under a comment of its own", async () => {
    await inCi();
    store.move(newest().id, newest().state, "blocked", "the red is not this change's");
    await follower.pass(true);
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    await follower.pass(true);
    await follower.pass(true);
    expect(tracker.resolved.has(`job-${newest().id}/blocked`)).toBe(true);
    store.endRecheck(newest().id, "failed", "criterion 1 fails");
    await follower.pass(false);
    expect(tracker.tickets.get("ENG-1")).toMatchObject({ labels: ["agent:blocked"] });
    expect(tracker.comments.get(`job-${newest().id}/blocked-2`)).toContain("criterion 1 fails");
  });

  test("merged months after its job stopped for a spec is still found", async () => {
    await inCi();
    store.move(newest().id, newest().state, "needs_spec", "x");
    clock += 90 * 24 * 60 * MIN;
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    await follower.pass(true);
    expect(newest().state).toBe("done");
  });

  test("closed unmerged while its job is blocked is looked at again a day later, and merged then is done", async () => {
    await inCi();
    store.move(newest().id, newest().state, "blocked", "x");
    Object.assign(forge.pulls[0] as object, { open: false, merged: false });
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    // Opened again and merged within the day: not asked about until the day is over.
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    clock += 24 * 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("done");
  });

  test("gone from the forge while its job is blocked ends the job, as an open one's would", async () => {
    await inCi();
    store.move(newest().id, newest().state, "blocked", "x");
    forge.pulls = [];
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "closed", reason: PULL_GONE });
  });

  test("with green checks and only a draft's tests is not taken for tested", async () => {
    await inCi();
    forge.green();
    forge.ci = [];
    forge.addRun("success", true);
    forge.addRun(null);
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += 5 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain(
      "No CI run with test jobs started for bbbbbbbbbb within 5 minutes.",
    );
    expect(tracker.comments.get("job-1/blocked")).toContain("https://forge.example/pulls/1");
    expect(tracker.tickets.get("ENG-1")).toMatchObject({
      labels: ["agent:blocked"],
      state: "In Progress",
    });
  });

  test.each(["skipped", "cancelled", "failure"])(
    "with every check green and its tests all %s is not taken for tested",
    async (status) => {
      await inCi();
      forge.green();
      forge.ci = [];
      forge.addRun(status);
      await follower.pass(true);
      expect(newest().state).toBe("blocked");
      expect(newest().reason).toContain(`but none of the test jobs did: ${status}, ${status}.`);
    },
  );

  test("with every check green waits for tests that are still running", async () => {
    await inCi();
    forge.green();
    forge.ci = [];
    forge.addRun("running");
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().reason).toContain("Still waiting on: the test jobs.");
  });

  test("is judged by its own newest commit", async () => {
    await inCi();
    forge.green();
    await follower.pass(true);
    const [pull] = forge.pulls;
    for (const call of ["checks", "runs"])
      expect(forge.calls.some((c) => c.startsWith(`${call} ${pull?.head}`))).toBe(true);
  });

  test("gives a commit that a person pushes late its own time to start CI", async () => {
    await inCi();
    clock += 4 * MIN;
    Object.assign(forge.pulls[0] as object, { head: "c".repeat(40) });
    await follower.pass(true);
    clock += 4 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += MIN;
    await follower.pass(true);
    expect(newest().reason).toContain("No CI run with test jobs started for cccccccccc");
  });

  test("with a check that never speaks is given up after a while, red or not", async () => {
    await inCi();
    forge.addRun("success");
    clock += 59 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += MIN;
    forge.red(["Build"]);
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "follow_up", reason: "CI failed: Gate (failure)" });
    finishRun();
    forge.said = { state: "waiting", failed: [], waiting: ["Build", "Gate"] };
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("after 60 minutes. Still waiting on: Build, Gate.");
  });

  test("that is gone from the forge ends its job, and so does closing its ticket then", async () => {
    await inCi();
    forge.pulls = [];
    await follower.pass(true);
    expect(newest().state).toBe("closed");
    expect(tracker.comments.get("job-1/closed")).toContain("is not on the forge any more");
    expect(store.pauses()).toEqual([]);

    tracker.add("ENG-2");
    await follower.pass(true);
    finishRun();
    forge.pulls = [];
    Object.assign(tracker.tickets.get("ENG-2") as object, { closed: true });
    hear("ticket", "ENG-2");
    await follower.pass(false);
    expect(newest("ENG-2")).toMatchObject({ state: "closed", reason: "the ticket was closed" });
  });

  test("that is red gets two fixes, then a person", async () => {
    await inCi();
    forge.red(["Build"]);
    await follower.pass(true);
    // A check is still to speak, and the fix should know all of it.
    expect(newest().state).toBe("full_ci");
    for (const _ of [1, 2]) {
      forge.red();
      await follower.pass(true);
      expect(newest()).toMatchObject({
        state: "follow_up",
        reason: "CI failed: Gate (failure)",
      });
      finishRun();
    }
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("The agent has tried to fix it 2 times.");
  });

  test("that is red by its code is fixed by what its log says", async () => {
    await inCi();
    forge.redRun("Build|failure", "Deploy|failure|never");
    forge.logs.Build = exited("Expected: 1");
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "follow_up", reason: "CI failed: Build" });
    expect(store.brief(1)).toBe(
      "CI failed: Build\n\nThe job Build failed. The end of its log:\n\nExpected: 1",
    );
    expect(forge.reruns).toEqual([]);
  });

  // A quick check that fails at once is not left waiting behind the slow jobs.
  test("that is red by its code while other checks still run is fixed at once", async () => {
    await inCi();
    forge.redRun("Build|failure", "E2E|running");
    forge.logs.Build = exited("Expected: 1");
    forge.said.waiting = ["E2E"];
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "follow_up", reason: "CI failed: Build" });
  });

  test("that is red by its machines while other checks still run waits for them", async () => {
    await inCi();
    forge.redRun("Build|failure", "E2E|running");
    forge.logs.Build = "its runner died";
    forge.said.waiting = ["E2E"];
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    expect([forge.reruns, forge.reopened]).toEqual([[], []]);
  });

  test("that is red by its machines runs once more, and then is a person's", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    await follower.pass(true);
    await follower.pass(true);
    // Its checks are still the red ones, and its jobs wait.
    expect(forge.reruns).toEqual([1]);
    expect(newest()).toMatchObject({ state: "full_ci", runs: 1 });
    expect(lines).toContain("ENG-1: CI run 1 is started anew: Build: its log breaks off");
    Object.assign(forge.ci[0] as object, { jobs: ["Build|failure"] });
    await follower.pass(true);
    expect(forge.reruns).toEqual([1]);
    expect(newest().state).toBe("blocked");
    const said = tracker.comments.get("job-1/blocked");
    expect(said).toContain(
      "CI failed again for a reason that isn't caused by the change: Build: its log breaks off.",
    );
    expect(said).toContain("[Build](https://forge.example/jobs/100)");
  });

  // 2026-12-19: the forge refused the bot a rerun, and the ticket sat without a word.
  test("that the forge refuses a rerun is started anew by a close and a reopen", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    forge.fail.rerun = new ForgeError("403 user should have a permission to write", null, 403);
    await follower.pass(true);
    expect(forge.reruns).toEqual([]);
    expect(forge.reopened).toEqual([1]);
    expect(newest()).toMatchObject({ state: "full_ci", runs: 1 });
    expect(lines).toContain(
      "ENG-1: CI run 1 is started anew, by a close and a reopen: Build: its log breaks off",
    );
    // Once: the next poll does not open it again.
    await follower.pass(true);
    expect(forge.reopened).toEqual([1]);
  });

  test("whose rerun the forge refuses for another reason than the account is not closed and opened", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    forge.fail.rerun = new ForgeError("422 the run has not ended", null, 422);
    await follower.pass(true);
    expect(forge.reopened).toEqual([]);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("it couldn't be restarted: 422 the run has not ended");
  });

  test("is closed and opened once for a commit: a second failure by the machines is a person's", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    forge.fail.rerun = new ForgeError("403 no", null, 403);
    await follower.pass(true);
    expect(forge.reopened).toEqual([1]);
    // The reopen's own run fails by its machines too, with a number of its own.
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    await follower.pass(true);
    expect(forge.reopened).toEqual([1]);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("started anew by a reopen once already");
  });

  test("closed by a person is not opened again by an old record of the factory's own close", async () => {
    await inCi();
    // A reopen of an earlier commit began and never ended.
    store.effect(newest().id, "ci-reopen", "started", { commit: "a".repeat(40), pull: 1 });
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    expect(forge.pulls[0]?.open).toBe(false);
    expect(newest().state).toBe("closed");
  });

  test("that the factory closed and may not open again ends, and is not tried every poll", async () => {
    await inCi();
    const pr = forge.pulls[0] as { head: string; open: boolean };
    store.effect(newest().id, "ci-reopen", "started", { commit: pr.head, pull: 1 });
    pr.open = false;
    forge.fail.reopen = new ForgeError("403 no", null, 403, true);
    hear("pull", "app#1");
    await follower.pass(false);
    expect(newest().state).toBe("closed");
  });

  test("red from a run of an older commit, behind its branch, has main merged in once, then stops and says why", async () => {
    await inCi();
    // The forge's pull request is behind its branch: the red is an older commit's run.
    forge.ci = [];
    forge.red([], 5872);
    await follower.pass(true);
    expect(forge.updated).toEqual([1]);
    expect(newest().state).toBe("full_ci");
    expect(lines.join("\n")).toContain("main merged in");
    await follower.pass(true);
    expect(forge.updated).toEqual([1]);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("CI ran on an older commit, not on the branch's latest one");
  });

  test("red from an older commit's run while a required check never comes is mended at once, not waited out", async () => {
    await inCi();
    forge.ci = [];
    // Two required checks have no status on the commit, so they look still to come.
    forge.red(["Spec Check", "Extension Build"], 5882);
    await follower.pass(true);
    expect(forge.updated).toEqual([1]);
    expect(newest().state).toBe("full_ci");
  });

  for (const [came, says] of [
    ["current", "the branch has all of main already"],
    ["conflict", "does not merge into it without a conflict"],
    ["refused", "may not update the branch"],
  ] as const)
    test(`red from an older commit's run where merging main in is ${came} stops at once, and says so`, async () => {
      await inCi();
      forge.ci = [];
      forge.update = came;
      forge.red([], 5872);
      await follower.pass(true);
      expect(newest().state).toBe("blocked");
      expect(newest().reason).toContain(says);
    });

  test("red from an older commit's run whose merge fails for now is tried again, not given up", async () => {
    await inCi();
    forge.ci = [];
    forge.red([], 5872);
    forge.fail.updateBranch = new ForgeError("503", { afterMs: 60_000 }, 503);
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    delete forge.fail.updateBranch;
    await follower.pass(true);
    expect(forge.updated).toEqual([1]);
  });

  test("red from a check of no run, or of this commit's own run, merges nothing in", async () => {
    await inCi();
    // A push's run of this very commit, red and not ended yet: it is waited for, not mended.
    forge.ci = [];
    forge.addRun(null);
    Object.assign(forge.ci[0] as object, { event: "push", action: null, jobs: ["Build|running"] });
    forge.red([], forge.ci[0]?.number ?? null);
    await follower.pass(true);
    expect(forge.updated).toEqual([]);
    expect(newest().state).toBe("full_ci");
  });

  test("red with only a push's run on the commit is still out of step", async () => {
    await inCi();
    forge.ci = [];
    forge.addRun(null);
    Object.assign(forge.ci[0] as object, { event: "push", action: null });
    forge.red([], 5872);
    await follower.pass(true);
    expect(forge.updated).toEqual([1]);
  });

  test("closed by a person and opened again brings its job back where it was", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    expect(newest().state).toBe("closed");
    Object.assign(forge.pulls[0] as object, { open: true });
    await follower.pass(true);
    expect(newest()).toMatchObject({ id: 1, state: "full_ci" });
    expect(lines.join("\n")).toContain("PR 1 is open again; job 1 is full_ci");
    // And it goes on from there: green CI is in review.
    forge.green();
    await follower.pass(true);
    expect(newest().state).toBe("in_review");
  });

  /** CI red by the code, a repair sent, and that repair changed nothing: as the runner leaves it. */
  const repairChangedNothing = async (said?: string) => {
    await inCi();
    forge.redRun("Build|failure", "Deploy|failure|never");
    forge.logs.Build = exited("Expected: 1");
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
    const head = (forge.pulls[0] as { head: string }).head;
    store.move(newest().id, "follow_up", "full_ci", "changed nothing");
    store.effect(newest().id, NOT_OURS, "done", { commit: head, ...(said ? { said } : {}) });
    return head;
  };
  const said = () => [...tracker.comments.values()].join("\n");

  test("red after a repair that changed nothing runs CI again once, says so, then goes to a person", async () => {
    const head = await repairChangedNothing("The red is the query budget's, on main.");
    forge.update = "current";
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    expect(forge.reruns).toHaveLength(1);
    expect(tracker.comments.get(`job-${newest().id}/red-not-ours-${head.slice(0, 10)}`)).toContain(
      "So no other agent is sent: the factory started the red CI anew, once.",
    );
    // Red the same way: a person is asked, with the agent's words as its own account.
    Object.assign(forge.ci[0] as object, {
      jobs: ["Build|failure", "Deploy|failure|never", "CI Gate|failure"],
    });
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("CI was run again, and is red the same way");
    expect(newest().reason).toContain("> The red is the query budget's, on main.");
    expect(newest().reason).toContain("the factory did not check this");
    expect(forge.reruns).toHaveLength(1);
  });

  test("red after a repair that changed nothing has main merged in when it moved, and red again goes to a person", async () => {
    await repairChangedNothing();
    forge.update = "merged";
    forge.mergeHead = "f".repeat(40);
    await follower.pass(true);
    expect(forge.updated).toEqual([(forge.pulls[0] as { number: number }).number]);
    expect(forge.reruns).toEqual([]);
    expect(said()).toContain("the factory merged the protected branch in, once");
    // The merge's own commit is red too: no agent is sent for it.
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("The protected branch was merged in, and CI is red");
    expect(newest().reason).toContain("The agent gave no reason.");
  });

  test("a person's push after main was merged in for a repair that changed nothing is repaired as any other", async () => {
    await repairChangedNothing();
    forge.update = "merged";
    forge.mergeHead = "f".repeat(40);
    await follower.pass(true);
    Object.assign(forge.pulls[0] as object, { head: "a".repeat(40) });
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
  });

  test("red after a repair that changed nothing waits while the red run still goes on", async () => {
    await repairChangedNothing();
    forge.update = "current";
    forge.red(["Deploy"], forge.ci[0]?.number ?? null);
    await follower.pass(true);
    expect(forge.updated).toEqual([]);
    expect(forge.reruns).toEqual([]);
    expect(newest().state).toBe("full_ci");
  });

  test("red after a repair that changed nothing starts the run anew, also one started anew before for the machines", async () => {
    await repairChangedNothing();
    const run = forge.ci[0]?.id as number;
    // Started anew once already, for the machines: the run is at its second attempt.
    store.effect(newest().id, "ci-rerun", "started", { commit: "x", run, attempt: 1 });
    store.effect(newest().id, "ci-rerun", "done", { commit: "x", run, attempt: 1 });
    Object.assign(forge.ci[0] as object, { attempt: 2 });
    forge.update = "current";
    await follower.pass(true);
    expect(forge.reruns).toEqual([run]);
  });

  test("red after a repair that changed nothing, where the forge refuses a rerun, is started anew by a close and a reopen", async () => {
    await repairChangedNothing();
    forge.update = "current";
    forge.fail.rerun = new ForgeError("403 user should have a permission to write", null, 403);
    await follower.pass(true);
    expect(forge.reopened).toEqual([(forge.pulls[0] as { number: number }).number]);
    expect(newest().state).toBe("full_ci");
    expect(said()).toContain("started the red CI anew, once");
  });

  test("red after a repair that changed nothing, where main will not merge in, goes to a person at once", async () => {
    await repairChangedNothing();
    forge.update = "conflict";
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("main does not merge into it without a conflict");
    expect(forge.reruns).toEqual([]);
  });

  test("red after a repair that changed nothing, with no run here to start anew, says so instead of running it", async () => {
    await repairChangedNothing();
    forge.update = "current";
    forge.red([], null);
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("CI can't be run again from here");
    expect(store.events(newest().id).some((e) => e.step === "effect:red-not-ours-again")).toBe(
      false,
    );
  });

  test("red again in another way after the one run is said as another red", async () => {
    await repairChangedNothing();
    forge.update = "current";
    await follower.pass(true);
    forge.logs.Lint = exited("Expected: 2");
    Object.assign(forge.ci[0] as object, {
      jobs: ["Build|success", "Lint|failure", "Deploy|failure|never", "CI Gate|failure"],
    });
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("red, now");
    expect(newest().reason).toContain("(before, ");
  });

  test("closed with a fix owed and opened again owes it still, with what it was for", async () => {
    await inCi();
    forge.redRun("Build|failure", "Deploy|failure|never");
    forge.logs.Build = exited("Expected: 1");
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
    const brief = store.brief(1);
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    expect(newest().state).toBe("closed");
    Object.assign(forge.pulls[0] as object, { open: true });
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
    expect(store.brief(1)).toBe(brief);
  });

  test("opened again once its ticket is closed brings nothing back", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    Object.assign(tracker.tickets.get("ENG-1") as object, {
      closed: true,
      end: "done",
      state: "Done",
    });
    Object.assign(forge.pulls[0] as object, { open: true });
    await follower.pass(true);
    expect(newest()).toMatchObject({ id: 1, state: "closed" });
  });

  test("whose pull request cannot be read for now does not fail the pass", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    forge.fail.pull = new ForgeError("502 bad gateway", { afterMs: 60_000 }, 502);
    expect(await follower.pass(true)).toBe(true);
  });

  test("opened again long after, or once the ticket has a newer job, brings nothing back", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    clock += 8 * 24 * HOUR;
    Object.assign(forge.pulls[0] as object, { open: true });
    await follower.pass(true);
    expect(newest()).toMatchObject({ id: 1, state: "closed" });
    clock -= 8 * 24 * HOUR;
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    await follower.pass(true);
    expect(store.job(1)?.state).toBe("closed");
  });

  test("that the factory closed and could not open again is opened at the next look, not given up", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    forge.fail.rerun = new ForgeError("403 no", null, 403);
    forge.failOpen = later("forge busy");
    await follower.pass(true);
    expect(forge.pulls[0]?.open).toBe(false);
    hear("pull", "app#1");
    await follower.pass(false);
    expect(forge.pulls[0]?.open).toBe(true);
    expect(newest().state).toBe("full_ci");
  });

  test("that can be started anew neither way is a person's at once, with why", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    forge.fail.rerun = new ForgeError("403 no rerun", null, 403);
    forge.fail.reopen = new ForgeError("403 no reopen", null, 403);
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain(
      "it couldn't be restarted: 403 no rerun; and a reopen: 403 no reopen",
    );
    expect(tracker.comments.get("job-1/blocked")).toContain("couldn't be restarted");
  });

  test("whose rerun fails for a moment is tried again at the next poll, not given up", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = "its runner died";
    forge.fail.rerun = later("forge busy");
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    expect(forge.reopened).toEqual([]);
    delete forge.fail.rerun;
    await follower.pass(true);
    expect(forge.reruns).toEqual([1]);
  });

  test("that says twice that there is no network is the code's", async () => {
    await inCi();
    forge.redRun("Build|failure");
    forge.logs.Build = exited("(fail) getaddrinfo EAI_AGAIN db");
    await follower.pass(true);
    expect(forge.reruns).toEqual([1]);
    expect(newest().state).toBe("full_ci");
    Object.assign(forge.ci[0] as object, { jobs: ["Build|failure"] });
    await follower.pass(true);
    expect(forge.reruns).toEqual([1]);
    expect(newest().state).toBe("follow_up");
    expect(store.brief(1)).toContain("The end of its log:\n\n(fail) getaddrinfo EAI_AGAIN db");
  });

  test("whose checks stay red over green jobs is a person's after a while", async () => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("none of its jobs shows why: Gate (failure)");
    // Marked as CI's, so that another go has CI judge the commit again and not an agent.
    const last = store.events(newest().id).findLast((e) => e.step === "state");
    expect(last?.data?.byCi).toBe(true);
  });

  test("handed back to its CI with no agent tells the ticket why", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "r-1-1", "p");
    store.inherits(l, forge.addPull().number);
    const reason = `${CI_JUDGES_AGAIN} https://forge.example/pulls/1 was blocked by its CI.`;
    store.release(l, { state: "full_ci", reason, run: { result: "moved" } });
    await follower.pass(true);
    expect(tracker.comments.get("job-1/ci-again")).toBe(reason);
  });

  test("given another go, changes the ticket's one progress comment and links the PR it begins from", async () => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    const first = newest().id;
    store.enqueue({ ticket: "ENG-1", target: "app", class: newest().class });
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.inherits(l, 1);
    store.startRun(l, `r-${l.job.id}-1`, "p");
    store.step(l, "context", "started");
    await follower.pass(true);
    expect([...tracker.progresses.keys()]).toEqual([`job-${first}/progress`]);
    const body = tracker.progresses.get(`job-${first}/progress`) ?? "";
    expect(body).toContain("An agent is working on it now.");
    expect(body).toContain("Pull request: https://forge.example/pulls/1");
  });

  /** Blocked by red checks that no job explains, each `name|status`. */
  const redFor = async (checks: string[]) => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    const run = forge.ci[0]?.number ?? null;
    const failed = checks.map((c) => {
      const [name, status] = c.split("|") as [string, string];
      return { name, status, run };
    });
    forge.said = { state: "failed", failed, waiting: [] };
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    return newest().reason ?? "";
  };

  test("whose many red checks stay unexplained names a few and counts the rest", async () => {
    const names = Array.from(
      { length: 33 },
      (_, i) => `Check ${i + 1}|${i < 2 ? "cancelled" : "failure"}`,
    );
    const reason = await redFor(names);
    // What failed comes first, and how many of each kind there were stays.
    expect(reason).toContain(
      "none of its jobs shows why. 33 checks didn't pass (2 cancelled, 31 failure), including Check 3 (failure), Check 4 (failure), Check 5 (failure) and 30 more.",
    );
    expect(reason).not.toContain("Check 6 ");
    expect(
      lines.some((l) =>
        l.includes("red checks: Check 1 (cancelled), Check 2 (cancelled), Check 3 (failure)"),
      ),
    ).toBe(true);
  });

  test("with three red checks names each", async () => {
    expect(await redFor(["A|failure", "B|error", "C|failure"])).toContain(
      "none of its jobs shows why: A (failure), B (error), C (failure).",
    );
  });

  test("with four red checks names three and counts one", async () => {
    expect(await redFor(["A|failure", "B|failure", "C|failure", "D|failure"])).toContain(
      "including A (failure), B (failure), C (failure) and 1 more.",
    );
  });

  test("given another go, has its earlier stop comments marked resolved once the work moves on", async () => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    const stopped = `job-${newest().id}/blocked`;
    expect(tracker.comments.has(stopped)).toBe(true);
    expect(tracker.resolved.has(stopped)).toBe(false);
    store.enqueue({ ticket: "ENG-1", target: "app", class: newest().class });
    await follower.pass(true);
    expect(tracker.resolved.has(stopped)).toBe(true);
  });

  test("given another go, resolves only the comment the earlier job left, and once", async () => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    const stopped = `job-${newest().id}/blocked`;
    store.enqueue({ ticket: "ENG-1", target: "app", class: newest().class });
    await follower.pass(true);
    const resolves = () => tracker.calls.filter((c) => c.startsWith("resolve"));
    // Not the closed or needs-spec comment it never left.
    expect(resolves()).toEqual([`resolve ENG-1 ${stopped}`]);
    finishRun();
    await follower.pass(true);
    expect(resolves()).toEqual([`resolve ENG-1 ${stopped}`]);
  });

  test("resolves a stop comment that was not there yet at the next change, once it is", async () => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    const stopped = `job-${newest().id}/blocked`;
    // As though the tracker had refused it for a while: it is written later.
    const body = tracker.comments.get(stopped) as string;
    tracker.comments.delete(stopped);
    store.enqueue({ ticket: "ENG-1", target: "app", class: newest().class });
    await follower.pass(true);
    expect(tracker.resolved.has(stopped)).toBe(false);
    tracker.comments.set(stopped, body);
    finishRun();
    await follower.pass(true);
    expect(tracker.resolved.has(stopped)).toBe(true);
  });

  test("whose stop comment the tracker will not resolve goes on all the same, and pauses nothing", async () => {
    await inCi();
    forge.redRun();
    Object.assign(forge.ci[0] as object, { jobs: ["Build|success"] });
    await follower.pass(true);
    clock += 60 * MIN;
    await follower.pass(true);
    tracker.fail.resolve = new TrackerError("Forbidden", null, "factory");
    store.enqueue({ ticket: "ENG-1", target: "app", class: newest().class });
    await follower.pass(true);
    expect(store.pauses()).toEqual([]);
    expect(newest().state).toBe("queued");
    expect(lines.some((l) => l.includes("stop comment stays as it is: Forbidden"))).toBe(true);
  });

  test("by a run that the forge does not list yet waits for it", async () => {
    await inCi();
    forge.red([], 9);
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    // Red for something known as well: the other may be the cause.
    forge.redRun("Build|failure|never");
    forge.said.failed.push({ name: "Other", status: "failure", run: 9 });
    await follower.pass(true);
    expect(forge.reruns).toEqual([]);
    expect(newest().state).toBe("full_ci");
    forge.red([], null);
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
    expect(store.brief(1)).toBe("CI failed: Gate (failure)\n\nIt has no log here.");
  });

  test("that is green after it ran once more goes to review", async () => {
    await inCi();
    forge.redRun("Test shard (1)|failure|never");
    await follower.pass(true);
    expect(forge.reruns).toEqual([1]);
    Object.assign(forge.ci[0] as object, { jobs: ["Test shard (1)|success"] });
    // Its jobs have ended, and its checks have not followed yet.
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    forge.said = { state: "passed", failed: [], waiting: [] };
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "in_review", runs: 1 });
  });

  test("that ran once more and then is red by its code gets its two fixes", async () => {
    await inCi();
    forge.redRun("Build|failure|never");
    await follower.pass(true);
    Object.assign(forge.ci[0] as object, { jobs: ["Build|failure"] });
    forge.logs.Build = exited("Expected: 1");
    for (const _ of [1, 2]) {
      await follower.pass(true);
      expect(newest().state).toBe("follow_up");
      finishRun();
    }
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("The agent has tried to fix it 2 times.");
    expect(tracker.comments.get("job-1/blocked")).toContain(
      "[Build](https://forge.example/jobs/100)",
    );
  });

  test("gets its one run more for each commit", async () => {
    await inCi();
    forge.redRun("Build|failure|never");
    await follower.pass(true);
    Object.assign(forge.pulls[0] as object, { head: "e".repeat(40) });
    forge.redRun("Build|failure|never");
    await follower.pass(true);
    await follower.pass(true);
    expect(forge.reruns).toEqual([1, 2]);
  });

  test.each(["before", "after"])(
    "runs once more only once, also when the dispatcher dies %s that",
    async (when) => {
      await inCi();
      forge.redRun("Build|failure|never");
      const { rerun } = forge;
      forge.rerun = async (run, attempt) => {
        if (when === "after") await rerun.call(forge, run, attempt);
        forge.rerun = rerun;
        throw later("gone");
      };
      await follower.pass(true).catch(() => {});
      follower = make();
      await follower.start();
      if (when === "after") {
        // It ended before the next one came to look.
        Object.assign(forge.ci[0] as object, { jobs: ["Build|failure"] });
        forge.logs.Build = "its runner died";
      }
      await follower.pass(true);
      await follower.pass(true);
      expect(forge.reruns).toEqual([1]);
      expect(newest().state).toBe(when === "after" ? "blocked" : "full_ci");
    },
  );

  test("has all of its time again when it runs once more", async () => {
    await inCi();
    clock += 59 * MIN;
    forge.redRun("Test shard (1)|failure|never");
    await follower.pass(true);
    forge.said = { state: "waiting", failed: [], waiting: ["Gate"] };
    clock += 59 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += MIN;
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
  });

  test("has all of its time again when the answer to running it once more got lost", async () => {
    await inCi();
    clock += 59 * MIN;
    forge.redRun("Test shard (1)|failure|never");
    const { rerun } = forge;
    forge.rerun = async (run, attempt) => {
      await rerun.call(forge, run, attempt);
      throw later("gone");
    };
    await follower.pass(true).catch(() => {});
    forge.said = { state: "waiting", failed: [], waiting: ["Gate"] };
    clock += 59 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
  });

  test("is judged only once all of a red run has ended, or after a while", async () => {
    await inCi();
    forge.redRun("Build|failure", "E2E|running");
    forge.logs.Build = exited("Expected: 1");
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    clock += 60 * MIN;
    await follower.pass(true);
    expect(newest()).toMatchObject({ state: "follow_up", reason: "CI failed: Build" });
  });

  test("whose run hangs after its machines failed is a person's", async () => {
    await inCi();
    forge.redRun("Build|failure|never", "E2E|running");
    clock += 60 * MIN;
    await follower.pass(true);
    expect(forge.reruns).toEqual([]);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain(
      "CI hasn't finished after 60 minutes, and what has failed so far",
    );
  });

  test("that a person closed ends the job and frees the ticket", async () => {
    await inCi();
    Object.assign(forge.pulls[0] as object, { open: false });
    hear("pull", "app#1");
    await follower.pass(false);
    expect(newest().state).toBe("closed");
    expect(tracker.comments.get("job-1/closed")).toContain("closed without a merge");
  });

  test("in review is a person's, whatever its checks say then", async () => {
    await inCi();
    forge.green();
    await follower.pass(true);
    forge.red();
    await follower.pass(true);
    expect(newest().state).toBe("in_review");
  });

  const remark = (by: string, text: string) => ({
    ...{ path: "a.ts", line: 4, removed: false },
    said: [{ by, text }],
  });

  test.each(["full_ci", "in_review"])(
    "that a person wants changed in %s is, once",
    async (from) => {
      await inCi();
      if (from === "in_review") {
        forge.green();
        await follower.pass(true);
      }
      expect(newest().state).toBe(from as never);
      forge.ask("alice", "Not yet.", remark("alice", "Say 2."));
      hear("pull", "app#1");
      await follower.pass(false);
      expect(newest()).toMatchObject({ state: "follow_up", reason: "alice asked for changes" });
      expect(store.brief(1)).toBe(
        "alice asks for changes:\n\nNot yet.\n\nThe open threads, some of which may be dealt with already:\n\na.ts, line 4:\nalice: Say 2.",
      );
      expect(tracker.tickets.get("ENG-1")?.state).toBe("In Progress");
      finishRun();
      forge.green();
      await follower.pass(true);
      await follower.pass(true);
      // It stands until its writer looks again, and nothing more is done for it.
      expect(newest()).toMatchObject({ state: "in_review", runs: 2 });
      expect(tracker.tickets.get("ENG-1")?.state).toBe("In Review");
      forge.ask("alice", "Still not.");
      await follower.pass(true);
      expect(newest().state).toBe("follow_up");
      expect(store.brief(1)).toContain("Still not.");
      expect(store.brief(1)).not.toContain("Not yet.");
    },
  );

  test("gets its fixes of a red CI anew after a person asked for changes", async () => {
    await inCi();
    forge.red();
    for (const _ of [1, 2]) {
      await follower.pass(true);
      finishRun();
    }
    forge.ask("alice", "Not yet.");
    for (const why of ["alice asked for changes", "CI failed: Gate (failure)"]) {
      await follower.pass(true);
      expect(newest()).toMatchObject({ state: "follow_up", reason: why });
      finishRun();
    }
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
    finishRun();
    await follower.pass(true);
    expect(newest().state).toBe("blocked");
    expect(newest().reason).toContain("The agent has tried to fix it 2 times.");
  });

  test("is left alone while a worker has its job", async () => {
    await inCi();
    forge.red();
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    Object.assign(forge.pulls[0] as object, { open: false });
    await follower.pass(true);
    expect(newest().state).toBe("follow_up");
  });
});

describe("trouble outside", () => {
  test.each([
    ["does not answer", new TrackerError("down", { afterMs: 1 })],
    ["refuses the factory", new TrackerError("401", null)],
  ])("a tracker that %s ends no job and is asked once a pass", async (_, e) => {
    for (const n of [1, 2]) tracker.add(`ENG-${n}`);
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: 99 * MIN, limit: 9 });
    tracker.fail = { ticket: e, label: e, move: e };
    tracker.calls = [];
    for (const n of [1, 2]) hear("ticket", `ENG-${n}`);
    await follower.pass(false);
    expect(tracker.calls).toEqual(["ticket ENG-1"]);
    expect(store.open().map((j) => j.state)).toEqual(["running", "queued"]);
    expect(store.inbox().length).toBe(2);
    for (const h of store.inbox()) store.settled(h);
    tracker.calls = [];
    await follower.pass(false);
    expect(tracker.calls).toEqual(["label ENG-1 agent:active"]);
    expect(store.unannounced().map((j) => j.ticket)).toEqual(["ENG-1"]);
  });

  test.each([later("forge down"), new ForgeError("forge down", null, 422)])(
    "with one pull request keeps what a webhook said of it, and holds back nothing else",
    async (e) => {
      await inCi();
      tracker.add("ENG-2");
      await follower.pass(true);
      finishRun();
      forge.green();
      const pull = forge.pull.bind(forge);
      forge.pull = (n) => (n === 1 ? Promise.reject(e) : pull(n));
      hear("pull", "app#1");
      await follower.pass(false);
      expect(store.inbox().length).toBe(1);
      expect(store.pauses()).toEqual([]);
      expect([newest().state, newest("ENG-2").state]).toEqual(["full_ci", "in_review"]);
    },
  );

  test("with every pull request, for the factory is refused, holds back new work", async () => {
    await inCi();
    forge.fail.runs = forge.fail.checks = new ForgeError("403", null, 403, true);
    await follower.pass(true);
    expect(store.pauses()).toMatchObject([{ source: "forge", reason: "403" }]);
    clock += 90 * MIN;
    await follower.pass(true);
    expect(newest().state).toBe("full_ci");
    forge.fail = {};
    await follower.pass(true);
    expect(store.pauses()).toEqual([]);
  });

  test.each(["pull", "checks", "jobs"])(
    "with one pull request that lasts goes to a person (%s)",
    async (call) => {
      await inCi();
      forge.green();
      forge.fail[call] = later("cannot be read");
      await follower.pass(true);
      clock += 59 * MIN;
      await follower.pass(true);
      expect(newest().state).toBe("full_ci");
      clock += MIN;
      await follower.pass(true);
      expect(newest().state).toBe("blocked");
      expect(newest().reason).toBe(
        "Pull request 1 or its CI couldn't be read for 60 minutes: cannot be read",
      );
    },
  );

  test("with a pull request counts anew after an outage, and after it could be read", async () => {
    await inCi();
    const bad = later("cannot be read");
    forge.addRun("running");
    for (const between of ["required", ""]) {
      forge.fail = { checks: bad };
      await follower.pass(true);
      clock += 30 * MIN;
      forge.fail = between ? { [between]: later("forge down") } : {};
      await follower.pass(true);
      clock += 29 * MIN;
      forge.fail = { checks: bad };
      await follower.pass(true);
      clock += 5 * MIN;
      await follower.pass(true);
      expect(newest().state).toBe("full_ci");
      forge.fail = {};
      // A new commit, so that CI's own time does not run out.
      Object.assign(forge.pulls[0] as object, { head: "c".repeat(40) });
      await follower.pass(true);
    }
  });

  test("that is nobody's is said to whoever asked for the pass, each time", async () => {
    await inCi();
    expect(await follower.pass(true)).toBe(true);
    const wrong = new TypeError("undefined is not an object");
    forge.fail.checks = wrong as never;
    expect([await follower.pass(true), await follower.pass(true)]).toEqual([false, false]);
    expect(lines.filter((x) => x.includes(wrong.message)).length).toBe(1);
    // These have somebody: the pull request goes to a person, and a pause is told.
    for (const known of [later("cannot be read"), new ForgeError("403", null, 403, true)]) {
      forge.fail.checks = known;
      expect(await follower.pass(true)).toBe(true);
    }
  });

  test("that the forge does not answer outside a pull request's own look is nobody's", async () => {
    await inCi();
    // Closed, the ticket's job asks whether its pull request was merged.
    (tracker.tickets.get("ENG-1") as { closed: boolean }).closed = true;
    forge.fail.pull = later("cannot be read");
    expect(await follower.pass(true)).toBe(false);
  });

  test("is logged once, and again when it comes back", async () => {
    await inCi();
    forge.fail.checks = later("forge down");
    await follower.pass(true);
    await follower.pass(true);
    forge.fail = {};
    await follower.pass(true);
    forge.fail.checks = later("forge down");
    await follower.pass(true);
    // Over in between, so it is new trouble.
    expect(lines.filter((x) => x.endsWith(": forge down")).length).toBe(2);
  });

  test("holds back new work until a poll gets through, and is logged once", async () => {
    tracker.add("ENG-1");
    tracker.fail.labelled = new TrackerError("tracker down", { afterMs: 1 });
    forge.fail.required = later("forge down");
    hear("pull", "app#1");
    await follower.pass(true);
    await follower.pass(true);
    expect(store.pauses().map((p) => [p.source, p.reason])).toEqual([
      ["forge", "forge down"],
      ["tracker", "tracker down"],
    ]);
    expect(lines).toEqual([
      "the tickets with a label for the factory: tracker down",
      "the required checks: forge down",
    ]);
    expect(store.inbox().length).toBe(1);
    tracker.fail = {};
    forge.fail = {};
    // Only a poll asks both.
    await follower.pass(false);
    expect(store.pauses().length).toBe(2);
    await follower.pass(true);
    expect(store.pauses()).toEqual([]);
    expect(newest().state).toBe("queued");
  });

  test("with one ticket holds back nothing else", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    tracker.fail.label = new TrackerError("this one is in another team", null, "ticket");
    await follower.pass(true);
    expect(store.pauses()).toEqual([]);
    expect(store.unannounced()).toEqual([]);
    expect(lines.at(-1)).toContain("ENG-1 cannot show that job 1 is running: this one is in");
  });

  test("with what is said on a ticket leaves the labels right, and says less", async () => {
    tracker.add("ENG-1", { description: "nothing" });
    const comment = tracker.comment.bind(tracker);
    tracker.comment = async (key, about, body) => {
      if (body.length > 120) throw new TrackerError("will not print this", null, "ticket");
      return comment(key, about, body);
    };
    await follower.pass(true);
    expect(tracker.tickets.get("ENG-1")?.labels).toEqual(["agent:needs-spec"]);
    expect(tracker.comments.get("job-1/needs-spec")).toContain("in the dispatcher's log");
    expect(lines.join("\n")).toContain("will not print this; not shown there: ");
    expect(store.unannounced()).toEqual([]);
  });

  test.each(["label", "move"])(
    "with a ticket that refuses its %s still says there why the job ended",
    async (call) => {
      await inCi();
      tracker.fail[call] = new TrackerError("no", null, "ticket");
      Object.assign(forge.pulls[0] as object, { url: "u" });
      forge.red();
      store.move(1, "full_ci", "blocked", "the reason");
      await follower.pass(false);
      expect(tracker.comments.get("job-1/blocked")).toContain("the reason");
      expect(store.unannounced()).toEqual([]);
    },
  );

  test("with a label that never came off does not start run after run", async () => {
    const t = tracker.add("ENG-1");
    tracker.fail.label = new TrackerError("no", null, "ticket");
    await follower.pass(true);
    finishRun();
    store.move(1, "full_ci", "blocked", "x");
    for (const _ of [1, 2, 3]) {
      await follower.pass(true);
      clock += 2 * MIN;
    }
    expect(t.labels).toEqual(["agent:ready"]);
    expect(newest().id).toBe(1);
    tracker.fail = {};
    await follower.pass(true);
    expect(t.labels).toEqual(["agent:blocked"]);
    expect(newest().id).toBe(1);
    t.labels = ["agent:ready"];
    clock += 2 * MIN;
    await follower.pass(true);
    expect(newest()).toMatchObject({ id: 2, state: "queued" });
  });

  test("with a comment that only does not get through is tried again in full", async () => {
    tracker.add("ENG-1", { description: "nothing" });
    tracker.fail.comment = new TrackerError("down", { afterMs: 1 });
    await follower.pass(true);
    expect(tracker.calls.filter((c) => c.startsWith("comment")).length).toBe(1);
    expect(store.unannounced().length).toBe(1);
    tracker.fail = {};
    await follower.pass(true);
    expect(tracker.comments.get("job-1/needs-spec")).toContain("acceptance");
    expect(store.unannounced()).toEqual([]);
  });

  test("is on record when a ticket refuses to show its job", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    const told = () => store.events(1).filter((e) => e.step === "told");
    expect(told()).toMatchObject([{ data: { change: 1 } }]);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    tracker.fail.label = new TrackerError("no", null, "ticket");
    await follower.pass(true);
    expect(told().at(-1)?.data).toEqual({ change: 2, refused: "no", stale: true });
  });

  test("leaves a change untold, and tells it later", async () => {
    tracker.add("ENG-1");
    await follower.pass(true);
    store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    tracker.fail.move = new TrackerError("down", { afterMs: 1 });
    await follower.pass(false);
    expect(store.unannounced().length).toBe(1);
    expect(store.pauses().map((p) => p.source)).toEqual(["tracker"]);
    tracker.fail = {};
    await follower.pass(false);
    expect(store.unannounced()).toEqual([]);
    expect(tracker.tickets.get("ENG-1")?.state).toBe("In Progress");
  });

  test("with the invariants document is over only when that can be read", async () => {
    const t = tracker.add("ENG-1");
    invariants = () => Promise.reject(new Error("404"));
    await follower.pass(true);
    // Nothing asks for the document any more.
    t.labels = [];
    await follower.pass(true);
    tracker.fail.labelled = new TrackerError("down", { afterMs: 1 });
    await follower.pass(true);
    expect(store.pauses().map((p) => p.source)).toEqual(["invariants", "tracker"]);
    tracker.fail = {};
    invariants = async () => INVARIANTS;
    await follower.pass(true);
    expect(store.pauses()).toEqual([]);
  });

  test("with the invariants document keeps the ticket for later", async () => {
    tracker.add("ENG-1");
    hear("ticket", "ENG-1");
    invariants = async () => new Set(["tenancy.tenant-scope"]);
    await follower.pass(false);
    const why =
      "no ticket can be judged: ticket class backend excludes billing, which no invariant is in";
    expect(lines).toEqual([`ticket ENG-1: ${why}`]);
    expect(store.inbox().length).toBe(1);
    expect(store.open()).toEqual([]);
    expect(store.pauses()).toMatchObject([{ source: "invariants", reason: why }]);
    invariants = () => Promise.reject(new Error("404"));
    await follower.pass(true);
    expect(store.pauses()).toMatchObject([{ reason: "no ticket can be judged: 404" }]);
    invariants = async () => INVARIANTS;
    await follower.pass(true);
    expect(store.pauses()).toEqual([]);
    expect(newest().state).toBe("queued");
  });
});

describe("the required checks", () => {
  test("are needed to start, and asked for again when the forge did not answer", async () => {
    forge.fail.required = new ForgeError("main has no required checks", null);
    await expect(follower.start()).rejects.toThrow("no required checks");
    // A token that was revoked is put right on the host, and no restart after restart helps.
    forge.fail.required = new ForgeError("401", null, 401, true);
    await expect(make().start()).resolves.toBeUndefined();
    expect(store.pauses().map((p) => p.source)).toEqual(["forge"]);
    store.resume("forge");
    forge.fail.required = later("forge down");
    tracker.add("ENG-1");
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    finishRun();
    const late = make();
    await late.start();
    expect(store.pauses().map((p) => p.source)).toEqual(["forge"]);
    forge.green();
    await late.pass(false);
    expect(newest().state).toBe("full_ci");
    forge.fail = {};
    await late.pass(false);
    expect(newest().state).toBe("in_review");
    expect(forge.calls.filter((c) => c.startsWith("checks")).at(-1)).toEndWith(" Gate and others");
    expect(["PHP / Unit", "Slow / Page"].map((c) => forge.others?.(c))).toEqual([true, false]);
  });
});
