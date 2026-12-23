/** What the adapters read alike in the output of their CLIs. */
import type { AgentResult } from "./contract";

/** The events of a CLI that prints one as JSON on each line; what is none is left out. */
export function eventsOf<Event>(output: string): Event[] {
  return output.split("\n").flatMap((line) => {
    try {
      const e = JSON.parse(line);
      return typeof e === "object" && e !== null ? [e as Event] : [];
    } catch {
      return [];
    }
  });
}

/** For a CLI that ended without saying how. */
export function noResult(output: string, exitCode: number): AgentResult {
  const said = output.trim().split("\n").at(-1)?.slice(0, 500);
  return {
    status: "failed",
    why: `exited ${exitCode} without a result${said ? `: ${said}` : ""}`,
    isUnexplained: true,
  };
}

/** Adds to a failure of the provider whether it had answered before. */
export const withAnswered = (r: AgentResult, answered: boolean): AgentResult =>
  answered && r.status === "upstream_error" ? { ...r, answered } : r;

/**
 * Whether an HTTP status of the provider needs a person before a retry can
 * help. Undefined: it is not the provider's doing, or the status does not say.
 */
export function personFor(status: number): boolean | undefined {
  if (status >= 500 || status === 429 || status === 408) return false;
  // No credential, payment or permission, or no such model.
  return [401, 402, 403, 404].includes(status) || undefined;
}
