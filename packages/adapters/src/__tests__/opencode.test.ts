import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { resultOf } from "../contract";
import { opencode } from "../opencode";
import { contractProblems } from "./contract-suite";
import { OPENCODE, recordingsOf, toolPins } from "./recordings";

const DIR = recordingsOf("opencode");
const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const start = { type: "step_start", part: {} };
const finish = (reason: string, part: object = {}) => ({
  type: "step_finish",
  part: {
    reason,
    cost: 0.5,
    tokens: { input: 1, output: 2, reasoning: 4, cache: { read: 8, write: 16 } },
    ...part,
  },
});
const used = { usage: { inputTokens: 25, outputTokens: 6, costUsd: 0.5 } };
const failed = (name: string, data: object = {}) => ({ type: "error", error: { name, data } });
const api = (data: object) => failed("APIError", { message: "it said no", ...data });

describe("opencode", () => {
  test("keeps the contract", async () => {
    expect(await contractProblems(opencode, DIR, OPENCODE)).toEqual([]);
  });

  test("is recorded from the version that the workers run", async () => {
    // Its events have no version. This is what it said to `--version` beside the recordings.
    expect(await Bun.file(join(DIR, "version.txt")).text()).toBe(
      `${(await toolPins()).opencode}\n`,
    );
    for (const name of Object.keys(await Bun.file(join(DIR, "index.json")).json())) {
      const said = await Bun.file(join(DIR, `${name}.jsonl`)).text();
      expect(said).not.toContain("made-up-for-this-recording");
    }
  });

  test("runs by what is given here only, and refuses a limit it would not keep", () => {
    expect(opencode.command({ model: "a/b" })).toEqual({
      argv: [
        "opencode",
        "run",
        "--format",
        "json",
        "--auto",
        "--pure",
        "--title",
        "run",
        "--model",
        "a/b",
      ],
      env: {
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_CONFIG_CONTENT: '{"instructions":["{env:PWD}/CLAUDE.md"]}',
        XDG_CONFIG_HOME: "/etc",
        OPENCODE_TEST_HOME: "/etc/opencode",
        OPENCODE_DB: ":memory:",
        OPENCODE_PERMISSION: '{"task":"deny"}',
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      },
    });
    const { env } = opencode.command({ model: "a/b", graphUrl: "http://g" });
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT as string)).toEqual({
      instructions: ["{env:PWD}/CLAUDE.md"],
      mcp: { graph: { type: "remote", url: "http://g", oauth: false } },
    });
    for (const limit of [{ maxTurns: 1 }, { maxBudgetUsd: 1 }])
      expect(() => opencode.command({ model: "m", ...limit })).toThrow(
        "no limit of turns or dollars",
      );
  });

  const quota = '{"error":{"type":"insufficient_quota"}}';
  const inStream = '{"type":"response.failed","response":{"error":{"code":"insufficient_quota"}}}';
  const unknown = (message: string) => failed("UnknownError", { message });
  test.each<[string, object, object]>([
    ["too many requests", api({ statusCode: 429 }), { needsPerson: false, httpStatus: 429 }],
    ["no money", api({ statusCode: 402 }), { needsPerson: true, httpStatus: 402 }],
    [
      "no money, sent as too many requests",
      api({ statusCode: 429, responseBody: quota }),
      { needsPerson: true, httpStatus: 429 },
    ],
    [
      "the same within an answer",
      api({ statusCode: 429, responseBody: inStream }),
      { needsPerson: true, httpStatus: 429 },
    ],
    [
      "no money at another provider",
      api({ statusCode: 400, responseBody: '{"error":{"type": "billing_error"}}' }),
      { needsPerson: true, httpStatus: 400 },
    ],
    ["nobody there", api({ isRetryable: true }), { needsPerson: false }],
    ["no credential", failed("ProviderAuthError"), { needsPerson: true }],
    [
      "an answer that broke off",
      unknown('{"type":"overloaded_error","message":"Overloaded"}'),
      { needsPerson: false },
    ],
    [
      "a model it does not know",
      unknown("Unexpected server error. Check server logs for details."),
      { needsPerson: true },
    ],
  ])("%s is the provider's doing", (_, event, want) => {
    const got = opencode.read(lines(event), 1);
    expect(got).toEqual({ status: "upstream_error", why: expect.any(String), ...want } as never);
  });

  test("says what may be missing when it could not begin", () => {
    const got = opencode.read(lines(unknown("Unexpected server error. Check the logs.")), 1);
    expect(got).toMatchObject({
      why: expect.stringMatching(/could not begin.*credential.*Unexpected server error/),
    });
    expect(opencode.read(lines(api({ statusCode: 500 })), 1)).toMatchObject({ why: "it said no" });
  });

  test.each<[string, object[]]>([
    ["a request that is wrong", [api({ statusCode: 400 })]],
    ["an error with no status that it would not try again", [api({})]],
    ["a context that is full", [failed("ContextOverflowError", { message: "too long" })]],
    ["one with a status that is no error of a request", [failed("Other", { statusCode: 429 })]],
    ["one that nobody knows", [unknown("boom")]],
    ["a failure of its own after it had begun", [start, unknown("Unexpected server error. x")]],
    ["an answer that was too long", [start, finish("length")]],
    ["an error after its end", [start, finish("stop"), failed("ContentFilterError")]],
  ])("%s is the ticket's", (_, events) => {
    const got = opencode.read(lines(...events), 1);
    expect(got).toMatchObject({ status: "failed", why: expect.stringMatching(/./) });
    expect(got).not.toHaveProperty("isUnexplained");
  });

  test("gets over an error, and then its exit code says nothing", () => {
    const over = [start, failed("ContextOverflowError"), finish("stop")];
    expect(opencode.read(lines(...over), 1)).toMatchObject({ status: "ok" });
    // With no error to explain it, or another code, something else went wrong.
    for (const [events, exitCode] of [
      [[start, finish("stop")], 1],
      [over, 137],
    ] as const)
      expect(opencode.read(lines(...events), exitCode)).toMatchObject({
        status: "failed",
        why: `exited ${exitCode} after its result`,
      });
  });

  test("out of time, it waited for the provider until the first answer, and had its time after that", () => {
    const ended = (exitCode: number, ...events: object[]) =>
      resultOf(opencode, { output: lines(...events), exitCode, stopped: true });
    const waited = { status: "upstream_error", needsPerson: false } as const;
    expect(ended(130)).toEqual({ ...waited, why: "it got no answer" });
    for (const reason of ["tool-calls", "unknown"])
      expect(ended(130, start, finish(reason))).toMatchObject({ status: "limit", limit: "time" });
    expect(ended(130, start)).toMatchObject({ status: "limit", limit: "time" });
    expect(ended(130, start, finish("tool-calls"), start)).toMatchObject({ limit: "time" });
    // Only the end of a long output is read, and the step may have begun before that.
    for (const type of ["tool_use", "text"])
      expect(ended(130, { type, part: {} })).toMatchObject({ limit: "time" });
    expect(opencode.read(lines({ type: "text", part: {} }, api({ statusCode: 500 })), 1)).toEqual({
      ...{ status: "upstream_error", why: "it said no", needsPerson: false, httpStatus: 500 },
      answered: true,
    });
    // By force: then it is not known what it did.
    expect(ended(137, start, finish("tool-calls"))).toMatchObject({ limit: "time" });
  });

  test("is stuck when one answer after the other breaks off", () => {
    const broken = (n: number) =>
      Array.from({ length: n }, () => [start, finish("unknown")]).flat();
    const isStuck = (...events: object[]) => opencode.isStuck?.(lines(...events));
    expect(isStuck(...broken(10))).toBe(true);
    expect(isStuck(start, finish("tool-calls"), ...broken(10), start)).toBe(true);
    expect(isStuck(...broken(9))).toBe(false);
    expect(isStuck(...broken(5), start, finish("tool-calls"), ...broken(5))).toBe(false);
    expect(isStuck(...Array.from({ length: 10 }, () => finish("tool-calls")))).toBe(false);
    // Whoever ended it, and also when its time was up.
    for (const stopped of [true, false])
      expect(
        resultOf(opencode, { output: lines(...broken(10), start), exitCode: 130, stopped }),
      ).toEqual({
        ...{ status: "upstream_error", needsPerson: false, answered: true },
        why: "its provider's answers broke off, one after the other",
      });
  });

  const added = (...events: object[]) => opencode.steps?.usage(lines(...events));
  test("adds up what each step used, and says when that is not all", () => {
    const two = [start, finish("tool-calls"), start, finish("stop")];
    const sum = { inputTokens: 50, outputTokens: 12, costUsd: 1 };
    expect(added(...two)).toEqual(sum);
    const ended = { output: lines(...two), exitCode: 0, stopped: false };
    const steps = { output: lines(...two), isCut: false };
    expect(resultOf(opencode, ended)).toEqual({ status: "ok" });
    expect(resultOf(opencode, { ...ended, steps })).toEqual({ status: "ok", usage: sum });
    expect(resultOf(opencode, { ...ended, steps: { ...steps, isCut: true } })).toEqual({
      ...{ status: "ok", usage: { ...sum, isPartial: true } },
    });
    const one = { ...used.usage, isPartial: true } as const;
    expect(added(start, finish("tool-calls"), start)).toEqual(one);
    const none = {
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    expect(added(start, finish("unknown", none), start, finish("stop"))).toEqual(one);
    for (const [tokens, inputTokens, outputTokens] of [
      [{ input: 1, cache: { read: 1, write: 1 } }, 3, 0],
      [{ output: 1, reasoning: 1 }, 0, 2],
      [undefined, 0, 0],
    ] as const)
      expect(added(start, finish("stop", { tokens }))).toEqual({
        ...{ inputTokens, outputTokens, costUsd: 0.5, isPartial: true },
      });
    expect(added(start, finish("unknown", none))).toEqual({
      ...{ inputTokens: 0, outputTokens: 0, isPartial: true },
    });
    expect(added(start)).toBeUndefined();
  });

  test("names no cost when a step has none", () => {
    const { costUsd: _, ...tokens } = used.usage;
    for (const cost of [0, undefined])
      expect(added(start, finish("stop"), start, finish("stop", { cost }))).toEqual({
        inputTokens: 2 * tokens.inputTokens,
        outputTokens: 2 * tokens.outputTokens,
      });
  });

  test("broke off when it ends where it would go on", () => {
    for (const events of [
      [start, finish("tool-calls")],
      [start, finish("unknown")],
      [start, finish("stop"), start],
    ])
      expect(opencode.read(lines(...events), 0)).toMatchObject({
        ...{ status: "failed", isUnexplained: true },
        why: expect.stringContaining("exited 0 without a result"),
      });
  });

  test("says the name of an error without a text, and when there is none", () => {
    for (const [event, why] of [
      [failed("Other"), "Other"],
      [{ type: "error", error: {} }, "it did not say why"],
    ] as const)
      expect(opencode.read(lines(event), 1)).toEqual({ status: "failed", why });
  });

  test("says what it printed when it did not start", () => {
    expect(opencode.read("null\n7\nno such option\n", 1)).toEqual({
      status: "failed",
      why: "exited 1 without a result: no such option",
      isUnexplained: true,
    });
  });
});
