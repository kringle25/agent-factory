/**
 * A run's clone of the target in its worker (architecture section 4, step 6),
 * before any agent is there: the commits that the template's mirror lacks, the
 * branch at the run's base, and what the target runs to set itself up.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type EvidenceConfig, parseEvidenceConfig } from "./evidence";
import { packFor } from "./mirror";
import { CommandFailed } from "./proxmox/api";
import {
  isCommit,
  MANIFEST_FILE,
  PAST_BUN_DIR,
  type PinSource,
  PLAYWRIGHT_VERSIONS_FILE,
  readPin,
  TODAYS_BUN_DIR,
  VERSION,
} from "./proxmox/template-plan";
import { workerRun } from "./proxmox/workers";
import { fetchSource, type TransferOptions } from "./transfer";
import { SOURCE } from "./upload";

const MIN = 60_000;
const GIT_MS = 10 * MIN;
const SETUP_MS = 20 * MIN;
const PACK = "/var/lib/agent-factory/source.bundle";

/** What a worker does with the target: `work` in config/targets/<name>.yaml. */
export interface WorkConfig {
  /** Sets up a fresh clone, hooks included. */
  setup: string;
  /** Folders that git ignores and the target's tests write to. The confinement would close them. */
  scratch: string[];
  /** The fast checks of a change; `{workspace}` is the ticket's. */
  checks: string[];
  /**
   * A workspace's own checks, in place of `checks`, for one that those cannot
   * check. None is a choice made here: the hooks, the criteria's tests and CI.
   */
  workspaceChecks?: Record<string, string[]>;
  /** A file of the target that names, quoted, each workspace that `checks` can check. */
  checksCover?: string | null;
  /** How long each of them may take. */
  checkMinutes: number;
  /** How one test is run that stands for an acceptance criterion. */
  evidence: EvidenceConfig;
}

const isLine = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "" && !/[\r\n\0]/.test(v);
const FOLDER = /^(?!.*\.\.)[\w.][\w.-]*(?:\/[\w.-]+)*$/;

/** Reads `work` from config/targets/<name>.yaml; throws naming the bad key. */
export function parseWorkConfig(raw: unknown): WorkConfig {
  const w = ((raw as { work?: unknown } | null)?.work ?? {}) as Record<string, unknown>;
  if (!isLine(w.setup)) throw new Error("work.setup must be a command");
  if (!Array.isArray(w.scratch) || !w.scratch.every((f) => typeof f === "string" && FOLDER.test(f)))
    throw new Error("work.scratch must list folders in the target's repo");
  if (!Array.isArray(w.checks) || w.checks.length === 0 || !w.checks.every(isLine))
    throw new Error("work.checks must list at least one command");
  const minutes = w.check_minutes;
  if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 120)
    throw new Error("work.check_minutes must be a whole number from 1 to 120");
  const own = w.workspace_checks ?? {};
  if (typeof own !== "object" || own === null || Array.isArray(own))
    throw new Error("work.workspace_checks must map workspaces to their checks");
  for (const [workspace, list] of Object.entries(own)) {
    if (!FOLDER.test(workspace))
      throw new Error(`work.workspace_checks: ${workspace} is no folder`);
    if (!Array.isArray(list) || !list.every(isLine))
      throw new Error(`work.workspace_checks.${workspace} must list commands, or none`);
  }
  const cover = w.checks_cover ?? null;
  if (cover !== null && !(typeof cover === "string" && FOLDER.test(cover)))
    throw new Error("work.checks_cover must be a file in the target's repo");
  return {
    ...{ setup: w.setup, scratch: w.scratch, checks: w.checks },
    workspaceChecks: own as Record<string, string[]>,
    checksCover: cover,
    checkMinutes: minutes as number,
    evidence: parseEvidenceConfig(w.evidence),
  };
}

