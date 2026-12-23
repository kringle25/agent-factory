import { beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Built, GRAPH_GZ, graphKeep, KEPT } from "../graph-cache";
import type { PveClient } from "../proxmox/api";
import { GRAPH_IN } from "../upload";

const BUILT: Built = { files: 10, nodes: 100, links: 200, added: 3, unread: [] };
const commit = (n: number) => `${n.toString(16).padStart(40, "a")}.${"0".repeat(16)}`;

let root: string;
let uploads: string;
let dir: string;
let logs: string[];
let fetched: { kind: string; to: string; held: string }[];
let handed: { kind: string; file: string }[];
let run: string;

const keepOf = (over: Partial<{ fetch: unknown; hand: unknown }> = {}) =>
  graphKeep(
    {
      ...{ pve: {} as PveClient, worker: { node: "n", vmid: 9200, name: "w" }, run },
      ...{
        tokens: { mint: () => "t" },
        tokenMinutes: 5,
        uploads,
        dir,
        log: (m: string) => logs.push(m),
      },
    },
    {
      // What the worker would have fetched: the file the dispatcher put there for it.
      fetch: async (_o, kind, to) => {
        fetched.push({ kind, to, held: readFileSync(join(uploads, run, kind), "utf8") });
      },
      // What the worker would have handed over: it lands in the run's folder.
      hand: async (_o, kind, file) => {
        handed.push({ kind, file });
        mkdirSync(join(uploads, run), { recursive: true });
        writeFileSync(join(uploads, run, kind), `graph of ${run}`);
      },
      ...over,
    } as Parameters<typeof graphKeep>[1],
  );

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "graph-cache-"));
  uploads = join(root, "uploads");
  dir = join(root, "graphs");
  logs = [];
  fetched = [];
  handed = [];
  run = "eng-1-1-1";
});

