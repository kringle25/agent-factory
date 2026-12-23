import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Follower } from "../follow";
import { ForgeError } from "../forge";
import { Loop, type LoopOptions } from "../loop";
import { janitorSweep, newStarts } from "../proxmox/workers";
import { type AgentSteps, Runner } from "../runner";
import { keepSecret, redact } from "../secrets";
import { type Job, openDb, Store } from "../store";
import { TrackerError } from "../tracker";
import { UploadTokens } from "../upload";
import { CERT, CFG, FakeCluster, POOL, runs, WANT, workers } from "./fake-cluster";
import {
  CLASSES,
  FakeForge,
  FakeTracker,
  INVARIANTS,
  later,
  REVIEWED,
  STATES,
  TREE,
  WORK,
} from "./fakes";

const MIN = 60_000;
let db: Database;
let uploads: string;
let clock: number;
/** How often staging was looked at. */
let store: Store;
let forge: FakeForge;
let tracker: FakeTracker;
let pve: FakeCluster;
let lines: string[];
let tokens: UploadTokens;
/** What the agent does in its implement step. */
let implement: () => Promise<undefined>;
/** What it says about its work. */
let said: { title: string; body: string };
let credential: string;

beforeEach(() => {
  clock = 10_000_000;
  db = openDb(":memory:");
  uploads = mkdtempSync(join(tmpdir(), "af-loop-"));
  store = new Store(db, () => clock);
  forge = new FakeForge();
  tracker = new FakeTracker();
  pve = new FakeCluster();
  lines = [];
  implement = async () => undefined;
  said = { title: "ENG-1: a fix", body: "x" };
  credential = "a-credential-0123";
  tokens = new UploadTokens(db, () => clock);
});
afterEach(() => {
  db.close();
  rmSync(uploads, { recursive: true, force: true });
});

const make = (over: Partial<LoopOptions> = {}) => {
  const log = (m: string) => void lines.push(m);
  const now = () => clock;
  const nothing = async () => undefined;
  const agent: AgentSteps = {
    ...{ context: nothing, workspace: nothing, plan: nothing },
    ...{ verify: nothing, guard: nothing, commit: nothing },
    review: async () => REVIEWED,
    implement: () => implement(),
    handback: async () => ({ commit: WORK, ...said }),
    transcript: async () => {},
  };
  const runner = new Runner({
    ...{ store, forge, agent, protectedBranch: "main", uploads, now, log },
    dropRun: async () => {},
    stopped: () => new Set(),
    labelsOf: () => [],
    toolchain: async () => WANT,
    treeOf: async () => TREE,
    changedBy: async () => [],
    hooks: { dir: ".githooks", required: ["pre-commit"] },
    rebuild: nothing as () => Promise<never>,
    workers: {
      ...{ pve, pool: POOL, net: workers.network, cfg: CFG },
      ...{ dispatcherCert: CERT, starts: newStarts() },
    },
    tokens,
    credential: async () => ({ name: "AGENT_KEY", value: credential }),
    classes: { backend: ["p1"] },
    profiles: {
      p1: {
        ...{ kind: "subscription-oauth", provider: "x", call: { model: "m" } },
        ...{ concurrency: 2, coolOffMs: 10 * MIN },
      },
    },
    ...{ owner: "host", maxJobs: 2, leaseMs: 5 * MIN },
  });
  const follower = new Follower({
    ...{ store, tracker, forge, states: STATES, maxFollowUps: 2, ciStartMs: 5 * MIN, now, log },
    proposes: true,
    ciMaxMs: 60 * MIN,
    target: {
      name: "app",
      classes: CLASSES,
      testJobs: /^Test shard/,
      gateJobs: /^CI Gate$/,
      ignoreChecks: null,
      decider: "d1",
      team: "ENG",
    },
    invariants: async () => INVARIANTS,
  });
  const sweep = () =>
    janitorSweep({
      ...{ pve, pool: POOL, cfg: CFG, now, log },
      runState: async (id) => store.runState(id),
    });
  return new Loop({
    ...{ store, follower, runner, sweep, uploads, maxDeaths: 3, now, log },
    rechecker: { pass: async () => {}, stop: async () => {} },
    proposer: { pass: async () => {}, stop: async () => {} },
    watch: { pass: async () => {} },
    people: async () => {},
    ...{ tickMs: 5, pollMs: 5 * MIN, sweepMs: 5 * MIN },
    ...over,
  });
};
const job = (id = 1) => store.job(id) as Job;
const until = async (what: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (what()) return;
    await Bun.sleep(5);
  }
  throw new Error(`it never came to that:\n${lines.join("\n")}`);
};
const ticket = () => {
  const t = tracker.tickets.get("ENG-1");
  return [t?.state, ...(t?.labels ?? [])].join(" ");
};

