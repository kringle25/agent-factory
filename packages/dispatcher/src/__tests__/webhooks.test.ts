import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepSecret } from "../secrets";
import { openDb, Store } from "../store";
import {
  checkWebhookTracker,
  parseWebhookConfig,
  readSenders,
  serveWebhooks,
  type WebhookConfig,
} from "../webhooks";

// Bodies are cut down from real ones to the fields that are read and those
// around them: the forge's from its own delivery log, the tracker's from
// https://linear.app/developers/webhooks and Linear's published schema, the CI
// run's from Forgejo's modules/structs (WorkflowRunPayload, ActionRun).
const SECRET = { tracker: "tracker-secret", forge: "forge-secret" };
const US = { tracker: "0e8a-us", forge: "agent-bot" };
const SHA = "aa974956e3674eee56580ba61e768dcdfac3aed3";
const repository = { id: 8, full_name: "Org/repo" };

const ticket = (over: object = {}) => ({
  action: "update",
  type: "Issue",
  actor: { id: "b5ea-person", type: "user", name: "A Person" },
  data: { id: "2174", identifier: "ENG-12", title: "x", labels: [{ name: "agent:ready" }] },
  updatedFrom: { labelIds: [] },
  webhookTimestamp: Date.now(),
  webhookId: "0000",
  ...over,
});
const pull = (over: object = {}) => ({
  action: "closed",
  number: 7,
  pull_request: { number: 7, merged: true, state: "closed" },
  repository,
  sender: { login: "a-person" },
  ...over,
});
const comment = (over: object = {}) => ({
  action: "created",
  is_pull: true,
  issue: { number: 7, title: "x" },
  comment: { body: "please change this" },
  repository,
  sender: { login: "a-person" },
  ...over,
});
const run = (over: object = {}) => ({
  action: "run_completed",
  run: {
    id: 6593,
    repository,
    commit_sha: SHA,
    status: "failure",
    trigger_user: { login: US.forge },
    ...over,
  },
});

let dir: string;
let store: Store;
let close: () => void;
let server: ReturnType<typeof serveWebhooks>;
let log: string[];
let deliveries: number;
let proofs: () => Response;
let release: () => Response;

