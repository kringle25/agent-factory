/**
 * The dispatcher's mirror of a target, on both ends of a run (architecture
 * section 4, steps 2, 6 and 12): what a worker lacks of the repo goes out of
 * it, and the agent's commit comes into it. The forge client keeps it up to
 * date (`Forge.fetch`). Each run has refs of its own there, so that nothing it
 * needs is thrown away.
 */
import { changedIn, git, mustBeOneOn, pathsOf } from "./changes";
import { isCommit } from "./proxmox/template-plan";
import { RUN_ID } from "./proxmox/workers";

const MIN = 60_000;
/** A bundle of weeks of work is written, or one that came back is checked, object by object. */
const PACK_MS = 10 * MIN;

const refsOf = (run: string): string => {
  if (!RUN_ID.test(run)) throw new Error(`bad run id ${JSON.stringify(run)}`);
  return `refs/factory/${run}`;
};
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();

/**
 * Writes the commits that a worker needs and does not have to a file, for it
 * to fetch. False when it has them all: then there is no file.
 */
export async function packFor(
  mirror: string,
  run: string,
  { needs, has }: { needs: readonly string[]; has: string },
  file: string,
): Promise<boolean> {
  for (const c of [has, ...needs])
    if (!isCommit(c)) throw new Error(`${JSON.stringify(c)} is not a full commit id`);
  const refs = needs.map((c, i) => [`${refsOf(run)}/needs-${i}`, c] as const);
  for (const [ref, c] of refs) await git(mirror, ["update-ref", ref, c]);
  const missing = await git(mirror, ["rev-list", "--count", ...needs, `^${has}`]);
  if (text(missing) === "0") return false;
  const what = [`^${has}`, ...refs.map(([ref]) => ref)];
  await git(mirror, ["bundle", "create", "--quiet", file, ...what], "", PACK_MS);
  return true;
}

/**
 * Takes the agent's commit out of the file that its worker uploaded, and
 * nothing else that may be in there. It has to be the one that the dispatcher
 * had made there, right on top of the run's base.
 */
export async function takeWork(
  mirror: string,
  run: string,
  { file, branch, base, commit }: { file: string; branch: string; base: string; commit: string },
): Promise<void> {
  const ref = `${refsOf(run)}/work`;
  const only = ["--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--quiet"];
  // What a checkout elsewhere would trip over, or be led astray by, is refused here.
  const strict = ["-c", "fetch.fsckObjects=true"];
  const spec = `+refs/heads/${branch}:${ref}`;
  await git(mirror, [...strict, "fetch", ...only, file, spec], "", PACK_MS);
  const got = text(await git(mirror, ["rev-parse", "--verify", `${ref}^{commit}`]));
  if (got !== commit) throw new Error(`the worker handed back ${got} and not ${commit}`);
  await mustBeOneOn(mirror, base, commit);
}

/**
 * A merge and what has landed on its branch since, newest first. Throws when
 * the branch does not have the merge any more.
 */
export async function commitsSince(mirror: string, merge: string, head: string): Promise<string[]> {
  for (const c of [merge, head])
    if (!isCommit(c)) throw new Error(`${JSON.stringify(c)} is not a full commit id`);
  await git(mirror, ["merge-base", "--is-ancestor", merge, head]);
  const after = text(await git(mirror, ["rev-list", "--first-parent", head, `^${merge}`]));
  return [...after.split("\n").filter(Boolean), merge];
}

/**
 * What landed on a branch after one commit up to another, newest first and at
 * most so many: each the short id and the first line of what was said of it.
 */
export async function mergesAfter(
  mirror: string,
  after: string | null,
  to: string,
  most: number,
): Promise<{ commit: string; title: string }[]> {
  for (const c of after ? [after, to] : [to])
    if (!isCommit(c)) throw new Error(`${JSON.stringify(c)} is not a full commit id`);
  const which = ["--first-parent", `--max-count=${most}`, to, ...(after ? [`^${after}`] : [])];
  const said = text(await git(mirror, ["log", "--format=%h %s", ...which, "--"]));
  return said
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf(" ");
      return { commit: line.slice(0, at), title: line.slice(at + 1) };
    });
}

/** The files that a commit has otherwise than the branch it left, where it left it: all of a pull request's. */
export async function changedSince(
  mirror: string,
  branch: string,
  commit: string,
): Promise<string[]> {
  if (!isCommit(commit)) throw new Error(`${JSON.stringify(commit)} is not a full commit id`);
  const left = text(await git(mirror, ["merge-base", `refs/heads/${branch}`, commit]));
  return changedIn(mirror, left, commit);
}

/** Lets go of what a run had there, if that is the name of one. Git throws it away in its own time. */
export async function dropRun(mirror: string, run: string): Promise<void> {
  if (!RUN_ID.test(run)) return;
  const refs = text(await git(mirror, ["for-each-ref", "--format=%(refname)", refsOf(run)]));
  for (const ref of refs.split("\n").filter(Boolean)) await git(mirror, ["update-ref", "-d", ref]);
}

/** The files of a commit, read where no agent can reach them. */
export interface FilesAt {
  paths: ReadonlySet<string>;
  /** Null when there is no such file. */
  textOf: (path: string) => Promise<string | null>;
}

export async function filesAt(mirror: string, commit: string): Promise<FilesAt> {
  const paths = await pathsOf(mirror, commit);
  const textOf = async (path: string) =>
    paths.has(path)
      ? new TextDecoder().decode(await git(mirror, ["cat-file", "blob", `${commit}:${path}`]))
      : null;
  return { paths, textOf };
}