/** Arguments: the bundle. Its commits stay when git tidies the mirror, for they have refs. */
const ADD = `set -euo pipefail
git -C "$2" fetch --quiet --no-tags "$1" '+refs/factory/*:refs/factory/*'
rm "$1"`;
/**
 * Arguments: the mirror, the protected branch and its commit, the run's branch
 * and its base. The clone borrows the mirror's objects, which the agent cannot
 * write to.
 */
const CLONE = `set -euo pipefail
as_worker() { env -C / runuser -u worker -- env HOME=/home/worker "$@"; }
install -d -o worker -g worker /workspace
as_worker git clone --quiet --shared --no-checkout --single-branch --branch "$2" "$1" /workspace
as_worker git -C /workspace update-ref "refs/remotes/origin/$2" "$3"
as_worker git -C /workspace checkout --quiet --no-track -B "$4" "$5"`;
/** Arguments: the command. With the login shell's PATH, where the target's tools are. */
const SETUP = `set -euo pipefail
runuser -u worker -- env -C /workspace HOME=/home/worker bash -lc "$1" 2>&1 | tail -c 4000`;
/**
 * Arguments: the folders. Those above one may be new too. An old commit may not
 * ignore one yet, and then this clone does. One that has files of the repo is
 * refused: new files next to them would be left out of the change in silence.
 */
const SCRATCH = `set -euo pipefail
cd /workspace
as_worker() { runuser -u worker -- "$@"; }
for f in "$@"; do
  as_worker mkdir -p "$f"
  as_worker git check-ignore --quiet "$f/any" && continue
  has=$(as_worker git ls-files -- "$f")
  [ -z "$has" ] || { echo "git does not ignore $f, and the repo has files in it" >&2; exit 1; }
  as_worker mkdir -p .git/info
  as_worker sh -c 'printf "\\n/%s/\\n" "$1" >> .git/info/exclude' - "$f"
  as_worker git check-ignore --quiet "$f/any" || { echo "git does not ignore $f" >&2; exit 1; }
done`;

export interface PrepareOptions extends TransferOptions {
  /** The dispatcher's mirror of the target, with both commits. */
  mirror: string;
  /** Where the dispatcher has the files for its workers, in a folder per run. */
  uploads: string;
  branch: string;
  base: string;
  /** The protected branch, and the commit it is at. */
  main: { branch: string; commit: string };
  work: WorkConfig;
  /**
   * For a commit of the past (the benchmark's): where the target pins its bun. The worker then
   * runs the bun that commit pins, which its own tests are written for, before anything runs.
   */
  pastBun?: PinSource;
  /**
   * The commit whose pin is read, when it is not the one checked out: a judgement checks out the
   * agent's commit, and it is the case's base that says which bun the case is on, not what the
   * agent (or the real fix) wrote into the pin file.
   */
  pastBunAt?: string;
  /**
   * For a commit of the past: where the target pins its Playwright. The template must have that
   * version's browsers (toolchain.past_playwright), or the commit's browser tests cannot run.
   * Read at pastBunAt, as the bun is.
   */
  pastPlaywright?: PinSource;
  /** Who hears which bun a commit of the past runs with. */
  log?: (msg: string) => void;
}

/**
 * Arguments: the bun the commit pins. A template has today's as /usr/local/bin/bun and those of
 * the past under PAST_BUN_DIR (template-plan.ts); this points bun and bunx at the pinned one.
 */
const NO_SUCH_BUN = "which this template does not have";
const USE_BUN = `set -euo pipefail
v=$1
[ "$(/usr/local/bin/bun --version)" = "$v" ] && { echo "bun $v"; exit 0; }
b=${PAST_BUN_DIR}/$v/bun
[ -x "$b" ] || { echo "the commit pins bun $v, ${NO_SUCH_BUN}: list it in toolchain.past_bun, with its sha256 in infra/dispatcher/bun-sha256.txt, and rebuild the template" >&2; exit 1; }
# Today's stays where the factory's own tools find it (graph.ts).
[ -e ${TODAYS_BUN_DIR}/bun ] || { install -d ${TODAYS_BUN_DIR} && install -m 0755 /usr/local/bin/bun ${TODAYS_BUN_DIR}/bun; }
install -m 0755 "$b" /usr/local/bin/bun
install -m 0755 "$b" /usr/local/bin/bunx
[ "$(/usr/local/bin/bun --version)" = "$v" ] || { echo "bun is not $v after the switch" >&2; exit 1; }
echo "bun $v"`;