const secretFile = (source: "tracker" | "forge", text: string = SECRET[source]) => {
  const path = join(dir, source);
  writeFileSync(path, `${text}\n`);
  return path;
};
const both = () => ({
  tracker: { secretFile: secretFile("tracker"), self: US.tracker },
  forge: { secretFile: secretFile("forge"), self: US.forge },
});
const serve = async (senders: WebhookConfig["senders"]) => {
  const say = (m: string) => log.push(m);
  const read = await readSenders({ port: 0, senders }, say);
  await server?.stop(true);
  server = serveWebhooks(
    0,
    read,
    store,
    {
      health: async () => new Response("alive\n"),
      ...{ proofs: async () => proofs(), release: async () => release() },
    },
    say,
    // On every address it would, on macOS, also get a port that another program
    // has on this one, and that program would be who answers.
    "127.0.0.1",
  );
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "af-webhooks-"));
  const db = openDb(":memory:");
  close = () => db.close();
  store = new Store(db);
  log = [];
  deliveries = 0;
  proofs = () => new Response("they hold\n");
  release = () => new Response("it is live\n");
  await serve(both());
});
afterEach(async () => {
  await server.stop(true);
  close();
  rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  id?: string;
  event?: string;
  secret?: string;
  signature?: string;
  method?: string;
}
const post = async (source: "tracker" | "forge", body: unknown, o: Sent = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  const id = o.id ?? `d-${++deliveries}`;
  const signature =
    o.signature ??
    createHmac("sha256", o.secret ?? SECRET[source])
      .update(text)
      .digest("hex");
  const method = o.method ?? "POST";
  const res = await fetch(new URL(`/webhooks/${source}`, server.url), {
    method,
    headers:
      source === "tracker"
        ? { "Linear-Signature": signature, "Linear-Delivery": id, "Linear-Event": "Issue" }
        : {
            "X-Forgejo-Signature": signature,
            "X-Forgejo-Delivery": id,
            "X-Forgejo-Event": o.event ?? "pull_request",
          },
    ...(method === "POST" ? { body: text } : {}),
  });
  return [res.status, (await res.text()).trim()];
};
const waiting = () => store.inbox().map((w) => `${w.kind} ${w.subject}`);

describe("what a delivery puts in the inbox", () => {
  test("a ticket somebody changed", async () => {
    expect(await post("tracker", ticket())).toEqual([200, "received"]);
    expect(waiting()).toEqual(["ticket ENG-12"]);
  });

  test("a ticket changed by someone since deleted", async () => {
    expect(await post("tracker", ticket({ actor: null }))).toEqual([200, "received"]);
  });

  test("a pull request: merged, pushed to, reviewed or commented on", async () => {
    for (const [event, body] of [
      ["pull_request", pull()],
      ["pull_request_approved", pull({ action: "reviewed" })],
      ["pull_request_rejected", pull({ action: "reviewed" })],
      ["pull_request_comment", pull({ action: "reviewed" })],
      ["issue_comment", comment()],
    ] as const) {
      expect(await post("forge", body, { event })).toEqual([200, "received"]);
      expect(waiting()).toEqual(["pull Org/repo#7"]);
      for (const w of store.inbox()) store.settled(w);
    }
  });

  test("a finished CI run, even though our own account set it off", async () => {
    for (const end of ["success", "failure", "cancelled", "skipped"])
      expect(await post("forge", run(), { event: `workflow_run_${end}` })).toEqual([
        200,
        "received",
      ]);
    expect(waiting()).toEqual([`ci Org/repo@${SHA}`]);
  });
});

describe("what it leaves out", () => {
  test("our own changes", async () => {
    expect(await post("tracker", ticket({ actor: { id: US.tracker } }))).toEqual([200, "ignored"]);
    const sender = { login: US.forge };
    expect(await post("forge", pull({ sender }))).toEqual([200, "ignored"]);
    expect(await post("forge", comment({ sender }), { event: "issue_comment" })).toEqual([
      200,
      "ignored",
    ]);
    expect(waiting()).toEqual([]);
    expect(log.filter((l) => l.endsWith("ignored, our own change"))).toHaveLength(3);
  });

  test("events about something else", async () => {
    expect(await post("tracker", ticket({ type: "Project" }))).toEqual([200, "ignored"]);
    expect(await post("forge", comment({ is_pull: false }), { event: "issue_comment" })).toEqual([
      200,
      "ignored",
    ]);
    for (const event of ["push", "workflow_run_running", ""])
      expect(await post("forge", pull(), { event })).toEqual([200, "ignored"]);
    expect(waiting()).toEqual([]);
  });

  test("a delivery it has had before", async () => {
    expect(await post("tracker", ticket(), { id: "d" })).toEqual([200, "received"]);
    for (const w of store.inbox()) store.settled(w);
    expect(await post("tracker", ticket(), { id: "d" })).toEqual([200, "already received"]);
    expect(waiting()).toEqual([]);
    expect(log.at(-1)).toBe("tracker webhook d: ticket ENG-12, a repeat");
  });
});

describe("a delivery is refused", () => {
  const refused = async (sent: Promise<unknown[]>, status: number, why: string) => {
    expect((await sent)[0]).toBe(status);
    expect(log.at(-1)).toContain(why);
    expect(waiting()).toEqual([]);
  };

  test("when its signature is missing, wrong or another sender's", async () => {
    for (const source of ["tracker", "forge"] as const) {
      const body = source === "tracker" ? ticket() : pull();
      for (const o of [
        { signature: "" },
        { signature: "not hex" },
        { signature: "0".repeat(64) },
        { secret: source === "tracker" ? SECRET.forge : SECRET.tracker },
      ])
        await refused(post(source, body, o), 401, "the signature is missing or wrong");
    }
  });

  test("when its body was changed after it was signed, before anything in it is read", async () => {
    const signature = createHmac("sha256", SECRET.tracker)
      .update(JSON.stringify(ticket(), null, 2))
      .digest("hex");
    await refused(post("tracker", "{not json", { signature }), 401, "signature");
  });

  test("when a tracker sent it more than a minute from now", async () => {
    for (const off of [-61_000, 70_000])
      await refused(
        post("tracker", ticket({ webhookTimestamp: Date.now() + off })),
        401,
        "behind ours",
      );
    expect(await post("tracker", ticket({ webhookTimestamp: Date.now() - 50_000 }))).toEqual([
      200,
      "received",
    ]);
  });

  test("when it is signed but not what we know how to read, naming the field", async () => {
    const T = "tracker" as const;
    const F = "forge" as const;
    await refused(
      post(T, "{not json", { id: "d-x" }),
      400,
      "tracker webhook d-x: signed but unreadable, not JSON",
    );
    await refused(post(T, "[]"), 400, "the body is missing");
    await refused(post(T, ticket(), { id: "a b" }), 400, "linear-delivery");
    await refused(post(T, ticket({ webhookTimestamp: undefined })), 400, "webhookTimestamp");
    await refused(post(T, ticket({ actor: undefined })), 400, "actor is missing");
    await refused(post(T, ticket({ data: { identifier: "x; y" } })), 400, "data.identifier");
    await refused(post(F, pull({ sender: undefined })), 400, "sender is missing");
    await refused(post(F, pull({ number: "7" })), 400, "number is missing");
    await refused(post(F, pull({ repository: { full_name: "x" } })), 400, "repository.full_name");
    const event = "workflow_run_failure";
    await refused(post(F, run({ commit_sha: "main" }), { event }), 400, "run.commit_sha");
  });

  test("when it is not a webhook at all", async () => {
    await refused(post("forge", "", { method: "GET" }), 405, "not a POST");
    const res = await fetch(new URL("/webhooks/other", server.url), { method: "POST" });
    expect(res.status).toBe(404);
    expect(log.at(-1)).toBe('webhook: refused, nothing at "/webhooks/other"');
    // A secret that the cut would halve is out before that.
    const path = `/${"x".repeat(190)}${keepSecret("webhooks-secret-0123")}`;
    await fetch(new URL(path, server.url));
    expect(log.at(-1)).toContain("xxx");
    expect(log.at(-1)).not.toContain("webhooks-");
  });

  test("when it stops halfway, and the log says which one it was", async () => {
    const logged = Promise.withResolvers<void>();
    const push = log.push.bind(log);
    log.push = (...m) => {
      logged.resolve();
      return push(...m);
    };
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: server.port as number,
      socket: { data() {} },
    });
    socket.write(
      'POST /webhooks/forge HTTP/1.1\r\nHost: x\r\nX-Forgejo-Delivery: d-half\r\nContent-Length: 100\r\n\r\n{"number"',
    );
    await Bun.sleep(50); // the server has to have the first half
    socket.end();
    await logged.promise;
    expect(log.at(-1)).toStartWith("forge webhook d-half: broke off: ");
    expect(waiting()).toEqual([]);
  });

  test("when it is bigger than any real one", async () => {
    expect((await post("forge", "x".repeat(6 * 1024 * 1024)))[0]).toBe(413);
  });
});

