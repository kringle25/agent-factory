import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Numbers } from "../numbers";
import { type OperatorOptions, parseOperatorConfig, serveOperator } from "../operator";
import { keepSecret, readSecret } from "../secrets";
import { type Lease, openDb, PULL_CLOSED, Store } from "../store";

const TOKEN = "0p3rator-01234";
const MIN = 60_000;
const T0 = Date.parse("2026-12-12T10:00:00Z");

let now: number;
let db: ReturnType<typeof openDb>;
let store: Store;
let server: ReturnType<typeof serveOperator>;
let log: string[];
let vms: OperatorOptions["vms"];
let lastTurn: number | null;

beforeEach(() => {
  now = T0;
  db = openDb(":memory:");
  store = new Store(db, () => now);
  log = [];
  lastTurn = null;
  vms = async () => ({ workers: [], unreadable: [] });
  server = serveOperator(0, {
    store,
    token: TOKEN,
    profiles: {
      p1: { kind: "subscription-oauth", provider: "x", call: { model: "m" } },
      p2: { kind: "api-key", provider: "x", call: { model: "m" }, callUsd: 4, dailyUsd: 10 },
      p3: { kind: "subscription-oauth", provider: "x", call: { model: "m" } },
      // Alike too, but nobody put it in a class: it shares nothing.
      p4: { kind: "subscription-oauth", provider: "x", call: { model: "m" } },
    },
    classes: { small: ["p1", "p2"], large: ["p3", "p1"] },
    numbers: new Numbers({
      ...{ store, config: { hour: 13, last: 10, peoplePercent: 30, maxRewrittenPercent: 30 } },
      ...{
        classes: ["small"],
        cases: [],
        stuckMs: 190 * MIN,
        lastTurn: () => lastTurn,
        now: () => now,
      },
    }),
    vms: (signal) => vms(signal),
    lastTurn: () => lastTurn,
    vmsMs: 50,
    stuckMs: 190 * MIN,
    now: () => now,
    log: (m) => log.push(m),
  });
});
afterEach(async () => {
  await server.stop(true);
  db.close();
});

