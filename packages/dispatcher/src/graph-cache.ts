/**
 * The code graph kept for the next run at the same commit. Building it takes a
 * worker 5 to 7 minutes (graphify keeps no cache of TypeScript), and two runs
 * started minutes apart from the same main commit built the same graph twice
 * (2026-12-20). The graph is built before any agent is in the worker, and kept
 * only once its server answers, so what is kept is the worker's own work. It is
 * handed over gzipped (135 MB of JSON came to about a tenth) and kept under its
 * key: the commit and the version of what makes a graph (graph.ts), so a graph
 * of an older graphify or augment step is never served after an upgrade.
 *
 * Neither looking nor keeping ever fails a run: without a usable file the graph
 * is built as before, and each time that happens it is said in the log.
 */
import { copyFile, link, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fetchFile, handOver, type TransferOptions } from "./transfer";
import { GRAPH_IN } from "./upload";

/** What the build said of the graph: how many files it had, what it holds, what it could not read. */
export interface Built {
  files: number;
  nodes: number;
  links: number;
  added: number;
  unread: string[];
}

/** Whether something read back is what a build says, and not anything else that parses. */
const isBuilt = (x: unknown): x is Built => {
  const b = x as Partial<Built> | null;
  const isCount = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  return (
    typeof b === "object" &&
    b !== null &&
    [b.files, b.nodes, b.links, b.added].every(isCount) &&
    Array.isArray(b.unread) &&
    b.unread.every((f) => typeof f === "string")
  );
};

/** Where a graph is gzipped in the worker: root's own, out of reach of what the target's setup started. */
export const GRAPH_GZ = "/run/agent-factory-graph.json.gz";
/** How many graphs stay. */
export const KEPT = 8;
/** A key: the commit, a dot, the version of what makes a graph. */
const KEY = /^[0-9a-f]{40}\.[0-9a-f]{16}$/;
/** A keep left half done this long ago is no keep that goes on. */
const STALE_MS = 6 * 60 * 60_000;

/** Where the graphs are kept:beside the uploads, never in them, which the sweep empties. */
export const graphsDir = (uploads: string): string => join(dirname(uploads), "graphs");

export interface GraphKeep {
  /** The graph of this key, fetched into the worker at GRAPH_GZ, and what was said of it; null when none is usable. */
  cached(key: string): Promise<Built | null>;
  /** Keeps the graph the worker has at GRAPH_GZ under this key. */
  keep(key: string, built: Built): Promise<void>;
  /** Drops the graph of this key: it was fetched, and did not serve. */
  forget(key: string): Promise<void>;
  /** What happened, for the run's log. */
  log(msg: string): void;
}

