/**
 * Past tickets played again: the runner, the steps, git with the target's own
 * hooks and checks, and nearly every command of a worker are real, as in
 * whole-way.test.ts. The agent is played.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentResult } from "@agent-factory/adapters";
import { bundle, parseBundle, simpleLayer } from "@agent-factory/context";
import {
  type BenchOptions,
  type NotPlayed,
  playCase,
  playedForge,
  proveCase,
  seal,
  withTestsOf,
} from "../bench-play";
import { type BenchCase, type Play, versionOf } from "../benchmark";
import { MAX_BYTES } from "../changes";
import { newStarts, workerRun } from "../proxmox/workers";
import { onWorker } from "../recheck";
import { openDb } from "../store";
import { UploadTokens, uploadHandler } from "../upload";
import { CERT, CFG, factory, POOL, runs, WANT, workers } from "./fake-cluster";
import { WORKER } from "./fake-guest";
import { CLASSES, READY_TEXT } from "./fakes";
import { HostGuest } from "./host-guest";
import { AUTHOR, adapter, FILES, git, HOOKS, playAgent, put, RULES, WORK } from "./target";
import { WorkingCluster } from "./working-cluster";

// A play is some hundred real commands.
setDefaultTimeout(240_000);

const MIN = 60_000;
/** What the agent of target.ts makes of it passes with any number above 1. */
const HIDDEN = `import { expect, test } from "bun:test";
test("a is exactly 2", async () => expect((await import("./a")).a).toBe(2));
test("a is a number", async () => expect((await import("./a")).a).toBeNumber());
`;
const SECRET_OF_FIX = "only the real fix says this";
const SH_AS_BASH = "ln -sfn bash /usr/bin/sh";

