/**
 * codex, as 0.130.0 behaves: every ending below is recorded from that CLI
 * (`__tests__/__fixtures__/codex`). It names no kind of error, only a sentence
 * for people, so the sentences are what is read here; they are those of its
 * source at that version (codex-rs/protocol/src/error.rs). It has no limit of
 * its own but the model's window, and says what it used only when it got to
 * its end.
 */
import type { AgentAdapter, AgentResult } from "./contract";
import { eventsOf, noResult, personFor, withAnswered } from "./output";

/** The fields read here, of every kind of event. */
interface Event {
  type?: string;
  message?: string;
  item?: { type?: string };
  error?: { message?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** How an error's sentence begins, and whether only a person can end what it says. */
const UPSTREAM: readonly [says: RegExp, needsPerson: boolean][] = [
  [/^Quota exceeded\./, true],
  [/^We're currently experiencing high demand/, false],
  [/^Selected model is at capacity\./, false],
  [/^You've hit your usage limit/, false],
  [/^Connection failed: /, false],
  [/^Error while reading the server response: /, false],
  // What it says of a request that timed out, and of no child process.
  [/^timeout waiting for child process to exit$/, false],
  // An answer cut short is the model's doing, and the same again at each try.
  [/^stream disconnected before completion: (?!Incomplete response returned)/, false],
];
const STATUS = /^(?:unexpected status|exceeded retry limit, last status:|.* \(status) (\d{3})\b/;
/** What it says while it tries again; inside is what went wrong. */
const RETRY = /^Reconnecting\.\.\. \d+\/\d+ \((.*)\)$/s;

/** A request that was refused as wrong comes with the whole answer, as JSON. */
function isNoModel(why: string): boolean {
  try {
    return JSON.parse(why).error.code === "model_not_found";
  } catch {
    return false;
  }
}

function endOf(why: string): AgentResult {
  const httpStatus = Number(STATUS.exec(why)?.[1]) || undefined;
  const needsPerson =
    personFor(httpStatus ?? 0) ??
    UPSTREAM.find(([says]) => says.test(why))?.[1] ??
    (isNoModel(why) || undefined);
  if (needsPerson === undefined) return { status: "failed", why };
  return { status: "upstream_error", why, needsPerson, ...(httpStatus && { httpStatus }) };
}

function usageOf({ usage }: Event): Pick<AgentResult, "usage"> {
  const { input_tokens: inputTokens = Number.NaN, output_tokens: outputTokens = Number.NaN } =
    usage ?? {};
  // Both with the part that was cached or thought. It never says what that cost.
  return Number.isFinite(inputTokens + outputTokens)
    ? { usage: { inputTokens, outputTokens } }
    : {};
}

function resultIn(events: Event[], output: string, exitCode: number): AgentResult {
  const last = events.findLast((e) => e.type === "turn.completed" || e.type === "turn.failed");
  if (last?.type === "turn.failed") return endOf(last.error?.message || "it did not say why");
  if (last) {
    const usage = usageOf(last);
    if (exitCode !== 0)
      return { status: "failed", why: `exited ${exitCode} after its result`, ...usage };
    // A model that refuses ends like one that is done, only without a word after its last step.
    const answer = events.findLastIndex((e) => e.item?.type === "agent_message");
    const step = events.findLastIndex((e) => e.type === "item.started");
    if (answer <= step)
      return { status: "failed", why: "it ended without an answer, as when it refuses", ...usage };
    return { status: "ok", ...usage };
  }
  // Ended while it tried again. It prints no times, so an answer that was on its way then looks the same.
  const trying = RETRY.exec(events.at(-1)?.message ?? "")?.[1];
  return trying ? endOf(trying) : noResult(output, exitCode);
}

function read(output: string, exitCode: number): AgentResult {
  const events = eventsOf<Event>(output);
  // Its own notices are items too, of the type "error".
  const answered = events.some((e) => e.item !== undefined && e.item.type !== "error");
  return withAnswered(resultIn(events, output, exitCode), answered);
}

/** Of each folder's rules; its own limit of 32 KiB would cut a long file without a word. */
const RULES_MAX_BYTES = 1024 * 1024;

export const codex: AgentAdapter = {
  id: "codex",
  command: ({ model, maxTurns, maxBudgetUsd, graphUrl }) => {
    if (maxTurns !== undefined || maxBudgetUsd !== undefined)
      throw new Error("codex has no limit of turns or dollars");
    return {
      argv: [
        "codex",
        "exec",
        "--json",
        "--dangerously-bypass-approvals-and-sandbox",
        "--ephemeral",
        // What an earlier call of the same run left in the home directory changes nothing.
        ...["--ignore-user-config", "--ignore-rules"],
        // It leaves out what the agents used that it started itself.
        ...["--disable", "multi_agent"],
        ...["--config", 'project_doc_fallback_filenames=["CLAUDE.md"]'],
        ...["--config", `project_doc_max_bytes=${RULES_MAX_BYTES}`],
        ...(graphUrl === undefined
          ? []
          : ["--config", `mcp_servers.graph.url=${JSON.stringify(graphUrl)}`]),
        ...["--model", model],
      ],
      env: {},
    };
  },
  read,
};
