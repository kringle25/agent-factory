import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentResult, claudeCode } from "@agent-factory/adapters";
import { NotStarted, UpstreamFailed } from "../agent-call";
import { CommitGone } from "../changes";
import { askedIn, type Decision } from "../decisions";
import { ForgeError } from "../forge";
import { gaveUp } from "../phases";
import type { Profile } from "../profiles";
import { GuestAgentFault, WorkerOutOfMemory } from "../proxmox/api";
import { KILLABLE, newStarts } from "../proxmox/workers";
import {
  type AgentSteps,
  type HandedBack,
  NeedsPerson,
  NoCredential,
  RedNotOurs,
  type RunContext,
  Runner,
  type RunnerOptions,
} from "../runner";
import {
  type Job,
  type JobState,
  type Lease,
  NOTHING_USABLE,
  openDb,
  STEPS,
  type Step,
  Store,
} from "../store";
import { TrackerError } from "../tracker";
import { UploadTokens } from "../upload";
import {
  CERT,
  CFG,
  FakeCluster,
  type FakeOpts,
  MANIFEST,
  POOL,
  runs,
  WANT,
  workers,
} from "./fake-cluster";
import { FakeForge, later, MAIN, REVIEWED, TREE, WORK } from "./fakes";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DONE: HandedBack = { commit: WORK, title: "ENG-1: a fix", body: "the body" };
const AGENTS = [
  ...["context", "workspace", "plan", "implement", "review", "verify", "commit"],
  ...["handback", "transcript", "guard"],
] as const;
let db: Database;
let uploads: string;
let clock: number;
let store: Store;
let tokens: UploadTokens;
let forge: FakeForge;
let pve: FakeCluster;
let lines: string[];
let rebuilds: string[];
let dropped: string[];
/** What an agent's step does, besides being noted. */
let acts: Record<string, (c: RunContext) => Promise<unknown> | unknown>;
let contexts: Record<string, RunContext>;

beforeEach(() => {
  clock = 10_000_000;
  db = openDb(":memory:");
  uploads = mkdtempSync(join(tmpdir(), "af-runner-"));
  store = new Store(db, () => clock);
  tokens = new UploadTokens(db, () => clock);
  forge = new FakeForge();
  pve = new FakeCluster();
  lines = [];
  rebuilds = [];
  dropped = [];
  acts = {};
  contexts = {};
});
afterEach(() => {
  db.close();
  rmSync(uploads, { recursive: true, force: true });
});

const agent = Object.fromEntries(
  AGENTS.map((name) => [
    name,
    async (c: RunContext) => {
      contexts[name] = c;
      const got = await acts[name]?.(c);
      return got ?? { handback: DONE, review: REVIEWED }[name as string];
    },
  ]),
) as unknown as AgentSteps;

/** A profile with this many runs. */
const p = (concurrency: number, over: Partial<Profile> = {}) => ({
  ...{ kind: "subscription-oauth" as const, provider: "x" },
  ...{ concurrency, coolOffMs: 10 * MIN, call: { model: "m" } },
  ...over,
});
const make = (over: Partial<RunnerOptions> = {}, cluster: FakeOpts = {}) => {
  if (Object.keys(cluster).length > 0) pve = new FakeCluster(cluster);
  return new Runner({
    store,
    forge,
    agent,
    protectedBranch: "main",
    toolchain: async () => WANT,
    treeOf: async () => TREE,
    changedBy: async () => [],
    hooks: { dir: ".githooks", required: ["pre-commit"] },
    rebuild: async (why) => void rebuilds.push(why),
    workers: {
      pve,
      pool: POOL,
      net: workers.network,
      cfg: CFG,
      dispatcherCert: CERT,
      starts: newStarts(),
    },
    tokens,
    uploads,
    dropRun: async (id) => void dropped.push(id),
    classes: { backend: ["p1"] },
    labelsOf: () => [],
    stopped: () => new Set(),
    profiles: { p1: p(2) },
    credential: async (profile) => ({ name: "AGENT_KEY", value: `key-of-${profile}-0123456789` }),
    owner: "host",
    maxJobs: 2,
    leaseMs: 5 * MIN,
    now: () => clock,
    log: (m) => lines.push(m),
    ...over,
  });
};
const add = (ticket = "ENG-1", cls = "backend") =>
  store.enqueue({ ticket, target: "app", class: cls }) as Job;
const job = () => store.job(1) as Job;
/** Works the next job to its end; there has to be one. */
const work = async (r = make()) => {
  const run = r.take();
  if (!run) throw new Error("nothing to take");
  await run;
};
const results = () => db.query("SELECT result FROM runs ORDER BY rowid").values().flat();
/** Every step with how it went, in order. */
const steps = () =>
  store
    .events(1)
    .filter((e) => (STEPS as readonly string[]).includes(e.step))
    .map((e) => `${e.step} ${e.status}`);
const notBefore = () =>
  (db.query("SELECT not_before AS t FROM jobs WHERE id = 1").get() as { t: number }).t - clock;
/** A step that never ends by itself, and a promise for when it has begun. */
const hang = (name: string) => {
  const begun = Promise.withResolvers<void>();
  acts[name] = () => {
    begun.resolve();
    return new Promise(() => {});
  };
  return begun.promise;
};

describe("a profile that is lent to something that is no run", () => {
  const of = { id: "eng-9-1-proposal-1", job_id: 1 };

  test("counts as one of its runs until that ends", async () => {
    add();
    const r = make({ profiles: { p1: p(1) } });
    const ends = Promise.withResolvers<string>();
    const lent = r.lend(of, async ({ profile, credential }) => {
      expect([profile, credential.value]).toEqual(["p1", "key-of-p1-0123456789"]);
      return ends.promise;
    });
    expect(lent).not.toBeNull();
    expect(r.take()).toBeNull();
    expect(r.lend(of, async () => "x")).toBeNull();
    ends.resolve("done");
    expect(await lent).toBe("done");
    await work(r);
    expect(job().state).toBe("full_ci");
  });

  test("is another one when the first is paused or at work", async () => {
    const two = { classes: { backend: ["p1", "p2"] }, profiles: { p1: p(1), p2: p(1) } };
    const r = make(two);
    store.pauseProfile("p1", clock + HOUR, "limit");
    expect(await r.lend(of, async ({ profile }) => profile)).toBe("p2");
    store.pauseProfile("p2", clock + HOUR, "limit");
    expect(r.lend(of, async ({ profile }) => profile)).toBeNull();
  });

  test("is paused when its provider fails, and what it cost is kept with the job", async () => {
    add();
    const r = make();
    const failed = { status: "upstream_error", why: "no more", needsPerson: false } as const;
    const lent = r.lend(of, async ({ called }) => {
      called("propose-1", { status: "ok", usage: { inputTokens: 5 } } as AgentResult);
      throw new UpstreamFailed(failed);
    });
    await expect(lent as Promise<unknown>).rejects.toThrow(UpstreamFailed);
    expect(store.isPaused("p1")).toBe(true);
    const [call] = store.events(1).filter((e) => e.data?.run === of.id);
    expect(call?.data).toMatchObject({ call: "propose-1", profile: "p1" });
  });

  test("is left alone when its credential cannot be read, and lent again once it can", async () => {
    let missing = true;
    const r = make({
      credential: async () => {
        if (missing) throw new Error("no such file");
        return { name: "AGENT_KEY", value: "agent-key-value-0123" };
      },
    });
    await expect(r.lend(of, async () => 1) as Promise<unknown>).rejects.toThrow(NoCredential);
    expect(r.lend(of, async () => 1)).toBeNull();
    missing = false;
    await r.check();
    expect(await r.lend(of, async () => 1)).toBe(1);
  });

  test("is not lent any more once the runner stops", async () => {
    const r = make();
    await r.stop();
    expect(r.lend(of, async () => 1)).toBeNull();
  });
});

