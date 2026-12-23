/**
 * What a change has to pass in its worker before it is handed back
 * (architecture section 4, steps 9 and 11): the target's hooks, on a real
 * commit, and its fast checks.
 *
 * The commit is made of the tree that was reviewed, right on the run's base,
 * whatever the agent left in git's index or committed itself.
 */
import { AS_COMMITTER, COMMITTER_ENV, type HooksConfig } from "./hooks";
import type { WorkConfig } from "./prepare";
import { type PveClient, WorkerOutOfMemory } from "./proxmox/api";
import { isCommit } from "./proxmox/template-plan";
import { type Worker, workerRun, workerWrite } from "./proxmox/workers";
import { saying, textOf } from "./say";
import { redact } from "./secrets";
import { keepTree } from "./workspace";

const MIN = 60_000;
const DIR = "/var/lib/agent-factory/checks";
/** With the target's typecheck in its pre-push hook. */
const COMMIT_MINUTES = 30;
/** How much of the end of what a check printed is read, and how much an agent or a person is shown. */
const READ_BYTES = 64 * 1024;
const SHOWN = 4000;

/**
 * Runs a script as a unit of its own. In the guest agent's it would take that
 * along when the VM runs out of memory. What it leaves running ends with it.
 * Arguments: the script's file, the unit, its seconds, how many bytes to show,
 * and what runs the script. Prints its exit code and what systemd made of it,
 * then the end of what it printed.
 */
const IN_UNIT = `set -uo pipefail
file=$1 unit=$2 seconds=$3 bytes=$4
shift 4
chmod 644 "$file"
kills() { awk '$1 == "oom_kill" { print $2 }' /proc/vmstat 2>/dev/null; }
killed=$(kills)
said=$(systemd-run --wait --collect --unit="$unit" --uid=worker --gid=worker --working-directory=/workspace \\
  -p RuntimeMaxSec="$seconds" -p TimeoutStopSec=30 -p StandardOutput="file:$file.out" -p StandardError="file:$file.out" \\
  "$@" 2>&1)
code=$?
result=$(sed -n 's/.*[Ff]inished with result: *//p' <<< "$said")
[ -n "$result" ] || { echo "$said" >&2; exit 1; }
# The kernel killing anything meanwhile, a test database's container too, ends the check for memory.
# Also a container that met a memory limit of its own: none of the target's has one today.
[ "$(kills)" = "$killed" ] || result=oom-kill
echo "$code $result"
tail -c "$bytes" "$file.out"`;

interface In {
  pve: PveClient;
  worker: Worker;
}
export interface Ended {
  code: number;
  isLate: boolean;
  /** The end of what it printed, without any secret. */
  said: string;
}

/** Runs a command of the target's as the worker's user, with an empty home. */
export async function inUnit(
  o: In,
  script: string,
  minutes: number,
  ...args: string[]
): Promise<Ended> {
  const name = crypto.randomUUID().slice(0, 8);
  const file = `${DIR}/${name}`;
  await workerRun(o.pve, o.worker, ["mkdir", "-p", DIR], MIN);
  await workerWrite(o.pve, o.worker, file, script);
  const how = [file, `af-check-${name}`, String(minutes * 60), String(READ_BYTES + 1)];
  const command = ["bash", "-c", IN_UNIT, "-", ...how, ...COMMITTER_ENV, "bash", file, ...args];
  const out = await workerRun(o.pve, o.worker, command, (minutes + 2) * MIN);
  const at = out.indexOf("\n");
  const [code = "", result = ""] = out.slice(0, at).split(" ");
  // Not the change's doing, or not known to be.
  if (result === "oom-kill")
    throw new WorkerOutOfMemory("the worker ran out of memory while a check ran");
  if (!/^\d+$/.test(code) || !ENDS.has(result))
    throw new Error(`a check did not run: ${out.slice(0, 200)}`);
  const tail = out.slice(at + 1);
  // The line that was cut could begin with half a secret, which nothing would find.
  const whole = Buffer.byteLength(tail) > READ_BYTES ? tail.slice(tail.indexOf("\n") + 1) : tail;
  return {
    code: Number(code),
    isLate: result === "timeout",
    said: redact(whole).trim().slice(-SHOWN),
  };
}
/** How a script of the target's can end, by systemd's names. Others are the worker's doing. */
const ENDS = new Set(["success", "exit-code", "signal", "core-dump", "timeout"]);

