/**
 * A run's work and its transcript on their way out of the worker (architecture
 * section 4, step 12). The work goes into the dispatcher's mirror. The
 * transcript can hold the agent's credential in the VM, so here it is kept only
 * without any secret.
 */
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CALLS_DIR } from "./agent-call";
import { type Recording, recordingFile } from "./evidence";
import { AS_COMMITTER } from "./hooks";
import { takeWork } from "./mirror";
import { workerRun } from "./proxmox/workers";
import { redact } from "./secrets";
import { handOver, type TransferOptions } from "./transfer";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PACK_MS = 10 * MIN;
/** Root's, like the transcript: root reads it to send it, and the agent could make it a link. */
const BUNDLE_FILE = "/var/lib/agent-factory/bundle";
const TRANSCRIPT_FILE = "/var/lib/agent-factory/transcript";
const RECORDINGS_FILE = "/var/lib/agent-factory/all-recordings";
/** Of each file of a call. Its end says how it went. */
const PART_BYTES = 4 * 1024 * 1024;

/** Arguments: a file, and the command that prints what goes into it. */
const INTO = `umask 077
file=$1
shift
"$@" > "$file"`;
/**
 * Every call in the order they began: what it was told, what it printed, and on
 * which stream. One that never started lacks some of that. A cut part begins
 * with a whole line, for half a secret is one that nothing would find.
 */
const TRANSCRIPT = `set -euo pipefail
umask 077
mkdir -p "$2"
cd "$2"
ls -tr | while IFS= read -r call; do
  for part in task out err; do
    [ -e "$call/$part" ] || continue
    size=$(($(wc -c < "$call/$part")))
    printf '\\n===== %s: %s, %s bytes' "$call" "$part" "$size"
    if [ "$size" -le "$3" ]; then
      printf ' =====\\n'
      cat "$call/$part"
    else
      printf ', the lines in the last %s of them =====\\n' "$3"
      tail -c "$3" "$call/$part" | sed 1d
    fi
  done
done > "$1"
[ -s "$1" ] || echo "No agent was called." > "$1"`;

export interface HandbackOptions extends TransferOptions {
  mirror: string;
  uploads: string;
  branch: string;
  base: string;
  commit: string;
}

/**
 * Brings the commit into the mirror. It has to be this one, right on the base.
 * A run does this more than once (the guard looks at each try), and the upload
 * takes one bundle at a time: one that an earlier time left, whose taking
 * failed or whose dispatcher stopped, goes first.
 */
export async function bringWork(o: HandbackOptions): Promise<void> {
  const here = join(o.uploads, o.run, "bundle");
  await rm(here, { force: true });
  const bundle = ["git", "-C", "/workspace", "bundle", "create", "--quiet", "-"];
  // As the worker's user, whose repo it is.
  const pack = [...AS_COMMITTER, ...bundle, `refs/heads/${o.branch}`, `^${o.base}`];
  await workerRun(o.pve, o.worker, ["bash", "-c", INTO, "-", BUNDLE_FILE, ...pack], PACK_MS);
  await handOver(o, "bundle", BUNDLE_FILE);
  await takeWork(o.mirror, o.run, { ...o, file: here });
}

/**
 * Brings what browsers recorded, into files named by their hashes beside the
 * run's other uploads. They come as one file and are cut apart by the sizes
 * known here, so nothing that the worker sent says where anything goes.
 */
export async function bringRecordings(
  o: TransferOptions & { uploads: string },
  list: readonly Recording[],
): Promise<void> {
  const each = [...new Map(list.map((r) => [r.sha256, r])).values()];
  if (each.length === 0) return;
  const pack = ["cat", "--", ...each.map(recordingFile)];
  await workerRun(o.pve, o.worker, ["bash", "-c", INTO, "-", RECORDINGS_FILE, ...pack], PACK_MS);
  await handOver(o, "recordings", RECORDINGS_FILE);
  const all = Bun.file(join(o.uploads, o.run, "recordings"));
  let at = 0;
  for (const r of each) {
    const bytes = await all.slice(at, at + r.bytes).bytes();
    at += r.bytes;
    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== r.sha256)
      throw new Error(`the recording ${r.sha256} did not arrive as it was kept in the worker`);
    await Bun.write(recordingHere(o.uploads, o.run, r.sha256), bytes);
  }
  await all.delete();
}

/** Where the dispatcher has it, until the run has ended. */
export const recordingHere = (uploads: string, run: string, sha256: string): string =>
  join(uploads, run, `${sha256}.webm`);

/** Where transcripts stay, and for how long. */
export interface TranscriptsConfig {
  dir: string;
  keepDays: number;
}

/** Reads `dispatcher.transcripts` from config/factory.yaml; throws naming the bad key. */
export function parseTranscriptsConfig(raw: unknown): TranscriptsConfig {
  const { dir, keep_days } = (raw ?? {}) as Record<string, unknown>;
  if (typeof dir !== "string" || !/^\/[\w./-]+$/.test(dir) || dir.split("/").includes(".."))
    throw new Error("dispatcher.transcripts.dir must be an absolute path");
  if (!Number.isInteger(keep_days) || (keep_days as number) < 1 || (keep_days as number) > 365)
    throw new Error("dispatcher.transcripts.keep_days must be a whole number from 1 to 365");
  return { dir, keepDays: keep_days as number };
}

const SUFFIX = ".txt.gz";

/** Brings all that the run's agents were told and printed. */
export async function bringTranscript(
  o: TransferOptions & { uploads: string },
  dir: string,
): Promise<string> {
  const args = [TRANSCRIPT_FILE, CALLS_DIR, String(PART_BYTES)];
  await workerRun(o.pve, o.worker, ["bash", "-c", TRANSCRIPT, "-", ...args], PACK_MS);
  await handOver(o, "transcript", TRANSCRIPT_FILE);
  const raw = join(o.uploads, o.run, "transcript");
  const clean = redact(await Bun.file(raw).text());
  // It has the credential in it until now.
  await rm(raw);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${o.run}${SUFFIX}`);
  // Not Bun.write, which takes a mode and does nothing with it (1.4.5 and 1.5.0).
  await writeFile(`${file}.part`, Bun.gzipSync(new TextEncoder().encode(clean)), { mode: 0o600 });
  await rename(`${file}.part`, file);
  return file;
}

export async function dropOldTranscripts(
  { dir, keepDays }: TranscriptsConfig,
  now: number,
): Promise<void> {
  const before = now - keepDays * DAY;
  for (const name of await readdir(dir)) {
    if (!name.endsWith(SUFFIX) && !name.endsWith(`${SUFFIX}.part`)) continue;
    const is = await stat(join(dir, name)).catch((e) => {
      // Another run that ends now renames its own, or drops the same ones.
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (is && is.mtimeMs < before) await rm(join(dir, name), { force: true });
  }
}
