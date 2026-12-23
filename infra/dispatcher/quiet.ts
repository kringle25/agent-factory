/**
 * Keeps the dispatcher's runs away while something else works in workers on its
 * host: the live proofs (prove-all.ts) and the plays of the benchmark
 * (play.ts). Both take one lock, so they also never meet each other.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  acquireLock,
  LockTaken,
  waitingFile,
} from "../../packages/dispatcher/src/proxmox/template-build";
import { MIGRATIONS, openDb, type Store } from "../../packages/dispatcher/src/store";
import { log } from "../cli";

/** Takes the lock of the proofs' folder; throws when another has it. */
export const onlyOne = (dir: string): Promise<() => void> =>
  acquireLock(join(dir, "lock"), "other live proofs or a play of the benchmark are");

/** Until it answers null; returns what it was still waiting for after `forMs`, or when it is to stop. */
async function wait(
  forMs: number,
  everyMs: number,
  why: () => Promise<string | null>,
  stopping?: AbortSignal,
): Promise<string | null> {
  const until = Date.now() + forMs;
  let last = "";
  while (true) {
    const now = await why();
    if (now === null) return null;
    if (now !== last) log(`waiting: ${now}`);
    last = now;
    if (Date.now() >= until || stopping?.aborted) return now;
    await Bun.sleep(everyMs);
  }
}

/** As `onlyOne`, but waits that long for who has it, and says so after each try. */
export async function myTurn(
  dir: string,
  forMs: number,
  everyMs: number,
  stopping?: AbortSignal,
  stillWaiting: () => Promise<void> = async () => {},
): Promise<() => void> {
  let free: (() => void) | undefined;
  const take = async () => {
    try {
      free = await onlyOne(dir);
      return null;
    } catch (e) {
      if (!(e instanceof LockTaken)) throw e;
      await stillWaiting();
      return e.message;
    }
  };
  const why = await wait(forMs, everyMs, take, stopping);
  if (!free) throw new Error(why ?? "the lock was not given");
  return free;
}

/** The template lock and the file that asks for a rebuild (workers.template). */
export type TemplateFiles = { lockFile: string; rebuildFile: string };

/** Whether a process of this pid lives; one that is not ours to signal lives too. */
function lives(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/**
 * Null when no template build goes on, waits or is wanted. A waiting or wanted one
 * goes first: a proof that took the gap would keep its build waiting. A waiting file
 * whose build has died (killed before it could take the file away) holds nothing back.
 */
async function templateBusy({ lockFile, rebuildFile }: TemplateFiles): Promise<string | null> {
  if (await Bun.file(rebuildFile).exists()) return "a template rebuild is wanted";
  const waiting = await Bun.file(waitingFile(lockFile))
    .text()
    .catch(() => "");
  const pid = Number(waiting.trim());
  if (Number.isInteger(pid) && pid > 0 && lives(pid)) {
    return `a template build waits for the lock (pid ${pid})`;
  }
  try {
    (await acquireLock(lockFile))();
    return null;
  } catch (e) {
    if (!(e instanceof LockTaken)) throw e;
    return e.message;
  }
}

/** Waits until no template build goes on or is wanted; says why it still waits. */
export const buildFirst = (
  template: TemplateFiles,
  forMs: number,
  everyMs: number,
  stopping?: AbortSignal,
): Promise<string | null> => wait(forMs, everyMs, () => templateBusy(template), stopping);

/** Waits until no run, no check of merged work, no proposal and no template build is going on or wanted; says which one still is. */
export const quiet = (
  store: Store,
  template: TemplateFiles,
  forMs: number,
  everyMs: number,
  stopping?: AbortSignal,
): Promise<string | null> => {
  const busy = async () => {
    const now = Date.now();
    const going = store
      .overview(now)
      .jobs.filter((j) => j.run !== null || (j.lease_until ?? 0) > now);
    const tickets = [...going.map((j) => j.ticket), ...store.aside()];
    if (tickets.length > 0) return `${tickets.join(", ")} is being worked on`;
    return templateBusy(template);
  };
  return wait(forMs, everyMs, busy, stopping);
};

/**
 * The dispatcher's state file, for one that is not the live release. Opened by
 * a newer version it would get that one's schema, and the live one would refuse
 * it from then on.
 */
export function openLive(file: string): Database {
  // Not read only: without a process that has it open, sqlite could not read its log then.
  const db = new Database(file, { readwrite: true, create: false });
  let have: number;
  try {
    have = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
  if (have !== MIGRATIONS.length)
    throw new Error(
      `the live state file has schema ${have}, and this commit ${MIGRATIONS.length}: take one with the schema of the live release`,
    );
  return openDb(file);
}
