/**
 * What an agent's commit changes, and what the diff guard says of it (P4.1).
 * It asks git for the files themselves and not for a diff, so there is no
 * diff text to misread: no renames, no quoted names, no "binary files differ".
 */
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import type {
  Change,
  FileState,
  TargetRules,
  TicketLimits,
  Violation,
} from "@agent-factory/qa-guard";
import { holdsSecret, redact } from "./secrets";

/**
 * Larger files are not read, and the guard refuses what was not read. A target
 * may have big ones that are made from its code and change along with it:
 * One target's generated description of its API had 7 million bytes (2026-12-16).
 */
export const MAX_BYTES = 20_000_000;
const MAX_TOTAL = 100_000_000;
const TIMEOUT_MS = 60_000;

/** Git in a repository of the dispatcher's own, without any login. */
export async function git(
  dir: string,
  args: string[],
  input = "",
  timeoutMs = TIMEOUT_MS,
): Promise<Uint8Array> {
  const p = Bun.spawn(["git", "--git-dir", dir, ...args], {
    env: {
      PATH: process.env.PATH,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      // A bundle can bring refs that make git answer for other objects.
      GIT_NO_REPLACE_OBJECTS: "1",
    },
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [out, err] = await Promise.all([new Response(p.stdout).bytes(), p.stderr.text()]);
  const code = await p.exited;
  if (code !== 0) {
    const said = `git ${args[0]}: ${redact(err).trim().slice(0, 300)}`;
    // Ended by a signal, a time limit among them, is no answer of git's.
    throw new GitFailed(said, p.signalCode ? null : code);
  }
  return out;
}

/** What git ended with; null when a signal ended it. */
export class GitFailed extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

const textOf = (bytes: Uint8Array): string | null => {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The chunks an image may carry: its pixels and how to show them. No text, nothing private. */
const IMAGE_CHUNKS = new Set([
  ...["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "pHYs"],
  // A screenshot taken on a Mac carries an eXIf chunk of a few dozen bytes.
  ...["bKGD", "hIST", "tIME", "eXIf"],
]);
/** What a chunk beside the pixels may hold: a colour profile or a screenshot's EXIF is far less. */
const SIDE_CHUNK_BYTES = 4096;
const PIXEL_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Uint8Array): number => {
  let c = ~0;
  for (const x of b) c = (CRC_TABLE[(c ^ x) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
};
/** Bits a pixel has, by PNG colour type, for each bit of depth. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * A PNG and nothing else: its signature, then chunks each with a CRC that holds,
 * of the kinds an image has (no text and no private ones), IHDR first and IEND
 * last, those beside the pixels small; not interlaced; and its pixel data
 * inflates to exactly what its width, height and depth make. So nothing rides in
 * it but pixels and a little colour data: a file that only looks like one at its
 * edges is not taken for an image (a guide capture is let through the guard on
 * this alone). The pixels themselves can hold anything, as any image's can.
 */
export const isPng = (b: Uint8Array): boolean => {
  if (b.length < 8 + 25 + 12 || !PNG.every((x, i) => b[i] === x)) return false;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const idat: Uint8Array[] = [];
  let header: { w: number; h: number; depth: number; type: number } | null = null;
  let at = 8;
  for (;;) {
    if (at + 12 > b.length) return false;
    const size = v.getUint32(at);
    if (at + 12 + size > b.length) return false;
    const type = String.fromCharCode(...b.subarray(at + 4, at + 8));
    const data = b.subarray(at + 8, at + 8 + size);
    if (crc32(b.subarray(at + 4, at + 8 + size)) !== v.getUint32(at + 8 + size)) return false;
    if (!IMAGE_CHUNKS.has(type) || (header === null) !== (type === "IHDR")) return false;
    if (!PIXEL_CHUNKS.has(type) && size > SIDE_CHUNK_BYTES) return false;
    if (type === "IHDR") {
      const h = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (size !== 13 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return false;
      header = { w: h.getUint32(0), h: h.getUint32(4), depth: data[8] ?? 0, type: data[9] ?? 0 };
    }
    if (type === "IDAT") idat.push(data);
    at += 12 + size;
    if (type === "IEND") break;
  }
  if (at !== b.length || !header || header.w === 0 || header.h === 0) return false;
  const channels = CHANNELS[header.type];
  if (channels === undefined || ![1, 2, 4, 8, 16].includes(header.depth)) return false;
  const row = 1 + Math.ceil((header.w * channels * header.depth) / 8);
  const want = row * header.h;
  // A screenshot is far below this; a bomb of a header is not inflated.
  if (want > 256 * 1024 * 1024) return false;
  try {
    const all = Buffer.concat(idat);
    return inflateSync(all, { maxOutputLength: want + 1 }).length === want;
  } catch {
    return false;
  }
};

/** What git ends with zero bytes, as a list. */
const listOf = (bytes: Uint8Array): string[] => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.split("\0").slice(0, -1);
  } catch {
    throw new Error("a path in the repository is no text");
  }
};

/** Every path of a commit. Throws when one is there twice: a checkout takes one of the two. */
export async function pathsOf(gitDir: string, commit: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const args = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit];
  const twice = (path: string) => new Error(`${commit} has ${JSON.stringify(path)} twice`);
  for (const path of listOf(await git(gitDir, args))) {
    if (seen.has(path)) throw twice(path);
    seen.add(path);
  }
  // A file with the name of a folder is checked out in the place of all in it.
  for (const path of seen)
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1))
      if (seen.has(path.slice(0, at))) throw twice(path.slice(0, at));
  return seen;
}

/** What an import can call a file: its path without the ending, or without `/index`. */
const importName = (path: string): string | undefined =>
  /^(.+?)(?:\/index)?\.(?:[cm]?[jt]sx?|json)$/.exec(path)?.[1];

/** The files in both commits that the same import could mean as a new one. */
function twinsOf(before: Set<string>, after: Set<string>): (path: string) => string[] {
  const known = new Map<string, string[]>();
  for (const path of before) {
    const name = after.has(path) && importName(path);
    if (name) known.set(name, [...(known.get(name) ?? []), path]);
  }
  return (path) => known.get(importName(path) ?? "") ?? [];
}

class TooLarge extends Error {}

/** The contents of these blobs by id; null for one that is too large. */
async function readBlobs(gitDir: string, ids: string[]): Promise<Map<string, Uint8Array | null>> {
  const blobs = new Map<string, Uint8Array | null>();
  const ask = (how: string, of: string[]) =>
    git(gitDir, ["cat-file", how], of.map((id) => `${id}\n`).join(""));
  const sizeOf = (id: string, said: string): number => {
    const size = new RegExp(`^${id} blob (\\d+)$`).exec(said)?.[1];
    if (!size) throw new Error(`git cat-file said ${JSON.stringify(said)}`);
    return Number(size);
  };
  const said = new TextDecoder().decode(await ask("--batch-check", ids)).split("\n");
  const sizes = ids.map((id, i) => sizeOf(id, said[i] ?? ""));
  const wanted = ids.filter((_, i) => (sizes[i] as number) <= MAX_BYTES);
  const total = sizes.reduce((sum, size) => sum + (size <= MAX_BYTES ? size : 0), 0);
  if (total > MAX_TOTAL) throw new TooLarge(`the files that differ have over ${MAX_TOTAL} bytes`);
  for (const id of ids) blobs.set(id, null);

  const out = await ask("--batch", wanted);
  let at = 0;
  for (const id of wanted) {
    const start = out.indexOf(10, at) + 1;
    const size = sizeOf(id, new TextDecoder().decode(out.subarray(at, start - 1)));
    blobs.set(id, out.subarray(start, start + size));
    at = start + size + 1;
  }
  return blobs;
}

type Both = [string, string];
/** The paths that differ between two commits, with the mode and the id of each before and after. */
async function pathsBetween(
  gitDir: string,
  base: string,
  head: string,
): Promise<{ path: string; modes: Both; ids: Both }[]> {
  const options = ["-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none"];
  // `:old-mode new-mode old-id new-id status`, then the path.
  const said = listOf(await git(gitDir, ["diff-tree", ...options, base, head]));
  const files: { path: string; modes: Both; ids: Both }[] = [];
  for (let i = 0; i < said.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) [A-Z]$/.exec(said[i] as string);
    if (!m) throw new Error(`git diff-tree said ${JSON.stringify(said[i])}`);
    const [, m1, m2, id1, id2] = m as unknown as [string, string, string, string, string];
    files.push({ path: said[i + 1] as string, modes: [m1, m2], ids: [id1, id2] });
  }
  return files;
}
/** Another repository's commit (160000) is not in this one. */
const isBlob = (mode: string) => mode !== "000000" && mode !== "160000";