/** The keep of one run: its transfers, its upload folder, and the folder the graphs stay in. */
export function graphKeep(
  o: TransferOptions & { uploads: string; dir: string; log: (msg: string) => void },
  /** How files go between them; for a test, others. */
  move = { fetch: fetchFile, hand: handOver },
): GraphKeep {
  const file = (key: string) => join(o.dir, `${key}.json.gz`);
  const said = (key: string) => join(o.dir, `${key}.built.json`);
  const runFile = (kind: string) => join(o.uploads, o.run, kind);
  const log = (msg: string) => o.log(`${o.run}: ${msg}`);
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  /** Removes these files; that one cannot be removed fails nothing, and is said. */
  const remove = (files: string[]) =>
    Promise.all(
      files.map((f) =>
        rm(f, { force: true }).catch((e) => log(`${f} could not be removed: ${message(e)}`)),
      ),
    );
  /** The graph of this key and its stats gone, and why. */
  const drop = async (key: string, why: string) => {
    await remove([file(key), said(key)]);
    log(`the kept code graph ${key} ${why}, and is dropped`);
  };
  return {
    log,
    async cached(key) {
      if (!KEY.test(key)) return null;
      let held: unknown;
      try {
        held = await Bun.file(said(key)).json();
      } catch (e) {
        if ((e as { code?: string }).code !== "ENOENT")
          log(
            `the kept code graph ${key} says nothing usable of itself, so it is built: ${(e as Error).message}`,
          );
        return null;
      }
      if (!isBuilt(held)) {
        log(`the kept code graph ${key} says nothing usable of itself, so it is built`);
        return null;
      }
      try {
        // The newest used stay; a prune between this and the fetch then leaves it.
        const now = new Date();
        // The graph first: stats with none are not made new.
        await utimes(file(key), now, now);
        await utimes(said(key), now, now);
        await mkdir(join(o.uploads, o.run), { recursive: true, mode: 0o700 });
        // A second name for the same file: no space taken, and the kept one stays as it is.
        await rm(runFile(GRAPH_IN), { force: true });
        await link(file(key), runFile(GRAPH_IN)).catch((e) =>
          (e as { code?: string }).code === "EXDEV"
            ? copyFile(file(key), runFile(GRAPH_IN))
            : Promise.reject(e),
        );
        try {
          await move.fetch(o, GRAPH_IN, GRAPH_GZ);
        } finally {
          await rm(runFile(GRAPH_IN), { force: true });
        }
        log(`the code graph ${key} was fetched, kept from an earlier run`);
        return held;
      } catch (e) {
        // Its stats were read, so a missing graph is a broken entry, not a cold one.
        log(
          `the kept code graph ${key} could not be fetched, so it is built: ${(e as Error).message}`,
        );
        if ((e as { code?: string }).code === "ENOENT") await drop(key, "has stats and no graph");
        return null;
      }
    },
    async keep(key, built) {
      if (!KEY.test(key)) return;
      // Each keep under names of its own; the graph's file goes in place last, so a stats file
      // there is never one without its graph.
      const tmpGraph = `${file(key)}.${o.run}`;
      const tmpSaid = `${said(key)}.${o.run}`;
      let saidIn = false;
      try {
        await move.hand(o, "graph", GRAPH_GZ);
        await mkdir(o.dir, { recursive: true, mode: 0o700 });
        await rename(runFile("graph"), tmpGraph);
        await Bun.write(tmpSaid, JSON.stringify(built));
        await rename(tmpSaid, said(key));
        saidIn = true;
        await rename(tmpGraph, file(key));
        log(`the code graph ${key} was kept for the next run`);
      } catch (e) {
        log(`the code graph ${key} could not be kept for the next run: ${message(e)}`);
        // Stats in place for a graph that did not follow say what is not there: the entry goes.
        if (saidIn) await drop(key, "has stats this run put in, and not its graph");
      } finally {
        await remove([tmpGraph, tmpSaid, runFile("graph")]);
      }
      await prune(o.dir).catch((e) =>
        log(`the kept code graphs could not be pruned: ${(e as Error).message}`),
      );
    },
    async forget(key) {
      if (!KEY.test(key)) return;
      await drop(key, "did not serve");
    },
  };
}

/** Leaves the KEPT graphs last kept or used, and nothing that a keep left half done. */
async function prune(dir: string): Promise<void> {
  const names = await readdir(dir);
  const at = async (f: string) => (await stat(join(dir, f)).catch(() => null))?.mtimeMs ?? null;
  const graphs = names.filter((f) => f.endsWith(".json.gz"));
  const dated = (await Promise.all(graphs.map(async (f) => ({ f, at: await at(f) })))).filter(
    (d): d is { f: string; at: number } => d.at !== null,
  );
  dated.sort((a, b) => b.at - a.at);
  const gone = dated.slice(KEPT).map(({ f }) => f.slice(0, -".json.gz".length));
  const kept = new Set(dated.slice(0, KEPT).map(({ f }) => f.slice(0, -".json.gz".length)));
  const orphans: string[] = [];
  // Stats with no graph and half-done keeps, from long enough ago: one keep that goes on now
  // has its stats in place a moment before its graph.
  const isOld = async (f: string) => ((await at(f)) ?? Date.now()) < Date.now() - STALE_MS;
  for (const f of names) {
    const isStray =
      (f.endsWith(".built.json") && !kept.has(f.slice(0, -".built.json".length))) ||
      /\.(json\.gz|built\.json)\.[\w-]+$/.test(f);
    if (isStray && (await isOld(f))) orphans.push(f);
  }
  await Promise.all(
    [...gone.flatMap((k) => [`${k}.json.gz`, `${k}.built.json`]), ...orphans].map((f) =>
      rm(join(dir, f), { force: true }),
    ),
  );
}
