/**
 * What holds every agent in its worker the same way, whichever CLI it has
 * (decision D15, architecture section 4, step 6). Done by root before the first
 * agent starts: the target's services, then the files that the agent may not
 * change.
 *
 * It saves an agent work that would be refused. What may land is decided
 * outside the VM, by the diff guard, CI and a person.
 */
import { isIPv4 } from "node:net";
import { AGENT_SETUP_GLOBS, type TargetRules, type TicketLimits } from "@agent-factory/qa-guard";
import type { PveClient } from "./proxmox/api";
import type { PinSource } from "./proxmox/template-plan";
import { type Worker, workerRun, workerWrite } from "./proxmox/workers";

const MIN = 60_000;
/** The images are in the template, so it only has to start them. */
const SERVICES_MS = 10 * MIN;
/** All that is installed for the target is looked at, some 100,000 files. */
const CONFINE_MS = 10 * MIN;
const WRAPPER = "/usr/local/bin/git";

/**
 * The compose file with what the target's tests need, from
 * config/targets/<name>.yaml: the one that the template has the images of.
 */
export function parseServicesConfig(raw: unknown): string {
  const file = (raw as { toolchain?: { images?: { file?: unknown } } } | null)?.toolchain?.images
    ?.file;
  if (
    typeof file !== "string" ||
    !/^[\w.][\w.-]*(?:\/[\w.-]+)*\.ya?ml$/.test(file) ||
    file.includes("..")
  )
    throw new Error("toolchain.images.file must be a compose file in the target's repo");
  return file;
}

/** What a commit of the target's past needs to run today. For the benchmark only. */
export interface Past {
  /** The images that somebody else builds now: the old name, then the new, without tags. */
  images: Record<string, string>;
  /** The addresses that the worker gives for these hosts without asking the network. */
  hosts: Record<string, string>;
  /** Where the target pins its bun: a commit of the past is played with its own (prepare.ts). */
  bun?: PinSource;
  /** Where the target pins its Playwright: the template must have that one's browsers. */
  playwright?: PinSource;
}

