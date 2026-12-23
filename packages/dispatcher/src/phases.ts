/**
 * The agent's phases in a worker (architecture section 4, steps 6 to 8): what
 * it is given before it starts, the plan, and the work by that plan. The task
 * says the same to every agent; only its adapter knows its CLI.
 */
import type { AgentResult } from "@agent-factory/adapters";
import { type CallOptions, callAgent, UpstreamFailed } from "./agent-call";
import { askingTask, type Decision, type DecisionLimits, readDecisions } from "./decisions";
import { FILE_MAX_BYTES, MORE_CRITERIA } from "./evidence";
import { PLAN_SHAPE, type Plan, type PlanLimits, readPlan } from "./plan";
import type { PveClient } from "./proxmox/api";
import { type Worker, workerRun, workerWrite } from "./proxmox/workers";
import { NeedsPerson, RedNotOurs } from "./runner";
import { saying } from "./say";
import { NOTHING_USABLE } from "./store";
import { fold, listIn, quoteTail } from "./ticket-text";

const CONTEXT = "/workspace/.context";
/** Not in the repo, so it can never be part of the change. */
const PLAN_FILE = "/home/worker/plan.json";
const RESULT_FILE = "/home/worker/result.json";
const RUN_MS = 60_000;

/** Fails when the folder is there: what is in it would pass for this run's. Git is told to leave it out. */
const MAKE = `set -euo pipefail
[ -d /workspace/.git ] || { echo 'there is no repo in /workspace yet' >&2; exit 1; }
mkdir "$1"
mkdir -p "$@" /workspace/.git/info
printf '\\n/.context/\\n' >> /workspace/.git/info/exclude`;
/**
 * The workspace is the agent's, so it could move root's folder away and put its
 * own there. Not one that nothing can change.
 */
const CLOSE = `set -euo pipefail
chown -R root:root "$@"
chmod -R u=rwX,go=rX "$@"
chattr -R +i "$1"`;

/**
 * Gives the worker the run's context files and the settings of every CLI that
 * may run in it, a reviewer's too. All of it is root's.
 */
export async function giveContext(
  pve: PveClient,
  w: Worker,
  files: Readonly<Record<string, string>>,
  settings: readonly { file: string; text: string }[],
): Promise<void> {
  if (settings.length === 0) throw new Error("an agent without settings has no deny rules");
  const folders = settings.map(({ file }) => file.slice(0, file.lastIndexOf("/")));
  await workerRun(pve, w, ["bash", "-c", MAKE, "-", CONTEXT, ...folders], RUN_MS);
  for (const [name, text] of Object.entries(files))
    await workerWrite(pve, w, `${CONTEXT}/${name}`, text);
  for (const { file, text } of settings) await workerWrite(pve, w, file, text);
  await workerRun(pve, w, ["bash", "-c", CLOSE, "-", CONTEXT, ...folders], RUN_MS);
}

/** All that a call needs besides its task and its name. */
export type Phase = Omit<CallOptions, "task" | "name">;

export const FIRST = `Read \`${CONTEXT}/system-prompt.md\` and \`${CONTEXT}/rules.md\` in full before anything else: your task and its rules.`;

const listOf = (problems: string[]) => problems.map((p) => `- ${p}`).join("\n");

/** For what comes up after the plan. */
export const LOOK_UP =
  "Before you change something that a file exports and that the plan does not have in `symbols`, ask the tool `get_neighbors` of the MCP server `graph` who uses it, with a `label` such as `src/a.ts::save`, and see to every user. Without that the work is sent back.";

const SENSITIVE = "such as that for sign-in, billing, detection or deployment";
/** For a run begun from the ticket's open pull request: its commits are the work so far. */
const ON_ITS_PULL =
  "The branch you are on is this ticket's open pull request: its commits hold the work done on the ticket so far. Add only what the ticket still needs on top of them, uncommitted. When it needs nothing more, change nothing. Never move, reset or rewrite the branch's commits.";