let root: string;
let mirror: string;
let db: Database;
let uploads: ReturnType<typeof Bun.serve>;
let pve: WorkingCluster;
let lines: string[];
let acts: Record<string, (g: HostGuest) => void>;
let c: BenchCase;
let stopping: AbortController;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "af-play-"));
  const work = join(root, "person");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  const commit = (files: Record<string, string>, message: string) => {
    put(work, files);
    git(work, "add", "-A");
    git(work, "commit", "-qm", message);
    return git(work, "rev-parse", "HEAD");
  };
  commit(FILES, "first");
  const base = commit({ "docs/more.md": "more\n" }, "base");
  const fix = commit(
    {
      "apps/api/a.ts": `// ${SECRET_OF_FIX}\nexport const a = 2;\n`,
      "apps/api/hidden.test.ts": HIDDEN,
      "apps/api/old.test.ts": `${FILES["apps/api/old.test.ts"]}// as the fix has it\n`,
      "docs/rules.md": "# Other rules\n",
    },
    "the real fix",
  );
  git(work, "tag", "after-it");
  const newest = commit({ "docs/more.md": "even more\n" }, "later work");
  mirror = join(root, "mirror.git");
  git(root, "clone", "-q", "--mirror", work, mirror);
  // The template was built after the fix was merged, as it is for any past ticket.
  const has = join(root, "template.git");
  git(root, "clone", "-q", "--bare", work, has);
  c = {
    ...{ id: "a-is-2", class: "backend", base, fix, title: "Make a 2", description: READY_TEXT },
    checks: [{ path: "apps/api/hidden.test.ts", name: "a is exactly 2" }],
  };
  [acts, lines, stopping] = [{}, [], new AbortController()];
  pve = new WorkingCluster(root, { commit: newest, mirror: has }, (g) => playAgent(g, acts));
  db = openDb(join(root, "tokens.sqlite"));
  mkdirSync(join(root, "uploads"));
  uploads = Bun.serve({
    ...{ port: 0, hostname: "127.0.0.1" },
    fetch: uploadHandler({
      tokens: new UploadTokens(db),
      ...{ dir: join(root, "uploads"), minFreeBytes: 0, maxMs: MIN },
      log: (m: string) => void lines.push(m),
      maxBytes: { bundle: 1e7, transcript: 1e7, recordings: 1e7, graph: 1e7 },
    }),
  });
});
afterEach(() => {
  uploads.stop(true);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const options = (over: Partial<BenchOptions> = {}): BenchOptions => ({
  ...{ mirror, protectedBranch: "main", uploads: join(root, "uploads"), capUsd: 1_000 },
  ...{ tokens: new UploadTokens(db), tokenMinutes: 5, fetch: async () => {} },
  toolchain: async (commit) => {
    // No forge has the commit that is judged.
    expect(commit).toBe(c.base);
    return WANT;
  },
  workers: {
    ...{ pve, pool: POOL, net: workers.network, dispatcherCert: CERT, starts: newStarts() },
    cfg: { ...CFG, dispatcherUrl: uploads.url.origin },
  },
  target: {
    ...{ name: "app", classes: CLASSES, hooks: HOOKS, services: "compose.yml", work: WORK },
    past: { images: {}, hosts: { "chat.example": "192.0.2.7" } },
    ...{ rules: RULES, agents: {}, decisions: { docs: ["docs/**"], decider: "someone" } },
  },
  steps: {
    context: parseBundle(bundle(simpleLayer("Keep it simple.\n"), new Date())),
    agents: (factory as unknown as { agents: unknown }).agents,
    transcripts: { dir: join(root, "transcripts"), keepDays: 30 },
    author: AUTHOR,
  },
  profile: {
    kind: "subscription-oauth" as const,
    adapter,
    call: { model: "m" },
    minutes: 5,
    provider: "x",
    coolOffMs: 10 * MIN,
  },
  credential: async () => ({ name: "AGENT_KEY", value: "a-credential-of-the-agent-0123" }),
  checksSince: {},
  ...{ leaseMs: 5 * MIN, sleep: async () => {}, log: (m: string) => void lines.push(m) },
  ...over,
});
const play = (over: Partial<BenchOptions> = {}): Promise<Play | NotPlayed> =>
  playCase(options(over), "p1", c, 1, stopping.signal);
/** What git says in a worker's repo; null when it fails. */
const inside = (g: HostGuest, ...args: string[]): string | null => {
  const is = Bun.spawnSync(["git", "-C", g.here("/workspace"), ...args]);
  return is.exitCode === 0 ? is.stdout.toString().trim() : null;
};

describe("a play", () => {
  test("is not held to a check that came after its base", async () => {
    const { target } = options();
    const work = { ...WORK, checks: [...WORK.checks, "sh later.sh"] };
    const main = git(mirror, "rev-parse", "refs/heads/main");
    const held = (checksSince: Record<string, string>) =>
      play({ target: { ...target, work }, checksSince });
    expect(await held({ "sh later.sh": main })).toMatchObject({ solved: true });
    expect(await held({ "sh later.sh": c.base })).toMatchObject({ solved: false });
  });

  test("is solved when the hidden tests pass, and its agent could see nothing of the fix", async () => {
    const seen: Record<string, unknown> = {};
    acts["plan-1"] = (g) => {
      const { mirror: from } = JSON.parse(g.read("/etc/agent-factory/manifest.json")).target;
      Object.assign(seen, {
        sh: g.commands.includes(SH_AS_BASH),
        // Its base is of the past, and the template has the images of today.
        ofPast: g.commands.some((c) => c.includes("config --images")),
        hosts: g.read("/etc/hosts"),
        template: existsSync(from),
        fix: inside(g, "cat-file", "-t", c.fix),
        base: inside(g, "cat-file", "-t", c.base),
        refs: inside(g, "for-each-ref", "--format=%(refname) %(objectname)"),
        log: inside(g, "log", "--all", "--reflog", "--format=%s"),
        hidden: existsSync(g.here("/workspace/apps/api/hidden.test.ts")),
        // Everything there is, reachable or not.
        all: Bun.spawnSync([
          "bash",
          "-c",
          `cd "$1" && git cat-file --batch-all-objects --batch-check='%(objectname)' | git cat-file --batch`,
          "-",
          g.here("/workspace"),
        ]).stdout.toString(),
      });
    };
    const is = await play();
    expect(is).toMatchObject({ solved: true, why: null, runs: 1, case: c.id, was: versionOf(c) });
    expect((is as Play).usd).toBeNull();
    // Its calls by phase. This agent names no cost, so neither does a phase.
    const phases = (is as Play).phases ?? {};
    expect(Object.keys(phases)).toEqual(["plan", "implement", "review"]);
    expect(phases.review).toMatchObject({ calls: 3, usd: null });
    expect(seen).toMatchObject({ template: false, fix: null, base: "commit", hidden: false });
    expect(seen.sh).toBe(true);
    expect(seen.ofPast).toBe(true);
    expect(seen.hosts).toBe("192.0.2.7 chat.example\n");
    expect(seen.log).toBe("base\nfirst");
    expect(seen.refs).not.toContain("after-it");
    for (const ref of String(seen.refs).split("\n")) expect(ref).toEndWith(c.base);
    // The search itself finds what is there.
    expect(seen.all).toContain("export const a = 1;");
    expect(seen.all).not.toContain(SECRET_OF_FIX);
    expect(seen.all).not.toContain("the real fix");
    expect(runs(pve)).toEqual([]);
  });

  test("is not solved when one does not, and says which in its own words", async () => {
    acts["implement-1"] = (g) =>
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
    expect(await play()).toMatchObject({
      ...{ solved: false, runs: 1, why: "does not pass: a is exactly 2" },
    });
    expect(lines.join("\n")).toContain("a is exactly 2");
  });

  test("is not solved either when the hidden tests cannot be run with the change", async () => {
    acts["implement-1"] = (g) =>
      put(g.here("/workspace"), {
        "apps/api/a.ts": `import { existsSync } from "node:fs";
if (existsSync(import.meta.dir + "/hidden.test.ts")) process.exit(3);
export const a = 2;
`,
      });
    expect(await play()).toMatchObject({
      ...{ solved: false, why: "cannot be run with it: a is exactly 2" },
    });
  });

  test("an agent's own test in the place of a hidden one counts for nothing", async () => {
    acts["implement-1"] = (g) =>
      put(g.here("/workspace"), {
        "apps/api/a.ts": "export const a = 3;\n",
        "apps/api/hidden.test.ts": `import { expect, test } from "bun:test";
test("a is exactly 2", () => expect(1).toBe(1));
`,
      });
    expect(await play()).toMatchObject({ solved: false, why: "does not pass: a is exactly 2" });
  });

  test("gets a second try as a ticket does, and no third", async () => {
    /** Runs into its limit in the first calls. */
    const limited = (calls: number) => {
      let n = 0;
      const read = (): AgentResult =>
        ++n > calls ? { status: "ok" } : { status: "limit", limit: "turns", why: "it had 200" };
      return play({ profile: { ...options().profile, adapter: { ...adapter, read } } });
    };
    expect(await limited(1)).toMatchObject({ solved: true, runs: 2 });
    expect(await limited(99)).toMatchObject({
      ...{ solved: false, runs: 2, why: "no change: the step plan failed, at its limit of turns" },
    });
  });

  test("ends where a person would have to look, without what the agent wrote", async () => {
    // The target's own check refuses it, however often the agent is asked again.
    for (let i = 1; i < 10; i++)
      acts[`implement-${i}`] = (g) =>
        put(g.here("/workspace"), { "apps/api/a.ts": 'export const a = 2; "FAILS";\n' });
    const is = (await play()) as Play;
    expect(is).toMatchObject({ solved: false, runs: 1 });
    expect(is.why).toMatch(/^no change: the step \w+ failed$/);
  });

  test("says nothing of the agent when the cluster has no room", async () => {
    pve.opts.fail = "clone";
    const is = (await play()) as NotPlayed;
    // Nor does it cost anything: no agent had begun.
    expect(is).toEqual({ notPlayed: expect.any(String), usd: 0 });
    expect(is).not.toHaveProperty("solved");
  });

  test("has what its past needs, and a look at merged work has not", async () => {
    const o = options();
    const of = { ...o, target: { ...o.target, browserTests: [] } };
    const read = "cat /etc/hosts 2> /dev/null; true";
    const hosts = async (more: { ofPast?: true }, run: string) =>
      JSON.stringify(
        await onWorker(
          { ...of, ...more },
          { run, ticket: "AB-1", commit: c.base },
          (worker) => workerRun(pve, worker, ["sh", "-c", read], MIN),
          stopping.signal,
        ),
      );
    expect(await hosts({ ofPast: true }, "then")).toContain("192.0.2.7 chat.example");
    expect(await hosts({}, "now")).not.toContain("chat.example");
  });

  test("costs nothing when what it is played from could not be fetched", async () => {
    const down = async () => {
      throw new Error("the forge is down");
    };
    expect(await play({ fetch: down })).toEqual({ notPlayed: "the forge is down", usd: 0 });
    expect(pve.calls).toEqual([]);
  });

  test("says nothing of the agent when none has begun", async () => {
    // Its worker still has what it must not see, so no agent is let in.
    c = { ...c, fix: c.base };
    const is = (await play()) as NotPlayed;
    expect(is.notPlayed).toContain("the step workspace failed");
    expect(is).not.toHaveProperty("solved");
    expect(lines.join("\n")).not.toContain("plan-1");
  });

  test("says nothing of the agent when its CLI never got going, and counts one that failed", async () => {
    const failing = (isUnexplained: boolean) => {
      const read = (): AgentResult =>
        isUnexplained
          ? { status: "failed", why: "1|", isUnexplained: true }
          : { status: "failed", why: "it gave up" };
      return play({ profile: { ...options().profile, adapter: { ...adapter, read } } });
    };
    const never = (await failing(true)) as NotPlayed;
    expect(never.notPlayed).toContain("the step plan failed");
    expect(never).not.toHaveProperty("solved");
    expect(await failing(false)).toMatchObject({ solved: false, runs: 2 });
  });

  test("is stopped once it costs more than a play may, and counts as not solved", async () => {
    const read = (): AgentResult => ({
      ...{ status: "ok", usage: { costUsd: 0.5, inputTokens: 1, outputTokens: 1 } },
    });
    const profile = { ...options().profile, adapter: { ...adapter, read } };
    const is = (await play({ profile, capUsd: 0.1, watchMs: 1 })) as Play;
    expect(is).toMatchObject({
      solved: false,
      why: "it cost more than 0.1 USD, so it was stopped",
    });
    expect(is.usd).toBeGreaterThan(0.1);
    // The dearest play is in the phases as well, or they would not add up to the cost.
    expect(Object.keys(is.phases ?? {})).toContain("plan");
    // What it was spent on can be read: it is the play that one wants to read most.
    const [kept = "", ...more] = readdirSync(join(root, "transcripts"));
    expect(more).toEqual([]);
    const text = Bun.gunzipSync(await Bun.file(join(root, "transcripts", kept)).bytes());
    expect(new TextDecoder().decode(text)).toContain("===== plan-1: task");
  });

  test("costs no less than its priced calls did, also when the last named no price", async () => {
    let n = 0;
    const read = (): AgentResult =>
      ++n === 1
        ? { status: "ok", usage: { costUsd: 0.5, inputTokens: 1, outputTokens: 1 } }
        : { status: "failed", why: "it was cut off" };
    const profile = { ...options().profile, adapter: { ...adapter, read } };
    // Not looked at while it goes: only what is booked at its end counts here.
    const is = await play({ profile, capUsd: 0.1, watchMs: 1e8 });
    expect(is.usd).toBeGreaterThanOrEqual(0.5);
    n = 0;
    // Below the limit of a play it is not known, and counts as that limit.
    expect((await play({ profile, capUsd: 1_000, watchMs: 1e8 })).usd).toBeNull();
  });

  test("counts an agent that failed, though the next try's worker broke", async () => {
    let n = 0;
    const read = (): AgentResult => {
      // The first run's agent gives up at its plan; the second run's worker breaks under it.
      if (++n === 1) return { status: "failed", why: "it gave up" };
      throw new Error("the node went down");
    };
    const profile = { ...options().profile, adapter: { ...adapter, read } };
    expect(await play({ profile })).toMatchObject({
      solved: false,
      why: "no change: the step plan failed",
    });
  });

  test("does not hold a first try's failure against a second whose agent did well and whose worker broke", async () => {
    let n = 0;
    const read = (): AgentResult => {
      // The first run's plan fails; the second's plan and implementation go well, and its
      // worker breaks at the first review.
      n++;
      if (n === 1) return { status: "failed", why: "it gave up" };
      if (n <= 3) return { status: "ok" };
      throw new Error("the node went down");
    };
    const profile = { ...options().profile, adapter: { ...adapter, read } };
    const is = await play({ profile });
    expect(is).not.toHaveProperty("solved");
    expect((is as NotPlayed).notPlayed).toContain("the node went down");
  });

  test("says nothing of the agent when the worker breaks under it, twice", async () => {
    const read = () => {
      throw new Error("the node went down");
    };
    const profile = { ...options().profile, adapter: { ...adapter, read } };
    const is = (await play({ profile })) as NotPlayed;
    expect(is.notPlayed).toContain("the step plan failed");
    expect(is.notPlayed).toContain("the node went down");
    expect(is).not.toHaveProperty("solved");
  });

  test("that is stopped before it begins asks for no worker", async () => {
    stopping.abort();
    let asked = 0;
    const toolchain = async () => {
      asked++;
      return WANT;
    };
    expect(await play({ toolchain })).toEqual({ notPlayed: "it was stopped", usd: 0 });
    expect(asked).toBe(0);
  });

  test("that is stopped is none", async () => {
    acts["plan-1"] = () => stopping.abort(new Error("enough"));
    expect(await play()).toMatchObject({ notPlayed: expect.any(String) });
    expect(runs(pve)).toEqual([]);
  });

  test("is judged on the bun its case's base pins, and once only when the template lacks it", async () => {
    // The base says 1; the agent's commit says 3, and must not choose the judge's bun.
    const pin = { file: "apps/api/a.ts", pattern: "^export const a = (\\d+);$" };
    let judging = false;
    const add = pve.guests.set.bind(pve.guests);
    pve.guests.set = (vmid, guest) => {
      const bun = (to: string, says: string) =>
        put(guest.root, { [to]: `#!/bin/sh\necho ${says}\n` });
      bun("local-bin/bun", "1.5.0");
      // The play's worker has it, the judge's (a template built without it) does not.
      if (!judging) bun("bun-past/1/bun", "1");
      for (const f of ["local-bin/bun", "bun-past/1/bun"])
        if (existsSync(join(guest.root, f))) Bun.spawnSync(["chmod", "755", join(guest.root, f)]);
      return add(vmid, guest);
    };
    acts["implement-1"] = (g) => {
      put(g.here("/workspace"), { "apps/api/a.ts": "export const a = 3;\n" });
      judging = true;
    };
    let waits = 0;
    const sleep = async () => void waits++;
    const target = { ...options().target, past: { ...options().target.past, bun: pin } };
    const is = await play({ sleep, target });
    expect(is).toMatchObject({
      notPlayed: expect.stringContaining("pins bun 1, which this template does not have"),
    });
    // Not four tries five minutes apart: a rebuild is what mends it.
    expect(waits).toBe(0);
    expect(lines.some((l) => l.includes("bun 1, as apps/api/a.ts pins"))).toBe(true);
  });

  test("is judged again when the worker broke, and in the end it is no play", async () => {
    acts["implement-1"] = () => {
      // From now on only the judging still asks for a worker.
      pve.opts.fail = "clone";
    };
    let waits = 0;
    const sleep = async () => {
      if (++waits === 2) delete pve.opts.fail;
    };
    expect(await play({ sleep })).toMatchObject({ solved: true });
    expect(waits).toBe(2);
    // Nothing of it stays in the mirror, which is kept for the next ones.
    expect(git(mirror, "for-each-ref", "refs/factory")).toBe("");
    // What the agent cost is spent all the same.
    const read = (): AgentResult => ({
      ...{ status: "ok", usage: { costUsd: 0.5, inputTokens: 1, outputTokens: 1 } },
    });
    const is = await play({ profile: { ...options().profile, adapter: { ...adapter, read } } });
    expect(is).toEqual({
      ...{ notPlayed: expect.stringContaining("could not be judged"), usd: expect.any(Number) },
      dropped: true,
    });
    expect(is.usd).toBeGreaterThanOrEqual(0.5);
  });
});

describe("a case is of use", () => {
  const proven = (over: Partial<BenchCase> = {}) =>
    proveCase(options(), { ...c, ...over }, 1, stopping.signal);
  const check = (name: string) => ({ path: "apps/api/hidden.test.ts", name });

  test("when each of its tests fails before the fix and passes with it", async () => {
    expect(await proven()).toBeNull();
    expect(runs(pve)).toEqual([]);
    // The last worker had the hooks and the checks, and those as in a play.
    const ran = [...pve.guests.values()].at(-1)?.commands ?? [];
    const at = (part: string) => ran.findIndex((r) => r.includes(part));
    expect(at(SH_AS_BASH)).toBeGreaterThan(0);
    expect(at("af-check-")).toBeGreaterThan(at(SH_AS_BASH));
  });

  test("only when the fix passes the checks of all that it changes, but for those that came later", async () => {
    const { target } = options();
    const classes = CLASSES.map((k) => ({ ...k, beside: ["docs"] }));
    const work = { ...WORK, workspaceChecks: { docs: ["sh docs-check.sh"] } };
    const held = (checksSince: Record<string, string>) =>
      proveCase(
        options({ target: { ...target, classes, work }, checksSince }),
        c,
        1,
        stopping.signal,
      );
    // The fix changes docs, which its ticket does not say, and that check is not there yet.
    const since = { "sh docs-check.sh": git(mirror, "rev-parse", "refs/heads/main") };
    expect(await held({ "sh docs-check.sh": c.base })).toContain("docs-check.sh");
    expect(await held(since)).toBeNull();
    expect(lines.join("\n")).toContain("is from before sh docs-check.sh: left out");
  });

  test("not when one passes without the fix, or is not there", async () => {
    for (const other of ["a is a number", "nobody wrote this"])
      expect(await proven({ checks: [check("a is exactly 2"), check(other)] })).toContain(
        "1 of its checks pass without the fix, are not there, or cannot run",
      );
  });

  test("not when the target's hooks or checks would stop the real fix", async () => {
    const dir = join(root, "person");
    const fixWith = (files: Record<string, string>) => {
      git(dir, "checkout", "-qf", c.fix);
      put(dir, files);
      git(dir, "add", "-A");
      // Made where its hook ran: nobody who made it saw this.
      git(dir, "commit", "-q", "--no-verify", "--amend", "-m", "the real fix");
      const fix = git(dir, "rev-parse", "HEAD");
      git(mirror, "fetch", "-q", dir, fix);
      return fix;
    };
    const hook = fixWith({
      ".githooks/pre-push": "#!/bin/sh\ngit log -1 --format=%s\necho Bad substitution\nexit 2\n",
    });
    const is = await proven({ fix: hook });
    // Nor would one be pushed that cannot be searched for a secret.
    const large = fixWith({ "docs/large.txt": "a".repeat(MAX_BYTES + 1) });
    expect(await proven({ fix: large })).toContain(
      "docs/large.txt: cannot be searched for a secret",
    );
    expect(is).toContain("the real fix does not get past the target's hooks and checks:\n");
    expect(is).toContain("ended with 2");
    // The commit says what a run's would.
    expect(is).toContain("AB-1: Make a 2\nBad substitution");
    const check = await proven({ fix: fixWith({ "apps/api/b.ts": "// FAILS\n" }) });
    expect(check).toContain("`sh check.sh apps/api` ended with 1");
    expect(runs(pve)).toEqual([]);
  });

  test("not when its ticket could not be taken on, and no worker is needed to see that", async () => {
    const is = await proven({ description: "Make it better." });
    expect(is).toContain("its ticket could not be taken on:\n");
    expect(pve.guests.size).toBe(0);
  });

  test("is not said when sh is not bash in its worker", async () => {
    const add = pve.guests.set.bind(pve.guests);
    pve.guests.set = (vmid, guest) => {
      put(join(guest.root, "bin"), { cmp: "#!/bin/bash\necho they differ >&2\nexit 1\n" });
      return add(vmid, guest);
    };
    await expect(proven()).rejects.toThrow(/they differ/);
    expect(runs(pve)).toEqual([]);
  });

  test("not when one only breaks without the fix, for something other than what it needs", async () => {
    // Without the fix the file throws as it loads: that is no test failing for want of the fix.
    const dir = join(root, "person");
    git(dir, "checkout", "-q", c.base);
    put(dir, {
      "apps/api/flag.txt": "here\n",
      "apps/api/hidden.test.ts": `import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
if (!existsSync(\`\${import.meta.dir}/flag.txt\`)) throw new Error("no flag");
test("a is exactly 2", () => expect(1 + 1).toBe(2));
`,
    });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "a fix whose test breaks before it");
    const fix = git(dir, "rev-parse", "HEAD");
    git(mirror, "fetch", "-q", dir, fix);
    const is = await proveCase(
      options({ toolchain: async () => WANT }),
      { ...c, fix },
      1,
      stopping.signal,
    );
    expect(is).toContain("1 of its checks pass without the fix, are not there, or cannot run");
  });

  test("not when one does not pass with the fix", async () => {
    // The fix and its base the other way round.
    const back = { base: c.fix, fix: c.base };
    const dir = join(root, "person");
    git(dir, "checkout", "-q", c.fix);
    put(dir, {
      "apps/api/hidden.test.ts": HIDDEN.replace("toBe(2)", "toBe(5)"),
      "docs/rules.md": "# Yet others\n",
    });
    git(dir, "commit", "-qam", "a wrong fix");
    const wrong = git(dir, "rev-parse", "HEAD");
    git(mirror, "fetch", "-q", dir, wrong);
    const is = await proveCase(
      options({ toolchain: async () => WANT }),
      { ...c, ...back, fix: wrong },
      1,
      stopping.signal,
    );
    expect(is).toContain("its checks do not pass with the fix:\nThe test of criterion 1");
  });
});

describe("the tests of the fix on another commit", () => {
  const files = (commit: string) => git(mirror, "ls-tree", "-r", "--name-only", commit).split("\n");

  test("are all of its test files, and nothing else of it", async () => {
    const made = await withTestsOf(mirror, { ...c, onto: c.base }, RULES.testFiles);
    expect(git(mirror, "rev-parse", `${made}^`)).toBe(c.base);
    expect(git(mirror, "diff", "--name-only", c.base, made).split("\n")).toEqual([
      "apps/api/hidden.test.ts",
      "apps/api/old.test.ts",
    ]);
    expect(git(mirror, "show", `${made}:apps/api/old.test.ts`)).toContain("as the fix has it");
    // Made again it is the same one.
    expect(await withTestsOf(mirror, { ...c, onto: c.base }, RULES.testFiles)).toBe(made);
  });

  test("two at the same time on one commit do not get each other's", async () => {
    // One case's fix is the other one's base.
    const other = { onto: c.fix, base: c.fix, fix: c.base };
    const both = () => [
      withTestsOf(mirror, { ...c, onto: c.fix }, RULES.testFiles, "ab-1-after"),
      withTestsOf(mirror, other, RULES.testFiles, "ab-2-before"),
    ];
    const [mine, its] = await Promise.all(both());
    expect(mine).not.toBe(its as string);
    const refs = git(mirror, "for-each-ref", "--format=%(refname) %(objectname)", "refs/factory");
    expect(refs).toContain(`refs/factory/judged-ab-1-after ${mine}`);
    expect(refs).toContain(`refs/factory/judged-ab-2-before ${its}`);
  });

  test("one that the fix took away is taken away as well", async () => {
    const back = { onto: c.fix, base: c.fix, fix: c.base };
    const made = await withTestsOf(mirror, back, RULES.testFiles);
    expect(files(made)).not.toContain("apps/api/hidden.test.ts");
    expect(files(made)).toContain("apps/api/old.test.ts");
  });

  test("a fix without any is refused, and so is what is no commit", async () => {
    const of = { ...c, onto: c.base };
    await expect(withTestsOf(mirror, of, ["**/*.spec.ts"])).rejects.toThrow("changes no test file");
    await expect(withTestsOf(mirror, { ...of, onto: "--help" }, RULES.testFiles)).rejects.toThrow(
      "is no commit",
    );
  });
});

describe("what is left of the time after a case", () => {
  const worker = (target: object) => {
    const dir = join(root, "one");
    mkdirSync(dir);
    const g = new HostGuest(dir);
    g.write("/etc/agent-factory/manifest.json", JSON.stringify({ target }));
    return g;
  };

  test("a worker that still has the fix is not let in an agent", async () => {
    const has = join(root, "template.git");
    const g = worker({ mirror: has });
    git(root, "clone", "-q", "--shared", has, g.here("/workspace"));
    git(g.here("/workspace"), "checkout", "-q", "-B", "agent/x", c.fix);
    // It is on the branch that the agent would work on.
    const sealed = seal(g.client, WORKER, { main: "main", base: c.base, fix: c.fix });
    await expect(sealed).rejects.toThrow("is still there");
    // Then nothing is taken away, so that it can be looked at.
    expect(existsSync(has)).toBe(true);
  });

  test("a template that does not say where its clone is, is refused", async () => {
    for (const bad of [{}, { mirror: "/" }, { mirror: "/workspace" }, { mirror: "a/b" }]) {
      const g = worker(bad);
      await expect(
        seal(g.client, WORKER, { main: "main", base: c.base, fix: c.fix }),
      ).rejects.toThrow("does not say where its mirror");
      rmSync(join(root, "one"), { recursive: true });
    }
  });
});

test("the played forge has the branch it is given, and keeps what is sent to it", async () => {
  const { forge, sent } = playedForge(async () => "base", "main");
  const of = (branch: string) => forge.headOf(branch);
  expect([await of("main"), await of("agent/x")]).toEqual(["base", null]);
  expect(await forge.push("agent/x", "made", null)).toBe(true);
  const pr = await forge.open("agent/x", "A title", "A body");
  expect(await of("agent/x")).toBe("made");
  expect(pr).toMatchObject({ branch: "agent/x", head: "made", title: "A title", merged: false });
  expect(await forge.pull(1)).toEqual(pr);
  expect(sent).toEqual({
    pushed: { branch: "agent/x", commit: "made" },
    opened: { title: "A title", body: "A body" },
  });
  expect([await forge.reviews(1), await forge.threads(1, 1), await forge.newestOf("x")]).toEqual([
    [],
    [],
    null,
  ]);
  expect(await forge.promote(1)).toBe(true);
});
