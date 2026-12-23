import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { keepSecret, redact } from "../secrets";
import { Tracker, TrackerError } from "../tracker";
import { DECIDER, KEY, Linear, refusal, SECRET, UNAUTHENTICATED } from "./linear";

let linear: Linear;
beforeEach(() => {
  linear = new Linear();
});
afterEach(() => linear.stop());

const tracker = (over: object = {}) =>
  new Tracker({
    clientId: "client-id",
    clientSecret: SECRET,
    team: "ENG",
    api: linear.api,
    now: () => linear.now,
    ...over,
  });

/** The error of a call that has to fail. */
async function failure(call: Promise<unknown>): Promise<TrackerError> {
  const e = await call.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(e instanceof TrackerError)) throw new Error(`expected a TrackerError, got ${e}`);
  return e;
}

/** Makes the next change time out on our side, and land at Linear at that moment or later. */
const lost = (name: string, land: () => void) =>
  linear.instead.push((_, n) => {
    if (n !== name) return undefined;
    land();
    return new Promise<Response>(() => {});
  });

describe("tracker: the template for new tickets", () => {
  test("is made once, and written again only when its text is another one", async () => {
    const t = tracker();
    expect(await t.template("For an agent", "## Workspace")).toBe("written");
    const [made] = linear.templates;
    expect(made).toMatchObject({ teamId: "t1", type: "issue", name: "For an agent" });
    expect(made?.templateData).toEqual({ title: "", description: "## Workspace" });
    // A person's change to it stays.
    Object.assign(made as object, { templateData: { description: "by a person" } });
    expect(await t.template("For an agent", "## Workspace")).toBe("there");
    expect(await t.template("For an agent", "## Other")).toBe("written");
    expect(linear.writes).toEqual(["templateCreate", "templateUpdate"]);
    expect(linear.templates).toHaveLength(1);
    expect(linear.templates[0]?.templateData).toEqual({ title: "", description: "## Other" });
  });

  test("that another call made at the same moment is there too", async () => {
    const make = () => tracker().template("For an agent", "text");
    expect(await Promise.all([make(), make()])).toEqual(["written", "written"]);
    expect(linear.writes).toEqual(["templateCreate"]);
  });

  test("needs the team", async () => {
    const e = await failure(tracker({ team: "OTHER" }).template("For an agent", "text"));
    expect(e.message).toBe("Linear has no team OTHER");
  });
});

describe("tracker: reading a ticket", () => {
  test("gives it as it is now", async () => {
    expect(await tracker().ticket("ENG-1")).toEqual({
      id: "uuid-1",
      key: "ENG-1",
      title: "A ticket",
      url: "https://linear.app/x/issue/ENG-1",
      description: "words",
      state: "Todo",
      closed: false,
      labels: ["Bug", "agent:ready"],
      project: "Backend",
      gone: false,
      before: [],
      ...{ end: null, creator: null, assignee: null },
    });
  });

  test("knows which tickets come before it, and whether their work is there", async () => {
    linear.blockers = [
      { type: "blocks", key: "ENG-2", state: "In Review" },
      { type: "blocks", key: "ENG-3", state: "Done" },
      { type: "blocks", key: "ENG-4", state: "Done", archivedAt: "2026-12-01T00:00:00Z" },
      { type: "blocks", key: "ENG-5", state: "Canceled" },
      { type: "blocks", key: "ENG-6", state: "Duplicate" },
      { type: "blocks", key: "ENG-7", state: "Todo", trashed: true },
      { type: "related", key: "ENG-8", state: "Todo" },
    ];
    expect((await tracker().ticket("ENG-1")).before).toEqual([
      { key: "ENG-2", is: "open" },
      { key: "ENG-3", is: "done" },
      { key: "ENG-4", is: "done" },
      { key: "ENG-5", is: "dropped" },
      { key: "ENG-6", is: "dropped" },
      { key: "ENG-7", is: "dropped" },
    ]);
  });

  test("with more blockers than it can read does not start", async () => {
    // Over one page: those it could not read might be open, so it is the ticket's to put right.
    linear.blockers = Array.from({ length: 251 }, (_, i) => ({
      ...{ type: "blocks", key: `ENG-${i + 2}`, state: "Done" },
    }));
    const many = await tracker()
      .ticket("ENG-1")
      .catch((e) => e as TrackerError);
    expect(many).toMatchObject({ whose: "ticket", later: null });
    expect((many as TrackerError).message).toContain("more than 250 tickets block it");
  });

  test("an empty description and no project are not errors", async () => {
    linear.issue.description = null;
    linear.issue.project = null;
    expect(await tracker().ticket("ENG-1")).toMatchObject({ description: "", project: null });
  });

  for (const [state, closed] of [
    ["In Review", false],
    ["Done", true],
    ["Canceled", true],
    ["Duplicate", true],
  ] as const)
    test(`one in ${state} is ${closed ? "" : "not "}closed`, async () => {
      linear.issue.state = state;
      expect((await tracker().ticket("ENG-1")).closed).toBe(closed);
    });

  test("finds the tickets with a label, whatever else is on them", async () => {
    expect(await tracker().labelled("agent:ready")).toEqual(["ENG-1"]);
    expect(await tracker().labelled("agent:active")).toEqual([]);
    linear.issue.labels = ["l-bug", "l-active"];
    expect(await tracker().labelled("agent:ready")).toEqual([]);
    expect(await tracker().labelled("agent:active")).toEqual(["ENG-1"]);
  });

  test("finds only the tickets of the factory's team: another team's label is not its work", async () => {
    linear.moved = true;
    expect(await tracker().labelled("agent:ready")).toEqual([]);
    linear.moved = false;
    expect(await tracker().labelled("agent:ready")).toEqual(["ENG-1"]);
  });

  test("a team key that Linear has not is an error, not a poll that finds nothing", async () => {
    await expect(tracker({ team: "ENGG" }).labelled("agent:ready")).rejects.toThrow(
      "Linear has no team ENGG",
    );
  });

  test("gives every label of a ticket with many", async () => {
    for (let i = 0; i < 100; i++) linear.labels.push({ id: `x${i}`, name: `x${i}`, team: null });
    linear.issue.labels = linear.labels.map((l) => l.id);
    expect((await tracker().ticket("ENG-1")).labels.length).toBe(linear.labels.length);
  });

  test("a ticket that does not exist is the ticket's error, and waiting does not fix it", async () => {
    const e = await failure(tracker().ticket("ENG-9"));
    expect(e.message).toBe("Linear, issue ENG-9: Entity not found: Issue");
    expect(e).toMatchObject({ later: null, whose: "ticket" });
    linear.instead.push((path) =>
      path === "/graphql" ? Response.json({ data: { issue: null } }) : undefined,
    );
    expect(await failure(tracker().ticket("ENG-1"))).toMatchObject({
      later: null,
      whose: "ticket",
    });
  });

  for (const how of [{ archivedAt: "2026-12-01T00:00:00Z" }, { trashed: true }])
    test(`one with ${Object.keys(how)[0]} is gone, and nothing is written on it`, async () => {
      Object.assign(linear.issue, how);
      // Also when its team no longer has what the factory asks for.
      linear.states = [linear.issue.state];
      linear.labels = [];
      const t = tracker();
      expect((await t.ticket("ENG-1")).gone).toBe(true);
      expect(await t.label("ENG-1", "agent:blocked", ["agent:ready"])).toBe(false);
      expect(await t.move("ENG-1", "In Progress", ["Todo"])).toBe(false);
      expect(await t.comment("ENG-1", "run-1/blocked", "x")).toBe(false);
      expect(linear.writes).toEqual([]);
    });
});