/** A tool the commit pins that the template lacks: a rebuild mends it, and trying again does not. */
export class MissingFromTemplate extends Error {}
/** A bun the commit pins that the template lacks. */
export class MissingBun extends MissingFromTemplate {}
/** A Playwright the commit pins whose browsers the template lacks. */
export class MissingPlaywright extends MissingFromTemplate {}

const NO_PIN_FILE = "__no_pin_file__";
/**
 * Arguments: the pin file, and the commit to read it at ("-": the checked-out tree). Prints the
 * file, or NO_PIN_FILE when that commit has none; any other failure is the command's, a commit the
 * workspace does not have among them.
 */
const READ_PIN = `set -euo pipefail
as_worker() { env -C / runuser -u worker -- env HOME=/home/worker "$@"; }
if [ "$2" = - ]; then
  f=/workspace/$1
  if [ -e "$f" ]; then cat -- "$f"; else echo ${NO_PIN_FILE}; fi
else
  # Absent is an empty listing; any error of git (a commit the workspace lacks among them) stops
  # here, and a folder is no pin file.
  entry=$(as_worker git -C /workspace ls-tree "$2" -- "$1")
  if [ -z "$entry" ]; then echo ${NO_PIN_FILE}
  else
    case "$entry" in *" blob "*) ;; *) echo "$1 at $2 is no file: $entry" >&2; exit 1 ;; esac
    as_worker git -C /workspace cat-file blob "$2:$1"
  fi
fi`;

/**
 * The commit's own bun, said through `say`. Only a commit with no pin at all (no file, or no bun
 * in it) runs on today's, and says so. A pin that names two buns, or a read that fails for any
 * other reason, stops the run rather than let it go on with a bun the commit never had.
 */
async function useCommitsBun(
  o: PrepareOptions,
  pin: PinSource,
  say: (what: string) => void,
): Promise<void> {
  // "-" for the checked-out tree: Proxmox may drop an empty argument (proxmox/api.ts).
  const at = o.pastBunAt ?? "-";
  const raw = await workerRun(o.pve, o.worker, ["bash", "-c", READ_PIN, "-", pin.file, at], MIN);
  if (raw.trim() === NO_PIN_FILE) {
    say(`its bun is not set (there is no ${pin.file}), so today's runs it`);
    return;
  }
  // A mark at the start of the file (U+FEFF) is no part of the pin. (Windows line ends need
  // nothing: a JavaScript `$` of a multiline pattern ends a line before a \r too.)
  const mark = String.fromCharCode(0xfeff);
  const text = raw.startsWith(mark) ? raw.slice(mark.length) : raw;
  if (!new RegExp(pin.pattern, "m").test(text)) {
    // A line that names bun in a shape the pattern does not read is a pin all the same.
    const line = text.split("\n").find((l) => /^\s*bun(\s|$)/.test(l));
    if (line !== undefined)
      throw new Error(
        `${pin.file} names bun as "${line.trim()}", which ${pin.pattern} does not read`,
      );
    say(`its bun is not set (${pin.file} names none), so today's runs it`);
    return;
  }
  // Two buns that differ throw here.
  const version = readPin(text, pin, `bun in ${pin.file}`);
  // It becomes a path below: nothing but a plain version may.
  if (!VERSION.test(version) || version.includes(".."))
    throw new Error(`${pin.file} pins bun "${version}", which is no plain version`);
  const out = await workerRun(o.pve, o.worker, ["bash", "-c", USE_BUN, "-", version], MIN).catch(
    (e: unknown) => {
      if (e instanceof CommandFailed && e.why.includes(NO_SUCH_BUN))
        throw new MissingBun(e.message);
      throw e;
    },
  );
  say(`${out.trim()}, as ${pin.file} pins`);
}

