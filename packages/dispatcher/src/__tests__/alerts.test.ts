/** Each kind of trouble is made, and what the chat channel then gets is read. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Alerter, type LooksOptions, looksOf, parseAlertsConfig, unitState } from "../alerts";
import { DEPLOY, OPERATOR } from "../operator";
import { PROVING } from "../proofs";
import { keepSecret } from "../secrets";
import { type Lease, openDb, Store } from "../store";

const MIN = 60_000;
const T0 = Date.parse("2026-12-12T10:00:00Z");
const DOCS = "https://forge.example/Org/factory/src/branch/main";

let dir: string;
let now: number;
let db: ReturnType<typeof openDb>;
let store: Store;
let chat: ReturnType<typeof Bun.serve>;
let chatCode: number;
let got: string[];
let log: string[];
let units: Record<string, string>;
let problems: { proofs: string | null; release: string | null };
let copies: { copy: string | null; drill: string | null };
let lastTurn: number | null;
let lookMs: number;
let secrets: { name: string; what: string }[];
let mirror: string[];
let options: Partial<LooksOptions>;
let alerter: Alerter;
let stopped: Map<string, string[]>;
/** What the report says, and of which times one was asked for. */
let report: () => string;
let reports: string[];

const url = () => `http://127.0.0.1:${chat.port}/services/s3cret-hook`;
const make = () => {
  const asked = (what: "proofs" | "release") => async () =>
    Response.json({ problem: problems[what] }, { status: problems[what] ? 503 : 200 });
  return new Alerter({
    looks: looksOf({
      ...{ store, numbers: { stopped: () => stopped }, stuckMs: 310 * MIN, minFreePercent: 1 },
      ...{ stateFile: join(dir, "state.sqlite"), now: () => now },
      ...{ proofs: asked("proofs"), release: asked("release") },
      copies: async (kind) => copies[kind],
      secrets: async () => secrets,
      toolMirror: async () => mirror,
      unit: async (name) => {
        const is = units[name.replace(/^.*\./, "")];
        if (is === undefined) throw new Error("systemd does not answer");
        return is;
      },
      ...options,
    }),
    config: { urlFile: join(dir, "url"), file: join(dir, "kept/alerts.json"), settleMinutes: 10 },
    report: {
      hour: 13,
      of: (from, to) => {
        reports.push([from, to].map((at) => new Date(at).toISOString().slice(0, 16)).join(" to "));
        return report();
      },
    },
    ...{ docs: DOCS, lookMs, lastTurn: () => lastTurn, now: () => now, log: (m) => log.push(m) },
  });
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "af-alerts-"));
  now = T0;
  db = openDb(":memory:");
  store = new Store(db, () => now);
  [chatCode, got, log, lastTurn, options, lookMs] = [200, [], [], null, {}, 30_000];
  units = { service: "inactive", timer: "active", path: "active" };
  problems = { proofs: null, release: null };
  copies = { copy: null, drill: null };
  secrets = [];
  mirror = [];
  [stopped, report, reports] = [new Map(), () => "the report", []];
  chat = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const { text } = (await req.json()) as { text: string };
      if (chatCode === 200) got.push(text);
      return new Response("ok", { status: chatCode });
    },
  });
  writeFileSync(join(dir, "url"), `${url()}\n`);
  alerter = make();
  // The channel has been shown to work, and the report of the day before is out.
  await alerter.turn();
  [got, log, reports] = [[], [], []];
});
afterEach(async () => {
  await chat.stop(true);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What is told of the next look, some minutes later. */
const after = async (minutes: number): Promise<string[]> => {
  now += minutes * MIN;
  got = [];
  await alerter.turn();
  // Each day has its report too, and only the tests of that look at it.
  return got.flatMap(
    (m) =>
      m
        .split("\n")
        .filter((l) => l !== "the report")
        .join("\n") || [],
  );
};
/** What is told of something once it has lasted. */
const lasting = async () => {
  expect(await after(0)).toEqual([]);
  expect(await after(9)).toEqual([]);
  return after(1);
};
const health = async () => {
  const res = alerter.health();
  return [res.status, ((await res.json()) as { problem: string | null }).problem];
};
const book = (path: string) => `(<${DOCS}/${path}|what to do>)`;

test("where nothing is wrong nothing is told", async () => {
  expect(await after(0)).toEqual([]);
  expect(log).toEqual([]);
  expect(await health()).toEqual([200, null]);
});

describe("what is told", () => {
  test("a stuck run, with its ticket and its step", async () => {
    store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
    store.enqueue({ ticket: "ENG-2", target: "t", class: "c" });
    const l = store.claim({ owner: "me", leaseMs: 9999 * MIN, limit: 5 }) as Lease;
    store.startRun(l, "r1", "p1");
    store.step(l, "plan", "started");
    expect(await after(310)).toEqual([]);
    now += MIN;
    expect(await lasting()).toEqual([
      `:red_circle: ENG-1 is stuck: run r1 has recorded nothing since 2026-12-12T10:00:00.000Z (plan) ${book("docs/runbooks/stuck-vm.md")}`,
    ]);
  });

  test("a ticket whose runs are put back each time, until one gets further", async () => {
    store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
    const run = (id: string, result: string) => {
      const l = store.claim({ owner: "me", leaseMs: MIN, limit: 5 }) as Lease;
      store.startRun(l, id, "p1");
      store.release(l, { state: "queued", reason: "no node can take a worker", run: { result } });
    };
    run("r0", "failed");
    now += MIN;
    run("r1", "no_room");
    for (let n = 2; n < 40; n++) {
      expect(await after(5)).toEqual([]);
      run(`r${n}`, "no_room");
    }
    // Nobody has tried this one yet, so it only waits.
    store.enqueue({ ticket: "ENG-2", target: "t", class: "c" });
    now += MIN;
    expect(await lasting()).toEqual([
      `:red_circle: ENG-1 gets nowhere: each of its runs since 2026-12-12T10:01:00.000Z was put back before an agent started, the last one because no node could take a worker ${book("docs/runbooks/alerts.md#a-ticket-gets-nowhere")}`,
    ]);
    run("r40", "failed");
    run("r41", "failed");
    await after(1);
    expect((await after(10)).join()).toContain("over since");
  });

  test.each(["moved", "took_over", "stopped", "lost", "upstream"])(
    "a run that ended %s counts no wait before it",
    async (result) => {
      store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
      const run = (id: string, ended: string) => {
        const l = store.claim({ owner: "me", leaseMs: MIN, limit: 5 }) as Lease;
        store.startRun(l, id, "p1");
        store.release(l, { state: "follow_up", reason: "CI failed", run: { result: ended } });
      };
      run("r0", result);
      now += 300 * MIN;
      expect(await after(10)).toEqual([]);
      // From the first wait after it.
      run("r1", "no_answer");
      now += 190 * MIN;
      expect(await after(10)).toEqual([]);
      expect((await after(10)).join()).toContain("the forge or the tracker did not answer");
    },
  );

  test("merged work that does not hold on staging, and that of which nobody knows", async () => {
    for (const ticket of ["ENG-1", "ENG-2", "ENG-3"]) {
      store.enqueue({ ticket, target: "t", class: "c" });
      const l = store.claim({ owner: "me", leaseMs: MIN, limit: 5 }) as Lease;
      store.release(l, { state: "done" });
    }
    store.endRecheck(1, "failed", "criterion 1 fails");
    store.endRecheck(2, "unknown", "no node has room");
    store.endRecheck(3, "held", "all well");
    const told = (await lasting()).join("\n");
    expect(told.split("\n").length).toBe(2);
    expect(told).toContain(
      ":red_circle: ENG-1 was merged, but on staging it doesn't do what was asked for",
    );
    expect(told).toContain("ENG-2 was merged, but it couldn't be confirmed on staging");
    expect(told).toContain("no node has room");
    expect(told).toContain("docs/runbooks/alerts.md#merged-work-does-not-hold-on-staging");
    // Given back to an agent, it is that job's.
    store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
    expect(await after(1)).toEqual([]);
    expect((await after(10)).join()).toContain("over since");
  });

  test("a job that nobody works on any more", async () => {
    store.enqueue({ ticket: "ENG-1", target: "t", class: "c" });
    store.claim({ owner: "me", leaseMs: MIN, limit: 5 });
    now += MIN;
    expect((await lasting()).join()).toContain("ENG-1 is stuck: nothing has happened since");
  });

  test("a pause that the factory made, and no planned one", async () => {
    for (const planned of [OPERATOR, PROVING, DEPLOY]) store.pause(planned, "x");
    store.pause("forge", "it answers 502");
    expect(await lasting()).toEqual([
      `:red_circle: no new work since 2026-12-12T10:00:00.000Z, paused by forge: it answers 502 ${book("docs/troubleshooting.md#what-pauses-new-work")}`,
    ]);
  });

  test("a planned pause that was forgotten", async () => {
    store.pause(OPERATOR, "a look at the disks");
    expect(await after(24 * 60 - 1)).toEqual([]);
    now += MIN;
    expect((await lasting()).join()).toContain("paused by operator: a look at the disks");
  });

  test("a profile whose budget is used up, or that has to sign in", async () => {
    store.pauseProfile("p1", T0 + 60 * MIN, "Its calls of the day count for 10 of 10 USD.");
    store.pauseProfile("p2", null, "sign in again");
    const [text = ""] = await lasting();
    expect(text.split("\n")).toEqual([
      `:red_circle: credential profile p1 is paused until 2026-12-12T11:00:00.000Z: Its calls of the day count for 10 of 10 USD. ${book("docs/runbooks/credential-profiles.md")}`,
      `:red_circle: credential profile p2 is paused until somebody resumes it: sign in again ${book("docs/runbooks/credential-profiles.md")}`,
    ]);
  });

  test("a profile that waits for somebody right after a limit that ended by itself", async () => {
    store.pauseProfile("p1", T0 + 60 * MIN, "used up");
    store.pauseProfile("p2", T0 + 60 * MIN, "used up");
    expect(await lasting()).toHaveLength(1);
    now = T0 + 60 * MIN;
    store.badCredential("p1", "The credential of p1 cannot be used: it is empty");
    store.pauseProfile("p2", null, "sign in again");
    const told = [...(await after(0)), ...(await after(9)), ...(await after(1))].join("\n");
    expect(told).toContain(
      "p1 is paused until its credential is right: The credential of p1 cannot be used: it is empty",
    );
    expect(told).toContain("p2 is paused until somebody resumes it: sign in again");
  });

  test("a failed rebuild, a timer that does not go, and nobody to hear the runs", async () => {
    units = { service: "failed", timer: "inactive", path: "failed" };
    const [text = ""] = await lasting();
    expect(text).toContain("the last rebuild of the worker templates failed");
    expect(text).toContain("the timer of the template rebuild is inactive");
    expect(text).toContain("ask for a new template: the path unit is failed");
  });

  test("copies of the state that are not made, and one that would not do", async () => {
    copies = { copy: "the last one is from noon", drill: "it is damaged" };
    const text = (await lasting()).join();
    expect(text).toContain("the state is not copied: the last one is from noon");
    expect(text).toContain("a copy of the state may be of no use: it is damaged");
    expect(text).toContain("docs/runbooks/state-copies.md");
  });

  test("a deployment that went wrong, once it has lasted", async () => {
    problems = { proofs: null, release: "c1 did not pass CI" };
    const [text = ""] = await lasting();
    expect(text).toContain(
      `main does not go live: c1 did not pass CI ${book("docs/runbooks/dispatcher-host.md")}`,
    );
  });

  test("each proof that does not hold at once, also one that fails while another still does", async () => {
    problems.proofs = "these do not hold: steps codex";
    expect((await after(0)).join()).toContain(
      `the live proofs do not hold: steps codex does not hold ${book("docs/runbooks/live-proofs.md")}`,
    );
    // graph, 2026-12-19: it failed behind the agents' steps, under one key, and nobody was told.
    problems.proofs = "these do not hold: graph, steps codex";
    const said = (await after(1)).join();
    expect(said).toContain("the live proofs do not hold: graph does not hold");
    expect(said).not.toContain("steps codex");
  });

  test("a disk that is nearly full", async () => {
    options = { minFreePercent: 101 };
    alerter = make();
    expect((await lasting()).join()).toMatch(/only \d+ % is free on the disk with the state file/);
  });

  test("a look that cannot tell", async () => {
    units = {};
    expect((await lasting()).join()).toContain(
      "cannot tell whether something is wrong with rebuild: systemd does not answer",
    );
  });

  test("an answer that does not say whether there is a problem", async () => {
    options = { proofs: async () => Response.json({ holds: false }, { status: 503 }) };
    alerter = make();
    expect((await lasting()).join()).toContain(
      "wrong with proofs: the answer 503 does not say whether there is a problem",
    );
  });

  test("a look that hangs, and the others all the same", async () => {
    options = { release: () => new Promise(() => {}) };
    problems.proofs = "x";
    lookMs = 20;
    alerter = make();
    const told = (await lasting()).join();
    expect(told).toContain("wrong with deployment: no answer in 0.02 s");
    expect(told).toContain("the live proofs do not hold: x");
  });

  test("an error of any length, cut", async () => {
    problems.proofs = "x".repeat(9000);
    expect((await lasting()).join().length).toBeLessThan(700);
    // Cut through the middle of a sign, the chat could not read the message.
    problems.release = "\u{1F534}".repeat(400);
    await lasting();
    expect(await Bun.file(join(dir, "kept/alerts.json")).text()).not.toMatch(/\\ud83d/i);
  });
});

describe("one trouble", () => {
  test("is told once, also after a restart, and once more when it is over", async () => {
    problems.proofs = "x does not hold";
    expect(await lasting()).toHaveLength(1);
    expect(await after(1)).toEqual([]);
    // What is said of it may change while it lasts.
    problems.proofs = "x and y do not hold";
    expect(await after(600)).toEqual([]);
    alerter = make();
    expect(await after(1)).toEqual([]);
    problems.proofs = null;
    expect(await after(1)).toEqual([]);
    expect(await after(9)).toEqual([]);
    expect(await after(1)).toEqual([
      ":large_green_circle: over since 2026-12-12T20:13:00.000Z: the live proofs do not hold: x does not hold",
    ]);
    expect(await after(1)).toEqual([]);
    problems.proofs = "z";
    expect(await lasting()).toHaveLength(1);
  });

  test("that comes and goes is one", async () => {
    problems.release = "x";
    expect(await lasting()).toHaveLength(1);
    for (const problem of [null, "x", null, "x", null]) {
      problems.release = problem;
      expect(await after(6)).toEqual([]);
    }
    expect(await after(10)).toHaveLength(1);
  });

  test("that ends by itself is not told, and one that keeps coming back is", async () => {
    problems.release = "x";
    await after(0);
    problems.release = null;
    expect(await after(2)).toEqual([]);
    expect(await after(20)).toEqual([]);
    for (const problem of ["x", null, "x"]) {
      problems.release = problem;
      expect(await after(4)).toEqual([]);
    }
    expect(await after(4)).toHaveLength(1);
  });

  test("is not over because nobody could look", async () => {
    units = { service: "failed", timer: "active", path: "active" };
    expect(await lasting()).toHaveLength(1);
    units = {};
    const blind = (await lasting()).join();
    expect(blind).toContain("cannot tell");
    expect(blind).not.toContain("over since");
    expect(await after(60)).toEqual([]);
    units = { service: "failed", timer: "active", path: "active" };
    await after(1);
    expect(await after(10)).toEqual([expect.stringContaining("cannot tell")]);
  });
});

test("a rebuild that failed is not over because it is tried again", async () => {
  units.service = "failed";
  expect(await lasting()).toHaveLength(1);
  units.service = "activating";
  expect(await after(1)).toEqual([]);
  expect(await after(60)).toEqual([]);
  units.service = "failed";
  expect(await after(1)).toEqual([]);
  units.service = "inactive";
  await after(1);
  expect((await after(10)).join()).toContain("over since");
});

describe("what does not get through", () => {
  test("is told later, and is asked for from outside until then", async () => {
    problems.proofs = "x";
    chatCode = 500;
    expect(await lasting()).toEqual([]);
    expect(log).toEqual([
      expect.stringContaining("do not hold: x"),
      expect.stringMatching(/not told yet, .*: the chat answered 500/),
    ]);
    expect(await health()).toEqual([503, expect.stringContaining("alerts do not get through")]);
    chatCode = 200;
    expect(await after(1)).toHaveLength(1);
    expect(await health()).toEqual([200, null]);
  });

  test("is told later though it is over by then, and so is what came meanwhile", async () => {
    problems.proofs = "x";
    chatCode = 500;
    await lasting();
    problems = { proofs: null, release: "y" };
    for (const minutes of [1, 9, 1, 9]) {
      expect(await after(minutes)).toEqual([]);
      expect((await health())[0]).toBe(503);
    }
    // Also by the next release.
    alerter = make();
    chatCode = 200;
    const [text = ""] = await after(1);
    expect(text.split("\n")).toEqual([
      expect.stringContaining(":red_circle: the live proofs do not hold: x"),
      expect.stringContaining(":red_circle: main does not go live: y"),
      expect.stringContaining(":large_green_circle: over since"),
    ]);
    expect(await after(1)).toEqual([]);
    expect(await health()).toEqual([200, null]);
  });

  test("is told in more than one message when it is much", async () => {
    for (let i = 0; i < 25; i++) store.pauseProfile(`p${i}`, null, "x");
    const told = await lasting();
    expect(told.map((text) => text.split("\n").length)).toEqual([20, 5]);
  });

  test("a save that is under way is not one that failed", async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 20; i++) {
      let going = true;
      const turn = alerter.turn().finally(() => {
        going = false;
      });
      while (going) {
        seen.add(alerter.health().status);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await turn;
    }
    expect([...seen]).toEqual([200]);
  });

  test("a new address is tried at once, and once", async () => {
    writeFileSync(join(dir, "url"), `${url()}-new`);
    chatCode = 404;
    expect(await after(1)).toEqual([]);
    expect(await health()).toEqual([503, expect.stringContaining("alerts do not get through")]);
    chatCode = 200;
    expect(await after(1)).toEqual(["The factory's alerts come here from now on."]);
    alerter = make();
    expect(await after(1)).toEqual([]);
    expect(await health()).toEqual([200, null]);
  });

  test("an address with another host behind a local one is refused", async () => {
    writeFileSync(join(dir, "url"), "http://127.0.0.1:80@chat.example/services/x");
    await after(1);
    expect(log.join("\n")).toContain("is not https");
  });

  test("a missing address is said before there is anything to tell", async () => {
    rmSync(join(dir, "url"));
    await after(0);
    expect((await health())[0]).toBe(503);
    writeFileSync(join(dir, "url"), "http://chat.example/services/x");
    await after(1);
    expect(log.join("\n")).toContain("is not https");
    expect((await health())[0]).toBe(503);
    writeFileSync(join(dir, "url"), url());
    await after(1);
    expect((await health())[0]).toBe(200);
  });

  test("a file that cannot be read tells everything once more", async () => {
    problems.proofs = "x";
    expect(await lasting()).toHaveLength(1);
    const entry = { of: "proofs", what: "", since: "then", gone: null };
    for (const broken of [
      "{",
      "null",
      JSON.stringify({ troubles: { a: entry }, outbox: [], channel: "" }),
    ]) {
      writeFileSync(join(dir, "kept/alerts.json"), broken);
      alerter = make();
      await after(0);
      expect((await after(10)).join()).toContain("the live proofs do not hold: x");
      expect(log.splice(0).join()).toContain("cannot be read");
    }
  });

  test("a file that cannot be written repeats nothing, and is noticed from outside", async () => {
    await after(0);
    // As on a full disk: nothing can be put in its place.
    rmSync(join(dir, "kept"), { recursive: true });
    writeFileSync(join(dir, "kept"), "");
    problems.proofs = "x";
    await expect(alerter.turn()).rejects.toThrow();
    now += 10 * MIN;
    await expect(alerter.turn()).rejects.toThrow();
    expect(got).toHaveLength(1);
    await expect(alerter.turn()).rejects.toThrow();
    expect(got).toHaveLength(1);
    expect(await health()).toEqual([503, expect.stringContaining("cannot be saved")]);
  });
});

test("no alert holds a secret, and none can call everybody", async () => {
  const secret = keepSecret("alerts-other-0123");
  store.pauseProfile("p1", null, `<!channel> & ${secret}`);
  const [text = ""] = await lasting();
  expect(text).toContain("&lt;!channel&gt; &amp; [REDACTED]");
  const kept = await Bun.file(join(dir, "kept/alerts.json")).text();
  for (const said of [text, kept, log.join()]) {
    expect(said).not.toContain(secret);
    expect(said).not.toContain("s3cret-hook");
  }
});

describe("asked from outside", () => {
  test("it says when nothing looks any more", async () => {
    await after(0);
    now += 15 * MIN;
    expect((await health())[0]).toBe(200);
    now += 1;
    expect(await health()).toEqual([503, "nothing looks for troubles any more"]);
  });

  test("it says when the loop has stopped", async () => {
    lastTurn = T0;
    await after(15);
    expect((await health())[0]).toBe(200);
    await after(1);
    expect(await health()).toEqual([
      503,
      expect.stringContaining("the loop that works on tickets has stopped, or fails"),
    ]);
  });
});

test("it looks by itself until it is told to stop", async () => {
  problems.proofs = "x";
  const stop = alerter.start(1);
  const file = Bun.file(join(dir, "kept/alerts.json"));
  while (!(await file.text()).includes("proofs")) await Bun.sleep(1);
  now += 10 * MIN;
  while (got.length === 0) await Bun.sleep(1);
  await stop();
  const was = log.length;
  now += 10 * MIN;
  problems.proofs = null;
  await Bun.sleep(20);
  expect([got.length, log.length]).toEqual([1, was]);
});

test("systemd is asked what a unit is, and an error is one", async () => {
  const path = process.env.PATH;
  const says = (script: string) =>
    writeFileSync(join(dir, "systemctl"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${path}`;
  try {
    says('echo "$5"');
    expect(await unitState("x.timer")).toBe("x.timer");
    says("echo no bus >&2; exit 1");
    await expect(unitState("x.timer")).rejects.toThrow("systemctl ended with 1: no bus");
    says("exec sleep 60");
    await expect(unitState("x.timer", 50)).rejects.toThrow("it did not answer");
  } finally {
    process.env.PATH = path;
  }
});

test("a secret that is too old is told once, by its name, and is over when it is replaced", async () => {
  secrets = [{ name: "a.token", what: "is 90 days old and may be 90" }];
  await after(0);
  expect((await after(10)).join()).toMatch(
    /the secret a\.token is 90 days old and may be 90 \(<.*docs\/reference\/secrets\.md/,
  );
  secrets = [{ name: "a.token", what: "is 91 days old and may be 90" }];
  expect(await after(24 * 60)).toEqual([]);
  secrets = [];
  await after(1);
  expect((await after(10)).join()).toContain("over since");
});

test("a broken copy of Bun and uv on the forge is told, with its runbook, until it is mended", async () => {
  mirror = ["template: pve1: bun came from GitHub: the forge did not give it"];
  await after(0);
  expect((await after(10)).join()).toMatch(
    /the forge's copy of Bun and uv: template: pve1: bun came from GitHub: the forge did not give it \(<.*vm-template\.md#the-forges-copy-of-bun-and-uv/,
  );
  mirror = [];
  await after(1);
  expect((await after(10)).join()).toContain("over since");
});

test("a ticket class that has stopped is told with the tickets that are why, until it is open", async () => {
  stopped.set("small", ["ENG-1", "ENG-2"]);
  expect((await lasting()).join()).toMatch(
    /the ticket class small takes no new runs.*\(ENG-1, ENG-2\).*daily-report\.md#a-class-has-stopped/,
  );
  stopped.clear();
  await after(1);
  expect((await after(10)).join()).toContain("over since");
});

describe("the daily report", () => {
  /** What the chat gets when it is this late on that day of December. */
  const at = async (day: number, time: string) => {
    now = Date.parse(`2026-12-${day}T${time}:00Z`);
    got = [];
    await alerter.turn();
    return got;
  };
  const days = (from: number, to: number) => `2026-12-${from}T13:00 to 2026-12-${to}T13:00`;

  test("is about the day up to its hour, and one day has one, also after a restart", async () => {
    expect(await at(12, "12:59")).toEqual([]);
    expect(await at(12, "13:00")).toEqual(["the report"]);
    expect(reports).toEqual([days(11, 12)]);
    expect(await at(12, "13:01")).toEqual([]);
    alerter = make();
    expect(await at(12, "23:00")).toEqual([]);
    expect(await at(13, "12:59")).toEqual([]);
    expect(await at(13, "13:20")).toEqual(["the report"]);
    expect(reports).toEqual([days(11, 12), days(12, 13)]);
  });

  test("the first one goes out at once, also on a host that had alerts before", async () => {
    const file = join(dir, "kept/alerts.json");
    const { reported, ...older } = JSON.parse(readFileSync(file, "utf8"));
    expect(reported).toBe("2026-12-11T13:00:00.000Z");
    writeFileSync(file, JSON.stringify(older));
    alerter = make();
    expect(await at(12, "10:05")).toEqual(["the report"]);
    expect(reports).toEqual([days(10, 11)]);
  });

  test("of the days that the host was down is one, about all of them", async () => {
    alerter = make();
    expect(await at(15, "09:00")).toEqual(["the report"]);
    expect(reports).toEqual([days(11, 14)]);
  });

  test("that does not get through is tried again, and the host is not well until then", async () => {
    chatCode = 500;
    expect(await at(12, "13:00")).toEqual([]);
    expect((await health())[0]).toBe(503);
    // It is kept, and made only once.
    alerter = make();
    expect(await at(12, "13:01")).toEqual([]);
    chatCode = 200;
    expect(await at(12, "13:02")).toEqual(["the report"]);
    expect(reports).toEqual([days(11, 12)]);
    expect(await health()).toEqual([200, null]);
  });

  test("that cannot be made is tried again, and told when that stays so", async () => {
    report = () => {
      throw new Error("no such column");
    };
    expect(await at(12, "13:00")).toEqual([]);
    expect((await at(12, "13:10")).join()).toMatch(
      /the daily report cannot be made: no such column.*daily-report\.md/,
    );
    report = () => "the report";
    expect(await at(12, "13:11")).toEqual(["the report"]);
    expect(reports.at(-1)).toBe(days(11, 12));
    expect((await at(12, "13:21")).join()).toContain("over since");
  });

  test("calls nobody and holds no secret, whatever is in it", async () => {
    const secret = keepSecret("report-secret-0123");
    report = () => `*small* <!channel> ${secret}`;
    expect(await at(12, "13:00")).toEqual(["*small* &lt;!channel&gt; [REDACTED]"]);
  });

  test("a time that has not come yet in the file keeps no report back", async () => {
    const file = join(dir, "kept/alerts.json");
    const kept = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...kept, reported: "2027-12-11T13:00:00.000Z" }));
    alerter = make();
    expect(await at(12, "10:05")).toEqual(["the report"]);
    expect(reports).toEqual([days(10, 11)]);
  });

  test("a time that is none in the file makes it begin anew", async () => {
    const file = join(dir, "kept/alerts.json");
    const kept = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...kept, reported: "yesterday" }));
    alerter = make();
    await at(12, "10:05");
    expect(reports).toEqual([days(10, 11)]);
  });
});

describe("the config", () => {
  const ok = {
    url_file: "/etc/x/url",
    file: "/var/x.json",
    settle_minutes: 10,
    min_free_percent: 15,
  };

  test("the one in the repo is usable", async () => {
    const file = new URL("../../../../config/factory.yaml", import.meta.url);
    const { dispatcher } = Bun.YAML.parse(await Bun.file(file).text()) as {
      dispatcher: { alerts: unknown };
    };
    expect(parseAlertsConfig(dispatcher.alerts).settleMinutes).toBeGreaterThan(0);
  });

  test("a key that is missing or wrong is named", () => {
    expect(() => parseAlertsConfig(undefined)).toThrow("dispatcher.alerts.url_file");
    for (const [key, value] of [
      ["url_file", "url"],
      ["file", "x; y"],
      ["settle_minutes", 0],
      ["settle_minutes", 1441],
      ["min_free_percent", "15"],
      ["min_free_percent", 91],
    ] as const)
      expect(() => parseAlertsConfig({ ...ok, [key]: value })).toThrow(`dispatcher.alerts.${key} `);
  });
});
