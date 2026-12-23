import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { toAdf } from "../adf";
import { JiraTracker } from "../jira";
import { TrackerError } from "../providers";
import { FakeJira, SELF } from "./jira-fake";

let jira: FakeJira;
let t: JiraTracker;
/** The tracker with a short wait for search to show what it filed. */
class Quick extends JiraTracker {
  protected override seenWait = { tries: 5, everyMs: 1 };
}
const quick = () =>
  new Quick({
    ...{ site: jira.url, email: "bot@example.com", token: "jira-token-0123456789" },
    project: "ACME",
  });
beforeEach(() => {
  jira = new FakeJira().start();
  t = quick();
});
afterEach(() => jira.stop());

const writes = () =>
  jira.requests.filter((r) => r.method !== "GET" && !r.path.includes("/search/"));

describe("reading a ticket", () => {
  test("its fields, as the dispatcher reads a Linear one", async () => {
    const i = jira.add({
      summary: "Do the thing",
      description: toAdf("## Goal\n\n- one"),
      labels: ["agent:ready", "backend"],
      assignee: "acct-bob",
    });
    expect(await t.ticket(i.key)).toEqual({
      id: i.id,
      key: "ACME-1",
      title: "Do the thing",
      url: `${jira.url}/browse/ACME-1`,
      description: "## Goal\n\n- one",
      state: "To Do",
      closed: false,
      end: null,
      creator: "acct-person",
      assignee: "acct-bob",
      labels: ["agent:ready", "backend"],
      project: "Agent Factory proof",
      gone: false,
      before: [],
    });
  });

  test("what blocks it is each Blocks link that names it as the blocked one", async () => {
    const blocker = jira.add({ status: "Done", resolution: "Done" });
    const open = jira.add();
    const blocked = jira.add();
    const after = jira.add();
    jira.links.push({ type: "Blocks", inward: blocker.key, outward: blocked.key });
    jira.links.push({ type: "Blocks", inward: open.key, outward: blocked.key });
    // It blocks this one: not one of those before it.
    jira.links.push({ type: "Blocks", inward: blocked.key, outward: after.key });
    jira.links.push({ type: "Relates", inward: after.key, outward: blocked.key });
    expect((await t.ticket(blocked.key)).before).toEqual([
      { key: blocker.key, is: "done" },
      { key: open.key, is: "open" },
    ]);
  });

  test("how it ended: done, or dropped by a resolution that is not the work", async () => {
    const done = jira.add({ status: "Done", resolution: "Done" });
    const wont = jira.add({ status: "Done", resolution: "Won't Do" });
    const dup = jira.add({ status: "Done", resolution: "Duplicate" });
    const bare = jira.add({ status: "Done" });
    expect((await t.ticket(done.key)).end).toBe("done");
    expect((await t.ticket(wont.key)).end).toBe("dropped");
    expect((await t.ticket(dup.key)).end).toBe("dropped");
    expect((await t.ticket(bare.key)).end).toBe("done");
    expect((await t.ticket(wont.key)).closed).toBe(true);
  });

  test("a key Jira does not have is the ticket's error", async () => {
    const e = await t.ticket("ACME-99").catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.whose).toBe("ticket");
  });

  test("a 404 from a sign-in Jira refuses is the factory's, not a ticket gone", async () => {
    jira.add();
    jira.next.push({ match: "GET /rest/api/3/issue/ACME-1", status: 404 });
    jira.next.push({ match: "GET /rest/api/3/myself", status: 401 });
    const e = await t.label("ACME-1", "agent:active", ["agent:ready"]).catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.whose).toBe("factory");
  });

  test("the tickets with a label, colon and all", async () => {
    jira.add({ labels: ["agent:ready"] });
    jira.add({ labels: ["agent:active"] });
    jira.add({ labels: ["agent:ready"] });
    expect(await t.labelled("agent:ready")).toEqual(["ACME-3", "ACME-1"]);
    const search = jira.requests.find((r) => r.path.includes("/search/jql"));
    const { jql } = (search?.body ?? { jql: "" }) as { jql: string };
    expect(jql).toContain('labels = "agent:ready"');
    expect(jql).toContain('project = "ACME"');
  });

  test("past a page of search, the next page is read, up to 250", async () => {
    for (let n = 0; n < 260; n++) jira.add({ labels: ["agent:stop"] });
    const keys = await t.labelled("agent:stop");
    expect(keys).toHaveLength(250);
    expect(new Set(keys).size).toBe(250);
  });
});

