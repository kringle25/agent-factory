/**
 * What the last live proofs found (docs/runbooks/live-proofs.md).
 *
 * `infra/dispatcher/prove-all.ts` runs them every night and after a deploy and
 * leaves a file here. The dispatcher answers `GET /proofs` from it: 200 while
 * they hold and are not too old, so a night without any shows as well. Whoever
 * watches needs no secret for that, and gets none: only names and times.
 */
import { rename } from "node:fs/promises";
import { cleanJson } from "./secrets";

/** The pause that keeps runs away while the proofs are going. */
export const PROVING = "live-proofs";

export interface ProofsConfig {
  /** Where the last ones' result is. */
  file: string;
  maxAgeHours: number;
  /** How long to wait for the runs and the template build that are going on. */
  waitMinutes: number;
  /** How long one of them may take. */
  limitMinutes: number;
}

/** Reads `dispatcher.proofs` from config/factory.yaml; throws naming the bad key. */
export function parseProofsConfig(raw: unknown): ProofsConfig {
  const p = (raw ?? {}) as Record<string, unknown>;
  if (typeof p.file !== "string" || !/^\/[\w./-]+$/.test(p.file))
    throw new Error("dispatcher.proofs.file must be an absolute path");
  const whole = (key: string): number => {
    const n = p[key];
    if (!Number.isInteger(n) || (n as number) < 1)
      throw new Error(`dispatcher.proofs.${key} must be a whole number from 1`);
    return n as number;
  };
  return {
    file: p.file,
    maxAgeHours: whole("max_age_hours"),
    waitMinutes: whole("wait_minutes"),
    limitMinutes: whole("limit_minutes"),
  };
}

export interface ProofsResult {
  /** The release they ran from. */
  release: string;
  ended: string;
  /** Why none ran. */
  why: string | null;
  proofs: { name: string; holds: boolean; minutes: number; said: string[] }[];
  /**
   * When all of them last ran, the agents' too. After a deploy only the quick
   * ones run, and the rest keep what they said then.
   */
  full?: string;
}

/**
 * The proofs that need no agent and no lock of a run, which run after each
 * deploy without holding work back. By name, so that one added later is not
 * quick by mistake. `access` and `workers` take the template build's lock.
 */
const QUICK = new Set(["classes", "bot", "graph", "staging"]);
export const isQuick = (name: string): boolean => QUICK.has(name);

/** Long ago: the agents' proofs count as too old until a whole set has run. */
const NEVER = new Date(0).toISOString();

/** When a whole set ran last, as `before` says: only one that did run and ended so counts. */
const fullOf = (before: ProofsResult | null): string => {
  if (!before) return NEVER;
  if (before.full !== undefined) return before.full;
  // From before `full` was kept, or a run that never ran (killed, no turn): only a whole one counts.
  const isWhole = before.why === null && before.proofs.some((p) => !isQuick(p.name));
  return isWhole ? before.ended : NEVER;
};

/**
 * What a whole set found. It is the agents' last run only when it did run them;
 * one that gave up or broke off keeps the time of the one before.
 */
export function wholeInto(before: ProofsResult | null, all: ProofsResult): ProofsResult {
  const isWhole = all.why === null && all.proofs.some((p) => !isQuick(p.name));
  return { ...all, full: isWhole ? all.ended : fullOf(before) };
}

/** What the quick proofs found, in place of what they found before; the others stay as they were. */
export function quickInto(before: ProofsResult | null, quick: ProofsResult): ProofsResult {
  const ran = new Set(quick.proofs.map((p) => p.name));
  const kept = (before?.proofs ?? []).filter((p) => !ran.has(p.name));
  return { ...quick, proofs: [...quick.proofs, ...kept], full: fullOf(before) };
}

/** What they found last; null when there is none yet. A file that cannot be read is an error. */
export async function lastProofs(file: string): Promise<ProofsResult | null> {
  return (await readFile(file)).last;
}

const holdsAll = (r: ProofsResult) =>
  r.why === null && r.proofs.length > 0 && r.proofs.every((p) => p.holds);

/** Those that are running, and by when they have to have ended. */
interface Going {
  release: string;
  until: string;
}
interface ProofsFile {
  /** Null: none are. */
  going: Going | null;
  last: ProofsResult | null;
}

const readFile = async (file: string): Promise<ProofsFile> =>
  (await Bun.file(file).exists()) ? await Bun.file(file).json() : { going: null, last: null };

/** In one step, so that nobody reads half of it. */
async function write(file: string, is: ProofsFile | Going): Promise<void> {
  // Two that wait write the same file.
  const next = `${file}.${process.pid}.new`;
  await Bun.write(next, `${cleanJson(is, 2)}\n`);
  await rename(next, file);
}

/**
 * Said at each try while proofs wait for their turn, each time for a short
 * while: whoever was killed or gave up says it no more, and nobody has to clear
 * up. In a file of its own, since the other one is written by who has the lock.
 */
