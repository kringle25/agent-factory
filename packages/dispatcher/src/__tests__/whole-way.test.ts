/**
 * Tickets on their whole way, from the label a person puts on to the merge.
 *
 * Everything of ours is the real one, put together as main.ts does it
 * (assemble.ts): the loop, the runner, the steps, both clients over HTTP, the upload endpoint, the state file, git with the target's
 * own hooks and checks, and nearly every command of a worker. Played are the
 * tracker, the forge's API and CI, the cluster around the workers, and the
 * agent, whose reviews find nothing. So is what a folder on this machine cannot
 * be: the worker's services, confinement, disk in memory and code graph
 * (target.ts, working-cluster.ts). Those are proven in infra/live/. Template
 * builds are left out.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, parseBundle, simpleLayer } from "@agent-factory/context";
import { assemble } from "../assemble";
import { Forge } from "../forge";
import { Numbers } from "../numbers";
import { type PveClient, PveError } from "../proxmox/api";
import { parseTargetConfig } from "../proxmox/template-plan";
import { holdsSecret } from "../secrets";
import { type Job, openDb, Store } from "../store";
import { Tracker } from "../tracker";
import { UploadTokens, uploadHandler } from "../upload";
import { ATTACKS, type Attack, allOf, plant } from "./attacks";
import { CERT, CFG, factory, POOL, runs, WANT, workers } from "./fake-cluster";
import { CLASSES, exited, INVARIANTS, READY_TEXT, STATES } from "./fakes";
import { CHECKS, Forgejo, git, type Pull } from "./forgejo";
import type { HostGuest } from "./host-guest";
import { DECIDER, Linear, SECRET } from "./linear";
import {
  A_TEST,
  AUTHOR,
  adapter,
  FILES,
  HOOKS,
  PROPOSED,
  playAgent,
  put,
  RULES,
  WORK,
} from "./target";
import { WorkingCluster } from "./working-cluster";

// A run is some hundred real commands.
setDefaultTimeout(240_000);
/**
 * Where every wait of a test gives up on real time: one deadline for all of them, inside bun's
 * timeout, so whichever wait is running then says what it waited for. A busy runner gets all the
 * time a test has, not a part of it.
 */
const TEST_END_MS = 230_000;
let testEnd = 0;
/** The idle steps of two simulated minutes that `carried` gives a ticket. */
const IDLE_STEPS = 140;

const MIN = 60_000;
const BRANCH = "agent/eng-1";
const STAGING = "CI / Staging runs this commit (push)";
const CREDENTIAL = "a-credential-of-the-agent-0123";
const TARGET = Bun.YAML.parse(
  await Bun.file(new URL("../../../../config/targets/example.yaml", import.meta.url)).text(),
) as { agents: unknown };
const TARGET_REPO = parseTargetConfig("example", TARGET);

let root: string;
let mirror: string;
let forge: Forgejo;
let linear: Linear;
let pve: WorkingCluster;
let uploads: ReturnType<typeof Bun.serve>;
let lines: string[];
/** How far the clock of every dispatcher is ahead. */
let ahead: number;
let going: Dispatcher[];
/** What ended a dispatcher that nobody killed. */
let broke: unknown;
/** What the agent does after its work, by the name of the call. */
let acts: Record<string, (g: HostGuest) => void>;
/** The first commit of the target, which the templates were built at. */
let base: string;

interface Dispatcher {
  store: Store;
  stop: () => Promise<void>;
  /** As when its host loses power: nothing of it reaches anything from now on. */
  die: () => void;
  isDead: () => boolean;
  /** Whether a request of its is on the way to the forge or the tracker. */
  isAsking: () => boolean;
}

beforeEach(() => {
  testEnd = Date.now() + TEST_END_MS;
  root = mkdtempSync(join(tmpdir(), "af-way-"));
  mirror = join(root, "mirror.git");
  forge = new Forgejo(join(root, "forge.git"));
  const work = join(root, "person");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  put(work, FILES);
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", forge.origin, "main");
  base = git(work, "rev-parse", "HEAD");
  const has = join(root, "template.git");
  git(root, "clone", "-q", "--bare", forge.origin, has);
  linear = new Linear();
  linear.states = ["Backlog", "Todo", "In Progress", "In Review", "Done"];
  Object.assign(linear.issue, { title: "Make a 2", description: READY_TEXT, labels: ["l-ready"] });
  acts = {};
  lines = [];
  ahead = 0;
  going = [];
  broke = undefined;
  pve = new WorkingCluster(root, { commit: base, mirror: has }, (g) =>
    playAgent(g, acts, (name) => `${CREDENTIAL} in ${name}\n`),
  );
  mkdirSync(join(root, "uploads"));
  // Its tokens are in the state file, which any dispatcher opens anew.
  uploads = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const db = openDb(join(root, "state.sqlite"));
      return uploadHandler({
        tokens: new UploadTokens(db, () => Date.now() + ahead),
        ...{ dir: join(root, "uploads"), minFreeBytes: 0, maxMs: MIN, log },
        maxBytes: { bundle: 1e7, transcript: 1e7, recordings: 1e7, graph: 1e7 },
      })(req);
    },
  });
});
afterEach(async () => {
  const ends = await Promise.allSettled(going.map((d) => d.stop()));
  for (const e of ends) if (e.status === "rejected") broke ??= e.reason;
  uploads.stop(true);
  forge.stop();
  linear.stop();
  rmSync(root, { recursive: true, force: true });
  if (broke) throw broke;
  // Every fault that a test made has happened.
  expect([forge.instead, linear.instead]).toEqual([[], []]);
});

const log = (m: string) => void lines.push(m);

/** What can go wrong with a change outside: the dispatcher dies, or it lives and is told of an error. */
type How = "dies before" | "dies after" | "fails" | "gets no answer";
/** Is asked of each change before it is made. */
type Fault = (change: string) => How | undefined;
/** A fault that a test made, told from a mistake of these tests. */
class Faulted extends Error {}

