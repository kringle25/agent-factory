import { describe, expect, test } from "bun:test";
import type { AgentAdapter, AgentResult } from "@agent-factory/adapters";
import { UpstreamFailed } from "../agent-call";
import type { Decision } from "../decisions";
import {
  gaveUp,
  giveContext,
  implementPhase,
  leaveChecks,
  type Phase,
  phasePrompts,
  planPhase,
  REASON_MAX,
} from "../phases";
import type { PlanLimits } from "../plan";
import { NeedsPerson, RedNotOurs } from "../runner";
import { FakeGuest, type Started, WORKER } from "./fake-guest";

const PLAN = "/home/worker/plan.json";
const RESULT = "/home/worker/result.json";
const limits: PlanLimits = {
  ticket: () => ({ workspaces: ["app"], excludedPaths: [], unlockPaths: [] }),
  target: {
    ...{ guardedPaths: [], languages: ["typescript"], migrations: [] },
    ...{ testFiles: ["**/*.test.ts"], browserTests: ["e2e/*.test.ts"] },
  },
  tracked: new Set(),
  criteria: 1,
  seen: [],
  invariants: [],
  outOfBounds: [],
  decisions: { docs: ["docs/*.md"], textOf: async () => "It is kept.", asked: [] },
  citations: async (symbols) => symbols.map(() => "asked"),
};
const asked: Decision = {
  question: "For how long is it kept?",
  options: ["A day", "A year"],
  kind: "product",
  found: "The documents leave it open.",
  sources: [],
  docsSearched: [{ path: "docs/a.md" }],
  blocking: false,
  proposedReading: "A day",
};
const plan = (file = "app/a.test.ts") => ({
  files: [file],
  symbols: [],
  tests: [{ path: file, shows: "it works" }],
  criteria: [{ criterion: 1, path: file, name: "it works" }],
  invariants: [],
  risks: [],
  decisions: [],
});
const OK: AgentResult = { status: "ok" };
const none = async () => [];

test("what the benchmark tells a change of the prompts by has the control arm's too", () => {
  // Or a changed plain task would leave its old results counting as the new one's.
  const all = phasePrompts(plan(), limits).join("\n");
  expect(all).toContain("Do the task. Write the tests first");
  expect(all).toContain("This is the implementation phase.");
});
const CHECKS = ["sh check.sh app"];
/** The agent prints how it ended. */
const adapter: AgentAdapter = {
  id: "codex",
  command: () => ({ argv: ["agent"], env: {} }),
  read: (output) => JSON.parse(output),
};
const guest = (act: (call: Started, files: Record<string, string>) => AgentResult) =>
  new FakeGuest((call, files) => ({ out: JSON.stringify(act(call, files)) }));
const phase = (g: FakeGuest): Phase => ({
  ...{ pve: g.client, worker: WORKER, adapter, call: { model: "m" } },
  ...{ minutes: 10, signal: new AbortController().signal, called: () => {} },
});

test("the context files and the settings are written, then closed to the agent", async () => {
  const g = guest(() => OK);
  const settings = { file: "/etc/agent/managed.json", text: "{}" };
  await giveContext(g.client, WORKER, { "system-prompt.md": "task", "rules.md": "rules" }, [
    settings,
    { file: "/etc/other/rules.toml", text: "x" },
  ]);
  expect(g.files).toEqual({
    "/workspace/.context/system-prompt.md": "task",
    "/workspace/.context/rules.md": "rules",
    "/etc/agent/managed.json": "{}",
    "/etc/other/rules.toml": "x",
  });
  const [open, close] = g.commands;
  // What the scripts come to is shown in a real worker: `agent:prove`.
  expect(open).toContain('\nmkdir "$1"\nmkdir -p "$@" ');
  expect(open).toContain("/.context/\\n' >> /workspace/.git/info/exclude");
  expect(open).toEndWith("- /workspace/.context /etc/agent /etc/other");
  expect(close).toContain('chown -R root:root "$@"\nchmod -R u=rwX,go=rX "$@"\nchattr -R +i "$1"');
  expect(close).toEndWith("- /workspace/.context /etc/agent /etc/other");
  await expect(giveContext(g.client, WORKER, {}, [])).rejects.toThrow("no deny rules");
});