export const awaitProofs = (file: string, waiting: Going): Promise<void> =>
  write(`${file}.waiting`, waiting);

/** Without a file that can be read nobody waits: then what is missing is told. */
async function waitingNow(file: string, now: number): Promise<Going | null> {
  const is: Going | null = await Bun.file(`${file}.waiting`)
    .json()
    .catch(() => null);
  return is && now <= Date.parse(is.until) ? is : null;
}

/**
 * Whether a set of proofs is running now, by the file they keep: the quick
 * ones pause nothing, so this is how the janitor knows to leave the workers
 * they clone (2026-12-19: it destroyed the graph proof's VM in the middle).
 * A file that cannot be read, or not as one, says no, as before there was
 * this: the janitor then sweeps as it always did, and `log` says why.
 */
export async function isProving(
  file: string,
  now: number,
  log: (msg: string) => void,
): Promise<boolean> {
  try {
    const going = ((await readFile(file)) as Partial<ProofsFile> | null)?.going;
    return typeof going?.until === "string" && now <= Date.parse(going.until);
  } catch (e) {
    log(`janitor: cannot read ${file}, so proofs' workers are not spared: ${(e as Error).message}`);
    return false;
  }
}

/** Said before anything that can fail: if no result follows, that is one too. */
export async function beginProofs(file: string, going: Going): Promise<void> {
  // One that cannot be read must not keep the next ones from running.
  const { last } = await readFile(file).catch(() => ({ last: null }));
  await write(file, { going, last });
}

export async function keepProofs(file: string, last: ProofsResult): Promise<boolean> {
  await write(file, { going: null, last });
  return holdsAll(last);
}

/** Their turn did not come. When others are going, what those find is the result. */
export async function missProofs(file: string, release: string, why: string): Promise<void> {
  // A file that cannot be read must not take the place of why, and is told with it.
  let said = why;
  const { going, last } = await readFile(file).catch((e: unknown) => {
    said = `${why}; and the last result could not be read: ${(e as Error).message}`;
    return { going: null, last: null };
  });
  if (going) return;
  // When the agents' proofs last ran does not change because these did not.
  const full = fullOf(last);
  await keepProofs(file, { release, ended: new Date().toISOString(), why: said, proofs: [], full });
}

/** Those of the next release say how it went, and whether they ever begin. */
export async function leaveProofs(file: string): Promise<void> {
  const { last } = await readFile(file);
  await write(file, { going: null, last });
}

/** Once nothing runs any more: those that never got to their result have failed. */
export async function endProofs(file: string): Promise<void> {
  const { going, last } = await readFile(file);
  if (!going) return;
  const why = "they were ended before they were done";
  const ended = new Date().toISOString();
  await keepProofs(file, { ...going, ended, why, proofs: [], full: fullOf(last) });
}

function problemOf(
  { going, last }: ProofsFile,
  waiting: Going | null,
  live: string,
  maxAgeHours: number,
  now: number,
) {
  // These also when a time cannot be read.
  if (going && !(now <= Date.parse(going.until))) return "those that began have not ended";
  if (!last) return "there were none yet";
  const failed = last.proofs.filter((p) => !p.holds).map((p) => p.name);
  if (failed.length > 0) return `these do not hold: ${failed.join(", ")}`;
  if (!holdsAll(last))
    return "they could not run, the journal of agent-factory-live-proofs says why";
  const hours = (now - Date.parse(last.ended)) / 3_600_000;
  if (!(hours <= maxAgeHours)) return `the last ones are ${Math.round(hours)} hours old`;
  // Quick ones after a deploy keep the result fresh: those of the agents have an age of their own.
  const fullHours = last.full === undefined ? hours : (now - Date.parse(last.full)) / 3_600_000;
  if (!(fullHours <= maxAgeHours))
    return `those of the agents are ${Math.round(fullHours)} hours old`;
  // After a deploy those of the new release are going or wait for their turn. Or
  // the old one's do, which hand over to them: so it is not asked whose they are.
  if (!going && !waiting && last.release !== live)
    return `they are of ${last.release}, and ${live} is live`;
  return null;
}

/** The answer to `GET /proofs` from the release that is live. */
export async function proofsAnswer(
  { file, maxAgeHours }: Pick<ProofsConfig, "file" | "maxAgeHours">,
  live: string,
  now = Date.now(),
): Promise<Response> {
  const is = await readFile(file);
  // What they said last still counts for a moment when they have begun.
  const waiting = is.going ? null : await waitingNow(file, now);
  const problem = problemOf(is, waiting, live, maxAgeHours, now);
  const { release = null, ended = null } = is.last ?? {};
  return Response.json(
    { holds: problem === null, problem, release, ended, going: is.going, waiting },
    { status: problem ? 503 : 200 },
  );
}