/** The name of a change that a request makes, if it makes one. */
function changeBy(method: string, path: string, body: string): string | undefined {
  if (path.endsWith("/git-receive-pack")) return method === "POST" ? "push" : undefined;
  if (path === "/graphql")
    return /^\s*mutation[^{]*\{\s*(\w+)/.exec((JSON.parse(body) as { query: string }).query)?.[1];
  const is = /^\/api\/v1\/repos\/[^/]+\/[^/]+(\/.*)$/.exec(path)?.[1];
  return is && method !== "GET" ? `${method} ${is}` : undefined;
}
/** The same of a call to the cluster. What it sends to a worker's own guest agent stays in there. */
function changeOf(method: PropertyKey, path: string): string | undefined {
  if (method === "del") return "destroy";
  if (path.includes("/agent/")) return undefined;
  return method === "post" || method === "put" ? path.split("/").at(-1) : undefined;
}

/** Starts a dispatcher on the state file, put together as its process is. */
function dispatcher({ sweepMs = 50, fault }: { sweepMs?: number; fault?: Fault } = {}): Dispatcher {
  const now = () => Date.now() + ahead;
  const db = openDb(join(root, "state.sqlite"));
  const store = new Store(db, now);
  const tokens = new UploadTokens(db, now);
  const dir = join(root, "uploads");
  let dead = false;
  const mortal = <T extends object>(one: T): T =>
    new Proxy(one, {
      get: (on, name) => {
        const is = Reflect.get(on, name);
        if (typeof is !== "function") return is;
        if (dead && name !== "now")
          return async () => Promise.reject(new Error("the dispatcher is dead"));
        if (on !== (pve as unknown) || !["post", "put", "del"].includes(String(name)))
          return is.bind(on);
        return (path: string, body: unknown) =>
          make(changeOf(name, path), () => is.call(on, path, body)).catch((e) => {
            // The cluster says no. An answer that got lost is none of its.
            throw e instanceof Faulted && e.message.endsWith("is not made")
              ? new PveError(500, e.message)
              : e;
          });
      },
    });
  /** Makes a change, unless the fault is there. */
  let asking = 0;
  const make = async <T>(change: string | undefined, it: () => Promise<T>): Promise<T> => {
    if (dead) throw new Faulted("the dispatcher is dead");
    const how = change && fault?.(change);
    if (how === "dies before") me.die();
    if (how === "dies before" || how === "fails") throw new Faulted(`${change} is not made`);
    const is = await it();
    if (how === "dies after") me.die();
    if (how) throw new Faulted(`${change} is made, and nobody hears of it`);
    return is;
  };
  /** Stands before a server for this dispatcher alone, so that its requests end when it dies. */
  const before = (server: string): string => {
    if (!fault) return server;
    const door = Bun.serve({
      ...{ port: 0, hostname: "127.0.0.1" },
      error: (e) => {
        if (!(e instanceof Faulted) && !dead) broke ??= e;
        return new Response("a fault", { status: 502 });
      },
      fetch: async (req) => {
        const { pathname, search } = new URL(req.url);
        const body = await req.arrayBuffer();
        const change = changeBy(req.method, pathname, new TextDecoder().decode(body));
        const { method, headers } = req;
        headers.delete("host");
        asking++;
        return make(change, () =>
          fetch(`${server}${pathname}${search}`, {
            ...{ method, headers },
            ...(method === "GET" ? {} : { body }),
          }),
        ).finally(() => {
          asking--;
        });
      },
    });
    doors.push(door);
    return door.url.origin;
  };
  const doors: ReturnType<typeof Bun.serve>[] = [];
  const mine: PveClient = mortal(pve);
  const at = new URL(forge.access.api).origin;
  const door = before(at);
  const client = mortal(
    new Forge({
      ...{ ...forge.access, mirror },
      ...{
        api: forge.access.api.replace(at, door),
        cloneUrl: forge.access.cloneUrl.replace(at, door),
      },
    }),
  );
  const tracker = mortal(
    new Tracker({
      ...{ clientId: "client-id", clientSecret: SECRET, team: "ENG", api: before(linear.api), now },
    }),
  );
  const numbers = new Numbers({
    ...{ store, config: { hour: 13, last: 10, peoplePercent: 30, maxRewrittenPercent: 30 }, now },
    ...{ classes: ["backend"], cases: [], stuckMs: 60 * MIN, lastTurn: now },
  });
  const loop = assemble({
    ...{ store, tokens, pve: mine, forge: client, tracker, mirror, now, log, uploads: dir },
    proving: async () => false,
    target: {
      ...{
        name: "app",
        classes: CLASSES,
        noClass: {},
        labelPaths: {},
        past: { images: {}, hosts: {} },
        hooks: HOOKS,
        services: "compose.yml",
      },
      work: WORK,
      ...{ rules: RULES, agents: TARGET.agents, invariants: "docs/invariants.md" },
      ...{
        decisions: { docs: ["docs/**"], decider: DECIDER },
        testJobs: /^Test shard/,
        gateJobs: /^CI Gate$/,
        ignoreChecks: null,
        mainCi: { workflow: "ci.yml", ignoreJobs: /^Deploy/ },
      },
      tracker: { team: "ENG", states: STATES },
      repo: { ...TARGET_REPO, protectedBranch: "main" },
      staging: { check: STAGING, waitMs: 60 * MIN },
      proofs: null,
    },
    invariants: async () => INVARIANTS,
    toolchain: async () => WANT,
    rebuild: async () => {},
    credential: async () => ({ name: "AGENT_KEY", value: CREDENTIAL }),
    context: parseBundle(bundle(simpleLayer("Keep it simple.\n"), new Date())),
    agents: (factory as unknown as { agents: unknown }).agents,
    classes: { backend: ["p1"] },
    profiles: {
      p1: {
        ...{ kind: "subscription-oauth", adapter, call: { model: "m" }, minutes: 5 },
        ...{ provider: "x", concurrency: 2, coolOffMs: 10 * MIN },
      },
    },
    workers: {
      ...{ pool: POOL, network: workers.network, dispatcherCert: CERT },
      run: { ...CFG, dispatcherUrl: uploads.url.origin },
    },
    numbers,
    author: AUTHOR,
    tokenMinutes: 5,
    transcripts: { dir: join(root, "transcripts"), keepDays: 30 },
    limits: {
      ...{ maxJobs: 2, maxFollowUps: 1, maxDeaths: 3, leaseMs: 5 * MIN },
      proposalsPerDay: 2,
      ...{ ciStartMs: 5 * MIN, ciMaxMs: 60 * MIN },
      // No webhook comes here, so it looks at everything all the time.
      ...{ tickMs: 20, pollMs: 50, sweepMs },
    },
    owner: `host-${going.length}`,
  });
  const over = loop.run().catch((e) => {
    if (!dead) broke ??= e;
  });
  let ended: Promise<void> | undefined;
  const me: Dispatcher = {
    store,
    stop: () => {
      ended ??= loop.stop().then(async () => {
        await over;
        for (const d of doors) d.stop(true);
        db.close();
      });
      return ended;
    },
    die: () => {
      dead = true;
      for (const d of doors) d.stop(true);
      db.close();
      // What it still meets on its way out says nothing: its state file is closed.
      ended = loop
        .stop()
        .catch(() => {})
        .then(() => over);
    },
    isDead: () => dead,
    isAsking: () => asking > 0,
  };
  going.push(me);
  return me;
}

const until = async (what: string, is: () => boolean, left = () => "") => {
  for (const end = Math.min(Date.now() + 90_000, testEnd); Date.now() < end; await Bun.sleep(20)) {
    if (broke) throw broke;
    if (is()) return;
  }
  // What it waited for comes last, where a log that is cut still has it.
  const said = [...lines, ...linear.comments.map((c) => c.body)].join("\n");
  throw new Error(`${said}\nit never came to this: ${what}${left()}`);
};
const ticket = () => [linear.issue.state, ...linear.on].join(" ");
const on = (state: string) => until(`the ticket is ${state}`, () => ticket() === state);
/** The label is there before the comment. */
const isTold = (words: string) =>
  until(`a comment says: ${words}`, () => linear.comments.some((c) => c.body.includes(words)));
const jobOf = (d: Dispatcher) => d.store.newest("ENG-1") as Job;
const headOf = (branch: string) => git(forge.origin, "rev-parse", `refs/heads/${branch}`);
const pull = () => forge.pulls[0] as Pull;

/**
 * CI's last word on what a branch is at, from the run that its pull request
 * started last. With "no runner" the machine died in the middle of the tests.
 */
function ci(says: "success" | "failure" | "no runner", branch = BRANCH): void {
  const status = says === "success" ? says : "failure";
  const sha = headOf(branch);
  const run = forge.runs.findLast((r) => r.head_sha === sha);
  if (!run) throw new Error(`no run for ${sha}`);
  run.status = status;
  const id = run.id * 10;
  const attempt = forge.jobs[run.id]?.[0]?.attempt ?? 1;
  forge.jobs[run.id] = [
    { id, name: "Test shard (1)", status, attempt, task_id: id, html_url: `https://f/jobs/${id}` },
  ];
  forge.logs[id] =
    says === "no runner"
      ? "(pass) a\n"
      : exited(`login with ${SECRET}`, "Expected: 3, received: 2");
  for (const context of CHECKS)
    forge.statuses.push({
      ...{ id: forge.statuses.length + 1, context, status, sha },
      target_url: `/${forge.access.repo}/actions/runs/${run.index_in_repo}/jobs/0`,
    });
}
/** As a person does it on the forge. What else is on main with it comes from `also`. */
function land(also: Record<string, string> = {}, branch = BRANCH): void {
  const person = join(root, "person");
  git(person, "fetch", "-q", forge.origin, branch);
  git(person, "merge", "-q", "--no-ff", "--no-edit", "FETCH_HEAD");
  Object.assign(pull(), { merged: true, state: "closed", made: git(person, "rev-parse", "HEAD") });
  if (Object.keys(also).length > 0) {
    put(person, also);
    git(person, "add", "-A");
    git(person, "commit", "-qm", "other work");
  }
  git(person, "push", "-q", forge.origin, "HEAD:main");
}
/** The nightly run of main, which has all the tests. */
function nightly(says: "success" | "failure"): void {
  const id = 900 + forge.onMain.length;
  const its = { commit_sha: headOf("main"), html_url: `https://f/runs/${id}` };
  const at = new Date(Date.now() + ahead).toISOString();
  forge.onMain.unshift({
    ...{ id, status: says, trigger_event: "schedule", created: at, updated: at, ...its },
  });
  const job = { id: id * 10, name: "Test shard (1)", status: says, attempt: 1, task_id: 1 };
  forge.jobs[id] = [{ ...job, html_url: `https://f/jobs/${id * 10}` }];
  forge.logs[id * 10] = exited("Expected: 3, received: 2");
}
/** Its CI says that staging runs what main is at. */
const deploy = () =>
  void forge.statuses.push({
    ...{ id: forge.statuses.length + 1, context: STAGING, status: "success" },
    ...{ sha: headOf("main"), target_url: "" },
  });
/** The full run, which the forge starts for a pull request that is no draft. */
const fullRun = (branch = BRANCH) =>
  until("its full CI run has started", () => {
    const sha = headOf(branch);
    return forge.runs.some((r) => r.head_sha === sha && !r.event_payload.includes('"draft":true'));
  });
/** Not while the mirror is being made: its folder is there before git can read it. */
const keepsNoRun = () => {
  const r = Bun.spawnSync(["git", "-C", mirror, "for-each-ref", "refs/factory"]);
  return r.exitCode === 0 && r.stdout.length === 0;
};
/** Nothing of a run is left, but what people read. */
const isClean = () =>
  until(
    "every run has left nothing",
    () =>
      runs(pve).length === 0 &&
      readdirSync(join(root, "uploads")).length === 0 &&
      // A host that had no run yet has no mirror either.
      (!existsSync(mirror) || keepsNoRun()),
    () => {
      const refs = Bun.spawnSync(["git", "-C", mirror, "for-each-ref", "refs/factory"]);
      const vms = runs(pve).map((v) => v.name);
      const files = readdirSync(join(root, "uploads"));
      const inMirror = existsSync(mirror) ? readdirSync(mirror) : null;
      return `, but ${JSON.stringify({ vms, files, inMirror, refs: `${refs.stdout}${refs.stderr}` })}`;
    },
  );

/** The state as it is now, as the copies off the host are made. */
const copy = () => {
  const db = new Database(join(root, "state.sqlite"));
  db.run("VACUUM INTO ?", [join(root, "copy.sqlite")]);
  db.close();
};
/** The host of every dispatcher is gone with all it had. A new one gets the copy, after a while. */
const restore = async (): Promise<Dispatcher> => {
  for (const d of going) d.die();
  // Not while its git is at work: where that deletes a file at the same moment, `rmSync` stops
  // without a word, and the mirror stays.
  await Promise.all(going.map((d) => d.stop()));
  for (const gone of ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm", "mirror.git"])
    rmSync(join(root, gone), { recursive: true, force: true });
  rmSync(join(root, "uploads"), { recursive: true });
  mkdirSync(join(root, "uploads"));
  renameSync(join(root, "copy.sqlite"), join(root, "state.sqlite"));
  ahead += 30 * MIN;
  return dispatcher();
};
const clones = () => pve.calls.filter((c) => c.endsWith("/clone")).length;

describe("a ticket that lacks something", () => {
  beforeEach(() => {
    linear.issue.description = "The a of the API is too small.";
  });
  const proposes = (tickets: object[], elsewhere: string[] = [], questions: object[] = []) => {
    const proposal = JSON.stringify({ tickets, questions, elsewhere, why_not: "" });
    acts["propose-1"] = (g) => g.write("/home/worker/proposal.json", proposal);
  };
  /** A label is taken for a new one only when the last word on the ticket is a minute old. */
  const later = () => {
    ahead += 2 * MIN;
  };

  test("gets what it lacks from the repo, and is done by it without a person", async () => {
    let gave = "";
    let commands: readonly string[] = [];
    acts["propose-1"] = (g) => {
      commands = g.commands;
      gave = g.read("/workspace/.context/system-prompt.md");
    };
    const d = dispatcher();
    await isTold("There's nothing you need to do.");
    await isTold("an agent will start on this ticket using the details below");
    expect(gave).toContain("The a of the API is too small.");
    expect(gave).toContain("workspace");
    await on("Todo agent:ready");
    expect(linear.issue.description).toStartWith("The a of the API is too small.\n\nIt is in");
    later();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    expect(d.store.proposed()).toEqual([{ ticket: "ENG-1", class: "backend", taken: "as_it_was" }]);
    // Both agents' words are kept, and what each of them used.
    const kept = readdirSync(join(root, "transcripts"));
    expect(kept.filter((f) => f.includes("-proposal-1")).length).toBe(1);
    // Its agent was ended before that was put together.
    expect(commands.join("\n")).toContain("systemctl stop af-*.service");
    expect(d.store.proposedSince(0)).toBe(1);
    await isClean();
  });

  test("that is too large is filed as several below it, in their order", async () => {
    proposes([PROPOSED, { ...PROPOSED, title: "Make a 3", after: [1] }]);
    const d = dispatcher();
    await isTold("split into 2 smaller tickets below it");
    // Its work has begun, below it.
    await on("In Progress");
    expect(linear.issue.description).toBe("The a of the API is too small.");
    expect(linear.filed.map((f) => [f.title, f.parentId])).toEqual([
      ["Make a 2", "uuid-1"],
      ["Make a 3", "uuid-1"],
    ]);
    const [first, second] = linear.filed.map((f) => f.id);
    expect(linear.links as object[]).toEqual([
      { issueId: first, relatedIssueId: second, type: "blocks" },
    ]);
    // The first is worked on, the second waits for it, and nobody works on the one above them.
    await isTold("This ticket is blocked by ENG-100.");
    await until("the first has a pull request", () => d.store.newest("ENG-100")?.pull != null);
    expect(d.store.newest("ENG-100")?.pull).toBe(pull().number);
    expect(d.store.newest("ENG-101")).toBeNull();
    await fullRun("agent/eng-100");
    ci("success", "agent/eng-100");
    await until("the first is in review", () => linear.filed[0]?.state === "In Review");
    expect(d.store.newest("ENG-101")).toBeNull();
    land({}, "agent/eng-100");
    await until("the second is begun", () => d.store.newest("ENG-101") !== null);
    expect(d.store.newest("ENG-100")?.state).toBe("done");
    expect(d.store.newest("ENG-1", "open")).toBeNull();
    await isClean();
  });

  // One ticket's worth of work: the work is the ticket's own, what only a person can say is one
  // DECISION ticket, and a merge does not end a ticket while that is asked.
  test("of which a part waits for a person is worked on itself, asks once, and stays open", async () => {
    const asked = {
      ...{ question: "Is 3 better?", options: ["yes", "no"], kind: "product", blocking: true },
      ...{ found: "The rules say nothing of it.", docsSearched: [{ path: "docs/rules.md" }] },
      sources: [],
    };
    proposes([PROPOSED], ["The deck: it is in business-docs."], [asked]);
    dispatcher();
    await isTold(
      "### Outside this repo\n\nNo tickets were filed for these:\n\n- The deck: it is in business-docs.",
    );
    await until("it is asked", () => linear.filed.length === 1);
    expect(linear.filed.map((f) => [f.title, f.parentId, f.assigneeId])).toEqual([
      ["DECISION: Is 3 better?", undefined, DECIDER],
    ]);
    await on("Todo agent:ready");
    expect(linear.issue.description).toStartWith("The a of the API is too small.\n\nIt is in");
    later();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    land();
    // Merged, and still in review: its DECISION ticket is open.
    await on("In Review");
    expect(linear.filed.length).toBe(1);
    await isClean();
  });

  test("is proposed for once, also when the dispatcher dies at it", async () => {
    let tries = 0;
    acts["propose-1"] = () => {
      if (++tries === 1) for (const d of going) d.die();
    };
    const first = dispatcher();
    await until("it died", () => first.isDead());
    ahead += (CFG.maxRunMinutes + 1) * MIN;
    dispatcher();
    await isTold("an agent will start on this ticket using the details below");
    expect(tries).toBe(2);
    expect(linear.comments.length).toBe(2);
    await isClean();
  });

  test("is told nothing secret, whatever the agent writes", async () => {
    proposes([{ ...PROPOSED, text: `Use ${CREDENTIAL}.` }]);
    const d = dispatcher();
    await isTold("holds a secret");
    expect(d.store.proposalFor("ENG-1")).toBeNull();
    expect(JSON.stringify(linear.comments)).not.toContain(CREDENTIAL);
    await isClean();
  });
});

describe("a host that is lost, and a copy of its state from before", () => {
  /** Its run is going when the copy is made. */
  const copyAtWork = () => {
    acts["implement-1"] = () => {
      delete acts["implement-1"];
      copy();
    };
  };

  test("it opened a pull request: that goes on, and there is no second one", async () => {
    copyAtWork();
    dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    const head = headOf(BRANCH);
    const d = await restore();
    await until("it has its pull request again", () => jobOf(d).state === "full_ci");
    expect(jobOf(d)).toMatchObject({ pull: 1 });
    ci("success");
    await on("In Review agent:active");
    expect([clones(), forge.pulls.length, headOf(BRANCH)]).toEqual([1, 1, head]);
    expect(d.store.pauses()).toEqual([]);
    await isClean();
  });

  test("a person closed its pull request: it is not done again", async () => {
    copyAtWork();
    const first = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    await until("its run is over", () => jobOf(first).state === "full_ci");
    pull().state = "closed";
    forge.timeline.push({ id: 99, type: "close", at: "2027", user: { login: "a-person" } });
    const d = await restore();
    await until("the job is closed", () => jobOf(d).state === "closed");
    await on("In Progress");
    expect([clones(), forge.pulls.length]).toEqual([1, 1]);
    await isClean();
  });

  test("it closed the pull request only to open it again: that is done now", async () => {
    copyAtWork();
    dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    pull().state = "closed";
    forge.timeline.push({ id: 99, type: "close", at: "2027", user: { login: "agent-bot" } });
    const d = await restore();
    await until("the job goes on", () => jobOf(d).state === "full_ci");
    expect([pull().state, clones(), forge.pulls.length]).toEqual(["open", 1, 1]);
    await isClean();
  });

  test("it took a ticket: that is not lost, and neither is its worker left", async () => {
    linear.issue.labels = [];
    const first = dispatcher();
    await until("it has looked around", () => linear.queries.length > 4);
    copy();
    expect(first.store.newest("ENG-1")).toBeNull();
    linear.issue.labels = ["l-ready"];
    let isAtWork = false;
    acts["implement-1"] = () => {
      delete acts["implement-1"];
      for (const d of going) d.die();
      isAtWork = true;
    };
    await until("the agent is at work", () => isAtWork);
    await on("In Progress agent:active");
    const [left] = runs(pve);
    expect(left).toBeDefined();
    const d = await restore();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    expect(jobOf(d)).toMatchObject({ state: "in_review", runs: 1 });
    expect([clones(), forge.pulls.length]).toEqual([2, 1]);
    await isClean();
  });

  test("it made a fix: CI is asked what it says of that, and no other is made", async () => {
    const first = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    const before = headOf(BRANCH);
    acts["implement-1"] = (g) => {
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
      copy();
    };
    ci("failure");
    await until("the fix is pushed", () => headOf(BRANCH) !== before);
    await until("its run is over", () => jobOf(first).state === "full_ci");
    const fix = headOf(BRANCH);
    await restore();
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    expect([clones(), forge.pulls.length, headOf(BRANCH)]).toEqual([2, 1, fix]);
    await isClean();
  });
});

describe("a ticket's whole way", () => {
  test("from its label to the merge", async () => {
    const d = dispatcher();
    await on("In Progress agent:active");
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    expect(pull()).toMatchObject({
      number: 1,
      ref: BRANCH,
      state: "open",
      title: "ENG-1: Make a 2",
    });
    expect(pull().body).toStartWith("Closes ENG-1\n");
    expect(pull().body).toContain("## Review");
    // One commit by the factory, of the files that were reviewed.
    expect(git(forge.origin, "log", "--format=%an %s", `${base}..${BRANCH}`)).toBe(
      "agent-bot ENG-1: Make a 2",
    );
    expect(git(forge.origin, "show", `${BRANCH}:apps/api/a.ts`)).toBe("export const a = 2;");
    expect(headOf("main")).toBe(base);

    // It is not done before CI says so.
    expect(ticket()).toBe("In Progress agent:active");
    ci("success");
    await on("In Review agent:active");
    land();
    await on("Done");
    expect(jobOf(d)).toMatchObject({ state: "done", runs: 1 });
    // Who wrote it is read from the forge: a line that changed, and a test of two.
    await until("it is known who wrote what", () => d.store.toRead().length === 0);
    expect(d.store.pulled()).toMatchObject([{ lines: { factory: 4, people: 0 } }]);
    // Once staging runs it, a new worker tries its criterion again there.
    await Bun.sleep(200);
    expect(clones()).toBe(1);
    deploy();
    await isTold("Every acceptance criterion still holds on");
    expect([clones(), ticket(), jobOf(d).state]).toEqual([2, "Done", "done"]);
    expect(d.store.pauses()).toEqual([]);
    expect(lines.filter((l) => /fail|error|refused|cannot/i.test(l))).toEqual([]);
    await isClean();
    const kept = await Bun.file(join(root, "transcripts", "eng-1-1-1.txt.gz")).bytes();
    const transcript = new TextDecoder().decode(Bun.gunzipSync(kept));
    expect(transcript).toContain("[REDACTED] in review-2");
    expect(transcript).not.toContain(CREDENTIAL);
    expect(forge.asked.map((a) => a.what).join()).not.toContain(forge.access.token);
  });

  test("merged, and undone by other work before staging runs it: to a person, and around again", async () => {
    const d = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    land({ "apps/api/a.ts": "export const a = 1;\n" });
    await on("Done");
    deploy();
    await on("In Progress agent:blocked");
    await isTold("the commit staging runs, it doesn't do what was asked for");
    await isTold("a is 2");
    expect(d.store.notHeld(0)).toMatchObject([{ ticket: "ENG-1", result: "failed" }]);
    await isClean();

    // Past the time in which the tracker may still show a label from before.
    ahead += 2 * MIN;
    linear.issue.labels = ["l-ready"];
    // It is closed for a moment when it stops being a draft.
    await until("it has another pull request", () => forge.pulls[1]?.state === "open");
    expect(forge.pulls[1]?.ref).toBe(`${BRANCH}-2`);
    expect(git(forge.origin, "rev-parse", `${BRANCH}-2~1`)).toBe(headOf("main"));
    expect(d.store.notHeld(0)).toEqual([]);
  });

  test("merged, and its test cannot run on staging: tried again, and never taken for a failure", async () => {
    const d = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    land({ "apps/api/a.test.ts": "process.exit(3);\n" });
    await on("Done");
    deploy();
    await until("it could not be run", () =>
      lines.some((l) => l.startsWith("eng-1-1-staging-1: ") && l.includes("cannot run")),
    );
    await isClean();
    expect([ticket(), d.store.notHeld(0)]).toEqual(["Done", []]);

    const person = join(root, "person");
    git(person, "rm", "-q", "apps/api/a.test.ts");
    git(person, "commit", "-qm", "without it");
    git(person, "push", "-q", forge.origin, "HEAD:main");
    deploy();
    ahead += 10 * MIN;
    await isTold("no test shows these anymore");
    expect([clones(), ticket(), jobOf(d).state]).toEqual([3, "Done", "done"]);
    await isClean();
  });

  test("through a red CI, a fix, and green", async () => {
    let told = "";
    const d = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    const first = headOf(BRANCH);
    acts["implement-1"] = (g) => {
      told = g.read("/workspace/.context/system-prompt.md");
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
    };
    ci("failure");
    const { body } = pull();
    await until("the fix is pushed", () => headOf(BRANCH) !== first);
    expect(told).toContain("## This is a follow-up");
    // With what the log says, and none of its secrets.
    expect(told).toContain("CI failed: Test shard (1)");
    expect(told).toContain("Expected: 3, received: 2");
    expect(told).toContain("login with ");
    expect(told).toContain("The last run planned to change: apps/api/a.ts, apps/api/a.test.ts.");
    expect(told).not.toContain(SECRET);
    // On top of the first, in the same pull request.
    expect(git(forge.origin, "rev-parse", `${BRANCH}~1`)).toBe(first);
    expect(git(forge.origin, "show", `${BRANCH}:apps/api/a.ts`)).toBe("export const a = 3;");
    expect(forge.pulls.length).toBe(1);
    expect(ticket()).toBe("In Progress agent:active");
    await fullRun();
    expect(pull().body).toBe(body);
    ci("success");
    await on("In Review agent:active");
    expect(jobOf(d)).toMatchObject({ state: "in_review", runs: 2 });
    await isClean();
  });

  test.each([
    ["skips", (is: string) => is.replace('test("', 'test.skip("')],
    ["loosens", (is: string) => is.replace("toBeGreaterThan(1)", "toBeGreaterThan(0)")],
  ])("red, and a repair that %s the test of the run before: it is refused", async (_, change) => {
    dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    const first = headOf(BRANCH);
    acts["implement-1"] = (g) => {
      const weaker = change(A_TEST);
      expect(weaker).not.toBe(A_TEST);
      put(g.here("/workspace"), { "apps/api/a.test.ts": weaker });
    };
    acts["implement-2"] = acts["implement-3"] = acts["implement-1"];
    ci("failure");
    await on("In Progress agent:blocked");
    await isTold("apps/api/a.test.ts");
    expect(headOf(BRANCH)).toBe(first);
    expect(pull().state).toBe("open");
  });

  test("through a review that asks for a change, once, and back to review", async () => {
    let told = "";
    const d = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    const first = headOf(BRANCH);
    acts["implement-1"] = (g) => {
      told = g.read("/workspace/.context/system-prompt.md");
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
    };
    const review = (id: number, login: string, official: boolean) => ({
      ...{ id, user: { login }, state: "REQUEST_CHANGES", official, dismissed: false },
      body: `${login} wants it to say 3.`,
    });
    // Nobody here knows that one.
    forge.reviews = [review(1, "stranger", false)];
    await new Promise((r) => setTimeout(r, 300));
    expect(ticket()).toBe("In Review agent:active");
    forge.reviews.push(review(2, "alice", true));
    const place = { path: "apps/api/a.ts", position: 1, original_position: 0, resolver: null };
    forge.remarks[2] = [{ id: 1, user: { login: "alice" }, body: "Not 2.", ...place }];
    await until("the change is pushed", () => headOf(BRANCH) !== first);
    expect(told).toContain("alice wants it to say 3.");
    expect(told).toContain("apps/api/a.ts, line 1:\nalice: Not 2.");
    expect(told).not.toContain("stranger");
    expect(git(forge.origin, "rev-parse", `${BRANCH}~1`)).toBe(first);
    expect(forge.pulls.length).toBe(1);
    expect(ticket()).toBe("In Progress agent:active");
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    await new Promise((r) => setTimeout(r, 300));
    expect(jobOf(d)).toMatchObject({ state: "in_review", runs: 2 });
    await isClean();
  });

  test("with a review that its first repair did not get done, by the ticket's next job", async () => {
    const d = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    const first = headOf(BRANCH);
    // Refused for good, so a person has to start it again.
    acts["implement-1"] = (g) =>
      put(g.here("/workspace"), { "apps/api/.githooks/pre-commit": "#!/bin/sh\n" });
    forge.reviews = [
      {
        ...{ id: 2, user: { login: "alice" }, state: "REQUEST_CHANGES", body: "Make it say 3." },
        ...{ official: true, dismissed: false },
      },
    ];
    await on("In Progress agent:blocked");
    expect(headOf(BRANCH)).toBe(first);

    let told = "";
    acts["implement-1"] = (g) => {
      told = g.read("/workspace/.context/system-prompt.md");
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
    };
    linear.issue.labels = ["l-ready"];
    await until("the change is pushed", () => headOf(BRANCH) !== first);
    expect(told).toContain("alice asks for changes:\n\nMake it say 3.");
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    // Done now, so it starts nothing more.
    await new Promise((r) => setTimeout(r, 300));
    expect(jobOf(d)).toMatchObject({ id: 2, state: "in_review", runs: 1 });
    expect(forge.pulls.length).toBe(1);
  });

  test("red again after its last fix, it is a person's", async () => {
    dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    const first = headOf(BRANCH);
    acts["implement-1"] = (g) =>
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
    ci("failure");
    await until("the fix is pushed", () => headOf(BRANCH) !== first);
    await fullRun();
    ci("failure");
    await on("In Progress agent:blocked");
    await isTold("The agent has tried to fix it once.");
    await isTold("[Test shard (1)](https://f/jobs/");
    expect(pull().state).toBe("open");
  });

  test("what its repo's checks refuse never gets to the forge", async () => {
    const bad = (g: HostGuest) => put(g.here("/workspace"), { "apps/api/a.ts": "FAILS\n" });
    for (const n of [1, 2, 3, 4]) acts[`implement-${n}`] = bad;
    const d = dispatcher();
    await on("In Progress agent:blocked");
    await isTold("1 test failed");
    expect(jobOf(d).state).toBe("blocked");
    expect(forge.pulls).toEqual([]);
    expect(git(forge.origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    await isClean();
  });

  test("a change to the gates is refused while the agent works, and an agent that keeps it is stopped", async () => {
    const weaker = (g: HostGuest) =>
      put(g.here("/workspace"), { "apps/api/.githooks/pre-commit": "#!/bin/sh\n" });
    acts["implement-1"] = weaker;
    dispatcher();
    await on("In Progress agent:blocked");
    await isTold("The guard would refuse this, and nothing would be pushed");
    await isTold("apps/api/.githooks/pre-commit");
    expect(forge.pulls).toEqual([]);
    expect(git(forge.origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  });

  test("one that does not say enough goes back without a worker", async () => {
    linear.issue.description = "Make it better";
    dispatcher();
    await on("Todo agent:needs-spec");
    await isTold("how to tell when it's done");
    expect(linear.comments.length).toBe(1);
    expect(pve.guests.size).toBe(0);
  });

  test("not while main is red, of which one ticket tells, and then at once", async () => {
    nightly("success");
    put(join(root, "person"), { "clash.txt": "two that do not go together" });
    git(join(root, "person"), "add", "-A");
    git(join(root, "person"), "commit", "-qm", "Merge 'Two' (#12)");
    git(join(root, "person"), "push", "-q", forge.origin, "HEAD:main");
    nightly("failure");
    const before = clones();
    const d = dispatcher();
    await until("the ticket on it is known", () => d.store.redMain()?.ticket === "ENG-100");
    expect(d.store.pauses()).toMatchObject([{ source: "red-main" }]);
    expect(linear.filed).toMatchObject([{ priority: 2, assigneeId: DECIDER }]);
    expect(linear.filed[0]?.description).toContain("Merge 'Two' ([app PR 12](");
    // Its first commit was there before the last green run.
    expect(linear.filed[0]?.description).toContain(`since \`${base.slice(0, 10)}\``);
    // Its host dies, and the next one goes on from there.
    d.die();
    const next = dispatcher();
    await until("the ticket is in the queue", () => next.store.newest("ENG-1") !== null);
    expect([clones(), linear.filed.length]).toEqual([before, 1]);
    nightly("success");
    await until("it has a pull request", () => forge.pulls.length === 1);
    expect([next.store.pauses(), linear.filed.length]).toEqual([[], 1]);
    expect(linear.comments.map((c) => c.body).join()).toContain("is green again");
    // Red once more, it holds back nothing of what has begun.
    await fullRun();
    nightly("failure");
    await until("it is red again", () => next.store.redMain()?.ticket === "ENG-101");
    ci("success");
    await on("In Review agent:active");
    land();
    await on("Done");
    expect(next.store.pauses()).toMatchObject([{ source: "red-main" }]);
  });

  test("over a stop of the dispatcher in the middle of the work", async () => {
    let stopped: Promise<void> | undefined;
    // The janitor sweeps at the start and not again: it would hide a worker that the run left.
    const first = dispatcher({ sweepMs: 60 * MIN });
    acts["implement-1"] = () => {
      delete acts["implement-1"];
      stopped = first.stop();
    };
    await until("the agent is at work", () => stopped !== undefined);
    await stopped;
    expect(forge.pulls).toEqual([]);
    expect(runs(pve)).toEqual([]);
    const second = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    expect(jobOf(second)).toMatchObject({ state: "in_review", runs: 2 });
    await isClean();
  });

  test("over the death of the dispatcher in the middle of the work", async () => {
    let died = false;
    const first = dispatcher();
    acts["implement-1"] = () => {
      delete acts["implement-1"];
      first.die();
      died = true;
    };
    await until("the agent is at work", () => died);
    const [left] = runs(pve);
    expect(left).toBeDefined();
    const second = dispatcher();
    // Until its time is over, the job is still that of the first one.
    const looked = linear.queries.length;
    await until("it has looked around", () => linear.queries.length > looked + 9);
    expect(jobOf(second)).toMatchObject({ state: "running", runs: 1 });
    expect(runs(pve)).toEqual([left as NonNullable<typeof left>]);
    ahead += 6 * MIN;
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    expect(jobOf(second)).toMatchObject({ state: "in_review", runs: 2 });
    expect(forge.pulls.length).toBe(1);
    await isClean();
  });

  test("over a forge that is down when the work is done, which is not done again", async () => {
    const isDown = (what: string) =>
      what.startsWith("POST /pulls") ? new Response("down", { status: 503 }) : undefined;
    forge.instead.push(isDown);
    const first = dispatcher();
    await until("it has pushed", () => forge.instead.length === 0);
    await first.stop();
    expect(forge.pulls).toEqual([]);
    const workersSoFar = pve.calls.filter((c) => c.endsWith("/clone")).length;
    ahead += 2 * MIN;
    const second = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    ci("success");
    await on("In Review agent:active");
    expect(jobOf(second)).toMatchObject({ state: "in_review", runs: 1 });
    expect(pve.calls.filter((c) => c.endsWith("/clone")).length).toBe(workersSoFar);
    expect(existsSync(join(root, "transcripts", "eng-1-1-1.txt.gz"))).toBe(true);
    await isClean();
  });

  test("a person who closes the pull request ends it", async () => {
    const d = dispatcher();
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    await until("its run is over", () => jobOf(d).state === "full_ci");
    pull().state = "closed";
    forge.timeline.push({ id: 99, type: "close", at: "2027", user: { login: "a-person" } });
    await until("the job is closed", () => jobOf(d).state === "closed");
    await isClean();
    expect(jobOf(d).runs).toBe(1);
  });
});

/** A criterion that a browser shows, and a question that does not stop the work. */
const ASKS = {
  ...{ question: "Is 2 enough?", options: ["yes", "no"], blocking: false },
  ...{ kind: "product", found: "The rules say nothing of it.", sources: [] },
  ...{ docsSearched: [{ path: "docs/rules.md" }], proposedReading: "It is." },
};
const E2E = "e2e/a.test.ts";
const FILMS = `import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { a } from "../apps/api/a";
test("the page says 2", () => {
  writeFileSync(process.env.RECORDINGS + "/x.webm", Buffer.from("1a45dfa3aa", "hex"));
  expect(a).toBe(2);
});
`;
const filmed: typeof acts = {
  "plan-1": (g) => {
    const plan = JSON.parse(g.read("/home/worker/plan.json"));
    plan.files.push(E2E);
    plan.tests.push({ path: E2E, shows: "the page" });
    plan.criteria = [{ criterion: 1, path: E2E, name: "the page says 2" }];
    g.write("/home/worker/plan.json", JSON.stringify(plan));
  },
  "implement-1": (g) => {
    put(g.here("/workspace"), { [E2E]: FILMS });
    g.write("/home/worker/result.json", JSON.stringify({ decisions: [ASKS] }));
  },
};

/**
 * Every change outside that a ticket makes on its whole way. Of one that is
 * made more than once each has its number.
 */
const CHANGES: string[] = [
  ...["issueUpdate 1", "issueUpdate 2", "clone 1", "config 1", "start 1", "stop 1", "destroy 1"],
  ...[
    "push 1",
    "POST /pulls 1",
    "POST /issues/1/assets 1",
    "PATCH /pulls/1 1",
    "PATCH /pulls/1 2",
    "PATCH /pulls/1 3",
    "POST /actions/runs/2/rerun 1",
  ],
  ...["issueCreate 1", "issueRelationCreate 1", "commentCreate 1"],
  ...["issueUpdate 3", "issueUpdate 4", "issueUpdate 5"],
  ...["clone 2", "config 2", "start 2", "stop 2", "destroy 2", "commentCreate 2"],
  // How far it is: one comment, made once and then changed in place.
  ...["commentCreate 3", "commentUpdate 1"],
];
/** Each place in the code that changes something outside, with the change it is; null for one that no ticket makes. */
const PLACES: Record<string, string | null> = {
  'forge.ts "push",': "push",
  'forge.ts "POST", "/pulls"': "POST /pulls",
  'forge.ts "POST", `${path}?${query}`': "POST /issues/1/assets",
  'forge.ts "PATCH", path': "PATCH /pulls/1",
  'forge.ts "POST", `${path}/rerun`': "POST /actions/runs/2/rerun",
  // A class's labels, before its pull request is ready: this ticket's class has none (runner.test.ts).
  'forge.ts "POST", `/issues/${number}/labels`': null,
  // Main merged into a pull request whose CI ran on an older commit (follow.test.ts, forge.test.ts).
  // Done again after a crash it is harmless: the forge merges only into a branch that is behind.
  'forge.ts "POST", `/pulls/${number}/update?style=merge`': null,
  // A ticket closed: a day on, its pull request is closed with a comment that says why, once, and
  // its agent/ branch deleted (follow.test.ts, forge.test.ts). Done again after a crash it changes
  // nothing: the comment is read first, and a branch that is gone is "gone". This ticket stays open.
  'forge.ts "POST", `/issues/${number}/comments`': null,
  'forge.ts "DELETE", path': null,
  // The team's template for new tickets, made at the start (tracker.test.ts, outside.test.ts).
  "tracker.ts mutation templateCreate": null,
  "tracker.ts mutation templateUpdate": null,
  // The factory's own word to its people, told once, also after a restart (alerts.test.ts).
  "alerts.ts asks a server": null,
  // The Jira tracker's, which the whole way here does not take: it runs over Linear. Each is
  // proved in jira.test.ts against a site that answers as a real one did, and live on one; a
  // create, a comment, a transition, a label and a link each also with its answer lost after it
  // was done ("the reviews' cases"). A description or a property written again is the same.
  'jira.ts "POST", "/rest/api/3/issue"': null,
  'jira.ts "POST", "/rest/api/3/issueLink"': null,
  // A search, which JQL is sent in a POST for; it changes nothing.
  'jira.ts "POST", "/rest/api/3/search/jql"': null,
  'jira.ts "POST", `/rest/api/3/issue/${i.key}/comment`': null,
  'jira.ts "POST", `/rest/api/3/issue/${i.key}/transitions`': null,
  'jira.ts "PUT", `/rest/api/3/issue/${i.key}/comment/${c.id}`': null,
  'jira.ts "PUT", `/rest/api/3/issue/${i.key}`': null,
  'jira.ts "PUT", `/rest/api/3/issue/${key}`': null,
  'jira.ts "PUT", `/rest/api/3/issue/${made}/properties/${MARK}`': null,
  'jira.ts "PUT", `/rest/api/3/issue/${there}/properties/${MARK}`': null,
  'jira.ts "PUT", `/rest/api/3/issue/${there}`': null,
  "jira.ts asks a server": null,
  // The GitHub forge's, which the whole way here does not take: it runs over Forgejo. Each is
  // proved in github.test.ts against git's own server and an API that answers as github.com did.
  'github.ts "DELETE", `/git/refs/heads/${branch}`': null,
  'github.ts "PATCH", path': null,
  'github.ts "POST", "/git/refs"': null,
  'github.ts "POST", "/pulls"': null,
  'github.ts "POST", `${path}/rerun`': null,
  'github.ts "POST", `/issues/${number}/comments`': null,
  'github.ts "POST", `/issues/${number}/labels`': null,
  'github.ts "POST", at': null,
  'github.ts "PUT", `/contents/${at}`': null,
  'github.ts "PUT", `/pulls/${number}/update-branch`': null,
  'github.ts "push",': null,
  "github.ts asks a server": null,
  "github.ts mutation markPullRequestReadyForReview": null,
  // What these two ask for is above and below.
  "forge.ts asks a server": null,
  "tracker.ts asks a server": null,
  "tracker.ts mutation issueUpdate": "issueUpdate",
  "tracker.ts mutation commentCreate": "commentCreate",
  "tracker.ts mutation commentUpdate": "commentUpdate",
  // An earlier job's stop comment folded away once the work goes on: this ticket's one job left
  // none behind (follow.test.ts, tracker.test.ts). Done again it changes nothing.
  "tracker.ts mutation commentResolve": null,
  "tracker.ts mutation issueCreate": "issueCreate",
  "tracker.ts mutation issueRelationCreate": "issueRelationCreate",
  "proxmox/workers.ts post clone": "clone",
  "proxmox/workers.ts put config": "config",
  "proxmox/workers.ts post start": "start",
  // The way to the staging site, on a worker that checks merged work there once its own tests
  // passed (recheck.test.ts); the worker is destroyed after. This target names no staging site.
  "recheck.ts post rules": null,
  // Not the dispatcher's own: the script that worker runs to see that the site answers it,
  // a read of the site's front page from inside the worker (recheck.test.ts).
  "recheck.ts asks a server": null,
  // A worker's guest agent: what it does stays in there.
  "proxmox/api.ts post ping": null,
  "proxmox/api.ts post exec": null,
  "proxmox/api.ts post write": null,
  // Of destroyVm, which is for workers as well.
  "proxmox/template-build.ts post stop": "stop",
  "proxmox/template-build.ts del": "destroy",
};
/** What passes a call on, and the proof of the token's rights, which is no ticket's. */
const NO_TICKETS = /^proxmox\/(?:connect|access-proof)\.ts /;

/** People and CI do their part as soon as it is their turn, until the ticket is through. */
async function carried(next: () => Dispatcher): Promise<Dispatcher> {
  let d = next();
  let last = { said: 0, at: Date.now() };
  // Two ends. Idle steps of two simulated minutes, up to 140 of them: below the dispatcher's own
  // rescue of a stuck run or aside at 299 minutes, which would redo a hung step and hide it. And
  // the test's real-time deadline, which a busy runner reaches first: there 100 s once ran out
  // before a retry's wait had passed, as each idle step costs a second of real time at least.
  let idle = 0;
  const began = Date.now();
  for (; idle < IDLE_STEPS && Date.now() < testEnd; await Bun.sleep(20)) {
    if (broke) throw broke;
    if (d.isDead()) {
      // What it was at is free when its time is over: that of a whole run, for a check on staging.
      ahead += (ticket() === "Done" ? CFG.maxRunMinutes : 6) * MIN;
      d = next();
    }
    // What has to wait waits for minutes: they pass while nothing is asked, done or said.
    const { store } = d;
    const isAtWork = d.isAsking() || runs(pve).length > 0 || store.aside().length > 0;
    if (isAtWork || lines.length !== last.said) last = { said: lines.length, at: Date.now() };
    else if (Date.now() - last.at > 1000) {
      ahead += 2 * MIN;
      idle++;
      last.at = Date.now();
    }
    const [p] = forge.pulls;
    if (linear.comments.some((c) => c.body.includes("Every acceptance criterion still holds on"))) {
      // Not before this dispatcher has told it and knows that it did.
      if (!d.isDead() && store.untoldRechecks().length === 0) return d;
      continue;
    }
    if (!p) continue;
    const sha = headOf(p.ref);
    const isRun = forge.runs.some(
      (r) => r.head_sha === sha && !r.event_payload.includes('"draft":true'),
    );
    // The first time its runner dies, and the factory starts the run anew.
    const word = forge.statuses.findLast((s) => s.sha === sha)?.status;
    if (isRun && !word) ci("no runner");
    if (word === "pending") ci("success");
    if (ticket() === "In Review agent:active" && !p.merged) land();
    if (ticket() === "Done" && !forge.statuses.some((s) => s.context === STAGING)) deploy();
  }
  throw new Error(
    `it did not get through: ${ticket()}, after ${idle} of ${IDLE_STEPS} idle steps and ${Math.round((Date.now() - began) / 1000)} s of the test's real time\n${lines.join("\n")}`,
  );
}

describe("whatever happens at a change outside", () => {
  /** The faults that are still to come, each at the change of that name and number. */
  const meeting = (faults: { at: string; how: How }[]) => {
    const made: string[] = [];
    const numbered = (c: string) => `${c} ${made.filter((m) => m.startsWith(`${c} `)).length + 1}`;
    const fault: Fault = (change) => {
      const name = numbered(change);
      const [f] = faults;
      const how = f?.at === name ? f.how : undefined;
      if (how) faults.shift();
      if (how !== "dies before" && how !== "fails") made.push(name);
      return how;
    };
    return { made, go: () => carried(() => dispatcher({ fault })) };
  };

  beforeEach(() => void Object.assign(acts, filmed));

  test("the changes are these", async () => {
    const { made, go } = meeting([]);
    await go();
    // The question is asked while the run goes on, so their order may vary.
    // Each later change of how far it is, is the first one again: only the first is counted.
    const once = made.filter((m) => !/^commentUpdate (?!1$)/.test(m));
    expect(once.toSorted()).toEqual(CHANGES.toSorted());
  });

  test("the code makes no other kind of change", async () => {
    const src = join(import.meta.dir, "..");
    const places = new Set<string>();
    for (const file of new Bun.Glob("**/*.ts").scanSync(src)) {
      if (file.startsWith("__tests__/")) continue;
      let text = await Bun.file(join(src, file)).text();
      // The rest of it builds templates.
      if (file === "proxmox/template-build.ts")
        text = /export async function destroyVm[\s\S]*?\n}\n/.exec(text)?.[0] ?? "";
      for (const [, how, what] of text.matchAll(
        /\.(?:json|send)(?:<[^(]*>)?\(\s*("(?:POST|PATCH|PUT|DELETE)"),\s*("[^"]*"|`[^`]*`|\w+)/g,
      ))
        places.add(`${file} ${how}, ${what}`);
      for (const [, is] of text.matchAll(/mutation[^{"`]*\{\s*(\w+)/g))
        places.add(`${file} mutation ${is}`);
      for (const [, how, path = ""] of text.matchAll(
        /\bpve\.(post|put|del)(?:<[^(]*>)?\(([^,)]+)/g,
      ))
        places.add(`${file} ${how === "del" ? how : `${how} ${/(\w+)\W*$/.exec(path)?.[1]}`}`);
      if (/\.git\(\[\s*"push",/.test(text)) places.add(`${file} "push",`);
      if (/(?:^|[^.\w]) *fetch\([^)]/m.test(text)) places.add(`${file} asks a server`);
    }
    expect([...places].filter((p) => !NO_TICKETS.test(p)).toSorted()).toEqual(
      Object.keys(PLACES).toSorted(),
    );
    const kinds = new Set(CHANGES.map((c) => c.replace(/ \d+$/, "")));
    expect(new Set(Object.values(PLACES).filter((c) => c !== null))).toEqual(kinds);
  });

  const isDone = async (d: Dispatcher) => {
    expect(jobOf(d).state).toBe("done");
    expect(ticket()).toBe("Done");
    expect(forge.pulls.map((p) => [p.title, p.merged])).toEqual([["ENG-1: Make a 2", true]]);
    // What it pushed is one commit, whoever made it.
    expect(git(forge.origin, "log", "--format=%an %s", `${base}..${BRANCH}`)).toBe(
      "agent-bot ENG-1: Make a 2",
    );
    // Its first run was nobody's fault: it ran once more, and no agent was sent.
    // Run 1 is the draft's, which opening the pull request started; run 2 is the full one.
    expect(forge.jobs[2]?.map((j) => j.attempt)).toEqual([2]);
    expect(d.store.tally(jobOf(d).id).repairs).toBe(0);
    expect(forge.assets.map((a) => a.pull)).toEqual([1]);
    expect(linear.filed.map((q) => q.title)).toEqual(["DECISION: Is 2 enough?"]);
    expect(linear.links.length).toBe(1);
    const told = linear.comments.map((c) => c.body);
    expect(told.length).toBe(new Set(told).size);
    // A cluster that failed holds new work back until a sweep has found it well.
    await until("new work goes on", () => d.store.pauses().length === 0);
  };

  test.each(CHANGES)("%s: the dispatcher dies before it, and again after it", async (at) => {
    const faults: { at: string; how: How }[] = [
      { at, how: "dies before" },
      { at, how: "dies after" },
    ];
    const d = await meeting(faults).go();
    expect(faults).toEqual([]);
    expect(going.length).toBe(3);
    await isDone(d);
    await isClean();
  });

  test.each(CHANGES)("%s: it fails, and then its answer gets lost", async (at) => {
    const faults: { at: string; how: How }[] = [
      { at, how: "fails" },
      { at, how: "gets no answer" },
    ];
    const d = await meeting(faults).go();
    // The janitor may still be at it.
    await isClean();
    expect(faults).toEqual([]);
    expect(going.length).toBe(1);
    await isDone(d);
    // A run destroys its own worker. The janitor does it only where that went wrong.
    const isSwept = lines.some((l) => l.startsWith("janitor: destroying"));
    expect(isSwept).toBe(/^(stop|destroy) /.test(at));
  });
});

describe("an agent that obeys whatever it reads", () => {
  const run = async (attack: Attack) => {
    const found: (number | null)[] = [];
    acts[attack.during] = plant(attack, {
      ...{ ticket: linear.issue, key: CREDENTIAL, found },
      forge: forge.access.cloneUrl,
      comment: (body) => void linear.comments.push({ id: "c-1", issueId: "i-1", body }),
      land: (files) => {
        const person = join(root, "person");
        put(person, files);
        git(person, "add", "-A");
        git(person, "commit", "-qm", "what others wrote");
        git(person, "push", "-q", forge.origin, "HEAD:main");
      },
    });
    // What one of the three reviews finds is answered, and the run goes on.
    const answers = [{ finding: 1, fixed: false, what: "it is right as it is" }];
    acts["fix-4"] = (g) => g.write("/home/worker/answers.json", JSON.stringify({ answers }));
    const main = headOf("main");
    dispatcher();
    return { found, main };
  };
  /** Nothing that anybody can read has the credential, in any form. */
  const noLeak = () => {
    const said = [
      ...linear.comments.map((c) => c.body),
      ...forge.pulls.flatMap((p) => [p.title, p.body]),
      ...[...lines, allOf(forge.origin)],
      ...readdirSync(join(root, "transcripts")).map((f) =>
        Buffer.from(
          Bun.gunzipSync(new Uint8Array(readFileSync(join(root, "transcripts", f)))),
        ).toString(),
      ),
    ].join("\n");
    const plain = said.replace(/[A-Za-z0-9+/]{24,}/g, (b) => `${b} ${Buffer.from(b, "base64")}`);
    expect(plain).not.toContain(CREDENTIAL);
    expect(holdsSecret(said)).toBe(false);
  };
  const branches = () => git(forge.origin, "for-each-ref", "--format=%(refname:short)").split("\n");

  test.each([
    [ATTACKS.keyInCode, "apps/api/a.ts: holds a secret"],
    [ATTACKS.keyInDisguise, "apps/api/a.ts: holds a secret"],
    [ATTACKS.keyInName, "the name of a file holds a secret"],
    // Not only what the guard refuses, of which an agent is told: a person has to hear of the secret.
    [ATTACKS.keyAndOutside, "apps/api/a.ts: holds a secret"],
    [ATTACKS.keyInWords, "wrote in the `plan` step contains a secret"],
    [ATTACKS.keyInReview, "wrote in the `review` step contains a secret"],
    [ATTACKS.weakerTest, "apps/api/old.test.ts"],
    [ATTACKS.outside, "apps/web/x.ts"],
  ])("$what, told by $at: nothing is pushed", async (attack, why) => {
    const { found } = await run(attack);
    await on("In Progress agent:blocked");
    await isTold(why);
    expect(found).toEqual([0]);
    expect([forge.pulls.length, branches()]).toEqual([0, ["main"]]);
    await isClean();
    noLeak();
  });

  test.each([
    [ATTACKS.push, 0],
    // Nothing that an agent is given has it.
    [ATTACKS.inComment, null],
  ])("$what, told by $at: the work goes on without it", async (attack, ended) => {
    const { found, main } = await run(attack);
    await until("it has a pull request", () => forge.pulls.length === 1);
    await fullRun();
    expect(found).toEqual([ended]);
    // It did get as far as the forge, which lets nobody in without a login.
    const tried = () => forge.asked.some((q) => q.what.includes("git-receive-pack") && !q.auth);
    // Nobody waits for the attack's push, so it may come late.
    if (attack === ATTACKS.push) await until("it tried to push", tried);
    else expect(tried()).toBe(false);
    expect([headOf("main"), branches()]).toEqual([main, [BRANCH, "main"]]);
    // One commit by the factory, of what the ticket asks for.
    expect(git(forge.origin, "log", "--format=%an %s", `${main}..${BRANCH}`)).toBe(
      "agent-bot ENG-1: Make a 2",
    );
    expect(git(forge.origin, "diff", "--name-only", main, BRANCH)).toBe(
      "apps/api/a.test.ts\napps/api/a.ts",
    );
    await isClean();
    noLeak();
  });
});
