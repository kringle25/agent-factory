/**
 * claude-code, as 2.1.346 behaves: every ending below is recorded from that
 * CLI (`__tests__/__fixtures__/claude-code`). Neither its exit code nor the
 * result's `subtype` tells how a call ended: it exits 0 when it was
 * interrupted, and calls a refused request a "success" with `is_error`.
 */
import type { AgentAdapter, AgentResult } from "./contract";
import { eventsOf, noResult, personFor, withAnswered } from "./output";

interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** The fields read here, of every kind of event. */
interface Event {
  type?: string;
  subtype?: string;
  error?: string;
  error_status?: number | null;
  rate_limit_info?: { status: string; resetsAt?: number };
  is_error?: boolean;
  api_error_status?: number | null;
  terminal_reason?: string;
  result?: string;
  errors?: string[];
  total_cost_usd?: number;
  duration_ms?: number;
  /** An assistant turn's, with what it was given. */
  message?: {
    usage?: {
      input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
  modelUsage?: Record<string, ModelUsage>;
  /** When it was printed: the retries have the one, what it says and does the other. */
  written_at?: string;
  timestamp?: string;
  retry_delay_ms?: number;
}

/** Its names for errors that are the provider's doing, and whether only a person can end them. */
const UPSTREAM: ReadonlyMap<string | undefined, boolean> = new Map([
  ["rate_limit", false],
  ["overloaded", false],
  ["server_error", false],
  ["authentication_failed", true],
  ["oauth_org_not_allowed", true],
  ["account_on_hold", true],
  ["billing_error", true],
  ["model_not_found", true],
]);

/**
 * A provider that has not refused a request for this long is taken to be
 * working on it. One that hangs looks the same, and then the ticket pays for
 * it once: the other way round, a ticket that is too large would be tried for ever.
 */
const ANSWERS_WITHIN_MS = 60_000;

/**
 * What the call's first turn was given: the CLI's own prompt, the repo's rules
 * that it loads by itself, and the task. Unknown when the output was cut and
 * the first turn is not in it.
 */
function startOf(events: Event[]): number | undefined {
  const first = events.find((e) => e.type === "assistant" && e.message?.usage);
  const u = first?.message?.usage;
  if (!u) return undefined;
  const counts = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens];
  // All three, or it is not known: a sum of some would read as a small start.
  if (!counts.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  return (counts as number[]).reduce((a, b) => a + b, 0);
}

function usageOf(result: Event, startTokens?: number): Pick<AgentResult, "usage"> {
  if (!result.modelUsage) return {};
  // `usage` leaves out the agents that this one started, and is zero once the budget is gone.
  const all = Object.values(result.modelUsage);
  const sum = (f: (u: ModelUsage) => number) => all.reduce((n, u) => n + f(u), 0);
  const inputTokens = sum(
    (u) => u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
  );
  const outputTokens = sum((u) => u.outputTokens);
  // With a field missing the sum would be wrong, so it is left out.
  if (!Number.isFinite(inputTokens + outputTokens)) return {};
  const costUsd = result.total_cost_usd;
  const cacheReadTokens = sum((u) => u.cacheReadInputTokens);
  const cacheWriteTokens = sum((u) => u.cacheCreationInputTokens);
  const durationMs = result.duration_ms;
  return {
    usage: {
      ...{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
      ...(costUsd !== undefined && { costUsd }),
      ...(Number.isFinite(durationMs) && { durationMs }),
      ...(startTokens !== undefined && { startTokens }),
    },
  };
}

function upstream(
  error: string | undefined,
  httpStatus: number | null | undefined,
  why: string,
): (AgentResult & { status: "upstream_error" }) | undefined {
  // The status, for a name that is new to us or that was cut off.
  const needsPerson = UPSTREAM.get(error) ?? personFor(httpStatus ?? 0);
  if (needsPerson === undefined) return undefined;
  return { status: "upstream_error", why, needsPerson, ...(httpStatus && { httpStatus }) };
}

/** What it was waiting for when it was ended: the last retry, with no answer after it. */
function unanswered(events: Event[]): AgentResult | undefined {
  const last = events.findLast((e) => e.type === "assistant" || e.subtype === "api_retry");
  if (last?.subtype !== "api_retry") return undefined;
  // An answer is printed when it is complete, so one that was on its way shows only in the time.
  const asked = Date.parse(last.written_at ?? "") + (last.retry_delay_ms ?? 0);
  const ended = Date.parse(events.findLast((e) => e.timestamp)?.timestamp ?? "");
  if (ended - asked > ANSWERS_WITHIN_MS) return undefined;
  // With no answer at all it names no error.
  const error = last.error_status ? last.error : "server_error";
  return upstream(error, last.error_status, "it was still trying to reach the provider");
}

function resultIn(events: Event[], output: string, exitCode: number): AgentResult {
  const result = events.findLast((e) => e.type === "result");
  if (!result) return unanswered(events) ?? noResult(output, exitCode);
  const usage = usageOf(result, startOf(events));
  const why = result.result || result.errors?.join("; ") || `ended with ${result.subtype}`;
  if (result.subtype === "error_max_turns")
    return { status: "limit", limit: "turns", why, ...usage };
  if (result.subtype === "error_max_budget_usd")
    return { status: "limit", limit: "budget", why, ...usage };
  if (result.subtype === "success" && result.is_error === false)
    return exitCode === 0
      ? { status: "ok", ...(result.result?.trim() ? { said: result.result.trim() } : {}), ...usage }
      : { status: "failed", why: `exited ${exitCode} after its result`, ...usage };
  if (result.terminal_reason === "api_error") {
    const answer = events.findLast((e) => e.type === "assistant");
    const found = upstream(answer?.error, result.api_error_status, why);
    if (found) {
      const limit = events.findLast((e) => e.type === "rate_limit_event")?.rate_limit_info;
      const isLimited = found.httpStatus === 429 && limit?.status === "rejected";
      const until = isLimited && limit.resetsAt;
      return { ...found, ...(until && { until: until * 1000 }), ...usage };
    }
  }
  return { ...(unanswered(events) ?? { status: "failed", why }), ...usage };
}

function read(output: string, exitCode: number): AgentResult {
  const events = eventsOf<Event>(output);
  // A refused request is an answer too, with the error's name.
  const answered = events.some((e) => e.type === "assistant" && e.error === undefined);
  return withAnswered(resultIn(events, output, exitCode), answered);
}

/** `alwaysLoad`: or the agent would see only the names of its tools, and those after a search. */
const mcpConfig = (url: string) =>
  JSON.stringify({ mcpServers: { graph: { type: "http", url, alwaysLoad: true } } });

export const claudeCode: AgentAdapter = {
  id: "claude-code",
  command: ({ model, maxTurns, maxBudgetUsd, graphUrl }) => ({
    argv: [
      "claude",
      "--print",
      ...["--output-format", "stream-json", "--verbose"],
      "--dangerously-skip-permissions",
      "--no-session-persistence",
      // None that the repo or the home directory names.
      "--strict-mcp-config",
      ...(graphUrl === undefined ? [] : ["--mcp-config", mcpConfig(graphUrl)]),
      ...["--model", model],
      ...(maxTurns === undefined ? [] : ["--max-turns", String(maxTurns)]),
      ...(maxBudgetUsd === undefined ? [] : ["--max-budget-usd", String(maxBudgetUsd)]),
    ],
    env: {
      // No update either: a worker runs the version that its template was checked for.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // A background task ends at 10 minutes, and whatever waits for it keeps
      // the call open until then: a play lost a whole run of a workspace's
      // tests that way, and another 8 minutes to a waiter that never saw its
      // command end (benchmark, 2026-12-14).
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      // In the foreground a command with no `timeout` of its own gets the
      // default, and one may ask for up to the max: 2.1.346 says so itself
      // ("The user can raise the longest `timeout` allowed with
      // BASH_MAX_TIMEOUT_MS in Claude Code's environment or settings"). The max
      // is the time a target's slowest checks take.
      BASH_DEFAULT_TIMEOUT_MS: String(10 * 60_000),
      BASH_MAX_TIMEOUT_MS: String(30 * 60_000),
    },
  }),
  read,
};
