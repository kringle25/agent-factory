/**
 * The worker VM template (P2.1, architecture section 10): config, the pins
 * read from the target repo, the two scripts the build runs, and the check of
 * the manifest the template writes. Pure: infra/proxmox/build-template.ts
 * does the I/O.
 *
 * Two steps, so the weekly rebuild needs no root on any node:
 * - `base` (root, over SSH, rare): download and verify the pinned Debian cloud
 *   image on each node and bake the guest agent into a copy of it.
 * - `build` (the pool's API token): create a VM from that base, provision it
 *   through guest-agent exec, check its manifest, and make it a template.
 */

import { mirrorBase, mirrorUrl, type ToolFile, toolFiles } from "./tool-mirror";

class ConfigError extends Error {}

interface ToolPins {
  claudeCode: string;
  codex: string;
  opencode: string;
  graphify: string;
  /** What this repo's part of the code graph reads the target's files with. */
  oxcParser: string;
  /** The browser an agent drives: Interceptor's extension and CLI, built from this commit. */
  interceptor: { repo: string; commit: string };
  uv: { version: string; sha256: string };
}

export interface TemplateConfig {
  image: { url: string; sha512: string; file: string; name: string };
  vmidRange: { start: number; end: number };
  apiHosts: string[];
  import: { storage: string; dir: string };
  lockFile: string;
  /** Whoever puts this file there gets new templates (agent-factory-template-rebuild.path). */
  rebuildFile: string;
  build: { cores: number; memoryMb: number; diskGb: number };
  target: string;
  tools: ToolPins;
}

export interface PinSource {
  file: string;
  pattern: string;
}

export interface TargetConfig {
  forgeRepo: string;
  cloneUrl: string;
  protectedBranch: string;
  toolchain: {
    bun: PinSource;
    playwright: PinSource;
    images: PinSource;
    /**
     * The buns of the benchmark's commits of the past, installed beside today's under
     * PAST_BUN_DIR: a commit's own tests pin its bun (a fixed bug, an error's wording), so
     * it is played with that one.
     */
    pastBun: string[];
    /**
     * The Playwright versions of those commits: each one's browsers are installed into the one
     * PLAYWRIGHT_BROWSERS_PATH beside today's (each version finds its own revision there), so a
     * commit's browser tests run with the browser its Playwright expects.
     */
    pastPlaywright: string[];
  };
}

/** Where a template keeps the buns of the past, one folder per version. */
export const PAST_BUN_DIR = "/opt/bun-past";
/** Where a worker switched to a bun of the past keeps today's, for the factory's own tools. */
export const TODAYS_BUN_DIR = "/opt/bun-today";
/** One Playwright version per line: those whose browsers the template has (pastPlaywrightSteps). */
export const PLAYWRIGHT_VERSIONS_FILE = "/opt/ms-playwright/.agent-factory-versions";

/** The target's pins, read at one commit. */
export interface TargetPins {
  bun: string;
  bunSha256: string;
  playwright: string;
  images: string[];
}

export interface BuildParams {
  node: string;
  baseImage: string;
  target: TargetConfig;
  commit: string;
  pins: TargetPins;
  tools: ToolPins;
  /** The buns of the past (toolchain.pastBun), each with its pinned sha256 of bun-linux-x64.zip. */
  pastBuns?: Array<{ version: string; sha256: string }>;
}

/**
 * Tag on every finished template, set only after the conversion succeeded;
 * the clone path picks the newest on a node (by its BUILT_TAG_PREFIX tag).
 */
export const TEMPLATE_TAG = "af-template";
/** Tag on a VM while it is being built; a leftover one is a failed build. */
export const BUILD_TAG = "af-template-build";
/** Every VM the template build creates is named with this prefix, build VM and template alike. */
export const BUILD_NAME_PREFIX = "af-template-";
/** `af-built-<unix seconds>`: when a template was finished, so "newest" needs no clock on the VM. */
export const BUILT_TAG_PREFIX = "af-built-";
/** The systemd unit provisioning runs in, detached from the guest agent. */
export const PROVISION_UNIT = "af-provision";
/** Written by the provisioning script's EXIT trap: its exit status. */
export const STATUS_FILE = "/run/af-build/status";
/** Bumped when baseScript changes what a base contains; an older base is rebuilt. */
const BASE_RECIPE = "1";
/** Where the bare mirror of the target lives in the template. */
export const MIRROR_DIR = "/srv/agent-factory/mirrors";
/** The forge token's path in the build VM; tmpfs, removed after the clone. */
export const TOKEN_FILE = "/run/af-build/forge-token";
/** The package token's path in the build VM, for the forge's copy of Bun and uv; shredded once read. */
export const PACKAGES_TOKEN_FILE = "/run/af-build/packages-token";
/** The header made of it, while Bun and uv download; shredded after. */
export const PACKAGES_HEADER_FILE = "/run/af-build/packages-header";
/** Where the build VM says each tool came from: `<name> forge`, or `<name> github: <why>`. */
export const TOOL_SOURCES_FILE = "/run/af-build/tool-sources";
export const PROVISION_FILE = "/run/af-build/provision.sh";
/** Where the guest agent's own systemd settings go. */
const GUEST_AGENT_DROP_IN_DIR = "/etc/systemd/system/qemu-guest-agent.service.d";
/** What the kernel weighs the guest agent at when the worker runs out of memory: never. */
const GUEST_AGENT_OOM = "-1000";
/** Where Interceptor is built, and what starts its browser. */
const INTERCEPTOR_DIR = "/opt/interceptor";
const BROWSER_ENV = "/etc/agent-factory/browser.env";
const AF_BROWSER = "/usr/local/bin/af-browser";
/**
 * Starts the browser an agent drives, once, as whoever runs it: Chrome for Testing with
 * Interceptor's extension on a screen of its own (Xvfb), with its own profile in that user's
 * home. Done when interceptor lists it and answers through it. All of it is one process group,
 * recorded, so `stop` ends Chrome, Xvfb and the daemon Chrome started, and waits until they
 * have. Plain $ only: it sits in a template string.
 */