const needCommits = (...commits: string[]): void => {
  for (const c of commits)
    if (!/^[0-9a-f]{40}$/.test(c)) throw new Error(`${JSON.stringify(c)} is not a full commit id`);
};

/** Throws unless `head` is one commit right on top of `base`. */
export async function mustBeOneOn(gitDir: string, base: string, head: string): Promise<void> {
  needCommits(base, head);
  const line = await git(gitDir, ["rev-list", "--parents", "-n", "1", head]);
  if (new TextDecoder().decode(line).trim() !== `${head} ${base}`)
    throw new Error(`${head} is not one commit on top of ${base}`);
}

/** The commit is not in this repository, or there is no repository. */
export class CommitGone extends Error {}

/** The id of all the files of a commit: two commits with the same one hold the same. Throws CommitGone. */
export async function treeOf(gitDir: string, commit: string): Promise<string> {
  needCommits(commit);
  const out = await git(gitDir, ["rev-parse", "--verify", `${commit}^{tree}`]).catch((e: Error) => {
    const isGone = /Needed a single revision|not a git repository/.test(e.message);
    throw isGone ? new CommitGone(e.message) : e;
  });
  return new TextDecoder().decode(out).trim();
}

/** The files that differ between two commits, those that are gone among them; a move is both. */
export async function changedIn(gitDir: string, from: string, to: string): Promise<string[]> {
  needCommits(from, to);
  return listOf(
    await git(gitDir, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to]),
  );
}