test("a delivery that could not be stored is new again when it is retried", async () => {
  const receive = store.receive.bind(store);
  store.receive = () => {
    throw new Error("disk full");
  };
  expect(await post("tracker", ticket(), { id: "d" })).toEqual([500, "failed"]);
  expect(log.at(-1)).toBe("tracker webhook d: failed: disk full");
  store.receive = receive;
  expect(await post("tracker", ticket(), { id: "d" })).toEqual([200, "received"]);
});

test("no secret or signature reaches the log", async () => {
  await post("tracker", ticket());
  await post("tracker", ticket(), { signature: "f".repeat(64) });
  await post("forge", "{", {});
  const all = log.join("\n");
  for (const s of [SECRET.tracker, SECRET.forge, "f".repeat(64)]) expect(all).not.toContain(s);
});

describe("a sender", () => {
  test("that is not configured is not served, and the log says so", async () => {
    const { forge } = both();
    await serve({ forge });
    expect(log).toContain("no tracker webhook: dispatcher.webhooks.tracker is not configured");
    expect((await post("tracker", ticket(), { secret: "" }))[0]).toBe(404);
    expect(await post("forge", pull())).toEqual([200, "received"]);
  });

  test("with an empty or missing secret stops the start", async () => {
    const forge = { secretFile: secretFile("forge", " "), self: US.forge };
    await expect(serve({ forge })).rejects.toThrow("is empty");
    await expect(serve({ forge: { ...forge, secretFile: join(dir, "none") } })).rejects.toThrow(
      /ENOENT|No such file/,
    );
  });
});

