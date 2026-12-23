#!/usr/bin/env bun
/**
 * Shows that every part of the target's protected branch has a ticket class,
 * switched on or not, or is in the target's `no_class` with why: a
 * new app or package with neither fails here, in the daily live proofs.
 *
 *   bun run classes:prove
 *
 * It reads the loop's mirror of the target and changes nothing.
 */
import { $ } from "bun";
import { type TicketClass, unclassed } from "../../packages/dispatcher/src/intake";
import type { WorkConfig } from "../../packages/dispatcher/src/prepare";
import { parseTarget } from "../../packages/dispatcher/src/target";
import { isInWorkspace } from "../../packages/qa-guard/src/index";
import { log, readConfig, run } from "../cli";

/** The parts of `branch` in `mirror` that no class has and `noClass` does not say why. */
export async function unclassedAt(
  mirror: string,
  branch: string,
  classes: readonly TicketClass[],
  noClass: Record<string, string>,
): Promise<string[]> {
  // -z: names as they are, and not quoted when they are not ASCII.
  const tree = await $`git --git-dir ${mirror} ls-tree -r -z --name-only --end-of-options ${branch}`
    .quiet()
    .text();
  const paths = tree.split("\0").filter(Boolean);
  if (paths.length === 0) throw new Error(`${branch} in ${mirror} has no files`);
  // A typo in a class would leave a part looking had, or one looking open, for good.
  const gone = classes.flatMap((c) =>
    [...c.workspaces, ...c.beside]
      .filter((w) => !paths.some((p) => isInWorkspace(p, w)))
      .map((w) => `${c.name} has ${w}, which the repo does not have`),
  );
  if (gone.length > 0) throw new Error(gone.join("; "));
  const all = unclassed(paths, [], []);
  const open = unclassed(paths, classes, []);
  // A reason that no longer holds would hide the part it names for good.
  const stale = Object.keys(noClass).flatMap((part) =>
    !all.includes(part)
      ? [`${part}, which the repo does not have`]
      : open.includes(part)
        ? []
        : [`${part}, which a class has`],
  );
  if (stale.length > 0) throw new Error(`no_class names ${stale.join(", and ")}`);
  return unclassed(paths, classes, Object.keys(noClass));
}

/**
 * Each class's workspace, as `class: workspace`, that no check can check: it
 * has no checks of its own, and the cover file at `commit` does not name it,
 * quoted. Without a cover file the target's checks are taken to cover all.
 */
export async function uncheckable(
  mirror: string,
  commit: string,
  classes: readonly TicketClass[],
  work: Pick<WorkConfig, "checksCover" | "workspaceChecks">,
): Promise<string[]> {
  const { checksCover = null, workspaceChecks = {} } = work;
  if (checksCover === null) return [];
  const text = await $`git --git-dir ${mirror} show --end-of-options ${`${commit}:${checksCover}`}`
    .quiet()
    .text()
    .catch((e: { stderr?: Uint8Array }) => {
      const why = new TextDecoder().decode(e.stderr).trim();
      throw new Error(
        `${checksCover} could not be read at ${commit}, so no workspace can be told checked: ${why}`,
      );
    });
  // Named in one of its lists, as run-tests.sh has them: `NAME=("apps/api" "apps/api:part")`,
  // on one line or several. Anywhere else, as in its usage text or a test of one, it is no word
  // that it is checked.
  const code = text.replace(/(^|\s)#.*$/gm, "$1");
  const lists = [...code.matchAll(/^[A-Z][A-Z0-9_]*=\(([^)]*)\)/gm)].map((m) => m[1] ?? "");
  const listed = new Set(
    lists.flatMap((l) => [...l.matchAll(/"([^":]+)(?::[^"]*)?"/g)].map((m) => m[1])),
  );
  const named = (w: string) => listed.has(w);
  return classes.flatMap((c) =>
    [...c.workspaces, ...c.beside]
      .filter((w) => !Object.hasOwn(workspaceChecks, w) && !named(w))
      .map((w) => `${c.name}: ${w}`),
  );
}

