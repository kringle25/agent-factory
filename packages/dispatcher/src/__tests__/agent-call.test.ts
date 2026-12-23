import { describe, expect, test } from "bun:test";
import type { AgentAdapter, AgentResult } from "@agent-factory/adapters";
import { type CallOptions, callAgent, endCalls, NotStarted } from "../agent-call";
import { CommandFailed, WorkerOutOfMemory } from "../proxmox/api";
import { WorkerGone } from "../proxmox/workers";
import { keepSecret } from "../secrets";
import { FakeGuest, type Played, silent, WORKER } from "./fake-guest";

const MIN = 60_000;
/** Says what it was given to read. */
const adapter: AgentAdapter = {
  id: "codex",
  command: ({ model }) => ({ argv: ["agent", "--model", model], env: { QUIET: "1" } }),
  read: (output, exitCode) =>
    exitCode === 0 && output.endsWith("ok\n")
      ? { status: "ok" }
      : {
          ...{ status: "failed", why: `${exitCode}|${output}` },
          ...(!output.endsWith("its end") && { isUnexplained: true }),
        },
};
const play = (...played: Played[]) => {
  let n = 0;
  return new FakeGuest(() => played[Math.min(n++, played.length - 1)] as Played);
};
const call = (guest: FakeGuest, over: Partial<CallOptions> = {}) =>
  callAgent({
    ...{ pve: guest.client, worker: WORKER, adapter, call: { model: "m" } },
    ...{
      task: "Do it.",
      name: "plan-1",
      minutes: 30,
      signal: new AbortController().signal,
      called: () => {},
    },
    ...over,
  });