const ask = async (path: string, init: RequestInit = {}, token: string | null = TOKEN) => {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    ...init,
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
  // biome-ignore lint/suspicious/noExplicitAny: whatever the endpoint says
  return { code: res.status, headers: res.headers, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) =>
  ask(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const status = async () => (await ask("/status")).body;
const add = (ticket: string, cls = "small") =>
  store.enqueue({ ticket, target: "t", class: cls })?.id as number;
const claim = () => store.claim({ owner: "me", leaseMs: 600 * MIN, limit: 5 });

test("no answer holds a secret, whatever it quotes", async () => {
  const secret = keepSecret("operator-other-0123");
  vms = async () => {
    throw new Error(`no ${secret}`);
  };
  expect((await status()).vms).toEqual({ unknown: "no [REDACTED]" });
});

test("an error outside every step is logged, and the answer says nothing of it", async () => {
  const push = log.push.bind(log);
  let first = true;
  log.push = (m) => {
    if (!first) return push(m);
    first = false;
    throw new Error("the log is full");
  };
  const res = await fetch(`http://127.0.0.1:${server.port}/status`);
  expect([res.status, await res.text()]).toEqual([500, "failed\n"]);
  expect(log).toEqual(["operator server error: the log is full"]);
});

describe("who may ask", () => {
  test("nobody without the operator's token", async () => {
    for (const token of [null, "", "n0t-it", `${TOKEN}x`]) {
      for (const [path, method] of [
        ["/status", "GET"],
        ["/pause", "POST"],
        ["/resume", "POST"],
        ["/deploy/begin", "POST"],
        ["/deploy/end", "POST"],
        ["/nothing", "GET"],
      ] as const) {
        const { code, body } = await ask(path, { method }, token);
        expect(code).toBe(401);
        expect(body).toEqual({ error: "unauthorized" });
      }
    }
    expect(store.pauses()).toEqual([]);
    expect(log).toContain('operator: POST "/pause": refused, the token is missing or wrong');
    await status();
    for (const token of ["n0t-it", TOKEN]) expect(log.join()).not.toContain(token);
    // Nor the half of one that a cut leaves.
    await ask(`/${"x".repeat(190)}${keepSecret("operator-path-0123")}`, {}, null);
    expect(log.at(-1)).toContain("xxx");
    expect(log.at(-1)).not.toContain("operator-");
  });

  test("only from this host", () => {
    expect(server.hostname).toBe("127.0.0.1");
  });

  test("only for what there is", async () => {
    expect((await ask("/nothing")).code).toBe(404);
    expect((await ask("/constructor")).code).toBe(404);
    const wrong = await ask("/pause");
    expect(wrong.code).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
    expect((await post("/status")).code).toBe(405);
  });
});

describe("a deployment on this host", () => {
  const sources = (body: { paused: { source: string }[] }) => body.paused.map((p) => p.source);

  test("holds back new runs and names those that are going", async () => {
    add("ENG-1");
    add("ENG-2");
    const l = claim() as Lease;
    const { code, body } = await post("/deploy/begin");
    expect([code, body.going, sources(body)]).toEqual([200, ["ENG-1"], ["deploy"]]);
    expect(claim()).toBeNull();
    // A run whose lease is over still has its worker.
    store.startRun(l, "r1", "p1");
    now += 601 * MIN;
    expect((await post("/deploy/begin")).body.going).toEqual(["ENG-1"]);
    now = T0;
    store.release(l, { state: "blocked", reason: "x", run: { result: "done" } });
    expect((await post("/deploy/begin")).body.going).toEqual([]);
    expect(claim()).toBeNull();
    const end = await post("/deploy/end");
    expect([end.code, end.body]).toEqual([200, { resumed: true, paused: [] }]);
    expect(claim()?.job.ticket).toBe("ENG-2");
    expect((await post("/deploy/end")).body.resumed).toBe(false);
  });

  test("leaves the operator's pause, and the operator takes back both", async () => {
    await post("/pause", { reason: "mine" });
    expect(sources((await post("/deploy/begin")).body).sort()).toEqual(["deploy", "operator"]);
    expect(sources((await post("/resume")).body)).toEqual([]);
    await post("/deploy/begin");
    await post("/pause", { reason: "mine" });
    expect(sources((await post("/deploy/end")).body)).toEqual(["operator"]);
  });
});

describe("pause and resume", () => {
  test("a pause holds back new runs while the running one finishes", async () => {
    add("ENG-1");
    add("ENG-2");
    const l = claim() as Lease;
    store.startRun(l, "r1", "p1");
    const said = await post("/pause", { reason: " looking at something " });
    const pause = {
      source: "operator",
      reason: "looking at something",
      since: "2026-12-12T10:00:00.000Z",
    };
    expect(said).toMatchObject({ code: 200, body: { paused: [pause] } });
    expect(log).toEqual(['paused by the operator: "looking at something"']);
    expect(claim()).toBeNull();
    // The running one goes on to its end, and that starts nothing new.
    store.step(l, "handback", "started");
    store.step(l, "handback", "done");
    store.release(l, { state: "blocked", reason: "x", run: { result: "done" } });
    expect(claim()).toBeNull();
    expect(await post("/resume")).toMatchObject({ code: 200, body: { resumed: true, paused: [] } });
    expect(claim()?.job.ticket).toBe("ENG-2");
  });

  test("a resume leaves a breaker's pause, and says what still holds", async () => {
    store.pause("forge", "it is down");
    await post("/pause", { reason: "mine" });
    const { body } = await post("/resume");
    expect(body.resumed).toBe(true);
    expect(body.paused.map((p: { source: string }) => p.source)).toEqual(["forge"]);
    expect((await post("/resume")).body.resumed).toBe(false);
    expect(log.at(-1)).toBe("resume: the operator had not paused");
  });

  test("that of a red branch is ended by its name, and by nothing else", async () => {
    const red = { run: 7, commit: "a".repeat(40), after: null, jobs: [], newest: 9 };
    store.beginRed(red, "main is red: Quality");
    expect((await status()).paused).toMatchObject([
      { source: "red-main", reason: "main is red: Quality" },
    ]);
    await post("/pause", { reason: "mine" });
    expect((await post("/resume")).body.paused).toMatchObject([{ source: "red-main" }]);
    const end = () => post("/resume", { pause: "red-main" });
    expect(await end()).toMatchObject({ code: 200, body: { resumed: true, paused: [] } });
    expect(log.at(-1)).toBe("the pause of a red branch ended by the operator");
    expect([store.redMain(), store.forgiven()]).toEqual([null, 9]);
    expect((await end()).body.resumed).toBe(false);
  });

  test("a profile's pause is lifted by its name, and by nothing else", async () => {
    store.pauseProfile("p1", null, "sign in again");
    await post("/pause", { reason: "mine" });
    expect((await post("/resume")).body.resumed).toBe(true);
    expect(store.isPaused("p1")).toBe(true);
    await post("/pause", { reason: "mine" });
    const resume = async (body: unknown) => {
      const said = await post("/resume", body);
      return [said.code, said.body];
    };
    expect(await resume({ profile: "p1" })).toEqual([200, { resumed: true, profile: "p1" }]);
    expect(log.at(-1)).toBe("profile p1 resumed by the operator");
    expect(store.isPaused("p1")).toBe(false);
    expect(await resume({ profile: "p1" })).toEqual([200, { resumed: false, profile: "p1" }]);
    expect(log.at(-1)).toBe("profile p1 was not paused");
    // One that was taken out of the config can still be paused.
    store.pauseProfile("old", null, "x");
    expect(await resume({ profile: "old" })).toEqual([200, { resumed: true, profile: "old" }]);
    expect(await resume({ profile: "old" })).toEqual([
      404,
      { error: "no such profile; there are: p1, p2, p3, p4" },
    ]);
    for (const body of [
      ...[{}, { profile: 1 }, { profile: "p1", x: 1 }, null, "p1"],
      ...[{ class: 1 }, { class: "small", profile: "p1" }],
      // Only that one is a person's to end, and only alone.
      ...[{ pause: "forge" }, { pause: "red-main", profile: "p1" }],
    ])
      expect((await resume(body))[0]).toBe(400);
    expect(store.pauses()).toMatchObject([{ source: "operator" }]);
  });

  test("a ticket class that has stopped is shown, and opened again by its name", async () => {
    for (let i = 1; i <= 4; i++) {
      const id = add(`ENG-${i}`);
      const l = claim() as Lease;
      store.startRun(l, `r${i}`, "p1");
      store.opened(l, i);
      store.release(l, { state: "full_ci", run: { result: "done" } });
      store.move(id, "full_ci", "closed", PULL_CLOSED);
    }
    const rewritten = ["ENG-1", "ENG-2", "ENG-3", "ENG-4"];
    expect((await status()).classes).toMatchObject([
      {
        ...{ class: "small", tickets: 4, stopped: { rewritten } },
        last: { rewritten: { n: 4, of: 4, percent: 100 } },
      },
    ]);
    now += MIN;
    const open = async (name: string) => {
      const { code, body } = await post("/resume", { class: name });
      return [code, body];
    };
    expect(await open("small")).toEqual([200, { resumed: true, class: "small" }]);
    expect(log.at(-1)).toBe("class small opened again by the operator");
    expect((await status()).classes[0].stopped).toBeNull();
    expect(await open("small")).toEqual([200, { resumed: false, class: "small" }]);
    expect(log.at(-1)).toBe("class small had not stopped");
    expect(await open("large")).toEqual([404, { error: "no such ticket class; there are: small" }]);
  });

  test("a pause that is found again began when it began", async () => {
    store.pause("forge", "502");
    now += 6 * 60 * MIN;
    store.pause("forge", "it is down");
    const since = "2026-12-12T10:00:00.000Z";
    expect((await status()).paused).toEqual([{ source: "forge", reason: "it is down", since }]);
    store.resume("forge");
    store.pause("forge", "again");
    expect((await status()).paused[0].since).toBe("2026-12-12T16:00:00.000Z");
  });

  test("a pause has to say why", async () => {
    for (const body of [
      undefined,
      null,
      "x",
      {},
      { reason: 1 },
      { reason: "  " },
      { reason: "x".repeat(501) },
    ])
      expect((await post("/pause", body)).code).toBe(400);
    expect(store.pauses()).toEqual([]);
    expect((await post("/pause", { reason: "x".repeat(500) })).code).toBe(200);
  });
});

describe("status", () => {
  test("of a dispatcher with nothing to do", async () => {
    expect(await status()).toEqual({
      at: "2026-12-12T10:00:00.000Z",
      loop: { on: false, last_turn: null },
      paused: [],
      queued: {},
      jobs: [],
      vms: { listed: [], missing: [], unreadable: [] },
      last_24h: {},
      classes: [expect.objectContaining({ class: "small", stopped: null, tickets: 0 })],
      profiles: ["p1", "p2", "p3", "p4"].map((profile) =>
        expect.objectContaining({ profile, paused: null }),
      ),
    });
  });

  test("says what holds back new work, and when the loop last went round", async () => {
    lastTurn = T0 - MIN;
    expect((await status()).loop).toEqual({ on: true, last_turn: "2026-12-12T09:59:00.000Z" });
    store.pause("forge", "it is down");
    expect((await status()).paused).toEqual([
      { source: "forge", reason: "it is down", since: "2026-12-12T10:00:00.000Z" },
    ]);
  });

  test("shows each open job with its run's step and age, and how many wait", async () => {
    add("ENG-1");
    for (const ticket of ["ENG-2", "ENG-3"]) add(ticket);
    add("ENG-4", "other");
    const l = claim() as Lease;
    let [first] = (await status()).jobs;
    expect(first).toMatchObject({ ticket: "ENG-1", state: "running", run: null, stuck: false });
    store.startRun(l, "r1", "p1");
    store.placed(l, "pve2", 9200);
    now += 5 * MIN;
    [first] = (await status()).jobs;
    expect(first.run).toMatchObject({ step: null, step_status: null, step_minutes: 5 });
    store.step(l, "context", "started");
    store.step(l, "context", "done");
    store.step(l, "clone", "started");
    now += 7 * MIN + 59_000;
    const { jobs, queued } = await status();
    expect(queued).toEqual({ small: 2, other: 1 });
    expect(jobs).toHaveLength(4);
    expect(jobs[0]).toEqual({
      ticket: "ENG-1",
      class: "small",
      state: "running",
      reason: null,
      since: "2026-12-12T10:00:00.000Z",
      pull: null,
      runs: 1,
      waits_until: null,
      run: {
        id: "r1",
        phase: "implement",
        profile: "p1",
        vm: "pve2/9200",
        started: "2026-12-12T10:00:00.000Z",
        step: "clone",
        step_status: "started",
        step_since: "2026-12-12T10:05:00.000Z",
        step_minutes: 7,
      },
      stuck: false,
    });
    expect(jobs[1]).toMatchObject({ ticket: "ENG-2", state: "queued", run: null, runs: 0 });
  });

  test("marks a job whose worker has said nothing for too long", async () => {
    add("ENG-1");
    const l = claim() as Lease;
    const stuck = async () => (await status()).jobs[0].stuck;
    now += 190 * MIN;
    expect(await stuck()).toBe(false);
    now += 1;
    expect(await stuck()).toBe(true);
    store.startRun(l, "r1", "p1");
    store.step(l, "handback", "started");
    store.step(l, "handback", "done");
    now += 190 * MIN;
    expect(await stuck()).toBe(false);
    now += 1;
    expect(await stuck()).toBe(true);
    // Waiting for the forge with nobody at work on it, it is not.
    const notBefore = now + 10 * MIN;
    store.release(l, { state: "running", reason: "the forge is down", notBefore });
    now += 5 * MIN;
    const [job] = (await status()).jobs;
    expect(job).toMatchObject({
      stuck: false,
      reason: "the forge is down",
      waits_until: new Date(notBefore).toISOString(),
    });
    now = notBefore + 190 * MIN;
    expect((await status()).jobs[0]).toMatchObject({ stuck: false, waits_until: null });
    // It has been due for too long, and nobody takes it.
    now += 1;
    expect(await stuck()).toBe(true);
    // Taken up again, it begins anew.
    claim();
    expect(await stuck()).toBe(false);
  });

  test("a job that waits its turn is not stuck, however long", async () => {
    add("ENG-1");
    now += 10_000 * MIN;
    expect((await status()).jobs[0]).toMatchObject({ state: "queued", stuck: false });
  });

  test("marks a job at once when its worker died", async () => {
    add("ENG-1");
    const l = store.claim({ owner: "me", leaseMs: 5 * MIN, limit: 5 }) as Lease;
    now += 5 * MIN - 1;
    expect((await status()).jobs[0].stuck).toBe(false);
    store.renew(l, 5 * MIN);
    now += 5 * MIN - 1;
    expect((await status()).jobs[0].stuck).toBe(false);
    now += 1;
    expect((await status()).jobs[0].stuck).toBe(true);
  });

  test("gives no old reason for a job that is worked again", async () => {
    add("ENG-1");
    const l = claim() as Lease;
    store.startRun(l, "r1", "p1");
    store.release(l, { state: "queued", reason: "no room", run: { result: "no_room" } });
    expect((await status()).jobs[0]).toMatchObject({ state: "queued", reason: "no room" });
    claim();
    expect((await status()).jobs[0]).toMatchObject({ state: "running", reason: null });
  });

  test("lists the VMs there are, and those that could not be read", async () => {
    const vm = { node: "pve2", vmid: 9200, name: "af-run-r1", tags: "", status: "running" };
    vms = async () => ({
      workers: [
        { ...vm, clonedAt: T0 - 3 * MIN },
        { ...vm, vmid: 9201, clonedAt: null, status: "stopped" },
      ],
      unreadable: ["9202: no answer"],
    });
    expect((await status()).vms).toEqual({
      listed: [
        { vm: "pve2/9200", name: "af-run-r1", status: "running", minutes: 3 },
        { vm: "pve2/9201", name: "af-run-r1", status: "stopped", minutes: null },
      ],
      missing: [],
      unreadable: ["9202: no answer"],
    });
  });

  test("names a run's VM that the cluster does not list", async () => {
    add("ENG-1");
    const l = claim() as Lease;
    store.startRun(l, "r1", "p1");
    const missing = async () => (await status()).vms.missing;
    expect(await missing()).toEqual([]);
    store.placed(l, "pve2", 9200);
    expect(await missing()).toEqual(["pve2/9200"]);
    store.step(l, "handback", "started");
    store.step(l, "handback", "done");
    expect(await missing()).toEqual(["pve2/9200"]);
    vms = async () => ({ workers: [], unreadable: ["9200: no answer"] });
    expect(await missing()).toEqual([]);
    vms = async () => ({ workers: [], unreadable: ["9201: no answer"] });
    expect(await missing()).toEqual(["pve2/9200"]);
    vms = async () => ({ workers: [], unreadable: [] });
    // From here on it may be gone.
    store.step(l, "destroy", "started");
    expect(await missing()).toEqual([]);
  });

  test("does not take a later run's VM for a run's own", async () => {
    add("ENG-1");
    const l = claim() as Lease;
    store.startRun(l, "r1", "p1");
    store.placed(l, "pve2", 9200);
    const vm = { node: "pve2", vmid: 9200, tags: "", status: "running", clonedAt: T0 };
    vms = async () => ({ workers: [{ ...vm, name: "af-run-r2" }], unreadable: [] });
    expect((await status()).vms.missing).toEqual(["pve2/9200"]);
    vms = async () => ({ workers: [{ ...vm, name: "af-run-r1" }], unreadable: [] });
    expect((await status()).vms.missing).toEqual([]);
  });

  test("a run whose step failed has no VM to miss", async () => {
    add("ENG-1");
    const l = claim() as Lease;
    store.startRun(l, "r1", "p1");
    store.placed(l, "pve2", 9200);
    store.step(l, "toolchain", "started");
    expect((await status()).vms.missing).toEqual(["pve2/9200"]);
    store.step(l, "toolchain", "failed", { error: "drift" });
    expect((await status()).vms.missing).toEqual([]);
  });

  test("a follow-up's reason is what to fix, until its work is out of the VM", async () => {
    add("ENG-1");
    let l = claim() as Lease;
    store.release(l, { state: "follow_up", reason: "CI is red" });
    l = claim() as Lease;
    const reason = async () => (await status()).jobs[0].reason;
    expect(await reason()).toBe("CI is red");
    store.startRun(l, "r2", "p1");
    store.step(l, "handback", "started");
    store.step(l, "handback", "done");
    expect(await reason()).toBe("CI is red");
    store.step(l, "destroy", "started");
    store.release(l, { state: "follow_up", reason: "502" });
    expect(await reason()).toBe("502");
    claim();
    expect(await reason()).toBe(null);
  });

  test("lets go of a list that takes too long", async () => {
    let given: AbortSignal | undefined;
    vms = (signal) => {
      given = signal;
      return new Promise(() => {});
    };
    await status();
    expect(given?.aborted).toBe(true);
  });

  test("says why the VMs are not known, and still tells the rest", async () => {
    add("ENG-1");
    for (const [list, why] of [
      [
        () => Promise.reject(new Error("no Proxmox API host answered")),
        "no Proxmox API host answered",
      ],
      [() => new Promise<never>(() => {}), "no answer in 0.05 s"],
    ] as const) {
      vms = list;
      const { vms: said, queued } = await status();
      expect(said).toEqual({ unknown: why });
      expect(queued).toEqual({ small: 1 });
    }
  });

  test("counts how the last 24 hours went", async () => {
    const block = (ticket: string) => {
      store.move(add(ticket), "queued", "blocked", "x");
    };
    block("ENG-1");
    now += 24 * 60 * MIN;
    expect((await status()).last_24h).toEqual({ blocked: 1 });
    now += 1;
    expect((await status()).last_24h).toEqual({});
    block("ENG-2");
    block("ENG-2");
    block("ENG-3");
    const id = add("ENG-4");
    store.move(id, "queued", "in_review");
    store.move(id, "in_review", "follow_up", "red");
    store.move(id, "follow_up", "in_review");
    store.move(id, "in_review", "done");
    expect((await status()).last_24h).toEqual({ blocked: 2, in_review: 1, done: 1 });
  });

  test("shows each profile's pause and what it used in the last 24 hours", async () => {
    add("ENG-1");
    const l = store.claim({ owner: "x", leaseMs: 9e9, limit: 5 }) as Lease;
    const run = store.startRun(l, "r1", "p1");
    const call = { profile: "p1", call: "plan-1" };
    const usage = { inputTokens: 1000, outputTokens: 10, costUsd: 0.5 };
    store.called(run, { ...call, status: "ok", ...usage });
    // Of the day before, and the last 24 hours.
    now = Date.parse("2026-12-12T23:00:00Z");
    store.called(run, { ...call, profile: "p2", status: "ok", ...usage });
    now = T0;
    now += 24 * 60 * MIN;
    store.called(run, { ...call, status: "failed" });
    store.called(run, { ...call, profile: "p2", status: "failed" });
    store.called(run, { ...call, profile: "old", status: "ok", inputTokens: 5, outputTokens: 6 });
    store.pauseProfile("p1", now + MIN, "used up");
    store.pauseProfile("p2", null, "sign in again");
    const tokens = { input_tokens: 1000, output_tokens: 10, cost_usd: 0.5 };
    const some = { calls: 2, calls_without_usage: 1, calls_without_cost: 1, ...tokens };
    const old = { calls: 1, calls_without_usage: 0, calls_without_cost: 1 };
    const none = { calls: 0, calls_without_usage: 0, calls_without_cost: 0 };
    expect((await status()).profiles).toEqual([
      {
        ...{ profile: "p1", kind: "subscription-oauth" },
        shares_with: ["p3"],
        paused: { until: "2026-12-13T10:01:00.000Z", reason: "used up" },
        last_24h: some,
        today: null,
      },
      {
        ...{ profile: "p2", kind: "api-key" },
        shares_with: [],
        paused: { until: null, reason: "sign in again" },
        last_24h: some,
        // The one that named no cost, at all it was allowed. The other was yesterday's.
        today: { cap_usd: 10, counted_usd: 4, calls_without_cost: 1 },
      },
      {
        ...{ profile: "p3", kind: "subscription-oauth", paused: null, today: null },
        shares_with: ["p1"],
        last_24h: { ...none, input_tokens: 0, output_tokens: 0, cost_usd: null },
      },
      {
        ...{ profile: "p4", kind: "subscription-oauth", paused: null, today: null },
        shares_with: [],
        last_24h: { ...none, input_tokens: 0, output_tokens: 0, cost_usd: null },
      },
      {
        ...{ profile: "old", kind: null, shares_with: [], paused: null, today: null },
        last_24h: { ...old, input_tokens: 5, output_tokens: 6, cost_usd: null },
      },
    ]);
    now += MIN;
    const [p1] = (await status()).profiles;
    expect([p1.paused, p1.last_24h.calls]).toEqual([null, 1]);
  });

  test("a state file that cannot be read is an error, not an empty answer", async () => {
    db.run("ALTER TABLE jobs RENAME TO gone");
    const { code, body } = await ask("/status");
    expect(code).toBe(500);
    expect(body.error).toContain("jobs");
    expect(log.at(-1)).toStartWith('operator: GET "/status": failed: ');
  });
});

describe("the config", () => {
  const ok = { port: 8081, token_file: "/etc/x/operator.token" };
  test("names what is wrong", () => {
    expect(parseOperatorConfig(ok)).toEqual({ port: 8081, tokenFile: ok.token_file });
    for (const raw of [
      undefined,
      { ...ok, port: 80 },
      { ...ok, port: "8081" },
      { ...ok, port: 70_000 },
    ])
      expect(() => parseOperatorConfig(raw)).toThrow("dispatcher.operator.port");
    for (const token_file of [undefined, "operator.token", "/etc/x; y"])
      expect(() => parseOperatorConfig({ ...ok, token_file })).toThrow("token_file");
  });

  test("a token that is empty or missing is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "af-operator-"));
    try {
      const tokenFile = join(dir, "token");
      await expect(readSecret(tokenFile)).rejects.toThrow(tokenFile);
      writeFileSync(tokenFile, " \n");
      await expect(readSecret(tokenFile)).rejects.toThrow("is empty");
      writeFileSync(tokenFile, `${TOKEN}\n`);
      expect(await readSecret(tokenFile)).toBe(TOKEN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
