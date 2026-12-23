import { describe, expect, test } from "bun:test";
import { claudeCode } from "../claude-code";
import { codex } from "../codex";
import type { AgentAdapter, AgentResult } from "../contract";
import { contractProblems } from "./contract-suite";
import { CLAUDE_CODE, CODEX, recordingsOf } from "./recordings";

const DIR = recordingsOf("claude-code");

describe("the suite catches an adapter that", () => {
  const { command, read } = claudeCode;
  const reading = (f: (r: AgentResult, output: string, exitCode: number) => AgentResult) => ({
    read: (output: string, exitCode: number) => f(read(output, exitCode), output, exitCode),
  });
  const without = (r: AgentResult, key: string) =>
    Object.fromEntries(Object.entries(r).filter(([k]) => k !== key)) as unknown as AgentResult;

  test.each<[string, Partial<AgentAdapter>, RegExp]>([
    [
      "goes by the exit code",
      reading((r, _, exit) => (exit === 0 ? { ...r, status: "ok" } : r)),
      /^time: read as/,
    ],
    [
      "goes by the subtype",
      reading((r, out) => (out.includes('"subtype":"success"') ? { ...r, status: "ok" } : r)),
      /^rate-limit: read as/,
    ],
    [
      "blames the ticket for the provider",
      reading((r) => (r.status === "upstream_error" ? { status: "failed", why: r.why } : r)),
      /^overloaded: read as/,
    ],
    [
      "has a person look at a busy provider",
      reading((r) => (r.status === "upstream_error" ? { ...r, needsPerson: true } : r)),
      /^rate-limit: read as/,
    ],
    [
      "forgets when a subscription works again",
      reading((r) => without(r, "until")),
      /^used-up-week: until/,
    ],
    [
      "does not say that a provider had answered",
      reading((r) => without(r, "answered")),
      /^rate-limit-later: answered before: false/,
    ],
    [
      "takes a refused request for an answer",
      reading((r) => (r.status === "upstream_error" ? { ...r, answered: true } : r)),
      /^rate-limit: answered before: true/,
    ],
    ["does not count what was used", reading((r) => without(r, "usage")), /^turns: usage/],
    ["says no reason", reading((r) => ("why" in r ? { ...r, why: " " } : r)), /says no reason/],
    [
      "needs the whole output",
      { read: (out, exit) => (out.startsWith("{") ? read(out, exit) : read("", exit)) },
      /^ok: the end of the output reads differently/,
    ],
    [
      "takes a result for the end",
      { read: (out) => read(out, 0) },
      /failed after its result counts as done/,
    ],
    [
      "puts the task in the command",
      { command: (call) => ({ ...command(call), argv: [...command(call).argv, "Make a file."] }) },
      /the command holds the task/,
    ],
    [
      "leaves the model out",
      { command: (call) => command({ ...call, model: "other" }) },
      /does not name the model/,
    ],
    [
      "puts a credential of its own in place",
      { command: (call) => ({ ...command(call), env: { SOME_API_KEY: "" } }) },
      /the environment names a credential: SOME_API_KEY/,
    ],
  ])("%s", async (_, broken, problem) => {
    const problems = await contractProblems({ ...claudeCode, ...broken }, DIR, CLAUDE_CODE);
    expect(problems.filter((p) => problem.test(p))).not.toEqual([]);
  });

  test("has another recording, or one too few", async () => {
    const problems = await contractProblems(claudeCode, DIR, { ...CLAUDE_CODE, lacks: ["ok"] });
    expect(problems).toEqual(["the recordings are not those of the suite's scenarios"]);
  });

  test("takes a limit that its CLI does not have", async () => {
    const lax: AgentAdapter = { ...codex, command: ({ model }) => codex.command({ model }) };
    expect(await contractProblems(lax, recordingsOf("codex"), CODEX)).toEqual([
      "it takes a limit that the CLI does not have: turns",
      "it takes a limit that the CLI does not have: budget",
    ]);
  });

  test("names no status, or one that its CLI did not", async () => {
    const problems = await contractProblems(codex, recordingsOf("codex"), {
      ...CODEX,
      httpStatus: { ...CODEX.httpStatus, "rate-limit": 500, overloaded: 503 },
    });
    expect(problems.map((p) => p.split(":")[0])).toEqual(["rate-limit", "overloaded"]);
  });
});
