import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { codex } from "../codex";
import { resultOf } from "../contract";
import { contractProblems } from "./contract-suite";
import { CODEX, recordingsOf, toolPins } from "./recordings";

const DIR = recordingsOf("codex");
const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const step = { type: "item.started", item: { type: "command_execution" } };
const failed = (message: string) => ({ type: "turn.failed", error: { message } });

describe("codex", () => {
  test("keeps the contract", async () => {
    expect(await contractProblems(codex, DIR, CODEX)).toEqual([]);
  });

  test("is recorded from the version that the workers run", async () => {
    // Its events have no version. This is what it said to `--version` beside the recordings.
    expect(await Bun.file(join(DIR, "version.txt")).text()).toBe(
      `codex-cli ${(await toolPins()).codex}\n`,
    );
    for (const name of Object.keys(await Bun.file(join(DIR, "index.json")).json())) {
      const said = await Bun.file(join(DIR, `${name}.jsonl`)).text();
      expect(said).not.toContain("made-up-for-this-recording");
    }
  });

  test("runs by what is given here only, and refuses a limit it would not keep", () => {
    expect(codex.command({ model: "m" })).toEqual({
      argv: [
        "codex",
        "exec",
        "--json",
        "--dangerously-bypass-approvals-and-sandbox",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--disable",
        "multi_agent",
        "--config",
        'project_doc_fallback_filenames=["CLAUDE.md"]',
        "--config",
        "project_doc_max_bytes=1048576",
        "--model",
        "m",
      ],
      env: {},
    });
    expect(codex.command({ model: "m", graphUrl: "http://g" }).argv.join(" ")).toContain(
      ' --config mcp_servers.graph.url="http://g" --model m',
    );
    for (const limit of [{ maxTurns: 1 }, { maxBudgetUsd: 1 }])
      expect(() => codex.command({ model: "m", ...limit })).toThrow("no limit of turns or dollars");
  });

  const CUT = "stream disconnected before completion: ";
  test.each<[string, object]>([
    ["Quota exceeded. Check your plan and billing details.", { needsPerson: true }],
    ["We're currently experiencing high demand, which may", { needsPerson: false }],
    ["Selected model is at capacity. Please try", { needsPerson: false }],
    ["You've hit your usage limit. Try again at 4:21 PM.", { needsPerson: false }],
    ["Connection failed: timed out", { needsPerson: false }],
    ["Error while reading the server response: reset", { needsPerson: false }],
    ["timeout waiting for child process to exit", { needsPerson: false }],
    [`${CUT}Connection refused`, { needsPerson: false }],
    ["exceeded retry limit, last status: 502 Bad Gateway", { needsPerson: false, httpStatus: 502 }],
    ["unexpected status 402 Payment Required: x", { needsPerson: true, httpStatus: 402 }],
    ["unexpected status 404 Not Found: x", { needsPerson: true, httpStatus: 404 }],
    [
      "Blocked by Cloudflare. (status 403 Forbidden), url: x",
      { needsPerson: true, httpStatus: 403 },
    ],
    ['{"error":{"code":"model_not_found"}}', { needsPerson: true }],
  ])("%s is the provider's doing", (message, want) => {
    expect(codex.read(lines(failed(message)), 1)).toEqual({
      status: "upstream_error",
      why: message,
      ...want,
    } as never);
    // The same when it was ended while it tried again.
    const trying = { type: "error", message: `Reconnecting... 2/5 (${message})` };
    const output = lines({ type: "turn.started" }, trying);
    expect(resultOf(codex, { output, exitCode: 1, stopped: true })).toMatchObject(want);
  });

  test.each([
    `${CUT}Incomplete response returned, reason: content_filter`,
    "Codex ran out of room in the model's context window.",
    "unexpected status 413 Payload Too Large: x",
    '{"error":{"code":"invalid_value"}}',
    '{"error":null}',
    // Of a command that the agent ran, not of the provider.
    "the script said: Quota exceeded.",
  ])("%s is the ticket's", (message) => {
    expect(codex.read(lines(failed(message)), 1)).toEqual({ status: "failed", why: message });
  });

  test("a notice of its own is no answer of the provider", () => {
    const notice = { type: "item.completed", item: { type: "error", message: "deprecated" } };
    const end = failed("Connection failed: x");
    expect(codex.read(lines(notice, end), 1)).not.toHaveProperty("answered");
    expect(codex.read(lines(notice, step, end), 1)).toHaveProperty("answered", true);
  });

  test("a try that was answered is over", () => {
    const trying = { type: "error", message: "Reconnecting... 2/5 (Connection failed: x)" };
    expect(codex.read(lines(trying, step), 1)).toMatchObject({ status: "failed" });
  });

  const usage = { input_tokens: 7, cached_input_tokens: 5, output_tokens: 3 };
  const said = { type: "item.completed", item: { type: "agent_message" } };
  const done = { type: "turn.completed", usage };
  const used = { usage: { inputTokens: 7, outputTokens: 3 } };

  test("is done only with an answer after its last step", () => {
    expect(codex.read(lines(step, said, done), 0)).toEqual({ status: "ok", ...used });
    for (const events of [[done], [said, step, done]])
      expect(codex.read(lines(...events), 0)).toEqual({
        status: "failed",
        why: "it ended without an answer, as when it refuses",
        ...used,
      });
    expect(codex.read(lines(said, done), 3)).toEqual({
      status: "failed",
      why: "exited 3 after its result",
      ...used,
    });
  });

  test("leaves out a use it cannot read, and says when there was no reason", () => {
    for (const usage of [undefined, {}, { input_tokens: 1 }, { output_tokens: 1 }])
      expect(codex.read(lines(said, { type: "turn.completed", usage }), 0)).toEqual({
        status: "ok",
      });
    for (const end of [{ type: "turn.failed" }, failed("")])
      expect(codex.read(lines(end), 1)).toEqual({ status: "failed", why: "it did not say why" });
  });

  test("says what it printed when it did not start", () => {
    expect(codex.read("null\n7\nerror: unexpected argument '--x'\n", 2)).toEqual({
      status: "failed",
      why: "exited 2 without a result: error: unexpected argument '--x'",
      isUnexplained: true,
    });
  });
});