describe("a run", () => {
  test("logs how long each step took, and how a failed one ended", async () => {
    add();
    // Less than the lease, which the test's runner does not renew in between.
    acts.implement = async () => {
      clock += 2.5 * MIN;
    };
    acts.plan = async () => {
      clock += 90_000;
      return undefined;
    };
    await work();
    expect(lines).toContain("eng-1-1-1: plan took 1.5 min");
    expect(lines).toContain("eng-1-1-1: implement took 2.5 min");
    // Every step that was done, once, in the order it was done.
    const done = steps().flatMap((s) => (s.endsWith(" done") ? [s.split(" ")[0]] : []));
    expect(done).toEqual([...STEPS]);
    expect(lines.filter((l) => / took \d/.test(l)).map((l) => l.split(" ")[1])).toEqual(done);
  });

  test("does not log a step as taken that could not be kept as done", async () => {
    add();
    // Longer than the lease, so the step's record finds it lost.
    acts.implement = async () => {
      clock += 7.5 * MIN;
    };
    await work().catch(() => {});
    expect(steps()).not.toContain("implement done");
    expect(lines.filter((l) => l.includes("implement took"))).toEqual([]);
  });

  test("tells promote how long ago the commit was pushed, so it does not close a PR the forge is still taking the push to", async () => {
    add();
    // Seven seconds pass after the push, while the pull request is opened.
    const open = forge.open.bind(forge);
    forge.open = async (...a: Parameters<typeof open>) => {
      clock += 7_000;
      return open(...a);
    };
    await work();
    expect(forge.promotedAfter).toEqual([7_000]);
  });

  test("logs how long a step took that failed", async () => {
    add();
    acts.plan = async () => {
      clock += 60_000;
      throw new Error("no plan");
    };
    await work();
    expect(lines).toContain("eng-1-1-1: plan ended after 1.0 min: no plan");
  });

  test("goes through every step in order, and ends with a ready pull request", async () => {
    add();
    await work();
    expect(steps()).toEqual(STEPS.flatMap((s) => [`${s} started`, `${s} done`]));
    expect(job()).toMatchObject({ state: "full_ci", pull: 1, runs: 1 });
    expect(results()).toEqual(["done"]);
    expect(forge.calls.slice(-3)).toEqual([
      `push agent/eng-1 ${WORK} `,
      "open agent/eng-1 ENG-1: a fix the body",
      "promote 1",
    ]);
    expect(forge.pulls[0]).toMatchObject({ open: true, draft: false });
    expect(contexts.implement).toMatchObject({
      branch: "agent/eng-1",
      base: MAIN,
      run: { id: "eng-1-1-1", phase: "implement", profile: "p1" },
      worker: { name: "af-run-eng-1-1-1" },
    });
    expect(runs(pve)).toEqual([]);
  });

  test("ends before the commit when a step changed the hooks, and waits for a person", async () => {
    add();
    let committed = false;
    acts.commit = () => {
      committed = true;
    };
    acts.verify = () => {
      pve.hooks = [["file:.git/config", "core.hookspath\nelsewhere"]];
    };
    await work();
    expect(committed).toBe(false);
    expect(job()).toMatchObject({ state: "blocked", runs: 1 });
    expect(job().reason).toContain("`core.hookspath` changed, `.githooks/pre-commit` is gone");
    expect(steps().at(-1)).toBe("commit failed");
    expect(forge.calls.join()).not.toContain("push");
    expect(runs(pve)).toEqual([]);
  });

  test("waits for a person when the hooks can no longer be read", async () => {
    add();
    acts.verify = () => {
      pve.hooks = null;
    };
    await work();
    expect(job()).toMatchObject({ state: "blocked", runs: 1 });
    expect(job().reason).toContain("so nothing was committed: they can no longer be read");
  });

  test("ends what the agent left running before it looks at the hooks", async () => {
    add();
    let before: string[] = [];
    acts.verify = () => {
      pve.scripts = [];
    };
    acts.commit = () => {
      before = [...pve.scripts];
    };
    await work();
    expect(before).toEqual(["end processes", "read hooks"]);
  });

  test("lets the commit step look again before it commits again", async () => {
    add();
    acts.commit = async (given) => {
      const c = given as Parameters<AgentSteps["commit"]>[0];
      await c.beforeCommit();
      pve.hooks = [];
      await c.beforeCommit();
    };
    await work();
    expect(job()).toMatchObject({ state: "blocked" });
    expect(steps().at(-1)).toBe("commit failed");
  });

  test("does not start the agent when its commit would run no hooks", async () => {
    add();
    let planned = false;
    acts.plan = () => {
      planned = true;
    };
    acts.workspace = () => {
      pve.hooks = [["file:.git/config", "core.hookspath\n.githooks"]];
    };
    await work();
    expect(planned).toBe(false);
    expect(steps().at(-1)).toBe("workspace failed");
    expect(job()).toMatchObject({ state: "queued" });
    expect(job().reason).toContain("`.githooks/pre-commit` is missing");
  });

  test("gives the agent its profile's credential once the workspace stands", async () => {
    add();
    const file = () => runs(pve)[0]?.files["/run/agent-factory/credential.env"];
    const seen: Record<string, string | undefined> = {};
    for (const name of ["workspace", "plan"])
      acts[name] = () => {
        seen[name] = file();
      };
    await work();
    expect(seen).toEqual({ workspace: undefined, plan: "AGENT_KEY='key-of-p1-0123456789'\n" });
  });

  const pauses = () => store.pausedProfiles();

  test("does not begin without its profile's credential, and that profile waits for it", async () => {
    add();
    let missing = "no such file";
    const r = make({
      credential: async () => {
        if (missing) throw new Error(missing);
        return { name: "AGENT_KEY", value: "agent-key-value-0123" };
      },
    });
    await work(r);
    expect(pve.calls.join()).not.toContain("clone");
    expect(job()).toMatchObject({ state: "queued", runs: 1 });
    const reason = "The credential of p1 cannot be used: no such file";
    expect(pauses()).toEqual([{ profile: "p1", until: null, reason, credential: true }]);
    expect(lines).toContain(`profile p1 is paused until its credential is right: ${reason}`);
    expect(store.pauses()).toEqual([]);
    expect(r.take()).toBeNull();
    missing = "it is empty";
    await r.check();
    expect(pauses()[0]?.reason).toEndWith("cannot be used: it is empty");
    missing = "";
    await r.check();
    expect(pauses()).toEqual([]);
    expect(store.tally(1).failed).toBe(0);
  });

  test("nor with one that no shell could read back as it is", async () => {
    add();
    let value = "abcdef 0123456789";
    const r = make({ credential: async () => ({ name: "AGENT_KEY", value }) });
    await work(r);
    expect(pve.calls.join()).not.toContain("clone");
    expect(store.tally(1).failed).toBe(0);
    const reason = expect.stringContaining("AGENT_KEY holds a space, a quote");
    expect(pauses()).toMatchObject([{ profile: "p1", reason }]);
    await r.check();
    expect(pauses()).toMatchObject([{ profile: "p1", reason }]);
    value = "abcdef-0123456789";
    await r.check();
    expect(pauses()).toEqual([]);
  });

  test("a credential that fails before it is even asked for is still the credential", async () => {
    add();
    const credential = () => {
      throw new Error("no such profile");
    };
    await work(make({ credential }));
    expect(pauses()).toMatchObject([{ profile: "p1" }]);
  });

  test("a VM that does not take the credential is not the ticket's fault", async () => {
    add();
    acts.workspace = () => {
      pve.opts.fail = "write";
    };
    await work();
    expect(steps().at(-1)).toBe("workspace failed");
    expect(store.tally(1).failed).toBe(0);
    expect(job()).toMatchObject({ state: "queued" });
    const reason = expect.stringContaining("did not take the credential");
    expect(store.pauses()).toMatchObject([{ source: "proxmox", reason }]);
    expect(notBefore()).toBe(10 * MIN);
  });

  test("an agent that its VM cannot start is not the ticket's fault", async () => {
    add();
    acts.plan = () => {
      throw new NotStarted("af-plan-1 did not start: resources");
    };
    await work();
    expect(store.tally(1).failed).toBe(0);
    expect(job()).toMatchObject({ state: "queued" });
    const reason = "af-plan-1 did not start: resources";
    expect(store.pauses()).toMatchObject([{ source: "proxmox", reason }]);
    expect(notBefore()).toBe(10 * MIN);
  });

  const failsUpstream = (over: object = {}) => {
    const result = { status: "upstream_error", why: "overloaded", needsPerson: false } as const;
    throw new UpstreamFailed({ ...result, ...over });
  };
  test.each([
    ["is asked again when it has cooled off", undefined, 10],
    ["is asked again when its subscription works again", 95 * MIN, 95],
    ["is not asked again before it has cooled off", MIN, 10],
    ["is asked again in 8 days though it names a far later time", 1e15, 8 * 24 * 60],
  ])("a provider that fails in the middle of the work %s", async (_, until, minutes) => {
    add();
    acts.implement = () => failsUpstream(until ? { until: clock + until } : {});
    // As often as it happens: nothing of it is the ticket's doing.
    for (let i = 0; i < 4; i++) {
      await work();
      expect(store.tally(1).failed).toBe(0);
      expect(job()).toMatchObject({ state: "queued", reason: "overloaded" });
      clock += minutes * MIN - 1;
      expect(make().take()).toBeNull();
      clock += 1;
    }
    expect(store.pauses()).toEqual([]);
    delete acts.implement;
    await work();
    expect(job().state).toBe("full_ci");
  });

  test.each([
    ["rate-limit", 10],
    ["used-up-5-hours", null],
  ])(
    "a 429 as the CLI printed it (%s) pauses the profile, not the ticket",
    async (name, minutes) => {
      const at = new URL("../../../adapters/src/__tests__/__fixtures__/", import.meta.url);
      const printed = await Bun.file(new URL(`claude-code/${name}.jsonl`, at)).text();
      const r = claudeCode.read(printed, 1);
      if (r.status !== "upstream_error") throw new Error(r.status);
      // The used-up one says when it works again.
      const until = minutes ? clock + minutes * MIN : (r.until as number);
      if (!minutes) clock = until - 60 * MIN;
      add();
      acts.implement = () => failsUpstream(r);
      await work();
      expect(job()).toMatchObject({ state: "queued", runs: 1 });
      expect(store.tally(1).failed).toBe(0);
      expect(store.overview(0).profiles.paused).toEqual([
        { profile: "p1", until, reason: r.why, credential: false },
      ]);
    },
  );

  test("what only a person can end pauses the profile until one has", async () => {
    add();
    acts.implement = () => failsUpstream({ needsPerson: true, until: clock + MIN });
    await work();
    clock += 365 * 24 * 60 * MIN;
    expect(make().take()).toBeNull();
    expect(lines).toContain("profile p1 is paused until the operator resumes it: overloaded");
    store.resumeProfile("p1");
    delete acts.implement;
    await work();
    expect(job().state).toBe("full_ci");
  });

  test("a guest agent that lost the work is tried again apart from failures, and three in a row end with a person", async () => {
    add();
    acts.implement = () => {
      throw new GuestAgentFault(
        500,
        "agent on pve2/9201: the guest agent no longer knows the command",
      );
    };
    await work();
    expect(job().state).toBe("queued");
    expect(results()).toEqual(["guest"]);
    clock += notBefore();
    await work();
    expect(job().state).toBe("queued");
    clock += notBefore();
    await work();
    expect(job().state).toBe("blocked");
    expect(job().reason).toContain(
      "lost the run 3 runs in a row, the last because its guest agent lost the command",
    );
  });

  test("a worker that ran out of memory is tried again apart from failures, and three in a row say so", async () => {
    add();
    acts.implement = () => {
      throw new Error("a check failed", {
        cause: new WorkerOutOfMemory("the worker ran out of memory while a check ran"),
      });
    };
    await work();
    expect(results()).toEqual(["guest"]);
    expect(store.tally(1).failed).toBe(0);
    clock += notBefore();
    await work();
    clock += notBefore();
    await work();
    expect(job().state).toBe("blocked");
    expect(job().reason).toContain(
      "lost the run 3 runs in a row, the last because it ran out of memory",
    );
    expect(job().reason).toContain("workers.run.memory_mb");
  });

  test("a guest agent fault before any agent worked is the VMs' and pauses them, as before", async () => {
    add();
    acts.workspace = () => {
      throw new GuestAgentFault(
        500,
        "cloud-init on pve2/9201: the guest agent has not answered for 300 s",
      );
    };
    await work();
    expect(results()).toEqual(["infra"]);
    expect(store.tally(1)).toMatchObject({ guests: 0, failed: 0 });
    expect(store.pauses()).toMatchObject([{ source: "proxmox" }]);
    expect(notBefore()).toBe(10 * MIN);
  });

  test("a guest agent fault inside a step's own words is still the guest's", async () => {
    add();
    acts.implement = () => {
      throw new Error("the worker could not hand over its bundle: lost", {
        cause: new GuestAgentFault(
          500,
          "curl on pve2/9201: the guest agent no longer knows the command",
        ),
      });
    };
    await work();
    expect(results()).toEqual(["guest"]);
    expect(notBefore()).toBe(5 * MIN);
  });

  test("a pause that a longer one outlasts is not said to hold", async () => {
    add();
    acts.implement = () => {
      store.pauseProfile("p1", null, "a person");
      failsUpstream();
    };
    await work();
    expect(store.isPaused("p1")).toBe(true);
    expect(lines.filter((l) => l.startsWith("profile p1"))).toEqual([]);
  });

  test("a call whose use cannot be kept goes on, and the log says so", async () => {
    add();
    acts.plan = (c) => {
      const { called } = c as Parameters<AgentSteps["plan"]>[0];
      const broken = spyOn(store, "called").mockImplementation(() => {
        throw new Error("the disk is full");
      });
      try {
        called("plan-1", { status: "ok" });
      } finally {
        broken.mockRestore();
      }
    };
    await work();
    expect(job().state).toBe("full_ci");
    expect(lines.join("\n")).toContain(
      "what plan-1 used on p1 could not be kept: the disk is full",
    );
  });

  test("the next profile of the class goes on at once", async () => {
    add();
    const r = make({ classes: { backend: ["p1", "p2"] }, profiles: { p1: p(2), p2: p(1) } });
    acts.implement = (c) => {
      if (c.run.profile === "p1") failsUpstream();
    };
    await work(r);
    await work(r);
    expect(db.query("SELECT profile, result FROM runs ORDER BY rowid").values()).toEqual([
      ["p1", "upstream"],
      ["p2", "done"],
    ]);
  });

  describe("a reviewer", () => {
    type Review = Parameters<AgentSteps["review"]>[0];
    const FILE = "/run/agent-factory-reviewer/credential.env";
    const given = () => runs(pve)[0]?.files[FILE];
    const two = { classes: { backend: ["p1", "p2"] }, profiles: { p1: p(2), p2: p(1) } };
    /** Does one part as whoever it is given to, and notes that. */
    const seen: { profile: string; file: string; text: string | undefined; after?: unknown }[] = [];
    const part = (act: (profile: string) => void = () => {}) => {
      seen.length = 0;
      acts.review = async (c) => {
        await (c as Review).reviewAs(async ({ profile, credentialFile, called }) => {
          seen.push({ profile, file: credentialFile, text: given() });
          called("review-1", { status: "ok", usage: { inputTokens: 1, outputTokens: 1 } });
          act(profile);
        });
        expect(given()).toBeUndefined();
      };
    };
    const own = { profile: "p1", file: "/run/agent-factory/credential.env", text: undefined };

    test("has another profile of the class when one is free, and its credential for that long", async () => {
      add();
      let during: unknown;
      const r = make(two);
      part(() => {
        // It is taken for as long, so a second run goes without it.
        add("ENG-2");
        store.pauseProfile("p1", null, "not this one");
        during = r.take();
        store.resumeProfile("p1");
      });
      await work(r);
      expect(seen).toEqual([
        { profile: "p2", file: FILE, text: "AGENT_KEY='key-of-p2-0123456789'\n" },
      ]);
      expect(during).toBeNull();
      expect(job().state).toBe("full_ci");
      expect(store.used(0).map((u) => [u.profile, u.calls])).toEqual([["p2", 1]]);
      // And free again afterwards.
      store.pauseProfile("p1", null, "not this one");
      acts.review = () => undefined;
      await work(r);
      expect(store.job(2)?.state).toBe("full_ci");
    });

    test("has the run's own when no other is free", async () => {
      part();
      for (const over of [{}, two]) {
        add(`ENG-${store.open().length + 1}`);
        if (over === two) store.pauseProfile("p2", null, "away");
        await work(make(over));
        expect(seen.splice(0)).toEqual([own]);
      }
    });

    test("whose provider fails is replaced, and only that profile waits", async () => {
      add();
      part((profile) => {
        if (profile === "p2") failsUpstream();
      });
      await work(make(two));
      expect(seen.map((s) => s.profile)).toEqual(["p2", "p1"]);
      expect(job()).toMatchObject({ state: "full_ci", runs: 1 });
      expect([store.isPaused("p1"), store.isPaused("p2")]).toEqual([false, true]);
    });

    test("whose credential cannot be read is replaced, and the pause says so", async () => {
      add();
      part();
      const credential = async (profile: string) => {
        if (profile === "p2") throw new Error("no such file");
        return { name: "AGENT_KEY", value: "agent-key-value-0123" };
      };
      await work(make({ ...two, credential }));
      expect(seen).toEqual([own]);
      expect(pauses()).toMatchObject([
        { profile: "p2", reason: "The credential of p2 cannot be used: no such file" },
      ]);
    });

    test("of several accounts that are alike is the one that was used the least", async () => {
      add();
      part();
      store.called({ id: "old", job_id: 1 }, { profile: "p2", call: "x", status: "ok" });
      const classes = { backend: ["p1", "p2", "p3"] };
      await work(make({ classes, profiles: { p1: p(2), p2: p(1), p3: p(1) } }));
      expect(seen.map((s) => s.profile)).toEqual(["p3"]);
    });

    test("costs no money while the run's own subscription can do it", async () => {
      add();
      part();
      store.pauseProfile("p2", null, "not this one");
      const classes = { backend: ["p1", "p2", "p3"] };
      const paid = p(1, { kind: "api-key" });
      await work(make({ classes, profiles: { p1: p(2), p2: p(1), p3: paid } }));
      expect(seen).toEqual([own]);
      // A key of another provider is the second opinion that a review is for.
      const other = { ...paid, provider: "y" };
      add("ENG-2");
      await work(make({ classes, profiles: { p1: p(2), p2: p(1), p3: other } }));
      expect(seen.at(-1)?.profile).toBe("p3");
    });

    test("has a profile of another provider before one of the run's", async () => {
      add();
      part();
      const classes = { backend: ["p1", "p2", "p3"] };
      const profiles = { p1: p(2), p2: p(1), p3: p(1, { provider: "y" }) };
      await work(make({ classes, profiles }));
      expect(seen.map((s) => s.profile)).toEqual(["p3"]);
    });

    test("finds no credential of the one before, also when that could not be taken out", async () => {
      add();
      const r = make(two);
      const post = pve.post.bind(pve);
      let isStuck = false;
      pve.post = async (path, body) => {
        const sent = (body?.command ?? []) as string[];
        // As the worker runs it, without the OOM score workerRun puts before it.
        const command = sent[0] === KILLABLE[0] ? sent.slice(KILLABLE.length) : sent;
        if (isStuck && command[0] === "rm") throw new Error("timed out");
        // As the real mkdir, which takes no folder that is there.
        if (command.at(-1) === "/run/agent-factory-reviewer" && command[0] === "bash")
          if (given() !== undefined) throw new Error("File exists");
        return post(path, body);
      };
      const as: string[] = [];
      acts.review = async (c) => {
        for (const n of [1, 2])
          await (c as Review).reviewAs(async ({ profile }) => {
            as.push(profile);
            isStuck = n === 1;
          });
      };
      const go = work(r);
      // The first one's stays. By the time the second begins the VM answers again.
      const { reviewAs } = r as unknown as { reviewAs: (...a: unknown[]) => Promise<unknown> };
      (r as unknown as { reviewAs: unknown }).reviewAs = (...a: unknown[]) => {
        isStuck = false;
        return reviewAs.apply(r, a);
      };
      await go;
      expect(as).toEqual(["p2", "p2"]);
      expect(lines.join()).toContain("the credential of p2 is still in the VM");
      expect(given()).toBeUndefined();
    });

    test("whose credential the VM does not take is replaced", async () => {
      add();
      part();
      const r = make(two);
      const post = pve.post.bind(pve);
      pve.post = async (path, body) => {
        if (body?.file === FILE) throw new Error("guest-file-open failed");
        return post(path, body);
      };
      await work(r);
      expect(seen).toEqual([own]);
      expect(job()).toMatchObject({ state: "full_ci", runs: 1 });
      expect(store.pauses()).toEqual([]);
      expect(lines.join()).toContain("p2 cannot review: The VM did not take the credential");
    });

    test("is kept out of what is told later too, when another process goes on with the work", async () => {
      add();
      forge.fail.push = later("forge down");
      await work(make(two));
      clock += MIN;
      const read: string[] = [];
      const credential = async (profile: string) => {
        read.push(profile);
        return { name: "AGENT_KEY", value: `key-of-${profile}-0123456789` };
      };
      await work(make({ ...two, credential }));
      // The last one only to see that they are two accounts.
      expect(read).toEqual(["p1", "p2", "p1"]);
    });

    test("that fails at its work is not done again as another", async () => {
      add();
      part(() => {
        throw new Error("it ran into its limit");
      });
      await work(make(two));
      expect(seen.map((s) => s.profile)).toEqual(["p2"]);
      expect(job()).toMatchObject({ state: "queued", reason: "it ran into its limit" });
    });
  });

  describe("what only a person can settle", () => {
    const open: Decision = {
      question: "Is it kept?",
      options: ["Yes", "No"],
      kind: "product",
      found: "Nothing says.",
      sources: [],
      docsSearched: [{ path: "docs/a.md" }],
      blocking: false,
      proposedReading: "Yes",
    };
    const { proposedReading: _, ...rest } = open;
    const blocking = { ...rest, blocking: true };

    test.each(["plan", "implement"] as const)(
      "ends the run after the step `%s` that found it",
      async (step) => {
        add();
        acts[step] = () => ({ decisions: [open, blocking] });
        await work();
        expect(job()).toMatchObject({ state: "blocked" });
        expect(job().reason).toBe(
          "The work can't continue until someone decides:\n\n- Is it kept?",
        );
        // The step itself is done, so what it asked is on record.
        expect(steps().at(-1)).toBe(`${step} done`);
        expect(askedIn(store.events(1), "eng-1-1-1")).toEqual([open, blocking]);
        expect(forge.calls.join()).not.toContain("push");
        expect(runs(pve)).toEqual([]);
      },
    );

    test("but has a safe reading is in the pull request's text as proposed", async () => {
      add();
      acts.implement = () => ({ decisions: [open] });
      await work();
      expect(job()).toMatchObject({ state: "full_ci" });
      expect(forge.calls.join("\n")).toContain(
        "the body\n\n## Proposed answers, not yet decided\n\nThis change is built on these answers.",
      );
      expect(forge.calls.join("\n")).toContain("- Is it kept? **Proposed:** Yes");
    });
  });

  test("nothing is pushed without a criterion that is met, with what shows it", async () => {
    add();
    const criteria = REVIEWED.criteria.map((c) => ({ ...c, shown: [] }));
    acts.review = () => ({ ...REVIEWED, criteria });
    await work();
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toEndWith("wasn't fully reviewed: criterion 1.");
    expect(forge.calls.join()).not.toContain("push");
  });

  test("nothing is pushed without both passes of every reviewer on record", async () => {
    add();
    acts.review = () => ({ ...REVIEWED, passes: REVIEWED.passes.slice(0, 5) });
    await work();
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toBe(
      "Nothing was pushed, because the change wasn't fully reviewed: criteria in pass 2.",
    );
    // At once, not after the rest of the work.
    expect(steps().at(-1)).toBe("review failed");
    expect(contexts.verify).toBeUndefined();
    expect(forge.calls.join()).not.toContain("push");
  });

  test("only the files that were reviewed are pushed", async () => {
    add();
    const asked: string[] = [];
    const treeOf = async (commit: string) => {
      asked.push(commit);
      return "d".repeat(40);
    };
    await work(make({ treeOf }));
    expect(asked).toEqual([WORK]);
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toContain("doesn't match the files as they were after the review");
    expect(forge.calls.join()).not.toContain("push");
  });

  test("what each call used is kept, and a profile that has used its day waits for the next", async () => {
    const day = 24 * 60 * MIN;
    const today = Math.floor(clock / day) * day;
    const r = make({ profiles: { p1: p(1, { callUsd: 4, dailyUsd: 10 }) } });
    const usage = { inputTokens: 7, outputTokens: 3 };
    const isPaused: boolean[] = [];
    acts.plan = (c) => {
      const { called } = c as Parameters<AgentSteps["plan"]>[0];
      const told = [
        { status: "ok", usage: { ...usage, costUsd: 5.5 } },
        // An outage costs nothing, and one that does not say may have cost all it was allowed.
        { status: "upstream_error", why: "x", needsPerson: false },
        // Nor does one that worked before its provider failed.
        { status: "upstream_error", why: "x", needsPerson: false, answered: true },
        { status: "ok", usage: { ...usage, costUsd: 0.5 } },
      ] as const;
      for (const [i, t] of told.entries()) {
        called(`plan-${i}`, t);
        isPaused.push(store.isPaused("p1"));
      }
    };
    for (const n of [1, 2]) add(`ENG-${n}`);
    await work(r);
    expect(isPaused).toEqual([false, false, false, true]);
    expect(store.used(0)).toEqual([
      {
        ...{ profile: "p1", calls: 4, unknown: 2, inputTokens: 14, outputTokens: 6 },
        ...{ costUsd: 6, uncosted: 1 },
      },
    ]);
    const reason =
      "Its calls of the day count for 10 of 10 USD, with 1 that named no cost counted at 4 USD each.";
    // The run that was going went on to its end.
    expect(store.job(1)?.state).toBe("full_ci");
    expect(store.overview(0).profiles.paused).toEqual([
      { profile: "p1", until: today + day, reason, credential: false },
    ]);
    const end = new Date(today + day).toISOString();
    expect(lines).toContain(`profile p1 is paused until ${end}: ${reason}`);
    expect(r.take()).toBeNull();
    clock = today + day;
    isPaused.length = 0;
    await work(r);
    // A new day: what the last one used does not count.
    expect(isPaused).toEqual([false, false, false, true]);
  });

  test("what is known of a call counts when that alone is more than one is taken to cost", async () => {
    const r = make({ profiles: { p1: p(1, { callUsd: 4, dailyUsd: 100 }) } });
    const usage = { inputTokens: 7, outputTokens: 3, isPartial: true } as const;
    acts.plan = (c) => {
      const { called } = c as Parameters<AgentSteps["plan"]>[0];
      for (const costUsd of [4, 4.5, undefined])
        called("plan", { status: "ok", usage: { ...usage, ...(costUsd && { costUsd }) } });
    };
    add();
    await work(r);
    expect(store.used(0)).toEqual([
      {
        ...{ profile: "p1", calls: 3, unknown: 2, inputTokens: 7, outputTokens: 3 },
        ...{ costUsd: 4.5, uncosted: 2 },
      },
    ]);
  });

  test("a call is kept also when its profile is gone meanwhile", async () => {
    const profiles: Record<string, ReturnType<typeof p>> = { p1: p(1, { callUsd: 4 }) };
    const r = make({ profiles });
    acts.plan = (c) => {
      const { called } = c as Parameters<AgentSteps["plan"]>[0];
      const { p1 } = profiles;
      delete profiles.p1;
      called("plan", { status: "ok", usage: { inputTokens: 7, outputTokens: 3, costUsd: 2 } });
      profiles.p1 = p1 as ReturnType<typeof p>;
    };
    add();
    await work(r);
    expect(store.used(0)).toMatchObject([{ profile: "p1", calls: 1, costUsd: 2 }]);
  });

  test("a check takes back only what it can: no limit, no sign-in, and no pause of old", async () => {
    store.pause("credential", "made by a release before this one");
    store.pauseProfile("p1", null, "the sign-in was refused");
    // Whichever came first, the other one stays.
    store.badCredential("p1", "it is empty");
    store.badCredential("p2", "it is empty");
    store.pauseProfile("p2", clock + HOUR, "the money of the day is used up");
    store.badCredential("gone", "it is empty");
    expect(pauses().map((x) => [x.profile, x.credential])).toEqual([
      ...[
        ["gone", true],
        ["p1", true],
        ["p1", false],
        ["p2", true],
        ["p2", false],
      ],
    ]);
    const both = { p1: p(1), p2: p(1, { provider: "y" }) };
    const r = make({ classes: { backend: ["p1", "p2"] }, profiles: both });
    await r.check();
    expect(store.pauses()).toEqual([]);
    expect(pauses().map((x) => [x.profile, x.reason])).toEqual([
      ["p1", "the sign-in was refused"],
      ["p2", "the money of the day is used up"],
    ]);
    add();
    expect(r.take()).toBeNull();
  });

  test("a secret source that hangs does not hold up the poll", async () => {
    const real = globalThis.setTimeout;
    const hurried = spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void) =>
      real(f, 1)) as unknown as typeof setTimeout);
    try {
      store.badCredential("p1", "x");
      await make({ credential: () => new Promise(() => {}) }).check();
    } finally {
      hurried.mockRestore();
    }
    expect(pauses()[0]?.reason).toContain("no end after");
  });

  test("has its VM destroyed before anything goes to the forge", async () => {
    add();
    let left = -1;
    const push = forge.push.bind(forge);
    forge.push = (...a) => {
      left = runs(pve).length;
      return push(...a);
    };
    await work();
    expect(left).toBe(0);
  });

  test("leaves no token and no upload behind", async () => {
    add();
    let token = "";
    acts.handback = ({ run }) => {
      token = tokens.mint(run.id, "transcript", 60 * MIN);
      mkdirSync(join(uploads, run.id));
      writeFileSync(join(uploads, run.id, "bundle"), "x");
    };
    await work();
    expect(token).not.toBe("");
    expect(tokens.spend(token, "eng-1-1-1", "transcript")).toBe(false);
    expect(existsSync(join(uploads, "eng-1-1-1"))).toBe(false);
  });

  test("goes on where the ticket's open pull request is", async () => {
    add();
    await work();
    store.move(1, "full_ci", "blocked", "x");
    forge.branches.set("agent/eng-1", "c".repeat(40));
    Object.assign(forge.pulls[0] as object, { head: "c".repeat(40) });
    add();
    await work();
    expect(contexts.workspace).toMatchObject({
      ...{ branch: "agent/eng-1", base: "c".repeat(40), was: "c".repeat(40) },
      run: { phase: "implement" },
    });
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 1 });
    expect(forge.pulls.length).toBe(1);
  });

  /** The first job's pull request, at the commit its run pushed, then blocked as given. */
  const blockedOnItsPull = async (reason: string, about = {}) => {
    add();
    await work();
    const pushed = store.events(1).findLast((e) => e.step === "push" && e.status === "done");
    Object.assign(forge.pulls[0] as object, { head: pushed?.data?.commit });
    store.move(1, "full_ci", "blocked", reason, about);
    contexts = {};
    add();
  };
  const CI_RED =
    "CI is still red after 240 minutes, and none of its jobs shows why: Gate (failure).";
  /** The queued job takes the pull request over, as a run does, and ends blocked without a push. */
  const endsBlocked = (reason: string) => {
    const l = store.claim({ owner: "o", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.inherits(l, 1);
    store.release(l, { state: "blocked", reason });
    expect(store.job(l.job.id)).toMatchObject({ state: "blocked", pull: 1 });
  };

  test("given another go after its CI blocked it, follows that CI again with no agent", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    await work();
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 1 });
    expect(contexts.workspace).toBeUndefined();
    expect(lines.join("\n")).toContain("was stopped by CI at commit");
    expect(store.job(2)?.reason).toStartWith("Checking CI again: pull request");
  });

  test("given another go after a CI block from before blocks were marked, follows that CI again", async () => {
    await blockedOnItsPull(CI_RED);
    await work();
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 1 });
    expect(contexts.workspace).toBeUndefined();
  });

  test.each([
    ["the block was not CI's", "The plan did not pass.", {}, undefined],
    ["somebody pushed since", CI_RED, { byCi: true }, "d".repeat(40)],
  ])("given another go when %s, has an agent go to work", async (_, reason, about, head) => {
    await blockedOnItsPull(reason, about);
    if (head) Object.assign(forge.pulls[0] as object, { head });
    await work();
    expect(contexts.workspace).toBeDefined();
  });

  test("given another go after its CI blocked it while a question is open, has an agent go to work", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    store.asked({
      key: "ENG-9",
      url: "https://linear.example/ENG-9",
      ticket: "ENG-1",
      jobId: 1,
      kind: "proposal",
    });
    await work();
    expect(contexts.workspace).toBeDefined();
  });

  test("given another go after its CI blocked it with a review still undone, has an agent go to work on it", async () => {
    add();
    await work();
    const pushed = store.events(1).findLast((e) => e.step === "push" && e.status === "done");
    Object.assign(forge.pulls[0] as object, { head: pushed?.data?.commit });
    forge.ask("alice", "Say 2.");
    store.move(1, "full_ci", "follow_up", "asked", { reviews: [1], brief: "as it was then" });
    store.move(1, "follow_up", "blocked", CI_RED, { byCi: true });
    contexts = {};
    add();
    await work();
    expect(contexts.workspace?.brief).toBe("alice asks for changes:\n\nSay 2.");
  });

  test("given another go after CI judged its commit again and blocked it the same way, has an agent go to work on that", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    await work();
    expect(contexts.workspace).toBeUndefined();
    store.move(2, "full_ci", "blocked", CI_RED, { byCi: true });
    add();
    await work();
    expect(contexts.workspace?.brief).toStartWith(
      "CI blocked this pull request's commit, was asked to judge it again",
    );
    expect(contexts.workspace?.brief).toContain(CI_RED);
  });

  test.each([
    ["as it was said before", "The implementation led to nothing that can be used, in 2 tries:"],
    ["as it was said until 2026-12-21", `The implementation ${NOTHING_USABLE} 2 tries:`],
    ["as it is said now", gaveUp("The implementation", 2, ["x"], "The red is not this change's.")],
  ])(
    "given another go after an agent's work came to nothing (%s) on a commit CI blocked, CI judges it again",
    async (_, reason) => {
      await blockedOnItsPull(CI_RED, { byCi: true });
      // An earlier job's agent found nothing and pushed nothing, as one ticket's first try did.
      endsBlocked(reason);
      add();
      await work();
      expect(store.job(3)).toMatchObject({ state: "full_ci", pull: 1 });
      expect(contexts.workspace).toBeUndefined();
    },
  );

  test("given another go after a later job on its commit was blocked by something else, has an agent go to work", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    endsBlocked("A file that is guarded was changed.");
    add();
    await work();
    expect(contexts.workspace).toBeDefined();
  });

  test("given another go on a commit the follower made by merging main in, which CI blocked, CI judges it again", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    Object.assign(forge.pulls[0] as object, { head: "e".repeat(40) });
    store.effect(1, "ci-resync", "done", { commit: "x", came: "merged" });
    await work();
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 1 });
    expect(contexts.workspace).toBeUndefined();
  });

  test("given another go on the commit of main merged in for a repair that changed nothing, which CI blocked, CI judges it again", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    Object.assign(forge.pulls[0] as object, { head: "e".repeat(40) });
    store.effect(1, "red-not-ours-again", "done", {
      commit: "x",
      came: "merged",
      to: "e".repeat(40),
    });
    await work();
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 1 });
    expect(contexts.workspace).toBeUndefined();
  });

  test("given another go on a draft that CI blocked, has an agent go to work", async () => {
    await blockedOnItsPull(CI_RED, { byCi: true });
    Object.assign(forge.pulls[0] as object, { draft: true });
    await work();
    expect(contexts.workspace).toBeDefined();
  });

  test("takes a branch of its own when an earlier job left one behind", async () => {
    add();
    await work();
    store.move(1, "full_ci", "closed", "x");
    Object.assign(forge.pulls[0] as object, { open: false });
    add();
    await work();
    expect(contexts.plan).toMatchObject({ branch: "agent/eng-1-2", base: MAIN, was: null });
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 2 });
  });

  test("of a follow-up fixes the same pull request", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const opened = forge.calls.filter((c) => c.startsWith("open")).length;
    acts.handback = () => ({ ...DONE, commit: "d".repeat(40) });
    await work();
    expect(contexts.implement).toMatchObject({ run: { phase: "follow_up" }, was: WORK });
    expect(forge.branches.get("agent/eng-1")).toBe("d".repeat(40));
    expect(forge.calls.filter((c) => c.startsWith("open")).length).toBe(opened);
    expect(store.tally(1)).toMatchObject({ failed: 0, repairs: 1 });
  });

  test.each([
    [true, "done", null],
    [false, "closed", "its pull request was closed without a merge"],
  ])("finds its pull request merged (%p) or closed", async (merged, state, reason) => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    Object.assign(forge.pulls[0] as object, { open: false, merged });
    await work();
    expect(job()).toMatchObject({ state, reason });
    expect(pve.calls.filter((c) => c.includes("/clone")).length).toBe(1);
  });

  test.each([
    [true, "done"],
    [false, "closed"],
  ])("finds its pull request merged (%p) or closed only when it pushes", async (merged, state) => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    acts.handback = () => {
      Object.assign(forge.pulls[0] as object, { open: false, merged });
      // Deleted with it.
      forge.branches.delete("agent/eng-1");
      return { ...DONE, commit: "d".repeat(40) };
    };
    await work();
    expect(job().state).toBe(state as Job["state"]);
    expect(forge.branches.has("agent/eng-1")).toBe(false);
  });

  test("whose pull request is gone from the forge ends with it", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const pulls = forge.pulls.splice(0);
    await work();
    const gone = { state: "closed", reason: "its pull request is not on the forge any more" };
    expect(job()).toMatchObject(gone);
    // An earlier job's is no reason to stop, and one lost on the way is.
    add();
    forge.promote = async () => {
      forge.pulls = [];
      return false;
    };
    await work();
    expect(pulls.length).toBe(1);
    expect(store.job(2)).toMatchObject(gone);
  });

  test("ends with the pull request of an earlier job, and opens no second one", async () => {
    add();
    await work();
    store.move(1, "full_ci", "blocked", "x");
    add();
    acts.handback = () => {
      Object.assign(forge.pulls[0] as object, { open: false });
      return { ...DONE, commit: "d".repeat(40) };
    };
    await work();
    expect(store.job(2)).toMatchObject({ state: "closed", pull: 1 });
    expect(forge.pulls.length).toBe(1);
  });

  test("knows the pull request it carries on in, also when it fails before it pushes", async () => {
    add();
    await work();
    store.move(1, "full_ci", "blocked", "x");
    add();
    acts.plan = () => Promise.reject(new Error("x"));
    await work();
    expect(store.job(2)).toMatchObject({ state: "queued", pull: 1 });
    Object.assign(forge.pulls[0] as object, { open: false, merged: true });
    await work();
    expect(store.job(2)?.state).toBe("done");
  });

  test("is told what a review still wants that an earlier job left undone", async () => {
    add();
    await work();
    forge.ask("alice", "Say 2.");
    forge.ask("bob", "Say 3.");
    store.move(1, "full_ci", "follow_up", "asked", { reviews: [1, 2], brief: "as it was then" });
    acts.plan = () => Promise.reject(new NeedsPerson("which?"));
    await work();
    expect(store.job(1)?.state).toBe("blocked");
    // Meanwhile one of them took it back, and somebody asked for something new.
    Object.assign(forge.reviewed[1] as object, { stands: false, asks: false });
    forge.ask("ann", "Say 4.");
    add();
    await work();
    expect(contexts.workspace?.brief).toBe("alice asks for changes:\n\nSay 2.");
  });

  test("stopped for a person, logs all that its reason had to cut to fit on the ticket", async () => {
    add();
    acts.plan = () => Promise.reject(new NeedsPerson("The plan was cut.", "- one\n- two"));
    await work();
    expect(store.job(1)?.state).toBe("blocked");
    expect(store.job(1)?.reason).toBe("The plan was cut.");
    expect(lines.join("\n")).toContain("all of it: - one | - two");
  });

  test("a repair of red CI that found nothing to change goes back to its CI, and says so", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "CI failed: slice 8", { brief: "CI failed: slice 8" });
    const e = new RedNotOurs("abc123");
    e.said = "The red is main's.";
    acts.implement = () => Promise.reject(e);
    await work();
    expect(store.job(1)?.state).toBe("full_ci");
    expect(store.job(1)?.reason).toContain("changed nothing in this pull request");
    const kept = store.events(1).find((x) => x.step === "effect:red-not-ours");
    expect(kept?.data).toEqual({ commit: "abc123", said: "The red is main's." });
  });

  test("whose pull request is closed under the promotion ends with it", async () => {
    add();
    forge.promote = async () => {
      Object.assign(forge.pulls[0] as object, { open: false });
      return false;
    };
    await work();
    expect(job()).toMatchObject({ state: "closed", pull: 1 });
  });
});

