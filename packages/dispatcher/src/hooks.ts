/**
 * Which git hooks a worker's commit runs, and whether the agent changed that
 * (build-spec P4.2, architecture section 4, steps 6 and 10).
 *
 * All of git's configuration counts, not `core.hooksPath` alone: a filter, a
 * signing program or a hook named there runs with the commit as well.
 *
 * It is no proof: a hook also runs code of the workspace that the agent may
 * change. The diff guard and CI judge the commit where the agent cannot reach
 * them.
 */
import { CommandFailed, type PveClient } from "./proxmox/api";
import { type Worker, workerRun } from "./proxmox/workers";
import { redact } from "./secrets";

/** Where a run's clone of the target is in its worker. */
const WORKSPACE = "/workspace";
/** Empty, and not the agent's: from its own it could set git, or a tool that a hook starts. */
const HOME = "/var/lib/agent-factory/commit-home";
const EMPTY_HOME = `set -euo pipefail
install -d -m 755 "$(dirname "$1")"
rm -rf "$1"
install -d -o worker -g worker -m 700 "$1"`;
/**
 * Nothing from the environment. The commit has to run git the same way, right
 * after `changesAtCommit`. The tools of the hooks are in /usr/local/bin, behind
 * git itself, since a wrapper for agents is there too.
 */
export const COMMITTER_ENV = [
  ...["env", "-i", `HOME=${HOME}`, "PATH=/usr/bin:/bin:/usr/local/bin"],
];
export const AS_COMMITTER = ["runuser", "-u", "worker", "--", ...COMMITTER_ENV];
/**
 * Prints pairs that end in NUL each, all of it in base64: what it is or where
 * it was read, then a name, a line break and what stands there. A value or a
 * file name may hold a line break, so no other separator is safe.
 *
 * Besides git's settings and the hooks: a repository inside the workspace,
 * whose own settings git follows when it looks for changes, a tracked file that
 * git was told to take as unchanged, and the list outside the repo's files that
 * has git leave out new ones. No diff shows what those hide.
 */
const READ = `set -euo pipefail
cd "$1"
{
  git config --list --show-origin -z
  find "$2" ! -type d -print0 | while IFS= read -rd '' f; do
    sum=-
    if [ -f "$f" ]; then sum=$(sha256sum < "$f" || echo unreadable); fi
    link=$({ readlink "$f" || true; } | sha256sum)
    if [ -x "$f" ]; then x=+x; else x=-x; fi
    printf 'hook\\0%s\\n%s %s %s\\0' "$f" "$x" "$sum" "$link"
  done
  find . -name .git ! -path ./.git -print0 | while IFS= read -rd '' f; do
    printf 'repository\\0%s\\n\\0' "\${f#./}"
  done
  git ls-files -v -z | while IFS= read -rd '' f; do
    case $f in [a-z]*|S*) printf 'hidden\\0%s\\n%s\\0' "\${f#? }" "\${f%% *}";; esac
  done
  f=.git/info/exclude
  [ ! -e "$f" ] || printf 'ignores\\0%s\\n%s\\0' "$f" "$(sha256sum < "$f" || echo unreadable)"
} | base64`;
/** Ends all that the worker's user still has running, until nothing is left. */
const END = `for _ in $(seq 50); do
  pkill -KILL -u worker && sleep 0.1 || { [ $? -eq 1 ] && exit 0 || exit 2; }
done
echo "the worker's processes do not end" >&2
exit 1`;
const READ_MS = 60_000;
/** How many changes a ticket is told of. */
const MAX_TOLD = 10;

export interface HooksConfig {
  /** The target's tracked hooks directory, as `core.hooksPath` has to name it. */
  dir: string;
  /** The hooks a commit has to run. */
  required: string[];
}

/** Reads `hooks` from config/targets/<name>.yaml; throws naming the bad key. */
export function parseHooksConfig(raw: unknown): HooksConfig {
  const h = ((raw ?? {}) as { hooks?: unknown }).hooks as Record<string, unknown> | undefined;
  const { dir, required } = h ?? {};
  if (typeof dir !== "string" || !/^[\w.][\w.-]*(?:\/[\w.-]+)*$/.test(dir) || dir.includes(".."))
    throw new Error("hooks.dir must be a directory in the target's repo");
  if (
    !Array.isArray(required) ||
    required.length === 0 ||
    !required.every((r) => typeof r === "string" && /^[a-z-]+$/.test(r))
  )
    throw new Error("hooks.required must name at least one git hook");
  return { dir, required };
}