describe("the loop", () => {
  test("takes a ready ticket to a merged pull request", async () => {
    tracker.add("ENG-1");
    const loop = make();
    const over = loop.run();
    await until(() => ticket() === "In Progress agent:active" && job()?.state === "full_ci");
    expect(forge.pulls).toMatchObject([{ branch: "agent/eng-1", draft: false }]);
    forge.green();
    store.receive("forge", "d-1", { kind: "ci", subject: `app@${WORK}` });
    loop.wake();
    await until(() => ticket() === "In Review agent:active");
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    store.receive("forge", "d-2", { kind: "pull", subject: "app#1" });
    loop.wake();
    await until(() => ticket() === "Done");
    await loop.stop();
    await over;
    expect(job().state).toBe("done");
    expect(runs(pve)).toEqual([]);
    expect(store.pauses()).toEqual([]);
  });

  test("works five tickets two at a time", async () => {
    for (const n of [1, 2, 3, 4, 5]) tracker.add(`ENG-${n}`);
    let at = 0;
    const seen: number[] = [];
    implement = async () => {
      seen.push(++at, runs(pve).length);
      await Bun.sleep(10);
      at--;
      return undefined;
    };
    const loop = make();
    const over = loop.run();
    await until(() => [1, 2, 3, 4, 5].every((n) => job(n)?.state === "full_ci"));
    await loop.stop();
    await over;
    expect(Math.max(...seen)).toBe(2);
  });

  test.each(["rechecker", "proposer"] as const)(
    "gives the %s its turn with every poll, and ends it with itself",
    async (part) => {
      let [ended, fails, passes] = [0, true, 0];
      const pass = async () => {
        passes++;
        if (fails) throw new Error("the tracker is down");
      };
      const loop = make({ [part]: { pass, stop: async () => void ended++ } });
      expect(await loop.turn()).toBe(false);
      // One that failed is not forgotten in the turns without a poll.
      expect(await loop.turn()).toBe(false);
      expect(passes).toBe(1);
      fails = false;
      clock += 5 * MIN;
      expect(await loop.turn()).toBe(true);
      expect(passes).toBe(2);
      await loop.stop();
      expect(ended).toBe(1);
    },
  );

  test("does not start without required checks", async () => {
    forge.fail.required = new ForgeError("main has no required checks", null);
    await expect(make().run()).rejects.toThrow("no required checks");
  });

  test("wakes when told to, and when a run ends", async () => {
    tracker.add("ENG-1");
    const loop = make({ tickMs: 60 * MIN });
    const over = loop.run();
    // The run ends long before the next tick, and its ticket is told all the same.
    await until(() => job()?.state === "full_ci" && store.unannounced().length === 0);
    store.receive("tracker", "d-1", { kind: "ticket", subject: "ENG-2" });
    tracker.add("ENG-2");
    loop.wake();
    await until(() => store.newest("ENG-2")?.state === "full_ci");
    await loop.stop();
    await over;
  });

  test("says when it last went round, also while a turn hangs", async () => {
    const hangs = Promise.withResolvers<void>();
    let turns = 0;
    const pass = async () => {
      clock += 1000;
      if (++turns === 2) await hangs.promise;
      return true;
    };
    const loop = make({ follower: { start: async () => {}, pass } });
    expect(loop.lastTurn).toBeNull();
    const began = clock;
    const over = loop.run();
    expect(loop.lastTurn).toBe(began);
    await until(() => turns === 2);
    expect(loop.lastTurn).toBe(began + 1000);
    hangs.resolve();
    await until(() => turns === 3);
    await loop.stop();
    await over;
    expect(loop.lastTurn).toBe(clock);
  });

  test("a turn with a part that failed is not one that went round", async () => {
    let turns = 0;
    let broken = true;
    const pass = async () => {
      clock += 1000;
      turns++;
      if (broken) throw new Error("no such column");
      return true;
    };
    const loop = make({ follower: { start: async () => {}, pass } });
    const began = clock;
    const over = loop.run();
    await until(() => turns === 3);
    expect(loop.lastTurn).toBe(began);
    expect(lines.join("\n")).toContain("following failed: Error: no such column");
    broken = false;
    await until(() => (loop.lastTurn ?? 0) > began);
    await loop.stop();
    await over;
  });

  test("one thing that could not be followed fails the turns up to the next poll", async () => {
    const answers = [false, true, true];
    const pass = async () => answers.shift() as boolean;
    const loop = make({ follower: { start: async () => {}, pass } });
    expect(await loop.turn()).toBe(false);
    // Not everything was looked at in this one.
    expect(await loop.turn()).toBe(false);
    clock += 5 * MIN;
    expect(await loop.turn()).toBe(true);
  });

  test("what runs need is checked with a poll, and has failed until one works", async () => {
    let fails = true;
    const runner = {
      ...{ take: () => null, stop: async () => {}, tidy: async () => {} },
      check: async () => {
        if (fails) throw new Error("it is gone");
      },
    };
    const loop = make({ runner, follower: { start: async () => {}, pass: async () => true } });
    expect(await loop.turn()).toBe(false);
    expect(await loop.turn()).toBe(false);
    fails = false;
    expect(await loop.turn()).toBe(false);
    clock += 5 * MIN;
    expect(await loop.turn()).toBe(true);
  });

  test("looks at the protected branch with a poll, before it starts runs", async () => {
    let breaks = true;
    const looks: number[] = [];
    const pass = async () => {
      looks.push(pve.calls.filter((c) => c.endsWith("/clone")).length);
      if (breaks) throw new Error("no such workflow");
    };
    const l = make({ watch: { pass } });
    expect(await l.turn()).toBe(false);
    expect(lines.join("\n")).toContain("watching the protected branch");
    // It has failed until one works, also between two polls.
    expect(await l.turn()).toBe(false);
    expect(looks.length).toBe(1);
    breaks = false;
    clock += 5 * MIN;
    expect(await l.turn()).toBe(true);
  });

  test("reads what people changed with a poll, before it starts runs", async () => {
    let breaks = true;
    const looks: number[] = [];
    const people = async () => {
      looks.push(pve.calls.filter((c) => c.endsWith("/clone")).length);
      if (breaks) throw new Error("the forge is down");
    };
    tracker.add("ENG-1");
    const l = make({ people });
    expect(await l.turn()).toBe(false);
    expect(lines.join("\n")).toContain("reading what people changed");
    expect(await l.turn()).toBe(false);
    expect(looks).toEqual([0]);
    breaks = false;
    clock += 5 * MIN;
    expect(await l.turn()).toBe(true);
    await l.stop();
  });

  test("goes round again at once when woken in the middle of a turn", async () => {
    let turns = 0;
    const loop = make({
      tickMs: 60 * MIN,
      follower: {
        start: async () => {},
        pass: async () => {
          if (++turns === 1) loop.wake();
          return true;
        },
      },
    });
    const over = loop.run();
    await until(() => turns === 2);
    await Bun.sleep(10);
    expect(turns).toBe(2);
    await loop.stop();
    await over;
  });

  test("stops its runs where they can be done again, and ends", async () => {
    tracker.add("ENG-1");
    implement = () => new Promise(() => {});
    const loop = make();
    const over = loop.run();
    await until(() => runs(pve).some((v) => v.status === "running"));
    await loop.stop();
    await over;
    expect(job()).toMatchObject({ state: "queued", reason: "the dispatcher was stopped" });
  });

  test("a tracker that is down keeps no finished VM alive", async () => {
    tracker.fail = { labelled: new TrackerError("down", { afterMs: 1 }) };
    pve.add(9200, { name: "af-run-eng-9-9-9" });
    const loop = make();
    await loop.turn();
    await until(() => !pve.vms.has(9200));
    expect(store.pauses().map((p) => p.source)).toEqual(["tracker"]);
  });

  test("a part that throws does not keep the next from its turn", async () => {
    tracker.add("ENG-1");
    const loop = make({
      follower: { start: async () => {}, pass: () => Promise.reject(new Error("a bug")) },
    });
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    await loop.turn();
    await until(() => job().state === "full_ci");
    expect(lines.join("\n")).toContain("following failed: Error: a bug");
  });

  test("polls and sweeps only as often as it should", async () => {
    let sweeps = 0;
    const polls: boolean[] = [];
    const loop = make({
      sweep: async () => void sweeps++,
      follower: { start: async () => {}, pass: async (poll) => polls.push(poll) > 0 },
    });
    for (const n of [1, 2]) {
      await loop.turn();
      await until(() => sweeps === n);
      // Over, so that only the time holds the next one back.
      await Bun.sleep(5);
      await loop.turn();
      await Bun.sleep(5);
      expect(sweeps).toBe(n);
      clock += 5 * MIN;
    }
    expect(polls).toEqual([true, false, true, false]);
  });

  test("sweeps again only after the last sweep is done", async () => {
    let sweeps = 0;
    const loop = make({
      sweep: () => {
        sweeps++;
        return new Promise(() => {});
      },
    });
    await loop.turn();
    await until(() => sweeps === 1);
    clock += 5 * MIN;
    await loop.turn();
    await Bun.sleep(5);
    expect(sweeps).toBe(1);
  });

  test("a sweep does not speak for trouble that came after it began", async () => {
    const go = Promise.withResolvers<void>();
    let sweeps = 0;
    const loop = make({
      sweep: () => {
        sweeps++;
        return go.promise;
      },
    });
    await loop.turn();
    await until(() => sweeps === 1);
    store.pause("proxmox", "cloning failed");
    go.resolve();
    await Bun.sleep(5);
    expect(store.pauses().length).toBe(1);
  });

  test("ends only when its sweep has", async () => {
    const go = Promise.withResolvers<void>();
    let sweeps = 0;
    const loop = make({
      sweep: () => {
        sweeps++;
        return go.promise;
      },
    });
    let ended = false;
    const over = loop.run().then(() => {
      ended = true;
    });
    await until(() => sweeps === 1);
    await loop.stop();
    await Bun.sleep(20);
    expect(ended).toBe(false);
    go.resolve();
    await over;
  });

  test("checks with every poll what runs were held back for", async () => {
    store.enqueue({ ticket: "ENG-1", target: "app", class: "gone" });
    tracker.add("ENG-1");
    await make().turn();
    expect(job().state).toBe("blocked");
  });

  test("one run's leftovers that cannot be deleted do not keep the others'", async () => {
    const tidied: string[] = [];
    for (const id of ["a-1", "b-2", "c-3"]) mkdirSync(join(uploads, id));
    const loop = make({
      runner: {
        check: async () => {},
        take: () => null,
        stop: async () => {},
        tidy: async (id) => {
          tidied.push(id);
          if (id !== "c-3") throw new Error("disk");
        },
      },
    });
    await loop.turn();
    await until(() => tidied.length === 3);
    expect(lines.filter((l) => l.startsWith("tidying up after")).length).toBe(2);
  });

  test("a cluster that cannot be swept holds back new runs until it can", async () => {
    tracker.add("ENG-1");
    pve.add(9200, { name: "af-run-eng-9-9-9", status: "stopped" });
    const del = pve.del.bind(pve);
    pve.del = () => Promise.reject(new Error("cluster down"));
    const loop = make({ sweepMs: 0 });
    await loop.turn();
    await until(() => store.pauses().length === 1);
    expect(store.pauses()).toMatchObject([{ source: "proxmox" }]);
    expect(store.pauses()[0]?.reason).toContain("cluster down");
    pve.del = del;
    clock++;
    await loop.turn();
    await until(() => store.pauses().length === 0);
  });
});