describe("several accounts", () => {
  const used = () => db.query("SELECT profile FROM runs ORDER BY rowid").values().flat();
  const names = ["p1", "p2", "p3"];
  const pool = (over: Record<string, ReturnType<typeof p>> = {}) => ({
    classes: { backend: names },
    profiles: { p1: p(2), p2: p(2), p3: p(2), ...over },
    maxJobs: 6,
  });
  /** Begins as many runs at once as there is work for, and says whose each is. */
  const fill = async (r: Runner, tickets: number) => {
    for (let n = 1; n <= tickets; n++) add(`ENG-${n}`);
    hang("plan");
    while (r.take());
    const whose = used();
    await r.stop();
    return whose;
  };

  test("that are alike share the runs, until each has all it may", async () => {
    expect(await fill(make(pool()), 7)).toEqual([...names, ...names]);
  });

  test("get work by their size", async () => {
    const big = { classes: { backend: ["p1", "p2"] }, profiles: { p1: p(2), p2: p(4) } };
    expect(await fill(make({ ...big, maxJobs: 6 }), 3)).toEqual(["p1", "p2", "p2"]);
  });

  test("are used by their size when one ticket comes after the other, whatever used them", async () => {
    const r = make(pool({ p2: p(4) }));
    add();
    const call = (profile: string, id = "a proposal") =>
      store.called({ id, job_id: 1 }, { profile, call: "x", status: "ok" });
    acts.plan = async (c) => call(c.run.profile, c.run.id) as undefined;
    call("p1");
    await work(r);
    for (const n of [2, 3, 4, 5]) {
      add(`ENG-${n}`);
      await work(r);
    }
    expect(used()).toEqual(["p2", "p3", "p2", "p1", "p2"]);
    // What is a day old counts no more.
    clock += 25 * HOUR;
    add("ENG-6");
    await work(r);
    expect(used().at(-1)).toBe("p1");
  });

  test("go on without one whose limit is reached", async () => {
    store.pauseProfile("p2", clock + HOUR, "the subscription is used up");
    expect(await fill(make(pool()), 5)).toEqual(["p1", "p3", "p1", "p3"]);
  });

  test("have each run sign in as its own", async () => {
    for (const n of [1, 2, 3]) add(`ENG-${n}`);
    const begun: string[] = [];
    const all = Promise.withResolvers<void>();
    acts.plan = (c) => {
      begun.push(c.run.profile);
      if (begun.length === 3) all.resolve();
      return new Promise(() => {});
    };
    const r = make(pool());
    while (r.take());
    await all.promise;
    const keys = runs(pve).map((vm) => vm.files["/run/agent-factory/credential.env"]);
    expect(keys.sort()).toEqual(names.map((n) => `AGENT_KEY='key-of-${n}-0123456789'\n`));
    await r.stop();
  });

  test("do not wait for one whose credential cannot be used", async () => {
    add();
    const credential = async (profile: string) => {
      if (profile === "p1") throw new Error("no such file");
      return { name: "AGENT_KEY", value: `key-of-${profile}-0123456789` };
    };
    const r = make({ ...pool(), credential });
    await work(r);
    expect(job().state).toBe("queued");
    await work(r);
    expect(job().state).toBe("full_ci");
    expect(used()).toEqual(["p1", "p2"]);
  });

  test("that are one and the same are found by their credential, and the first works", async () => {
    add();
    const value = (profile: string) =>
      profile === "p3" ? "another-0123456789" : "same-0123456789";
    const credential = async (p: string) => ({ name: "AGENT_KEY", value: value(p) });
    store.pauseProfile("p3", clock + HOUR, "used up");
    store.called({ id: "old", job_id: 1 }, { profile: "p1", call: "x", status: "ok" });
    const r = make({ ...pool(), credential });
    await work(r);
    expect(store.pausedProfiles()[0]).toMatchObject({
      profile: "p2",
      reason: expect.stringContaining("it is that of p1 too"),
    });
    await work(r);
    expect(used()).toEqual(["p2", "p1"]);
    expect(job().state).toBe("full_ci");
  });

  test("are two when they have two models, or when one of them has no work", async () => {
    const credential = async () => ({ name: "AGENT_KEY", value: "same-0123456789" });
    const two = { p1: p(1), p2: p(1, { call: { model: "another" } }) };
    const run = async (o: Partial<RunnerOptions>, ticket: string) => {
      add(ticket);
      await work(make({ ...o, credential }));
      return [used().at(-1), store.pausedProfiles().filter((x) => x.credential)];
    };
    store.pauseProfile("p1", null, "used up");
    expect(await run({ classes: { backend: ["p1", "p2"] }, profiles: two }, "ENG-1")).toEqual([
      ...["p2", []],
    ]);
    const idle = { classes: { backend: ["p2"] }, profiles: { p1: p(1), p2: p(1) } };
    expect(await run(idle, "ENG-2")).toEqual(["p2", []]);
  });

  test("do not wait for one whose credential hangs", async () => {
    add();
    const real = globalThis.setTimeout;
    const hurried = spyOn(globalThis, "setTimeout").mockImplementation(((
      f: () => void,
      ms?: number,
    ) => real(f, ms === 60_000 ? 1 : ms)) as unknown as typeof setTimeout);
    store.pauseProfile("p1", null, "used up");
    const credential = (profile: string) =>
      profile === "p1"
        ? new Promise<never>(() => {})
        : Promise.resolve({ name: "AGENT_KEY", value: `key-of-${profile}-0123456789` });
    try {
      await work(make({ ...pool(), credential }));
    } finally {
      hurried.mockRestore();
    }
    expect([used(), job().state]).toEqual([["p2"], "full_ci"]);
  });

  test("are named in the log with what they share, so that a slip is seen", () => {
    make({
      classes: { backend: names, docs: names, screens: ["p3", "p1"] },
      profiles: { p1: p(1), p2: p(1, { reviewModel: "small" }), p3: p(1), p4: p(1) },
    });
    expect(lines).toEqual([
      "backend, docs: work goes to p1 + p3, then p2",
      "screens: work goes to p3 + p1",
      "in no class, so without work: p4",
    ]);
    make();
    expect(lines).toHaveLength(3);
  });

  test("come before what is not like them, such as a key that costs money", async () => {
    const paid = p(2, { kind: "api-key" });
    expect(await fill(make(pool({ p2: paid })), 6)).toEqual(["p1", "p3", "p1", "p3", "p2", "p2"]);
  });

  test("come after another model that stands before them", async () => {
    const other = p(2, { call: { model: "other" } });
    expect(await fill(make(pool({ p1: other })), 6)).toEqual(["p1", "p1", "p2", "p3", "p2", "p3"]);
  });

  test("a proposal goes to the one with the least to do", async () => {
    add();
    hang("plan");
    const r = make(pool());
    expect(r.take()).not.toBeNull();
    const ends = Promise.withResolvers<void>();
    const lend = (id: string) =>
      r.lend({ id, job_id: 1 }, async ({ profile }) => {
        await ends.promise;
        return profile;
      });
    const lent = ["a-1", "a-2", "a-3"].map(lend);
    ends.resolve();
    expect(await Promise.all(lent)).toEqual(["p2", "p3", "p1"]);
    await r.stop();
  });
});