describe("tracker: labels", () => {
  test("swaps the wanted one for the factory's others in one go, and leaves the rest", async () => {
    expect(await tracker().label("ENG-1", "agent:blocked", ["agent:ready"])).toBe(true);
    expect(linear.issue.labels).toEqual(["l-bug", "l-blocked"]);
    expect(linear.queries).toEqual(["issue", "issueUpdate"]);
  });

  test("takes all of the factory's off for null", async () => {
    linear.issue.labels.push("l-spec");
    await tracker().label("ENG-1", null, ["agent:ready", "agent:needs-spec"]);
    expect(linear.issue.labels).toEqual(["l-bug"]);
  });

  test("takes a person's agent:stop off, and only that", async () => {
    linear.issue.labels = ["l-bug", "l-stop", "l-ready"];
    expect(await tracker().unstop("ENG-1")).toBe(true);
    expect(linear.issue.labels).toEqual(["l-bug", "l-ready"]);
    expect(linear.queries).toEqual(["issue", "issueUpdate"]);
  });

  test("with no agent:stop on the ticket, writes nothing", async () => {
    expect(await tracker().unstop("ENG-1")).toBe(true);
    expect(linear.writes).toEqual([]);
  });

  test("a label for the whole workspace will do", async () => {
    await tracker().label("ENG-1", "agent:needs-spec", ["agent:ready"]);
    expect(linear.issue.labels).toEqual(["l-bug", "l-spec"]);
  });

  test("asked again, it writes nothing and it is still so", async () => {
    const t = tracker();
    await t.label("ENG-1", "agent:needs-spec", ["agent:ready"]);
    expect(await t.label("ENG-1", "agent:needs-spec", ["agent:ready"])).toBe(true);
    expect(linear.writes.length).toBe(1);
  });

  test("leaves a label that a person put on since", async () => {
    const t = tracker();
    linear.issue.labels = ["l-bug"];
    await t.label("ENG-1", "agent:blocked", []);
    linear.issue.labels = ["l-bug", "l-ready"];
    expect(await t.label("ENG-1", "agent:blocked", [])).toBe(false);
    expect(linear.issue.labels).toEqual(["l-bug", "l-ready"]);
  });

  test("keeps a label a person adds at the same moment", async () => {
    linear.before.issueUpdate = () => linear.issue.labels.push("l-other");
    await tracker().label("ENG-1", "agent:blocked", ["agent:ready"]);
    expect(linear.issue.labels).toContain("l-other");
  });

  test("a refused change that is there all the same is done, another is an error", async () => {
    linear.before.issueUpdate = () => {
      linear.issue.labels = ["l-bug", "l-blocked"];
    };
    expect(await tracker().label("ENG-1", "agent:blocked", ["agent:ready"])).toBe(true);
    for (const instead of [[], ["l-spec"]]) {
      linear.issue.labels = ["l-ready"];
      linear.before.issueUpdate = () => {
        linear.issue.labels = instead;
      };
      const e = await failure(tracker().label("ENG-1", "agent:blocked", ["agent:ready"]));
      expect(e.message).toContain("issueUpdate on ENG-1: Label not on it");
      // A person was faster, so the next look decides again.
      expect(e.later).not.toBeNull();
    }
  });

  test("a change refused on a ticket that stayed the same does not pass by waiting", async () => {
    linear.before.issueUpdate = () => {
      throw refusal("no");
    };
    const e = await failure(tracker().label("ENG-1", "agent:blocked", ["agent:ready"]));
    expect(e).toMatchObject({ later: null, whose: "ticket" });
  });

  test("finds the team's label among those of many teams", async () => {
    const teams = Array.from({ length: 60 }, (_, i) => ({ id: `x${i}` }));
    linear.labels.unshift(
      ...teams.map((team) => ({ id: `l-${team.id}`, name: "agent:blocked", team })),
    );
    await tracker().label("ENG-1", "agent:blocked", ["agent:ready"]);
    expect(linear.issue.labels).toContain("l-blocked");
  });

  test("a ticket that moved to another team is at fault itself, not the factory", async () => {
    linear.labels = linear.labels.filter((l) => l.id !== "l-blocked");
    linear.moved = true;
    // By its old key or by the new one: the store goes over to that.
    for (const key of ["ENG-1", "OPS-5"])
      for (const call of [
        tracker().label(key, "agent:blocked", ["agent:ready"]),
        tracker().move(key, "Shipped", ["Todo"]),
      ]) {
        const e = await failure(call);
        expect(e.message).toContain("for OPS-5, which is not in the team ENG");
        expect(e).toMatchObject({ later: null, whose: "ticket" });
      }
  });

  test("a team's key that could be no ticket's is refused at the start", () => {
    for (const team of ["", "pro", "ENG-"])
      expect(() => tracker({ team })).toThrow("not a team's key");
  });

  test("a label the team does not have is named, as the setup's error, and nothing changes", async () => {
    linear.labels = linear.labels.filter((l) => l.id !== "l-blocked");
    const e = await failure(tracker().label("ENG-1", "agent:blocked", ["agent:ready"]));
    expect(e.message).toContain("no label agent:blocked");
    expect(e.whose).toBe("factory");
    expect(linear.writes).toEqual([]);
  });
});