/** A number after a colon is a registry's port only with a path after it: else it is a tag. */
const IMAGE = /^(?:[a-z0-9][a-z0-9.-]*:\d+\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** Reads `moved_images` and `past_hosts` of config/targets/<name>.yaml. */
export function parsePast(raw: unknown, at: string): Past {
  const t = raw as { moved_images?: unknown; past_hosts?: unknown };
  const read = (key: keyof typeof t, isOk: (k: string, v: string) => boolean, what: string) => {
    // A key with nothing after it is null, and more likely lost what it had than meant none.
    const map = t[key] === undefined ? {} : t[key];
    if (map === null || typeof map !== "object" || Array.isArray(map))
      throw new Error(`${at}: ${key} must be a mapping`);
    for (const [k, v] of Object.entries(map))
      if (typeof v !== "string" || !isOk(k, v)) throw new Error(`${at}: ${key}.${k} ${what}`);
    return map as Record<string, string>;
  };
  return {
    images: read(
      "moved_images",
      (old, now) => IMAGE.test(old) && IMAGE.test(now) && now !== old,
      "must be another image's name, both without a tag",
    ),
    hosts: read(
      "past_hosts",
      (host, address) => HOST.test(host) && isIPv4(address),
      "must be the IPv4 address of a host",
    ),
  };
}

/**
 * The argument: the compose file. Its own `--wait` takes a service that sets
 * something up and ends for a failure. Nothing says which those are, so all has
 * to be well for some seconds: one that runs without a health check may yet fail.
 */
const START = `set -euo pipefail
docker compose --file "$1" up --detach --pull never
well=0
for _ in $(seq 150); do
  all=$(docker compose --file "$1" ps --all --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}')
  [ -n "$all" ] || { echo "the compose file started nothing" >&2; exit 1; }
  bad=$(grep -vE '\\|running\\|(healthy)?\\||\\|exited\\|\\|0$' <<< "$all" || [ $? -eq 1 ])
  if [ -n "$bad" ]; then well=0; else well=$((well + 1)); fi
  [ "$well" -lt 5 ] || exit 0
  sleep 2
done
echo "the services do not come up: \${bad:-they come and go}" >&2
exit 1`;

/**
 * Starts what the target's tests need. The agent cannot: whoever may use Docker
 * is root in the VM. For a workspace that no agent was in yet.
 */
export async function startServices(
  pve: PveClient,
  w: Worker,
  file: string,
  /** For a commit of the past: what it needs, and who hears what is not as it was then. */
  then?: Past & { said: (what: string) => void },
): Promise<void> {
  const of = ["-", `/workspace/${file}`];
  if (then) {
    const names = Object.entries(then.images).map(([old, now]) => `${old}=${now}`);
    const out = await workerRun(pve, w, ["bash", "-c", ANY_TAG, ...of, ...names], SERVICES_MS);
    for (const line of out.split("\n").filter(Boolean)) then.said(line);
    const hosts = Object.entries(then.hosts).map(([host, address]) => `${address} ${host}`);
    if (hosts.length > 0) {
      const add = `printf '%s\\n' "$@" >> /etc/hosts`;
      await workerRun(pve, w, ["bash", "-c", add, "-", ...hosts], MIN);
      for (const line of hosts) then.said(`${line} is in its hosts file`);
    }
  }
  await workerRun(pve, w, ["bash", "-c", START, ...of], SERVICES_MS);
}

/**
 * The arguments: the compose file, then `old=new` for each image that somebody
 * else builds now. A commit of the past names the images of its day, and the
 * template has today's: each that is not there gets the older name too, when it
 * is the same build of the same major version, or the one of any version that
 * took the place of a moved one, and which is said. For
 * the benchmark only. A run of a ticket is to have what its commit asks for, and
 * gets a new template when it has not.
 */
const ANY_TAG = `set -euo pipefail
# A tag with the first part of each of its numbers: v1 of v1.34, 18-alpine3 of 18.1-alpine3.20, two
# parts of one that begins with 0, and the year of a date. Another one is another service, and other
# words are another build of it.
kind() {
  sed -E '
    s/([0-9]{4})-[0-9]{2}-[0-9]{2}(T[0-9-]+Z)?/\\1/g
    s/(^|[^0-9.])0\\.([0-9]+)(\\.[0-9]+)*/\\10_\\2/g
    s/([0-9]+)(\\.[0-9]+)+/\\1/g
  ' <<< "\${1##*:}"
}
tagged=
images=$(docker compose --file "$1" config --images)
[ -n "$images" ] || { echo "the compose file names no image" >&2; exit 1; }
while read -r image; do
  if docker image inspect "$image" > /dev/null 2>&1; then continue; fi
  name="\${image%:*}"
  moved=
  for m in "\${@:2}"; do
    if [ "\${m%%=*}" = "$name" ]; then moved="\${m#*=}"; fi
  done
  all=$(docker image ls --format '{{.Repository}}:{{.Tag}}' "\${moved:-$name}")
  held=
  # Each on a line of its own, or one that fails would not end this.
  want=$(kind "$image")
  while read -r one; do
    is=$(kind "$one")
    # Who builds it now numbers it anew.
    if [ -n "$moved" ]; then is=$want; fi
    if [ -z "$held" ] && [ -n "$one" ] && [ "$is" = "$want" ]; then held=$one; fi
  done <<< "$all"
  if [ -z "$held" ]; then
    echo "\${tagged}the template has no $image, nor another of its kind: \${all:-none}" >&2
    exit 1
  fi
  docker tag "$held" "$image"
  echo "$image is $held here"
  tagged+="$image is $held here; "
done <<< "$images"`;

/**
 * Sorts what is in the workspace. Arguments: the globs nobody may change, those
 * that a ticket can open, the paths it opens, and a folder for the answer.
 * On its input: a letter for what each is, then its path, with a NUL after it.
 *
 * `shared` are the folders above a guarded file: everybody may add to them, and
 * nobody may remove or rename what is another's. `closed` are those in which
 * any new file would be guarded too.
 */
const SORT = `const [never, guarded, unlocked, to] = process.argv.slice(1);
const match = (globs) => { const all = JSON.parse(globs).map((g) => new Bun.Glob(g)); return (p) => all.some((g) => g.match(p)); };
const isNever = match(never), isGuarded = match(guarded), open = JSON.parse(unlocked);
const holds = (p) => isNever(p) || (isGuarded(p) && !open.includes(p));
const files = [], links = [], dirs = new Set();
for (const item of (await Bun.stdin.text()).split("\\0")) {
  const path = item.slice(1);
  if (!path || !holds(path)) continue;
  (item[0] === "l" ? links : files).push(path);
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) dirs.add(path.slice(0, at));
}
const isClosed = (dir) => holds(dir + "/any") && !open.some((p) => p.startsWith(dir + "/"));
const all = [...dirs];
const lists = { files, links, closed: all.filter(isClosed), shared: [".", ...all.filter((d) => !isClosed(d))] };
for (const [name, paths] of Object.entries(lists)) await Bun.write(to + "/" + name, paths.map((p) => p + "\\0").join(""));
// Migrations alone would say that the globs for all else fit nothing.
console.log([...files, ...links].some(isGuarded) ? files.length + links.length : 0);`;

/** Arguments: those of SORT without the folder. */
const CONFINE = `set -euo pipefail
groups=$(id -nG worker)
[ "$groups" = worker ] || { echo "the agent's user is in other groups too ($groups): rebuild the template" >&2; exit 1; }
cd /workspace
[ -n "$(git -c safe.directory=/workspace config --local core.hooksPath)" ] || { echo "the workspace has no core.hooksPath yet" >&2; exit 1; }
# The workspace is no longer the agent's own, which git minds.
git config --system --add safe.directory /workspace
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
count=$(find . -mindepth 1 \\( -path ./.git -o -path ./.context \\) -prune -o ! -type d -printf '%y%P\\0' \\
  | env -C / HOME=/nonexistent bun --no-install -e "$1" "\${@:2}" "$tmp")
[ "$count" -gt 0 ] || { echo "no file in the workspace is guarded" >&2; exit 1; }
xargs -0r chown -h root:root -- < "$tmp/links"
for list in files closed; do
  xargs -0r chown root:root -- < "$tmp/$list"
  xargs -0r chmod a+rX,go-w,-t -- < "$tmp/$list"
done
xargs -0r chown root:root -- < "$tmp/shared"
xargs -0r chmod 1777 -- < "$tmp/shared"
# Which hooks git runs, and what it leaves out.
mkdir -p .git/hooks .git/info
chown root:root .git .git/config
chown -R root:root .git/hooks .git/info
chmod 1777 .git
chmod 644 .git/config
chmod -R u=rwX,go=rX .git/hooks .git/info
echo "$count"`;

/**
 * Stands before git for whoever calls it by its name. It knows git's own ways
 * round the hooks, not each one there is: an agent's commit is never pushed,
 * since the dispatcher makes its own.
 */
export const GIT_WRAPPER = `#!/bin/bash
refuse() { echo "git: $1 is not for an agent of the factory: a commit runs the hooks of the repo" >&2; exit 1; }
is_hooks() { [[ \${1,,} == *core.hookspath* ]]; }
# A CLI of an agent reads the state of the repo that way, so it is refused only for what runs hooks.
other=
for name in \${!GIT_CONFIG_@}; do
  if is_hooks "\${!name}"; then other=$name; fi
done
args=("$@")
sub=
for ((i = 0; i < \${#args[@]}; i++)); do
  a=\${args[i]}
  next=\${args[i + 1]:-}
  if [ -z "$sub" ]; then
    case $a in
      -c | --config-env) if is_hooks "$next"; then other="$a $next"; fi; i=$((i + 1)) ;;
      --config-env=*) if is_hooks "$a"; then other=$a; fi ;;
      -C | --git-dir | --work-tree | --namespace | --super-prefix | --attr-source) i=$((i + 1)) ;;
      -*) ;;
      am | cherry-pick | commit | merge | pull | push | rebase | revert)
        [ -z "$other" ] || refuse "$other"
        sub=$a ;;
      *) sub=$a ;;
    esac
    continue
  fi
  case $a in
    --) break ;;
    # git takes the start of a long option for the whole of it.
    --no-veri | --no-verif | --no-verify) refuse "$a" ;;
  esac
  [ "$sub" = commit ] || continue
  # Several letters in one; what follows one with a value is that value.
  if [[ $a =~ ^-[^-mFCctSu]*n ]]; then refuse "$a"; fi
  if [[ $a =~ ^-[^-mFCct]*[mFCct]$ ]]; then i=$((i + 1)); fi
done
exec /usr/bin/git "$@"
`;

/**
 * Gives root what the target guards and what git goes by, so that no agent can
 * change it. For a workspace that is complete, context files and all, and that
 * no agent was in yet. Returns how many files that were.
 */
export async function confine(
  pve: PveClient,
  w: Worker,
  target: TargetRules,
  ticket: Pick<TicketLimits, "unlockPaths">,
): Promise<number> {
  // Never the agent's, whatever the ticket opens: migrations that ran, and its own setup and the
  // hooks, which no ticket opens (the guard's rule agent-setup).
  const never = [...target.migrations, ...AGENT_SETUP_GLOBS];
  const lists = [never, target.guardedPaths, ticket.unlockPaths];
  const args = ["-", SORT, ...lists.map((l) => JSON.stringify(l))];
  const count = await workerRun(pve, w, ["bash", "-c", CONFINE, ...args], CONFINE_MS);
  await workerWrite(pve, w, WRAPPER, GIT_WRAPPER);
  await workerRun(pve, w, ["chmod", "755", WRAPPER], MIN);
  return Number(count);
}

/**
 * The files that a login of git, the forge or a registry would be in, and a git
 * config that has one. Only their names are printed. `-xdev` leaves out what
 * lies in memory: that is empty after a start but for what the dispatcher puts
 * there, the agent's own credential for its provider.
 */
const LOGINS = `set -euo pipefail
find / -xdev \\( -path /proc -o -path /var/lib/docker -o -name node_modules \\) -prune -o -type f \\( \\
  -name .git-credentials -o -name .netrc -o -path '*/.config/gh/hosts.yml' \\
  -o -path '*/.docker/config.json' -o -path '*/.ssh/id_*' ! -name '*.pub' \\) -print
find / -xdev \\( -path /proc -o -path /var/lib/docker -o -name node_modules \\) -prune -o -type f \\( \\
  -name .npmrc -o -name .gitconfig -o -path /etc/gitconfig -o -path '*/git/config' -o -path '*.git/config' \\) -print0 \\
  | xargs -0r bash -c 'grep -liE "$0" -- "$@" || [ $? -eq 1 ]' '^[^#]*(extraheader|authtoken|_password|helper *=|://[^/@ ]+@)'`;

/** Throws when the worker holds a login that is not the agent's own for its provider. */
export async function assertNoLogins(pve: PveClient, w: Worker): Promise<void> {
  const found = (await workerRun(pve, w, ["bash", "-c", LOGINS], 2 * MIN)).trim();
  if (found) throw new Error(`the worker holds a login: ${found.split("\n").join(", ")}`);
}