describe("labels", () => {
  test("the one wanted goes on and those over come off, one by one", async () => {
    const i = jira.add({ labels: ["agent:ready", "backend"] });
    expect(await t.label(i.key, "agent:active", ["agent:ready"])).toBe(true);
    expect(i.labels).toEqual(["backend", "agent:active"]);
    const put = writes().find((r) => r.method === "PUT");
    expect(put?.body).toEqual({
      update: { labels: [{ add: "agent:active" }, { remove: "agent:ready" }] },
    });
  });

  test("an agent label a person put there stays, and nothing is written", async () => {
    const i = jira.add({ labels: ["agent:blocked"] });
    expect(await t.label(i.key, "agent:active", ["agent:ready"])).toBe(false);
    expect(i.labels).toEqual(["agent:blocked"]);
    expect(writes()).toEqual([]);
  });

  test("already so, nothing is written", async () => {
    const i = jira.add({ labels: ["agent:active"] });
    expect(await t.label(i.key, "agent:active", ["agent:ready"])).toBe(true);
    expect(writes()).toEqual([]);
  });

  test("none at all takes the factory's off", async () => {
    const i = jira.add({ labels: ["agent:active", "x"] });
    expect(await t.label(i.key, null, ["agent:active"])).toBe(true);
    expect(i.labels).toEqual(["x"]);
  });

  test("a label that did not change after the write is said, to try later", async () => {
    const i = jira.add({ labels: ["agent:ready"] });
    jira.next.push({ match: "PUT /rest/api/3/issue/ACME-1", status: 204 });
    const e = await t.label(i.key, "agent:active", ["agent:ready"]).catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.later).not.toBeNull();
  });

  test("a gone ticket is false", async () => {
    expect(await t.label("ACME-40", "agent:active", [])).toBe(false);
    expect(await t.unstop("ACME-40")).toBe(false);
  });

  test("a person's stop comes off, and only it", async () => {
    const i = jira.add({ labels: ["agent:stop", "agent:active"] });
    expect(await t.unstop(i.key)).toBe(true);
    expect(i.labels).toEqual(["agent:active"]);
    expect(await t.unstop(i.key)).toBe(true);
    expect(writes()).toHaveLength(1);
  });
});

describe("the description", () => {
  test("written in place of what it said", async () => {
    const i = jira.add({ description: toAdf("old") });
    await t.describe(i.key, "new **text**", "old");
    expect((await t.ticket(i.key)).description).toBe("new **text**");
  });

  test("a person changed it since: thrown, nothing written", async () => {
    const i = jira.add({ description: toAdf("theirs") });
    const e = await t.describe(i.key, "new", "old").catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.later).toEqual({ afterMs: 1000 });
    expect(writes()).toEqual([]);
  });
});

describe("moving", () => {
  test("by the transition to the state wanted", async () => {
    const i = jira.add();
    expect(await t.move(i.key, "In Progress", ["To Do"])).toBe(true);
    expect(i.status).toBe("In Progress");
  });

  test("a person moved it elsewhere: false, and it stays", async () => {
    const i = jira.add({ status: "Done" });
    expect(await t.move(i.key, "In Progress", ["To Do"])).toBe(false);
    expect(i.status).toBe("Done");
  });

  test("a state the project lacks is the factory's to set up", async () => {
    const i = jira.add();
    const e = await t.move(i.key, "In Review", ["To Do"]).catch((x) => x);
    expect(e.message).toContain("Jira project ACME has no state In Review");
    expect(e.whose).toBe("factory");
  });

  test("a transition Jira took without moving it is said, to try later", async () => {
    const i = jira.add();
    jira.stuck = true;
    const e = await t.move(i.key, "In Progress", ["To Do"]).catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.later).toEqual({ afterMs: 60_000 });
  });
});