/** Every git setting and every hook file, by name, with what each was. */
export type HookState = Map<string, string[]>;

/** Reads them in the worker. A CommandFailed says that they, and not the worker, are the trouble. */
export async function readHooks(pve: PveClient, w: Worker, cfg: HooksConfig): Promise<HookState> {
  await workerRun(pve, w, ["bash", "-c", EMPTY_HOME, "-", HOME], READ_MS).catch((e) => {
    // Root's own doing, so no CommandFailed: that would say that the hooks are the trouble.
    throw new Error(`no home for the commit: ${(e as Error).message}`);
  });
  const command = [...AS_COMMITTER, "bash", "-c", READ, "-", WORKSPACE, cfg.dir];
  const out = await workerRun(pve, w, command, READ_MS).catch((e) => {
    const what = "the worker's git hooks cannot be read:";
    if (e instanceof CommandFailed) throw new CommandFailed(what, e.why);
    // It may quote the whole command.
    throw new Error(`${what} ${(e as Error).message.replace(READ, "...")}`);
  });
  const state: HookState = new Map();
  // As UTF-8, every byte that is none would read the same.
  const fields = Buffer.from(out, "base64").toString("latin1").split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [from, entry] = fields.slice(i, i + 2) as [string, string];
    // Any other name, a setting's or one given here, holds no line break. A setting without a value has none at all.
    const isFile = ["hook", "repository", "hidden"].includes(from);
    const at = isFile ? entry.lastIndexOf("\n") : entry.indexOf("\n");
    const name = at < 0 ? entry : entry.slice(0, at);
    const what = at < 0 ? "" : entry.slice(at);
    state.set(name, [...(state.get(name) ?? []), from + what]);
  }
  return state;
}

/** Throws unless git in the worker runs the target's hooks, with every one a commit needs. */
export function assertHooks(state: HookState, { dir, required }: HooksConfig): void {
  const path = state
    .get("core.hookspath")
    ?.at(-1)
    ?.replace(/^[^\n]*\n?/, "");
  if (path !== dir)
    throw new Error(
      `git in the worker runs the hooks of ${path ? `\`${path}\`` : "no tracked directory"} and not of \`${dir}\``,
    );
  for (const hook of required)
    if (!/^hook\n\+x [0-9a-f]{64} /.test(state.get(`${dir}/${hook}`)?.[0] ?? ""))
      throw new Error(`the hook \`${dir}/${hook}\` is missing or not executable in the worker`);
  // Only that it is there is read, not its settings, which the agent could change unseen.
  for (const [name, [from]] of state)
    if (from?.startsWith("repository"))
      throw new Error(`the workspace has a repository inside it: ${plain(name)}`);
}

/** The agent may have chosen the text, and it ends up in a ticket. */
const plain = (text: string): string =>
  `\`${redact(text)
    .replace(/[^\x20-\x7e]|`/g, "?")
    .slice(0, 120)}\``;

/** Each setting and file that is not as it was, in words; what was there before comes first. */
export function hookChanges(was: HookState, is: HookState): string[] {
  const changed = [...was.keys(), ...[...is.keys()].filter((name) => !was.has(name)).sort()]
    .filter((name) => !Bun.deepEquals(was.get(name), is.get(name)))
    .map((name) => {
      const how = !was.has(name) ? "is new" : is.has(name) ? "changed" : "is gone";
      return `${plain(name)} ${how}`;
    });
  const more = changed.length - MAX_TOLD;
  return more > 0 ? [...changed.slice(0, MAX_TOLD), `and ${more} more`] : changed;
}

/**
 * What is not as it was, right before a commit. The worker's processes are
 * ended first: one that the agent or a test left behind could change it after.
 */
export async function changesAtCommit(
  pve: PveClient,
  w: Worker,
  cfg: HooksConfig,
  was: HookState,
): Promise<string[]> {
  await workerRun(pve, w, ["bash", "-c", END], READ_MS);
  try {
    return hookChanges(was, await readHooks(pve, w, cfg));
  } catch (e) {
    // They could be read before the agent started.
    if (e instanceof CommandFailed) return [`they can no longer be read: ${plain(e.why)}`];
    throw e;
  }
}