describe("room", () => {
  test("no more jobs than the limit, and no more runs than the profile has", async () => {
    for (const n of [1, 2, 3]) add(`ENG-${n}`);
    const begun = hang("plan");
    const narrow = make({ profiles: { p1: p(1) } });
    const first = narrow.take();
    expect(first).not.toBeNull();
    expect(narrow.take()).toBeNull();
    await begun;
    const r = make();
    expect(r.take()).not.toBeNull();
    expect(r.take()).toBeNull();
    await Promise.all([narrow.stop(), r.stop()]);
  });

  test("the first free profile of the ticket's class is taken", async () => {
    for (const n of [1, 2]) add(`ENG-${n}`);
    add("ENG-3", "other");
    hang("plan");
    const r = make({
      classes: { backend: ["p1", "p2"], other: ["p1"] },
      profiles: { p1: p(1), p2: p(1) },
      maxJobs: 3,
    });
    for (const _ of [1, 2]) expect(r.take()).not.toBeNull();
    expect(r.take()).toBeNull();
    expect(store.using("p1") + store.using("p2") * 10).toBe(11);
    await r.stop();
  });

  test("a class that has stopped starts nothing, and what has begun goes on", async () => {
    const stopped = new Set<string>();
    const r = make({ classes: { backend: ["p1"], docs: ["p1"] }, stopped: () => stopped });
    add("ENG-1");
    const begun = hang("implement");
    const run = r.take();
    await begun;
    stopped.add("backend");
    add("ENG-2");
    add("ENG-3", "docs");
    const other = r.take();
    expect(store.newest("ENG-3")?.state).toBe("running");
    expect(r.take()).toBeNull();
    expect([store.newest("ENG-1")?.state, store.newest("ENG-2")?.state]).toEqual([
      "running",
      "queued",
    ]);
    await r.stop();
    await Promise.all([run, other]);
    stopped.clear();
    expect(make({ stopped: () => stopped, maxJobs: 9 }).take()).not.toBeNull();
  });

  test("a class with a profile nobody knows is refused", () => {
    expect(() => make({ classes: { backend: ["p9"] } })).toThrow("class backend uses profile p9");
    expect(() => make({ profiles: { p1: p(0) } })).toThrow("no runs to give");
    expect(() => make({ classes: { backend: [] } })).toThrow("class backend has no profile");
  });

  test("a run that handed its work back leaves its profile to the next", async () => {
    for (const n of [1, 2]) add(`ENG-${n}`);
    forge.fail.push = later();
    const r = make({ profiles: { p1: p(1) } });
    await work(r);
    expect(job().state).toBe("running");
    expect(store.using("p1")).toBe(0);
    await work(r);
    expect(store.job(2)?.runs).toBe(1);
  });

  test("a job of a class no run is set up for is blocked by the next check", async () => {
    add("ENG-1", "gone");
    add("ENG-2");
    await make().check();
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toBe("No run is set up for the ticket class gone.");
    expect(store.job(2)?.state).toBe("queued");
  });

  test("a job whose work is out of the runner's hands may lose its class", async () => {
    add();
    await work();
    for (const state of ["full_ci", "in_review"] as const) {
      if (state === "in_review") store.move(1, "full_ci", state);
      await make({ classes: { other: ["p1"] } }).check();
      expect(job().state).toBe(state);
    }
  });

  test("a full cluster only makes the ticket wait", async () => {
    add();
    for (const [vmid, node] of [
      ...[9300, 9301, 9302, 9303].map((v) => [v, "pve2"] as const),
      ...[9310, 9311, 9312, 9313, 9314, 9315].map((v) => [v, "pve1"] as const),
    ])
      pve.add(vmid, { node });
    await work();
    expect(job()).toMatchObject({ state: "queued" });
    expect(job().reason).toContain("no node can take a worker");
    expect(results()).toEqual(["no_room"]);
    expect(notBefore()).toBe(5 * MIN);
    expect(store.pauses()).toEqual([]);
  });
});