const AF_BROWSER_SCRIPT = `#!/bin/bash
set -euo pipefail
. ${BROWSER_ENV}
GROUP="$HOME/.af-browser.group"
LOG="$HOME/.af-browser.log"
ERR="$HOME/.af-browser.err"
# How many browsers interceptor lists; its hints go to the other stream or come before the list.
listed() { interceptor --json contexts 2> "$ERR" | tail -n 1 | jq length 2>> "$ERR" || echo 0; }
# The live members of a process group that are this browser's: a group of the same number
# left from before a reboot, or one a reused number now names, is not killed. Zombies count not.
mine() { ps -o stat=,comm= -g "$1" 2> /dev/null | awk '$1 !~ /^Z/ && ($2 == "xvfb-run" || $2 == "Xvfb" || $2 ~ /^chrome/)'; }
alive() { [ -s "$GROUP" ] && [ -n "$(mine "$(cat "$GROUP")")" ]; }
# pgrep: 0 found, 1 none; anything else is no answer, and no answer is not "none".
daemon() {
  local rc=0
  pgrep -u "$(id -u)" -x interceptor-dae > /dev/null || rc=$?
  [ "$rc" -le 1 ] || { echo "af-browser: pgrep failed ($rc)" >&2; exit 1; }
  return "$rc"
}
# Listed is not enough: a stuck one is listed too. It has to answer.
answers() { [ "$(listed)" -ge 1 ] && interceptor tabs > /dev/null 2>> "$ERR"; }
stop() {
  if [ -s "$GROUP" ]; then
    g=$(cat "$GROUP")
    if [ -n "$(mine "$g")" ]; then
      kill -TERM -- -"$g" 2> /dev/null || true
      for _ in $(seq 1 20); do
        [ -n "$(mine "$g")" ] || break
        sleep 0.5
      done
      [ -z "$(mine "$g")" ] || kill -KILL -- -"$g" 2> /dev/null || true
      sleep 0.5
    fi
    if [ -n "$(mine "$g")" ]; then
      echo "af-browser: process group $g outlived its stop" >&2
      return 1
    fi
    rm -f "$GROUP"
  fi
  # A daemon the CLI started by itself (--standalone) is outside the group. By its process
  # name, which the kernel cuts to 15 characters, never by a pattern an agent's shell could match.
  pkill -u "$(id -u)" -x interceptor-dae 2> /dev/null || true
  for _ in $(seq 1 20); do
    daemon || return 0
    sleep 0.5
  done
  pkill -KILL -u "$(id -u)" -x interceptor-dae 2> /dev/null || true
  sleep 0.5
  if daemon; then
    echo "af-browser: interceptor's daemon outlived its stop" >&2
    return 1
  fi
}
case "\${1:-start}" in
  start)
    if alive && answers; then exit 0; fi
    stop
    for d in "$HOME/.af-browser" "$HOME/.config/google-chrome-for-testing" "$HOME/.config/chromium" "$HOME/.config/google-chrome"; do
      mkdir -p "$d/NativeMessagingHosts"
      cp "$HOST" "$d/NativeMessagingHosts/com.interceptor.host.json"
    done
    setsid xvfb-run -a -s "-screen 0 1440x900x24" "$CHROME" --user-data-dir="$HOME/.af-browser" \\
      --load-extension="$EXTENSION" --no-first-run --no-default-browser-check about:blank \\
      > "$LOG" 2>&1 < /dev/null &
    echo $! > "$GROUP"
    for _ in $(seq 1 60); do
      if ! alive; then
        echo "af-browser: the browser ended at once; the end of $LOG:" >&2
        tail -n 20 "$LOG" >&2
        stop || true
        exit 1
      fi
      answers && exit 0
      sleep 1
    done
    echo "af-browser: Chrome did not answer through interceptor in 60 seconds. interceptor said:" >&2
    tail -n 5 "$ERR" >&2
    echo "The end of $LOG:" >&2
    tail -n 20 "$LOG" >&2
    # What it started is not left to run beside the agent.
    stop || true
    exit 1 ;;
  stop) stop ;;
  *) echo "usage: af-browser [start|stop]" >&2; exit 2 ;;
esac`;

/** Swap on a worker's disk, as much as its memory: a spike passes instead of killing a run. */
const SWAP_GIB = 16;

/** What a booted worker has on: its swap in bytes, then the type of the filesystem /tmp is on. */
export const LIVE_MEMORY = `swapon --show=SIZE --bytes --noheadings | awk '{ s += $1 } END { print s + 0 }'
stat -f -c %T /tmp`;

/**
 * What is wrong with a booted worker's memory, from what LIVE_MEMORY printed. The manifest says
 * what the template was given; this is what a clone of it runs with.
 */
export function liveMemoryProblems(said: string): string[] {
  const [swap = "", tmp = ""] = said.split("\n").map((s) => s.trim());
  const problems: string[] = [];
  // The kernel keeps the swap file's first page for its header, so a 16 GiB file shows 4 KiB less.
  if (!(Number(swap) >= SWAP_GIB * 2 ** 30 - 2 ** 20))
    problems.push(`the worker runs with ${swap || "no"} bytes of swap, want ${SWAP_GIB} GiB`);
  // What /tmp is on, not what the mount table lists first: stat follows whatever is on top.
  if (tmp === "tmpfs" || tmp === "ramfs") problems.push(`the worker has /tmp in memory (${tmp})`);
  if (tmp === "") problems.push("the worker says nothing of what /tmp is on");
  return problems;
}
export const BUILD_LOG = "/var/log/agent-factory-build.log";
export const MANIFEST_FILE = "/etc/agent-factory/manifest.json";

// Values that reach a shell script are checked here, so quoting is a second
// line of defence, not the only one.
export const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const COMMIT = /^[0-9a-f]{40}$/;
// A tagged reference, never a digest: `docker image ls` shows repo:tag, so
// only that form can be checked in the manifest.
const IMAGE_REF = /^[a-z0-9][a-z0-9./_:-]*:[A-Za-z0-9_][A-Za-z0-9._-]*$/i;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const ABS_PATH = /^\/[A-Za-z0-9._/-]+$/;

/** True for a full 40-hex commit id. */
export function isCommit(s: string): boolean {
  return COMMIT.test(s);
}

function need<T>(cond: T, path: string, what: string): asserts cond {
  if (!cond) throw new ConfigError(`${path}: ${what}`);
}

function str(v: unknown, path: string, pattern?: RegExp): string {
  need(typeof v === "string" && v.length > 0, path, "must be a non-empty string");
  if (pattern) need(pattern.test(v as string), path, `"${v}" must match ${pattern}`);
  return v as string;
}

function int(v: unknown, path: string, min: number, max: number): number {
  need(
    Number.isInteger(v) && (v as number) >= min && (v as number) <= max,
    path,
    `must be an integer from ${min} to ${max}`,
  );
  return v as number;
}

function obj(v: unknown, path: string): Record<string, unknown> {
  need(v && typeof v === "object" && !Array.isArray(v), path, "missing or not a mapping");
  return v as Record<string, unknown>;
}

