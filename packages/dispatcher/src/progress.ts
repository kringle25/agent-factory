/**
 * How far the work on a ticket is, as one comment that the dispatcher changes
 * in place at each step, so the ticket itself shows where the work is. It is
 * read from the job and what its last run recorded, so it can be written again
 * at any time and says the same.
 */
import type { Event, Job } from "./store";

/** The steps of a run, as a person reads them, in their order. */
const PHASES: readonly [name: string, steps: readonly string[]][] = [
  ["Setting up the repo and tools", ["clone", "toolchain", "workspace"]],
  ["Planning the change", ["plan"]],
  ["Making the change", ["implement"]],
  ["Reviewing the change", ["review"]],
  ["Running checks and pushing", ["guard", "push"]],
  ["Opening the pull request", ["pr"]],
  // It takes the pull request out of draft; the full run comes after the run has ended.
  ["Marking the pull request ready for full CI", ["promote"]],
];

/**
 * A state that red CI put it in, by what it says. A person's review sends one
 * back too, and a stop because CI took too long or never began is no red.
 */
const BY_CI = /^CI (?:failed|is (?:still )?red)/;

/**
 * The full CI run, which no step of a run records, on the commit the last run
 * took out of draft: from the job's state, and whether it changed after that.
 * A merge says nothing of it, for a person may merge before CI is green.
 */
function ciOf(job: Job, events: readonly Event[], run: string): Is {
  const promoted = events.findLastIndex(
    (e) => e.run_id === run && e.step === "promote" && e.status === "done",
  );
  if (promoted < 0) {
    // A go that sent no agent carried on the pull request of a run before it: only CI judged it.
    const steps = new Set(PHASES.flatMap(([, s]) => s));
    const isCarriedOn =
      job.pull !== null && !events.some((e) => e.run_id === run && steps.has(e.step));
    if (!isCarriedOn) return null;
    if (job.state === "full_ci") return "in progress";
    if (job.state === "blocked") return BY_CI.test(job.reason ?? "") ? "failed" : null;
    return job.state === "in_review" ? "done" : null;
  }
  // What CI said came after this run, or it is about an earlier commit. Only a change of state
  // counts: a crash's recovery records the state it already had again.
  const states = events.flatMap((e, at) => (e.step === "state" ? [{ at, is: e.data?.state }] : []));
  const isAfter = states.some((s, i) => s.at > promoted && s.is !== states[i - 1]?.is);
  if (job.state === "full_ci") return "in progress";
  if (job.state === "in_review") return "done";
  if (job.state !== "follow_up" && job.state !== "blocked") return null;
  if (isAfter) return BY_CI.test(job.reason ?? "") ? "failed" : null;
  // A fix run is out of draft and CI has begun again; the job leaves follow_up next.
  return job.state === "follow_up" ? "in progress" : null;
}

const NOW: Partial<Record<Job["state"], string>> = {
  queued: "Waiting for a worker to pick it up.",
  running: "An agent is working on it now.",
  draft_open: "A draft pull request is open, and the first CI checks are running.",
  full_ci: "The full CI run is in progress.",
  follow_up: "An agent is fixing what CI or a reviewer found.",
  in_review: "CI passed. It's ready for someone to review and merge.",
  done: "Merged. The work on this ticket is finished.",
  blocked: "Stopped, because it needs a person. The next comment explains why.",
  closed: "Work on this ticket has ended.",
};

type Is = "done" | "in progress" | "failed" | null;

/** Where the work has ended: merged, or given up. A stopped job may still go on. */
const ENDED: ReadonlySet<Job["state"]> = new Set(["done", "closed"]);

/** What became of a phase in this run: the last word of each of its steps. */
function isOf(events: readonly Event[], run: string, steps: readonly string[]): Is {
  const last = steps.flatMap((s) => events.findLast((e) => e.run_id === run && e.step === s) ?? []);
  if (last.length === 0) return null;
  if (last.some((e) => e.status === "failed")) return "failed";
  if (last.some((e) => e.status === "started")) return "in progress";
  return "done";
}

/**
 * The comment, or null while no run has begun. `waitsFor`: the DECISION ticket
 * that a merged ticket still waits for.
 */
export function progressOf(
  job: Job,
  events: readonly Event[],
  waitsFor: { key: string; url: string } | null = null,
  /** The pull request a job before this one opened and this one carries on with. */
  begunFrom: string | null = null,
): string | null {
  const run = events.findLast((e) => e.run_id !== null)?.run_id;
  if (!run) return null;
  const runs = new Set(events.flatMap((e) => e.run_id ?? [])).size;
  const lines = PHASES.flatMap(([name, steps]) => {
    const is = isOf(events, run, steps);
    return is === null ? [] : [`- ${name}: ${is}`];
  });
  const ci = ciOf(job, events, run);
  if (ci) lines.push(`- Full CI run: ${ci}`);
  const pr = events.findLast((e) => e.step === "pr" && e.status === "done")?.data?.url ?? begunFrom;
  const link = typeof pr === "string" ? `\n\nPull request: ${pr}` : "";
  const now =
    job.state === "done" && waitsFor
      ? `Merged. This ticket stays open until [${waitsFor.key}](${waitsFor.url}) is answered, and the remaining work then continues automatically.`
      : (NOW[job.state] ?? "");
  // Ended, the steps of its last run are history, and one of them may read "failed" under
  // "Merged": what it came to is all that is said, and nothing updates any more.
  if (ENDED.has(job.state)) return `**Progress:** ${now}${link}`;
  const which = runs > 1 ? ` (attempt ${runs})` : "";
  const list = lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
  return `**Progress${which}:** ${now}${list}${link}\n\nThis comment updates automatically as the work moves along.`;
}