describe("planPhase", () => {
  test("gives back the plan that the agent wrote", async () => {
    const g = guest((_, files) => {
      files[PLAN] = JSON.stringify(plan());
      return OK;
    });
    expect(await planPhase(phase(g), limits)).toEqual(plan());
    expect(g.started.map((c) => c.unit)).toEqual(["af-plan-1"]);
    const { task } = g.started[0] as Started;
    for (const part of [
      "/workspace/.context/system-prompt.md",
      PLAN,
      '"tests"',
      "Change nothing",
      "`get_neighbors`",
      "It has to fail there and pass here.",
      "`docs/*.md`",
    ])
      expect(task).toContain(part);
    expect(task).not.toContain("was not accepted");
    // As the agent's user, or a link would show what only root may read.
    expect(g.commands.at(-1)).toStartWith("runuser -u worker -- ");
  });

  test("is told what a browser has to show, where the target has that recorded", async () => {
    const toldWith = async (seen: string[]) => {
      const g = guest((_, files) => {
        files[PLAN] = JSON.stringify(plan());
        return OK;
      });
      await planPhase(phase(g), { ...limits, seen });
      return g.started[0]?.task;
    };
    const [without, with_] = [await toldWith([]), await toldWith(["web/**/*.tsx", "admin/**"])];
    expect(without).not.toContain("browser");
    for (const part of ["matches `e2e/*.test.ts`", "matches `web/**/*.tsx`, `admin/**` needs"])
      expect(with_).toContain(part);
  });

  test.each<[string, string | undefined, string]>([
    ["that is wrong", JSON.stringify(plan("other/a.test.ts")), "`other/a.test.ts` is outside app."],
    ["that is not there", undefined, `There is no file \`${PLAN}\`.`],
    ["that is too long", `{}${" ".repeat(24 * 1024)}`, "It is longer than 24 KiB."],
  ])("a plan %s gets one more try, with the reason", async (_, first, why) => {
    const g = guest(({ unit }, files) => {
      if (unit === "af-plan-2") files[PLAN] = JSON.stringify(plan());
      else if (first !== undefined) files[PLAN] = first;
      return OK;
    });
    expect(await planPhase(phase(g), limits)).toEqual(plan());
    expect(g.started[1]?.task).toContain(
      `was not accepted. Change it, and leave \`${PLAN}\` complete:\n\n- ${why}\n`,
    );
  });

  /** What comes of plans that are for these files, one after the other, and how many were asked for. */
  const after = async (...paths: string[]) => {
    const g = guest(({ unit }, files) => {
      files[PLAN] = JSON.stringify(plan(paths[Number(unit.split("-").at(-1)) - 1]));
      return OK;
    });
    const is = await planPhase(phase(g), limits).catch((e) => e);
    return { is, calls: g.started.length };
  };

  test("given up, leads with what the agent said at the end, and folds away what was not accepted", async () => {
    const g = guest((_, files) => {
      files[PLAN] = JSON.stringify(plan("b/a.test.ts"));
      return { status: "ok", said: "The only red is outside this change.\nRerun slice 8." };
    });
    const is = await planPhase(phase(g), limits).catch((e) => e);
    expect(is).toBeInstanceOf(NeedsPerson);
    expect(is.message).toBe(
      "The plan didn't produce anything usable after 2 tries.\n\nIn the agent's own words (the factory did not check this):\n\n> The only red is outside this change.\n> Rerun slice 8.\n\n>>> What the factory couldn't accept (1)\n\n- `b/a.test.ts` is outside app.\n\n>>>",
    );
  });

  test("given up, shows the words of the last try only, and none when it said nothing", async () => {
    const g = guest(({ unit }, files) => {
      files[PLAN] = JSON.stringify(plan("b/a.test.ts"));
      return unit.endsWith("-1") ? { status: "ok", said: "The first try's words." } : OK;
    });
    const is = await planPhase(phase(g), limits).catch((e) => e);
    expect(is).toBeInstanceOf(NeedsPerson);
    expect(is.message).not.toContain("The first try's words.");
    expect(is.message).not.toContain("In the agent's own words");
  });

  test("given up, keeps the end of what the agent said, where it says what it came to", () => {
    const said = gaveUp("The plan", 2, ["a problem"], `${"x".repeat(2000)}\nI made no change.`);
    expect(said).toContain("> ...");
    expect(said).toContain("> I made no change.");
    expect(said).not.toContain("x".repeat(700));
    expect(gaveUp("The plan", 2, ["a problem"])).not.toContain("In the agent's own words");
  });

  test("given up, fits below where the runner cuts a reason, and its fold always closes", () => {
    const problems = Array.from({ length: 30 }, (_, i) => `Problem ${i}: ${"y".repeat(140)}`);
    const said = gaveUp("The implementation", 3, problems, "z".repeat(5000));
    expect(REASON_MAX).toBeLessThan(2000);
    expect(said.length).toBeLessThanOrEqual(REASON_MAX);
    expect(said).toEndWith("\n\n>>>");
    expect(said).toContain("which did not fit here");
    expect(said).toContain("What the factory couldn't accept (30)");
    // Many short lines, wide letters: still below the cut, and the first problem is said.
    for (const words of [`a${"\n".repeat(698)}b`, "😀".repeat(3000)]) {
      const odd = gaveUp("The implementation", 3, ["a problem", "😀".repeat(3000)], words);
      expect(odd.length).toBeLessThanOrEqual(REASON_MAX);
      expect(odd).toEndWith("\n\n>>>");
      expect(odd).toContain("- a problem");
    }
  });

  test("given up, hands every problem to the dispatcher's log, also those cut from the ticket", async () => {
    const g = guest((_, files) => {
      files[PLAN] = JSON.stringify(plan("b/a.test.ts"));
      return OK;
    });
    const is = await planPhase(phase(g), limits).catch((e) => e);
    expect(is).toBeInstanceOf(NeedsPerson);
    expect(is.detail).toBe("- `b/a.test.ts` is outside app.");
  });

  test("the same problem twice is for a person to look at", async () => {
    const { is, calls } = await after("b/a.test.ts", "b/a.test.ts", "app/a.test.ts");
    expect(is).toBeInstanceOf(NeedsPerson);
    expect(is.message).toContain("after 2 tries.");
    expect(is.message).toContain(
      ">>> What the factory couldn't accept (1)\n\n- `b/a.test.ts` is outside app.",
    );
    expect(calls).toBe(2);
  });

  test("a second plan that is only wrong in another way gets a last try", async () => {
    const good = await after("b/a.test.ts", "c/a.test.ts", "app/a.test.ts");
    expect(good).toEqual({ is: plan("app/a.test.ts"), calls: 3 });
    const { is, calls } = await after("b/a.test.ts", "c/a.test.ts", "d/a.test.ts", "app/a.test.ts");
    expect(is).toBeInstanceOf(NeedsPerson);
    expect(is.message).toContain("after 3 tries.");
    expect(is.message).toContain("\n\n- `d/a.test.ts` is outside app.");
    expect(is.message).not.toContain("c/a.test.ts");
    expect(calls).toBe(3);
  });
});