describe("a run that fails", () => {
  test("is tried once more, and then a person has to look", async () => {
    add();
    acts.verify = () => {
      throw new Error("2 tests are red\nmore");
    };
    await work();
    expect(job()).toMatchObject({ state: "queued", reason: "2 tests are red\nmore" });
    expect(runs(pve)).toEqual([]);
    expect(steps().at(-1)).toBe("verify failed");
    await work();
    expect(job()).toMatchObject({
      state: "blocked",
      reason: "The step `verify` failed: 2 tests are red\nmore",
    });
    expect(results()).toEqual(["failed", "failed"]);
    expect(forge.calls.filter((c) => c.startsWith("push"))).toEqual([]);
  });

  // Review 2026-12-19: an answer that confirms what was built changes nothing, and is no failure.
  test("that changes nothing after its person answered what was built is done, not stuck", async () => {
    add();
    store.close(1, "it was merged before the answer");
    store.asked({
      key: "ENG-9",
      url: "https://linear.example/ENG-9",
      ticket: "ENG-1",
      jobId: 1,
      kind: "proposal",
    });
    store.endAsk("ENG-9", "answered", "Yes, as built.");
    add();
    const nothing = () => {
      throw new Error(`${"d".repeat(40)} changes nothing`);
    };
    acts.verify = nothing;
    await work();
    expect(store.job(2)).toMatchObject({ state: "done" });
    // A later request on the same ticket that comes to nothing is a failure: no answer started it.
    add();
    await work();
    expect(store.job(3)).toMatchObject({ state: "queued" });
    // Without an answer before it, the same is a failure like any other.
    add("ENG-2");
    await work();
    expect(store.job(4)).toMatchObject({ state: "queued" });
  });

  test("on something only a person can change is not tried again", async () => {
    add();
    acts.plan = () => {
      throw new NeedsPerson("which of the two is meant?");
    };
    await work();
    expect(job()).toMatchObject({ state: "blocked" });
  });

  test("stays a follow-up when it was one, and still knows what to fix", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red", { commit: WORK, brief: "Expected: 1" });
    acts.plan = () => {
      throw new Error("x");
    };
    await work();
    expect(job()).toMatchObject({ state: "follow_up", reason: "red" });
    expect(lines.join("\n")).toContain("eng-1-1-2: x");
    delete acts.plan;
    clock += MIN;
    await work();
    expect(contexts.workspace).toMatchObject({ brief: "Expected: 1", run: { id: "eng-1-1-3" } });
  });

  test("with a client that will not answer counts once it has cost tokens", async () => {
    add();
    acts.context = () => Promise.reject(new TrackerError("down", { afterMs: MIN }));
    for (const _ of [1, 2, 3]) {
      await work();
      expect(notBefore()).toBe(MIN);
      clock += MIN;
    }
    acts.context = () => Promise.reject(new TrackerError("401", null, "factory"));
    await work();
    expect(notBefore()).toBe(10 * MIN);
    expect(store.pauses()).toMatchObject([{ source: "access", reason: "401" }]);
    clock += 20 * MIN;
    await make().check();
    expect(store.tally(1).failed).toBe(0);
    acts = { plan: () => Promise.reject(later("down")) };
    await work();
    expect(job().state).toBe("queued");
    await work();
    expect(job()).toMatchObject({ state: "blocked", reason: "The step `plan` failed: down" });
  });

  test.each([
    ["context", new TrackerError("no such ticket", null, "ticket")],
    ["plan", new ForgeError("no such commit", null, 422)],
  ])("at %s on what will never be answered is not tried again", async (step, e) => {
    add();
    acts[step] = () => Promise.reject(e);
    await work();
    expect(job()).toMatchObject({ state: "blocked", runs: 1 });
  });

  test("without a word still says so", async () => {
    add();
    acts.plan = () => Promise.reject(new Error(""));
    await work();
    expect(job().reason).toBe("Error");
    acts.plan = () => Promise.reject("");
    await work();
    expect(job().reason).toBe("The step `plan` failed: no reason was given");
  });

  test("with a book for a reason keeps its beginning", async () => {
    add();
    acts.plan = () => Promise.reject(new Error("x".repeat(9_999)));
    await work();
    expect(job().reason?.length).toBe(2_000);
  });

  test.each([
    [{ ...DONE, commit: "HEAD" }],
    [{ ...DONE, title: " " }],
    [{ ...DONE, commit: MAIN }],
  ])("hands back %j and gets no further", async (back) => {
    add();
    acts.handback = () => back;
    await work();
    expect(job().reason).toBe("the agent handed back no new commit or no title");
  });

  test("because its template is old asks for a new one and waits", async () => {
    add();
    const old = { ...MANIFEST, tools: { ...MANIFEST.tools, bun: "1.0.0" } };
    await work(make({}, { manifest: old }));
    expect(rebuilds.length).toBe(1);
    expect(rebuilds[0]).toContain("bun");
    expect(job().state).toBe("queued");
    expect(results()).toEqual(["drift"]);
    expect(notBefore()).toBe(60 * MIN);
    expect(contexts.workspace).toBeUndefined();
    expect(runs(pve)).toEqual([]);
  });

  test("a template whose guest agent the kernel may kill is built anew before anything runs in it", async () => {
    add();
    const old = { ...MANIFEST, os: {} };
    await work(make({}, { manifest: old }));
    expect(results()).toEqual(["drift"]);
    expect(rebuilds[0]).toContain("guest agent may be killed");
    expect(runs(pve)).toEqual([]);
  });

  test("because no new template ever fits ends with a person, not with one build after another", async () => {
    add();
    const old = { ...MANIFEST, tools: { ...MANIFEST.tools, bun: "1.0.0" } };
    const r = make({}, { manifest: old });
    for (let i = 0; i < 4; i++) {
      await work(r);
      expect(job().state).toBe("queued");
      clock += notBefore();
    }
    await work(r);
    expect(job().state).toBe("blocked");
    expect(job().reason).toContain("No template has fitted 5 runs in a row:");
    expect(rebuilds.length).toBe(4);
  });

  test("for want of any template asks for one and waits, as with an old one", async () => {
    add();
    const r = make();
    pve.vms.clear();
    await work(r);
    expect(rebuilds[0]).toContain("no template");
    expect(results()).toEqual(["drift"]);
    expect(notBefore()).toBe(60 * MIN);
  });

  test("and cannot ask for a template holds back new work until it can", async () => {
    add();
    let down = true;
    const r = make({
      rebuild: async (why) => {
        if (down) throw new Error("no builder");
        rebuilds.push(why);
      },
    });
    pve.vms.clear();
    await work(r);
    expect(store.pauses()).toMatchObject([{ source: "template" }]);
    expect(store.pauses()[0]?.reason).toContain("no builder");
    store.pause("operator", "maintenance");
    await r.check();
    expect(store.pauses().map((p) => p.reason)).toEqual([
      "maintenance",
      expect.stringMatching(/no template.* Asking for new templates failed: no builder/),
    ]);
    store.resume("operator");
    down = false;
    await r.check();
    expect(store.pauses()).toEqual([]);
    expect(rebuilds.length).toBe(1);
  });

  test("on a branch with other pins than the protected one asks a person to merge", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const old = { ...WANT, pins: { ...WANT.pins, bun: "1.0.0" } };
    const asked: string[] = [];
    const toolchain = async (commit: string) => {
      asked.push(commit);
      return commit === MAIN ? WANT : old;
    };
    await work(make({ toolchain }));
    expect(asked).toEqual([WORK, MAIN]);
    expect(job().state).toBe("blocked");
    expect(job().reason).toContain("`agent/eng-1` pins different tool versions than `main`");
    expect(rebuilds).toEqual([]);
  });

  test("on a branch, a worker booted without its room asks for a template, not a merge", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const old = { ...WANT, pins: { ...WANT.pins, bun: "1.0.0" } };
    const toolchain = async (commit: string) => (commit === MAIN ? WANT : old);
    await work(make({ toolchain }, { liveMemory: "0\ntmpfs\n" }));
    expect(job().reason ?? "").not.toContain("pins different tool versions");
    expect(rebuilds.join("\n")).toContain("too little room");
  });

  test("for pins that could not be read once waits, and asks no person", async () => {
    add();
    let reads = 0;
    const toolchain = async () => {
      if (++reads === 1) throw new Error("timed out");
      return WANT;
    };
    const r = make({ toolchain });
    await work(r);
    expect(job()).toMatchObject({ state: "queued", reason: "timed out" });
    expect(notBefore()).toBe(10 * MIN);
  });

  test.each([later("502"), new ForgeError("401", null, 401, true)])(
    "for a branch's pins the forge did not give once blames nobody (%s)",
    async (e) => {
      add();
      await work();
      store.move(1, "full_ci", "follow_up", "red");
      const toolchain = async (commit: string) => {
        if (commit === WORK) throw e;
        return WANT;
      };
      await work(make({ toolchain }));
      expect(job()).toMatchObject({ state: "follow_up", reason: "red" });
    },
  );

  test("for a pin's file that the branch does not have needs a person", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const toolchain = async (commit: string) => {
      if (commit === WORK) throw new ForgeError("404", null, 404);
      return WANT;
    };
    await work(make({ toolchain }));
    expect(job()).toMatchObject({ state: "blocked" });
  });

  test("on an old template, with the protected branch's pins unread, asks for a new one", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const manifest = { ...MANIFEST, tools: { ...MANIFEST.tools, bun: "1.0.0" } };
    const toolchain = async (commit: string) => {
      if (commit === MAIN) throw later("502");
      return WANT;
    };
    await work(make({ toolchain }, { manifest }));
    expect(job().state).toBe("follow_up");
    expect(rebuilds.length).toBe(1);
    expect(store.pauses()).toEqual([]);
  });

  test("while the pins are read again keeps the pause it makes", async () => {
    store.pause("target", "no pin");
    const toolchain = async () => {
      clock += 1;
      store.pause("target", "no branch");
      return WANT;
    };
    await make({ toolchain }).check();
    expect(store.pauses()).toMatchObject([{ reason: "no branch" }]);
  });

  test("from the protected branch is nobody's to merge when its pins move meanwhile", async () => {
    add();
    let reads = 0;
    const old = { ...WANT, pins: { ...WANT.pins, bun: "1.0.0" } };
    await work(make({ toolchain: async () => (++reads === 1 ? old : WANT) }));
    expect(job().state).toBe("queued");
    expect(results()).toEqual(["drift"]);
  });

  test("on a branch with the protected one's pins waits for the template all the same", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const manifest = { ...MANIFEST, tools: { ...MANIFEST.tools, bun: "1.0.0" } };
    await work(make({}, { manifest }));
    expect(job().state).toBe("follow_up");
    expect(rebuilds.length).toBe(1);
  });

  test("on a branch whose pins cannot be read needs a person, if the protected one's can", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    const bad = new Set([WORK, MAIN]);
    const toolchain = async (commit: string) => {
      if (bad.has(commit)) throw new Error("no pin");
      return WANT;
    };
    const r = make({ toolchain });
    await work(r);
    expect(job().state).toBe("follow_up");
    expect(store.pauses()).toMatchObject([{ source: "target", reason: "no pin" }]);
    await r.check();
    expect(store.pauses().length).toBe(1);
    bad.delete(MAIN);
    await r.check();
    expect(store.pauses()).toEqual([]);
    clock += 10 * MIN;
    await work(r);
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toContain("pins on `agent/eng-1` cannot be read: no pin");
  });

  test.each([1, 2, 3])("because of the cluster never blocks the ticket (try %d)", async (tries) => {
    add();
    const r = make({}, { fail: "start" });
    for (let i = 0; i < tries; i++) {
      store.resume("proxmox");
      clock += 10 * MIN;
      await work(r);
    }
    expect(job().state).toBe("queued");
    expect(notBefore()).toBe(10 * MIN);
    expect(store.pauses()).toMatchObject([{ source: "proxmox" }]);
    expect(runs(pve)).toEqual([]);
  });

  test("before it began, for the forge refused, costs no VM and blocks nobody", async () => {
    add();
    forge.fail.headOf = new ForgeError("forge GET: 401", null, 401);
    for (const _ of [1, 2, 3]) {
      store.resume("target");
      clock += 10 * MIN;
      await work();
    }
    expect(job().state).toBe("queued");
    expect(store.pauses()).toMatchObject([{ source: "target", reason: "forge GET: 401" }]);
    store.resume("target");
    expect(pve.calls).toEqual([]);
    forge.fail.headOf = later();
    clock += 10 * MIN;
    await work();
    expect(notBefore()).toBe(MIN);
  });

  test("for want of a branch to start from costs no VM", async () => {
    add();
    forge.branches.clear();
    await work();
    expect(job()).toMatchObject({ state: "queued", reason: "there is no branch main" });
    expect(pve.calls).toEqual([]);
  });

  test("by taking too long loses its VM", async () => {
    add();
    hang("implement");
    const r = make({
      workers: {
        ...{ pve, pool: POOL, net: workers.network, dispatcherCert: CERT, starts: newStarts() },
        // The limit is less than this by a minute and the three that a transcript may take.
        cfg: { ...CFG, maxRunMinutes: 4.001 },
      },
    });
    await work(r);
    expect(job()).toMatchObject({ state: "queued" });
    expect(job().reason).toContain("took longer than");
    expect(runs(pve)).toEqual([]);
  });

  test("by taking too long still tells what its worker killed for memory", async () => {
    add();
    hang("implement");
    const fake = pve as unknown as { exec: (v: unknown, cmd: string[]) => Promise<object> };
    const exec = fake.exec.bind(pve);
    fake.exec = async (v, cmd) => {
      if (cmd[0] === "awk") return { exited: 1, exitcode: 0, "out-data": "1\n" };
      if (cmd.join(" ").includes("journalctl -k"))
        return { exited: 1, exitcode: 0, "out-data": "Killed process 7 (bun)\n" };
      return exec(v, cmd);
    };
    const r = make({
      workers: {
        ...{ pve, pool: POOL, net: workers.network, dispatcherCert: CERT, starts: newStarts() },
        cfg: { ...CFG, maxRunMinutes: 4.001 },
      },
    });
    await work(r);
    expect(job().reason).toContain("took longer than");
    expect(lines.join("\n")).toContain(
      "the kernel killed for memory in its worker:\nKilled process 7 (bun)",
    );
  });
});