describe("a secret", () => {
  /** What was written to the configs of VMs. */
  let configs: string[];
  beforeEach(() => {
    configs = [];
    const put = pve.put.bind(pve);
    pve.put = (path, body) => {
      configs.push(JSON.stringify(body));
      return put(path, body);
    };
  });
  /** All that a run leaves behind, of which a part has any of these in it. */
  const leaks = (secrets: string[]) => {
    const places = {
      // As main.ts prints it.
      log: redact(lines.join("\n")),
      queue: Buffer.from(db.serialize()).toString("latin1"),
      tracker: [...tracker.comments.values(), ...tracker.calls].join("\n"),
      forge: JSON.stringify(forge.pulls) + forge.calls.join("\n"),
      commands: pve.commands.flat().join("\n"),
      configs: configs.join("\n"),
    };
    // A part of one, such as a cut leaves, is a leak too.
    return Object.entries(places)
      .filter(([, text]) => secrets.some((s) => text.includes(s.slice(0, 10))))
      .map(([name]) => name);
  };
  /**
   * One ticket whose errors quote every secret and one whose pull request does,
   * from start to end. `tag` makes the secrets new ones.
   */
  const runAll = async (tag: string, keep: (value: string) => unknown) => {
    const held = ["hook", "oper", "pool", "forg", "trac"].map((n) => `${n}-${tag}-0123456789`);
    for (const s of held) keep(s);
    credential = `cred-${tag}-0123456789`;
    const secrets = () => [...held, credential, ...minted];
    const minted: string[] = [];
    implement = async () => {
      minted.push(tokens.mint("eng-1-1-1", "bundle", MIN));
      const all = secrets().join(" ");
      said = { title: `a fix ${all}`, body: `it says ${all}` };
      if (tag === "open") {
        // Nothing does this: it shows that the search would find it there.
        pve.commands.push(["echo", all]);
        configs.push(all);
      }
      // The last one is cut in two where a reason ends.
      if (tickets === 1) throw new Error(`${all} ${"x".repeat(2_000 - all.length - 17)} ${all}`);
      return undefined;
    };
    let tickets = 1;
    tracker.add("ENG-1");
    const loop = make();
    const over = loop.run();
    await until(() => tracker.tickets.get("ENG-1")?.labels.includes("agent:blocked") ?? false);
    tickets = 2;
    tracker.add("ENG-2");
    clock += 5 * MIN;
    loop.wake();
    await until(() => store.newest("ENG-2")?.state === "full_ci");
    await loop.stop();
    await over;
    return secrets();
  };

  test("is in nothing that a run leaves behind, whatever quotes it", async () => {
    const secrets = await runAll("kept", keepSecret);
    expect(secrets.length).toBeGreaterThan(8);
    expect(leaks(secrets)).toEqual([]);
    expect(configs.length).toBeGreaterThan(0);
    expect(forge.pulls[0]?.title).toContain("a fix [REDACTED] [REDACTED]");
  });

  test("would be found there by the same search if nobody had kept it", async () => {
    const secrets = await runAll("open", () => {});
    expect(leaks(secrets)).toEqual(["log", "queue", "tracker", "forge", "commands", "configs"]);
    // The runner keeps the credential itself, so only what was planted has it.
    expect(leaks([credential])).toEqual(["commands", "configs"]);
  });
});