/** For whoever changes files by a plan. The guard holds them to the same (scope.ts). */
export const BEYOND_PLAN = `The plan may have missed a file that has to change too: change that as well, whatever app or package it is in, unless the task puts it out of bounds or the repo guards it. That holds for the repo's own checks, scripts, lists of exceptions, workflows and docs for agents as well: change one as a developer of this repo would, when the ticket asks for it or the change cannot be right without it, and never only so that a check lets this change through. A person sees each such change, for the pull request is marked. Beyond that only sensitive code, ${SENSITIVE}, is closed when the plan does not name the file, and a change to it is sent back. When the work then needs a test for a line under "Done when" that the plan does not have, such as one in a browser for a screen, write it and name it in \`${MORE_CRITERIA}\`: a JSON list of objects like those in the plan's \`criteria\`. Keep what is in that file already.`;

/**
 * For whoever changes files. A play of the benchmark spent 30 of its minutes on
 * the agent running the whole suite of `apps/api`, which the checks then ran
 * again after it (2026-12-14).
 */
export const leaveChecks = (checks: readonly string[]) =>
  `When you are done, the dispatcher itself commits the change with the repo's own hooks and ${checks.length === 0 ? "runs no checks beside them" : `runs ${checks.map((c) => `\`${c}\``).join(", ")}`}, and gives you back what fails. So do not run those yourself, nor anything the hooks run: run the test files that you write or change and those of the code that you change, a file at a time. Only what the repo makes from its code, such as the description of an API, you make anew yourself with the repo's own command when that code changes, so that the checks find it up to date.`;

/** How a criterion is shown, for whoever writes or changes its test. */
export const EVIDENCE =
  "The dispatcher runs each test in `criteria` by its file and full title, first on the repo without your change and with only your test files added, then with the change. It has to fail there and pass here. Then a reviewer who does not see the plan judges by that test whether the line holds, so it has to check what the line says.";

/** For a target whose browser tests are recorded. */
const inBrowser = ({ seen, target }: PlanLimits) =>
  seen.length === 0
    ? ""
    : ` What a person sees is shown by a test that uses the running app in a browser, in a file that matches \`${target.browserTests.join("`, `")}\`. The dispatcher records it for whoever merges. A change to a file that matches \`${seen.join("`, `")}\` needs at least one such test among \`criteria\`.`;

const planTask = (l: PlanLimits) => `${FIRST}

This is the planning phase. Change nothing in the repo yet. Find out what the task needs and write your plan to \`${PLAN_FILE}\`, as JSON with exactly these keys:

${PLAN_SHAPE}

The MCP server \`graph\` has the code graph of the repo as it is now: every function, class, type and constant, and who calls, imports or mentions it. Before you plan to change one of them that a file exports, ask its tool \`get_neighbors\` who uses it, with the path and the name as the \`label\`, such as \`src/a.ts::save\`. The lines with \`<--\` are its users. Plan for each of them, and put what you looked up in \`symbols\`: a plan that changes something without that is sent back. Name every file that has to change, in whatever app or package: sensitive code that the plan leaves out, ${SENSITIVE}, stays closed.

For each line under "Done when" name at least one test in \`criteria\`. ${EVIDENCE}${inBrowser(l)} If a line cannot be shown by such a test, do not name one that shows something else: ask.

${askingTask(l.decisions)}

You are done when the file is there and says all you will do. The work is done by that plan, in a new session that knows only the plan and the task.
`;

const implementTask = (plan: Plan, l: DecisionLimits, checks: readonly string[]) => `${FIRST}

This is the implementation phase. Do the task by this plan, which was checked and accepted:

${JSON.stringify(plan)}

Write the tests first and see them fail, then make the change and see them pass. Change the files the plan names. ${BEYOND_PLAN} Leave the change uncommitted in the workspace. What the repo guards is not yours to write, and the services that its tests need are running already.

${EVIDENCE} Give those tests exactly the titles that the plan has.

${leaveChecks(checks)}

${LOOK_UP}

At the end write \`${RESULT_FILE}\`, as JSON with exactly this key:

{ "decisions": [] }

${askingTask(l)}

You are done when every line under "Done when" holds, the tests you touched pass and that file is there.
`;

/** The control arm's one session: the task as the context gives it, and the same rules of the work. */
const plainTask = (l: DecisionLimits, checks: readonly string[]) => `${FIRST}

Do the task. Write the tests first and see them fail, then make the change and see them pass. Change only what the task needs. Leave the change uncommitted in the workspace. What the repo guards is not yours to write, and the services that its tests need are running already.

${leaveChecks(checks)}

${LOOK_UP}

At the end write \`${RESULT_FILE}\`, as JSON with exactly this key:

{ "decisions": [] }

${askingTask(l)}

You are done when every line under "Done when" holds, the tests you touched pass and that file is there.
`;