describe("work that was handed back", () => {
  test.each(["push", "open", "promote"])(
    "waits for a forge that is down at %s, however long, and goes on from there",
    async (call) => {
      add();
      forge.fail[call] = later("forge down");
      for (let i = 0; i < 4; i++) {
        await work();
        expect(notBefore()).toBe(MIN);
        expect(job().runs).toBe(1);
        clock += MIN;
      }
      forge.fail = {};
      await work();
      expect(job()).toMatchObject({ state: "full_ci", pull: 1, runs: 1 });
      expect(results()).toEqual(["done"]);
      expect(contexts.implement?.run.id).toBe("eng-1-1-1");
      expect(steps().filter((s) => s === "implement started").length).toBe(1);
      expect(forge.pulls.length).toBe(1);
    },
  );

  test("has what browsers recorded attached before its pull request is ready", async () => {
    const attached = ["a", "b"].map((sha256) => ({
      ...{ criterion: 1, sha256, name: `criterion-1-${sha256}.webm` },
    }));
    acts.handback = () => ({ ...DONE, attached });
    add();
    forge.fail.attach = later("forge down");
    await work();
    expect(forge.calls.join()).not.toContain("promote");
    forge.fail = {};
    forge.calls = [];
    clock += MIN;
    await work();
    const of = (name: string) =>
      `attach 1 criterion-1-${name}.webm ${join(uploads, "eng-1-1-1", `${name}.webm`)}`;
    expect(forge.calls.slice(-3)).toEqual([of("a"), of("b"), "promote 1"]);
    expect(forge.pulls).toHaveLength(1);
    expect(job()).toMatchObject({ state: "full_ci", pull: 1 });
  });

  test("has its class's labels before its pull request is ready", async () => {
    add();
    forge.repoLabels = ["needs-design"];
    const asked: unknown[] = [];
    const changedBy = async (...of: string[]) => {
      asked.push(of);
      return ["a.tsx"];
    };
    const labelsOf = (cls: string, changed: readonly string[]) =>
      cls === "backend" && changed.includes("a.tsx") ? ["needs-design"] : [];
    await work(make({ labelsOf, changedBy }));
    expect(asked).toEqual([[DONE.commit]]);
    expect(forge.calls.filter((c) => /^(label|promote)/.test(c))).toEqual([
      "label 1 needs-design",
      "promote 1",
    ]);
  });

  test("is a person's when the repo has no label its class asks for, and is not made ready", async () => {
    add();
    await work(make({ labelsOf: () => ["needs-design"] }));
    expect(forge.calls.join()).not.toContain("promote");
    // Its draft is kept and named, for the person who makes the label.
    expect(job()).toMatchObject({ state: "blocked", pull: 1 });
    expect(job().reason).toContain("needs-design");
    expect(job().reason).toContain("https://forge.example/pulls/1");
    expect(forge.pulls[0]?.draft).toBe(true);
  });

  test("has its class's labels put on again for a later commit, as that one is looked at anew", async () => {
    add();
    forge.repoLabels = ["needs-design"];
    const r = make({ labelsOf: () => ["needs-design"] });
    await work(r);
    store.move(1, "full_ci", "follow_up", "red");
    acts.handback = () => ({ ...DONE, commit: "d".repeat(40) });
    forge.calls = [];
    clock += MIN;
    await work(r);
    expect(forge.calls).toContain("label 1 needs-design");
  });

  test("is not let go while its pull request still shows the commit before", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    acts.handback = () => ({ ...DONE, commit: "d".repeat(40) });
    forge.lags = true;
    await work();
    // Its checks are the old commit's, and red.
    expect(job().state).toBe("follow_up");
    expect(notBefore()).toBe(MIN);
    forge.showHead("agent/eng-1");
    clock += MIN;
    await work();
    expect(job()).toMatchObject({ state: "full_ci", runs: 2 });
  });

  test("waits when its pull request was closed and opened again under the promotion", async () => {
    add();
    const promote = forge.promote.bind(forge);
    forge.promote = async () => false;
    await work();
    expect(job()).toMatchObject({ state: "draft_open", pull: 1 });
    expect(notBefore()).toBe(MIN);
    forge.promote = promote;
    clock += MIN;
    await work();
    expect(job().state).toBe("full_ci");
  });

  test("waits while the forge refuses the factory, and not when it refuses the branch", async () => {
    add();
    forge.fail.push = new ForgeError("refused", null, undefined, true);
    await work();
    expect(job().state).toBe("running");
    expect(notBefore()).toBe(10 * MIN);
    // Nothing that is started now would get any further.
    expect(store.pauses()).toMatchObject([{ source: "access", reason: "refused" }]);
    await make().check();
    expect(store.pauses().length).toBe(1);
    clock += 20 * MIN;
    await make().check();
    expect(store.pauses()).toEqual([]);
    forge.fail.push = new ForgeError("rejected", null);
    clock += 10 * MIN;
    await work();
    expect(job()).toMatchObject({ state: "blocked", reason: "rejected" });
  });

  test("lifts the pause it made as soon as it gets through", async () => {
    add();
    forge.fail.push = new ForgeError("refused", null, undefined, true);
    await work();
    forge.fail = {};
    clock += 10 * MIN;
    await work();
    expect(job().state).toBe("full_ci");
    expect(store.pauses()).toEqual([]);
  });

  test("is carried on with although its ticket class has gone meanwhile", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red");
    acts.handback = () => ({ ...DONE, commit: "d".repeat(40) });
    forge.fail.push = later("forge down");
    await work();
    expect(job().state).toBe("follow_up");
    forge.fail = {};
    clock += MIN;
    const r = make({ classes: { other: ["p1"] } });
    await r.check();
    await work(r);
    expect(job().state).toBe("full_ci");
    expect(forge.branches.get("agent/eng-1")).toBe("d".repeat(40));
  });

  test("has no upload token left while it waits", async () => {
    add();
    let token = "";
    acts.handback = ({ run }) => {
      token = tokens.mint(run.id, "transcript", 600 * MIN);
    };
    forge.fail.push = later();
    await work();
    expect(job().state).toBe("running");
    expect(tokens.spend(token, "eng-1-1-1", "transcript")).toBe(false);
  });

  test("keeps the folder of a run whose commits the mirror could not let go of", async () => {
    add();
    acts.handback = ({ run }) => mkdirSync(join(uploads, run.id));
    await work(
      make({
        dropRun: async () => {
          throw new Error("the mirror is locked");
        },
      }),
    );
    expect(lines.join("\n")).toContain("what it left is still there: the mirror is locked");
    // So the next start of the dispatcher comes for both.
    expect(existsSync(join(uploads, "eng-1-1-1"))).toBe(true);
    expect(results()).toEqual(["done"]);
  });

  test("keeps its uploads until the run ends", async () => {
    add();
    acts.handback = ({ run }) => mkdirSync(join(uploads, run.id));
    forge.fail.push = later();
    await work();
    expect(existsSync(join(uploads, "eng-1-1-1"))).toBe(true);
    expect(dropped).toEqual([]);
    clock += MIN;
    forge.fail = {};
    await work();
    expect(existsSync(join(uploads, "eng-1-1-1"))).toBe(false);
    expect(dropped).toEqual(["eng-1-1-1"]);
  });

  test("nothing is taken from work that is being checked on staging", async () => {
    add();
    const runner = make();
    const id = "eng-1-1-staging-1";
    store.beginAside("rechecks", 1, id, clock + MIN);
    mkdirSync(join(uploads, id));
    await runner.tidy(id);
    expect([existsSync(join(uploads, id)), dropped]).toEqual([true, []]);
    store.putBackAside("rechecks", 1, 0, true);
    await runner.tidy(id);
    expect([existsSync(join(uploads, id)), dropped]).toEqual([false, [id]]);
  });

  test("is judged once its VM is gone, and not pushed when that says no", async () => {
    add();
    let left = -1;
    acts.guard = () => {
      left = runs(pve).length;
      throw new NeedsPerson("a test was weakened");
    };
    await work();
    expect(left).toBe(0);
    expect(contexts.guard).toMatchObject({ commit: WORK, base: MAIN, run: { id: "eng-1-1-1" } });
    expect(job()).toMatchObject({ state: "blocked", reason: "a test was weakened" });
    expect(forge.calls.filter((c) => c.startsWith("push"))).toEqual([]);
  });

  test("is not pushed over somebody else's", async () => {
    add();
    acts.handback = () => void forge.branches.set("agent/eng-1", "e".repeat(40));
    await work();
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toContain("someone else pushed to it");
    expect(forge.branches.get("agent/eng-1")).toBe("e".repeat(40));
  });

  test.each([
    ["went well", undefined, "full_ci"],
    ["needs a person", new NeedsPerson("what now"), "blocked"],
    ["failed", new Error("no idea"), "queued"],
  ])("hands over its transcript while its VM is there when it %s", async (_, e, state) => {
    add();
    acts.implement = () => {
      if (e) throw e;
    };
    let left = -1;
    acts.transcript = () => {
      left = runs(pve).length;
    };
    await work();
    expect(left).toBe(1);
    expect(runs(pve)).toHaveLength(0);
    expect(job().state).toBe(state as JobState);
  });

  test("ends as it would have when its transcript is lost", async () => {
    add();
    acts.transcript = () => Promise.reject(new Error("no room"));
    await work();
    expect(job().state).toBe("full_ci");
    expect(lines.join("\n")).toContain("eng-1-1-1: its transcript is lost: no room");
  });

  test.each(["context", "workspace"] as const)(
    "has no transcript before an agent: %s",
    async (step) => {
      add();
      acts[step] = () => Promise.reject(new Error("no idea"));
      await work();
      expect(contexts.transcript).toBeUndefined();
      expect(lines.join("\n")).not.toContain("transcript");
    },
  );

  test.each([false, true])(
    "tells what the kernel killed for memory before its VM goes (the run fails: %p)",
    async (fails) => {
      add();
      if (fails) acts.workspace = () => Promise.reject(new Error("no idea"));
      const said = "Out of memory: Killed process 7 (bun) anon-rss:13GB";
      const fake = pve as unknown as { exec: (v: unknown, cmd: string[]) => Promise<object> };
      const exec = fake.exec.bind(pve);
      fake.exec = async (v, cmd) => {
        if (cmd[0] === "awk") return { exited: 1, exitcode: 0, "out-data": "1\n" };
        if (cmd.join(" ").includes("journalctl -k"))
          return { exited: 1, exitcode: 0, "out-data": `${said}\n` };
        return exec(v, cmd);
      };
      await work();
      expect(lines.join("\n")).toContain(
        `eng-1-1-1: the kernel killed for memory in its worker:\n${said}`,
      );
    },
  );

  test("does not wait for a VM that cannot be destroyed", async () => {
    add();
    await work(make({}, { fail: "destroy" }));
    expect(job().state).toBe("full_ci");
    expect(steps()).toContain("destroy failed");
    expect(lines.join("\n")).toContain("the janitor tries again");
  });

  /** As a dispatcher leaves it that died right after `last`, with the run's VM still there. */
  const diedAfter = (last: Step, reviewed?: (l: Lease) => void) => {
    add();
    const l = store.claim({ owner: "old", leaseMs: MIN, limit: 9 });
    if (!l) throw new Error("nothing to claim");
    store.startRun(l, "eng-1-1-1", "p1");
    pve.add(9200, { name: "af-run-eng-1-1-1" });
    store.placed(l, "pve1", 9200);
    const at = STEPS.indexOf(last);
    if (at >= STEPS.indexOf("pr")) store.opened(l, forge.addPull({ branch: "agent/eng-1" }).number);
    for (const s of STEPS.slice(0, at + 1)) {
      if (s === "handback")
        store.step(l, s, "done", { ...DONE, branch: "agent/eng-1", base: MAIN, was: null });
      else if (s === "review" && reviewed) reviewed(l);
      else store.step(l, s, "done", s === "review" ? REVIEWED : {});
    }
    clock += MIN;
    return store.recover(3);
  };

  test.each<[string, (l: Lease) => void]>([
    ["was only begun", (l) => store.step(l, "review", "started", REVIEWED)],
    [
      "is an earlier run's",
      (l) => {
        db.run(
          "INSERT INTO runs (id, job_id, phase, profile, started_at, ended_at, result) VALUES ('eng-1-1-0', ?, 'implement', 'p1', 0, 1, 'failed')",
          [l.job.id],
        );
        db.run(
          "INSERT INTO events (job_id, run_id, step, status, data, at) VALUES (?, 'eng-1-1-0', 'review', 'done', ?, 1)",
          [l.job.id, JSON.stringify(REVIEWED)],
        );
      },
    ],
  ])("is not pushed when the review %s", async (_, reviewed) => {
    diedAfter("handback", reviewed);
    await work();
    expect(job()).toMatchObject({ state: "blocked" });
    expect(job().reason).toContain("wasn't fully reviewed: code in pass 1");
    expect(forge.calls.join()).not.toContain("push");
  });

  test.each([
    ["handback", ["push", "open", "promote"]],
    ["destroy", ["push", "open", "promote"]],
    ["guard", ["push", "open", "promote"]],
    ["push", ["open", "promote"]],
    ["pr", ["promote"]],
    ["promote", ["promote"]],
  ] as [Step, string[]][])("is carried on with after a crash after %s", async (last, calls) => {
    expect(diedAfter(last)).toMatchObject([{ action: "resume" }]);
    await work();
    expect(forge.calls.map((c) => c.split(" ")[0])).toEqual(calls);
    expect(job()).toMatchObject({ state: "full_ci", pull: 1, runs: 1 });
    expect(pve.vms.has(9200)).toBe(last !== "handback");
    expect(Object.keys(contexts)).toEqual(["handback", "destroy"].includes(last) ? ["guard"] : []);
  });
});