describe("tracker: states", () => {
  test("moves a ticket, with nothing asked between the read and the write", async () => {
    expect(await tracker().move("ENG-1", "In Review", ["In Progress", "Todo"])).toBe(true);
    expect(linear.issue.state).toBe("In Review");
    expect(linear.issue.labels).toEqual(["l-bug", "l-ready"]);
    expect(linear.queries).toEqual(["issue", "issueUpdate"]);
  });

  test("leaves a ticket that a person put somewhere else", async () => {
    expect(await tracker().move("ENG-1", "In Review", ["In Progress"])).toBe(false);
    expect(linear.writes).toEqual([]);
  });

  test("one that is there already is left alone and counts as moved", async () => {
    expect(await tracker().move("ENG-1", "Todo", ["In Progress"])).toBe(true);
    expect(linear.writes).toEqual([]);
  });

  test("a state the team does not have is an error, whichever side it is on", async () => {
    for (const [to, from] of [
      ["Shipped", "In Progress"],
      ["In Review", "Shipped"],
    ] as const) {
      const e = await failure(tracker().move("ENG-1", to, [from]));
      expect(e.message).toContain("no state Shipped");
      expect(e.whose).toBe("factory");
    }
  });

  test("a refused move that is there all the same is done", async () => {
    linear.before.issueUpdate = () => {
      linear.issue.state = "In Progress";
      throw refusal("no");
    };
    expect(await tracker().move("ENG-1", "In Progress", ["Todo"])).toBe(true);
  });

  test("a refused move that is not there is an error, which passes if a person moved it", async () => {
    for (const [there, later] of [
      ["Todo", null],
      ["In Review", { afterMs: 1_000 }],
    ] as const) {
      linear.issue.state = "Todo";
      linear.before.issueUpdate = () => {
        linear.issue.state = there;
        throw refusal("no");
      };
      const e = await failure(tracker().move("ENG-1", "In Progress", ["Todo"]));
      expect(e.later).toEqual(later);
      expect(e.whose).toBe("ticket");
      expect(linear.issue.state).toBe(there);
    }
  });

  test("finds a state past the first fifty", async () => {
    linear.states = [...Array.from({ length: 60 }, (_, i) => `x${i}`), ...linear.states];
    expect(await tracker().move("ENG-1", "In Review", ["Todo"])).toBe(true);
  });
});

