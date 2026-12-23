import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentResult } from "@agent-factory/adapters";
import { UpstreamFailed } from "../agent-call";
import type { Shown } from "../evidence";
import type { Phase } from "../phases";
import { missingReviews } from "../review";
import { reviewPhase } from "../review-phase";
import { NeedsPerson } from "../runner";
import { FakeGuest, type Started, WORKER } from "./fake-guest";

/** A real repo, with one commit and the implementer's change on top. */
let repo: string;
let base: string;
const at = (name: string) => join(repo, name);
const put = (name: string, text: string) => writeFileSync(at(name), text);
const read = (name: string) => readFileSync(at(name), "utf8");
const git = (...args: string[]) => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const r = Bun.spawnSync(["git", "-C", repo, ...who, ...args]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "af-review-"));
  git("init", "-q");
  put(".gitignore", "*.log\n");
  put("a.ts", "old\n");
  put("kept.log", "tracked, though ignored\n");
  git("add", "-f", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  put("a.ts", "new\n");
  put("b.ts", "added\n");
  verdicts = [];
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const FOUND = "/home/worker/findings.json";
const ANSWERED = "/home/worker/answers.json";
const JUDGED = "/home/worker/verdicts.json";
const bug = { file: "a.ts", line: 1, severity: "bug", summary: "it is wrong" };
const plan = {
  files: ["a.ts"],
  symbols: [],
  tests: [],
  criteria: [],
  invariants: [],
  risks: ["a slow queue"],
  decisions: [],
};

type Act = (call: Started, files: Record<string, string>) => AgentResult | undefined;
const adapter: AgentAdapter = {
  id: "codex",
  command: () => ({ argv: ["agent"], env: {} }),
  read: (output) => JSON.parse(output),
};
const judges =
  (...met: boolean[]): Act =>
  (_, files) => {
    const all = met.map((is, i) => ({ criterion: i + 1, met: is, why: `why ${i + 1}` }));
    files[JUDGED] = JSON.stringify({ criteria: all });
    return undefined;
  };
const isJudge = (c?: Started) => c?.task.includes("You judge whether a change does") ?? false;
/** Each call in turn but the judge's; by default a reviewer finds nothing. The judge says yes unless told otherwise. */
function play(...acts: (Act | undefined)[]) {
  const nothing: Act = (_, files) => {
    files[FOUND] = JSON.stringify({ findings: [] });
    return undefined;
  };
  let n = 0;
  const g = new FakeGuest((call, files) => {
    if (isJudge(call)) {
      const judge = verdicts.shift() ?? judges(true, true);
      return { out: JSON.stringify(judge(call, files) ?? { status: "ok" }) };
    }
    const said = (acts[n++] ?? nothing)(call, files) ?? { status: "ok" };
    return { out: JSON.stringify(said) };
  });
  g.workspace = repo;
  return g;
}
let verdicts: Act[] = [];
const finds =
  (...found: object[]): Act =>
  (_, files) => {
    files[FOUND] = JSON.stringify({ findings: found });
    return undefined;
  };
const answers =
  (change: () => void, ...fixed: boolean[]): Act =>
  (_, files) => {
    change();
    const all = fixed.map((is, i) => ({ finding: i + 1, fixed: is, what: `answer ${i + 1}` }));
    files[ANSWERED] = JSON.stringify({ answers: all });
    return undefined;
  };

const run = (g: FakeGuest, over: Partial<Parameters<typeof reviewPhase>[0]> = {}) => {
  const implementer: Phase = {
    ...{ pve: g.client, worker: WORKER, adapter, call: { model: "m" } },
    ...{ minutes: 10, signal: new AbortController().signal, called: () => {} },
  };
  const other = { ...implementer, credentialFile: "/run/other.env" };
  return reviewPhase({
    ...{ implementer, plan, base },
    reviewAs: (act) => act(other, "p2"),
    usersOf: async (from, to) => (from === base ? `- uses of ${from} ${to}\n` : ""),
    notLookedUp: async () => [],
    ...{ acceptance: ["a is new", "b is there"], forkedFrom: base },
    evidence: async () => SHOWN,
    checks: ["sh check.sh app"],
    ...over,
  });
};
const SHOWN: Shown[] = [
  { criterion: 1, path: "a.test.ts", name: "a is new", before: "failed", said: "```old" },
  {
    ...{ criterion: 2, path: "b.test.ts", name: "b is", before: "unrun", said: "" },
    recordings: [{ sha256: "c", bytes: 1 }],
  },
];
/** Of all calls, and of those that are not the judge's. */
const names = (g: FakeGuest) => g.started.map((c) => c.unit);
const others = (g: FakeGuest) => g.started.filter((c) => !isJudge(c));
const trees = (c?: Started) => /git diff (\S+) (\S+)`/.exec(c?.task ?? "")?.slice(1) ?? [];

describe("reviewPhase", () => {
  test("without findings both read the whole change, and nobody reads nothing", async () => {
    const g = play();
    git("add", "a.ts");
    const review = await run(g);
    // It looks with an index of its own.
    expect(git("status", "--porcelain")).toBe("M  a.ts\n?? b.ts");
    expect(names(g)).toEqual(["af-review-1", "af-review-2", "af-review-3"]);
    const [code, silent, judge] = g.started;
    expect(isJudge(judge)).toBe(true);
    expect(code?.task).toContain("You are the code reviewer");
    expect(code?.task).toContain("only restates the implementation");
    expect(silent?.task).toContain("You are the silent-failure hunter");
    for (const part of [
      "system-prompt.md",
      "a slow queue",
      "shows the whole change.",
      '"severity"',
    ])
      expect(code?.task).toContain(part);
    const [from = "", to = ""] = trees(code);
    expect(from).toBe(base);
    expect(trees(silent)).toEqual([from, to]);
    for (const c of [code, silent]) expect(c?.task).toContain(`\n- uses of ${from} ${to}\n`);
    // A new file is in it, one that git ignores is not, and one that is tracked all the same stays.
    expect(git("diff", "--name-status", from, to)).toBe("M\ta.ts\nA\tb.ts");
    expect(code?.script).toContain("EnvironmentFile=/run/other.env");
    const none = { findings: [], profile: "p2" };
    expect(review.passes).toEqual([
      { pass: 1, reviewer: "code", ...none },
      { pass: 1, reviewer: "silent-failure", ...none },
      { pass: 1, reviewer: "criteria", ...none },
      { pass: 2, reviewer: "code", findings: [], profile: null },
      { pass: 2, reviewer: "silent-failure", findings: [], profile: null },
      { pass: 2, reviewer: "criteria", findings: [], profile: null },
    ]);
    expect(missingReviews(review)).toEqual([]);
    expect(review.tree).toBe(to);
  });

  test("the second pass reads the fix only, its bugs are fixed, and there is no third", async () => {
    const minor = { ...bug, severity: "minor", summary: "a better name" };
    const late = { file: "b.ts", summary: "the fix broke it" };
    const g = play(
      finds(bug),
      finds(minor),
      answers(() => put("a.ts", "fixed\n"), true, false),
      undefined,
      finds(late),
      answers(() => put("b.ts", "fixed too\n"), true),
    );
    const review = await run(g);
    expect(names(g)).toEqual([
      ...["af-review-1", "af-review-2", "af-review-3", "af-fix-4"],
      ...["af-review-5", "af-review-6", "af-review-7", "af-fix-8"],
      // What the last fix changed is judged too, and by nobody else.
      "af-review-9",
    ]);
    const [first, , fix, second, , last] = others(g);
    expect(fix?.script).toContain("EnvironmentFile=/run/agent-factory/credential.env");
    for (const part of ["it is wrong", "a better name", "write a test first", "reviewed once more"])
      expect(fix?.task).toContain(part);
    const [from = "", to = ""] = trees(second);
    expect(from).toBe(trees(first)[1] as string);
    expect(git("diff", from, to)).toContain("-new\n+fixed");
    expect(git("diff", "--name-only", from, to)).toBe("a.ts");
    for (const part of ["report only bugs", "answer 2"]) expect(second?.task).toContain(part);
    expect(second?.task).not.toContain('"severity": "bug, or');
    expect(last?.task).toContain("the fix broke it");
    expect(last?.task).toContain("This was the last review");
    const said = (i: number, fixed: boolean) => ({ answer: { fixed, what: `answer ${i}` } });
    expect(review.passes.map((p) => p.findings)).toEqual([
      [{ ...bug, ...said(1, true) }],
      [{ ...minor, ...said(2, false) }],
      [],
      [],
      [{ ...late, severity: "bug", ...said(1, true) }],
      [],
    ] as never);
    expect(missingReviews(review)).toEqual([]);
    expect(read("b.ts")).toBe("fixed too\n");
    // What may be pushed is what there is after the last fix.
    git("add", "--all");
    expect(review.tree).toBe(git("write-tree"));
  });

  test("findings that led to no change leave the second pass nothing to read", async () => {
    const g = play(
      finds(bug),
      undefined,
      answers(() => {}, false),
    );
    const review = await run(g);
    expect(others(g)).toHaveLength(3);
    expect(review.passes.slice(3).map((p) => p.profile)).toEqual([null, null, null]);
    expect(missingReviews(review)).toEqual([]);
  });

  test("the judge reads the whole pull request's change and the evidence, in words of its own", async () => {
    const fork = git("rev-parse", "HEAD~0");
    const fixed = answers(() => put("a.ts", "fixed\n"), true);
    const g = play(finds(bug), undefined, fixed);
    const review = await run(g, { forkedFrom: fork });
    const [first, second] = g.started.filter(isJudge);
    const [from, to] = trees(first);
    expect(from).toBe(fork);
    // In the second pass the whole of it again.
    expect(trees(second)).toEqual([fork, review.tree]);
    expect(to).not.toBe(review.tree);
    for (const part of [
      "### Criterion 1: \"a is new\" in `a.test.ts`\n\nIt failed. The last it printed:\n\n```text\n'''old\n",
      "It did not get to run: something that its file needs was not there, or a hook failed. The last it printed:\n\n```text\nnothing\n```\n\nWith the change its browser was recorded",
      '"criteria"',
    ])
      expect(first?.task).toContain(part);
    expect(first?.task.match(/was recorded/g)).toHaveLength(1);
    expect(first?.task).not.toContain("a slow queue");
    expect(first?.script).toContain("EnvironmentFile=/run/other.env");
    expect(review.criteria).toEqual([
      {
        ...{ criterion: 1, met: true, why: "why 1" },
        shown: [{ path: "a.test.ts", name: "a is new", before: "failed" }],
      },
      {
        ...{ criterion: 2, met: true, why: "why 2" },
        shown: [
          {
            ...{ path: "b.test.ts", name: "b is", before: "unrun" },
            recordings: [{ sha256: "c", bytes: 1 }],
          },
        ],
      },
    ]);
  });

  test("where the tests are the work, the judge is told when such a line is met", async () => {
    const told = async (before: Shown["before"]) => {
      const g = play();
      const evidence = async () => SHOWN.map((s) => ({ ...s, before }));
      await run(g, { evidence });
      return g.started
        .filter(isJudge)
        .map((c) => c.task)
        .join();
    };
    for (const before of ["absent", "skipped"] as const)
      expect(await told(before)).toContain("This task is about tests alone");
    for (const before of ["failed", "unrun"] as const)
      expect(await told(before)).not.toContain("tests alone");
  });

  test("a criterion that is not met is a bug of the first pass, and ends the second", async () => {
    const fixed = answers(() => put("a.ts", "fixed\n"), true);
    verdicts = [judges(true, false), judges(true, true)];
    let review = await run(play(undefined, undefined, fixed));
    expect(review.passes[2]?.findings).toEqual([
      {
        ...{ file: "b.test.ts", severity: "bug" },
        summary: 'Criterion 2, "b is there", is not met. why 2',
        answer: { fixed: true, what: "answer 1" },
      },
    ]);
    expect(missingReviews(review)).toEqual([]);

    verdicts = [judges(true, true), judges(false, true)];
    put("a.ts", "new\n");
    const g = play(finds(bug), undefined, fixed);
    const e = await run(g).catch((e) => e);
    expect(e).toBeInstanceOf(NeedsPerson);
    expect(e.message).toEndWith('\n- Criterion 1, "a is new", is not met. why 1');
    // Nobody is asked for another fix.
    expect(names(g).at(-1)).toBe("af-review-7");

    // Nor is one that the last fix undid.
    verdicts = [judges(true, true), judges(true, true), judges(true, false)];
    put("a.ts", "new\n");
    const late = finds({ file: "a.ts", summary: "the fix broke it" });
    const again = answers(() => put("a.ts", "fixed again\n"), true);
    const last = await run(play(finds(bug), undefined, fixed, late, undefined, again)).catch(
      (e) => e,
    );
    expect(last).toBeInstanceOf(NeedsPerson);
    expect(last.message).toContain('Criterion 2, "b is there", is not met');

    verdicts = [judges(true, false)];
    put("a.ts", "new\n");
    const no = answers(() => {}, false);
    await expect(run(play(undefined, undefined, no))).rejects.toBeInstanceOf(NeedsPerson);
    verdicts = [];
    review = await run(play());
    expect(missingReviews(review)).toEqual([]);
  });

  test("a judge that leaves one out is asked again, and what it changed is put back", async () => {
    verdicts = [
      (call, files) => {
        put("a.ts", "spoiled\n");
        return judges(true)(call, files);
      },
    ];
    const g = play();
    await run(g);
    expect(names(g)).toEqual(["af-review-1", "af-review-2", "af-review-3", "af-review-4"]);
    expect(g.started[3]?.task).toContain("Criterion 2 needs one verdict");
    expect(read("a.ts")).toBe("new\n");
  });

  test("without evidence nobody judges", async () => {
    const g = play();
    const none = () => Promise.reject(new NeedsPerson("it shows nothing"));
    await expect(run(g, { evidence: none })).rejects.toThrow("it shows nothing");
    expect(g.started.some(isJudge)).toBe(false);
  });

  test("what a reviewer changed is put back, also when its call failed", async () => {
    git("add", "b.ts");
    put("note.log", "ignored");
    chmodSync(at("b.ts"), 0o755);
    const spoil: Act = (_, files) => {
      put("a.ts", "spoiled\n");
      rmSync(at("b.ts"));
      rmSync(at("kept.log"));
      put("c.ts", "stray\n");
      put(".gitignore", "*.log\nd.ts\n");
      put("d.ts", "hidden\n");
      git("add", "--all");
      git("commit", "-qm", "mine", "--allow-empty");
      files[FOUND] = JSON.stringify({ findings: [] });
      return undefined;
    };
    const holds = () => {
      expect([read("a.ts"), read("b.ts")]).toEqual(["new\n", "added\n"]);
      expect(read("kept.log")).toBe("tracked, though ignored\n");
      expect([existsSync(at("c.ts")), existsSync(at("d.ts"))]).toEqual([false, false]);
      expect(read("note.log")).toBe("ignored");
      expect(Bun.file(at("b.ts")).size).toBe(6);
    };
    const g = play(spoil);
    await run(g);
    holds();
    expect(trees(g.started[0])).toEqual(trees(g.started[1]));
    expect(git("ls-tree", trees(g.started[0])[1] as string, "b.ts")).toStartWith("100755");
    const down: AgentResult = { status: "upstream_error", why: "busy", needsPerson: false };
    const e = await run(
      play((c, files) => {
        spoil(c, files);
        return down;
      }),
    ).catch((e) => e);
    expect(e).toBeInstanceOf(UpstreamFailed);
    holds();
  });

  test("a reviewer's second try finds the workspace as the first did", async () => {
    let found = "";
    const g = play(
      () => {
        put("a.ts", "spoiled\n");
        return undefined;
      },
      (call, files) => {
        found = read("a.ts");
        return finds()(call, files);
      },
    );
    await run(g);
    expect(found).toBe("new\n");
  });

  test("a file that cannot be read any more is put back too", async () => {
    const g = play((call, files) => {
      chmodSync(at("a.ts"), 0);
      return finds()(call, files);
    });
    await run(g);
    expect(read("a.ts")).toBe("new\n");
  });

  test("what failed while putting it back stays the cause, so a guest agent fault is told as one", async () => {
    const g = play((call, files) => {
      // The workspace cannot be read or written at all once the reviewer is done.
      rmSync(join(repo, ".git", "index"), { force: true });
      writeFileSync(join(repo, ".git", "HEAD"), "not a ref\n");
      return finds()(call, files);
    });
    const e = await run(g).catch((x) => x);
    expect(e.message).toContain("could not be put back");
    expect(e.cause).toBeInstanceOf(Error);
  });

  test("what cannot be put back ends the run, and says how the call had ended", async () => {
    chmodSync(at("b.ts"), 0o755);
    const g = play(() => {
      // From then on git takes every file for one that cannot be run.
      git("config", "core.fileMode", "false");
      return { status: "upstream_error", why: "it is down", needsPerson: false };
    });
    const e = await run(g).catch((e) => e);
    // Whose doing it was decides who waits.
    expect(e).toBeInstanceOf(UpstreamFailed);
    expect(e.message).toContain("what the code reviewer changed could not be put back: ");
    expect(e.message).toContain(", after: ");
    expect(e.message).toContain("it is down");
  });

  test("a part that is done again has names of its own", async () => {
    const down: AgentResult = { status: "upstream_error", why: "busy", needsPerson: false };
    const g = play(() => down);
    const reviewAs: Parameters<typeof reviewPhase>[0]["reviewAs"] = (act) => {
      const as = {
        ...{ pve: g.client, worker: WORKER, adapter, call: { model: "m" } },
        ...{ minutes: 10, signal: new AbortController().signal, called: () => {} },
      };
      return act(as, "p2").catch(() => act(as, "p1"));
    };
    const { passes } = await run(g, { reviewAs });
    expect(names(g)).toEqual(["af-review-1", "af-review-2", "af-review-3", "af-review-4"]);
    expect(passes.slice(0, 2).map((p) => p.profile)).toEqual(["p1", "p2"]);
  });

  test("a reviewer never passes off what another one wrote", async () => {
    const g = play(
      finds(bug),
      () => undefined,
      () => undefined,
    );
    const e = await run(g).catch((e) => e);
    expect(e).toBeInstanceOf(NeedsPerson);
    expect(e.message).toContain("The silent-failure review didn't produce anything usable");
    expect(e.message).toContain(`There is no file \`${FOUND}\`.`);
  });

  test("a fix that changed nothing is not taken for one", async () => {
    const g = play(
      finds(bug),
      undefined,
      answers(() => {}, true),
      answers(() => put("a.ts", "fixed\n"), true),
    );
    const { passes } = await run(g);
    expect(others(g)[3]?.task).toContain("nothing in the workspace changed");
    expect(passes.map((p) => p.profile)).toEqual(Array(6).fill("p2"));
  });

  test("a fix of what nobody looked up the users of is sent back", async () => {
    const told = [["`a.ts::save` was not looked up."]];
    const fixed = answers(() => put("a.ts", "fixed\n"), true);
    const g = play(finds(bug), undefined, fixed, fixed);
    const review = await run(g, { notLookedUp: async () => told.shift() ?? [] });
    expect(others(g)[3]?.unit).toBe("af-fix-5");
    expect(others(g)[3]?.task).toContain("\n- `a.ts::save` was not looked up.\n");
    expect(missingReviews(review)).toEqual([]);
  });

  test("without a change there is nothing to look up", async () => {
    const g = play(
      finds(bug),
      undefined,
      answers(() => {}, false),
    );
    await run(g, { notLookedUp: () => Promise.reject(new Error("it was asked")) });
    expect(others(g)).toHaveLength(3);
  });

  test("a file that nobody may write is left alone when the rest is put back", async () => {
    mkdirSync(at("shut"));
    put("shut/a.txt", "guarded\n");
    git("add", "shut");
    git("commit", "-qm", "base");
    base = git("rev-parse", "HEAD");
    chmodSync(at("shut"), 0o555);
    try {
      const spoils: Act = (_, files) => {
        put("a.ts", "spoiled\n");
        return finds()(_, files);
      };
      await run(play(spoils));
      expect(read("a.ts")).toBe("new\n");
    } finally {
      chmodSync(at("shut"), 0o755);
    }
  });

  test("an agent's own git settings hide nothing from the reviewers", async () => {
    await run(play());
    expect(Bun.env.HOME).toBeDefined();
    const g = play();
    await run(g);
    const gits = g.commands.filter((c) => c.includes("git "));
    expect(gits.length).toBeGreaterThan(0);
    for (const c of gits)
      expect(c).toStartWith(
        "runuser -u worker -- env -i HOME=/nonexistent PATH=/usr/bin:/bin bash",
      );
  });

  test("there is nothing to review when nothing was changed", async () => {
    git("checkout", "-q", ".");
    rmSync(at("b.ts"));
    put("new.log", "ignored");
    const e = await run(play()).catch((e) => e);
    // Another run would only do the same again.
    expect(e).toBeInstanceOf(NeedsPerson);
    expect(e.message).toBe(
      "The agent didn't change anything, so there's nothing to review or push.",
    );
    await expect(run(play(), { base: "HEAD" })).rejects.toThrow('"HEAD" is no id of git\'s');
  });
});