/** Workspaces with checks of their own that no class has: a typo, whose checks would never run. */
export const unusedChecks = (
  classes: readonly TicketClass[],
  own: WorkConfig["workspaceChecks"],
): string[] =>
  Object.keys(own ?? {}).filter(
    (w) => !classes.some((c) => c.workspaces.includes(w) || c.beside.includes(w)),
  );

/** The patterns that put a label on a pull request and match no file of `branch`, as `label: pattern`. */
export async function deadLabelPaths(
  mirror: string,
  branch: string,
  labelPaths: Readonly<Record<string, readonly string[]>>,
): Promise<string[]> {
  const tree = await $`git --git-dir ${mirror} ls-tree -r -z --name-only --end-of-options ${branch}`
    .quiet()
    .text();
  const paths = tree.split("\0").filter(Boolean);
  return Object.entries(labelPaths).flatMap(([label, globs]) =>
    globs
      .filter((glob) => !paths.some((p) => new Bun.Glob(glob).match(p)))
      .map((glob) => `${label}: ${glob}`),
  );
}

/**
 * The commit `branch` is at in `mirror`, and when it was made. Its age is the
 * commit's: an old one is either a quiet branch or a mirror that is behind, and
 * the log line lets a person tell which.
 */
export async function commitOf(
  mirror: string,
  branch: string,
): Promise<{ sha: string; at: number }> {
  const [sha, seconds] = (
    await $`git --git-dir ${mirror} log -1 --format=%H%x20%ct --end-of-options ${branch}`
      .quiet()
      .text()
  )
    .trim()
    .split(" ");
  if (!sha || !seconds) throw new Error(`${branch} in ${mirror} has no commit`);
  return { sha, at: Number(seconds) * 1000 };
}

async function main(): Promise<number> {
  const loop = ((await readConfig("factory.yaml")) as { dispatcher: { loop: { mirror: string } } })
    .dispatcher.loop;
  const name = (loop as unknown as { target: string }).target;
  const target = parseTarget(name, await readConfig(`targets/${name}.yaml`));
  const branch = target.repo.protectedBranch;
  const read = await commitOf(loop.mirror, branch);
  const hours = Math.round((Date.now() - read.at) / 3_600_000);
  log(`${name}'s ${branch} is at ${read.sha.slice(0, 12)} in the mirror, made ${hours} h ago`);
  // The commit named above, and not the branch: the loop may fetch in between.
  const open = await unclassedAt(loop.mirror, read.sha, target.classes, target.noClass);
  if (open.length > 0) {
    log(`FAILED: no ticket class has ${open.join(", ")} of ${name}'s ${branch}.`);
    log(`Give each a class in config/targets/${name}.yaml, or say in no_class why none.`);
    return 1;
  }
  const blind = await uncheckable(loop.mirror, read.sha, target.classes, target.work);
  if (blind.length > 0) {
    log(`FAILED: no check of ${name} can check ${blind.join(", ")}.`);
    log(`Give each its checks in work.workspace_checks, an empty list being the hooks and CI.`);
    return 1;
  }
  const unused = unusedChecks(target.classes, target.work.workspaceChecks);
  if (unused.length > 0) {
    log(`FAILED: work.workspace_checks names ${unused.join(", ")}, which no class has.`);
    return 1;
  }
  const dead = await deadLabelPaths(loop.mirror, read.sha, target.labelPaths);
  if (dead.length > 0) {
    log(`FAILED: label_paths has patterns that no file matches: ${dead.join(", ")}.`);
    log(`What they meant has moved, and its pull requests lack the label.`);
    return 1;
  }
  log(`every part of ${name}'s ${branch} has a ticket class, or a reason for none`);
  log(
    target.work.checksCover
      ? "and every workspace of a class has checks that can check it"
      : "whether its checks can check each workspace was NOT looked at: there is no work.checks_cover",
  );
  return 0;
}

if (import.meta.main) run(main);