describe("after a crash", () => {
  /** A run that a dispatcher left when it died, with its VM and an upload. */
  const crash = (handedBack: boolean) => {
    store.enqueue({ ticket: "ENG-1", target: "app", class: "backend" });
    tracker.add("ENG-1");
    const l = store.claim({ owner: "old", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "eng-1-1-1", "p1");
    pve.add(9200, { name: "af-run-eng-1-1-1" });
    store.placed(l, "pve1", 9200);
    if (handedBack) {
      store.step(l, "review", "done", REVIEWED);
      const data = { commit: WORK, title: "t", body: "b", branch: "agent/eng-1", was: null };
      store.step(l, "handback", "done", data);
    } else store.step(l, "implement", "started");
    mkdirSync(join(uploads, "eng-1-1-1"));
    clock += MIN;
  };

  test("a run that was in its VM is started over, and nothing of it is left", async () => {
    crash(false);
    const loop = make();
    await loop.turn();
    await until(() => job().state === "full_ci" && runs(pve).length === 0);
    expect(job().runs).toBe(2);
    expect(existsSync(join(uploads, "eng-1-1-1"))).toBe(false);
    expect(lines[0]).toContain("ENG-1: job 1 is queued, its dispatcher died or lost hold of it");
  });

  test("work that was handed back goes on to the forge", async () => {
    crash(true);
    forge.fail.push = later();
    const loop = make();
    await loop.turn();
    await until(() => lines.some((l) => l.includes("the job is running")));
    expect(existsSync(join(uploads, "eng-1-1-1"))).toBe(true);
    forge.fail = {};
    clock += MIN;
    await loop.turn();
    await until(() => job().state === "full_ci");
    expect(job().runs).toBe(1);
  });

  test("the credential is not quoted, though another process gave it to the agent", async () => {
    credential = "cred-of-before-0123456789";
    crash(true);
    forge.fail.push = new ForgeError(`rejected, it found ${credential}`, null);
    await make().turn();
    await until(() => job().state === "blocked");
    expect(job().reason).toBe("rejected, it found [REDACTED]");
  });

  test("handed back work goes on though the credential cannot be used any more", async () => {
    credential = "not usable";
    crash(true);
    await make().turn();
    await until(() => job().state === "full_ci");
    expect(lines.join()).toContain("The credential of p1 cannot be used");
    expect(store.pauses()).toEqual([]);
  });

  test("uploads that no run needs are deleted, whoever left them", async () => {
    mkdirSync(join(uploads, "eng-7-7-7"));
    await make().turn();
    await until(() => !existsSync(join(uploads, "eng-7-7-7")));
  });
});