/** The last commit that both have. */
export async function forkIn(gitDir: string, one: string, other: string): Promise<string> {
  needCommits(one, other);
  const said = await git(gitDir, ["merge-base", one, other]).catch((e: Error) => {
    // git says nothing when there is no such commit, and something when it could not look.
    if (!isSilent(e, "merge-base")) throw e;
    throw new Error(`${one} and ${other} have no commit in common`, { cause: e });
  });
  const fork = new TextDecoder().decode(said).trim();
  needCommits(fork);
  return fork;
}
/** A git command that answered no without a word, as merge-base does for "no" and for "none". */
export const isSilent = (e: Error, command: string): boolean =>
  e instanceof GitFailed && e.code === 1 && e.message === `git ${command}: `;

/**
 * Where the factory's own commits on a pull request begin: the newest commit
 * from `base` down to `fork`, along first parents, that the factory did not
 * both write and commit, or `fork` when it made every one. A person's amend
 * or fixup keeps the factory as the author, so the committer counts too. A
 * merge the factory made, as when the forge brings the protected branch in,
 * is walked past: what it brought is kept by judging from `fork` as well.
 */
export async function ownSince(
  gitDir: string,
  fork: string,
  base: string,
  factory: string,
): Promise<string> {
  needCommits(fork, base);
  const format = "--format=%H%x00%ae%x00%ce";
  const args = ["log", "--first-parent", format, `${fork}..${base}`];
  const lines = new TextDecoder()
    .decode(await git(gitDir, args))
    .split("\n")
    .filter(Boolean);
  const isFactory = (email: string) => email.toLowerCase() === factory.toLowerCase();
  for (const line of lines) {
    const [id = "", author = "", committer = ""] = line.split("\0");
    needCommits(id);
    if (!isFactory(author) || !isFactory(committer)) return id;
  }
  return fork;
}