describe("parseWebhookConfig", () => {
  const forge = { secret_file: "/etc/x/forge.secret", self: "agent-bot" };

  test("reads the senders that are there", () => {
    expect(parseWebhookConfig({ port: 8080, forge })).toEqual({
      port: 8080,
      senders: { forge: { secretFile: "/etc/x/forge.secret", self: "agent-bot" } },
    });
  });

  test("names the bad key", () => {
    const bad = (raw: unknown, key: string) => expect(() => parseWebhookConfig(raw)).toThrow(key);
    for (const port of [undefined, 0, 1023, 65_536, "80"]) bad({ port, forge }, "webhooks.port");
    bad({ port: 8080, forge, traker: forge }, "webhooks.traker is not a sender");
    bad({ port: 8080 }, "has no sender");
    bad({ port: 8080, forge: null }, "webhooks.forge.secret_file");
    bad({ port: 8080, forge: { ...forge, secret_file: "x" } }, "webhooks.forge.secret_file");
    bad({ port: 8080, tracker: { ...forge, self: "" } }, "webhooks.tracker.self");
  });

  test("the committed config is usable", async () => {
    const file = new URL("../../../../config/factory.yaml", import.meta.url);
    const { dispatcher } = Bun.YAML.parse(await Bun.file(file).text()) as {
      dispatcher: { webhooks: unknown };
    };
    expect(parseWebhookConfig(dispatcher.webhooks).senders.forge?.self).toBe("agent-bot");
  });
});

test("so does whoever watches this host", async () => {
  const at = `http://127.0.0.1:${server.port}/health`;
  expect(await (await fetch(at)).text()).toBe("alive\n");
  expect((await fetch(at, { method: "POST" })).status).toBe(404);
});

test("so does whoever watches the deployments", async () => {
  const at = `http://127.0.0.1:${server.port}/release`;
  expect(await (await fetch(at)).text()).toBe("it is live\n");
  expect((await fetch(at, { method: "POST" })).status).toBe(404);
  release = () => new Response("it did not hold\n", { status: 503 });
  expect((await fetch(at)).status).toBe(503);
});

test("whoever watches the live proofs asks here, without a secret", async () => {
  const at = `http://127.0.0.1:${server.port}/proofs`;
  expect(await (await fetch(at)).text()).toBe("they hold\n");
  expect((await fetch(at, { method: "HEAD" })).status).toBe(200);
  expect((await fetch(at, { method: "POST" })).status).toBe(404);
  proofs = () => {
    throw new Error("half a file");
  };
  const failed = await fetch(at);
  expect([failed.status, await failed.text()]).toEqual([500, "failed\n"]);
  expect(log.join()).toContain("webhook server error: half a file");
});

test("listens on one address only where it is told to", () => {
  expect(server.hostname).toBe("127.0.0.1");
});