describe("the code graph kept for the next run", () => {
  test("none is kept at first; a built one is kept by its commit, whole", async () => {
    const keep = keepOf();
    expect(await keep.cached(commit(1))).toBeNull();
    expect(fetched).toEqual([]);
    await keep.keep(commit(1), BUILT);
    expect(handed).toEqual([{ kind: "graph", file: GRAPH_GZ }]);
    expect(readFileSync(join(dir, `${commit(1)}.json.gz`), "utf8")).toBe("graph of eng-1-1-1");
    expect(JSON.parse(readFileSync(join(dir, `${commit(1)}.built.json`), "utf8"))).toEqual(BUILT);
    // Nothing of it is left in the run's folder.
    expect(existsSync(join(uploads, run, "graph"))).toBe(false);
  });

  test("a later run at the same commit fetches it, and what the build said of it", async () => {
    await keepOf().keep(commit(1), BUILT);
    run = "eng-2-1-1";
    expect(await keepOf().cached(commit(1))).toEqual(BUILT);
    expect(fetched).toEqual([{ kind: GRAPH_IN, to: GRAPH_GZ, held: "graph of eng-1-1-1" }]);
    // The copy for the worker is gone again; the kept one stays.
    expect(existsSync(join(uploads, run, GRAPH_IN))).toBe(false);
    expect(existsSync(join(dir, `${commit(1)}.json.gz`))).toBe(true);
    // Another commit has none.
    expect(await keepOf().cached(commit(2))).toBeNull();
  });

  test("one that cannot be fetched is not used, and the run goes on to build", async () => {
    await keepOf().keep(commit(1), BUILT);
    const keep = keepOf({
      fetch: async () => {
        throw new Error("the worker could not fetch its graph-in");
      },
    });
    expect(await keep.cached(commit(1))).toBeNull();
    expect(logs.join("\n")).toContain("could not be fetched, so it is built");
    // Nothing of it is left in the run's folder, and the kept one stays as it was.
    expect(existsSync(join(uploads, run, GRAPH_IN))).toBe(false);
    expect(readFileSync(join(dir, `${commit(1)}.json.gz`), "utf8")).toBe(`graph of ${run}`);
  });

  test("what says nothing usable of itself is not used, and the log says so", async () => {
    await keepOf().keep(commit(1), BUILT);
    for (const said of [
      "{}",
      "null",
      "[1]",
      '{"files":1,"nodes":1,"links":1,"added":0,"unread":[3]}',
    ]) {
      writeFileSync(join(dir, `${commit(1)}.built.json`), said);
      logs = [];
      expect(await keepOf().cached(commit(1))).toBeNull();
      expect(logs.join("\n")).toContain("says nothing usable of itself");
    }
    expect(fetched).toEqual([]);
  });

  test("one that did not serve is forgotten", async () => {
    await keepOf().keep(commit(1), BUILT);
    await keepOf().forget(commit(1));
    expect(readdirSync(dir)).toEqual([]);
    expect(await keepOf().cached(commit(1))).toBeNull();
    expect(logs.join("\n")).toContain("did not serve, and is dropped");
  });

  test("a keep that fails partway leaves nothing behind", async () => {
    const keep = keepOf();
    mkdirSync(dir, { recursive: true });
    // The stats cannot go in place: a folder holds the name.
    mkdirSync(join(dir, `${commit(1)}.built.json`));
    await keep.keep(commit(1), BUILT);
    expect(logs.join("\n")).toContain("could not be kept for the next run");
    expect(readdirSync(dir).sort()).toEqual([`${commit(1)}.built.json`]);
    expect(existsSync(join(uploads, run, "graph"))).toBe(false);
  });

  test("a graph that cannot go in place takes its stats with it", async () => {
    mkdirSync(join(dir, `${commit(1)}.json.gz`, "in-the-way"), { recursive: true });
    await keepOf().keep(commit(1), BUILT);
    expect(logs.join("\n")).toContain("could not be kept for the next run");
    expect(existsSync(join(dir, `${commit(1)}.built.json`))).toBe(false);
  });

  test("stats with no graph are a broken entry: said, and dropped", async () => {
    await keepOf().keep(commit(1), BUILT);
    rmSync(join(dir, `${commit(1)}.json.gz`));
    logs = [];
    expect(await keepOf().cached(commit(1))).toBeNull();
    expect(logs.join("\n")).toContain("could not be fetched, so it is built");
    expect(logs.join("\n")).toContain("has stats and no graph, and is dropped");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a file that cannot be removed fails nothing, and is said", async () => {
    // A folder with something in it is no file rm can take away.
    mkdirSync(join(dir, `${commit(1)}.json.gz`, "in-the-way"), { recursive: true });
    await keepOf().forget(commit(1));
    expect(logs.join("\n")).toContain("could not be removed");
  });

  test("stats with no graph and half-done keeps go once they are old", async () => {
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 7 * 60 * 60_000);
    const strays = [
      `${commit(5)}.built.json`,
      `${commit(6)}.json.gz.eng-6-1-1`,
      `${commit(7)}.built.json.eng-7-1-1`,
    ];
    for (const f of strays) {
      writeFileSync(join(dir, f), "x");
      utimesSync(join(dir, f), old, old);
    }
    // A keep going on now: its stats are in place a moment before its graph.
    writeFileSync(join(dir, `${commit(8)}.built.json`), "x");
    await keepOf().keep(commit(1), BUILT);
    expect(readdirSync(dir).sort()).toEqual(
      [`${commit(1)}.built.json`, `${commit(1)}.json.gz`, `${commit(8)}.built.json`].sort(),
    );
  });

  test("one that cannot be kept fails nothing", async () => {
    const keep = keepOf({
      hand: async () => {
        throw new Error("the worker could not hand over its graph");
      },
    });
    await keep.keep(commit(1), BUILT);
    expect(logs.join("\n")).toContain("could not be kept for the next run");
    expect(existsSync(join(dir, `${commit(1)}.json.gz`))).toBe(false);
  });

  test("the newest ones stay, by when each was kept or last used", async () => {
    for (let n = 1; n <= KEPT; n++) {
      run = `pro-${n}-1-1`;
      await keepOf().keep(commit(n), BUILT);
      const at = new Date(Date.now() - (KEPT - n + 10) * 60_000);
      utimesSync(join(dir, `${commit(n)}.json.gz`), at, at);
    }
    // The oldest is used, so it is the newest now.
    run = "eng-99-1-1";
    expect(await keepOf().cached(commit(1))).toEqual(BUILT);
    run = "eng-100-1-1";
    await keepOf().keep(commit(KEPT + 1), BUILT);
    const left = readdirSync(dir).filter((f) => f.endsWith(".json.gz"));
    expect(left).toHaveLength(KEPT);
    expect(left).toContain(`${commit(1)}.json.gz`);
    expect(left).not.toContain(`${commit(2)}.json.gz`);
    expect(existsSync(join(dir, `${commit(2)}.built.json`))).toBe(false);
  });
});
