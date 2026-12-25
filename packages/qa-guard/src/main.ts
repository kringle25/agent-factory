/**
 * The guard as a process of its own: what `guard` takes comes in as JSON, the
 * violations go out as JSON. A file can be nested so deep that the parser takes
 * the whole process down, and then this one dies and not the dispatcher.
 */
import { dlopen } from "bun:ffi";
import { guard } from "./index";
import { parseLanguages } from "./languages";

const PR_SET_DUMPABLE = 4;
const PR_GET_DUMPABLE = 3;

/**
 * Linux only: no core dump when the parser takes this process down. The
 * dispatcher's `ulimit -c 0` is not enough: where the kernel pipes cores to a
 * handler (systemd-coredump on Ubuntu, GitHub's runners among them) it ignores
 * that limit, and the dying process waits while its whole address space is
 * read, longer than any time limit here. A process that is not dumpable gets
 * no dump at all. Null when this process is no longer dumpable, or off Linux;
 * otherwise why that could not be done.
 */
export function stopCoreDumps(
  libs = LIBC,
  open: (lib: string) => Prctl = openPrctl,
  platform: string = process.platform,
): string | null {
  if (platform !== "linux") return null;
  const why: string[] = [];
  for (const lib of libs) {
    let opened: Prctl;
    try {
      opened = open(lib);
    } catch (e) {
      why.push(`${lib}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    try {
      const set = opened.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
      const now = opened.symbols.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0);
      return now === 0 ? null : `prctl answered ${set}, and the process is still dumpable (${now})`;
    } finally {
      opened.close();
    }
  }
  return why.join("; ");
}

/** prctl(2) from a C library, and the way to let go of that library. */
export interface Prctl {
  symbols: { prctl: (option: number, a: number, b: number, c: number, d: number) => number };
  close: () => void;
}

const openPrctl = (lib: string): Prctl =>
  dlopen(lib, { prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" } });

/** glibc, then musl; AF_GUARD_LIBC names another, for a host with neither, and for the tests. */
const LIBC = process.env.AF_GUARD_LIBC
  ? [process.env.AF_GUARD_LIBC]
  : ["libc.so.6", `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`];

export async function answer(asked: string): Promise<string> {
  const { changes, limits, target } = JSON.parse(asked);
  if (!target || typeof target !== "object") throw new Error("the guard was asked with no target");
  // The languages decide which files are judged at all. The config reader fills in the default;
  // here a missing list, a string or an unknown name is refused, never taken for one.
  if (target.languages === undefined) throw new Error("target.languages is missing");
  const languages = parseLanguages(target.languages);
  return JSON.stringify(await guard(changes, limits, { ...target, languages }));
}

if (import.meta.main) {
  // A guard that could die slowly is refused at once, as the last line the
  // dispatcher shows, rather than on every change that takes it down.
  const why = stopCoreDumps();
  if (why !== null) {
    console.error(`the guard could not turn its core dumps off: ${why}`);
    process.exit(2);
  }
  await Bun.write(Bun.stdout, await answer(await Bun.stdin.text()));
}