describe("a Jira tracker's deliveries", () => {
  const JIRA = "712020:0a1b2c3d-us";
  // Atlassian's own test vector ("Secure admin webhooks").
  const VECTOR = {
    secret: "It's a Secret to Everybody",
    body: "Hello World!",
    signature: "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9",
  };
  const issue = (over: object = {}) => ({
    timestamp: Date.now(),
    webhookEvent: "jira:issue_updated",
    issue_event_type_name: "issue_generic",
    user: { accountId: "712020:person", displayName: "A Person" },
    issue: { id: "13052", key: "ACME-12", fields: { labels: ["agent:ready"] } },
    changelog: { items: [{ field: "labels", toString: "agent:ready" }] },
    ...over,
  });
  const jiraPost = async (
    body: unknown,
    o: { id?: string; signature?: string; secret?: string } = {},
  ) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const signature =
      o.signature ??
      `sha256=${createHmac("sha256", o.secret ?? SECRET.tracker)
        .update(text)
        .digest("hex")}`;
    const res = await fetch(new URL("/webhooks/tracker", server.url), {
      method: "POST",
      headers: {
        "X-Hub-Signature": signature,
        "X-Atlassian-Webhook-Identifier": o.id ?? `j-${++deliveries}`,
      },
      body: text,
    });
    return [res.status, (await res.text()).trim()];
  };
  const jira = (secret = SECRET.tracker) =>
    serve({ tracker: { secretFile: secretFile("tracker", secret), self: JIRA, provider: "jira" } });

  test("a ticket somebody changed, or commented on, is a hint about it", async () => {
    await jira();
    expect(await jiraPost(issue())).toEqual([200, "received"]);
    expect(waiting()).toEqual(["ticket ACME-12"]);
    for (const w of store.inbox()) store.settled(w);
    const said = issue({
      webhookEvent: "comment_created",
      comment: { id: "10177", author: { accountId: "712020:person" }, body: "go" },
    });
    expect(await jiraPost(said)).toEqual([200, "received"]);
    expect(waiting()).toEqual(["ticket ACME-12"]);
  });

  test("the signature is checked as Atlassian's own test vector has it", async () => {
    await jira(VECTOR.secret);
    // Signed right, and not JSON: past the signature, refused as unreadable.
    expect(await jiraPost(VECTOR.body, { signature: VECTOR.signature })).toEqual([
      400,
      "bad request",
    ]);
    const wrong = VECTOR.signature.replace(/9$/, "8");
    expect(await jiraPost(VECTOR.body, { signature: wrong })).toEqual([401, "unauthorized"]);
    // The bare digest, or another method, is not Jira's form.
    expect(await jiraPost(VECTOR.body, { signature: VECTOR.signature.slice(7) })).toEqual([
      401,
      "unauthorized",
    ]);
    expect(
      await jiraPost(VECTOR.body, { signature: VECTOR.signature.replace("sha256", "sha512") }),
    ).toEqual([401, "unauthorized"]);
  });

  test("a retry an hour on is taken, and is a repeat by its identifier", async () => {
    await jira();
    const old = issue({ timestamp: Date.now() - 75 * 60_000 });
    expect(await jiraPost(old, { id: "same" })).toEqual([200, "received"]);
    expect(await jiraPost(old, { id: "same" })).toEqual([200, "already received"]);
  });

  test("its own changes and comments, and other events, start nothing", async () => {
    await jira();
    expect(await jiraPost(issue({ user: { accountId: JIRA } }))).toEqual([200, "ignored"]);
    const mine = issue({
      webhookEvent: "comment_created",
      user: { accountId: "712020:person" },
      comment: { id: "1", author: { accountId: JIRA }, body: "x" },
    });
    expect(await jiraPost(mine)).toEqual([200, "ignored"]);
    expect(await jiraPost(issue({ webhookEvent: "sprint_started" }))).toEqual([200, "ignored"]);
    expect(waiting()).toEqual([]);
  });

  test("a Linear signature, or none, is refused at a Jira tracker", async () => {
    await jira();
    expect(await post("tracker", ticket())).toEqual([401, "unauthorized"]);
    expect(await jiraPost(issue(), { signature: "" })).toEqual([401, "unauthorized"]);
  });

  test("an event without its ticket is unreadable", async () => {
    await jira();
    expect(await jiraPost(issue({ issue: { key: "not a key" } }))).toEqual([400, "bad request"]);
  });

  test("the config names the provider, and a Jira account id may have a colon", () => {
    const tracker = { secret_file: "/etc/s", self: JIRA, provider: "jira" };
    expect(parseWebhookConfig({ port: 8080, tracker }).senders.tracker).toEqual({
      secretFile: "/etc/s",
      self: JIRA,
      provider: "jira",
    });
    expect(() =>
      parseWebhookConfig({ port: 8080, tracker: { ...tracker, provider: "youtrack" } }),
    ).toThrow("dispatcher.webhooks.tracker.provider must be one of linear, jira");
    expect(() =>
      parseWebhookConfig({ port: 8080, tracker: { secret_file: "/etc/s", self: JIRA } }),
    ).toThrow("dispatcher.webhooks.tracker.self is missing or not usable");
    expect(() =>
      parseWebhookConfig({
        port: 8080,
        forge: { secret_file: "/etc/s", self: "bot", provider: "jira" },
      }),
    ).toThrow("dispatcher.webhooks.forge.provider is not a key of the sender");
  });
});