/** For the second try: what the first one left was not accepted. */
const againTask = (file: string, problems: string[]) =>
  `\nThis was asked before, and what was done then is still there: do not do it again. Only this was not accepted. Change it, and leave \`${file}\` complete:\n\n${listOf(problems)}\n`;

/** All that an agent is told here, for this plan: the benchmark tells by it whether that changed. */
export const phasePrompts = (plan: Plan, l: PlanLimits): string[] => [
  planTask(l),
  // The target's checks stand in by a name: they are its config, not a prompt.
  implementTask(plan, l.decisions, ["{checks}"]),
  // The control arm's one task: a change to it is a change of what its agent is told.
  plainTask(l.decisions, ["{checks}"]),
  againTask(PLAN_FILE, ["a problem"]),
];

/** The agent's or the ticket's doing, and not its worker's or its provider's. */
export class AgentFailed extends Error {
  /** The CLI did not start or broke off without its own end: no sign of what its agent could do. */
  constructor(
    message: string,
    readonly isUnexplained = false,
  ) {
    super(message);
  }
}

/** Throws unless the agent got to its own end; the provider's doing is not the ticket's. */
function mustEnd(phase: string, r: AgentResult): void {
  if (r.status === "upstream_error") throw new UpstreamFailed(r);
  if (r.status === "limit")
    throw new AgentFailed(`${phase} ran into its limit of ${r.limit}: ${r.why}`);
  if (r.status === "failed")
    throw new AgentFailed(`${phase} failed: ${r.why}`, r.isUnexplained === true);
}

/** As the agent's user: root would follow a link to what only root may read or remove. */
const asWorker = ({ pve, worker }: Pick<Phase, "pve" | "worker">, command: string[]) =>
  workerRun(pve, worker, ["runuser", "-u", "worker", "--", ...command], RUN_MS);

/** What an agent left in this file, cut off after the most that one may have; null when it is not there. */
export async function leftIn(
  o: Pick<Phase, "pve" | "worker">,
  file: string,
): Promise<string | null> {
  const look = `[ -f "$1" ] || exit 0; printf 'it is there\\n'; head -c ${FILE_MAX_BYTES + 1} "$1"`;
  const said = await asWorker(o, ["bash", "-c", look, "-", file]);
  const mark = "it is there\n";
  return said.startsWith(mark) ? said.slice(mark.length) : null;
}

export interface Asked<T> {
  /** For a person: whose call it was. */
  what: string;
  /** For each try another one. */
  name: () => string;
  task: string;
  /** Where the agent has to leave its answer. */
  file: string;
  read: (text: string) => Promise<{ value: T } | { problems: string[] }>;
  /** Done after each call, however that ended. */
  after?: () => Promise<void>;
}

/**
 * A problem without what changes from run to run: how long a command took and
 * where a line is now say nothing new. Other numbers stay, such as which
 * criterion a problem is about.
 */
const gist = (problem: string) =>
  problem.replace(/\d+(?:\.\d+)?\s?(?:ms|s|m|min)\b/g, "").replace(/[:(]\d+(?:[:,]\d+)*\)?/g, "");

/**
 * What a call leaves in a file, checked. It gets one more try with what was
 * wrong, and a last one when all of that was put right and only something else
 * is wrong now, which it was never told. Then a person has to look.
 */