/** A check that failed, for the agent. */
const failed = (what: string, { code, isLate, said }: Ended, minutes: number): string => {
  const how = isLate ? `did not end within ${minutes} minutes` : `ended with ${code}`;
  return `${what} ${how}. The last it printed:\n\n\`\`\`text\n${said.replaceAll("```", "'''")}\n\`\`\`\n`;
};

/** What an agent left, or a hook that was ended at its time limit: none of it runs any more. */
const UNLOCK = `find .git -name '*.lock' -user "$(id -u)" -delete`;
/**
 * The agent's locks, and what it left half done, may be in the way of the one
 * commit. Apart from that: what fails here is not the hooks' doing.
 */
const READY = `set -euo pipefail
cd /workspace
tree=$1 base=$2 branch=$3
${UNLOCK}
rm -rf .git/{MERGE_HEAD,MERGE_MSG,MERGE_MODE,AUTO_MERGE,SQUASH_MSG,CHERRY_PICK_HEAD,REVERT_HEAD,rebase-merge,rebase-apply,sequencer}
git symbolic-ref HEAD "refs/heads/$branch"
git update-ref "refs/heads/$branch" "$base"
git read-tree "$tree"
git update-index -q --refresh || [ $? -eq 1 ]`;
/** The hook gets its line without a pipe, for it may end before it has read it. */
const COMMIT = `set -euo pipefail
branch=$1 was=$2 hook=$3 message=$4
export GIT_AUTHOR_NAME=$5 GIT_AUTHOR_EMAIL=$6 GIT_COMMITTER_NAME=$5 GIT_COMMITTER_EMAIL=$6
git commit --quiet --message "$message"
[ -n "$hook" ] || exit 0
ref=refs/heads/$branch
"$hook" origin "$(git remote get-url origin)" <<< "$ref $(git rev-parse HEAD) $ref $was"`;
const MADE = `cd /workspace && git rev-parse HEAD "HEAD^" "HEAD^{tree}"`;
/** Without any hook, for the guard and the checks to look at: what is handed back is never made so. */
const UNHOOKED = `set -euo pipefail
cd /workspace
tree=$1 base=$2 branch=$3 message=$4
${UNLOCK}
[ "$(git rev-parse "$base^{tree}")" != "$tree" ] || { echo nothing; exit 0; }
export GIT_AUTHOR_NAME=$5 GIT_AUTHOR_EMAIL=$6 GIT_COMMITTER_NAME=$5 GIT_COMMITTER_EMAIL=$6
commit=$(git commit-tree "$tree" -p "$base" -m "$message")
git update-ref "refs/heads/$branch" "$commit"
# The checks see this commit as CI would, not what a hook staged before it refused.
git read-tree "$commit"
echo "$commit"`;
/** Back to a change that is not committed, as an agent or a reviewer expects it. */
const UNDO = `cd /workspace && ${UNLOCK} && git update-ref "refs/heads/$1" "$2" && git read-tree "$2"`;

export interface Author {
  name: string;
  email: string;
}

export interface CommitOptions extends In {
  base: string;
  branch: string;
  /** What the branch is at on the forge, as git tells a pre-push hook; null for none. */
  was: string | null;
  message: string;
  author: Author;
  hooks: HooksConfig;
}

type Made = { commit: string } | { problem: string };

/**
 * One commit of this tree on the base, with the target's hooks, and then its
 * pre-push hook on that commit. A hook that fails, or that changes a file, is a
 * problem. For right after the runner's `beforeCommit`.
 */
export async function commitTree(o: CommitOptions, tree: string): Promise<Made> {
  const { base, branch, author } = o;
  const was = o.was ?? "0".repeat(40);
  for (const id of [tree, base, was])
    if (!isCommit(id)) throw new Error(`${JSON.stringify(id)} is no id of git's`);
  const hook = o.hooks.required.includes("pre-push") ? `./${o.hooks.dir}/pre-push` : "";
  const ready = [...AS_COMMITTER, "bash", "-c", READY, "-", tree, base, branch];
  await workerRun(o.pve, o.worker, ready, MIN);
  const args = [branch, was, hook, o.message, author.name, author.email];
  const ended = await inUnit(o, COMMIT, COMMIT_MINUTES, ...args);
  if (ended.code !== 0)
    return { problem: failed("The commit with the repo's hooks", ended, COMMIT_MINUTES) };
  const made = await workerRun(o.pve, o.worker, [...AS_COMMITTER, "bash", "-c", MADE], MIN);
  const [commit = "", parent, its] = made.trim().split("\n");
  if (!isCommit(commit) || parent !== base)
    throw new Error(`the commit is not one on ${base}: ${made.trim()}`);
  if (its !== tree || (await keepTree(o, base)) !== tree)
    return { problem: "The repo's hooks changed files: look at them, and leave what is right." };
  return { commit };
}

export interface TryOptions extends CommitOptions {
  work: WorkConfig;
  /** Those of the ticket, of its plan and of what was changed: the checks of each run. */
  workspaces: string[];
  /** The runner's. It ends what an agent left running, too. */
  beforeCommit: () => Promise<void>;
  /** What is wrong with a commit of the change, asked before it is undone, whatever the hooks said. */
  ofCommit?: (commit: string) => Promise<string[]>;
}

const alsoSaying = (e: unknown, more: string): Error => saying(e, `${textOf(e)}\n${more}`);

/** A commit of this tree for `ofCommit` and the checks, where the hooks let none through; null when it changes nothing. */
async function unhookedCommit(o: CommitOptions, tree: string): Promise<string | null> {
  const args = [tree, o.base, o.branch, o.message, o.author.name, o.author.email];
  const command = [...AS_COMMITTER, "bash", "-c", UNHOOKED, "-", ...args];
  const commit = (await workerRun(o.pve, o.worker, command, MIN)).trim();
  if (commit === "nothing") return null;
  if (!isCommit(commit)) throw new Error(`the change could not be committed: ${commit}`);
  return commit;
}

/**
 * The target's checks of a change, as they run for a ticket's workspaces: one
 * that names `{workspace}` once for each, one that does not once.
 */
export const checkCommands = (
  work: Pick<WorkConfig, "checks"> & Partial<Pick<WorkConfig, "workspaceChecks">>,
  workspaces: readonly string[],
): string[] => {
  // None would leave every check out, and the change would pass with nothing having checked it.
  if (workspaces.length === 0) throw new Error("the ticket names no workspace to check");
  const own = work.workspaceChecks ?? {};
  // A workspace with checks of its own has those in place of the ones that name a workspace:
  // they could not check it. One that names none is of the whole repo, and runs for every ticket.
  const theirs = workspaces.filter((w) => Object.hasOwn(own, w)).flatMap((w) => own[w] ?? []);
  const rest = workspaces.filter((w) => !Object.hasOwn(own, w));
  const shared = work.checks.flatMap((check) =>
    check.includes("{workspace}") ? rest.map((w) => check.replaceAll("{workspace}", w)) : [check],
  );
  return [...new Set([...theirs, ...shared])];
};

/**
 * All that is wrong with the workspace as it is, in words for the agent: its
 * hooks and the target's checks, on a commit that is undone after them. A
 * dispatcher that stops meanwhile leaves that commit, which the next try's
 * READY puts aside.
 */
export async function tryChange(o: TryOptions): Promise<string[]> {
  // Before the hooks run: a ticket with nothing to check is refused at once, not after them.
  const commands = checkCommands(o.work, o.workspaces);
  await o.beforeCommit();
  const tree = await keepTree(o, o.base);
  const made = await commitTree(o, tree);
  const undo = [...AS_COMMITTER, "bash", "-c", UNDO, "-", o.branch, o.base];
  // Undone however the look at it went, and what failed is said in full.
  const problems: string[] = "problem" in made ? [made.problem] : [];
  let looked: unknown = null;
  try {
    // Also of a change that the hooks refuse: the agent has one more try for all that is wrong,
    // and what it hears only after that try nobody puts right.
    const commit = "commit" in made ? made.commit : await unhookedCommit(o, tree);
    if (o.ofCommit && commit) problems.push(...(await o.ofCommit(commit)));
    // On the commit, as CI runs them: a check that reads git's history, as one that dates a
    // file by its last commit does, would see the change as not made.
    const { checkMinutes } = o.work;
    const before = problems.length > 0 ? await keepTree(o, o.base) : tree;
    for (const command of commands) {
      const ended = await inUnit(o, command, checkMinutes);
      if (ended.code !== 0) problems.push(failed(`\`${command}\``, ended, checkMinutes));
    }
    if ((await keepTree(o, o.base)) !== before)
      problems.push("The repo's checks changed files: look at them, and leave what is right.");
  } catch (e) {
    // With all that was found before it, which no other place keeps.
    looked = problems.length > 0 ? alsoSaying(e, problems.join("\n")) : e;
  }
  try {
    await workerRun(o.pve, o.worker, undo, MIN);
  } catch (e) {
    if (looked === null) throw e;
    looked = alsoSaying(looked, `The commit for the hooks is not undone: ${textOf(e)}`);
  }
  if (looked !== null) throw looked;
  return problems;
}