describe("comments", () => {
  test("once per about, whatever the text", async () => {
    const i = jira.add();
    expect(await t.comment(i.key, "run-1/blocked", "first")).toBe(true);
    expect(await t.comment(i.key, "run-1/blocked", "second")).toBe(true);
    expect(i.comments).toHaveLength(1);
    expect(i.comments[0]?.properties[0]?.key).toBe("af");
    await t.comment(i.key, "run-2/blocked", "other");
    expect(i.comments).toHaveLength(2);
  });

  test("progress is one comment, changed in place", async () => {
    const i = jira.add();
    await t.progress(i.key, "job-1/progress", "step 1");
    await t.progress(i.key, "job-1/progress", "step 2");
    await t.progress(i.key, "job-1/progress", "step 2");
    expect(i.comments).toHaveLength(1);
    expect(writes().filter((r) => r.method === "PUT")).toHaveLength(1);
  });

  test("resolving folds it away, keeping its text, once", async () => {
    const i = jira.add();
    await t.comment(i.key, "q", "a question");
    expect(await t.resolve(i.key, "q")).toBe(true);
    expect(i.comments[0]?.body.content[0]?.type).toBe("expand");
    expect(await t.resolve(i.key, "q")).toBe(true);
    expect(writes().filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(await t.resolve(i.key, "never")).toBe(false);
  });

  test("past a page of comments, the factory's own is still found", async () => {
    const i = jira.add();
    for (let n = 0; n < 150; n++) jira.comment(i.key, `note ${n}`);
    // On the second page of 100.
    await t.comment(i.key, "late", "mine");
    expect(await t.comment(i.key, "late", "again")).toBe(true);
    expect(i.comments.filter((c) => c.author.accountId === SELF)).toHaveLength(1);
  });

  test("notes are people's, not the factory's nor an app's", async () => {
    const i = jira.add();
    jira.comment(i.key, "second", undefined, "2026-12-23T10:00:00.000Z");
    jira.comment(
      i.key,
      "first",
      { accountId: "a2", displayName: "the operator\n# x", accountType: "atlassian" },
      "2026-12-23T09:00:00.000Z",
    );
    jira.comment(i.key, "a bot", {
      accountId: "a3",
      displayName: "Automation",
      accountType: "app",
    });
    await t.comment(i.key, "mine", "factory's");
    expect(await t.notes(i.key)).toEqual({
      notes: [
        { by: "the operator x", at: "2026-12-23T09:00:00.000Z", body: "first" },
        { by: "a reviewer", at: "2026-12-23T10:00:00.000Z", body: "second" },
      ],
      withheld: 0,
      older: false,
    });
  });

  test("answers are people's since the question, not the factory's own", async () => {
    const i = jira.add();
    jira.comment(i.key, "before", undefined, "2026-12-01T00:00:00.000Z");
    await t.comment(i.key, "q1", "the question");
    jira.comment(i.key, "the answer", undefined, "2026-12-23T00:00:00.000Z");
    expect(await t.answers(i.key, ["q1"], Date.parse("2026-12-10T00:00:00.000Z"))).toEqual([
      "the answer",
    ]);
  });
});

describe("filing", () => {
  test("parts are subtasks, blocked as told, once per about", async () => {
    const i = jira.add({ labels: ["backend", "agent:active", "agent:stop"], assignee: "acct-bob" });
    const heard: string[] = [];
    const parts = [
      { title: "one", body: "b1", after: [] },
      { title: "two", body: "b2", after: [1] },
    ];
    const keys = await t.split(i.key, "plan-1", parts, (k) => heard.push(k));
    expect(keys).toEqual(["ACME-2", "ACME-3"]);
    expect(heard).toEqual(keys as string[]);
    const two = jira.issues.get("ACME-3");
    expect(two?.parent).toBe(i.key);
    expect(two?.type).toBe("Subtask");
    expect(two?.assignee).toBe("acct-bob");
    expect(two?.labels.filter((l) => !l.startsWith("af-"))).toEqual(["backend"]);
    expect((await t.ticket("ACME-3")).before).toEqual([{ key: "ACME-2", is: "open" }]);
    // Asked again, nothing new: not even while search lags.
    jira.searchLag = true;
    expect(await t.split(i.key, "plan-1", parts, () => {})).toEqual(keys);
    expect(jira.issues.size).toBe(3);
    expect(jira.links).toHaveLength(1);
  });

  test("a decision is a ticket of its own, related, filed once", async () => {
    const i = jira.add();
    const d = {
      question: "Which  way?",
      body: "Two ways.",
      decider: "acct-alice",
      about: "job-1/q",
    };
    const filed = await t.decision(i.key, d);
    expect(filed).toEqual({ key: "ACME-2", url: `${jira.url}/browse/ACME-2`, closed: false });
    expect(jira.issues.get("ACME-2")?.summary).toBe("DECISION: Which way?");
    expect(jira.issues.get("ACME-2")?.assignee).toBe("acct-alice");
    jira.searchLag = true;
    expect(await t.decision(i.key, d)).toEqual(filed);
    expect(jira.issues.size).toBe(2);
    expect(jira.links).toEqual([{ type: "Relates", inward: "ACME-2", outward: i.key }]);
    expect(await t.decision("ACME-40", d)).toBeNull();
  });

  test("trouble is a ticket of high priority, filed once per about", async () => {
    const a = await t.file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    const b = await t.file("disk", {
      title: "Disk full again",
      body: "b2",
      assignee: "acct-alice",
    });
    expect(b).toEqual(a);
    expect(jira.issues.get(a.key)?.priority).toBe("High");
  });

  test("filed again while search has not caught up, it is still filed once", async () => {
    jira.lagSearches = 50;
    const a = await t.file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    const b = await t.file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    expect(b.key).toBe(a.key);
    expect(jira.issues.size).toBe(1);
    expect(await t.template("T", "x")).toBe("written");
    expect(await t.template("T", "x")).toBe("there");
    expect(jira.issues.size).toBe(2);
  });

  test("a dispatcher started again just after a filing finds it: filing waits for search", async () => {
    jira.lagSearches = 3;
    const a = await t.file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    const b = await quick().file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    expect(b.key).toBe(a.key);
    expect(jira.issues.size).toBe(1);
  });

  test("the template is a ticket of the factory's, written only when its text changes", async () => {
    expect(await t.template("Agent ticket", "## Goal")).toBe("written");
    expect(await t.template("Agent ticket", "## Goal")).toBe("there");
    expect(await t.template("Agent ticket", "## Goal\n\n## Done when")).toBe("written");
    expect(jira.issues.size).toBe(1);
  });
});

describe("what Jira answered", () => {
  test("a rate limit is for later, after its Retry-After", async () => {
    jira.add();
    jira.next.push({
      match: "GET /rest/api/3/issue/ACME-1",
      status: 429,
      headers: { "Retry-After": "7" },
    });
    const e = await t.ticket("ACME-1").catch((x) => x);
    expect(e.later).toEqual({ afterMs: 7000 });
  });

  test("an outage is for later", async () => {
    jira.add();
    jira.next.push({ match: "GET /rest/api/3/issue/ACME-1", status: 503 });
    expect((await t.ticket("ACME-1").catch((x) => x)).later).toEqual({ afterMs: 60_000 });
  });

  test("a refusal is the factory's, and the token never shows", async () => {
    jira.add();
    jira.next.push({
      match: "GET /rest/api/3/issue/ACME-1",
      status: 403,
      body: { msg: "jira-token-0123456789" },
    });
    const e = await t.ticket("ACME-1").catch((x) => x);
    expect(e.whose).toBe("factory");
    expect(e.later).toBeNull();
    expect(e.message).not.toContain("jira-token-0123456789");
  });

  test("a site that does not answer is for later", async () => {
    jira.stop();
    expect((await t.ticket("ACME-1").catch((x) => x)).later).toEqual({ afterMs: 60_000 });
  });

  test("its own id is asked once", async () => {
    expect(await t.self()).toBe(SELF);
    expect(await t.self()).toBe(SELF);
    expect(jira.requests.filter((r) => r.path === "/rest/api/3/myself")).toHaveLength(1);
  });

  test.each([
    ["http://example.atlassian.net", "site is not a plain https address"],
    ["https://user@example.atlassian.net", "site is not a plain https address"],
  ])("a site %s is refused", (site, said) => {
    expect(
      () =>
        new JiraTracker({ site, email: "a@b.c", token: "jira-token-0123456789", project: "ACME" }),
    ).toThrow(said);
  });

  test("a project key that is not one is refused", () => {
    expect(
      () =>
        new JiraTracker({
          site: "https://x.net",
          email: "a@b.c",
          token: "t0123456789",
          project: "afp",
        }),
    ).toThrow("not a project's key: afp");
  });
});

describe("the reviews' cases", () => {
  test("a 404 while the factory may not browse the project is the factory's, not a ticket gone", async () => {
    jira.add();
    jira.browse = false;
    const e = await t.label("ACME-1", "agent:active", []).catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.whose).toBe("factory");
    expect(e.message).toContain("may not browse Jira project ACME");
  });

  test("a ticket of another project is at fault itself, and nothing is written on it", async () => {
    const other = jira.add({ project: "OPS", labels: ["agent:ready"] });
    const e = await t.ticket(other.key).catch((x) => x);
    expect(e.whose).toBe("ticket");
    expect(e.message).toContain("is not in Jira project ACME");
    expect(await t.comment(other.key, "x", "y").catch((x) => x)).toBeInstanceOf(TrackerError);
    expect(other.comments).toEqual([]);
  });

  test("a blocker closed without its work is dropped, by its resolution or its state", async () => {
    const wont = jira.add({ status: "Done", resolution: "Won't Do" });
    const byState = jira.add({ status: "Won't Do" });
    const done = jira.add({ status: "Done", resolution: "Done" });
    const blocked = jira.add();
    for (const b of [wont, byState, done])
      jira.links.push({ type: "Blocks", inward: b.key, outward: blocked.key });
    expect((await t.ticket(blocked.key)).before).toEqual([
      { key: wont.key, is: "dropped" },
      { key: byState.key, is: "dropped" },
      { key: done.key, is: "done" },
    ]);
    expect((await t.ticket(byState.key)).end).toBe("dropped");
  });

  test("the site's own names for its link types, issue types and priorities are used", async () => {
    jira.linkTypes = [
      { name: "Blocker", inward: "is blocked by", outward: "blocks" },
      { name: "Related", inward: "relates to", outward: "relates to" },
    ];
    jira.types = [
      { name: "Story", subtask: false },
      { name: "Sub-task", subtask: true },
    ];
    jira.priorities = ["P1 - Highest", "P2 - High", "P3"];
    const i = jira.add();
    const keys = await t.split(
      i.key,
      "p",
      [
        { title: "a", body: "", after: [] },
        { title: "b", body: "", after: [1] },
      ],
      () => {},
    );
    expect(jira.issues.get(keys?.[0] as string)?.type).toBe("Sub-task");
    expect(jira.links[0]?.type).toBe("Blocker");
    expect((await t.ticket(keys?.[1] as string)).before).toEqual([
      { key: keys?.[0] as string, is: "open" },
    ]);
    const f = await t.file("x", { title: "T", body: "b", assignee: "acct-alice" });
    expect(jira.issues.get(f.key)?.type).toBe("Story");
    expect(jira.issues.get(f.key)?.priority).toBe("P2 - High");
    await t.decision(i.key, { question: "Q?", body: "b", decider: "acct-alice" });
    expect(jira.links.some((l) => l.type === "Related")).toBe(true);
  });

  test("a project without what the factory needs is the factory's to set up", async () => {
    jira.types = [{ name: "Task", subtask: false }];
    const i = jira.add();
    const e = await t
      .split(i.key, "p", [{ title: "a", body: "", after: [] }], () => {})
      .catch((x) => x);
    expect(e.whose).toBe("factory");
    expect(e.message).toContain("has no subtask issue type");
    jira.types = [
      { name: "Task", subtask: false },
      { name: "Subtask", subtask: true },
    ];
    jira.linkTypes = [];
    expect((await t.ticket(i.key).catch((x) => x)).message).toContain('outward word is "blocks"');
  });

  test("a project that is not there is said, not read as no work", async () => {
    const wrong = new JiraTracker({
      ...{ site: jira.url, email: "bot@example.com", token: "jira-token-0123456789" },
      project: "NOPE",
    });
    const e = await wrong.labelled("agent:ready").catch((x) => x);
    expect(e.whose).toBe("factory");
    expect(e.message).toContain("Jira has no project NOPE");
  });

  test("what Jira refuses of the factory's request is the factory's, not the ticket's", async () => {
    jira.add();
    jira.next.push({
      match: "PUT /rest/api/3/issue/ACME-1",
      status: 400,
      body: { errors: { labels: "cannot be set" } },
    });
    const e = await t.label("ACME-1", "agent:active", []).catch((x) => x);
    expect(e.whose).toBe("factory");
    expect(e.later).toBeNull();
  });

  test("a state the workflow keeps this ticket from now is the ticket's, not the setup's", async () => {
    const i = jira.add();
    jira.offered = ["To Do"];
    const e = await t.move(i.key, "In Progress", ["To Do"]).catch((x) => x);
    expect(e.whose).toBe("ticket");
    expect(e.message).toContain("offers no way from To Do to In Progress");
  });

  test("a description the factory adds to keeps what a person put in it", async () => {
    const picture = { type: "mediaSingle", content: [{ type: "media", attrs: { id: "img" } }] };
    const i = jira.add({
      description: { type: "doc", version: 1, content: [...toAdf("Goal").content, picture] },
    });
    const was = (await t.ticket(i.key)).description;
    expect(was).toBe("Goal\n\n[attachment]");
    await t.describe(i.key, `${was}\n\n## Decided\n\nYes.`, was);
    expect(i.description?.content.map((n) => n.type)).toEqual([
      "paragraph",
      "mediaSingle",
      "heading",
      "paragraph",
    ]);
  });

  test("the template a person changed stays theirs until the factory's text changes", async () => {
    expect(await t.template("Agent ticket", "## Goal")).toBe("written");
    const tpl = [...jira.issues.values()][0] as typeof jira.issues extends Map<string, infer V>
      ? V
      : never;
    tpl.description = toAdf("## Goal\n\nA person's line.");
    expect(await quick().template("Agent ticket", "## Goal")).toBe("there");
    expect(tpl.description).toEqual(toAdf("## Goal\n\nA person's line."));
    expect(await quick().template("Agent ticket", "## Goal\n\n## Done when")).toBe("written");
  });

  test("a person's clone of a ticket the factory filed is never taken for it", async () => {
    const a = await t.file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    const tag = jira.issues.get(a.key)?.labels.find((l) => l.startsWith("af-")) as string;
    const clone = jira.add({ labels: [tag], creator: "acct-person" });
    expect((await quick().file("disk", { title: "x", body: "b", assignee: "k" })).key).toBe(a.key);
    // The factory's is deleted, and the clone left: a new one is filed, the clone kept as it is.
    jira.issues.delete(a.key);
    const again = await quick().file("disk", { title: "x", body: "b", assignee: "k" });
    expect(again.key).not.toBe(clone.key);
    expect(again.key).not.toBe(a.key);
  });

  test("a person's subtask that carries a part's tag is not taken for the part", async () => {
    const i = jira.add();
    const parts = [{ title: "a", body: "", after: [] }];
    const [mine] = (await t.split(i.key, "p", parts, () => {})) ?? [];
    const tag = jira.issues.get(mine as string)?.labels.find((l) => l.startsWith("af-")) as string;
    jira.issues.delete(mine as string);
    const theirs = jira.add({
      parent: i.key,
      type: "Subtask",
      labels: [tag],
      creator: "acct-person",
    });
    const [again] = (await quick().split(i.key, "p", parts, () => {})) ?? [];
    expect(again).not.toBe(theirs.key);
  });

  test("a part does not take on a tag of what the factory filed", async () => {
    const i = jira.add({ labels: ["af-0123456789abcdef", "backend"] });
    const [k] = (await t.split(i.key, "p", [{ title: "a", body: "", after: [] }], () => {})) ?? [];
    expect(
      jira.issues
        .get(k as string)
        ?.labels.filter((l) => l !== jira.issues.get(k as string)?.labels.at(-1)),
    ).toEqual(["backend"]);
  });

  test("a create whose answer was lost is found, not filed again", async () => {
    jira.next.push({ match: "POST /rest/api/3/issue", status: 503, after: true });
    const a = await t.file("lost", { title: "T", body: "b", assignee: "acct-alice" });
    expect(jira.issues.size).toBe(1);
    expect(a.key).toBe([...jira.issues.keys()][0] as string);
  });

  test("a comment whose answer was lost is not written again", async () => {
    const i = jira.add();
    jira.next.push({ match: `POST /rest/api/3/issue/${i.key}/comment`, status: 503, after: true });
    expect(await t.comment(i.key, "a", "b").catch((x) => x)).toBeInstanceOf(TrackerError);
    expect(await t.comment(i.key, "a", "b")).toBe(true);
    expect(i.comments).toHaveLength(1);
  });

  test("a transition, a label and a link whose answers were lost are done once", async () => {
    const i = jira.add({ labels: ["agent:ready"] });
    jira.next.push({
      match: `POST /rest/api/3/issue/${i.key}/transitions`,
      status: 503,
      after: true,
    });
    expect(await t.move(i.key, "In Progress", ["To Do"]).catch((x) => x)).toBeInstanceOf(
      TrackerError,
    );
    expect(await t.move(i.key, "In Progress", ["To Do"])).toBe(true);
    jira.next.push({ match: `PUT /rest/api/3/issue/${i.key}`, status: 503, after: true });
    expect(await t.label(i.key, "agent:active", ["agent:ready"]).catch((x) => x)).toBeInstanceOf(
      TrackerError,
    );
    expect(await t.label(i.key, "agent:active", ["agent:ready"])).toBe(true);
    expect(i.labels).toEqual(["agent:active"]);
    jira.next.push({ match: "POST /rest/api/3/issueLink", status: 503, after: true });
    const parts = [
      { title: "a", body: "", after: [] },
      { title: "b", body: "", after: [1] },
    ];
    expect(await t.split(i.key, "s", parts, () => {}).catch((x) => x)).toBeInstanceOf(TrackerError);
    await t.split(i.key, "s", parts, () => {});
    expect(jira.links).toHaveLength(1);
    expect(jira.issues.size).toBe(3);
  });

  test("past the newest comments read, it is the oldest that are left out", async () => {
    const i = jira.add();
    jira.comment(i.key, "the oldest");
    for (let n = 0; n < 5000; n++) jira.comment(i.key, `note ${n}`);
    jira.comment(i.key, "the newest");
    const notes = await t.notes(i.key);
    expect(notes.older).toBe(true);
    expect(notes.notes.at(-1)?.body).toBe("the newest");
    expect(notes.notes.some((n) => n.body === "the oldest")).toBe(false);
  });

  test("a service desk customer's comment is a person's", async () => {
    const i = jira.add();
    jira.comment(i.key, "from a customer", {
      accountId: "qm:1",
      displayName: "Customer",
      accountType: "customer",
    });
    expect((await t.notes(i.key)).notes.map((n) => n.body)).toEqual(["from a customer"]);
    expect(await t.answers(i.key, [])).toEqual(["from a customer"]);
  });

  test("the answers on a ticket that is gone are its error", async () => {
    const e = await t.answers("ACME-77", []).catch((x) => x);
    expect(e.whose).toBe("ticket");
  });

  test("more than 250 blockers are refused, not read in part", async () => {
    const blocked = jira.add();
    for (let n = 0; n < 251; n++)
      jira.links.push({ type: "Blocks", inward: jira.add().key, outward: blocked.key });
    expect((await t.ticket(blocked.key).catch((x) => x)).constructor.name).toBe("TooManyLinks");
  });
});