describe("a Jira tracker's deliveries, as the reviews found them", () => {
  const JIRA = "712020:0a1b2c3d-us";
  const issue = (over: object = {}) => ({
    timestamp: Date.now(),
    webhookEvent: "comment_updated",
    user: { accountId: "712020:person" },
    issue: { id: "1", key: "ACME-3" },
    ...over,
  });
  const send = async (body: object, id = `r-${++deliveries}`) => {
    const text = JSON.stringify(body);
    const signature = `sha256=${createHmac("sha256", SECRET.tracker).update(text).digest("hex")}`;
    const res = await fetch(new URL("/webhooks/tracker", server.url), {
      method: "POST",
      headers: { "X-Hub-Signature": signature, "X-Atlassian-Webhook-Identifier": id },
      body: text,
    });
    return [res.status, (await res.text()).trim()];
  };
  const jira = () =>
    serve({ tracker: { secretFile: secretFile("tracker"), self: JIRA, provider: "jira" } });

  test("a comment changed is by whoever changed it, not whoever wrote it", async () => {
    await jira();
    const theirsEditedByUs = issue({
      comment: { author: { accountId: "712020:person" }, updateAuthor: { accountId: JIRA } },
    });
    expect(await send(theirsEditedByUs)).toEqual([200, "ignored"]);
    const oursEditedByThem = issue({
      comment: { author: { accountId: JIRA }, updateAuthor: { accountId: "712020:person" } },
    });
    expect(await send(oursEditedByThem)).toEqual([200, "received"]);
  });

  test("a delivery older than Jira's last retry is refused", async () => {
    await jira();
    expect(await send(issue({ timestamp: Date.now() - 3 * 60 * 60_000 }))).toEqual([
      401,
      "unauthorized",
    ]);
    expect(await send(issue({ timestamp: Date.now() + 5 * 60_000 }))).toEqual([
      401,
      "unauthorized",
    ]);
  });

  test("the webhook's tracker and the loop's must be the same", () => {
    const tracker = { secretFile: "/etc/s", self: JIRA, provider: "jira" as const };
    expect(() => checkWebhookTracker({ port: 1, senders: { tracker } }, "linear")).toThrow(
      "dispatcher.webhooks.tracker.provider is jira and dispatcher.loop.tracker.provider is linear",
    );
    expect(() =>
      checkWebhookTracker(
        { port: 1, senders: { tracker: { secretFile: "/s", self: "x" } } },
        "jira",
      ),
    ).toThrow("is linear and dispatcher.loop.tracker.provider is jira");
    checkWebhookTracker({ port: 1, senders: { tracker } }, "jira");
    checkWebhookTracker({ port: 1, senders: {} }, "jira");
  });
});

describe("a Jira tracker's deliveries, as the second reviews found them", () => {
  const JIRA = "712020:0a1b2c3d-us";
  test("a comment a person deleted is theirs, though the factory last changed it", async () => {
    await serve({ tracker: { secretFile: secretFile("tracker"), self: JIRA, provider: "jira" } });
    const body = {
      timestamp: Date.now(),
      webhookEvent: "comment_deleted",
      user: { accountId: "712020:person" },
      comment: { author: { accountId: JIRA }, updateAuthor: { accountId: JIRA } },
      issue: { id: "1", key: "ACME-4" },
    };
    const text = JSON.stringify(body);
    const res = await fetch(new URL("/webhooks/tracker", server.url), {
      method: "POST",
      headers: {
        "X-Hub-Signature": `sha256=${createHmac("sha256", SECRET.tracker).update(text).digest("hex")}`,
        "X-Atlassian-Webhook-Identifier": "del-1",
      },
      body: text,
    });
    expect([res.status, (await res.text()).trim()]).toEqual([200, "received"]);
  });
});