/** The files that differ between two commits of a repository, with both contents; of these paths only, when given. */
export async function readChanges(
  gitDir: string,
  base: string,
  head: string,
  only?: ReadonlySet<string>,
): Promise<Change[]> {
  needCommits(base, head);
  const twins = twinsOf(await pathsOf(gitDir, base), await pathsOf(gitDir, head));
  const files = (await pathsBetween(gitDir, base, head)).filter((f) => !only || only.has(f.path));
  const ids = files.flatMap((f) => f.ids.filter((_, i) => isBlob(f.modes[i] as string)));
  const blobs = await readBlobs(gitDir, [...new Set(ids)]);
  const state = (mode: string, id: string): FileState | null => {
    const bytes = blobs.get(id);
    if (mode === "000000") return null;
    const text = bytes ? textOf(bytes) : null;
    return { mode, text, ...(bytes && text === null && isPng(bytes) ? { image: true } : {}) };
  };
  return files.map(({ path, modes, ids: [id1, id2] }) => {
    const [before, after] = [state(modes[0], id1), state(modes[1], id2)];
    const hidden = before ? [] : twins(path);
    return { path, before, after, ...(hidden.length > 0 ? { twins: hidden } : {}) };
  });
}

/**
 * What in a commit has a secret of this process, or cannot be searched for one.
 * Only a process that gave the agent its credential knows that, so this goes
 * before the hand-back ends. An agent can write one in a way that nothing here
 * finds: this keeps out what is copied, not what is hidden with care.
 */
export async function secretsIn(
  gitDir: string,
  base: string,
  head: string,
): Promise<{ held: string[]; unread: string[] }> {
  needCommits(base, head);
  const files = (await pathsBetween(gitDir, base, head)).filter((f) => f.modes[1] !== "000000");
  const ids = files.filter((f) => isBlob(f.modes[1])).map((f) => f.ids[1]);
  const unread: string[] = [];
  const blobs = await readBlobs(gitDir, [...new Set(ids)]).catch((e: unknown) => {
    if (!(e instanceof TooLarge)) throw e;
    unread.push(`${e.message}, too much to be searched for a secret`);
    return null;
  });
  // Byte by byte, so that a secret is found in what is no text as well.
  const isIn = (bytes: Uint8Array) => holdsSecret(Buffer.from(bytes).toString("latin1"));
  const commit = await git(gitDir, ["cat-file", "commit", head]);
  const held = isIn(commit) ? ["the commit's message holds a secret"] : [];
  for (const { path, ids } of files) {
    const bytes = blobs?.get(ids[1]);
    // The name itself is not told: in another form it would still be the secret.
    if (holdsSecret(path)) held.push("the name of a file holds a secret");
    else if (!blobs) continue;
    else if (!bytes)
      unread.push(`${path}: cannot be searched for a secret, or is too large for it`);
    else if (isIn(bytes)) held.push(`${path}: holds a secret`);
  }
  return { held, unread };
}

const GUARD = fileURLToPath(import.meta.resolve("@agent-factory/qa-guard/main"));
/** How the guard ends when it cannot turn its core dumps off (qa-guard/src/main.ts). */
const GUARD_NO_CORE_OFF = 2;
const NO_CORE_OFF = "the guard could not turn its core dumps off: ";

/** The guard cannot run safely on this host: a person has to put it right, not an agent. */
export class GuardHostFault extends Error {}

/**
 * The test files of a commit on the factory's own pull request, as they differ
 * from `since`, where it forked from the protected branch: what an earlier run
 * on it wrote is its own to change, and only what the branch has is kept
 * (two follow-ups stopped on that, 2026-12-20). One that is now as it is there is no
 * change at all. Any other file stays as the commit changes it.
 */