describe("the second reviews' cases", () => {
  test("a stop comment with a fold in it is folded away, as Jira takes it", async () => {
    const i = jira.add();
    await t.comment(
      i.key,
      "stop",
      ">>> What the factory couldn't accept (2)\n\n- one\n- two\n\n>>>",
    );
    expect(await t.resolve(i.key, "stop")).toBe(true);
    const over = i.comments[0]?.body.content[0];
    expect(over?.type).toBe("expand");
    expect(over?.content?.[0]?.type).toBe("nestedExpand");
  });

  test("a person's clone is not taken for a ticket whose making went unanswered", async () => {
    const a = await t.file("disk", { title: "Disk full", body: "b", assignee: "acct-alice" });
    const tag = jira.issues.get(a.key)?.labels.find((l) => l.startsWith("af-")) as string;
    jira.issues.delete(a.key);
    const clone = jira.add({ labels: [tag], creator: "acct-person" });
    // Not made, and refused as for later.
    jira.next.push({ match: "POST /rest/api/3/issue", status: 503 });
    const e = await quick()
      .file("disk", { title: "x", body: "b", assignee: "k" })
      .catch((x) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(jira.issues.get(clone.key)?.labels).toEqual([tag]);
    expect(jira.issues.size).toBe(1);
  });

  test("a project gone since the start is the factory's, not every ticket's", async () => {
    jira.add();
    jira.next.push({ match: "GET /rest/api/3/issue/ACME-1", status: 404 });
    jira.next.push({
      match: "GET /rest/api/3/mypermissions",
      status: 404,
      body: { errorMessages: ["Could not find project with provided key."] },
    });
    const e = await t.label("ACME-1", "agent:active", []).catch((x) => x);
    expect(e.whose).toBe("factory");
  });

  test("a decision on a ticket linked to another project's is filed", async () => {
    const i = jira.add();
    const other = jira.add({ project: "OPS" });
    jira.links.push({ type: "Relates", inward: other.key, outward: i.key });
    const filed = await t.decision(i.key, { question: "Q?", body: "b", decider: "acct-alice" });
    expect(filed?.key.startsWith("ACME-")).toBe(true);
  });

  test("a field one ticket gives that Jira refuses is that ticket's, not the factory's", async () => {
    const i = jira.add();
    jira.next.push({
      match: "POST /rest/api/3/issue",
      status: 400,
      body: { errorMessages: [], errors: { assignee: "User 'x' cannot be assigned issues." } },
    });
    const e = await t.decision(i.key, { question: "Q?", body: "b", decider: "x" }).catch((x) => x);
    expect(e.whose).toBe("ticket");
  });

  test("what the factory adds keeps a person's picture, when the text ends in a space", async () => {
    const picture = { type: "mediaSingle", content: [{ type: "media", attrs: { id: "img" } }] };
    const ends = { type: "paragraph", content: [{ type: "text", text: "Goal " }] };
    const i = jira.add({ description: { type: "doc", version: 1, content: [picture, ends] } });
    const was = (await t.ticket(i.key)).description;
    await t.describe(i.key, `${was.trim()}\n\n## Decided\n\nYes.`, was);
    expect(i.description?.content[0]?.type).toBe("mediaSingle");
  });

  test("a blocker opened again since its link was read is open", async () => {
    const blocker = jira.add({ status: "Done", resolution: "Done" });
    const blocked = jira.add();
    jira.links.push({ type: "Blocks", inward: blocker.key, outward: blocked.key });
    // Its link still says done; its own state no longer does.
    jira.next.push({
      match: "POST /rest/api/3/search/jql",
      status: 200,
      body: {
        issues: [
          {
            key: blocker.key,
            fields: { status: { name: "To Do", statusCategory: { key: "new" } }, resolution: null },
          },
        ],
      },
    });
    expect((await t.ticket(blocked.key)).before).toEqual([{ key: blocker.key, is: "open" }]);
  });

  test("a comment made while the pages are read is read once", async () => {
    const i = jira.add();
    for (let n = 0; n < 150; n++) jira.comment(i.key, `note ${n}`);
    jira.duringRead = (x) => {
      jira.duringRead = null;
      jira.comment(x.key, "said meanwhile");
    };
    const notes = await t.notes(i.key);
    const bodies = notes.notes.map((n) => n.body);
    expect(bodies.length).toBe(new Set(bodies).size);
  });
});