/** Validates `workers.template` of config/factory.yaml. Throws ConfigError naming the field. */
export function parseTemplateConfig(raw: unknown): TemplateConfig {
  const p = "workers.template";
  const t = obj(raw, p);
  const img = obj(t.image, `${p}.image`);
  const url = str(img.url, `${p}.image.url`, /^https:\/\/[^\s'"]+\.qcow2$/);
  const file = url.slice(url.lastIndexOf("/") + 1);
  need(
    /^[A-Za-z0-9._-]+\.qcow2$/.test(file),
    `${p}.image.url`,
    `"${file}" is not a plain file name`,
  );
  const sha512 = str(img.sha512, `${p}.image.sha512`, HEX128);
  const range = obj(t.vmid_range, `${p}.vmid_range`);
  const start = int(range.start, `${p}.vmid_range.start`, 100, 999_999_999);
  const end = int(range.end, `${p}.vmid_range.end`, 100, 999_999_999);
  need(start <= end, `${p}.vmid_range`, "start is after end");
  const b = obj(t.build, `${p}.build`);
  const tools = obj(t.tools, `${p}.tools`);
  const uv = obj(tools.uv, `${p}.tools.uv`);
  const interceptor = obj(tools.interceptor, `${p}.tools.interceptor`);
  need(
    Array.isArray(t.api_hosts) && t.api_hosts.length > 0,
    `${p}.api_hosts`,
    "must be a non-empty list",
  );
  const apiHosts = (t.api_hosts as unknown[]).map((h, i) => str(h, `${p}.api_hosts[${i}]`, HOST));
  const imp = obj(t.import, `${p}.import`);
  return {
    image: { url, sha512, file, name: `agent-factory-base-${file}` },
    vmidRange: { start, end },
    apiHosts,
    import: {
      storage: str(imp.storage, `${p}.import.storage`, /^[A-Za-z0-9][A-Za-z0-9_-]*$/),
      dir: str(imp.dir, `${p}.import.dir`, ABS_PATH),
    },
    lockFile: str(t.lock_file, `${p}.lock_file`, ABS_PATH),
    rebuildFile: str(t.rebuild_file, `${p}.rebuild_file`, ABS_PATH),
    build: {
      cores: int(b.cores, `${p}.build.cores`, 1, 64),
      memoryMb: int(b.memory_mb, `${p}.build.memory_mb`, 1024, 262_144),
      diskGb: int(b.disk_gb, `${p}.build.disk_gb`, 8, 2048),
    },
    target: str(t.target, `${p}.target`, /^[a-z0-9][a-z0-9-]*$/),
    tools: {
      claudeCode: str(tools.claude_code, `${p}.tools.claude_code`, VERSION),
      codex: str(tools.codex, `${p}.tools.codex`, VERSION),
      opencode: str(tools.opencode, `${p}.tools.opencode`, VERSION),
      graphify: str(tools.graphify, `${p}.tools.graphify`, VERSION),
      oxcParser: str(tools.oxc_parser, `${p}.tools.oxc_parser`, VERSION),
      interceptor: {
        repo: str(interceptor.repo, `${p}.tools.interceptor.repo`, /^https:\/\/[\w.-]+\/[\w./-]+$/),
        commit: str(interceptor.commit, `${p}.tools.interceptor.commit`, /^[0-9a-f]{40}$/),
      },
      uv: {
        version: str(uv.version, `${p}.tools.uv.version`, VERSION),
        sha256: str(uv.sha256, `${p}.tools.uv.sha256`, HEX64),
      },
    },
  };
}

function pinSource(v: unknown, path: string): PinSource {
  const o = obj(v, path);
  const file = str(o.file, `${path}.file`, /^[A-Za-z0-9._/-]+$/);
  need(!file.split("/").includes(".."), `${path}.file`, "must stay inside the repo");
  const pattern = str(o.pattern, `${path}.pattern`);
  let re: RegExp;
  try {
    re = new RegExp(pattern, "m");
  } catch (e) {
    throw new ConfigError(`${path}.pattern: ${(e as Error).message}`);
  }
  // One capture group: the pin is group 1.
  need(
    new RegExp(`${re.source}|`).exec("")?.length === 2,
    `${path}.pattern`,
    "must have exactly one capture group",
  );
  return { file, pattern };
}

/** Validates config/targets/<name>.yaml. */
export function parseTargetConfig(name: string, raw: unknown): TargetConfig {
  const p = `targets/${name}`;
  const t = obj(raw, p);
  const tc = obj(t.toolchain, `${p}.toolchain`);
  // A key misspelled here would read as the list being empty, and build green without it.
  const unknown = Object.keys(tc).find((k) => !TOOLCHAIN_KEYS.includes(k));
  if (unknown !== undefined)
    throw new ConfigError(
      `${p}.toolchain.${unknown} is no toolchain key (${TOOLCHAIN_KEYS.join(", ")})`,
    );
  return {
    forgeRepo: str(t.forge_repo, `${p}.forge_repo`, REPO),
    cloneUrl: str(t.clone_url, `${p}.clone_url`, /^https:\/\/[^\s'"@]+\.git$/),
    protectedBranch: str(t.protected_branch, `${p}.protected_branch`, /^[A-Za-z0-9._/-]+$/),
    toolchain: {
      bun: pinSource(tc.bun, `${p}.toolchain.bun`),
      playwright: pinSource(tc.playwright, `${p}.toolchain.playwright`),
      images: pinSource(tc.images, `${p}.toolchain.images`),
      pastBun: pastBuns(tc.past_bun, `${p}.toolchain.past_bun`),
      pastPlaywright: pastBuns(tc.past_playwright, `${p}.toolchain.past_playwright`),
    },
  };
}

const TOOLCHAIN_KEYS = ["bun", "playwright", "images", "past_bun", "past_playwright"];

function pastBuns(raw: unknown, at: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || !VERSION.test(v)))
    throw new ConfigError(`${at} must be a list of plain versions`);
  return [...new Set(raw as string[])];
}

/** The single value a pin source names. Zero matches, or two that differ, is an error. */
export function readPin(text: string, src: PinSource, label: string): string {
  const values = new Set([...text.matchAll(new RegExp(src.pattern, "gm"))].map((m) => m[1] ?? ""));
  if (values.size !== 1) {
    throw new ConfigError(
      `${label}: ${src.file} has ${values.size === 0 ? "no match" : `conflicting values ${[...values].join(", ")}`} for ${src.pattern}`,
    );
  }
  const v = [...values][0] as string;
  if (!VERSION.test(v))
    throw new ConfigError(`${label}: "${v}" in ${src.file} is not a plain version`);
  return v;
}

/** Every value a pin source names, in order, without repeats; at least one. */
export function readImages(text: string, src: PinSource): string[] {
  const values = [
    ...new Set([...text.matchAll(new RegExp(src.pattern, "gm"))].map((m) => m[1] ?? "")),
  ];
  if (values.length === 0)
    throw new ConfigError(`images: ${src.file} has no match for ${src.pattern}`);
  for (const v of values) {
    if (!IMAGE_REF.test(v))
      throw new ConfigError(
        `images: "${v}" in ${src.file} is not a tagged image reference (repo:tag, no digest)`,
      );
  }
  return values;
}

/** The pinned SHA-256 of a Bun release zip, from infra/dispatcher/bun-sha256.txt. */
export function bunChecksum(sums: string, version: string, asset = "bun-linux-x64.zip"): string {
  for (const line of sums.split("\n")) {
    const [v, a, sha] = line.trim().split(/\s+/);
    if (v === version && a === asset && sha && HEX64.test(sha)) return sha;
  }
  throw new ConfigError(
    `no pinned sha256 for bun ${version} ${asset} in infra/dispatcher/bun-sha256.txt`,
  );
}

function needCommit(commit: string): void {
  if (!COMMIT.test(commit)) throw new ConfigError(`"${commit}" is not a full commit id`);
}

/** POSIX single-quote. */
function q(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** Name of the bare mirror in the template, from the forge repo. */
function mirrorPath(target: TargetConfig): string {
  return `${MIRROR_DIR}/${target.forgeRepo.split("/")[1]}.git`;
}

/**
 * The root script `base` runs on a node: download and verify the pinned
 * image, copy it, and install the guest agent in the copy through qemu-nbd
 * and a chroot (tools every node already has). Idempotent: an existing base
 * made by this recipe is kept unless FORCE=1. A downloaded image is verified
 * before it takes its final name, and FORCE=1 replaces one that fails its
 * check. The trap leaves no mount or nbd device behind.
 */
export function baseScript(cfg: TemplateConfig): string {
  const dir = cfg.import.dir;
  return `set -euo pipefail
IMG=${q(`${dir}/${cfg.image.file}`)}
BASE=${q(`${dir}/${cfg.image.name}`)}
RECIPE=${BASE_RECIPE}
verify() { echo "${cfg.image.sha512}  $1" | sha512sum -c --strict --quiet -; }
if [ -e "$IMG" ] && ! verify "$IMG"; then
  if [ "\${FORCE:-0}" = 1 ]; then
    echo "$IMG fails its checksum; downloading it again"
    rm -f "$IMG"
  else
    echo "$IMG fails its checksum; rerun with --force to download it again" >&2
    exit 1
  fi
fi
if [ -e "$IMG" ] && [ -e "$BASE" ] && [ "$(cat "$BASE.recipe" 2>/dev/null)" = "$RECIPE" ] && [ "\${FORCE:-0}" != 1 ]; then
  echo "base exists: $BASE"
  exit 0
fi
# Proxmox creates the import directory some time after the content type is
# enabled, so a first run may find it missing.
mkdir -p ${q(dir)}
if [ ! -e "$IMG" ]; then
  rm -f "$IMG.part"
  curl -fsSL --retry 3 -o "$IMG.part" ${q(cfg.image.url)}
  if ! verify "$IMG.part"; then rm -f "$IMG.part"; echo "downloaded image fails its checksum" >&2; exit 1; fi
  mv "$IMG.part" "$IMG"
fi
WORK=$(mktemp -d ${q(dir)}/.af-base.XXXXXX)
MNT="$WORK/mnt"
DEV=
unmount_all() {
  for m in dev/pts dev proc sys run; do
    if mountpoint -q "$MNT/$m"; then umount "$MNT/$m"; fi
  done
  if mountpoint -q "$MNT"; then umount "$MNT"; fi
  if [ -n "$DEV" ]; then qemu-nbd -d "$DEV" >/dev/null; DEV=; fi
}
trap 'set +e; unmount_all; rm -rf "$WORK"' EXIT
cp "$IMG" "$WORK/base.qcow2"
modprobe nbd max_part=8
for d in /sys/block/nbd*; do
  if [ "$(cat "$d/size")" = 0 ] && [ ! -e "$d/pid" ]; then DEV=/dev/$(basename "$d"); break; fi
done
[ -n "$DEV" ] || { echo "no free nbd device" >&2; exit 1; }
qemu-nbd -c "$DEV" "$WORK/base.qcow2"
udevadm settle
for _ in $(seq 40); do [ -e "\${DEV}p1" ] && break; sleep 0.25; done
mkdir "$MNT"
mount "\${DEV}p1" "$MNT"
for m in dev dev/pts proc sys; do mount --bind "/$m" "$MNT/$m"; done
mount -t tmpfs tmpfs "$MNT/run"
RC="$MNT/etc/resolv.conf"
if [ -e "$RC" ] || [ -L "$RC" ]; then mv "$RC" "$RC.af-orig"; fi
cp /etc/resolv.conf "$RC"
printf '#!/bin/sh\\nexit 101\\n' > "$MNT/usr/sbin/policy-rc.d"
chmod 0755 "$MNT/usr/sbin/policy-rc.d"
chroot "$MNT" env DEBIAN_FRONTEND=noninteractive apt-get update -q
chroot "$MNT" env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends qemu-guest-agent
chroot "$MNT" apt-get clean
rm -rf "$MNT/var/lib/apt/lists/"*
rm -f "$MNT/usr/sbin/policy-rc.d" "$RC"
if [ -e "$RC.af-orig" ] || [ -L "$RC.af-orig" ]; then mv "$RC.af-orig" "$RC"; fi
test -x "$MNT/usr/sbin/qemu-ga"
unmount_all
mv "$WORK/base.qcow2" "$BASE.part"
mv "$BASE.part" "$BASE"
echo "$RECIPE" > "$BASE.recipe"
echo "base ready: $BASE"
`;
}

/** Docker's apt signing key, checked before the repo is trusted. */
const DOCKER_SIGNER_FPR = "9DC858229FC7DD38854AE2D88D81803C0EBFCD88";

/**
 * The browsers of each Playwright of the past (target.toolchain.pastPlaywright), into the same
 * PLAYWRIGHT_BROWSERS_PATH as today's, each held to being complete as today's is. The system
 * libraries came with today's (--with-deps).
 */
function pastPlaywrightSteps(p: BuildParams): string {
  const steps: string[] = [];
  const past: string[] = [];
  for (const version of p.target.toolchain.pastPlaywright) {
    if (!VERSION.test(version))
      throw new ConfigError(`past playwright "${version}" is not a plain version`);
    if (version === p.pins.playwright) continue;
    past.push(version);
    steps.push(`step playwright ${version} chromium, of the past
(cd /tmp && bunx ${q(`playwright@${version}`)} install chromium)`);
  }
  // Every version's browsers, today's too, held to complete once all are in: an install deletes
  // the browsers no live link names (PLAYWRIGHT_SKIP_BROWSER_GC is set against it), so a check
  // made right after each install could pass for one a later install took away.
  const all = [p.pins.playwright, ...past];
  steps.push(`step playwright browsers, every version
chmod -R a+rX /opt/ms-playwright
for v in ${all.map((v) => q(v)).join(" ")}; do
  DIRS=$(cd /tmp && bunx "playwright@$v" install --dry-run chromium | awk '$1 == "Install" && $2 == "location:" { print $3 }')
  [ -n "$DIRS" ] || fail "playwright $v named no browser directories"
  for d in $DIRS; do
    [ -e "$d/INSTALLATION_COMPLETE" ] || fail "$d (playwright $v) is not fully installed"
  done
done
# Which Playwrights a worker has browsers for: prepare.ts reads it, and a commit pinning one not
# listed stops with what to add (MissingPlaywright) rather than fail its browser tests.
printf '%s\\n' ${all.map((v) => q(v)).join(" ")} > ${PLAYWRIGHT_VERSIONS_FILE}
chmod 0644 ${PLAYWRIGHT_VERSIONS_FILE}`);
  return steps.join("\n");
}

/** A bun of the past as the forge's mirror keeps it (bun/<version>/), and where GitHub has it. */
export const pastBunFile = (version: string, sha256: string): ToolFile => ({
  name: "bun",
  version,
  file: "bun-linux-x64.zip",
  sha256,
  github: `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64.zip`,
});

/**
 * The buns of the past, each from the forge's mirror or else GitHub, held to its pinned sha256
 * and installed as PAST_BUN_DIR/<version>/bun. Today's bun stays /usr/local/bin/bun; a worker
 * for a commit of the past points that at its own (prepare.ts useCommitsBun).
 */
function pastBunSteps(p: BuildParams, fetchTool: (out: string, f: ToolFile) => string): string {
  const steps: string[] = [];
  for (const { version, sha256 } of p.pastBuns ?? []) {
    if (!VERSION.test(version))
      throw new ConfigError(`past bun "${version}" is not a plain version`);
    if (!HEX64.test(sha256))
      throw new ConfigError(`past bun ${version}: sha256 is not 64 hex digits`);
    if (version === p.pins.bun) continue;
    const f = pastBunFile(version, sha256);
    const dir = `${PAST_BUN_DIR}/${version}`;
    steps.push(`step bun ${version} of the past
${fetchTool("/tmp/bun-past.zip", f)}
echo ${q(`${sha256}  /tmp/bun-past.zip`)} | sha256sum -c --strict -
rm -rf /tmp/bun-past && unzip -q /tmp/bun-past.zip -d /tmp/bun-past
install -D -m 0755 /tmp/bun-past/bun-linux-x64/bun ${q(`${dir}/bun`)}
[ "$(${q(`${dir}/bun`)} --version)" = ${q(version)} ] || fail ${q(`${dir}/bun is not bun ${version}`)}
rm -rf /tmp/bun-past /tmp/bun-past.zip`);
  }
  return steps.join("\n");
}

/**
 * The root script the build VM runs, as the systemd unit PROVISION_UNIT so a
 * guest-agent restart (the upgrade can restart it) does not kill it. Every
 * value in it comes from config or the target's pins and is validated before
 * it gets here. The forge token is never in it: the clone step reads
 * TOKEN_FILE into a shell variable, shreds the file, and passes the token in
 * git's environment (never argv, never xtrace). The EXIT trap shreds the file
 * on any earlier failure too, and writes the exit status to STATUS_FILE,
 * which is how the dispatcher learns the result.
 */
export function provisionScript(p: BuildParams): string {
  needCommit(p.commit);
  const { pins, tools, target } = p;
  for (const [k, v] of Object.entries({ bun: pins.bun, playwright: pins.playwright })) {
    if (!VERSION.test(v)) throw new ConfigError(`${k} pin "${v}" is not a plain version`);
  }
  if (!HEX64.test(pins.bunSha256)) throw new ConfigError("bun sha256 is not 64 hex digits");
  for (const i of pins.images)
    if (!IMAGE_REF.test(i)) throw new ConfigError(`"${i}" is not an image reference`);
  const mirror = mirrorPath(target);
  const [bun, uv] = toolFiles(p);
  const base = mirrorBase(p);
  // The forge's copy first; GitHub only when the forge does not give the pinned file, or when
  // the forge keeps no copies (a target on GitHub): then the empty URL says so.
  const fetchTool = (out: string, f: typeof bun) =>
    `fetch_tool ${q(out)} ${q(base === null ? "" : mirrorUrl(base, f))} ${q(f.github)} ${q(f.sha256)} ${q(f.name)}`;
  const secrets = [TOKEN_FILE, PACKAGES_TOKEN_FILE, PACKAGES_HEADER_FILE];
  return `#!/bin/bash
# Generated by infra/proxmox/build-template.ts for ${p.node}; runs as root in the build VM.
set -euo pipefail
trap 'rc=$?; for f in ${secrets.join(" ")}; do if [ -e "$f" ]; then shred -u "$f" || rm -f "$f"; fi; done; echo "$rc" > ${STATUS_FILE}.tmp && mv ${STATUS_FILE}.tmp ${STATUS_FILE}' EXIT
exec >>${BUILD_LOG} 2>&1
step() { echo "== $(date -u +%H:%M:%S) $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
# The package token becomes a header file curl reads, so it is never in an argument list.
if [ -s ${PACKAGES_TOKEN_FILE} ]; then
  (umask 077; printf 'Authorization: token %s\\n' "$(tr -d '[:space:]' < ${PACKAGES_TOKEN_FILE})" > ${PACKAGES_HEADER_FILE})
fi
if [ -e ${PACKAGES_TOKEN_FILE} ]; then shred -u ${PACKAGES_TOKEN_FILE}; fi
: > ${TOOL_SOURCES_FILE}
# <out> <forge url> <github url> <sha256> <name>: the forge's file when it is the pinned one,
# else GitHub's; where each came from is kept for the host, which tells a person.
fetch_tool() {
  local why
  if [ -z "$2" ]; then
    echo "$5 github" >> ${TOOL_SOURCES_FILE}
    curl -fsSL -o "$1" "$3"
    return
  fi
  if [ ! -s ${PACKAGES_HEADER_FILE} ]; then why="no package token was given"
  elif ! curl -fsS --connect-timeout 10 --max-time 300 -H @${PACKAGES_HEADER_FILE} -o "$1" "$2"; then why="the forge did not give $2"
  elif ! echo "$4  $1" | sha256sum -c --strict --quiet -; then why="the forge's $2 is not the pinned file"
  else
    echo "$5 forge" >> ${TOOL_SOURCES_FILE}
    return 0
  fi
  echo "WARN: $5: $why; downloading $3"
  echo "$5 github: $why" >> ${TOOL_SOURCES_FILE}
  curl -fsSL -o "$1" "$3"
}
export DEBIAN_FRONTEND=noninteractive
export PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin
export HOME=/root
WORKER_ENV=(HOME=/home/worker PATH="$PATH" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1)

step wait for first boot
# cloud-init runs apt on first boot; exit 2 is "done with recoverable errors".
cloud-init status --wait >/dev/null || [ $? -eq 2 ]
# No background apt: it would race the build here and a worker's run later.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer
echo 'DPkg::Lock::Timeout "600";' > /etc/apt/apt.conf.d/90agent-factory-lock
# The guest agent is how every command's end is heard. Three runs of one ticket
# lost finished work on 2026-12-20: each VM peaked at 15 to 16 GB, and the agent
# then knew nothing of its command, as an agent started anew would. Either the
# kernel killed it, or it killed a command the agent ran and systemd's default
# OOMPolicy=stop stopped the agent's whole service with it (not seen which). Both
# are closed: the agent is never the kernel's pick, a command of its being killed
# leaves it running, and workerRun gives each command the ordinary score back.
mkdir -p ${GUEST_AGENT_DROP_IN_DIR}
printf '[Service]\\nOOMScoreAdjust=${GUEST_AGENT_OOM}\\nOOMPolicy=continue\\n' > ${GUEST_AGENT_DROP_IN_DIR}/af-oom.conf
systemctl daemon-reload

step memory
# A Mac compresses and swaps, so a test that runs away slows it down. A worker
# had neither, and the kernel killed the agent mid-test (2026-12-20). Swap on
# disk lets a spike pass; /tmp, a tmpfs in Debian 13, goes to disk with it, so
# what a run writes there takes no memory. Neither is on before a clone boots:
# what the build pages out (its tokens among it) would stay in the image.
fallocate -l ${SWAP_GIB}G /swapfile
chmod 600 /swapfile
mkswap /swapfile
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
systemctl mask tmp.mount

step packages
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold full-upgrade
# nodejs: the codex launcher is a node script (#!/usr/bin/env node).
apt-get install -y -q --no-install-recommends ca-certificates curl git jq unzip xz-utils gnupg build-essential python3 nodejs

step docker
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg -o /tmp/docker.asc
fpr=$(gpg --show-keys --with-colons /tmp/docker.asc | awk -F: '$1 == "fpr" { print $10; exit }')
[ "$fpr" = ${DOCKER_SIGNER_FPR} ] || { echo "docker apt key fingerprint is $fpr" >&2; exit 1; }
mv /tmp/docker.asc /etc/apt/keyrings/docker.asc
. /etc/os-release
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
apt-get update -q
apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-compose-plugin

step worker user
id worker >/dev/null 2>&1 || useradd --create-home --shell /bin/bash worker
# Whoever may use Docker is root in the VM.
[ "$(id -nG worker)" = worker ] || fail "worker is in other groups: $(id -nG worker)"

step bun ${pins.bun}
${fetchTool("/tmp/bun.zip", bun)}
echo ${q(`${pins.bunSha256}  /tmp/bun.zip`)} | sha256sum -c --strict -
rm -rf /tmp/bun && unzip -q /tmp/bun.zip -d /tmp/bun
install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun
ln -sf bun /usr/local/bin/bunx
rm -rf /tmp/bun /tmp/bun.zip
${pastBunSteps(p, fetchTool)}

step uv ${tools.uv.version}
${fetchTool("/tmp/uv.tgz", uv)}
echo ${q(`${tools.uv.sha256}  /tmp/uv.tgz`)} | sha256sum -c --strict -
tar -xzf /tmp/uv.tgz -C /tmp
install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uv /tmp/uv-x86_64-unknown-linux-gnu/uvx /usr/local/bin/
rm -rf /tmp/uv.tgz /tmp/uv-x86_64-unknown-linux-gnu
if [ -e ${PACKAGES_HEADER_FILE} ]; then shred -u ${PACKAGES_HEADER_FILE}; fi

step agent CLIs
# Root-owned, so an agent cannot replace its own tools.
BUN_INSTALL=/opt/bun bun install -g --trust ${q(`@anthropic-ai/claude-code@${tools.claudeCode}`)} ${q(`@openai/codex@${tools.codex}`)} ${q(`opencode-ai@${tools.opencode}`)}

step graphify ${tools.graphify}
UV_TOOL_DIR=/opt/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin UV_PYTHON_INSTALL_DIR=/opt/uv/python \\
  uv tool install ${q(`graphifyy[mcp]==${tools.graphify}`)}
command -v graphify-mcp >/dev/null || fail "graphify-mcp is not on PATH"
BUN_INSTALL=/opt/bun bun install -g ${q(`oxc-parser@${tools.oxcParser}`)}

step mirror ${target.forgeRepo}
mkdir -p ${MIRROR_DIR}
rm -rf ${q(mirror)}
FORGE_TOKEN=$(cat ${TOKEN_FILE})
shred -u ${TOKEN_FILE}
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: token $FORGE_TOKEN" \\
  git clone --quiet --mirror ${q(target.cloneUrl)} ${q(mirror)}
unset FORGE_TOKEN
git -C ${q(mirror)} cat-file -e ${q(`${p.commit}^{commit}`)}
git config --system --add safe.directory ${q(mirror)}
chmod -R a+rX ${q(mirror)}

step playwright ${pins.playwright} chromium
export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# An install deletes every browser no live link names, and each link points into bunx's cache in
# /tmp: a later install would take away the browsers of every other version (playwright-core
# registry, _validateInstallationCache).
export PLAYWRIGHT_SKIP_BROWSER_GC=1
(cd /tmp && bunx ${q(`playwright@${pins.playwright}`)} install --with-deps chromium)
chmod -R a+rX /opt/ms-playwright
# Every directory this Playwright expects for chromium must be complete.
PW_DIRS=$(cd /tmp && bunx ${q(`playwright@${pins.playwright}`)} install --dry-run chromium | awk '$1 == "Install" && $2 == "location:" { print $3 }')
[ -n "$PW_DIRS" ] || fail "playwright named no browser directories"
for d in $PW_DIRS; do
  [ -e "$d/INSTALLATION_COMPLETE" ] || fail "$d is not fully installed"
done
CHROMIUM=$(printf '%s\\n' $PW_DIRS | awk -F/ '$NF ~ /^chromium-[0-9]+$/ { print $NF }')
[ -n "$CHROMIUM" ] || fail "playwright expects no chromium directory"
${pastPlaywrightSteps(p)}

step browser: interceptor at ${tools.interceptor.commit}
# A real browser an agent drives as a person does on a laptop: Chrome for Testing (Playwright's,
# which still loads an unpacked extension) with Interceptor's, on a screen of its own (Xvfb).
# What drives it takes screenshots through it, as the target's guide captures do (2026-12-20:
# a worker had no browser, and work waited on a person for a screenshot).
# Its code is a third party's, and runs as root here: no secret of the build may be left.
for f in ${TOKEN_FILE} ${PACKAGES_TOKEN_FILE} ${PACKAGES_HEADER_FILE}; do
  [ ! -e "$f" ] || fail "$f is still there before a third party's code is built"
done
apt-get install -y -q --no-install-recommends xvfb xauth procps
rm -rf ${INTERCEPTOR_DIR}
git clone --quiet ${q(tools.interceptor.repo)} ${INTERCEPTOR_DIR}
git -C ${INTERCEPTOR_DIR} checkout --quiet --detach ${q(tools.interceptor.commit)}
[ "$(git -C ${INTERCEPTOR_DIR} rev-parse HEAD)" = ${q(tools.interceptor.commit)} ] || fail "interceptor is not at its pinned commit"
(cd ${INTERCEPTOR_DIR} && bun install --frozen-lockfile && ./scripts/build.sh)
chmod -R a+rX ${INTERCEPTOR_DIR}
ln -sf ${INTERCEPTOR_DIR}/dist/interceptor /usr/local/bin/interceptor
sed "s|__DAEMON_PATH__|${INTERCEPTOR_DIR}/daemon/interceptor-daemon|" ${INTERCEPTOR_DIR}/daemon/com.interceptor.host.json > ${INTERCEPTOR_DIR}/host.json
for d in /etc/opt/chrome_for_testing /etc/opt/chrome /etc/chromium; do
  mkdir -p "$d/native-messaging-hosts" && cp ${INTERCEPTOR_DIR}/host.json "$d/native-messaging-hosts/com.interceptor.host.json"
done
CHROME=$(ls -d /opt/ms-playwright/$CHROMIUM/chrome-linux*/chrome 2>/dev/null | head -n 1 || true)
[ -n "$CHROME" ] && [ -x "$CHROME" ] || fail "chrome for testing is not in /opt/ms-playwright/$CHROMIUM"
# Nothing before this step makes its directory in a fresh build.
mkdir -p "$(dirname ${BROWSER_ENV})"
printf 'CHROME=%s\\nEXTENSION=%s\\nHOST=%s\\n' "$CHROME" ${INTERCEPTOR_DIR}/extension/dist ${INTERCEPTOR_DIR}/host.json > ${BROWSER_ENV}
cat > ${AF_BROWSER} <<'BROWSER'
${AF_BROWSER_SCRIPT}
BROWSER
chmod 755 ${AF_BROWSER}
# Shown to work before it is kept: a page it opens is read, and a picture of it is taken.
AS_WORKER=(runuser -u worker -- env HOME=/home/worker)
"\${AS_WORKER[@]}" ${AF_BROWSER} start
# A page of its own, with a word nothing else prints: one a content script can reach, and
# no network to depend on. Python only serves it.
MARK="af-proof-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \\n')"
mkdir -p /tmp/af-page && echo "<h1>$MARK</h1>" > /tmp/af-page/index.html
python3 -m http.server 8765 --bind 127.0.0.1 --directory /tmp/af-page > /tmp/af-page.log 2>&1 &
PAGE=$!
for _ in $(seq 1 20); do curl -fs -o /dev/null http://127.0.0.1:8765/ && break; sleep 0.25; done
curl -fsS -o /dev/null http://127.0.0.1:8765/ || fail "the proof's page is not served: $(cat /tmp/af-page.log)"
READ=$(cd /tmp && "\${AS_WORKER[@]}" interceptor open http://127.0.0.1:8765/ --text-only 2>&1) || fail "interceptor could not open the page: $READ"
grep -q "$MARK" <<< "$READ" || fail "interceptor did not read the page it opened: $READ"
SHOT=$(cd /tmp && "\${AS_WORKER[@]}" interceptor --json screenshot --pixel --save 2> /tmp/af-shot.err) || fail "interceptor took no screenshot: $(cat /tmp/af-shot.err)"
# It says {"success": true, "data": {"filePath": ...}} and then a line of its own.
FILE=$({ grep -oE '"filePath": *"[^"]+"' <<< "$SHOT" || true; } | head -n 1 | sed -E 's/.*"([^"]+)"$/\\1/')
[ -n "$FILE" ] || fail "interceptor said nothing of a picture: $SHOT $(cat /tmp/af-shot.err)"
[ -s "$FILE" ] && [ "$(stat -c %s "$FILE")" -gt 2000 ] || fail "the picture $FILE is empty or too small"
head -c 3 "$FILE" | od -An -tx1 | tr -d ' \\n' | grep -qE '^(ffd8ff|89504e)' || fail "$FILE is no JPEG or PNG"
# Of the tab that opened the page, not of a blank one beside it.
OPENED=$(sed -nE 's/^Tab: ([0-9]+) .*/\\1/p' <<< "$READ" | head -n 1)
TOOK=$({ grep -oE '"tabId": *[0-9]+' <<< "$SHOT" || true; } | head -n 1 | sed -E 's/[^0-9]//g')
[ -n "$OPENED" ] && [ "$OPENED" = "$TOOK" ] || fail "the picture is of tab '$TOOK', and the page was opened in tab '$OPENED'"
"\${AS_WORKER[@]}" ${AF_BROWSER} stop
kill "$PAGE" 2> /dev/null || fail "the proof's page server ended early: $(cat /tmp/af-page.log)"
wait "$PAGE" 2>/dev/null || true
# Nothing of the worker's may outlive it, and nothing of the proof goes into the image.
# pgrep: 1 is none; 0 is some, and anything else is no answer.
LEFT=0
pgrep -u worker > /dev/null || LEFT=$?
[ "$LEFT" = 1 ] || fail "worker processes outlive the browser proof (pgrep said $LEFT): $(pgrep -u worker -a || true)"
rm -rf /home/worker/.af-browser /home/worker/.af-browser.* /tmp/af-page /tmp/af-page.log /tmp/af-shot.err "$FILE" /tmp/interceptor* /tmp/xvfb-run.*

step package cache at ${p.commit}
WARM=/tmp/af-warm
rm -rf "$WARM"
runuser -u worker -- git clone --quiet --no-checkout ${q(mirror)} "$WARM"
runuser -u worker -- git -C "$WARM" checkout --quiet --detach ${q(p.commit)}
(cd "$WARM" && runuser -u worker -- env "\${WORKER_ENV[@]}" bun install --frozen-lockfile)
rm -rf "$WARM"

step images
${pins.images.map((i) => `docker pull --quiet ${q(i)}`).join("\n")}

step profile
cat > /etc/profile.d/agent-factory.sh <<'PROFILE'
export PATH=/opt/bun/bin:$PATH
export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# A worker's \`playwright install\` would otherwise delete every other version's browsers.
export PLAYWRIGHT_SKIP_BROWSER_GC=1
PROFILE
# The dispatcher reaches a worker only through the guest agent.
systemctl disable ssh.service ssh.socket
# No login account with sudo: drop the image's default user. Proxmox's
# cloud-init user-data always asks for "users: [default]" (unless ciuser is
# root), which user-data cannot be told otherwise; so the default user itself
# becomes worker, locked and without sudo, and a clone recreates nothing.
if id debian >/dev/null 2>&1; then userdel -r debian; fi
rm -f /etc/sudoers.d/90-cloud-init-users
cat > /etc/cloud/cloud.cfg.d/99-agent-factory.cfg <<'CLOUD'
system_info:
  default_user:
    name: worker
    lock_passwd: true
    sudo: false
    shell: /bin/bash
CLOUD
[ -z "$(getent group sudo | cut -d: -f4)" ] || fail "the sudo group still has members"

step manifest
mkdir -p /etc/agent-factory
jq -n \\
  --arg built_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \\
  --arg node ${q(p.node)} \\
  --arg base ${q(p.baseImage)} \\
  --arg debian "$(cat /etc/debian_version)" \\
  --arg kernel "$(ls -1 /lib/modules | sort -V | tail -n 1)" \\
  --arg guest_agent_oom "$(systemctl show qemu-guest-agent -p OOMScoreAdjust --value)" \\
  --arg guest_agent_oom_policy "$(systemctl show qemu-guest-agent -p OOMPolicy --value)" \\
  --arg swap_bytes "$(if grep -q '^/swapfile none swap ' /etc/fstab; then stat -c %s /swapfile; else echo 0; fi)" \\
  --arg tmp_mount "$(systemctl is-enabled tmp.mount || true)" \\
  --arg node_js "$(node --version | sed 's/^v//')" \\
  --arg bun "$(bun --version)" \\
  --arg git "$(git --version | awk '{ print $3 }')" \\
  --arg choom "$(choom --version | awk '{ print $NF }')" \\
  --arg docker "$(docker version --format '{{.Server.Version}}')" \\
  --arg compose "$(docker compose version --short)" \\
  --arg claude "$(claude --version | awk '{ print $1 }')" \\
  --arg codex "$(codex --version | awk '{ print $NF }')" \\
  --arg opencode "$(opencode --version)" \\
  --arg uv "$(uv --version | awk '{ print $2 }')" \\
  --arg graphify "$(UV_TOOL_DIR=/opt/uv/tools uv tool list | awk '$1 == "graphifyy" { sub(/^v/, "", $2); print $2 }')" \\
  --arg graphify_mcp "$(/opt/uv/tools/graphifyy/bin/python -c 'import importlib.metadata as m, mcp; print(m.version("mcp"))')" \\
  --arg oxc_parser "$(NODE_PATH=/opt/bun/install/global/node_modules bun --no-install -e 'import { parseSync } from "oxc-parser"; import p from "oxc-parser/package.json"; if (parseSync("a.ts", "f()").program.body.length === 1) console.log(p.version)')" \\
  --arg interceptor "$(git -C ${INTERCEPTOR_DIR} rev-parse HEAD)" \\
  --arg playwright_pin ${q(pins.playwright)} \\
  --arg chromium "$CHROMIUM" \\
  --arg repo ${q(target.forgeRepo)} \\
  --arg commit ${q(p.commit)} \\
  --arg mirror ${q(mirror)} \\
  --argjson images "$(docker image ls --format '{{.Repository}}:{{.Tag}}' | jq -R . | jq -s .)" \\
  '{schema: 1, built_at: $built_at, node: $node, base_image: $base,
    os: {debian: $debian, kernel: $kernel, guest_agent_oom: $guest_agent_oom,
      guest_agent_oom_policy: $guest_agent_oom_policy, swap_bytes: $swap_bytes, tmp_mount: $tmp_mount},
    tools: {bun: $bun, node: $node_js, git: $git, choom: $choom, docker: $docker, compose: $compose,
      "claude-code": $claude, codex: $codex, opencode: $opencode, uv: $uv,
      graphify: $graphify, "graphify-mcp": $graphify_mcp, "oxc-parser": $oxc_parser,
      interceptor: $interceptor,
      chromium: $chromium},
    target: {repo: $repo, commit: $commit, mirror: $mirror, playwright_pin: $playwright_pin},
    images: $images}' > ${MANIFEST_FILE}

step seal
apt-get clean
rm -rf /var/lib/apt/lists/*
cloud-init clean --logs --seed
truncate -s 0 /etc/machine-id
rm -f /var/lib/dbus/machine-id /etc/ssh/ssh_host_*
fstrim -a
step done
`;
}

export interface Manifest {
  schema: number;
  node: string;
  base_image: string;
  /** guest_agent_oom: the guest agent's OOMScoreAdjust; absent in templates from before it. */
  os: {
    debian: string;
    kernel: string;
    guest_agent_oom?: string;
    guest_agent_oom_policy?: string;
    /** How much swap the worker has, in bytes; absent in templates from before it. */
    swap_bytes?: string;
    /** What systemd says of tmp.mount: "masked" when /tmp is on disk. */
    tmp_mount?: string;
  };
  tools: Record<string, string>;
  /** `playwright_pin` is the version whose browsers were installed and found complete. */
  target: { repo: string; commit: string; mirror: string; playwright_pin: string };
  images: string[];
}

/** Parses the template's manifest; throws, naming the file, on a shape this code does not know. */
export function parseManifest(text: string): Manifest {
  const bad = (why: string) =>
    new Error(`manifest ${MANIFEST_FILE} ${why}; it starts: ${JSON.stringify(text.slice(0, 200))}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`is not JSON (${(e as Error).message})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("is not an object");
  const m = raw as Partial<Manifest>;
  if (m.schema !== 1) throw bad(`has schema ${String(m.schema)}, want 1`);
  if (!m.tools || typeof m.tools !== "object" || Array.isArray(m.tools)) throw bad("has no tools");
  for (const [k, v] of Object.entries(m.tools))
    if (typeof v !== "string") throw bad(`has a non-string value for tool ${k}`);
  if (!m.os || typeof m.os !== "object") throw bad("has no os");
  if (!m.target || typeof m.target.commit !== "string") throw bad("has no target");
  if (typeof m.target.playwright_pin !== "string") throw bad("has no playwright_pin");
  if (!Array.isArray(m.images) || m.images.some((i) => typeof i !== "string"))
    throw bad("has no image list");
  return m as Manifest;
}

/** What a run needs of a template: the target's pins at one commit and the factory's own tools. */
export interface ToolchainWant {
  repo: string;
  pins: Omit<TargetPins, "bunSha256">;
  tools: ToolPins;
}

/**
 * How a template's toolchain differs from what a run needs, each entry with
 * both versions (P2.4). The manifest's values come from running each tool, so
 * an install that silently failed shows here too. Its commit may differ: a
 * template serves every run until the next rebuild, as long as the pins agree.
 */
export function driftProblems(m: Manifest, w: ToolchainWant): string[] {
  const problems: string[] = [];
  if (m.target.repo !== w.repo) problems.push(`target repo is ${m.target.repo}, want ${w.repo}`);
  const pinned: [string, string, string][] = [
    ["bun", m.tools.bun ?? "", w.pins.bun],
    // What the build installed, not a measurement: the browsers carry only a
    // build number, and the build fails unless every one it expects is complete.
    ["playwright", m.target.playwright_pin, w.pins.playwright],
    ["claude-code", m.tools["claude-code"] ?? "", w.tools.claudeCode],
    ["codex", m.tools.codex ?? "", w.tools.codex],
    ["opencode", m.tools.opencode ?? "", w.tools.opencode],
    ["uv", m.tools.uv ?? "", w.tools.uv.version],
    ["graphify", m.tools.graphify ?? "", w.tools.graphify],
    ["oxc-parser", m.tools["oxc-parser"] ?? "", w.tools.oxcParser],
    // The commit it was built from, in full: a short one grows as its repo does.
    ["interceptor", m.tools.interceptor ?? "", w.tools.interceptor.commit],
  ];
  for (const [tool, have, want] of pinned)
    if (have !== want) problems.push(`${tool} is "${have}", want ${want}`);
  // graphify-mcp is the installed mcp package's version: present only when
  // the [mcp] extra imports.
  // choom: every command a worker runs goes through it (workerRun).
  for (const tool of ["node", "git", "choom", "docker", "compose", "graphify-mcp", "chromium"]) {
    if (!m.tools[tool]) problems.push(`${tool} is missing`);
  }
  // A template from before it has none, and is built anew before it runs anything.
  if (m.os?.guest_agent_oom !== GUEST_AGENT_OOM)
    problems.push(
      `the guest agent may be killed when the worker runs out of memory (its OOMScoreAdjust is "${m.os?.guest_agent_oom ?? ""}", want ${GUEST_AGENT_OOM})`,
    );
  if (m.os?.guest_agent_oom_policy !== "continue")
    problems.push(
      `the guest agent stops when a command it runs is killed for memory (its OOMPolicy is "${m.os?.guest_agent_oom_policy ?? ""}", want continue)`,
    );
  const swap = Number(m.os?.swap_bytes ?? 0);
  if (!(swap >= SWAP_GIB * 2 ** 30))
    problems.push(
      `the template's swap file has ${m.os?.swap_bytes ?? "no"} bytes, want ${SWAP_GIB} GiB: a full memory kills what runs`,
    );
  if (m.os?.tmp_mount !== "masked")
    problems.push(`/tmp is in memory (tmp.mount is "${m.os?.tmp_mount ?? ""}", want masked)`);
  const have = new Set(m.images);
  for (const i of w.pins.images) {
    // docker image ls drops Docker Hub's library/ prefix and keeps the rest.
    const local = i.replace(/^docker\.io\/(library\/)?/, "");
    if (have.has(i) || have.has(local)) continue;
    const repo = local.slice(0, local.lastIndexOf(":") + 1);
    const held = m.images.filter((x) => x.startsWith(repo)).join(", ") || "none";
    problems.push(`image ${i} is not pulled, the template holds ${held}`);
  }
  return problems;
}

/** What a fresh template measured against what it was built to hold. */
export function manifestProblems(m: Manifest, p: BuildParams): string[] {
  const problems = driftProblems(m, { repo: p.target.forgeRepo, pins: p.pins, tools: p.tools });
  if (!m.os?.debian) problems.push("os.debian is missing");
  if (!m.os?.kernel) problems.push("os.kernel is missing");
  if (m.node !== p.node) problems.push(`built for node ${m.node}, want ${p.node}`);
  if (m.base_image !== p.baseImage)
    problems.push(`base image is ${m.base_image}, want ${p.baseImage}`);
  if (m.target.commit !== p.commit)
    problems.push(`target commit is ${m.target.commit}, want ${p.commit}`);
  if (m.target.mirror !== mirrorPath(p.target)) problems.push(`mirror is ${m.target.mirror}`);
  return problems;
}

/**
 * First VMID in the range that `taken` does not report as used and that no
 * other caller sharing `claimed` has picked. Proxmox's nextid check reserves
 * nothing, so parallel builds would all get the same id; each id is claimed
 * before the probe awaits, which is what keeps concurrent callers apart. Only
 * the returned id stays claimed, for the caller to release: one kept for a
 * taken id would never be offered again by a process that runs for weeks.
 */
export async function freeVmid(
  range: { start: number; end: number },
  taken: (id: number) => Promise<boolean>,
  claimed: Set<number>,
): Promise<number> {
  for (let id = range.start; id <= range.end; id++) {
    if (claimed.has(id)) continue;
    claimed.add(id);
    let free = false;
    try {
      free = !(await taken(id));
    } finally {
      if (!free) claimed.delete(id);
    }
    if (free) return id;
  }
  throw new Error(`no free VMID in ${range.start}-${range.end}`);
}

export interface PoolVm {
  vmid: number;
  name?: string;
  template?: number;
  tags?: string;
  node?: string;
  pool?: string;
  status?: string;
}

function tags(vm: PoolVm): string[] {
  return (vm.tags ?? "").split(/[;,\s]+/);
}

export function tagged(vm: PoolVm, tag: string): boolean {
  return tags(vm).includes(tag);
}

/** The template's finish time from its BUILT_TAG_PREFIX tag; 0 when it has none (oldest). */
export function builtAt(vm: PoolVm): number {
  for (const t of tags(vm)) {
    if (t.startsWith(BUILT_TAG_PREFIX)) {
      const n = Number(t.slice(BUILT_TAG_PREFIX.length));
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return 0;
}

/** Finished templates in `pool` on `node`, newest first. */
export function nodeTemplates(vms: PoolVm[], node: string, pool: string): PoolVm[] {
  return vms
    .filter(
      (v) => v.pool === pool && v.node === node && v.template === 1 && tagged(v, TEMPLATE_TAG),
    )
    .sort((a, b) => builtAt(b) - builtAt(a) || b.vmid - a.vmid);
}

/**
 * Templates to remove once `keep` is in place: all but `keep` and the newest
 * other one, which stays as the rollback and so a clone that started from it
 * moments ago is not cut off.
 */
export function staleTemplates(vms: PoolVm[], node: string, keep: number, pool: string): number[] {
  return nodeTemplates(vms, node, pool)
    .filter((v) => v.vmid !== keep)
    .slice(1)
    .map((v) => v.vmid)
    .sort((a, b) => a - b);
}

/**
 * Leftover build VMs in `pool` on `node`: anything still tagged as a build
 * (template or not, since the template tag goes on only after a successful
 * conversion), and anything the build named and tagged as a template that
 * never became one.
 */
export function leftoverBuilds(vms: PoolVm[], node: string, pool: string): number[] {
  return vms
    .filter(
      (v) =>
        v.pool === pool &&
        v.node === node &&
        // A clone of a template carries its tags too (a worker before it is
        // re-tagged), so only a VM the build named counts as its leftover.
        (tagged(v, BUILD_TAG) ||
          (tagged(v, TEMPLATE_TAG) &&
            v.template !== 1 &&
            (v.name ?? "").startsWith(BUILD_NAME_PREFIX))),
    )
    .map((v) => v.vmid)
    .sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// The build CLI

/** Splits CLI arguments into flags and nodes; an unknown flag or node is an error. */
export function parseArgs(
  all: string[],
  args: string[],
  allowed: string[],
): { nodes: string[]; flags: Set<string> } {
  const flags = new Set<string>();
  const asked: string[] = [];
  for (const a of args) {
    if (a.startsWith("-")) {
      if (!allowed.includes(a))
        throw new Error(`unknown flag ${a} (allowed: ${allowed.join(", ") || "none"})`);
      flags.add(a);
    } else {
      if (!all.includes(a)) throw new Error(`${a} is not a worker node (${all.join(", ")})`);
      asked.push(a);
    }
  }
  return { nodes: asked.length > 0 ? asked : all, flags };
}
