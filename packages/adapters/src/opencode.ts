/**
 * opencode, as 1.19.6 behaves: every ending below is recorded from that CLI
 * (`__tests__/__fixtures__/opencode`). It prints each step of the model and
 * each error, and no result of the whole. Its exit code says only whether
 * there was an error, also one that it got over. It has no limit of its own
 * that ends a call.
 */
import type { AgentAdapter, AgentResult } from "./contract";
import { eventsOf, noResult, personFor, withAnswered } from "./output";

/** The fields read here, of every kind of event. */
interface Event {
  type?: string;
  /** Of the end of a step. */
  part?: {
    reason?: string;
    cost?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    };
  };
  error?: {
    name?: string;
    data?: {
      message?: string;
      statusCode?: number;
      isRetryable?: boolean;
      responseBody?: string;
    };
  };
}

/** No money, whatever status the provider sends it with. */
const NO_CREDIT =
  /"(?:code|type)":\s*"(?:insufficient_quota|billing_error)"|credit balance is too low/;
/** An error within an answer that had begun comes as the provider's own JSON, with no status. */
const IN_ANSWER = /^\{"type":"(?:overloaded|api|rate_limit)_error"/;
/**
 * All it says when it cannot begin, as when it does not know the provider or
 * the model, or has no credential for it. A fault of its own says the same.
 * Either way nothing was asked yet, and another ticket would end like this too.
 */
const NOT_BEGUN = /^Unexpected server error\./;
/** What an interrupt ends it with. */
const INTERRUPTED = 130;
/** So many answers in a row that broke off are no accident. */
const STUCK = 10;

/** Whether the error needs a person; undefined: it is not the provider's doing. */
function personForError({ name, data = {} }: NonNullable<Event["error"]>, answered: boolean) {
  const { message = "", statusCode, isRetryable, responseBody = "" } = data;
  if (name === "ProviderAuthError") return true;
  if (name === "UnknownError") {
    if (IN_ANSWER.test(message)) return false;
    return (NOT_BEGUN.test(message) && !answered) || undefined;
  }
  if (name !== "APIError") return undefined;
  if (NO_CREDIT.test(responseBody)) return true;
  // With no status there was no whole answer, as when nothing could be reached.
  if (statusCode === undefined) return isRetryable ? false : undefined;
  return personFor(statusCode);
}

function endOf(error: NonNullable<Event["error"]>, answered: boolean): AgentResult {
  const said = error.data?.message || error.name || "it did not say why";
  const needsPerson = personForError(error, answered);
  if (needsPerson === undefined) return { status: "failed", why: said };
  const why = NOT_BEGUN.test(said)
    ? `it could not begin. Does it know the provider and the model, and has it a credential? ${said}`
    : said;
  const httpStatus = error.data?.statusCode;
  return { status: "upstream_error", why, needsPerson, ...(httpStatus && { httpStatus }) };
}

const endsOf = (events: Event[]) =>
  events.filter((e) => e.type === "step_finish").map((e) => e.part ?? {});

/** The sum of all steps that ended. */
function usage(lines: string): AgentResult["usage"] {
  const events = eventsOf<Event>(lines);
  const ends = endsOf(events);
  if (ends.length === 0) return undefined;
  // An answer that broke off has used something too, and its step is missing or says 0.
  const starts = events.filter((e) => e.type === "step_start").length;
  let isWhole = ends.length === starts && ends.every((s) => s.reason !== "unknown");
  const sum = (of: (number | undefined)[]) =>
    of.reduce((n: number, x) => {
      if (x === undefined) isWhole = false;
      return n + (x ?? 0);
    }, 0);
  const inputTokens = sum(
    ends.flatMap(({ tokens: t }) => [t?.input, t?.cache?.read, t?.cache?.write]),
  );
  const outputTokens = sum(ends.flatMap(({ tokens: t }) => [t?.output, t?.reasoning]));
  // It counts with a list of prices, and says 0 for a model that has none there.
  const costUsd = ends.reduce((n, s) => n + (s.cost ?? 0), 0);
  const isPriced = isWhole ? ends.every((s) => s.cost) : costUsd > 0;
  return {
    ...{ inputTokens, outputTokens },
    ...(isPriced && { costUsd }),
    ...(!isWhole && { isPartial: true }),
  };
}

/**
 * When an answer ends without its last part, it asks again at once and without
 * a pause, as often as that happens.
 */
function isStuck(events: Event[]): boolean {
  const last = endsOf(events).slice(-STUCK);
  return last.length === STUCK && last.every((s) => s.reason === "unknown");
}

function resultIn(
  events: Event[],
  answered: boolean,
  output: string,
  exitCode: number,
): AgentResult {
  const last = events.at(-1);
  if (last?.error) return endOf(last.error, answered);
  if (isStuck(events))
    return {
      status: "upstream_error",
      why: "its provider's answers broke off, one after the other",
      needsPerson: false,
    };
  // A step is printed when its answer begins. Until the first one it waits for
  // the provider, also while it tries again, of which it prints nothing. Later
  // such a wait looks like the moment between any two steps: a call whose time
  // is up then had its time, as one within a step.
  if (!last && exitCode === INTERRUPTED)
    return { status: "upstream_error", why: "it got no answer", needsPerson: false };
  const reason = last?.type === "step_finish" ? last.part?.reason : undefined;
  if (reason === "stop") {
    // It ends with 1 after an error that it got over too, as when it had to shorten what was said.
    const isOver = exitCode === 0 || (exitCode === 1 && events.some((e) => e.error));
    return isOver
      ? { status: "ok" }
      : { status: "failed", why: `exited ${exitCode} after its result` };
  }
  // With these two it goes on to the next step.
  if (reason && reason !== "tool-calls" && reason !== "unknown")
    return { status: "failed", why: `its answer ended with: ${reason}` };
  return noResult(output, exitCode);
}

function read(output: string, exitCode: number): AgentResult {
  const events = eventsOf<Event>(output);
  // All but an error is a part of an answer.
  const answered = events.some((e) => e.part);
  return withAnswered(resultIn(events, answered, output, exitCode), answered);
}

/** Root's, with the deny rules in it (settings.ts). */
const SETTINGS_DIR = "/etc";

export const opencode: AgentAdapter = {
  id: "opencode",
  steps: { prefix: '{"type":"step_', usage },
  isStuck: (output) => isStuck(eventsOf(output)),
  command: ({ model, maxTurns, maxBudgetUsd, graphUrl }) => {
    if (maxTurns !== undefined || maxBudgetUsd !== undefined)
      throw new Error("opencode has no limit of turns or dollars");
    return {
      argv: [
        "opencode",
        "run",
        ...["--format", "json"],
        // What no rule denies; without it, it would refuse what it would ask a person.
        "--auto",
        // No plugins.
        "--pure",
        // Or it asks the model for one, and does not say what that cost.
        ...["--title", "run"],
        ...["--model", model],
      ],
      env: {
        // The settings in the repo could allow again what the rules deny. Without
        // them it does not read the repo's rules for agents either.
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          instructions: ["{env:PWD}/CLAUDE.md"],
          ...(graphUrl !== undefined && {
            mcp: { graph: { type: "remote", url: graphUrl, oauth: false } },
          }),
        }),
        // Nor those that an earlier call of the same run left in the home directory.
        XDG_CONFIG_HOME: SETTINGS_DIR,
        OPENCODE_TEST_HOME: `${SETTINGS_DIR}/opencode`,
        OPENCODE_DB: ":memory:",
        // It leaves out what the agents used that it started itself.
        OPENCODE_PERMISSION: JSON.stringify({ task: "deny" }),
        // A worker runs what its template was checked for, with the models and prices in it.
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      },
    };
  },
  read,
};