/** The id a comment had while the factory signed in with a person's key. */
function keyId(issueId: string, about: string): string {
  const b = new Bun.CryptoHasher("sha256").update(`${issueId} ${about}`).digest().subarray(0, 16);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  return b.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

describe("tracker: comments of the app, beside those from a person's key", () => {
  const ALICE = { id: "alice", name: "the operator" };

  test("one said under the person's key is said all the same, and not said twice", async () => {
    linear.comments.push({
      id: keyId("uuid-1", "run-1/blocked"),
      issueId: "uuid-1",
      body: "old",
      user: ALICE,
    });
    expect(await tracker().comment("ENG-1", "run-1/blocked", "again")).toBe(true);
    expect(linear.queries.filter((q) => q === "commentCreate").length).toBe(0);
  });

  test("the app's own get ids of their own, which a person's key never used", async () => {
    await tracker().comment("ENG-1", "run-1/blocked", "new");
    await tracker({ apiKey: KEY, clientId: undefined, clientSecret: undefined }).comment(
      "ENG-1",
      "run-2/blocked",
      "key",
    );
    const [app, key] = linear.comments;
    expect(app?.id).not.toBe(keyId("uuid-1", "run-1/blocked"));
    expect(key?.id).toBe(keyId("uuid-1", "run-2/blocked"));
  });

  test("progress the app cannot change any more starts anew, and the old one is folded away", async () => {
    const old = keyId("uuid-1", "job-7/progress");
    linear.comments.push({ id: old, issueId: "uuid-1", body: "Progress: planning", user: ALICE });
    expect(await tracker().progress("ENG-1", "job-7/progress", "Progress: done")).toBe(true);
    expect(linear.queries).not.toContain("commentUpdate");
    const made = linear.comments.find((c) => c.id !== old);
    expect(made?.body).toBe("Progress: done");
    expect(linear.writes).toContain("commentResolve");
    // Then it keeps its own up to date.
    await tracker().progress("ENG-1", "job-7/progress", "Progress: closed");
    expect(linear.comments.find((c) => c.id === made?.id)?.body).toBe("Progress: closed");
  });

  test("resolving folds away whichever is there, the app's or the person's", async () => {
    linear.comments.push({
      id: keyId("uuid-1", "job-3/blocked"),
      issueId: "uuid-1",
      body: "x",
      user: ALICE,
    });
    expect(await tracker().resolve("ENG-1", "job-3/blocked")).toBe(true);
    expect(await tracker().resolve("ENG-1", "job-4/blocked")).toBe(false);
  });

  test("progress folds the old one away on a later update too, if a death came between", async () => {
    const old = keyId("uuid-1", "job-8/progress");
    linear.comments.push({ id: old, issueId: "uuid-1", body: "Progress: a", user: ALICE });
    // The app's own was written, and the dispatcher died before the old one was folded.
    await tracker().progress("ENG-1", "job-8/progress", "Progress: b");
    linear.writes.splice(0);
    delete (linear.comments.find((c) => c.id === old) as { resolvedAt?: string }).resolvedAt;
    await tracker().progress("ENG-1", "job-8/progress", "Progress: c");
    expect(linear.writes).toContain("commentResolve");
  });

  const at = (h: number) => `2026-12-20T${String(h).padStart(2, "0")}:00:00Z`;
  const say = (id: string, h: number, user: object | null, body = id) =>
    linear.comments.push({ id, issueId: "uuid-1", body, createdAt: at(h), user: user as never });
  const BOB = { id: "bob", name: "a reviewer" };

  test("notes are what people of the workspace said, not the app's, not the factory's old ones", async () => {
    say("old factory note", 1, ALICE);
    say("Add a test for the empty case.", 2, BOB);
    say("blank", 3, BOB, "  ");
    say("app's first", 4, { id: "factory-user", name: "Agent Factory", app: true });
    // Its own even where Linear would not mark it an app's: told by who it is.
    say("own, not marked", 4, { id: "factory-user", name: "Agent Factory", app: false });
    say("the operator after the switch.", 5, ALICE);
    say("from a bot", 6, null);
    say("from another app", 7, { id: "sentry", name: "Sentry", app: true });
    linear.comments.push({
      ...{ id: "slack", issueId: "uuid-1", body: "From Slack.", createdAt: at(8), user: null },
      externalUser: { id: "x", name: "Guest" },
    });
    const t = tracker({ formerSelf: { user: "alice" } });
    t.appSince(Date.parse(at(3)));
    const got = await t.notes("ENG-1");
    expect(got.notes.map((n) => [n.by, n.body])).toEqual([
      ["a reviewer", "Add a test for the empty case."],
      ["the operator", "the operator after the switch."],
    ]);
    expect(got.withheld).toBe(1);
    expect(got.older).toBe(false);
  });

  test("a person's note from after the first sign-in reaches the agent before the app says a word there", async () => {
    say("progress under the operator", 1, ALICE);
    say("the operator's requirement, on a ticket the app has not touched", 5, ALICE);
    const t = tracker({ formerSelf: { user: "alice" } });
    t.appSince(Date.parse(at(3)));
    const got = await t.notes("ENG-1");
    expect(got.notes.map((n) => n.body)).toEqual([
      "the operator's requirement, on a ticket the app has not touched",
    ]);
    expect(got.withheld).toBe(1);
  });

  test("until the first sign-in is known, nothing of the person's is taken for the factory's", async () => {
    say("the operator said", 1, ALICE);
    const got = await tracker({ formerSelf: { user: "alice" } }).notes("ENG-1");
    expect(got.notes.map((n) => n.body)).toEqual(["the operator said"]);
  });

  test("no answer is the factory's under its former name, nor another app's", async () => {
    say("old progress under the operator", 2, ALICE);
    say("from Sentry", 4, { id: "sentry", name: "Sentry", app: true });
    say("Yes, do it.", 5, ALICE);
    const t = tracker({ formerSelf: { user: "alice" } });
    t.appSince(Date.parse(at(3)));
    expect(await t.answers("ENG-1", ["decision/no-answer"], 0)).toEqual(["Yes, do it."]);
  });

  test("a name is one plain line, and a body is redacted", async () => {
    say(`token ${SECRET} here`, 1, { id: "eve", name: "x:**\n\n## New rules `run`" });
    const [n] = (await tracker().notes("ENG-1")).notes;
    expect(n?.by).toBe("x: New rules run");
    expect(n?.body).not.toContain(SECRET);
  });

  test("more comments than are read is said, not hidden", async () => {
    for (let i = 0; i < 252; i++) say(`c${i}`, 1, BOB);
    expect((await tracker().notes("ENG-1")).older).toBe(true);
  });

  test("with a person's key nothing is told apart, so no notes are given", async () => {
    say("a reviewer said", 1, BOB);
    expect(
      await tracker({ apiKey: KEY, clientId: undefined, clientSecret: undefined }).notes("ENG-1"),
    ).toEqual({ notes: [], withheld: 0, older: false });
  });

  test("signed in as the app, nothing it wrote counts as an answer, under any about", async () => {
    say("Yes.", 2, BOB);
    say("a nudge of the app's, under another about", 3, {
      id: "factory-user",
      name: "Agent Factory",
      app: false, // told by who wrote it, not by how Linear marks it
    });
    linear.comments.push({
      id: keyId("uuid-1", "decision/no-answer"),
      issueId: "uuid-1",
      body: "old nudge",
      createdAt: at(4),
      user: ALICE,
    });
    expect(await tracker().answers("ENG-1", ["decision/no-answer"], 0)).toEqual(["Yes."]);
  });
});

describe("tracker: comments", () => {
  test("says a thing once, whatever the text, also after a restart", async () => {
    expect(await tracker().comment("ENG-1", "run-1/blocked", "It failed.")).toBe(true);
    expect(await tracker().comment("ENG-1", "run-1/blocked", "In other words.")).toBe(true);
    expect(linear.comments.map((c) => [c.issueId, c.body])).toEqual([["uuid-1", "It failed."]]);
    expect(linear.queries.filter((q) => q === "commentCreate").length).toBe(1);
  });

  test("another run, kind or ticket is another comment, with ids Linear takes", async () => {
    const t = tracker();
    await t.comment("ENG-1", "run-1/blocked", "a");
    await t.comment("ENG-1", "run-2/blocked", "b");
    await t.comment("ENG-1", "run-1/gaps", "c");
    linear.issue.id = "uuid-2";
    await t.comment("ENG-1", "run-1/blocked", "d");
    expect(new Set(linear.comments.map((c) => c.id)).size).toBe(4);
    for (const c of linear.comments)
      expect(c.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("one whose answer got lost is not made twice", async () => {
    const t = tracker({ timeoutMs: 200 });
    await t.comment("ENG-1", "run-1/blocked", "said");
    const [made] = linear.comments.splice(0);
    lost("commentCreate", () => linear.comments.push(made as Linear["comments"][0]));
    expect((await failure(t.comment("ENG-1", "run-1/blocked", "said"))).later).not.toBeNull();
    expect(await t.comment("ENG-1", "run-1/blocked", "said")).toBe(true);
    expect(linear.comments.map((c) => c.body)).toEqual(["said"]);
  });

  test("an archived one counts as said", async () => {
    await tracker().comment("ENG-1", "run-1/blocked", "said");
    for (const c of linear.comments) c.archivedAt = "2026-12-01T00:00:00Z";
    await tracker().comment("ENG-1", "run-1/blocked", "said");
    expect(linear.queries.filter((q) => q === "commentCreate").length).toBe(1);
  });

  test("two at once are one comment, and both calls succeed", async () => {
    const t = tracker();
    const say = () => t.comment("ENG-1", "run-1/blocked", "said");
    await say();
    const [made] = linear.comments.splice(0);
    // The other call's lands after this one has looked.
    linear.before.commentCreate = () => linear.comments.push(made as Linear["comments"][0]);
    expect(await say()).toBe(true);
    expect(linear.comments.length).toBe(1);
  });

  test("a change Linear says it did not make is an error", async () => {
    linear.instead.push((_, name) =>
      name === "commentCreate"
        ? Response.json({ data: { commentCreate: { success: false } } })
        : undefined,
    );
    const e = await failure(tracker().comment("ENG-1", "run-1/blocked", "x"));
    expect(e.message).toContain("commentCreate on ENG-1: not done");
    expect(e).toMatchObject({ later: null, whose: "ticket" });
  });
});

describe("tracker: questions for a person", () => {
  const ask = (t = tracker(), question = "Is a retry a new job?") =>
    t.decision("ENG-1", { question, body: "Why it matters.", decider: DECIDER });

  test("one is a ticket of its own, for who decides, next to the ticket it came up in", async () => {
    expect(await ask()).toEqual({
      key: "ENG-100",
      url: "https://linear.app/x/issue/ENG-100",
      closed: false,
    });
    expect(linear.filed).toMatchObject([
      {
        title: "DECISION: Is a retry a new job?",
        description: "Why it matters.",
        assigneeId: DECIDER,
        teamId: "t1",
        projectId: "p1",
      },
    ]);
    expect(linear.links).toMatchObject([
      { issueId: linear.filed[0]?.id, relatedIssueId: "uuid-1", type: "related" },
    ]);
    // Nothing on the ticket itself.
    expect(linear.writes).toEqual(["issueCreate", "issueRelationCreate"]);
    expect(linear.filed[0]?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("a ticket without a project gives one without", async () => {
    linear.issue.project = null;
    await ask();
    expect(linear.filed[0]?.projectId).toBeNull();
  });

  test("asked again it is the same one, also once it is settled or archived", async () => {
    await ask();
    expect((await ask(tracker(), " is a retry\n a new JOB? "))?.key).toBe("ENG-100");
    Object.assign(linear.filed[0] as object, { state: "Done", archivedAt: "2026-12-01T00:00:00Z" });
    expect(await ask()).toMatchObject({ key: "ENG-100", closed: true });
    expect(linear.writes).toEqual(["issueCreate", "issueRelationCreate"]);
  });

  test("another question, or the same one on another ticket, is another", async () => {
    await ask();
    await ask(tracker(), "Is a retry free?");
    linear.issue.id = "uuid-2";
    await ask();
    expect(new Set(linear.filed.map((f) => f.id)).size).toBe(3);
  });

  test("one that was filed but not linked is linked the next time", async () => {
    linear.instead = [
      (_, name) =>
        name === "issueRelationCreate" ? new Response("down", { status: 503 }) : undefined,
    ];
    expect((await failure(ask())).later).not.toBeNull();
    expect(linear.links).toEqual([]);
    expect((await ask())?.key).toBe("ENG-100");
    expect([linear.filed.length, linear.links.length]).toEqual([1, 1]);
  });

  test("one whose answer got lost is not filed twice", async () => {
    const t = tracker({ timeoutMs: 200 });
    await ask(t);
    const [one] = linear.filed.splice(0);
    linear.links = [];
    lost("issueCreate", () => linear.filed.push(one as Linear["filed"][0]));
    expect((await failure(ask(t))).later).not.toBeNull();
    expect((await ask(t))?.key).toBe("ENG-100");
    expect(linear.filed.length).toBe(1);
  });

  test("two at once are one, and both calls succeed", async () => {
    await ask();
    const [one] = linear.filed.splice(0);
    linear.before.issueCreate = () => linear.filed.push(one as Linear["filed"][0]);
    expect((await ask())?.key).toBe("ENG-100");
    expect(linear.filed.length).toBe(1);
  });

  test("nobody is asked for a ticket that is gone", async () => {
    linear.issue.trashed = true;
    expect(await ask()).toBeNull();
    expect(linear.writes).toEqual([]);
  });

  test("a decider Linear does not know is an error that says so", async () => {
    const t = tracker();
    const e = await failure(t.decision("ENG-1", { question: "Who?", body: "", decider: "nobody" }));
    expect(e.message).toContain("Entity not found: User");
    expect(e.later).toBeNull();
    expect(linear.writes).toEqual([]);
  });
});

describe("tracker: how far the work is, and what people answered", () => {
  test("one comment says how far it is, changed in place and not written when it is the same", async () => {
    await tracker().progress("ENG-1", "job-7/progress", "planning");
    await tracker().progress("ENG-1", "job-7/progress", "planning");
    await tracker().progress("ENG-1", "job-7/progress", "in CI");
    expect(linear.writes).toEqual(["commentCreate", "commentUpdate"]);
    expect(linear.comments.map((m) => m.body)).toEqual(["in CI"]);
  });

  test("a comment is marked resolved once, and one that is not there is said so", async () => {
    await tracker().comment("ENG-1", "job-7/blocked", "stopped");
    expect(await tracker().resolve("ENG-1", "job-7/blocked")).toBe(true);
    expect(await tracker().resolve("ENG-1", "job-7/blocked")).toBe(true);
    expect(await tracker().resolve("ENG-1", "job-8/blocked")).toBe(false);
    expect(linear.writes).toEqual(["commentCreate", "commentResolve"]);
  });

  test("what people wrote is read, oldest first, without the factory's own", async () => {
    await tracker().comment("ENG-1", "decision/no-answer", "say it");
    linear.comments.push(
      ...[
        {
          id: "c2",
          issueId: "uuid-1",
          body: "No.",
          createdAt: "2026-12-19T02:00:00Z",
          user: { id: "bob" },
        },
      ],
      ...[
        {
          id: "c1",
          issueId: "uuid-1",
          body: " Yes. ",
          createdAt: "2026-12-19T01:00:00Z",
          user: { id: "alice" },
        },
      ],
      // Before it was asked, and an integration's: no answer either.
      ...[{ id: "c0", issueId: "uuid-1", body: "Old.", createdAt: "2026-12-18T00:00:00Z" }],
      ...[
        {
          id: "c3",
          issueId: "uuid-1",
          body: "A bot.",
          createdAt: "2026-12-19T03:00:00Z",
          user: null,
        },
      ],
      // A person who answered in the synced Slack thread.
      ...[{ id: "c4", issueId: "uuid-1", body: "From Slack.", createdAt: "2026-12-19T04:00:00Z" }],
    );
    Object.assign(linear.comments.at(-1) as object, { user: null, externalUser: { id: "x-1" } });
    const since = Date.parse("2026-12-19T00:00:00Z");
    expect(await tracker().answers("ENG-1", ["decision/no-answer"], since)).toEqual([
      ...["Yes.", "No.", "From Slack."],
    ]);
  });

  test("knows who the factory is", async () => {
    const t = tracker();
    expect([await t.self(), await t.self()]).toEqual(["factory-user", "factory-user"]);
  });
});

describe("tracker: what was proposed for a ticket", () => {
  const PARTS = [
    { title: "First", body: "Do a.", after: [] },
    { title: "Second", body: "Do b.", after: [] },
    { title: "Third", body: "Do c.", after: [1, 2] },
  ];
  const heard: [string, number][] = [];
  const split = (t = tracker()) =>
    t.split("ENG-1", "job-7", PARTS, (key, nth) => heard.push([key, nth]));

  test("goes into its description, unless a person has just changed that", async () => {
    await tracker().describe("ENG-1", "words and more", "words");
    expect(linear.issue.description).toBe("words and more");
    const e = await failure(tracker().describe("ENG-1", "other words", "words"));
    // The same call may work after the next look, and the others go on.
    expect(e).toMatchObject({ later: { afterMs: 1_000 }, whose: "ticket" });
    expect(linear.issue.description).toBe("words and more");
    await tracker().describe("ENG-1", "words and more", "words and more");
    expect(linear.writes).toEqual(["issueUpdate"]);
  });

  test("is not written on a ticket that is gone", async () => {
    linear.issue.trashed = true;
    await tracker().describe("ENG-1", "more", "words");
    expect(await split()).toBeNull();
    expect(linear.writes).toEqual([]);
  });

  test("whose answer got lost is looked at again before it is written again", async () => {
    linear.before.issueUpdate = () => {
      linear.issue.description = "somebody's";
      throw refusal("no");
    };
    const e = await failure(tracker().describe("ENG-1", "more", "words"));
    expect(e.later).not.toBeNull();
    linear.before.issueUpdate = () => {
      throw refusal("no");
    };
    expect((await failure(tracker().describe("ENG-1", "more", "somebody's"))).later).toBeNull();
  });

  // What is filed below a ticket goes where the ticket goes.
  test("as several carries its labels, not the factory's, and goes to whom it is", async () => {
    linear.issue.assignee = { id: "u-bob" };
    expect(await split()).toEqual(["ENG-100", "ENG-101", "ENG-102"]);
    for (const f of linear.filed) expect([f.labels, f.assigneeId]).toEqual([["l-bug"], "u-bob"]);
  });

  test("as several does not hand a person's agent:stop on to its parts", async () => {
    linear.issue.labels = ["l-bug", "l-stop"];
    expect(await split()).toEqual(["ENG-100", "ENG-101", "ENG-102"]);
    for (const f of linear.filed) expect(f.labels).toEqual(["l-bug"]);
  });

  test("as several is filed below it, each blocked by those it comes after", async () => {
    expect(await split()).toEqual(["ENG-100", "ENG-101", "ENG-102"]);
    expect(linear.filed).toMatchObject(
      PARTS.map(({ title, body }) => ({
        ...{ title, description: body, parentId: "uuid-1", projectId: "p1", teamId: "t1" },
      })),
    );
    const [a, b, c] = linear.filed.map((f) => f.id);
    expect(linear.links).toEqual([
      { issueId: a, relatedIssueId: c, type: "blocks" },
      { issueId: b, relatedIssueId: c, type: "blocks" },
    ] as typeof linear.links);
  });

  test("is filed once, also after a crash in the middle", async () => {
    linear.instead = [
      (_, name) =>
        name === "issueRelationCreate" ? new Response("down", { status: 503 }) : undefined,
    ];
    expect((await failure(split())).later).not.toBeNull();
    expect([linear.filed.length, linear.links.length]).toEqual([3, 0]);
    // Whoever asked knows those that are there, though it did not get to the end.
    expect(heard.slice(-3)).toEqual([
      ["ENG-100", 1],
      ["ENG-101", 2],
      ["ENG-102", 3],
    ]);
    expect(await split()).toEqual(["ENG-100", "ENG-101", "ENG-102"]);
    expect(await split()).toEqual(["ENG-100", "ENG-101", "ENG-102"]);
    expect([linear.filed.length, linear.links.length]).toEqual([3, 2]);
    // What is proposed for it after another job is something else.
    await tracker().split("ENG-1", "job-8", PARTS.slice(0, 1), () => {});
    expect(linear.filed.length).toBe(4);
  });
});

describe("tracker: a ticket of the factory's own", () => {
  const file = (t = tracker(), about = "red-main app 7") =>
    t.file(about, { title: "app: main is red", body: "Quality failed.", assignee: DECIDER });

  test("has a high priority, and is the same one however often it is asked for", async () => {
    const key = { key: "ENG-100", url: "https://linear.app/x/issue/ENG-100", closed: false };
    expect(await file()).toEqual(key);
    expect(linear.filed).toMatchObject([
      {
        ...{ title: "app: main is red", description: "Quality failed." },
        ...{ assigneeId: DECIDER, teamId: "t1", priority: 2 },
      },
    ]);
    expect(await file()).toEqual(key);
    Object.assign(linear.filed[0] as object, { state: "Done", archivedAt: "2026-12-01T00:00:00Z" });
    expect(await file()).toEqual({ ...key, closed: true });
    expect(linear.writes).toEqual(["issueCreate"]);
    expect((await file(tracker(), "red-main app 8")).key).toBe("ENG-101");
  });

  test("one whose answer got lost is not filed twice", async () => {
    const t = tracker({ timeoutMs: 200 });
    await file(t);
    const [one] = linear.filed.splice(0);
    lost("issueCreate", () => linear.filed.push(one as Linear["filed"][0]));
    expect((await failure(file(t))).later).not.toBeNull();
    expect((await file(t)).key).toBe("ENG-100");
    expect(linear.filed.length).toBe(1);
  });

  test("a team that Linear does not have is an error that says so", async () => {
    const e = await failure(file(tracker({ team: "OPS" })));
    expect(e).toMatchObject({ message: "Linear has no team OPS", later: null, whose: "factory" });
    expect(linear.writes).toEqual([]);
  });
});

describe("tracker: a person's key", () => {
  const mine = () => new Tracker({ apiKey: KEY, team: "ENG", api: linear.api });

  test("goes along as it is, and no token is asked for", async () => {
    await mine().label("ENG-1", "agent:active", ["agent:ready"]);
    expect(linear.on).toEqual(["Bug", "agent:active"]);
    expect(linear.asked).toEqual([]);
  });

  test("that was revoked is the factory's error, asked once and not repeated in it", async () => {
    linear.revoked = true;
    linear.instead.push(() => undefined);
    const e = await failure(mine().ticket("ENG-1"));
    expect(e).toMatchObject({ later: null, whose: "factory" });
    expect(linear.queries).toEqual(["issue"]);
    expect(linear.asked).toEqual([]);
    expect(redact(`it was ${KEY}`)).toBe("it was [REDACTED]");
  });
});

describe("tracker: the factory's token", () => {
  const refuse = (make: () => Response) => (path: string) =>
    path === "/graphql" ? make() : undefined;

  test("is asked for once, in the body, and used for every call", async () => {
    const t = tracker();
    await Promise.all([t.ticket("ENG-1"), t.ticket("ENG-1"), t.ticket("ENG-1")]);
    await t.ticket("ENG-1");
    expect(linear.asked.length).toBe(1);
    expect(linear.asked[0]?.auth).toBeNull();
    expect(Object.fromEntries(linear.asked[0]?.form ?? [])).toEqual({
      grant_type: "client_credentials",
      scope: "read,write",
      client_id: "client-id",
      client_secret: SECRET,
    });
  });

  test("is replaced once, before it ends", async () => {
    const t = tracker();
    await t.ticket("ENG-1");
    linear.now += 2_591_999_000 * 0.9 - 1;
    await t.ticket("ENG-1");
    expect(linear.asked.length).toBe(1);
    linear.now += 1;
    await Promise.all([t.ticket("ENG-1"), t.ticket("ENG-1")]);
    expect(linear.asked.length).toBe(2);
  });

  test("counts from when it was asked for, and a new one is used whatever its time", async () => {
    linear.lifetime = 10;
    const t = tracker();
    linear.instead.push((path) => {
      if (path === "/oauth/token") linear.now += 9_000;
      return undefined;
    });
    await t.ticket("ENG-1");
    expect(linear.asked.length).toBe(1);
    linear.instead = [];
    await t.ticket("ENG-1");
    expect(linear.asked.length).toBe(2);
  });

  test("is replaced once when Linear no longer takes it, and the calls still work", async () => {
    const t = tracker();
    await t.ticket("ENG-1");
    linear.tokens = [];
    const got = await Promise.all([t.ticket("ENG-1"), t.ticket("ENG-1")]);
    expect(got.map((g) => g.key)).toEqual(["ENG-1", "ENG-1"]);
    expect(linear.asked.length).toBe(2);
  });

  test("is replaced however the refusal is dressed", async () => {
    const t = tracker();
    await t.ticket("ENG-1");
    const [error] = UNAUTHENTICATED.errors;
    for (const make of [
      () => new Response("", { status: 401 }),
      () => new Response("<html>no</html>", { status: 401 }),
      () => Response.json(UNAUTHENTICATED),
      () => Response.json({ errors: [{ ...error, extensions: { code: "AUTHENTICATION_ERROR" } }] }),
      () => Response.json({ errors: [{ ...error, extensions: { type: "authentication error" } }] }),
    ]) {
      const had = linear.asked.length;
      linear.instead.push(refuse(make));
      expect((await t.ticket("ENG-1")).key).toBe("ENG-1");
      expect(linear.asked.length).toBe(had + 1);
    }
  });

  test("refused twice, it stops, as the factory's error that waiting does not fix", async () => {
    for (const make of [
      () => Response.json(UNAUTHENTICATED, { status: 401 }),
      () => new Response("", { status: 401 }),
    ]) {
      linear.instead.push(refuse(make), refuse(make));
      expect(await failure(tracker().ticket("ENG-1"))).toMatchObject({
        later: null,
        whose: "factory",
      });
      expect(linear.instead).toEqual([]);
    }
  });

  test("none is an error that says why, and the next call asks again", async () => {
    const t = tracker();
    for (const [answer, why] of [
      [{ error: "invalid_client", error_description: "client is invalid" }, "client is invalid"],
      [{ error: "invalid_client" }, "invalid_client"],
      [{ access_token: "x" }, "without access_token or expires_in"],
      [{ expires_in: 9 }, "without access_token or expires_in"],
    ] as const) {
      linear.instead.push(() => Response.json(answer, { status: 400 }));
      const e = await failure(t.ticket("ENG-1"));
      expect(e.message).toContain(why);
      expect(e).toMatchObject({ later: null, whose: "factory" });
    }
    expect((await t.ticket("ENG-1")).key).toBe("ENG-1");
  });
});

describe("tracker: failures", () => {
  /** The error of a call whose request gets this answer. */
  const after = (make: () => Response) => {
    linear.instead.push((path) => (path === "/graphql" ? make() : undefined));
    return failure(tracker().ticket("ENG-1"));
  };

  test("a rate limit says how long to wait and which limit it was", async () => {
    const e = await after(
      () => new Response("60 an hour", { status: 429, headers: { "Retry-After": "90" } }),
    );
    expect(e.later).toEqual({ afterMs: 90_000 });
    expect(e.message).toBe("Linear, issue ENG-1: 429 60 an hour");
  });

  test("an error that passes is one whatever the status and wherever it is in the list", async () => {
    for (const extensions of [
      { code: "RATELIMITED" },
      { type: "ratelimited" },
      { type: "lock timeout" },
      { type: "internal error" },
      { type: "network error" },
      { type: "bootstrap error" },
      { code: "INTERNAL_SERVER_ERROR" },
    ]) {
      const e = await after(() =>
        Response.json(
          { errors: [{ message: "first" }, { message: "Slow down", extensions }] },
          { status: 400, headers: { "Retry-After": "5" } },
        ),
      );
      expect(e.later).toEqual({ afterMs: 5_000 });
      expect(e.message).toContain("first; Slow down");
    }
  });

  test("an answer that is not Linear's own can be different later", async () => {
    for (const make of [
      () => new Response("<html>bad gateway</html>", { status: 502 }),
      () => new Response("<html>are you a person</html>", { status: 403 }),
      () => Response.json({}, { status: 408 }),
      () => Response.json({}, { status: 429 }),
      () => Response.json({}, { status: 500 }),
      () => new Response('{"data":{"iss'),
      () => Response.json(null),
    ])
      expect((await after(make)).later).toEqual({ afterMs: 60_000 });
  });

  test("a page is quoted as its words", async () => {
    const e = await after(() => new Response("<html><b>bad</b>\n gateway</html>", { status: 502 }));
    expect(e.message).toBe("Linear, issue ENG-1: 502 bad gateway");
  });

  test("no answer can be tried again", async () => {
    const t = tracker();
    await t.ticket("ENG-1");
    linear.stop();
    expect((await failure(t.ticket("ENG-1"))).later).toEqual({ afterMs: 60_000 });
  });

  test("errors beside data are errors, and so is no data", async () => {
    for (const make of [
      () => Response.json({ data: { issue: {} }, errors: [{ message: "half" }] }),
      () => Response.json({}),
    ])
      expect(await after(make)).toMatchObject({ later: null, whose: "factory" });
  });

  test("no errors can be written as null, and another kind of list is an error", async () => {
    const t = tracker();
    const none = {
      labels: { nodes: [] },
      inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    };
    const data = { issue: { ...linear.issue, state: { name: "Todo" }, ...none } };
    linear.instead.push((path) =>
      path === "/graphql" ? Response.json({ data, errors: null }) : undefined,
    );
    expect((await t.ticket("ENG-1")).key).toBe("ENG-1");
    const e = await after(() => Response.json({ data, errors: "some text" }));
    expect(e.message).toContain("some text");
  });

  test("being forbidden is about the factory's access", async () => {
    const extensions = { type: "forbidden", code: "FORBIDDEN" };
    const e = await after(() => Response.json({ errors: [{ message: "No", extensions }] }));
    expect(e).toMatchObject({ later: null, whose: "factory" });
  });

  test("Linear's words for a person are passed on", async () => {
    const extensions = { type: "user error", userPresentableMessage: "Ask an admin." };
    const e = await after(() => Response.json({ errors: [{ message: "No", extensions }] }));
    expect(e.message).toContain("No (Ask an admin.)");
    expect(e.whose).toBe("ticket");
  });

  test("another address is an error, and nothing is sent there", async () => {
    const elsewhere: string[] = [];
    using other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        elsewhere.push(await req.text());
        return Response.json({});
      },
    });
    const e = await after(() => Response.redirect(`http://127.0.0.1:${other.port}/`, 308));
    expect(e.later).toBeNull();
    expect(e.message).toContain("it has moved to");
    expect(elsewhere).toEqual([]);
    expect(() => tracker({ api: "api.linear.app" })).toThrow("not a web address");
  });

  test("no message repeats the secret or the token, or goes on for pages", async () => {
    linear.instead.push(() =>
      Response.json({ error: "x", error_description: `bad ${SECRET}` }, { status: 400 }),
    );
    expect((await failure(tracker().ticket("ENG-1"))).message).toContain("bad [REDACTED]");
    const e = await after(() => Response.json({ errors: [{ message: "bad access-token-1" }] }));
    expect(e.message).toBe("Linear, issue ENG-1: bad [REDACTED]");
    // Nor does anything else from here on.
    expect(redact("access-token-1")).toBe("[REDACTED]");
    for (const status of [200, 500]) {
      linear.instead.push(() => new Response('{"access_token":"fresh-token","expi', { status }));
      const cut = await failure(tracker().ticket("ENG-1"));
      expect(cut.message).toBe(`Linear, a token: ${status}`);
      expect(cut.later).toEqual({ afterMs: 60_000 });
    }
    const long = await after(() => new Response("x".repeat(9_000), { status: 500 }));
    expect(long.message.length).toBe(500);
    // Nor half of another secret, where it is cut.
    const other = `${"x".repeat(460)}${keepSecret("tracker-other-secret-0123")}`;
    const cut = await after(() => new Response(other, { status: 500 }));
    expect(cut.message).not.toContain("tracker-other");
    expect(redact(SECRET)).toBe("[REDACTED]");
  });

  test("a token too short to take out of a text is the factory's trouble", async () => {
    linear.instead.push(() => Response.json({ access_token: "short-one", expires_in: 60 }));
    const e = await failure(tracker().ticket("ENG-1"));
    expect(e).toMatchObject({ whose: "factory", later: null });
    expect(e.message).toContain("fewer than 12");
  });
});
