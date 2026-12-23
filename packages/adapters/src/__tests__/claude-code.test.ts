import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { claudeCode } from "../claude-code";
import { resultOf } from "../contract";
import { contractProblems } from "./contract-suite";
import { CLAUDE_CODE, recordingsOf, toolPins } from "./recordings";

const DIR = recordingsOf("claude-code");
const recording = (name: string) => Bun.file(join(DIR, `${name}.jsonl`)).text();

describe("claude-code", () => {
  test("keeps the contract", async () => {
    expect(await contractProblems(claudeCode, DIR, CLAUDE_CODE)).toEqual([]);
  });

  test("is recorded from the version that the workers run", async () => {
    const { claude_code: pin } = await toolPins();
    for (const name of Object.keys(await Bun.file(join(DIR, "index.json")).json())) {
      const said = await recording(name);
      const init = JSON.parse(said.split("\n")[0] as string);
      expect(init.claude_code_version).toBe(pin);
      expect(init.cwd).toEndWith(`/${name}`);
      // The recorder's, which a CLI that prints its credential would show.
      expect(said).not.toContain("made-up-for-this-recording");
    }
  });

  test("passes on the limits that a call has, and no others", () => {
    const argv = (call: object) => claudeCode.command({ model: "m", ...call }).argv.join(" ");
    expect(argv({})).toBe(
      "claude --print --output-format stream-json --verbose --dangerously-skip-permissions --no-session-persistence --strict-mcp-config --model m",
    );
    expect(argv({ graphUrl: "http://g" })).toContain(
      '--strict-mcp-config --mcp-config {"mcpServers":{"graph":{"type":"http","url":"http://g","alwaysLoad":true}}} --model',
    );
    expect(argv({ maxTurns: 5 })).toEndWith("--model m --max-turns 5");
    expect(argv({ maxBudgetUsd: 1.5 })).toEndWith("--model m --max-budget-usd 1.5");
  });

  test("starts no background task, and gives a command in the foreground 10 minutes, 30 if it asks", () => {
    // A background task in a headless call died at 10 minutes, and its waiter
    // kept the call open until then (benchmark plays of 2026-12-14).
    expect(claudeCode.command({ model: "m" }).env).toEqual({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      BASH_DEFAULT_TIMEOUT_MS: String(10 * 60_000),
      BASH_MAX_TIMEOUT_MS: String(30 * 60_000),
    });
  });

  test("counts cached input and the agents it started", () => {
    const model = (n: number) => ({
      inputTokens: n,
      cacheReadInputTokens: 10 * n,
      cacheCreationInputTokens: 100 * n,
      outputTokens: 1000 * n,
    });
    const line = {
      type: "result",
      subtype: "success",
      is_error: false,
      total_cost_usd: 0.5,
      duration_ms: 90_000,
      modelUsage: { a: model(1), b: model(2) },
    };
    // Of the input, what was read from the cache and what was written to it, apart:
    // that is where a play's cost went (benchmark, 2026-12-14).
    expect(claudeCode.read(JSON.stringify(line), 0)).toEqual({
      status: "ok",
      usage: {
        ...{ inputTokens: 333, outputTokens: 3000, costUsd: 0.5 },
        ...{ cacheReadTokens: 30, cacheWriteTokens: 300, durationMs: 90_000 },
      },
    });
  });

  test("keeps what the agent said last, for a person to read in its own words", () => {
    const line = {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "  I made no change: the red is not this change's.\n",
    };
    expect(claudeCode.read(JSON.stringify(line), 0)).toMatchObject({
      status: "ok",
      said: "I made no change: the red is not this change's.",
    });
    const quiet = { type: "result", subtype: "success", is_error: false, result: "   " };
    expect(claudeCode.read(JSON.stringify(quiet), 0)).not.toHaveProperty("said");
  });

  test("says how much its call started with, before the agent did anything", () => {
    const turn = (read: number, written: number) => ({
      type: "assistant",
      message: {
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: read,
          cache_creation_input_tokens: written,
        },
      },
    });
    const result = {
      ...{ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.1 },
      modelUsage: {
        a: {
          inputTokens: 1,
          cacheReadInputTokens: 1,
          cacheCreationInputTokens: 1,
          outputTokens: 1,
        },
      },
    };
    // Its first turn: what it was given (14451 shared with every call, 28000 its own), not what it read after.
    const out = [turn(14_451, 28_000), turn(42_000, 9_000), result].map((e) => JSON.stringify(e));
    expect(claudeCode.read(out.join("\n"), 0)).toMatchObject({ usage: { startTokens: 42_453 } });
    // A first turn whose usage names no count says nothing, not that it began with none.
    const empty = [{ type: "assistant", message: { usage: {} } }, result].map((e) =>
      JSON.stringify(e),
    );
    expect(claudeCode.read(empty.join("\n"), 0).usage).not.toHaveProperty("startTokens");
  });

  test("says what it printed when there is no result", () => {
    const read = claudeCode.read("null\n7\nerror: unknown option '--x'\n", 1);
    expect(read).toEqual({
      status: "failed",
      why: "exited 1 without a result: error: unknown option '--x'",
      isUnexplained: true,
    });
    expect(claudeCode.read("", 137)).toEqual({
      status: "failed",
      why: "exited 137 without a result",
      isUnexplained: true,
    });
  });

  const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
  const retry = { type: "system", subtype: "api_retry", error_status: 529, error: "overloaded" };
  const refused = (error: string) => ({ type: "assistant", error });
  const ended = {
    type: "result",
    is_error: true,
    subtype: "success",
    terminal_reason: "api_error",
  };

  test.each([
    ["rate_limit", false],
    ["overloaded", false],
    ["server_error", false],
    ["authentication_failed", true],
    ["oauth_org_not_allowed", true],
    ["account_on_hold", true],
    ["billing_error", true],
    ["model_not_found", true],
  ])("%s needs a person: %p", (error, needsPerson) => {
    expect(claudeCode.read(lines(refused(error), { ...ended, result: "no" }), 1)).toEqual({
      status: "upstream_error",
      why: "no",
      needsPerson,
    });
  });

  test("an answer that was still coming when the time was up is no silent provider", () => {
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1) + s * 1000).toISOString();
    const stopped = (s: number) =>
      resultOf(claudeCode, {
        output: lines(
          { type: "user", timestamp: at(-600) },
          { ...retry, written_at: at(0), retry_delay_ms: 5000 },
          { type: "user", timestamp: at(s) },
          { type: "result", is_error: true, subtype: "error_during_execution" },
        ),
        exitCode: 0,
        stopped: true,
      });
    expect(stopped(65)).toMatchObject({ status: "upstream_error" });
    expect(stopped(66)).toMatchObject({ status: "limit", limit: "time" });
  });

  test("leaves out a use it cannot add up", () => {
    const some = { inputTokens: 1, cacheReadInputTokens: 1, outputTokens: 1 };
    const done = { type: "result", subtype: "success", is_error: false };
    expect(claudeCode.read(lines({ ...done, modelUsage: { a: some } }), 0)).toEqual({
      status: "ok",
    });
  });

  test("goes by what came last", () => {
    const answered = { type: "assistant" };
    const limit = (status: string, resetsAt: number) => ({
      type: "rate_limit_event",
      rate_limit_info: { status, resetsAt },
    });
    // The provider answered again before the time was up.
    expect(claudeCode.read(lines(retry, answered), 137).status).toBe("failed");
    expect(claudeCode.read(lines(answered, retry), 137).status).toBe("upstream_error");
    const read = claudeCode.read(
      lines(
        { type: "result", subtype: "success", is_error: false },
        refused("overloaded"),
        limit("allowed", 1),
        refused("billing_error"),
        limit("rejected", 2),
        { ...ended, api_error_status: 429 },
      ),
      1,
    );
    expect(read).toMatchObject({ status: "upstream_error", needsPerson: true, until: 2000 });
    // Used up before, but that is not what ended it.
    const later = lines(limit("rejected", 2), refused("x"), { ...ended, api_error_status: 500 });
    expect(claudeCode.read(later, 1)).not.toHaveProperty("until");
  });

  test("gives the CLI's reason, or at least its name for the ending", () => {
    const why = (more: object) =>
      claudeCode.read(lines({ type: "result", is_error: true, subtype: "odd", ...more }), 1);
    expect(why({ result: "said", errors: ["not this"] })).toEqual({
      status: "failed",
      why: "said",
    });
    expect(why({ errors: ["one", "two"] })).toEqual({ status: "failed", why: "one; two" });
    expect(why({})).toEqual({ status: "failed", why: "ended with odd" });
  });

  test("a status says enough when the error has a new name", async () => {
    const renamed = async (name: string, error: string) =>
      claudeCode.read((await recording(name)).replaceAll(`"error":"${error}"`, '"error":"new"'), 1);
    expect(await renamed("overloaded", "server_error")).toMatchObject({
      status: "upstream_error",
      httpStatus: 529,
    });
    expect(await renamed("rate-limit", "rate_limit")).toMatchObject({
      status: "upstream_error",
      httpStatus: 429,
    });
    expect(await renamed("no-credit", "billing_error")).toMatchObject({ status: "failed" });
    for (const [name, error] of [
      ["sign-in", "authentication_failed"],
      ["revoked", "authentication_failed"],
      ["no-model", "model_not_found"],
    ] as const)
      expect(await renamed(name, error)).toMatchObject({
        status: "upstream_error",
        needsPerson: true,
      });
    const byStatus = (api_error_status: number) =>
      claudeCode.read(lines(refused("constructor"), { ...ended, api_error_status }), 1);
    expect(byStatus(402)).toMatchObject({ status: "upstream_error", needsPerson: true });
    expect(byStatus(408)).toMatchObject({ status: "upstream_error", needsPerson: false });
    expect(byStatus(400)).toMatchObject({ status: "failed" });
  });
});