async function testsSince(
  gitDir: string,
  { since, head }: { since: string; head: string },
  changes: Change[],
  testFiles: readonly string[],
): Promise<Change[]> {
  const globs = testFiles.map((g) => new Bun.Glob(g));
  const tests = new Set(changes.map((c) => c.path).filter((p) => globs.some((g) => g.match(p))));
  if (tests.size === 0) return changes;
  // Any other commit would let a test go that the branch keeps.
  needCommits(since);
  await git(gitDir, ["merge-base", "--is-ancestor", since, head]).catch((e: Error) => {
    if (!isSilent(e, "merge-base")) throw e;
    throw new Error(`${since} is not below ${head}`, { cause: e });
  });
  const there = new Map((await readChanges(gitDir, since, head, tests)).map((c) => [c.path, c]));
  return changes.flatMap((c) => {
    if (!tests.has(c.path)) return [c];
    const own = there.get(c.path);
    // What this commit's own look found to shadow a file stays: a shadow shows in no diff.
    if (own) return [{ ...own, ...(c.twins ? { twins: c.twins } : {}) }];
    return [];
  });
}

/**
 * Everything that keeps `head` from being pushed. It has to be one commit right
 * on top of `base`: what an earlier one adds and a later one takes out again is
 * pushed as well, and no comparison of the two ends shows it.
 */
export async function checkCommit(
  gitDir: string,
  { base, head, since }: { base: string; head: string; since?: string | readonly string[] },
  limits: TicketLimits,
  target: TargetRules,
  timeoutMs = TIMEOUT_MS,
): Promise<Violation[]> {
  await mustBeOneOn(gitDir, base, head);
  const read = await readChanges(gitDir, base, head);
  if (read.length === 0) throw new Error(`${head} changes nothing`);
  const from = [...new Set([since ?? base].flat())];
  if (from.length === 1 && from[0] === base) return guardOf(read, limits, target, timeoutMs);
  // Tests are judged from each, and what any of them refuses is refused. From `base`, as
  // the commit itself has them.
  const found = new Map<string, Violation>();
  for (const s of from) {
    const changes =
      s === base ? read : await testsSince(gitDir, { since: s, head }, read, target.testFiles);
    for (const v of await guardOf(changes, limits, target, timeoutMs))
      found.set(JSON.stringify([v.rule, v.path, v.line ?? null, v.what]), v);
  }
  return [...found.values()];
}

/** What the guard says of these changes, in a process of its own. */
async function guardOf(
  changes: Change[],
  limits: TicketLimits,
  target: TargetRules,
  timeoutMs: number,
): Promise<Violation[]> {
  const asked = JSON.stringify({ changes, limits, target });
  const { out, code, last } = await runGuard([], asked, timeoutMs);
  if (code === 0) return JSON.parse(out) as Violation[];
  // A change that the guard cannot get through is refused like any other.
  const why = last.slice(0, 200);
  return [{ rule: "unreadable", path: "", what: `the guard ended with ${code}: ${why}` }];
}

/**
 * Whether the guard can run safely on this host, asked once as the dispatcher
 * starts: otherwise every ticket would be worked, then given to a person.
 * Throws GuardHostFault when it cannot.
 */
export async function checkGuard(timeoutMs = 60_000): Promise<void> {
  const { code, last } = await runGuard(["--check"], "", timeoutMs);
  if (code !== 0) throw new Error(`the guard does not start: it ended with ${code}: ${last}`);
}

/** The guard in a process of its own; a host it cannot run safely on throws GuardHostFault. */
async function runGuard(
  args: string[],
  stdin: string,
  timeoutMs: number,
): Promise<{ out: string; code: number; last: string }> {
  // Without a core file when it dies: that is gigabytes, for any agent's change that does it.
  const noCore = ["sh", "-c", 'ulimit -c 0 && exec "$@"', "sh"];
  // The C library the guard turns core dumps off through, where the host has neither default.
  const libc = process.env.AF_GUARD_LIBC;
  const p = Bun.spawn([...noCore, process.execPath, GUARD, ...args], {
    env: { PATH: process.env.PATH, ...(libc ? { AF_GUARD_LIBC: libc } : {}) },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [out, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
  const last = redact(err).trim().split("\n").at(-1) ?? "";
  // The host's fault, not the change's: no agent can fix it, so it is not refused as one.
  if (code === GUARD_NO_CORE_OFF && last.startsWith(NO_CORE_OFF)) throw new GuardHostFault(last);
  return { out, code, last };
}