/** Argument: a Playwright version. Prints whether the template has its browsers. */
const HAS_PLAYWRIGHT = `set -euo pipefail
[ -f ${PLAYWRIGHT_VERSIONS_FILE} ] || { echo unlisted; exit 0; }
if grep -qxF -- "$1" ${PLAYWRIGHT_VERSIONS_FILE}; then echo has; else echo lacks; fi`;

/**
 * The commit's Playwright must be one the template has browsers for, or its browser tests die
 * with "Executable doesn't exist", which reads as a failing test.
 * A commit with no pin, or a pin naming none, is left alone and said.
 */
async function needCommitsPlaywright(
  o: PrepareOptions,
  pin: PinSource,
  say: (what: string) => void,
): Promise<void> {
  const at = o.pastBunAt ?? "-";
  const raw = await workerRun(o.pve, o.worker, ["bash", "-c", READ_PIN, "-", pin.file, at], MIN);
  if (raw.trim() === NO_PIN_FILE || !new RegExp(pin.pattern, "m").test(raw)) {
    say(`its playwright is not pinned in ${pin.file}, so today's browsers are what it has`);
    return;
  }
  const version = readPin(raw, pin, `playwright in ${pin.file}`);
  if (!VERSION.test(version))
    throw new Error(`${pin.file} pins playwright "${version}", which is no plain version`);
  const has = (
    await workerRun(o.pve, o.worker, ["bash", "-c", HAS_PLAYWRIGHT, "-", version], MIN)
  ).trim();
  if (has === "has") {
    say(`playwright ${version}, as ${pin.file} pins, has its browsers`);
    return;
  }
  throw new MissingPlaywright(
    has === "unlisted"
      ? `this template does not list its Playwright versions (${PLAYWRIGHT_VERSIONS_FILE}): rebuild it`
      : `the commit pins playwright ${version}, whose browsers this template does not have: list it in toolchain.past_playwright and rebuild the template`,
  );
}

/** Makes the workspace. What the confinement needs of it is there after that, its hooks path too. */
export async function makeWorkspace(o: PrepareOptions): Promise<void> {
  const run = (script: string, ms: number, ...args: string[]) =>
    workerRun(o.pve, o.worker, ["bash", "-c", script, "-", ...args], ms);
  const manifest = JSON.parse(
    await workerRun(o.pve, o.worker, ["cat", MANIFEST_FILE], MIN),
  ) as Partial<Record<"target", { commit?: unknown; mirror?: unknown }>>;
  const { commit: has, mirror: from } = manifest.target ?? {};
  if (typeof has !== "string" || !isCommit(has) || typeof from !== "string")
    throw new Error("the template's manifest does not say which commit of the target it has");

  const dir = join(o.uploads, o.run);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const needs = [o.base, o.main.commit];
  if (await packFor(o.mirror, o.run, { needs, has }, join(dir, SOURCE))) {
    await workerRun(o.pve, o.worker, ["mkdir", "-p", dirname(PACK)], MIN);
    await fetchSource(o, PACK);
    await run(ADD, GIT_MS, PACK, from);
  }
  await run(CLONE, GIT_MS, from, o.main.branch, o.main.commit, o.branch, o.base);
  // Before the setup, which runs `bun install` and the like with it.
  if (o.pastBun) await useCommitsBun(o, o.pastBun, (what) => o.log?.(`${o.run}: ${what}`));
  if (o.pastPlaywright)
    await needCommitsPlaywright(o, o.pastPlaywright, (what) => o.log?.(`${o.run}: ${what}`));
  await run(SETUP, SETUP_MS, o.work.setup).catch((e) => {
    if (!(e instanceof CommandFailed)) throw e;
    throw new Error(`the target could not be set up with \`${o.work.setup}\`: ${e.why}`);
  });
  if (o.work.scratch.length > 0) await run(SCRATCH, MIN, ...o.work.scratch);
}
