/** The states of a workspace in which nothing is committed yet, which git keeps as trees. */
import type { PveClient } from "./proxmox/api";
import { isCommit } from "./proxmox/template-plan";
import { type Worker, workerRun } from "./proxmox/workers";

/** A large repo is read in full for each state. */
const GIT_MS = 5 * 60_000;

/** An index of its own: the repo's may say of a file that it is unchanged when it is not. */
const INDEX = `set -euo pipefail
cd /workspace
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
export GIT_INDEX_FILE="$dir/index"
git read-tree "$1"`;
/** Everything that a commit would hold, as a tree. The argument: the base, for files that are ignored and tracked. */
const KEEP = `${INDEX}
git add --all
git write-tree`;
/**
 * Back to the tree of the argument. What git ignores stays as it is, by the
 * rules of that tree. The refresh finds what is as it should be: git would
 * write those files anew as well, and root's it cannot.
 */
const PUT_BACK = `${INDEX}
git update-index -q --refresh || [ $? -eq 1 ]
git checkout-index --all --force
git clean -ffdq`;

/** Arguments: two trees. In base64, for a name may hold what the guest agent does not carry. */
const CHANGED = `set -euo pipefail
cd /workspace
git diff-tree -r -z --name-only --no-renames "$1" "$2" | base64`;
/** Arguments: a tree, another one, and the files that are to be as the other one has them. */
const WITH = `${INDEX}
from=$2
shift 2
if [ $# -gt 0 ]; then
  printf '%s\\0' "$@" | git update-index -z --force-remove --stdin
  git --literal-pathspecs ls-tree -r -z "$from" -- "$@" | git update-index -z --index-info
fi
git write-tree`;
/** Arguments: two commits. */
const FORK = `cd /workspace && git merge-base "$1" "$2"`;

interface In {
  pve: PveClient;
  worker: Worker;
}

/**
 * As the agent's user, whose files they are, but without its home: from there
 * it could have git leave out files that the commit then has.
 */
const AS_WORKER = [
  ...["runuser", "-u", "worker", "--"],
  ...["env", "-i", "HOME=/nonexistent", "PATH=/usr/bin:/bin"],
];
async function git(
  { pve, worker }: In,
  script: string,
  ids: string | [string, string],
  files: readonly string[] = [],
): Promise<string> {
  const all = [ids].flat();
  for (const id of all)
    if (!isCommit(id)) throw new Error(`${JSON.stringify(id)} is no id of git's`);
  const command = [...AS_WORKER, "bash", "-c", script, "-", ...all, ...files];
  return (await workerRun(pve, worker, command, GIT_MS)).trim();
}
async function idFrom(said: Promise<string>): Promise<string> {
  const id = await said;
  if (!isCommit(id)) throw new Error(`git said ${JSON.stringify(id)} for an id`);
  return id;
}

/** The tree of all that a commit on this base would hold now. */
export const keepTree = (o: In, base: string): Promise<string> => idFrom(git(o, KEEP, base));

/** Every file that differs between two trees or commits. */
export async function changedPaths(o: In, from: string, to: string): Promise<string[]> {
  const said = Buffer.from(await git(o, CHANGED, [from, to]), "base64").toString("utf8");
  return said.split("\0").filter(Boolean);
}

/** The tree `base` with these files as the tree `from` has them; those it lacks are left out. */
export const withFilesOf = (
  o: In,
  base: string,
  from: string,
  files: readonly string[],
): Promise<string> => idFrom(git(o, WITH, [base, from], files));

/** The last commit that both have. */
export const forkOf = (o: In, one: string, other: string): Promise<string> =>
  idFrom(git(o, FORK, [one, other]));

export const putBack = (o: In, tree: string): Promise<string> => git(o, PUT_BACK, tree);

/** The tree that a commit has. */
export const treeAt = (o: In, commit: string): Promise<string> =>
  git(o, `cd /workspace && git rev-parse "$1^{tree}"`, commit);