describe("a state file that is older than what it is about", () => {
  const clones = () => pve.calls.filter((c) => c.endsWith("/clone")).length;

  test.each([true, false])(
    "goes on with the pull request it does not know, a draft: %s",
    async (draft) => {
      forge.addPull({ draft });
      add();
      await work();
      expect(job()).toMatchObject({ state: "full_ci", pull: 1 });
      expect(forge.pulls).toMatchObject([{ number: 1, draft: false }]);
      expect(results()).toEqual(["took_over"]);
      // No agent did it again.
      expect([clones(), steps()]).toEqual([0, []]);
      expect(lines.join("\n")).toContain("pulls/1 was opened after the last pull request known");
    },
  );

  test("also when an earlier job of the ticket had one that it does know", async () => {
    add();
    await work();
    store.move(1, "full_ci", "blocked", "x");
    (forge.pulls[0] as { open: boolean }).open = false;
    forge.addPull({ branch: "agent/eng-1-2" });
    add();
    await work();
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 2 });
    expect([clones(), forge.pulls.length]).toEqual([1, 2]);
  });

  test.each([
    ["closed", false, "closed"],
    ["merged", true, "done"],
  ])("takes a %s one for the end of the job, once", async (_, merged, state) => {
    forge.addPull({ open: false, merged });
    add();
    await work();
    expect(job()).toMatchObject({ state, pull: 1 });
    expect(clones()).toBe(0);
    // A person wants it done again, and now it is known.
    add();
    await work();
    expect(store.job(2)).toMatchObject({ state: "full_ci", pull: 2 });
    expect(clones()).toBe(1);
  });

  test("finds it again when the forge did not let it be promoted", async () => {
    forge.addPull();
    add();
    forge.fail.promote = later("forge down");
    await work();
    expect(job()).toMatchObject({ state: "queued", pull: null, reason: "forge down" });
    expect(store.tally(1).failed).toBe(0);
    forge.fail = {};
    clock += MIN;
    await work();
    expect(job()).toMatchObject({ state: "full_ci", pull: 1 });
    expect(clones()).toBe(0);
  });

  test("lets CI speak first when the branch is past what a follow-up was for", async () => {
    add();
    await work();
    store.move(1, "full_ci", "follow_up", "red", { commit: WORK });
    (forge.pulls[0] as { head: string }).head = "d".repeat(40);
    await work();
    expect(job()).toMatchObject({ state: "full_ci", pull: 1 });
    expect(results()).toEqual(["done", "moved"]);
    expect(clones()).toBe(1);
    store.move(1, "full_ci", "follow_up", "red", { commit: "d".repeat(40) });
    acts.handback = () => ({ ...DONE, commit: "e".repeat(40) });
    forge.branches.set("agent/eng-1", "d".repeat(40));
    await work();
    expect(results()).toEqual(["done", "moved", "done"]);
    expect(clones()).toBe(2);
  });

  test("does work again that was handed back to a host that is gone", async () => {
    add();
    forge.fail.push = later("forge down");
    await work();
    expect(job().state).toBe("running");
    forge.fail = {};
    clock += MIN;
    const treeOf = async () => Promise.reject(new CommitGone("git rev-parse: no such commit"));
    await work(make({ treeOf }));
    expect(job()).toMatchObject({ state: "queued", runs: 1 });
    expect(job().reason).toContain("no such commit");
    expect(results()).toEqual(["lost"]);
    expect(store.tally(1).failed).toBe(0);
    await work();
    expect(job()).toMatchObject({ state: "full_ci", runs: 2 });
    expect(forge.pulls.length).toBe(1);
  });

  test("keeps what was handed back when git only fails to look", async () => {
    add();
    forge.fail.push = later("forge down");
    await work();
    forge.fail = {};
    clock += MIN;
    let asked = 0;
    const treeOf = async () => {
      if (asked++ === 0) throw new Error("git rev-parse: no end");
      return TREE;
    };
    await work(make({ treeOf }));
    expect(job()).toMatchObject({ state: "full_ci", runs: 1 });
    expect(lines.join()).toContain("git rev-parse: no end");
  });

  test("takes the next branch when the one with its number is there too", async () => {
    for (const b of ["agent/eng-1", "agent/eng-1-1"]) forge.branches.set(b, WORK);
    add();
    await work();
    expect(contexts.plan).toMatchObject({ branch: "agent/eng-1-2", base: MAIN, was: null });
    expect(job()).toMatchObject({ state: "full_ci", pull: 1 });
  });

  test("needs nothing of what was pushed already", async () => {
    add();
    forge.fail.open = later("forge down");
    await work();
    forge.fail = {};
    clock += MIN;
    await work(make({ treeOf: async () => Promise.reject(new CommitGone("no such commit")) }));
    expect(job()).toMatchObject({ state: "full_ci", pull: 1, runs: 1 });
  });
});