describe("callAgent", () => {
  test("gives the agent its task, its time and the adapter's command", async () => {
    const guest = play({ out: "ok\n", looks: 3 });
    expect(await call(guest)).toEqual({ status: "ok" });
    const [started] = guest.started;
    expect(started).toMatchObject({ unit: "af-plan-1", seconds: "1800", task: "Do it." });
    expect(started?.command).toEqual(["QUIET=1", "agent", "--model", "m"]);
    for (const part of [
      "--uid=worker",
      "KillSignal=SIGINT",
      // A test it runs killed for memory leaves it running, as on a laptop (2026-12-20).
      "OOMPolicy=continue",
      "EnvironmentFile=/run/agent-factory/credential.env",
    ])
      expect(started?.script).toContain(part);
    expect(guest.clock).toBeGreaterThanOrEqual(4 * 5000);
    // What the agent left behind ends with it.
    expect(guest.commands.some((c) => /systemctl stop .* af-plan-1$/.test(c))).toBe(true);
  });

  test.each<[string, Record<string, string>, object]>([
    ["that failed", { SubState: "failed", ExecMainStatus: "3" }, { status: "failed", why: "3|x" }],
    [
      "killed by a signal",
      { SubState: "failed", Result: "signal", ExecMainCode: "2", ExecMainStatus: "9" },
      { status: "failed", why: "137|x" },
    ],
    [
      "interrupted when its time was up",
      { SubState: "failed", Result: "timeout" },
      { status: "limit", limit: "time" },
    ],
    [
      "whose unit failed though it ended well",
      { SubState: "failed", Result: "exit-code" },
      { status: "failed", why: "1|x" },
    ],
  ])("a call %s", async (_, shown, result) => {
    const guest = play({ out: "x", shown });
    // The kernel killed nothing for memory.
    guest.prints = (c) => (c.join(" ").includes("/proc/vmstat") ? "0\n" : undefined);
    expect(await call(guest)).toMatchObject(result);
  });

  test("a call the kernel ended for the worker's memory is neither the agent's failure nor the ticket's", async () => {
    const shown = { SubState: "failed", Result: "oom-kill" };
    const told: AgentResult[] = [];
    const called = (_: string, r: AgentResult) => void told.push(r);
    await expect(call(play({ out: "x", shown }), { called })).rejects.toBeInstanceOf(
      WorkerOutOfMemory,
    );
    // Its end is told as what it was, with what its output says it used, not as cut off.
    expect(told).toEqual([
      expect.objectContaining({ status: "failed", why: expect.stringContaining("out of memory") }),
    ]);
  });

  test.each<[string, Record<string, string>, string | null, string | null, boolean]>([
    ["killed during the call", { Result: "signal" }, "0", "1", true],
    ["killed only before it", { Result: "signal" }, "1", "1", false],
    ["out of its time, after a kill", { Result: "timeout" }, "0", "1", false],
    ["whose kill count cannot be read", { Result: "signal" }, "0", null, true],
  ])(
    "an agent the kernel ended with SIGKILL, %s, is the worker's doing: %p",
    async (name, more, before, after, isOom) => {
      // With OOMPolicy=continue systemd says only that a signal ended it.
      const shown = { SubState: "failed", ExecMainCode: "2", ExecMainStatus: "9", ...more };
      const guest = play({ out: "x", shown });
      // The count before the call, then after it; null: it cannot be read. A worker of its own.
      const counts = [before, after];
      const isCount = (c: string[]) => c.join(" ").includes("/proc/vmstat");
      guest.before = (c) => {
        if (isCount(c) && counts[0] === null) {
          counts.shift();
          throw new Error("the guest agent did not answer");
        }
      };
      guest.prints = (c) => (isCount(c) ? `${counts.shift() ?? after}\n` : undefined);
      const worker = { ...WORKER, name: `af-run-${name.replaceAll(" ", "-")}` };
      guest.name = worker.name;
      const ended = call(guest, { worker });
      if (!isOom)
        expect(await ended).not.toMatchObject({ why: expect.stringContaining("out of memory") });
      else {
        const e = await ended.catch((x) => x);
        expect(e).toBeInstanceOf(WorkerOutOfMemory);
        if (after === null) expect((e as Error).message).toContain("kill count could not be read");
      }
    },
  );

  test("a CLI that does not start says why", async () => {
    const shown = { SubState: "failed", ExecMainStatus: "127" };
    const r = await call(play({ err: `${"x".repeat(600)} agent: not found\n`, shown }));
    expect(r).toMatchObject({
      status: "failed",
      why: expect.stringMatching(/^127\|: x+ agent: not found$/),
    });
    // Also when it had begun to speak where it should.
    const both = await call(play({ out: "begun", err: "out of memory", shown }));
    expect(both).toMatchObject({ why: "127|begun: out of memory" });
    // Not when it came to its own end.
    const ended = await call(play({ out: "its end", err: "noise", shown }));
    expect(ended).toEqual({ status: "failed", why: "127|its end" });
    // A call that ran out of time has its reason already.
    const late = await call(play({ err: "noise", shown: { Result: "timeout" } }));
    expect(late).toMatchObject({ status: "limit", why: expect.not.stringContaining("noise") });
  });

  test("reads whole lines from the end of a long output, without a secret", async () => {
    const secret = keepSecret("agent-call-secret-0123");
    const tail = `two ${secret}\nthree\n`;
    const r = await call(play({ out: `one\n${"é".repeat(600_000)}\n${tail}` }));
    expect(r).toEqual({ status: "failed", why: "0|two [REDACTED]\nthree\n", isUnexplained: true });
    // The cut is inside the secret here, and no line ends after it.
    const cut = await call(play({ out: `${secret}${"x".repeat(1024 * 1024 - 10)}` }));
    expect(cut).toMatchObject({ why: "0|" });
    const line = `${"x".repeat(1024 * 1024 - 1)}\n`;
    expect(await call(play({ out: line }))).toMatchObject({ why: `0|${line}` });
  });

  test("adds up every step, however much was printed between them", async () => {
    const adding: AgentAdapter = {
      ...adapter,
      steps: {
        prefix: '{"step',
        usage: (lines) => ({ inputTokens: lines.split("\n").length - 1, outputTokens: 0 }),
      },
      read: () => ({ status: "ok" }),
    };
    const used = async (out: string) => (await call(play({ out }), { adapter: adding })).usage;
    const step = '{"step":1}\n';
    const noise = `${"x".repeat(1024 * 1024)} {"step":2}\n`;
    expect(await used(step + noise + step)).toEqual({ inputTokens: 2, outputTokens: 0 });
    expect(await used(noise)).toEqual({ inputTokens: 0, outputTokens: 0 });
    const many = step.repeat(Math.ceil((1024 * 1024) / step.length) + 1);
    expect(await used(many)).toMatchObject({ isPartial: true });
    // One whose CLI says the sum itself is asked for none.
    const guest = play({ out: "ok\n" });
    await call(guest);
    expect(guest.commands.join()).not.toContain("grep");
  });

  test("ends a call that is stuck, and that is not its time", async () => {
    const ends: unknown[] = [];
    const stuck: AgentAdapter = {
      ...adapter,
      isStuck: (output) => output.endsWith("again\n"),
      read: (output, exitCode) => {
        ends.push([output, exitCode]);
        return { status: "failed", why: "stuck" };
      },
    };
    const guest = play({ out: "again\n", looks: 100_000 });
    expect(await call(guest, { adapter: stuck })).toEqual({ status: "failed", why: "stuck" });
    expect(ends).toEqual([["again\n", 130]]);
    expect(guest.clock).toBe(5000);
    expect(guest.commands.some((c) => /systemctl stop .* af-plan-1$/.test(c))).toBe(true);
    // A look that fails says nothing about the call.
    const blind = play({ out: "again\n", looks: 3, shown: { ExecMainStatus: "4" } });
    blind.before = (command) => {
      if (command.includes(String(128 * 1024 + 1))) throw new CommandFailed("bash", "exited 1");
    };
    await call(blind, { adapter: stuck });
    expect(ends.at(-1)).toEqual(["again\n", 4]);
    const busy = play({ out: "working\n", looks: 3, shown: { ExecMainStatus: "3" } });
    await call(busy, { adapter: stuck });
    expect(ends.at(-1)).toEqual(["working\n", 3]);
    expect(busy.clock).toBe(4 * 5000);
  });

  test("a cluster that is silent for a while costs nothing", async () => {
    const guest = play({ out: "ok\n", looks: 10 });
    let asked = 0;
    guest.before = () => {
      if (guest.started.length > 0 && ++asked % 25 > 0) silent();
    };
    expect(await call(guest)).toEqual({ status: "ok" });
    // In all it was silent for longer than it may be at once.
    expect(guest.clock).toBeGreaterThan(20 * MIN);
  });

  test("one that stays silent ends the call", async () => {
    const guest = play({ out: "ok\n" });
    guest.before = () => {
      if (guest.started.length > 0) silent();
    };
    await expect(call(guest)).rejects.toThrow("no connection");
    expect(guest.clock).toBeWithin(10 * MIN, 11 * MIN);
  });

  test("a unit that does not end, or is gone, ends the call", async () => {
    const guest = play({ looks: 100_000 });
    await expect(call(guest)).rejects.toThrow("did not end in its time");
    expect(guest.clock).toBeWithin(41 * MIN, 42 * MIN);
    const gone = play({ shown: { LoadState: "not-found", SubState: "dead" } });
    await expect(call(gone)).rejects.toThrow("no longer in the VM");
    expect(gone.clock).toBe(5000);
  });

  test.each([
    ["resources", "0", "0"],
    ["exit-code", "1", "200"],
    ["exit-code", "1", "217"],
  ])("a unit that the VM cannot start (%s %s %s) is no failure of the agent", async (...is) => {
    const [Result, ExecMainCode, ExecMainStatus] = is;
    const shown = { SubState: "failed", Result, ExecMainCode, ExecMainStatus };
    const e = await call(play({ shown })).catch((e) => e);
    expect(e).toBeInstanceOf(NotStarted);
    expect(e.message).toBe(`af-plan-1 did not start: ${Result} ${ExecMainStatus}`);
  });

  test("a unit that does not stop is an error, one that is gone is not", async () => {
    const guest = play({ out: "ok\n" });
    expect(await call(guest)).toEqual({ status: "ok" });
    guest.stopped = "loaded";
    await expect(call(guest, { name: "plan-2" })).rejects.toThrow("exited 1");
  });

  test("a worker that is gone ends the call at once", async () => {
    const guest = play({ looks: 100_000 });
    guest.before = () => {
      if (guest.clock >= MIN) guest.name = "af-run-r2";
    };
    await expect(call(guest)).rejects.toThrow("is no longer VM");
    expect(guest.clock).toBeLessThan(2 * MIN);
  });

  test("a command that fails in the VM is not tried again", async () => {
    const guest = play({ out: "ok\n" });
    await call(guest);
    await expect(call(guest)).rejects.toThrow("File exists");
    expect(guest.started).toHaveLength(1);
    const broken = play({ out: "ok\n" });
    broken.before = ([program]) => {
      if (program === "systemctl") throw new CommandFailed("systemctl", "exited 1");
    };
    await expect(call(broken)).rejects.toThrow("exited 1");
    expect(broken.clock).toBe(5000);
  });

  test("a run that has to stop waits for nothing", async () => {
    const stop = new AbortController();
    const guest = play({ looks: 100_000 });
    guest.before = () => {
      if (guest.clock >= MIN) stop.abort(new Error("stopped"));
    };
    await expect(call(guest, { signal: stop.signal })).rejects.toThrow("stopped");
    expect(guest.clock).toBeLessThan(2 * MIN);
    const late = play({});
    await expect(call(late, { signal: stop.signal })).rejects.toThrow("stopped");
    expect(late.started).toEqual([]);
  });

  test("tells how each call ended, whatever that was", async () => {
    const told: unknown[] = [];
    const called = (name: string, r: AgentResult) => void told.push([name, r]);
    await call(play({ out: "ok\n" }), { called });
    await call(play({ out: "", err: "no such file", shown: { ExecMainStatus: "1" } }), { called });
    expect(told).toEqual([
      ["plan-1", { status: "ok" }],
      ["plan-1", { status: "failed", why: "1|", isUnexplained: true }],
    ]);
  });

  test("tells of a call that was cut off, once and at once, but not of one with no agent", async () => {
    let told: unknown[] = [];
    const called = (name: string, r: AgentResult) => void told.push([name, r]);
    const cut = [["plan-1", { status: "failed", why: "the call was cut off" }]];
    const isTold = async (guest: FakeGuest, over: Partial<CallOptions> = {}) => {
      told = [];
      await call(guest, { called, ...over }).catch(() => {});
      return told;
    };
    const whenStarted = (act: () => void) => {
      const guest = play({ out: "ok\n", looks: 3 });
      guest.before = () => {
        if (guest.started.length > 0) act();
      };
      return guest;
    };
    expect(await isTold(play({ looks: 100_000 }))).toEqual(cut);
    expect(await isTold(whenStarted(silent))).toEqual(cut);
    const stop = new AbortController();
    let atOnce: unknown[] | undefined;
    const stops = whenStarted(() => {
      stop.abort(new Error("stopped"));
      atOnce ??= [...told];
    });
    expect(await isTold(stops, { signal: stop.signal })).toEqual(cut);
    expect(atOnce).toEqual(cut);
    // Also when telling it fails.
    let times = 0;
    const fails = () => {
      times++;
      throw new Error("full");
    };
    await call(whenStarted(silent), { called: fails }).catch(() => {});
    await call(play({ out: "ok\n" }), { called: fails }).catch(() => {});
    expect(times).toBe(2);
    // The start may have come through when its answer did not.
    const start = play({});
    start.before = (command) => {
      if (command.join().includes("systemd-run")) silent();
    };
    expect(await isTold(start)).toEqual(cut);
    start.before = (command) => {
      if (command.join().includes("systemd-run")) throw new CommandFailed("bash", "exited 1");
    };
    expect(await isTold(start, { name: "plan-2" })).toEqual([]);
    const shown = { SubState: "failed", ExecMainCode: "1", ExecMainStatus: "217" };
    expect(await isTold(play({ shown }))).toEqual([]);
  });

  test("a time limit that is none is refused", async () => {
    for (const minutes of [0, -1, Number.NaN, 0.001, Number.POSITIVE_INFINITY])
      await expect(call(play({}), { minutes })).rejects.toThrow("no time limit");
  });

  test("a name that is none is refused", async () => {
    for (const name of ["", "a b", "../x", "-x"])
      await expect(call(play({}), { name })).rejects.toThrow("cannot name a call");
  });
});

describe("endCalls", () => {
  /** What the log says when the guest answers the stop like this. */
  const logged = async (why?: Error) => {
    const guest = play({ out: "ok\n" });
    const post = guest.client.post.bind(guest.client);
    guest.client.post = (async (path: string, body?: Record<string, unknown>) => {
      if (why && String(body?.command).includes("af-*.service")) throw why;
      return post(path, body);
    }) as typeof guest.client.post;
    const lines: string[] = [];
    await endCalls(guest.client, WORKER, (m) => void lines.push(m));
    return { lines, commands: guest.commands };
  };

  test("stops every call that still runs, and says nothing when it did", async () => {
    const { lines, commands } = await logged();
    expect(commands).toEqual(["systemctl stop af-*.service"]);
    expect(lines).toEqual([]);
  });

  test("says which worker still has one, and nothing of one that is gone", async () => {
    expect((await logged(new Error("no answer"))).lines).toEqual([
      `${WORKER.name}: a call of its agent may still run: no answer`,
    ]);
    expect((await logged(new WorkerGone("gone"))).lines).toEqual([]);
  });
});