export async function askFor<T>(o: Phase, a: Asked<T>): Promise<T> {
  // One that an earlier call left would pass for this one's.
  await asWorker(o, ["rm", "-rf", "--", a.file]);
  let problems: string[] = [];
  const told = new Set<string>();
  let tries = 0;
  /** What the agent said at the end of its last call: in its own words, the clearest why. */
  let said: string | undefined;
  while (tries < 3 && !problems.some((p) => told.has(gist(p)))) {
    for (const p of problems) told.add(gist(p));
    const why = tries++ === 0 ? "" : againTask(a.file, problems);
    try {
      const r = await callAgent({ ...o, name: a.name(), task: a.task + why });
      mustEnd(a.what, r);
      if (r.status === "ok") said = r.said;
    } catch (e) {
      // Told as well, but the error stays what it is: that says whose doing it was.
      await a.after?.().catch((then: Error) => {
        saying(e, `${then.message}, after: ${(e as Error).message}`);
      });
      throw e;
    }
    await a.after?.();
    const text = await leftIn(o, a.file);
    if (text === null) problems = [`There is no file \`${a.file}\`.`];
    else if (Buffer.byteLength(text) > FILE_MAX_BYTES)
      problems = [`It is longer than ${FILE_MAX_BYTES / 1024} KiB.`];
    else {
      const read = await a.read(text).catch((e: unknown) => {
        // The run ends here: what the agent said is why, in its own words.
        if (e instanceof RedNotOurs && said?.trim()) e.said = said.trim();
        throw e;
      });
      if ("value" in read) return read.value;
      problems = read.problems;
    }
  }
  // The ticket gets what fits; the dispatcher's log gets every problem.
  throw new NeedsPerson(gaveUp(a.what, tries, problems, said), listOf(problems));
}

/** At most this much of the end of what the agent said goes on a ticket. */
const SAID_MAX = 700;
/** The runner cuts a reason at 2,000 characters (`messageOf`): all of this fits below that. */
export const REASON_MAX = 1900;

/**
 * Why a person is needed, as they read it: the end of the agent's own last words leads, for
 * that says in plain language what it came to, marked as its own account; what the factory
 * could not accept follows, counted and folded away, cut to fit so the fold always closes.
 * The first line stays as it was: the store knows the reason by it.
 */
export function gaveUp(what: string, tries: number, problems: string[], said?: string): string {
  const head = `${what} ${NOTHING_USABLE} ${tries} tries.`;
  const words = said?.trim()
    ? `\n\nIn the agent's own words (the factory did not check this):\n\n${quoteTail(said, SAID_MAX)}`
    : "";
  const title = `What the factory couldn't accept (${problems.length})`;
  // The words are held to SAID_MAX as quoted, so the problems always have this much room.
  const room = REASON_MAX - head.length - words.length - fold(title, "").length - 4;
  return `${head}${words}\n\n${fold(title, listIn(problems, room))}`;
}

/** The agent's plan, which keeps to the ticket. */
export function planPhase(o: Phase, limits: PlanLimits): Promise<Plan> {
  let tries = 0;
  return askFor(o, {
    ...{ what: "The plan", name: () => `plan-${++tries}`, file: PLAN_FILE },
    task: planTask(limits),
    read: async (text) => {
      const read = await readPlan(text, limits);
      return "plan" in read ? { value: read.plan } : read;
    },
  });
}

/** The agent's change by its plan, uncommitted in the workspace, and what it found that only a person can settle. */
export function implementPhase(
  o: Phase,
  /** None for the benchmark's control arm: one session that does the task as it is. */
  plan: Plan | null,
  limits: DecisionLimits,
  /** What the agent changed without having looked up who uses it, in words for it. */
  notLookedUp: () => Promise<string[]>,
  /** What the dispatcher runs after the work, for the agent to leave to it. */
  checks: readonly string[],
  /** Begun from the ticket's open pull request, whose commits hold the work done on it so far. */
  onItsPull = false,
): Promise<{ decisions: Decision[] }> {
  const l = { ...limits, asked: [...limits.asked, ...(plan?.decisions ?? [])] };
  let tries = 0;
  const task = plan ? implementTask(plan, l, checks) : plainTask(l, checks);
  return askFor(o, {
    ...{ what: "The implementation", name: () => `implement-${++tries}`, file: RESULT_FILE },
    task: onItsPull ? `${task}\n\n${ON_ITS_PULL}` : task,
    read: async (text) => {
      let raw: { decisions?: unknown } | null;
      try {
        raw = JSON.parse(text);
      } catch (e) {
        return { problems: [`It is not JSON: ${(e as Error).message}`] };
      }
      const read = await readDecisions(raw?.decisions, l);
      // A question that stops the work ends the run, so that work is not judged.
      if ("decisions" in read && read.decisions.some((d) => d.blocking)) return { value: read };
      const problems = [...("problems" in read ? read.problems : []), ...(await notLookedUp())];
      return "problems" in read || problems.length > 0 ? { problems } : { value: read };
    },
  });
}
