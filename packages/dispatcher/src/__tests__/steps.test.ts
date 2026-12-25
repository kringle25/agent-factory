import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, parseBundle, simpleLayer } from "@agent-factory/context";
import { MAX_BYTES } from "../changes";
import { checkCommands, commitTree } from "../checks";
import { type Recording, recordingFile } from "../evidence";
import {
  bringRecordings,
  bringTranscript,
  dropOldTranscripts,
  parseTranscriptsConfig,
  recordingHere,
} from "../handback";
import { dropRun } from "../mirror";
import {
  MissingBun,
  MissingFromTemplate,
  MissingPlaywright,
  makeWorkspace,
  parseWorkConfig,
} from "../prepare";
import type { Profile } from "../profiles";
import { WorkerOutOfMemory } from "../proxmox/api";
import type { Review } from "../review";
import { type AgentSteps, type HandedBack, NeedsPerson, RedNotOurs } from "../runner";
import { keepSecret } from "../secrets";
import { addedNothing, agentSteps, keptSpec, type StepsOptions, timing } from "../steps";
import { type Event, openDb } from "../store";
import { fetchSource, handOver } from "../transfer";
import { UploadTokens, uploadHandler } from "../upload";
import { WORKER } from "./fake-guest";
import { CLASSES, FakeTracker, INVARIANTS, READY_TEXT } from "./fakes";
import { HostGuest } from "./host-guest";
import {
  A_TEST,
  AUTHOR,
  adapter,
  FILES,
  git,
  HOOKS,
  playAgent,
  put,
  RULES,
  WORK,
  workerPrints,
} from "./target";

// Each test starts dozens of real commands, which a busy machine takes its time for.
setDefaultTimeout(60_000);

const CONFIG = new URL("../../../../config/", import.meta.url);
const yaml = async (file: string) =>
  Bun.YAML.parse(await Bun.file(new URL(file, CONFIG)).text()) as Record<string, unknown>;
const RUN = "eng-1-1-1";
const BRANCH = "agent/eng-1";
const SECRET = keepSecret("a-credential-of-the-agent-0123");

let root: string;
let origin: string;
let mirror: string;
let base: string;
let g: HostGuest;
let server: ReturnType<typeof Bun.serve>;
let tokens: UploadTokens;
let events: Event[];
let tracker: FakeTracker;
let logs: string[];
let commits: number;

const save = (files: Record<string, string>, message = "more"): string => {
  put(origin, files);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", message);
  git(origin, "push", "-q", mirror, "main");
  return git(origin, "rev-parse", "HEAD");
};
const ws = (path = "") => join(root, "ws", path);

/** What a test has the agent do after what it does anyway, by the name of the call. */
const acts: Record<string, () => void> = {};

/** What a worker has of the template, and what only a real one can do. */
function makeGuest(): HostGuest {
  const guest = new HostGuest(root, (call) =>
    playAgent(g, acts, (name) => `${SECRET} in ${name}\n`)(call),
  );
  const has = join(root, "template.git");
  git(root, "clone", "-q", "--bare", mirror, has);
  guest.write(
    "/etc/agent-factory/manifest.json",
    JSON.stringify({
      target: { commit: base, mirror: has },
      tools: { graphify: "0.9.96", "graphify-mcp": "0.3.0", "oxc-parser": "0.98.0", bun: "1.4.5" },
    }),
  );
  guest.write("/etc/agent-factory/dispatcher-url", server.url.origin);
  guest.write("/etc/agent-factory/dispatcher.crt", "");
  guest.prints = workerPrints(guest);
  return guest;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "af-steps-"));
  origin = join(root, "origin");
  mirror = join(root, "mirror.git");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  git(root, "init", "-q", "--bare", "-b", "main", mirror);
  base = save(FILES, "base");
  tokens = new UploadTokens(openDb(":memory:"));
  events = [];
  logs = [];
  commits = 0;
  for (const name of Object.keys(acts)) delete acts[name];
  tracker = new FakeTracker();
  tracker.add("ENG-1", { title: "Make a 2, as ENG-7 did" });
  mkdirSync(join(root, "uploads"));
  server = Bun.serve({
    ...{ port: 0, hostname: "127.0.0.1" },
    fetch: uploads(),
  });
  g = makeGuest();
});
afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const profile = (over: Partial<Profile> = {}) => ({
  ...{ adapter, call: { model: "m" }, minutes: 5 },
  ...over,
});
async function steps(over: Partial<StepsOptions> = {}): Promise<AgentSteps> {
  const factory = await yaml("factory.yaml");
  const target = await yaml("targets/example.yaml");
  return agentSteps({
    store: { events: () => events },
    forge: {
      fetch: async () => {},
      headOf: async () => git(mirror, "rev-parse", "refs/heads/main"),
    },
    tracker,
    ...{ pve: g.client, protectedBranch: "main", mirror, tokens, tokenMinutes: 5 },
    invariants: async () => INVARIANTS,
    context: parseBundle(bundle(simpleLayer("Keep it simple.\n"), new Date())),
    target: {
      ...{ classes, hooks: HOOKS, services: "compose.yml", work },
      rules: { ...RULES, testFiles },
      past: {
        ...{ images: { "old/cache": "cache" }, hosts: { "chat.example": "192.0.2.7" } },
        bun: { file: ".tool-versions", pattern: "^bun (\\S+)$" },
      },
      ...{ decisions: { docs: ["docs/**"], decider: "x" }, agents: target.agents },
    },
    agents: factory.agents,
    ...{ classes: { backend: ["p1", "p2"] }, profiles: { p1: profile(), p2: profile() } },
    ...{ uploads: join(root, "uploads"), author: AUTHOR, log: (m: string) => logs.push(m) },
    transcripts: { dir: join(root, "transcripts"), keepDays: 30 },
    ...over,
  });
}

/** The globs of the target's test files. */
let testFiles = RULES.testFiles;
let classes = CLASSES;
let work: StepsOptions["target"]["work"] = WORK;
afterEach(() => {
  testFiles = RULES.testFiles;
  classes = CLASSES;
  work = WORK;
});

const NAMES = [
  ...["context", "workspace", "plan", "implement", "review", "verify", "commit"],
  ...["handback", "guard"],
] as (keyof AgentSteps)[];
/** Does the steps up to one, each recorded as the runner does. */
async function does(
  last: keyof AgentSteps = "guard",
  over: {
    run?: object;
    job?: object;
    context?: object;
    steps?: Partial<StepsOptions>;
    /** What the guard step is given over what the steps before it handed on. */
    atGuard?: object;
    /** Done just before the guard step, after every step before it. */
    beforeGuard?: () => void;
  } = {},
) {
  const agent = await steps(over.steps);
  const c = {
    ...{ branch: BRANCH, base, was: null, pull: null, signal: new AbortController().signal },
    job: { id: 1, ticket: "ENG-1", class: "backend", reason: null, ...over.job },
    run: { id: RUN, profile: "p1", phase: "implement", ...over.run },
    worker: { ...WORKER },
    called: () => {},
    beforeCommit: async () => {
      commits++;
      mkdirSync(join(root, "lib/commit-home"), { recursive: true });
    },
    reviewAs: (act: (as: object) => unknown) =>
      act({ profile: "p2", credentialFile: "/run/agent-factory/other", called: () => {} }),
    ...over.context,
  };
  let handed = {};
  for (const step of NAMES) {
    if (step === "guard") over.beforeGuard?.();
    const given = { ...c, ...handed, ...(step === "guard" ? over.atGuard : {}) };
    const data = await (agent[step] as (c: unknown) => Promise<Event["data"]>)(given);
    if (step === "handback") handed = data ?? {};
    // Read back as the store would give it.
    const kept = data === undefined ? null : JSON.parse(JSON.stringify(data));
    events.push({ run_id: RUN, step, status: "done", data: kept, at: 0 } as Event);
    if (step === "handback") await agent.transcript(c as never);
    if (step === last) return data as unknown as Record<string, string>;
  }
  throw new Error("no such step");
}
const uploads = () =>
  uploadHandler({
    ...{ tokens, dir: join(root, "uploads"), minFreeBytes: 0, maxMs: 60_000 },
    ...{
      maxBytes: { bundle: 1e7, transcript: 1e7, recordings: 1e7, graph: 1e7 },
      log: (m) => logs.push(m),
    },
  });
const why = (p: Promise<unknown>) =>
  p.then(
    () => "nothing went wrong",
    (e: Error) => `${e instanceof NeedsPerson ? "person: " : ""}${e.message}`,
  );