describe("a run that has to stop", () => {
  test("is done again after a stop of the dispatcher, and that is no failure", async () => {
    add();
    const begun = hang("implement");
    const r = make();
    r.take();
    await begun;
    await r.stop();
    expect(job()).toMatchObject({ state: "queued", reason: "the dispatcher was stopped" });
    expect(results()).toEqual(["stopped"]);
    expect(store.tally(1).failed).toBe(0);
    expect(runs(pve)).toEqual([]);
    expect(r.take()).toBeNull();
    acts = {};
    await work();
    expect(job().state).toBe("full_ci");
  });

  test.each([
    ["is not waited for by a host that goes down", undefined, []],
    ["is kept when that is asked for", { keepTranscripts: true }, [1]],
  ])("its transcript %s", async (_, how, kept) => {
    add();
    const begun = hang("implement");
    const left: number[] = [];
    acts.transcript = () => void left.push(runs(pve).length);
    const r = make();
    r.take();
    await begun;
    await r.stop(how);
    expect(left).toEqual(kept);
    expect(job()).toMatchObject({ state: "queued", reason: "the dispatcher was stopped" });
    expect(runs(pve)).toEqual([]);
  });

  test.each([
    ["is cut off by a host that goes down", undefined, "the dispatcher was stopped"],
    ["is waited for when that is asked for", { keepTranscripts: true }, null],
  ])("its transcript that is on its way %s", async (_, how, lost) => {
    add();
    acts.implement = () => Promise.reject(new Error("no idea"));
    const begun = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    acts.transcript = () => {
      begun.resolve();
      return go.promise;
    };
    const r = make();
    r.take();
    await begun.promise;
    const stopped = r.stop(how);
    // Long enough for a run that does not wait to have ended its VM.
    await Bun.sleep(50);
    expect(runs(pve)).toHaveLength(lost === null ? 1 : 0);
    go.resolve();
    await stopped;
    const said = lines.filter((l) => l.includes("its transcript is lost"));
    expect(said).toEqual(lost === null ? [] : [`eng-1-1-1: its transcript is lost: ${lost}`]);
    expect(runs(pve)).toEqual([]);
  });

  test("finishes what it is doing on the forge, and the rest comes after the restart", async () => {
    add();
    const pushing = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const push = forge.push.bind(forge);
    forge.push = async (...a) => {
      pushing.resolve();
      await go.promise;
      return push(...a);
    };
    const r = make();
    r.take();
    await pushing.promise;
    const stopped = r.stop();
    go.resolve();
    await stopped;
    expect(steps().at(-1)).toBe("push done");
    expect(job()).toMatchObject({ state: "running", runs: 1 });
    expect(forge.pulls).toEqual([]);
    await work();
    expect(job()).toMatchObject({ state: "full_ci", runs: 1 });
  });

  test("while its VM is destroyed keeps its work, whatever the cluster says then", async () => {
    add();
    const r = make();
    const destroying = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    pve.del = async () => {
      destroying.resolve();
      await go.promise;
      throw new Error("cluster down");
    };
    r.take();
    await destroying.promise;
    expect(store.runState("eng-1-1-1")).toBe("running"); // so the janitor leaves it alone
    const stopped = r.stop();
    go.resolve();
    await stopped;
    expect(store.runState("eng-1-1-1")).toBe("finished");
    expect(job()).toMatchObject({ state: "running", reason: "the dispatcher was stopped" });
    await work();
    expect(job()).toMatchObject({ state: "full_ci", runs: 1 });
  });

  test("while its work is judged does not wait for the judge", async () => {
    add();
    const begun = hang("guard");
    const r = make();
    r.take();
    await begun;
    await r.stop();
    expect(job()).toMatchObject({ state: "running", runs: 1 });
    acts = {};
    await work();
    expect(job()).toMatchObject({ state: "full_ci", runs: 1 });
  });

  test("while it is being cloned leaves no VM behind", async () => {
    add();
    const r = make({}, { copying: 0 });
    const cloning = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const post = pve.post.bind(pve);
    pve.post = async (path, body) => {
      if (path.endsWith("status/start")) {
        cloning.resolve();
        await go.promise;
      }
      return post(path, body);
    };
    r.take();
    await cloning.promise;
    await r.stop();
    expect(job().state).toBe("queued");
    expect(runs(pve).length).toBe(1);
    go.resolve();
    for (let i = 0; i < 100 && runs(pve).length > 0; i++) await Bun.sleep(5);
    expect(runs(pve)).toEqual([]);
    expect(lines.filter((x) => x.includes("Error"))).toEqual([]);
  });

  test("because its ticket was closed changes nothing more", async () => {
    add();
    const begun = hang("implement");
    const r = make({ leaseMs: 30 });
    const run = r.take();
    await begun;
    store.close(1, "the ticket was closed");
    await run;
    expect(job().reason).toContain("the ticket was closed; run eng-1-1-1 stopped during implement");
    expect(runs(pve)).toEqual([]);
    expect(lines.at(-1)).toContain("the job is not this run's any more");
    expect(forge.calls.filter((c) => c.startsWith("push"))).toEqual([]);
  });

  test("because its lease cannot be renewed just now does not", async () => {
    add();
    acts.implement = () => Bun.sleep(40);
    const renew = store.renew.bind(store);
    let tries = 0;
    store.renew = (...x) => {
      if (++tries === 1) throw new Error("database is locked");
      renew(...x);
    };
    await work(make({ leaseMs: 30 }));
    expect(job().state).toBe("full_ci");
    expect(lines.join("\n")).toContain("could not be renewed: database is locked");
  });

  test("keeps its lease while it works", async () => {
    add();
    acts.implement = () => {
      clock += 4;
      return Bun.sleep(60);
    };
    acts.review = () => {
      clock += 4;
    };
    let beats = 0;
    const renew = store.renew.bind(store);
    store.renew = (...x) => {
      beats++;
      renew(...x);
    };
    await work(make({ leaseMs: 6 }));
    expect(job().state).toBe("full_ci");
    const then = beats;
    expect(then).toBeGreaterThan(0);
    await Bun.sleep(20);
    expect(beats).toBe(then);
  });
});
