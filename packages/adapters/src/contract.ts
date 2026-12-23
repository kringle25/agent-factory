/**
 * The one contract between the dispatcher and an agent's CLI (architecture
 * section 5). An adapter says which command to run and what its output meant.
 * It runs nothing and never sees a credential: whoever runs the command puts
 * that in its environment, and the task on its standard input. What the command
 * prints is the call's transcript, and stays with whoever ran it.
 */

export interface AgentCall {
  model: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** An MCP server over HTTP in the same VM, which the agent has as `graph`. It has no other. */
  graphUrl?: string;
}

interface Command {
  argv: string[];
  env: Record<string, string>;
}

interface Usage {
  /** All input, cached or not, of the agent and those it started. */
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  /** Of `inputTokens`, what was read from the provider's cache and what was written to it, where the CLI says. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** How long the call took by the CLI's own count, where it says. */
  durationMs?: number;
  /** What its first turn was given, before the agent did anything, where the CLI says. */
  startTokens?: number;
  /** Some of it is not known: it used at least this. */
  isPartial?: true;
}

type End =
  | {
      status: "ok";
      /**
       * What the agent said last, to whoever called it, in its own words why it did what it did.
       * Only where the CLI says it: claude-code does; codex and opencode leave it out.
       */
      said?: string;
    }
  /** The agent's or the ticket's doing: counts against the ticket. */
  | {
      status: "failed";
      why: string;
      /** It broke off, and `why` is only the last it printed: its standard error may say more. */
      isUnexplained?: true;
    }
  | { status: "limit"; limit: "turns" | "budget" | "time"; why: string }
  /** The provider's doing: never counts against the ticket. */
  | {
      status: "upstream_error";
      why: string;
      /** None when there was no answer at all. */
      httpStatus?: number;
      /** When a used-up subscription works again (epoch ms). */
      until?: number;
      /** Sign-in, payment or model: no retry helps before a person has acted. */
      needsPerson: boolean;
      /** It had answered before that, so the call did cost something, whether the CLI says so or not. */
      answered?: true;
    };

/** Without `usage` the CLI did not say what it used. */
export type AgentResult = End & { usage?: Usage };

export interface AgentAdapter {
  id: "claude-code" | "codex" | "opencode";
  /**
   * For a CLI that says what each step used and never the sum. Its lines that
   * say so begin with `prefix`, which is plain text to grep too, and `usage`
   * adds them up: all of them, however long the output is.
   */
  steps?: { prefix: string; usage(lines: string): Usage | undefined };
  /**
   * Whether the end of what it has printed so far shows that it asks its
   * provider again and again for nothing, which only ending it stops.
   */
  isStuck?(output: string): boolean;
  command(call: AgentCall): Command;
  /**
   * Reads what the command printed. `output` may be only the last MiB of it, or
   * more, and start within a line. Every secret is out of it already: a reason
   * is cut, and half of a secret would not be found again.
   */
  read(output: string, exitCode: number): AgentResult;
}

interface Ended {
  output: string;
  exitCode: number;
  /** Whoever ran it ended it when its time was up. */
  stopped: boolean;
  /** The lines that the adapter adds up. `isCut`: only the last of them. */
  steps?: { output: string; isCut: boolean };
}

/** How a call ended. */
export function resultOf(adapter: AgentAdapter, ended: Ended): AgentResult {
  const { steps } = ended;
  const added = steps && adapter.steps?.usage(steps.output);
  const r: AgentResult = {
    ...adapter.read(ended.output, ended.exitCode),
    ...(added && { usage: { ...added, ...(steps.isCut && { isPartial: true }) } }),
  };
  if (!ended.stopped || r.status !== "failed") return r;
  const { usage } = r;
  return { status: "limit", limit: "time", why: "its time was up", ...(usage && { usage }) };
}