test("the longest plan still fits into the task after it, at a second try as well", async () => {
  // Five decisions as long as they may be: the task has them a second time.
  const decisions = Array.from({ length: 5 }, (_, i) => ({
    ...asked,
    question: `${i}`.padEnd(200, "q"),
    proposedReading: "r".repeat(1000),
  }));
  const some = { ...plan(), decisions };
  const room = 24 * 1024 - JSON.stringify(some).length;
  const long = { ...some, risks: Array.from({ length: Math.floor(room / 4) }, () => "r") };
  const g = guest(({ unit }, files) => {
    files[PLAN] = JSON.stringify(long);
    files[RESULT] = JSON.stringify({ decisions: unit === "af-implement-1" ? "none" : [] });
    return OK;
  });
  const read = await planPhase(phase(g), limits);
  await implementPhase(phase(g), read, limits.decisions, none, CHECKS);
  const sizes = g.started.map((s) => Buffer.byteLength(s.task));
  expect(sizes).toHaveLength(3);
  expect(sizes[1]).toBeGreaterThan(30 * 1024);
  expect(sizes[2]).toBeLessThan(45 * 1024 - 8 * 1024);
});

const gives = (what: object): ReturnType<typeof guest> =>
  guest((_, files) => {
    files[RESULT] = JSON.stringify(what);
    return OK;
  });

test("the work is done by the plan, and says what only a person can settle", async () => {
  const g = gives({ decisions: [asked] });
  const p = { ...plan(), risks: ["a slow queue"] };
  expect(await implementPhase(phase(g), p, limits.decisions, none, CHECKS)).toEqual({
    decisions: [asked],
  });
  expect(g.started).toHaveLength(1);
  const { unit, task } = g.started[0] as Started;
  expect(unit).toBe("af-implement-1");
  for (const part of ["system-prompt.md", "a slow queue", "uncommitted", RESULT, "`docs/*.md`"])
    expect(task).toContain(part);
});

test("a repair that changed nothing ends at once, with what the agent said at the end", async () => {
  const g = guest((_, files) => {
    files[RESULT] = JSON.stringify({ decisions: [] });
    return { status: "ok", said: "  The red is main's, not this change's.  " };
  });
  const notOurs = async () => {
    throw new RedNotOurs("abc");
  };
  const e = await implementPhase(phase(g), plan(), limits.decisions, notOurs, CHECKS).catch(
    (x) => x,
  );
  expect(e).toBeInstanceOf(RedNotOurs);
  expect((e as RedNotOurs).said).toBe("The red is main's, not this change's.");
  expect(g.started).toHaveLength(1);
});

