/**
 * Why CI is red (build-spec P6.3, architecture section 11): by the code, or by
 * the machines that CI runs on. The runner's own last words tell them apart. A
 * command that ended badly is the code's. Anything else that ended a job is not:
 * its log breaks off when the runner dies, and an action that could not be
 * fetched has words of its own. When nothing tells, it is the code's.
 *
 * What a job printed is the change's own, and a test may well print that there is
 * no network. So what is the machines' only by that (`printed`) gets one more
 * run of CI, and is the code's if it comes again.
 */
import { ForgeError, type Job } from "./forge";
import type { CodeForge } from "./providers";
import { redact } from "./secrets";

export interface RedCi {
  by: "code" | "machines";
  /** Whether nothing but what a command printed says that it is the machines'. */
  printed: boolean;
  /** What failed, in a line for people. */
  what: string;
  /** The failed jobs with their addresses, as a Markdown list. */
  links: string;
  /** The same with the failing part of the logs, for the agent that repairs it. */
  brief: string;
}

const ENDED = /^(?:success|failure|cancelled|skipped)$/;
/** Whether CI says nothing more about the job. */
export const hasEnded = (j: Pick<Job, "status">) => ENDED.test(j.status);

/** How much the agent is given: of so many jobs, so much each. */
const JOBS = 3;
const LINES = 80;
const CHARS = 6_000;
/** How many failed jobs people are pointed to. */
const LINKS = 5;
/** The last words of the log of a job that a runner saw to its end. */
const CLOSED = /^(?:🏁 +Job failed|Job '.*' failed)$/;
const RUNNER = "⚙️ [runner]: ";
/** What a command says that could not do its work for want of the network, a disk or a daemon. */
const NOT_THE_CODES =
  /Could not resolve host|EAI_AGAIN|TLS handshake timeout|No space left on device|Cannot connect to the Docker daemon/;

/** The lines of a log, without their times and colors. */
const linesOf = (log: string) =>
  log
    .split("\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is how a color begins
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "").replace(/\u001b\[[\d;]*m/g, ""));

/** Why a job failed that a runner had begun, by the end of its log. */
export function readLog(log: string): {
  by: RedCi["by"];
  printed?: boolean;
  why: string;
  end: string;
} {
  if (!log.trim()) return { by: "machines", why: "it left no log", end: "" };
  // Before any cut, which could leave half of a secret.
  const lines = linesOf(redact(log.trimEnd()));
  const at = lines.findLastIndex((l) => l.startsWith(RUNNER));
  // What comes after it is the runner putting things away.
  const end = lines.slice(0, at < 0 ? undefined : at).slice(-LINES);
  const said = { end: end.join("\n").slice(-CHARS) };
  if (!lines.slice(-5).some((l) => CLOSED.test(l)))
    return { by: "machines", why: "its log breaks off", ...said };
  const word = at < 0 ? "" : (lines[at] as string).slice(RUNNER.length);
  if (word && !word.startsWith("exitcode ")) return { by: "machines", why: word, ...said };
  const want = end.slice(-20).find((l) => NOT_THE_CODES.test(l));
  return want
    ? { by: "machines", printed: true, why: want.trim(), ...said }
    : { by: "code", why: word || "it failed", ...said };
}

/**
 * Reads why a run is red from its jobs; null when none of them is. `gates` are
 * the jobs that only repeat what others said: one counts when nothing else is
 * wrong. A job that never ran waited for another that failed, so it counts only
 * when there is no such other.
 */
export async function whyRed(
  forge: Pick<CodeForge, "log">,
  all: readonly Job[],
  gates: RegExp,
): Promise<RedCi | null> {
  const failed = all.filter((j) => j.status === "failure");
  const ran = failed.filter((j) => j.ran);
  const own = ran.filter((j) => !gates.test(j.name));
  const links = (jobs: readonly Job[]) =>
    jobs
      .slice(0, LINKS)
      .map((j) => `- [${j.name}](${j.url})`)
      .join("\n");
  const machines = (what: string, jobs: readonly Job[]): RedCi => ({
    ...{ by: "machines", printed: false, what, links: links(jobs), brief: what },
  });
  if (own.length === 0) {
    const stopped = all.filter((j) => j.status === "cancelled");
    if (stopped.length > 0) return machines("the run was cancelled", stopped);
    const never = failed.filter((j) => !j.ran && !gates.test(j.name));
    if (never.length > 0) return machines("no runner took its jobs", never);
    if (failed.length === 0) return null;
    if (ran.length === 0) return machines("no runner took its jobs", failed);
  }

  const read: (ReturnType<typeof readLog> & { job: Job })[] = [];
  for (const job of own.length > 0 ? own : ran) {
    const log = await forge.log(job.id).catch((e) => {
      // A runner that died at once wrote none.
      if (e instanceof ForgeError && e.status === 404 && !e.refused) return "";
      throw e;
    });
    read.push({ job, ...readLog(log) });
  }
  const codes = read.filter((r) => r.by === "code");
  const tell = (these: typeof read) => {
    const shown = these.slice(0, JOBS);
    const rest = these.slice(JOBS).map((r) => r.job.name);
    return [
      ...shown.map((r) => `The job ${r.job.name} failed. The end of its log:\n\n${r.end}`),
      ...(rest.length > 0 ? [`These failed as well: ${rest.join(", ")}.`] : []),
    ].join("\n\n");
  };
  if (codes.length === 0) {
    const jobs = read.map((r) => r.job);
    const its = machines(read.map((r) => `${r.job.name}: ${r.why.slice(0, 200)}`).join("; "), jobs);
    return read.every((r) => r.printed) ? { ...its, printed: true, brief: tell(read) } : its;
  }
  return {
    ...{ by: "code", printed: false, brief: tell(codes) },
    what: codes.map((r) => r.job.name).join(", "),
    links: links(codes.map((r) => r.job)),
  };
}