// Shaped as docs.github.com, "Webhook events and payloads", gives them.
describe("a GitHub forge's deliveries", () => {
  const github = async (event: string, body: object, o: { secret?: string; id?: string } = {}) => {
    const text = JSON.stringify(body);
    const sig = createHmac("sha256", o.secret ?? SECRET.forge)
      .update(text)
      .digest("hex");
    const res = await fetch(new URL("/webhooks/forge", server.url), {
      method: "POST",
      headers: {
        "X-Hub-Signature-256": `sha256=${sig}`,
        "X-GitHub-Delivery": o.id ?? `g-${++deliveries}`,
        "X-GitHub-Event": event,
      },
      body: text,
    });
    return [res.status, (await res.text()).trim()];
  };
  const serveGitHub = async () => {
    const say = (m: string) => log.push(m);
    const read = await readSenders(
      { port: 0, senders: { forge: { secretFile: secretFile("forge"), self: US.forge } } },
      say,
      "github",
    );
    await server?.stop(true);
    server = serveWebhooks(
      0,
      read,
      store,
      {
        health: async () => new Response("alive\n"),
        ...{ proofs: async () => proofs(), release: async () => release() },
      },
      say,
      "127.0.0.1",
    );
  };
  const person = { login: "a-person" };

  test("puts each pull request event in the inbox, by its number", async () => {
    await serveGitHub();
    expect(
      await github("pull_request", { action: "opened", number: 7, repository, sender: person }),
    ).toEqual([200, "received"]);
    const review = { action: "submitted", pull_request: { number: 8 }, repository, sender: person };
    expect(await github("pull_request_review", review)).toEqual([200, "received"]);
    const onLine = { ...review, action: "created", pull_request: { number: 9 } };
    expect(await github("pull_request_review_comment", onLine)).toEqual([200, "received"]);
    const comment = {
      action: "created",
      issue: { number: 10, pull_request: { url: "x" } },
      repository,
      sender: person,
    };
    expect(await github("issue_comment", comment)).toEqual([200, "received"]);
    const run = {
      action: "completed",
      workflow_run: { head_sha: SHA },
      repository,
      sender: { login: US.forge },
    };
    expect(await github("workflow_run", run)).toEqual([200, "received"]);
    expect(waiting()).toEqual([
      "pull Org/repo#7",
      "pull Org/repo#8",
      "pull Org/repo#9",
      "pull Org/repo#10",
      `ci Org/repo@${SHA}`,
    ]);
  });

  test("leaves out its own doings, a plain issue's comment and a run that has not ended", async () => {
    await serveGitHub();
    const own = { action: "opened", number: 7, repository, sender: { login: US.forge } };
    expect(await github("pull_request", own)).toEqual([200, "ignored"]);
    const issue = { action: "created", issue: { number: 3 }, repository, sender: person };
    expect(await github("issue_comment", issue)).toEqual([200, "ignored"]);
    const running = { action: "requested", check_suite: { head_sha: SHA }, repository };
    expect(await github("check_suite", running)).toEqual([200, "ignored"]);
    expect(await github("status", { sha: SHA, state: "pending", repository })).toEqual([
      200,
      "ignored",
    ]);
    expect(waiting()).toEqual([]);
    // Another CI's status, once it has spoken, is about the commit.
    expect(await github("status", { sha: SHA, state: "failure", repository })).toEqual([
      200,
      "received",
    ]);
    expect(waiting()).toEqual([`ci Org/repo@${SHA}`]);
  });

  test("refuses one signed with another secret, or as Forgejo signs", async () => {
    await serveGitHub();
    const body = { action: "opened", number: 7, repository, sender: person };
    expect(await github("pull_request", body, { secret: "not-it" })).toEqual([401, "unauthorized"]);
    expect(await post("forge", body)).toEqual([401, "unauthorized"]);
    expect(waiting()).toEqual([]);
  });
});