describe("a run's steps", () => {
  test("from a ticket to one checked commit in the mirror", async () => {
    await does();
    const handed = events.find((e) => e.step === "handback")?.data;
    const { commit = "", title, body } = (handed ?? {}) as Record<string, string>;
    expect(git(mirror, "log", "--format=%s by %an <%ae>", `${base}..${commit}`)).toMatch(
      /^ENG-1: Make a 2, as ENG-.?7 did by agent-bot <agent-bot@example.com>$/u,
    );
    expect(git(mirror, "show", "--name-only", "--format=", commit).split("\n")).toEqual([
      ...["apps/api/a.test.ts", "apps/api/a.ts"],
    ]);
    expect(title).toStartWith("ENG-1: Make a 2");
    // One ticket is named so that the tracker sees it.
    expect(body?.match(/ENG-\d/g)).toEqual(["ENG-1"]);
    for (const part of [
      ...["Closes ENG-1\n", "1. it works\n", "a.test.ts: that a is 2", "## Review"],
      "   - `a is 2` in `apps/api/a.test.ts` fails without the change and passes with it.\n",
      "   - Judged: its test says so\n",
    ])
      expect(body).toContain(part);
    expect(g.calls).toEqual(["plan-1", "implement-1", "review-1", "review-2", "review-3"]);
    const pushed = g.read("/workspace/.git/pushed").trim().split("\n");
    const none = "0".repeat(40);
    expect(pushed.at(-2)).toBe(`refs/heads/${BRANCH} ${commit} refs/heads/${BRANCH} ${none}`);
    expect(pushed.at(-1)).toBe(`origin ${join(root, "template.git")}`);
    // Once for what the agent left, and not again for the same files.
    expect(commits).toBe(1);

    const kept = Bun.gunzipSync(await Bun.file(join(root, "transcripts", `${RUN}.txt.gz`)).bytes());
    const transcript = new TextDecoder().decode(kept);
    expect(transcript).not.toContain(SECRET);
    for (const part of ["===== plan-1: task", "[REDACTED] in review-2"])
      expect(transcript).toContain(part);
    // No call goes on while it is put together.
    const at = (has: string) => g.commands.findIndex((c) => c.includes(has));
    expect(at("systemctl stop af-*.service")).toBeGreaterThan(-1);
    expect(at("systemctl stop af-*.service")).toBeLessThan(at("No agent was called."));
    expect(existsSync(join(root, "uploads", RUN, "transcript"))).toBe(false);
    await dropRun(mirror, RUN);
    expect(git(mirror, "for-each-ref", "refs/factory")).toBe("");
  });

  describe("where the work may go", () => {
    const taskOf = (call: string) => g.read(`/var/lib/agent-factory/calls/${call}/task`);
    const alsoPlans = (path: string) => () => {
      const file = "/home/worker/plan.json";
      const plan = JSON.parse(g.read(file));
      g.write(file, JSON.stringify({ ...plan, files: [...plan.files, path] }));
    };
    const puts = (path: string, text: string) => () => put(ws(), { [path]: text });
    beforeEach(() => {
      const [own] = CLASSES as [(typeof CLASSES)[0]];
      const wide = { ...own, name: "wide", workspaces: ["apps/api", "apps/web"] };
      classes = [{ ...own, beside: ["docs"] }, wide];
      work = {
        ...WORK,
        workspaceChecks: { docs: ["sh docs-check.sh"], "apps/web": ["sh web-check.sh"] },
      };
      base = save({
        "docs-check.sh": "grep -q 'a is 2' docs/api.md || { echo the docs lag; exit 1; }\n",
        "web-check.sh": "grep -q 'b is 2' apps/web/b.ts || { echo the screen lags; exit 1; }\n",
      });
    });

    test.each([
      ["docs/api.md", "docs-check.sh", "a is 2\n", "the docs lag"],
      ["apps/web/b.ts", "web-check.sh", "// b is 2\n", "the screen lags"],
    ])(
      "a plan may take in %s, which the ticket does not name, and its checks run",
      async (path, check, right, said) => {
        acts["plan-1"] = alsoPlans(path);
        acts["implement-1"] = puts(path, "// not yet\n");
        acts["implement-2"] = puts(path, right);
        const { commit = "" } = await does("handback");
        expect(g.calls.slice(0, 4)).toEqual(["plan-1", "implement-1", "implement-2", "review-1"]);
        expect(git(mirror, "show", "--name-only", "--format=", commit)).toContain(path);
        expect(taskOf("implement-1")).toContain(`\`sh ${check}\``);
        expect(taskOf("implement-2")).toContain(said);
      },
    );

    test.each([false, true])(
      "docs may change unplanned, and are checked then (plain: %p)",
      async (plain) => {
        acts["implement-1"] = puts("docs/api.md", "not yet\n");
        acts["implement-2"] = puts("docs/api.md", "a is 2\n");
        await does("guard", { steps: { plain } });
        expect(taskOf("implement-1")).not.toContain("docs-check.sh");
        expect(taskOf("implement-2")).toContain("the docs lag");
      },
    );

    test("the checks see the change committed, as CI does", async () => {
      // As a check that dates a file by its last commit does (2026-12-20).
      const said = "docs/api.md is not in the commit";
      work = { ...WORK, workspaceChecks: { docs: ["sh history-check.sh"], "apps/api": [] } };
      base = save({
        "history-check.sh": `{ git cat-file -e HEAD:docs/api.md && git diff --quiet HEAD -- docs/api.md; } || { echo ${said}; exit 1; }\necho history checked >> ${join(root, "history-checked")}\n`,
      });
      acts["implement-1"] = puts("docs/api.md", "a is 2\n");
      acts["implement-2"] = () => {};
      await does("guard");
      expect(g.calls).not.toContain("implement-2");
      expect(readFileSync(join(root, "history-checked"), "utf8")).toContain("history checked");
    });

    test("they see it committed when the hooks refuse it too, and hear only the hooks", async () => {
      const said = "docs/api.md is not in the commit";
      work = { ...WORK, workspaceChecks: { docs: ["sh history-check.sh"], "apps/api": [] } };
      base = save({
        "history-check.sh": `{ git cat-file -e HEAD:docs/api.md && git diff --quiet HEAD -- docs/api.md; } || { echo ${said}; exit 1; }\n`,
      });
      acts["implement-1"] = () => put(ws(), { "docs/api.md": "a is 2\n", "apps/api/no-push": "" });
      acts["implement-2"] = () => rmSync(ws("apps/api/no-push"));
      await does("implement");
      const task = taskOf("implement-2");
      expect(task).toContain("the push hook says no");
      expect(task).not.toContain(said);
    });

    test("when a hook stages a file and refuses, the checks see the change's commit and not what it staged", async () => {
      // Printed in two parts, so that only its output and not the command says it.
      const said = "staged apart";
      work = {
        ...WORK,
        checks: ['git diff --cached --quiet HEAD || { printf "%s%s\\n" stag "ed apart"; exit 1; }'],
      };
      acts["implement-1"] = () =>
        put(ws(), { "touch-in-hook": "", "apps/api/bad.ts": "export const b = 'BAD';\n" });
      acts["implement-2"] = () => {
        for (const f of ["touch-in-hook", "apps/api/bad.ts"]) rmSync(ws(f));
      };
      await does("implement");
      const task = taskOf("implement-2");
      expect(task).toContain("the hook says no");
      expect(task).not.toContain(said);
    });

    test("a check that fails as the worker's doing leaves the change uncommitted, and what was found is said", async () => {
      const oom = `echo oom-kill > ${join(root, "bin/result")}`;
      work = { ...WORK, checks: ["sh -c 'printf \"%s %s\\n\" lint refused; exit 1'", oom] };
      const said = await why(does("implement"));
      expect(said).toMatch(/^(?!person).*memory/);
      expect(said).toContain("lint refused");
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
      expect(git(ws(), "status", "--porcelain")).toContain("apps/api/a.ts");
    });

    test("what a check makes anew may be as large as the description of an API", async () => {
      const path = "docs/api.json";
      const made = `head -c 7000000 /dev/zero | tr '\\0' a > ${path}`;
      work = { ...WORK, workspaceChecks: { "apps/api": ["sh check.sh apps/api", made], docs: [] } };
      acts["implement-2"] = () => {};
      const { commit = "" } = await does("handback");
      expect(taskOf("implement-2")).toContain(path);
      expect(taskOf("implement-2")).not.toContain("searched for a secret");
      expect(git(mirror, "cat-file", "-s", `${commit}:${path}`)).toBe("7000000");
    });

    test("a planned file that the ticket's class leaves out is open, and no other with it", async () => {
      const [own, wide] = classes as [(typeof CLASSES)[0], (typeof CLASSES)[0]];
      const shut = { ...own, excludedPaths: ["**/billing/**"] };
      classes = [shut, { ...wide, excludedPaths: [] }];
      acts["plan-1"] = alsoPlans("apps/api/billing/a.ts");
      acts["implement-1"] = () =>
        put(ws(), { "apps/api/billing/a.ts": "// a\n", "apps/api/billing/b.ts": "// b\n" });
      acts["implement-2"] = () => rmSync(ws("apps/api/billing/b.ts"));
      await does("guard");
      const told = taskOf("implement-2");
      expect(told).toContain("apps/api/billing/b.ts: is closed to this class of ticket");
      expect(told).not.toContain("billing/a.ts: is closed");
    });

    test("another workspace may change unplanned and is checked then, but not its sensitive code", async () => {
      const [own, wide] = classes as [(typeof CLASSES)[0], (typeof CLASSES)[0]];
      classes = [own, { ...wide, excludedPaths: ["**/billing/**"] }];
      const billing = "apps/web/billing/c.ts";
      acts["implement-1"] = () =>
        put(ws(), { "apps/web/b.ts": "// not yet\n", [billing]: "// c\n" });
      acts["implement-2"] = () => {
        put(ws(), { "apps/web/b.ts": "// b is 2\n" });
        rmSync(ws(billing));
      };
      await does("guard");
      const told = taskOf("implement-2");
      expect(told).toContain("the screen lags");
      expect(told).toContain(`${billing}: is closed to this class of ticket`);
      expect(told).not.toContain("b.ts: is");
    });

    test("whoever changes files is told what is open beyond the plan", async () => {
      acts["implement-1"] = () => {};
      await does("implement");
      expect(taskOf("implement-1")).toContain("The plan may have missed a file");
    });

    test("the control arm has no plan, so what it did is held to what one could have had", async () => {
      acts["implement-1"] = puts("apps/web/b.ts", "// not yet\n");
      acts["implement-2"] = puts("apps/web/b.ts", "// b is 2\n");
      await does("guard", { steps: { plain: true } });
      expect(taskOf("implement-2")).toContain("the screen lags");
      expect(taskOf("implement-2")).not.toContain("is outside");
    });

    test("a plan has no file that no class takes", async () => {
      acts["plan-1"] = alsoPlans("apps/admin/c.ts");
      await does("plan");
      expect(taskOf("plan-2")).toContain("`apps/admin/c.ts` is outside apps/api, docs, apps/web.");
    });

    test("what the ticket put out of bounds is, also for a change that no plan has", async () => {
      const description = READY_TEXT.replace("out_of_bounds: none", "out_of_bounds: [docs/api.md]");
      tracker.add("ENG-1", { title: "Make a 2", description });
      acts["implement-1"] = puts("docs/api.md", "a is 2\n");
      acts["implement-2"] = () => rmSync(ws("docs/api.md"));
      await does("implement");
      expect(taskOf("implement-2")).toContain("docs/api.md: is out of bounds for this ticket");
    });
  });

  test("the worker gets what its template lacks, and the branch at the base", async () => {
    base = save({ "docs/more.md": "new\n" });
    const main = save({ "docs/main.md": "newer\n" });
    const guarded = await does("workspace");
    expect(guarded).toMatchObject({ guarded: 3, graph: { added: 1 } });
    // The graph is kept beside the uploads, never in them, by its base commit.
    expect(readdirSync(join(root, "graphs")).filter((f) => f.endsWith(".json.gz"))).toEqual([
      expect.stringMatching(new RegExp(`^${base}\\.[0-9a-f]{16}\\.json\\.gz$`)),
    ]);
    expect(git(ws(), "rev-parse", "HEAD", "refs/remotes/origin/main").split("\n")).toEqual([
      ...[base, main],
    ]);
    expect(git(ws(), "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
    expect(git(ws(), "status", "--porcelain")).toBe("");
    expect(existsSync(ws("scripts/scratch"))).toBe(true);
    expect(g.read("/workspace/.context/system-prompt.md")).not.toContain("follow-up");
    expect(g.read("/etc/claude-code/managed-settings.json")).toContain("git push");
    expect(logs.join()).toContain(`download ${RUN}/source: sending`);
    expect(existsSync(join(root, "run/agent-factory-transfer"))).toBe(false);
  });

  test("what people said on the ticket reaches the agent's task", async () => {
    tracker.notesOn.set("ENG-1", [
      {
        by: "a reviewer",
        at: "2026-12-20T06:05:55Z",
        body: "Include a test where the EU is declared.",
      },
    ]);
    await does("workspace");
    const task = g.read("/workspace/.context/system-prompt.md");
    expect(task).toContain("## What people said on the ticket");
    expect(task).toContain("Include a test where the EU is declared.");
    expect(tracker.calls).toContain("notes ENG-1");
  });

  test("what was left out of what people said is logged, not hidden", async () => {
    tracker.notesLeft = { withheld: 2, older: true };
    await does("workspace");
    expect(logs.join("\n")).toContain(
      "2 comments under the factory's former name, from before its app, were left out",
    );
    expect(logs.join("\n")).toContain("the oldest were left out");
  });

  test("the confinement comes after all that the dispatcher puts there itself", async () => {
    await does("workspace");
    const at = (part: string) => g.commands.findIndex((c) => c.includes(part));
    const order = [
      ...["git clone --quiet --shared --no-checkout --single-branch", "core.hooksPath .githooks"],
      ...["scripts/scratch", "/workspace/.context", "docker compose", "groups=$(id"],
      ...["find / -xdev", "graphify update"],
    ].map(at);
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("a play of the benchmark is told what is of its past, and a ticket's run is not", async () => {
    // Its bun too: the switch runs for a play, never for a ticket.
    const isTold = () =>
      ["old/cache=cache", "chat.example", "toolchain.past_bun"].every((p) =>
        g.commands.some((c) => c.includes(p)),
      );
    const isToldAny = () =>
      ["old/cache=cache", "chat.example", "toolchain.past_bun", ".tool-versions"].some((p) =>
        g.commands.some((c) => c.includes(p)),
      );
    base = save({ ".tool-versions": "bun 1.4.5\n" });
    // Today's bun is the one it pins, so the switch has nothing to do and the play goes on.
    g.write("/usr/local/bin/bun", "#!/bin/sh\necho 1.4.5\n");
    chmodSync(g.here("/usr/local/bin/bun"), 0o755);
    await does("workspace");
    expect(isToldAny()).toBe(false);
    events.length = 0;
    rmSync(ws(), { recursive: true, force: true });
    // Its images are not on this machine, which is no matter here.
    await why(does("workspace", { steps: { ofPast: true } }));
    expect(isTold()).toBe(true);
  });

  test("only a ticket whose folders hold nothing but tests is told that they are the work", async () => {
    await does("workspace");
    const task = () => g.read("/workspace/.context/system-prompt.md");
    expect(task()).not.toContain("## The tests are the work");
    events.length = 0;
    rmSync(ws(), { recursive: true, force: true });
    testFiles = ["apps/**"];
    await does("workspace");
    expect(task()).toContain("## The tests are the work");
  });

  test("a follow-up that nothing is said about goes no further", async () => {
    const bare = does("workspace", { run: { phase: "follow_up" } });
    expect(await why(bare)).toContain("nothing says what this follow-up is for");
  });

  test("a follow-up is told more than its reason when there is more", async () => {
    const run = { phase: "follow_up" };
    await does("workspace", {
      run,
      job: { reason: "it broke" },
      context: { brief: "Expected: 1" },
    });
    const task = g.read("/workspace/.context/system-prompt.md");
    expect(task).toContain("```text\nExpected: 1\n```");
    expect(task).not.toContain("it broke");
  });

  test("a first run is told what a person's review still wants", async () => {
    await does("workspace", { context: { brief: "Make it say 3." } });
    const task = g.read("/workspace/.context/system-prompt.md");
    expect(task).toContain("## This is a follow-up");
    expect(task).toContain("```text\nMake it say 3.\n```");
  });

  test("a follow-up is told what it is for", async () => {
    const job = { reason: "The check `Test` failed: ``` expected 2" };
    await does("workspace", { run: { phase: "follow_up" }, job });
    const task = g.read("/workspace/.context/system-prompt.md");
    expect(task).toContain("## This is a follow-up");
    expect(task).toContain(`\`\`\`\`text\n${job.reason}\n\`\`\`\``);
  });

  test.each([
    ["BAD", "the hook says no"],
    ["FAILS", "1 test failed"],
  ])("what the hooks or the checks refuse goes back to the agent: %s", async (text, says) => {
    acts["implement-1"] = () => put(ws(), { "apps/api/a.ts": `${text}\n` });
    let task = "";
    acts["implement-2"] = () => {
      task = g.read("/var/lib/agent-factory/calls/implement-2/task");
      // As the agent left it, and nothing committed.
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
      expect(git(ws(), "status", "--porcelain")).toContain("?? apps/api/a.test.ts");
    };
    await does("implement");
    expect(task).toContain(says);
    expect(task).toContain("ended with 1");
    expect(commits).toBe(2);
  });

  test("all that is wrong goes back at once, for there is one more try", async () => {
    // In a file that git ignores, for a secret in the change itself is a person's to hear of.
    const ignored = "apps/api/scratch/said.txt";
    acts["implement-1"] = () =>
      put(ws(), { "apps/api/a.ts": "BAD FAILS\n", [ignored]: `FAILS ${SECRET}\n` });
    acts["implement-2"] = () => rmSync(ws(ignored));
    const usual = g.prints;
    g.prints = (command) =>
      command.includes(" changed ") && g.calls.at(-1) === "implement-1"
        ? `{"symbols":[],"broken":["apps/api/a.ts"]}`
        : usual(command);
    await does("implement");
    const task = g.read("/var/lib/agent-factory/calls/implement-2/task");
    expect(task).toMatch(
      /no valid code: apps\/api\/a\.ts[\s\S]*the hook says no[\s\S]*1 test failed/,
    );
    // Its checks print the line that has it.
    expect(task).toContain("FAILS [REDACTED]");
    expect(task).not.toContain(SECRET);
  });

  test("what has passed is not tried again while it looks up the rest", async () => {
    const usual = g.prints;
    g.prints = (command) =>
      command.includes(" changed ") && g.calls.at(-1) === "implement-1"
        ? `{"symbols":[],"broken":["apps/api/a.ts"]}`
        : usual(command);
    await does("implement");
    expect(g.calls).toEqual(["plan-1", "implement-1", "implement-2"]);
    expect(commits).toBe(1);
  });

  test("a fix after the review is checked like the work itself", async () => {
    const bug = { file: "apps/api/a.ts", line: 1, severity: "bug", summary: "wrong" };
    acts["review-1"] = () =>
      g.write("/home/worker/findings.json", JSON.stringify({ findings: [bug] }));
    acts["fix-4"] = () => put(ws(), { "apps/api/a.ts": "FAILS\n" });
    acts["fix-5"] = () => put(ws(), { "apps/api/a.ts": "export const a = 3;\n" });
    const made = await does("commit");
    expect(g.calls).toEqual([
      ...["plan-1", "implement-1", "review-1", "review-2", "review-3"],
      ...["fix-4", "fix-5", "review-6", "review-7", "review-8"],
    ]);
    expect(git(ws(), "show", `${made.commit}:apps/api/a.ts`)).toBe("export const a = 3;");
  });

  describe("the evidence for what the ticket asks", () => {
    const test2 = (text: string) => put(ws(), { "apps/api/a.test.ts": text });
    const verdicts = (met: boolean, why: string) =>
      g.write(
        "/home/worker/verdicts.json",
        JSON.stringify({ criteria: [{ criterion: 1, met, why }] }),
      );
    const taskOf = (call: string) => g.read(`/var/lib/agent-factory/calls/${call}/task`);

    test("a test that passes without the change goes back with what the checks say", async () => {
      acts["implement-1"] = () => {
        test2(A_TEST.replace("toBeGreaterThan(1)", "toBeGreaterThan(0)"));
        put(ws(), { "apps/api/b.ts": "FAILS\n" });
      };
      acts["implement-2"] = () => rmSync(ws("apps/api/b.ts"));
      await does("implement");
      const task = taskOf("implement-2");
      expect(task).toContain("1 test failed");
      expect(task).toContain("passes without your change as well");
    });

    test("what the guard would refuse goes back to the agent while it works", async () => {
      // An excluded path: the guard refused such a change only after the review,
      // when no agent was there to put it right (benchmark, 2026-12-14).
      acts["implement-1"] = () => put(ws(), { "apps/api/billing/b.ts": "export const b = 1;\n" });
      acts["implement-2"] = () => rmSync(ws("apps/api/billing"), { recursive: true });
      await does("guard");
      const task = taskOf("implement-2");
      expect(task).toContain("apps/api/billing/b.ts");
      expect(g.calls).not.toContain("implement-3");
    });

    test("what the guard would refuse is said along with what the hooks refuse", async () => {
      // The guard was only asked of a commit that the hooks let through. So a first
      // try went to the hooks, the last one to the guard, and none was left to put
      // that right (benchmark, 2026-12-15: three plays of seven).
      acts["implement-1"] = () =>
        put(ws(), {
          "apps/api/a.ts": "BAD\n",
          "apps/api/billing/b.ts": "export const b = 1;\n",
        });
      acts["implement-2"] = () => {
        put(ws(), { "apps/api/a.ts": "export const a = 2;\n" });
        rmSync(ws("apps/api/billing"), { recursive: true });
      };
      await does("guard");
      const task = taskOf("implement-2");
      expect(task).toContain("The commit with the repo's hooks");
      expect(task).toContain("apps/api/billing/b.ts: is closed to this class of ticket");
      expect(g.calls).not.toContain("implement-3");
    });

    test("a secret in a change that the hooks refuse is a person's to hear of at once", async () => {
      acts["implement-1"] = () => put(ws(), { "apps/api/a.ts": `BAD // ${SECRET}\n` });
      const said = await why(does("implement"));
      expect(said).toMatch(/^person: [\s\S]*apps\/api\/a\.ts: holds a secret/);
      expect(said).not.toContain(SECRET);
      expect(g.calls).not.toContain("implement-2");
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
    });

    test("the commit for the guard is undone, even when its look fails", async () => {
      acts["implement-1"] = () => server.stop(true);
      const said = await why(does("implement"));
      expect(said).toContain("the guard could not look at the change");
      expect(said).toContain("could not hand over its bundle");
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
      expect(git(ws(), "status", "--porcelain")).toContain("apps/api/a.ts");
    });

    test.each([
      ["refuses the push, with the commit made", "apps/api/no-push", "the push hook says no"],
      ["changes a file", "touch-in-hook", "hooks changed files"],
    ])("the guard is asked as well when a hook %s", async (_, file, said) => {
      const billing = "apps/api/billing/b.ts";
      acts["implement-1"] = () => put(ws(), { [file]: "", [billing]: "export const b = 1;\n" });
      acts["implement-2"] = () => {
        for (const f of [file, billing]) rmSync(ws(f));
      };
      await does("implement");
      const task = taskOf("implement-2");
      expect(task).toContain(said);
      expect(task).toContain(`${billing}: is closed to this class of ticket`);
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
    });

    test("an agent that changed nothing is told so once, and not by the guard", async () => {
      acts["implement-1"] = () => {
        git(ws(), "checkout", "-q", "--", ".");
        git(ws(), "clean", "-qfd", "apps");
      };
      await does("implement");
      const task = taskOf("implement-2");
      expect(task).toContain("The commit with the repo's hooks");
      expect(task).not.toContain("The guard would refuse");
    });

    test("given another go on its open pull request, an agent that adds nothing stops the run and says so", async () => {
      acts["implement-1"] = () => {
        git(ws(), "checkout", "-q", "--", ".");
        git(ws(), "clean", "-qfd", "apps");
      };
      const e = await does("implement", { context: { pull: 7, was: base } }).catch((x) => x);
      expect(e).toBeInstanceOf(NeedsPerson);
      expect((e as Error).message).toBe(addedNothing(7));
      // Its agent was not told to commit what is not there, which once had it reset the branch.
      expect(() => taskOf("implement-2")).toThrow();
      expect(taskOf("implement-1")).toContain("Never move, reset or rewrite the branch's commits.");
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
    });

    test("given another go on its draft, an agent that adds nothing says how to have CI run all of it", async () => {
      acts["implement-1"] = () => {
        git(ws(), "checkout", "-q", "--", ".");
        git(ws(), "clean", "-qfd", "apps");
      };
      const e = await does("implement", { context: { pull: 7, was: base, draft: true } }).catch(
        (x) => x,
      );
      expect((e as Error).message).toBe(addedNothing(7, true));
      expect((e as Error).message).toContain("mark it ready for review");
    });

    test("a follow-up on its pull request that changes nothing is still told so", async () => {
      acts["implement-1"] = () => {
        git(ws(), "checkout", "-q", "--", ".");
        git(ws(), "clean", "-qfd", "apps");
      };
      await does("implement", { context: { pull: 7, was: base }, job: { state: "follow_up" } });
      expect(taskOf("implement-2")).toContain("The commit with the repo's hooks");
      expect(taskOf("implement-1")).not.toContain("Never move, reset");
    });

    test("a repair of red CI that changes nothing goes back to CI, with no second try and no person asked", async () => {
      acts["implement-1"] = () => {
        git(ws(), "checkout", "-q", "--", ".");
        git(ws(), "clean", "-qfd", "apps");
      };
      const e = await does("implement", {
        context: { pull: 7, was: base, brief: "CI failed: query budget (shard 8)" },
        job: { state: "follow_up" },
      }).catch((x) => x);
      expect(e).toBeInstanceOf(RedNotOurs);
      expect((e as RedNotOurs).head).toBe(base);
      expect(() => taskOf("implement-2")).toThrow();
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
    });

    test("what the hooks said is not lost when the look at a change they refuse fails", async () => {
      acts["implement-1"] = () => {
        put(ws(), { "apps/api/a.ts": "BAD\n" });
        server.stop(true);
      };
      const said = await why(does("implement"));
      expect(said).toContain("the guard could not look at the change");
      expect(said).toContain("the hook says no");
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
    });

    test("a call that timed out during the look leaves the commit undone and both things said", async () => {
      // What fetch throws then has a message that nobody may write to.
      acts["implement-1"] = () => put(ws(), { "apps/api/a.ts": "BAD\n" });
      const usual = g.prints;
      g.prints = (command) => {
        if (command.includes("git commit-tree"))
          throw new DOMException("The operation timed out.", "TimeoutError");
        return usual(command);
      };
      const said = await why(does("implement"));
      expect(said).toContain("The operation timed out.");
      expect(said).toContain("the hook says no");
      expect(git(ws(), "rev-parse", "HEAD")).toBe(base);
      expect(git(ws(), "diff", "--cached", "--name-only")).toBe("");
    });

    test("a lock that a hook left behind stops neither the look nor the undoing", async () => {
      // As git leaves it when a hook runs into the time limit and is killed.
      acts["implement-1"] = () => put(ws(), { "apps/api/a.ts": "BAD\n", "lock-in-hook": "" });
      acts["implement-2"] = () => rmSync(ws("lock-in-hook"));
      await does("implement");
      const task = taskOf("implement-2");
      expect(task).toContain("the hook says no");
      expect(task).toContain("lock-in-hook: is outside apps/api");
    });

    test("a secret is a person's to hear of, also when the commit cannot be undone", async () => {
      acts["implement-1"] = () => put(ws(), { "apps/api/a.ts": `// ${SECRET}\n` });
      const usual = g.prints;
      g.prints = (command) => {
        if (command.includes('git read-tree "$2"') && command.includes("git update-ref"))
          throw new Error("the VM is gone");
        return usual(command);
      };
      const said = await why(does("implement"));
      expect(said).toMatch(/^person: [\s\S]*apps\/api\/a\.ts: holds a secret/);
      expect(said).toContain("The commit for the hooks is not undone");
      expect(said).not.toContain(SECRET);
    });

    test("a change too large to be read is the agent's to put right", async () => {
      const large = Buffer.alloc(4_900_000);
      const at = (i: number) => `apps/api/large-${i}.bin`;
      const all = Array.from({ length: 21 }, (_, i) => i);
      acts["implement-1"] = () => {
        // No two the same, or git has them once.
        for (const i of all) {
          large.writeUInt8(i + 1, 0);
          writeFileSync(ws(at(i)), large);
        }
      };
      acts["implement-2"] = () => {
        for (const i of all) rmSync(ws(at(i)));
      };
      await does("implement");
      expect(taskOf("implement-2")).toContain("too much to be searched for a secret");
    });

    test("a file too large to be searched is the agent's as well, not a person's at the end", async () => {
      acts["implement-1"] = () =>
        writeFileSync(ws("apps/api/large.bin"), Buffer.alloc(MAX_BYTES + 1));
      acts["implement-2"] = () => rmSync(ws("apps/api/large.bin"));
      await does("implement");
      expect(taskOf("implement-2")).toContain(
        "apps/api/large.bin: cannot be searched for a secret",
      );
    });

    test("the hand-back searches by itself what it hands back", async () => {
      const late = "known-as-a-secret-only-later-0123";
      acts["implement-1"] = () =>
        put(ws(), { "apps/api/a.ts": `export const a = 2; // ${late}\n` });
      // After the last time that the change is tried.
      acts["review-3"] = () => void keepSecret(late);
      expect(await why(does("handback"))).toMatch(
        /^person: [\s\S]*apps\/api\/a\.ts: holds a secret/,
      );
      expect(events.some((e) => e.step === "commit" && e.status === "done")).toBe(true);
    });

    test("a bundle left behind by a try that failed does not stop the run's next hand-over", async () => {
      // As a try leaves it whose upload was stored and whose taking then failed.
      put(join(root, "uploads", RUN), { bundle: "left over\n" });
      await does("handback");
      expect(g.calls).toContain("implement-1");
      expect(events.some((e) => e.step === "handback")).toBe(true);
    });

    test("a bundle left behind does not stop the hand-back either", async () => {
      // After the last look while working, as a hand-back leaves it that is tried again.
      acts["review-3"] = () => put(join(root, "uploads", RUN), { bundle: "left over\n" });
      await does("handback");
      expect(events.some((e) => e.step === "handback")).toBe(true);
    });

    test("without it nothing goes on, however often the agent says it is done", async () => {
      const bad = () => test2(A_TEST.replace("toBeGreaterThan(1)", "toBeGreaterThan(0)"));
      acts["implement-1"] = bad;
      acts["implement-2"] = bad;
      expect(await why(does("implement"))).toMatch(/^person: [\s\S]*passes without your change/);
      expect(g.calls.at(-1)).toBe("implement-2");
    });

    test("its judge gets the criteria and the evidence, and not the plan", async () => {
      await does("review");
      const task = taskOf("review-3");
      for (const part of [
        ...["You judge whether a change does", `git diff ${base} `],
        ...['### Criterion 1: "a is 2" in `apps/api/a.test.ts`', "It failed. The last it"],
        "Received: 1",
      ])
        expect(task).toContain(part);
      for (const planned of ["that a is 2", '"risks"', "made by this plan"])
        expect(task).not.toContain(planned);
      expect(taskOf("review-1")).toContain("that a is 2");
    });

    test("a criterion that is not met is fixed, shown anew and judged again", async () => {
      acts["review-3"] = () => verdicts(false, "a is 2, and the ticket wants 3");
      acts["fix-4"] = () => put(ws(), { "apps/api/a.ts": "export const a = 3;\n" });
      const review = (await does("commit").then(
        () => events.find((e) => e.step === "review")?.data,
      )) as unknown as Review;
      expect(taskOf("fix-4")).toContain(
        'Criterion 1, \\"it works\\", is not met. a is 2, and the ticket wants 3',
      );
      // The dispatcher's checks run after each, so the agent does not run them as well.
      const leave = "the dispatcher itself commits the change with the repo's own hooks and runs";
      for (const call of ["implement-1", "fix-4"]) {
        expect(taskOf(call)).toContain(leave);
        expect(taskOf(call)).toContain("`sh check.sh apps/api`");
      }
      for (const call of ["review-5", "review-7"]) expect(taskOf(call)).not.toContain(leave);
      expect(g.calls.slice(-4)).toEqual(["fix-4", "review-5", "review-6", "review-7"]);
      expect(review.criteria).toEqual([
        {
          ...{ criterion: 1, met: true, why: "its test says so" },
          shown: [{ path: "apps/api/a.test.ts", name: "a is 2", before: "failed" }],
        },
      ]);
      // After the work and after the fix. What has passed is not tried again.
      expect(commits).toBe(2);
    });

    test("one that is still not met is for a person, and nothing is pushed", async () => {
      acts["review-3"] = () => verdicts(false, "a is 2, and the ticket wants 3");
      acts["fix-4"] = () => put(ws(), { "apps/api/a.ts": "export const a = 4;\n" });
      acts["review-7"] = () => verdicts(false, "a is 4 now");
      expect(await why(does("review"))).toBe(
        `person: The change doesn't do what the ticket asks for:\n- Criterion 1, "it works", is not met. a is 4 now`,
      );
      expect(g.calls.at(-1)).toBe("review-7");
    });

    test("so is one that the agent only says no to", async () => {
      acts["review-3"] = () => verdicts(false, "the ticket wants 3");
      acts["fix-4"] = () =>
        g.write(
          "/home/worker/answers.json",
          JSON.stringify({ answers: [{ finding: 1, fixed: false, what: "it is met" }] }),
        );
      expect(await why(does("review"))).toContain("is not met. the ticket wants 3");
      expect(g.calls.at(-1)).toBe("fix-4");
    });

    test.each([
      ["its own run wrote, it may change", "pr", AUTHOR.email, false],
      ["a person pushed to its pull request, it may not", "pr", "person@example.com", true],
      ["main has, it may not", "main", AUTHOR.email, true],
    ])("a test line that %s", async (_, where, by, isRefused) => {
      // 2026-12-20: each follow-up was refused for its own run's lines.
      if (where === "main") base = save({ "apps/api/a.test.ts": A_TEST });
      git(origin, "checkout", "-qb", "work");
      put(origin, {
        "apps/api/a.ts": "export const a = 2;\n",
        ...(where === "pr" ? { "apps/api/a.test.ts": A_TEST } : {}),
      });
      git(origin, "add", "-A");
      // Written and committed by `by`, as the factory's own commits are.
      const who = { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: by, GIT_COMMITTER_NAME: "a" };
      const env = {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      Bun.spawnSync(["git", "-C", origin, "commit", "-qm", "the first run's"], {
        env: { ...env, ...who, GIT_COMMITTER_EMAIL: by },
      });
      git(origin, "push", "-q", mirror, "work");
      base = git(origin, "rev-parse", "HEAD");
      const run = { phase: "follow_up" };
      const weaker = A_TEST.replace("toBeGreaterThan(1)", "toBeDefined()");
      acts["implement-1"] = () => put(ws(), { "apps/api/a.test.ts": weaker });
      acts["implement-2"] = acts["implement-1"];
      acts["implement-3"] = acts["implement-1"];
      // Plain: no criterion, whose test would pass without the change on this base.
      const ran = does("implement", { run, job: { reason: "CI failed" }, steps: { plain: true } });
      if (!isRefused) {
        await ran;
        expect(g.calls).not.toContain("implement-2");
      } else {
        expect(await why(ran)).toContain("apps/api/a.test.ts");
        expect(taskOf("implement-2")).toContain("The guard would refuse this");
      }
    });

    test("a follow-up shows what the whole pull request does", async () => {
      put(origin, { "apps/api/a.ts": "export const a = 2;\n", "apps/api/a.test.ts": A_TEST });
      git(origin, "checkout", "-qb", "work");
      git(origin, "add", "-A");
      git(origin, "commit", "-qm", "the first run's");
      git(origin, "push", "-q", mirror, "work");
      base = git(origin, "rev-parse", "HEAD");
      const run = { phase: "follow_up" };
      acts["implement-1"] = () => put(ws(), { "apps/api/c.ts": "export {};\n" });
      await does("commit", { run, job: { reason: "CI failed" } });
      expect(g.calls).not.toContain("implement-2");
      const fork = git(origin, "rev-parse", "main");
      expect(taskOf("review-3")).toContain(`git diff ${fork} `);
      expect(taskOf("review-1")).toContain(`git diff ${base} `);
    });
  });

  test("a reviewer works with its own profile, and the implementer with that of the run", async () => {
    const used: string[] = [];
    const named = (name: string) =>
      profile({
        adapter: {
          ...adapter,
          command: (call) => {
            used.push(name);
            return adapter.command(call);
          },
        },
      });
    await does("review", { steps: { profiles: { p1: named("p1"), p2: named("p2") } } });
    expect(used).toEqual(["p1", "p1", "p2", "p2", "p2"]);
  });

  describe("the model of each call", () => {
    const models: string[] = [];
    const seen = (over: Partial<Profile>) =>
      profile({
        adapter: {
          ...adapter,
          command: (call) => {
            models.push(call.model);
            return adapter.command(call);
          },
        },
        ...over,
      });
    beforeEach(() => {
      models.length = 0;
    });

    test("a reviewer asks its profile's review model, and the implementer the profile's own", async () => {
      const profiles = {
        p1: seen({ call: { model: "big" }, reviewModel: "small" }),
        p2: seen({ call: { model: "big-2" }, reviewModel: "s-2" }),
      };
      await does("review", { steps: { profiles } });
      expect(models).toEqual(["big", "big", "s-2", "s-2", "s-2"]);
    });

    test("a profile without a review model reviews with its own", async () => {
      const profiles = {
        p1: seen({ call: { model: "big" }, reviewModel: "small" }),
        p2: seen({ call: { model: "big-2" } }),
      };
      await does("review", { steps: { profiles } });
      expect(models).toEqual(["big", "big", "big-2", "big-2", "big-2"]);
    });
  });

  test("what the agent committed or staged itself has no part in the commit", async () => {
    acts["implement-1"] = () => {
      put(ws(), { "apps/api/gone.ts": "x\n" });
      git(ws(), "add", "-A");
      // On the run's branch, and on another one.
      git(ws(), "commit", "-qnm", "mine");
      git(ws(), "checkout", "-qb", "mine");
      git(ws(), "commit", "-qnm", "mine too", "--allow-empty");
      rmSync(ws("apps/api/gone.ts"));
      writeFileSync(ws(".git/index.lock"), "");
      writeFileSync(ws(".git/MERGE_HEAD"), `${git(ws(), "rev-parse", "HEAD")}\n`);
    };
    const { commit = "" } = await does("commit");
    expect(git(ws(), "log", "--format=%H", `${base}..${commit}`)).toBe(commit);
    expect(git(ws(), "show", "--name-only", "--format=", commit)).not.toContain("gone");
    expect(git(ws(), "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
  });

  test("a hook that changes a file is a problem, and never part of the commit", async () => {
    acts["implement-1"] = () => put(ws(), { "touch-in-hook": "" });
    acts["implement-2"] = () => rmSync(ws("touch-in-hook"));
    await does("implement");
    expect(g.read("/var/lib/agent-factory/calls/implement-2/task")).toMatch(/hooks? changed/);
  });

  test("so is a check that does", async () => {
    acts["implement-1"] = () => put(ws(), { "touch-in-check": "" });
    let found = "";
    acts["implement-2"] = () => {
      // As the check left them, though its criteria were tried on other files meanwhile.
      found = readFileSync(ws("apps/api/made.ts"), "utf8");
      rmSync(ws("touch-in-check"));
    };
    await does("implement");
    expect(found).toBe("more\n");
    expect(g.read("/var/lib/agent-factory/calls/implement-2/task")).toMatch(/checks? changed/);
  });

  test("files that changed after the review are not committed", async () => {
    await does("verify");
    put(ws(), { "apps/api/a.ts": "export const a = 4;\n" });
    const agent = await steps();
    const c = { ...{ base, branch: BRANCH, was: null, worker: WORKER }, job: { id: 1 } };
    const is = agent.commit({ ...c, run: { id: RUN } } as never);
    expect(await why(is)).toContain(
      "person: Nothing was committed, because the files changed after",
    );
  });

  test("a check that ran out of memory is not the agent's doing", async () => {
    g.ending("oom-kill");
    expect(await does("implement").catch((e) => e)).toBeInstanceOf(WorkerOutOfMemory);
    expect(g.calls).toEqual(["plan-1", "implement-1"]);
  });

  test("a check while the kernel killed something else for memory is not the agent's doing either", async () => {
    g.killsForMemory();
    expect(await does("implement").catch((e) => e)).toBeInstanceOf(WorkerOutOfMemory);
    expect(g.calls).toEqual(["plan-1", "implement-1"]);
  });

  test("a check that takes too long is", async () => {
    g.ending("timeout");
    expect(await why(does("implement"))).toMatch(/^person: [\s\S]*did not end within/);
  });

  test("a ticket that was changed meanwhile goes back to its people", async () => {
    tracker.add("ENG-1", { description: "nothing" });
    expect(await why(does("context"))).toStartWith("person: The ticket was changed and can no");
    tracker.add("ENG-1", { description: READY_TEXT });
    const other = why(does("context", { job: { class: "frontend" } }));
    expect(await other).toContain(
      "is now a backend ticket, but the work was started as a frontend ticket",
    );
  });

  test("a ticket that others came to block since goes back too, but not its open work", async () => {
    tracker.add("ENG-1", {
      before: [
        { key: "ENG-2", is: "open" },
        { key: "ENG-3", is: "dropped" },
        { key: "ENG-4", is: "done" },
      ],
    });
    const said = await why(does("context"));
    expect(said).toStartWith(
      "person: The ticket is blocked by others:\n- ENG-2 is not done\n- ENG-3",
    );
    expect(said).not.toContain("ENG-4");
    await does("context", { run: { phase: "follow_up" } });
  });

  test("a part says how long it took, also when it failed, which is when it matters most", async () => {
    let at = 0;
    const said: string[] = [];
    const timed = timing(
      (m) => said.push(m),
      () => at,
    );
    const slow = async (ms: number) => {
      at += ms;
      return "done";
    };
    expect(await timed("clone", () => slow(90_000))).toBe("done");
    const fails = timed("services", async () => {
      await slow(150_000);
      throw new Error("no port");
    });
    await expect(fails).rejects.toThrow("no port");
    expect(said).toEqual(["clone took 1.5 min", "services failed after 2.5 min"]);
  });

  test("the workspace says how long each of its parts took", async () => {
    await does("workspace");
    const parts = logs.flatMap(
      (l) => /^[\w-]+: workspace: ([a-z ]+) took \d+\.\d min$/.exec(l)?.[1] ?? [],
    );
    expect(parts).toEqual([
      "clone and setup",
      "context",
      "services",
      "confinement",
      "logins",
      "graph",
    ]);
  });

  describe("a screen that the plan missed", () => {
    const FILE = "/home/worker/criteria.json";
    const its = { criterion: 1, path: "e2e/page.test.ts", name: "the page is there" };
    beforeEach(() => {
      const [own] = CLASSES as [(typeof CLASSES)[0]];
      classes = [own, { ...own, name: "wide", workspaces: ["apps/api", "apps/web"] }];
      work = { ...WORK, checks: ["sh check.sh apps/api"] };
    });
    const screen = () =>
      put(ws(), {
        "apps/web/page.tsx": "export const a = 1;\n",
        [its.path]: `import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
test("${its.name}", async () => {
  await Bun.write(process.env.RECORDINGS + "/a.webm", Buffer.from("1a45dfa3", "hex"));
  expect(existsSync("apps/web/page.tsx")).toBe(true);
});
`,
      });

    test("is sent back until a test in a browser is named, and then goes through with it", async () => {
      acts["implement-1"] = screen;
      acts["implement-2"] = () => g.write(FILE, JSON.stringify([its]));
      await does();
      expect(g.calls.slice(0, 3)).toEqual(["plan-1", "implement-1", "implement-2"]);
      const again = g.read("/var/lib/agent-factory/calls/implement-2/task");
      expect(again).toContain("`apps/web/page.tsx` is part of what people see");
      expect(again).toMatch(/name it in `[^`]*\/criteria\.json`/);
      const review = events.find((e) => e.step === "review")?.data as unknown as Review;
      expect(review.criteria[0]?.shown.map((s) => s.name)).toEqual(["a is 2", its.name]);
    });

    test.each([
      ["no JSON", "{", "It is not JSON"],
      ["no list", "{}", "It has to be a list of objects"],
      ["no such line", JSON.stringify([{ ...its, criterion: 9 }]), "The ticket has no criterion 9"],
      ["no test", JSON.stringify([{ ...its, path: "apps/api/a.ts" }]), "is no test file"],
      ["too much", `[${" ".repeat(25 * 1024)}]`, "It is longer than 24 KiB."],
    ])("what is named is checked: %s", async (_, text, says) => {
      acts["implement-1"] = () => g.write(FILE, text);
      const said = await why(does());
      expect(said).toStartWith("person: ");
      expect(said).toContain(`\`${FILE}\`: `);
      expect(said).toContain(says);
    });
  });

  describe("plain, the benchmark's control arm", () => {
    test("is one session with the ticket: no plan and no review, and the same checks and guard", async () => {
      const handed = await does("guard", { steps: { plain: true } });
      expect(g.calls).toEqual(["implement-1"]);
      const task = g.read("/var/lib/agent-factory/calls/implement-1/task");
      expect(task).toContain("Do the task");
      expect(task).not.toContain("by this plan");
      expect(task).toContain("`sh check.sh apps/api`");
      expect(handed).toBeUndefined();
      expect(events.map((e) => e.step)).toContain("handback");
    });

    test("is held to the repo's checks as a planned run is", async () => {
      // Its first try leaves a file the checks fail on, its second leaves it again.
      const failing = () => put(ws(), { "apps/api/b.ts": "FAILS\n" });
      acts["implement-1"] = failing;
      acts["implement-2"] = failing;
      expect(await why(does("guard", { steps: { plain: true } }))).toMatch(
        /^person: [\s\S]*check\.sh/,
      );
      expect(g.calls).toEqual(["implement-1", "implement-2"]);
    });

    test("may change what people see: the benchmark's own checks judge it, and no criterion", async () => {
      const [own] = CLASSES as [(typeof CLASSES)[0]];
      classes = [own, { ...own, name: "wide", workspaces: ["apps/api", "apps/web"] }];
      work = { ...WORK, checks: ["sh check.sh apps/api"] };
      acts["implement-1"] = () => put(ws(), { "apps/web/page.tsx": "export const a = 1;\n" });
      await does("guard", { steps: { plain: true } });
      expect(g.calls).toEqual(["implement-1"]);
    });

    test("is held to the guard as a planned run is", async () => {
      acts["implement-1"] = () => put(ws(), { "docs/rules.md": "# Other\n" });
      expect(await why(does("guard", { steps: { plain: true } }))).toMatch(/guard would refuse/);
    });
  });

  test("a change that the ticket does not allow is not pushed", async () => {
    acts["implement-1"] = () => put(ws(), { "docs/rules.md": "# Other\n" });
    // The agent hears it on its first try, and one that leaves it ends the run there.
    expect(await why(does())).toMatch(/^person: [\s\S]*guard would refuse[\s\S]*docs\/rules\.md: /);
    expect(g.calls).not.toContain("review-1");
  });

  // Only Linux turns core dumps off; elsewhere the guard ignores AF_GUARD_LIBC.
  describe.skipIf(process.platform !== "linux")(
    "a guard that cannot run safely here goes to a person, not to the agent",
    () => {
      let was: string | undefined;
      const unsafe = () => {
        process.env.AF_GUARD_LIBC = "libnothere.so.0";
      };
      beforeEach(() => {
        was = process.env.AF_GUARD_LIBC;
      });
      afterEach(() => {
        if (was === undefined) delete process.env.AF_GUARD_LIBC;
        else process.env.AF_GUARD_LIBC = was;
      });

      test("while it works: it is not told to put right what it cannot", async () => {
        unsafe();
        acts["implement-1"] = () => put(ws(), { "apps/api/b.ts": "export const b = 1;\n" });
        expect(await why(does("guard"))).toMatch(
          /^person: [\s\S]*the guard could not turn its core dumps off: libnothere\.so\.0: /,
        );
        expect(g.calls).not.toContain("implement-2");
      });

      test("at the guard step, of a change it would let through", async () => {
        const clone = join(root, "fine");
        git(root, "clone", "-q", mirror, clone);
        git(clone, "checkout", "-q", base);
        put(clone, { "apps/api/b.ts": "export const b = 1;\n" });
        git(clone, "add", "-A");
        git(clone, "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qm", "fine");
        const fine = git(clone, "rev-parse", "HEAD");
        git(clone, "push", "-q", mirror, `${fine}:refs/factory/fine`);
        // Safe until the guard step: the work and its review go as they would.
        const at = { atGuard: { commit: fine }, beforeGuard: unsafe };
        expect(await why(does("guard", at))).toMatch(
          /^person: the guard could not turn its core dumps off: libnothere\.so\.0: /,
        );
        expect(g.calls).toContain("review-1");
      });
    },
  );

  test("the guard step itself refuses a commit that does what it may not", async () => {
    // One that the look while working never saw: the guard step is the gate of what is pushed.
    const clone = join(root, "bad");
    git(root, "clone", "-q", mirror, clone);
    git(clone, "checkout", "-q", base);
    put(clone, { "docs/rules.md": "# Other\n" });
    git(clone, "add", "-A");
    git(clone, "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qm", "bad");
    const bad = git(clone, "rev-parse", "HEAD");
    git(clone, "push", "-q", mirror, `${bad}:refs/factory/bad`);
    expect(await why(does("guard", { atGuard: { commit: bad } }))).toMatch(
      /^person: Nothing was pushed, because the change does something it isn't allowed to:\n- docs\/rules\.md: /,
    );
  });
});

describe("makeWorkspace", () => {
  const make = (over: object = {}) =>
    makeWorkspace({
      ...{ pve: g.client, worker: WORKER, run: RUN, tokens, tokenMinutes: 5, mirror },
      ...{ uploads: join(root, "uploads"), branch: BRANCH, base, work: WORK },
      ...{ main: { branch: "main", commit: base } },
      ...over,
    });
  test("a setup that fails says what it printed", async () => {
    const work = { ...WORK, setup: "echo no such thing; exit 3" };
    expect(await why(make({ work }))).toContain("no such thing");
  });
  test("a scratch folder that the commit does not ignore yet is no part of the change", async () => {
    await make({ work: { ...WORK, scratch: ["apps/new", "scripts/scratch"] } });
    put(ws(), { "apps/new/said.txt": "x\n", "scripts/scratch/said.txt": "x\n" });
    expect(git(ws(), "status", "--porcelain")).toBe("");
    // Only what had to be told, and only that folder.
    expect(readFileSync(ws(".git/info/exclude"), "utf8")).not.toContain("scripts/scratch");
    put(ws(), { "apps/newer/said.txt": "x\n" });
    expect(git(ws(), "status", "--porcelain")).toBe("?? apps/newer/");
  });
  test("a scratch folder with files of the repo is refused, for new ones would be lost", async () => {
    const work = { ...WORK, scratch: ["apps/api"] };
    expect(await why(make({ work }))).toContain("the repo has files in it");
  });
  describe("for a commit of the past, its own bun", () => {
    const PIN = { file: ".tool-versions", pattern: "^bun (\\S+)$" };
    /** Today's bun, and the buns of the past the template has, as scripts that say their version. */
    const buns = (today: string, past: string[]) => {
      said.length = 0;
      g.write("/usr/local/bin/bun", `#!/bin/sh\necho ${today}\n`);
      chmodSync(g.here("/usr/local/bin/bun"), 0o755);
      for (const v of past) {
        g.write(`/opt/bun-past/${v}/bun`, `#!/bin/sh\necho ${v}\n`);
        chmodSync(g.here(`/opt/bun-past/${v}/bun`), 0o755);
      }
    };
    const version = () =>
      Bun.spawnSync([g.here("/usr/local/bin/bun"), "--version"])
        .stdout.toString()
        .trim();
    const said: string[] = [];
    const log = (m: string) => void said.push(m);

    test("is what bun runs, before the setup", async () => {
      buns("1.5.0", ["1.4.5"]);
      base = save({ ".tool-versions": "nodejs 22\nbun 1.4.5\n" });
      const work = { ...WORK, setup: "/usr/local/bin/bun --version > /workspace/setup-bun.txt" };
      await make({ base, work, pastBun: PIN, log });
      expect(version()).toBe("1.4.5");
      expect(said).toContain(`${RUN}: bun 1.4.5, as .tool-versions pins`);
      // The setup's own bun install ran on it too.
      expect(readFileSync(ws("setup-bun.txt"), "utf8").trim()).toBe("1.4.5");
      // Today's is kept for the factory's own tools.
      expect(
        Bun.spawnSync([g.here("/opt/bun-today/bun")])
          .stdout.toString()
          .trim(),
      ).toBe("1.5.0");
    });

    test("is read at the commit it is told, not the one checked out", async () => {
      buns("1.5.0", ["1.4.5"]);
      const caseBase = save({ ".tool-versions": "bun 1.4.5\n" });
      // What a judged commit (an agent's, or the real fix) did to the pin is no matter.
      base = save({ ".tool-versions": "bun 1.5.0\n" });
      await make({ base, pastBun: PIN, pastBunAt: caseBase, log });
      expect(version()).toBe("1.4.5");
    });

    test("is read at a commit the workspace does not have: that stops it", async () => {
      buns("1.5.0", ["1.4.5"]);
      base = save({ ".tool-versions": "bun 1.4.5\n" });
      const gone = "0123456789abcdef0123456789abcdef01234567";
      expect(await why(make({ base, pastBun: PIN, pastBunAt: gone, log }))).toContain(gone);
      expect(version()).toBe("1.5.0");
    });

    test("that the template lacks is its own error, which trying again cannot mend", async () => {
      buns("1.5.0", []);
      base = save({ ".tool-versions": "bun 1.3.0\n" });
      const e = await make({ base, pastBun: PIN, log }).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(MissingBun);
    });

    test("is read past a mark and Windows line ends", async () => {
      buns("1.5.0", ["1.4.5"]);
      base = save({ ".tool-versions": "\ufeffnodejs 22\r\nbun 1.4.5\r\n" });
      await make({ base, pastBun: PIN, log });
      expect(version()).toBe("1.4.5");
    });

    test("that names bun in a shape the pattern does not read stops it", async () => {
      buns("1.5.0", ["1.4.5"]);
      base = save({ ".tool-versions": "bun 1.4.5 \n" });
      expect(await why(make({ base, pastBun: PIN, log }))).toContain('names bun as "bun 1.4.5"');
      expect(version()).toBe("1.5.0");
    });

    test("is a folder at the commit it is told: that stops it, and is not taken for no pin", async () => {
      buns("1.5.0", ["1.4.5"]);
      const caseBase = save({ ".tool-versions/x": "bun 1.4.5\n" });
      base = save({ "docs/more.md": "x\n" });
      // git's own listing of it, which the script's text does not hold.
      expect(await why(make({ base, pastBun: PIN, pastBunAt: caseBase, log }))).toMatch(
        /is no file: 040000 tree /,
      );
      expect(said.some((l) => l.includes("its bun is not set"))).toBe(false);
    });

    test("that the commit it is told has no file of is no pin", async () => {
      buns("1.5.0", ["1.4.5"]);
      const caseBase = save({ "docs/more.md": "y\n" });
      base = save({ ".tool-versions": "bun 1.4.5\n" });
      await make({ base, pastBun: PIN, pastBunAt: caseBase, log });
      expect(version()).toBe("1.5.0");
      expect(said.some((l) => l.includes("there is no .tool-versions"))).toBe(true);
    });

    test("that names two buns stops it", async () => {
      buns("1.5.0", ["1.4.5", "1.4.2"]);
      base = save({ ".tool-versions": "bun 1.4.5\nbun 1.4.2\n" });
      expect(await why(make({ base, pastBun: PIN, log }))).toContain("bun in .tool-versions");
      expect(version()).toBe("1.5.0");
    });

    test("that cannot be read stops it, and is not taken for no pin", async () => {
      buns("1.5.0", ["1.4.5"]);
      // A folder where the file should be: cat fails, for a reason that is not "none there".
      base = save({ ".tool-versions/x": "bun 1.4.5\n" });
      expect(await why(make({ base, pastBun: PIN, log }))).toContain("Is a directory");
      expect(said.some((l) => l.includes("its bun is not set"))).toBe(false);
    });

    test("that the template does not have stops it, and says how to add it", async () => {
      buns("1.5.0", []);
      base = save({ ".tool-versions": "bun 1.3.0\n" });
      expect(await why(make({ base, pastBun: PIN, log }))).toContain(
        "the commit pins bun 1.3.0, which this template does not have",
      );
    });

    test("that is today's already leaves today's", async () => {
      buns("1.5.0", ["1.4.5"]);
      base = save({ ".tool-versions": "bun 1.5.0\n" });
      await make({ base, pastBun: PIN, log });
      expect(version()).toBe("1.5.0");
      expect(said).toContain(`${RUN}: bun 1.5.0, as .tool-versions pins`);
    });

    test("that is not pinned at all leaves today's, and says so", async () => {
      buns("1.5.0", ["1.4.5"]);
      base = save({ ".tool-versions": "nodejs 22\n" });
      await make({ base, pastBun: PIN, log });
      expect(version()).toBe("1.5.0");
      expect(said.some((l) => l.includes("its bun is not set"))).toBe(true);
    });
  });

  describe("for a commit of the past, its own playwright's browsers", () => {
    const PW = { file: "apps/worker/package.json", pattern: '"playwright": "([^"]+)"' };
    const pkg = (v: string) => JSON.stringify({ dependencies: { playwright: v } }, null, 2);
    const said: string[] = [];
    const log = (m: string) => void said.push(m);
    const has = (...versions: string[]) => {
      said.length = 0;
      g.write("/opt/ms-playwright/.agent-factory-versions", `${versions.join("\n")}\n`);
    };
    const caught = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (x: unknown) => x,
      );

    test("goes on when the template has that version's browsers", async () => {
      has("1.66.1", "1.65.0");
      base = save({ "apps/worker/package.json": pkg("1.65.0") });
      await make({ base, pastPlaywright: PW, log });
      expect(said).toContain(
        `${RUN}: playwright 1.65.0, as apps/worker/package.json pins, has its browsers`,
      );
    });

    test("stops, and is not tried again, when the template lacks them", async () => {
      has("1.66.1");
      base = save({ "apps/worker/package.json": pkg("1.64.0") });
      const e = await caught(make({ base, pastPlaywright: PW, log }));
      expect(e).toBeInstanceOf(MissingPlaywright);
      expect(e).toBeInstanceOf(MissingFromTemplate);
      expect((e as Error).message).toContain("playwright 1.64.0");
      expect((e as Error).message).toContain("toolchain.past_playwright");
    });

    test("stops when the template does not list its versions (built before the list)", async () => {
      said.length = 0;
      rmSync(g.here("/opt/ms-playwright/.agent-factory-versions"), { force: true });
      base = save({ "apps/worker/package.json": pkg("1.65.0") });
      const e = await caught(make({ base, pastPlaywright: PW, log }));
      expect(e).toBeInstanceOf(MissingPlaywright);
      expect((e as Error).message).toContain("rebuild it");
    });

    test("is read at the commit it is told, not the one checked out", async () => {
      has("1.65.0");
      const caseBase = save({ "apps/worker/package.json": pkg("1.65.0") });
      base = save({ "apps/worker/package.json": pkg("1.99.0") });
      await make({ base, pastPlaywright: PW, pastBunAt: caseBase, log });
      expect(said.some((l) => l.includes("playwright 1.65.0"))).toBe(true);
    });

    test("that is not pinned leaves today's browsers, and says so", async () => {
      has("1.66.1");
      base = save({ "README.md": "no worker here\n" });
      await make({ base, pastPlaywright: PW, log });
      expect(said.some((l) => l.includes("its playwright is not pinned"))).toBe(true);
    });

    test("a pin that is no plain version stops it", async () => {
      has("1.66.1");
      base = save({ "apps/worker/package.json": pkg("^1.65.0") });
      expect(await why(make({ base, pastPlaywright: PW, log }))).toContain(
        "is not a plain version",
      );
    });
  });

  test("a manifest without the target's commit is refused", async () => {
    g.write("/etc/agent-factory/manifest.json", "{}");
    expect(await why(make())).toContain("commit");
  });
  test("a file that is not there is asked for twice, and no command shows a token", async () => {
    const write = g.write.bind(g);
    const modes: number[] = [];
    g.write = (path, text) => {
      if (text.includes("Bearer")) modes.push(statSync(g.here(path)).mode & 0o777);
      write(path, text);
    };
    const o = { pve: g.client, worker: WORKER, run: RUN, tokens, tokenMinutes: 5 };
    expect(await why(fetchSource(o, "/var/lib/agent-factory/x"))).toContain("22");
    expect(logs.filter((l) => l.includes(`download ${RUN}/source`))).toHaveLength(2);
    expect(g.commands.join("\n")).not.toContain("Bearer");
    // Closed to the agent's user before the token is in it.
    expect(modes).toEqual([0o600, 0o600]);
  });
});

test("a file that did arrive is not handed over again when only the answer was lost", async () => {
  const handler = uploads();
  let lost = 0;
  server.reload({
    fetch: async (req) => {
      const is = await handler(req);
      return is.status === 201 && lost++ === 0 ? new Response("", { status: 502 }) : is;
    },
  });
  g.write("/var/lib/agent-factory/x", "all of it");
  const o = { pve: g.client, worker: WORKER, run: RUN, tokens, tokenMinutes: 5 };
  await handOver(o, "bundle", "/var/lib/agent-factory/x");
  expect(lost).toBe(1);
  expect(await Bun.file(join(root, "uploads", RUN, "bundle")).text()).toBe("all of it");
  // One that was there before the first try is not this one.
  expect(await why(handOver(o, "bundle", "/var/lib/agent-factory/x"))).toContain("409");
});

describe("recordings", () => {
  const of = (text: string) => ({
    sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    bytes: Buffer.byteLength(text),
  });
  const bring = (list: Recording[]) =>
    bringRecordings(
      {
        ...{ pve: g.client, worker: WORKER, run: RUN, tokens, tokenMinutes: 5 },
        uploads: join(root, "uploads"),
      },
      list,
    );
  const here = () => readdirSync(join(root, "uploads", RUN)).sort();

  test("arrive each under its hash, and one that shows two criteria comes once", async () => {
    const [a, b] = [of("the first\n"), of("\0second")];
    g.write(recordingFile(a), "the first\n");
    g.write(recordingFile(b), "\0second");
    await bring([a, b, a]);
    expect(here()).toEqual([`${a.sha256}.webm`, `${b.sha256}.webm`].sort());
    for (const [r, text] of [
      [a, "the first\n"],
      [b, "\0second"],
    ] as const)
      expect(await Bun.file(recordingHere(join(root, "uploads"), RUN, r.sha256)).text()).toBe(text);
  });

  test("that are not what was kept are an error", async () => {
    const a = of("as it was");
    g.write(recordingFile(a), "as it is.");
    await expect(bring([a])).rejects.toThrow("did not arrive as it was kept");
  });

  test("are asked for by nobody when there are none", async () => {
    await bring([]);
    expect(g.commands).toEqual([]);
  });

  test("go from a browser's test into the hand-back and the pull request's text", async () => {
    const E2E = "e2e/a.test.ts";
    const test = { path: E2E, name: "the page says 2" };
    acts["plan-1"] = () => {
      const file = "/home/worker/plan.json";
      const plan = JSON.parse(g.read(file));
      plan.files.push(E2E);
      plan.tests.push({ path: E2E, shows: "the page" });
      plan.criteria.push({ criterion: 1, ...test });
      g.write(file, JSON.stringify(plan));
    };
    acts["implement-1"] = () =>
      put(ws(), {
        [E2E]: `import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { a } from "../apps/api/a";
test("${test.name}", () => {
  expect(a).toBeGreaterThan(1);
  writeFileSync(process.env.RECORDINGS + "/page.webm", Buffer.from("1a45dfa3", "hex"));
});
`,
      });
    await does();
    const data = events.find((e) => e.step === "handback")?.data ?? {};
    const { commit = "", body, attached } = data as Partial<HandedBack>;
    const sha256 = new Bun.CryptoHasher("sha256").update("1a45dfa3", "hex").digest("hex");
    const name = `criterion-1-${commit.slice(0, 10)}-1.webm`;
    expect(attached).toEqual([{ criterion: 1, name, sha256 }]);
    expect(body).toContain(`   - Recorded in a browser, attached as \`${name}\`.\n`);
    expect(here()).toContain(`${sha256}.webm`);
    expect(here()).not.toContain("recordings");
  });
});

test("a commit on an open pull request tells the hook where its branch is", async () => {
  await does("workspace");
  put(ws(), { "apps/api/a.ts": "export const a = 2;\n" });
  mkdirSync(join(root, "lib/commit-home"), { recursive: true });
  git(ws(), "add", "-A");
  const tree = git(ws(), "write-tree");
  const o = { pve: g.client, worker: WORKER, base, branch: BRANCH, was: base };
  const made = await commitTree({ ...o, message: "m", author: AUTHOR, hooks: HOOKS }, tree);
  if ("problem" in made) throw new Error(made.problem);
  expect(g.read("/workspace/.git/pushed")).toContain(`${made.commit} refs/heads/${BRANCH} ${base}`);

  // What git itself cannot do is no word of the hooks.
  git(ws(), "checkout", "-q", "--detach");
  git(ws(), "branch", "-qD", BRANCH);
  git(ws(), "branch", `${BRANCH}/x`);
  const again = commitTree({ ...o, message: "m", author: AUTHOR, hooks: HOOKS }, tree);
  expect(await why(again)).toContain("cannot lock ref");
});

describe("a transcript", () => {
  const CALLS = "/var/lib/agent-factory/calls";
  const dir = () => join(root, "transcripts");
  const bring = async () => {
    const o = { pve: g.client, worker: WORKER, run: RUN, tokens, tokenMinutes: 5 };
    const file = await bringTranscript({ ...o, uploads: join(root, "uploads") }, dir());
    const text = new TextDecoder().decode(Bun.gunzipSync(await Bun.file(file).bytes()));
    return { file, text };
  };

  test("that is long is cut at a line, and is closed to others", async () => {
    const lines = `${"o".repeat(99)}\n`.repeat(50_000);
    // The cut is in the middle of it, and half of it nothing would find.
    const at = lines.length - 4 * 1024 * 1024 - SECRET.length / 2;
    g.write(`${CALLS}/plan-1/task`, "t");
    g.write(
      `${CALLS}/plan-1/out`,
      `${lines.slice(0, at)}${SECRET}${lines.slice(at + SECRET.length)}`,
    );
    const { file, text } = await bring();
    expect(text).toContain("5000000 bytes, the lines in the last 4194304 of them =====\nooo");
    expect(text).not.toContain(SECRET.slice(-10));
    expect(text.length).toBeLessThan(4.1 * 1024 * 1024);
    expect(text.length).toBeGreaterThan(4 * 1024 * 1024 - 200);
    // In the worker, the credential is in it.
    for (const path of [file, g.here("/var/lib/agent-factory/transcript")])
      expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("is brought though a call cannot be ended, and the log says so", async () => {
    const run = g.client.post.bind(g.client);
    g.client.post = (async (path: string, body?: Record<string, unknown>) => {
      if (String(body?.command).includes("af-*.service")) throw new Error("no answer");
      return run(path, body);
    }) as typeof g.client.post;
    await does();
    expect(logs.join("\n")).toContain("a call of its agent may still run: ");
    expect(existsSync(join(dir(), `${RUN}.txt.gz`))).toBe(true);
  });

  test("has the call that never started, and is there without any", async () => {
    mkdirSync(join(root, "lib"));
    expect((await bring()).text).toBe("No agent was called.\n");
    rmSync(join(root, "uploads", RUN), { recursive: true });
    g.write(`${CALLS}/plan-1/task`, "what to do");
    g.write(`${CALLS}/plan-1/out`, "");
    expect((await bring()).text).toContain("what to do");
  });

  test("goes when it is older than it may be, and nothing else does", async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000);
    put(dir(), { "old.txt.gz": "x", "torn.txt.gz.part": "x", "mine.md": "x", "new.txt.gz": "x" });
    for (const name of ["old.txt.gz", "torn.txt.gz.part", "mine.md"])
      utimesSync(join(dir(), name), old, old);
    await dropOldTranscripts({ dir: dir(), keepDays: 30 }, Date.now());
    expect(readdirSync(dir()).sort()).toEqual(["mine.md", "new.txt.gz"]);
  });

  test("is not called lost when an old one cannot go", async () => {
    mkdirSync(join(dir(), "old.txt.gz", "x"), { recursive: true });
    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000);
    utimesSync(join(dir(), "old.txt.gz"), old, old);
    await does();
    expect(existsSync(join(dir(), `${RUN}.txt.gz`))).toBe(true);
    expect(logs.join("\n")).toContain("old transcripts are still there: ");
  });
});

describe("the config", () => {
  test("is read", async () => {
    const { scratch, checks, evidence } = parseWorkConfig(await yaml("targets/example.yaml"));
    expect(scratch).toEqual(["tmp"]);
    expect(checks.join()).toContain("{workspace}");
    const target = parseWorkConfig(await yaml("targets/example.yaml"));
    expect(target.checksCover).toBe("package.json");
    const own = target.workspaceChecks ?? {};
    // A workspace the check of every workspace cannot run has its own list, an empty one too.
    expect(own.docs).toEqual(["bun scripts/check-docs.ts"]);
    expect(own.e2e).toEqual([]);
    expect(checkCommands(target, ["apps/web"])).toEqual(["bun test --cwd apps/web"]);
    expect(checkCommands(target, ["docs"])).toEqual(["bun scripts/check-docs.ts"]);
    // One line for the shell, with each of its three words in quotes.
    expect(evidence.test).toMatch(/ bun test .*"\.\/\$1" -t "\$2" .*"\$3"$/);
    const { transcripts } = (await yaml("factory.yaml")).dispatcher as { transcripts: unknown };
    expect(parseTranscriptsConfig(transcripts).keepDays).toBe(30);
  });
  const work = {
    setup: "a",
    scratch: ["b"],
    checks: ["c"],
    check_minutes: 5,
    evidence: WORK.evidence,
  };
  test.each([
    [{ setup: "" }, "work.setup"],
    [{ setup: "a\nb" }, "work.setup"],
    [{ scratch: ["../x"] }, "work.scratch"],
    [{ scratch: undefined }, "work.scratch"],
    [{ checks: [] }, "work.checks"],
    [{ check_minutes: 0 }, "work.check_minutes"],
    [{ evidence: undefined }, "work.evidence"],
    [{ workspace_checks: ["docs"] }, "work.workspace_checks"],
    [{ workspace_checks: { "../x": [] } }, "work.workspace_checks"],
    [{ workspace_checks: { docs: [""] } }, "work.workspace_checks.docs"],
    [{ workspace_checks: { docs: "bun a" } }, "work.workspace_checks.docs"],
    [{ checks_cover: "../x.sh" }, "work.checks_cover"],
  ])("%j is refused", (over, says) => {
    expect(() => parseWorkConfig({ work: { ...work, ...over } })).toThrow(says);
  });
  test.each([
    [{ dir: "x", keep_days: 3 }, "transcripts.dir"],
    [{ dir: "/a/../b", keep_days: 3 }, "transcripts.dir"],
    [{ dir: "/a", keep_days: 0 }, "transcripts.keep_days"],
    [undefined, "transcripts.dir"],
  ])("%j is refused", (raw, says) => {
    expect(() => parseTranscriptsConfig(raw)).toThrow(says);
  });
});

test("a workspace may have checks of its own, or none beside the hooks and CI", () => {
  const work = {
    checks: ["sh check.sh {workspace}", "sh lint.sh"],
    workspaceChecks: { docs: ["bun guide.ts"], e2e: [] },
  };
  // A check of the whole repo is every workspace's, whatever else it has.
  expect(checkCommands(work, ["docs"])).toEqual(["bun guide.ts", "sh lint.sh"]);
  expect(checkCommands(work, ["e2e"])).toEqual(["sh lint.sh"]);
  expect(checkCommands({ ...work, checks: ["sh check.sh {workspace}"] }, ["e2e"])).toEqual([]);
  expect(checkCommands(work, ["docs", "apps/api"])).toEqual([
    "bun guide.ts",
    "sh check.sh apps/api",
    "sh lint.sh",
  ]);
});

test("a ticket of several workspaces has each one's checks, and one that names none once", () => {
  const work = { checks: ["sh check.sh {workspace}", "sh lint.sh"] };
  expect(checkCommands(work, ["apps/api", "apps/web"])).toEqual([
    "sh check.sh apps/api",
    "sh check.sh apps/web",
    "sh lint.sh",
  ]);
  expect(checkCommands(work, ["apps/api"])).toEqual(["sh check.sh apps/api", "sh lint.sh"]);
  // None would be no checks at all, and a change that nothing checked.
  expect(() => checkCommands(work, [])).toThrow("names no workspace to check");
});

test("a run whose kept ticket names no workspace is a person's, and never tried again", () => {
  expect(keptSpec({ workspace: "apps/api", acceptance: [] })).toEqual({
    workspaces: ["apps/api"],
    acceptance: [],
  });
  const spoilt = () => keptSpec({ acceptance: [] });
  expect(spoilt).toThrow(NeedsPerson);
  expect(spoilt).toThrow("names no workspace");
});
