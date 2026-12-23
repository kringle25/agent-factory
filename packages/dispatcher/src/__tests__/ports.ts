/** Ports for servers that a test starts later, which no other test process on the machine is given. */
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A port can be free when it is probed and taken before the server starts: the tests run in
 * several copies at once (the deliberate breaks do), and each copy probes on its own. So a port
 * is reserved first, with a file that only one process can create and that names it. A process
 * that is gone holds nothing: `bun test` runs no exit handler, so the first port a process asks
 * for clears what the dead left, one process at a time. Below 32768 neither Linux's default range
 * nor macOS's hands ports out by themselves. A pid is only known in its own namespace, so the
 * processes that share the folder must share one too: the copies of a CI job run in its one
 * container. AF_TEST_PORTS_DIR names another folder, for the tests of this file.
 */
const DIR =
  process.env.AF_TEST_PORTS_DIR ?? join(tmpdir(), `af-test-ports-${process.getuid?.() ?? "any"}`);
/** Held while one process sweeps, so that none removes a reservation another just made. */
const SWEEP = join(DIR, ".sweeping");
let swept = false;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether this process now holds the file. One that is taken is never taken over. */
function take(file: string): boolean {
  try {
    writeFileSync(file, String(process.pid), { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

/** Whether a live process holds the file; one still being written holds, a missing one does not. */
function held(file: string): boolean {
  let pid = 0;
  try {
    pid = Number(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  return !pid || alive(pid);
}

/** Removes a reservation that no live process holds. */
function clear(file: string): void {
  if (!held(file)) gone(() => unlinkSync(file));
}

/**
 * Takes the sweep over from a process that died in it. The lock is moved aside first, which only
 * one process can do, and judged there: one that turns out to be live (taken anew in between) is
 * put back, unless yet another has been made, and is not swept by this process.
 */
function takeOver(): boolean {
  if (held(SWEEP)) return false;
  const aside = `${SWEEP}.${process.pid}`;
  try {
    renameSync(SWEEP, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  if (held(aside)) {
    try {
      linkSync(aside, SWEEP);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    unlinkSync(aside);
    return false;
  }
  unlinkSync(aside);
  return take(SWEEP);
}

/** Removes something that another process may have removed first. */
function gone(remove: () => void): void {
  try {
    remove();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/**
 * Clears what the dead left, unless another process is at it. Only a sweep removes another
 * process's file, so with one sweep at a time a file read as dead is still that file when it
 * is removed.
 */
function sweep(): void {
  if (!take(SWEEP) && !takeOver()) return;
  try {
    for (const name of readdirSync(DIR)) if (/^\d+$/.test(name)) clear(join(DIR, name));
  } finally {
    gone(() => unlinkSync(SWEEP));
  }
}

/** Whether nothing listens on the port, on any address or on the loopback the servers use. */
function unused(port: number): boolean {
  for (const hostname of ["0.0.0.0", "127.0.0.1"])
    try {
      Bun.serve({ hostname, port, fetch: () => new Response() }).stop(true);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
      throw e;
    }
  return true;
}

/** Ports from `from` up to, not with, `to`. */
export const freePort = ({ from, to } = { from: 20_000, to: 32_000 }): number => {
  mkdirSync(DIR, { recursive: true });
  if (!swept) {
    swept = true;
    sweep();
  }
  for (let tries = 0; tries < 500; tries++) {
    const port = from + Math.floor(Math.random() * (to - from));
    if (!take(join(DIR, String(port)))) continue;
    if (unused(port)) return port;
    // Held by something that is not a test: give it back, for the next process to try.
    gone(() => unlinkSync(join(DIR, String(port))));
  }
  throw new Error(`no port from ${from} up to ${to} could be reserved in ${DIR}`);
};