test("a command that fails for another reason is another problem, and one that took longer is not", async () => {
  const said = (what: string) => `The commit ended with 1. The last it printed:\n${what}`;
  const calls = async (...printed: string[]) => {
    const g = gives({ decisions: [] });
    const wrong = async () => [said(printed[g.started.length - 1] ?? "")];
    const e = await implementPhase(phase(g), plan(), limits.decisions, wrong, CHECKS).catch(
      (e) => e,
    );
    expect(e).toBeInstanceOf(NeedsPerson);
    return g.started.length;
  };
  expect(await calls("lint, 14ms", "a type, 9s", "a test, 3s")).toBe(3);
  expect(await calls("lint, 14ms", "lint, 187ms", "a test, 3s")).toBe(2);
  expect(await calls("a.ts:12:4 x", "a.ts:40:2 x", "y")).toBe(2);
  // Another criterion is another problem, though only a number tells them apart.
  expect(await calls("criterion 2 is not shown", "criterion 3 is not shown", "z")).toBe(3);
});

test.each<[string, string, string]>([
  ["no JSON", "{", "It is not JSON"],
  ["no list", "null", "`decisions` has to be a list."],
  ["what the plan asked", JSON.stringify({ decisions: [asked] }), "it was asked already"],
])("a result with %s is sent back", async (_, first, why) => {
  const g = guest(({ unit }, files) => {
    files[RESULT] = unit === "af-implement-1" ? first : '{ "decisions": [] }';
    return OK;
  });
  const p = { ...plan(), decisions: [asked] };
  expect(await implementPhase(phase(g), p, limits.decisions, none, CHECKS)).toEqual({
    decisions: [],
  });
  expect(g.started[1]?.task).toContain(why);
  expect(g.started[1]?.task).toContain("is still there: do not do it again");
});

describe("a change that nobody looked up the users of", () => {
  const said = ["`a.ts::save` was not looked up."];
  const work = (g: FakeGuest, ...told: string[][]) =>
    implementPhase(phase(g), plan(), limits.decisions, async () => told.shift() ?? [], CHECKS);

  test("is sent back, together with what else is wrong", async () => {
    const g = guest(({ unit }, files) => {
      files[RESULT] = unit === "af-implement-1" ? "{}" : '{ "decisions": [] }';
      return OK;
    });
    expect(await work(g, said)).toEqual({ decisions: [] });
    expect(g.started[1]?.task).toContain("\n- `decisions` has to be a list.\n- `a.ts::save` was");
  });

  test("ends the run when it stays like that", async () => {
    const e = await work(gives({ decisions: [] }), said, said).catch((e) => e);
    expect(e).toBeInstanceOf(NeedsPerson);
    expect(e.message).toContain("`a.ts::save` was not looked up.");
  });

  test("is not judged when a question stops the work", async () => {
    const { proposedReading: _, ...open } = asked;
    const blocking = { ...open, blocking: true };
    const g = gives({ decisions: [blocking] });
    expect(await work(g, said)).toEqual({ decisions: [blocking] });
    expect(g.started).toHaveLength(1);
  });
});

describe("a phase that does not get to its end", () => {
  const both = [
    ["The plan", (g: FakeGuest) => planPhase(phase(g), limits)],
    [
      "The implementation",
      (g: FakeGuest) => implementPhase(phase(g), plan(), limits.decisions, none, CHECKS),
    ],
  ] as const;
  test.each(both)("%s: the provider's doing is told from the ticket's", async (name, run) => {
    const down: AgentResult = { status: "upstream_error", why: "busy", needsPerson: false };
    const e = await run(guest(() => down)).catch((e) => e);
    expect(e).toBeInstanceOf(UpstreamFailed);
    expect(e).toMatchObject({ message: "busy", result: down });
    const failed = run(guest(() => ({ status: "failed", why: "broke" })));
    await expect(failed).rejects.toThrow(`${name} failed: broke`);
    const limit = run(guest(() => ({ status: "limit", limit: "turns", why: "40" })));
    await expect(limit).rejects.toThrow(`${name} ran into its limit of turns: 40`);
  });

  test("a plan left by a call that failed is not read", async () => {
    const g = guest((_, files) => {
      files[PLAN] = JSON.stringify(plan());
      return { status: "failed", why: "broke" };
    });
    await expect(planPhase(phase(g), limits)).rejects.toThrow("broke");
  });
});

test("with no checks to run, the dispatcher says so, and the agent is told of none", () => {
  const said = leaveChecks([]);
  expect(said).not.toContain("runs ,");
  expect(said).toContain("runs no checks beside them");
  expect(leaveChecks(["sh a.sh"])).toContain("runs `sh a.sh`");
});
