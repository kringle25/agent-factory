import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph, citationsIn, notLookedUp, usersOfChange } from "../graph";
import { type Built, GRAPH_GZ, type GraphKeep } from "../graph-cache";
import { FakeGuest, WORKER } from "./fake-guest";

const TOOL = "/usr/local/lib/code-graph.js";
const COMMIT = "a".repeat(40);
const dir = mkdtempSync(join(tmpdir(), "graph-"));
afterAll(() => rmSync(dir, { recursive: true }));
const repo = join(dir, "repo");
const git = (...args: string[]) => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const r = Bun.spawnSync(["git", "-C", repo, ...who, ...args]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
beforeEach(() => {
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo);
  git("init", "-q");
});

const built = { files: 10, nodes: 2, links: 3, added: 1, unread: ["a.ts"] };
const guest = (said: object = built) => {
  const g = new FakeGuest(() => ({}));
  g.prints = (command) =>
    command.at(-1) === COMMIT ? `a line of git's\n${JSON.stringify(said)}\n` : undefined;
  return g;
};
/** Where a worker's files are on this machine. */
const HERE: Record<string, string> = {
  "/var/lib/agent-factory/graph/asked.jsonl": join(dir, "asked.jsonl"),
  "/graph/graph.json": join(dir, "graph.json"),
  "/workspace": join(dir, "repo"),
};
/** Runs what the worker was sent, with its files in a folder of this machine. */
const real = (g: FakeGuest, command: string[]) => {
  const at = command.indexOf(TOOL);
  if (at < 0) return undefined;
  const tool = join(dir, "tool.js");
  writeFileSync(tool, g.files[TOOL] as string);
  const args = command.slice(at + 1).map((a) => HERE[a] ?? a);
  const parser = dirname(
    Bun.resolveSync("oxc-parser/package.json", join(import.meta.dir, "../../../code-graph")),
  );
  const r = Bun.spawnSync(["bun", "--no-install", tool, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, NODE_PATH: dirname(parser) },
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};

test("the graph is built of the run's commit, then served", async () => {
  const g = guest();
  expect(await buildGraph(g.client, WORKER, COMMIT)).toEqual(built);
  // What the scripts come to is shown in a real worker: `agent:prove`.
  const [build, serve] = g.commands;
  expect(build).toContain("graphify update . --no-cluster");
  expect(build).toEndWith(` - ${COMMIT}`);
  expect(serve).toContain("graphify-mcp /graph/graph.json --transport http --host 127.0.0.1");
  await expect(buildGraph(g.client, WORKER, "main; x")).rejects.toThrow("is no commit");
});

describe("a graph kept from an earlier run at the same commit and tools", () => {
  const keepOf = (cached: Built | null) => {
    const kept: [string, Built][] = [];
    const asked: string[] = [];
    const forgot: string[] = [];
    const logs: string[] = [];
    const keep: GraphKeep = {
      cached: async (k) => {
        asked.push(k);
        return cached;
      },
      keep: async (k, b) => void kept.push([k, b]),
      forget: async (k) => void forgot.push(k),
      log: (m) => void logs.push(m),
    };
    return { keep, kept, asked, forgot, logs };
  };
  /** A worker whose manifest names this graphify, and whose packed graph has this size. */
  const TOOLS = { "graphify-mcp": "0.3.0", "oxc-parser": "0.98.0", bun: "1.4.5" };
  const worker = (graphify = "0.9.96", packed = "1000", tools: Record<string, string> = TOOLS) => {
    const g = guest();
    const usual = g.prints;
    g.prints = (command) => {
      if (command.join(" ") === "cat /etc/agent-factory/manifest.json")
        return JSON.stringify({ tools: { graphify, ...tools } });
      if (command.join(" ").includes("gzip -c /graph/graph.json")) return `${packed}\n`;
      return usual(command);
    };
    return g;
  };
  const ran = (g: FakeGuest, text: string) => g.commands.some((c) => c.includes(text));

  test("is placed and served, and nothing is built", async () => {
    const g = worker();
    const { keep, kept, asked, logs } = keepOf(built);
    expect(await buildGraph(g.client, WORKER, COMMIT, keep)).toEqual(built);
    expect(asked).toEqual([expect.stringMatching(new RegExp(`^${COMMIT}\\.[0-9a-f]{16}$`))]);
    expect(ran(g, "graphify update")).toBe(false);
    expect(ran(g, `gunzip -c ${GRAPH_GZ} > /graph/graph.json`)).toBe(true);
    expect(g.commands.at(-1)).toContain("graphify-mcp /graph/graph.json");
    expect(kept).toEqual([]);
    expect(logs.join("\n")).toContain("is served, kept from an earlier run");
    // Its log server runs on today's bun, also where a play has switched the target to its own.
    expect(g.commands.at(-1)).toContain("bun-today:/opt/bun/bin:/usr/local/bin");
  });

  test("another parser, server or bun is another key too", async () => {
    const keys: string[] = [];
    for (const tools of [
      TOOLS,
      { ...TOOLS, "oxc-parser": "0.99.0" },
      { ...TOOLS, "graphify-mcp": "0.4.0" },
      { ...TOOLS, bun: "1.4.6" },
    ]) {
      const k = keepOf(null);
      await buildGraph(worker("0.9.96", "1000", tools).client, WORKER, COMMIT, k.keep);
      keys.push(k.asked[0] as string);
    }
    expect(new Set(keys).size).toBe(4);
  });

  test("a manifest that does not name each of them leaves the graph built and not kept", async () => {
    const { "oxc-parser": _, ...lacking } = TOOLS;
    const { keep, kept, asked, logs } = keepOf(built);
    expect(
      await buildGraph(worker("0.9.96", "1000", lacking).client, WORKER, COMMIT, keep),
    ).toEqual(built);
    expect(asked).toEqual([]);
    expect(kept).toEqual([]);
    expect(logs.join("\n")).toContain("the manifest names no oxc-parser");
  });

  test("another graphify or augment step is another key", async () => {
    const a = keepOf(null);
    await buildGraph(worker("0.9.96").client, WORKER, COMMIT, a.keep);
    const b = keepOf(null);
    await buildGraph(worker("0.9.97").client, WORKER, COMMIT, b.keep);
    expect(a.asked[0]).not.toBe(b.asked[0]);
    expect(a.asked[0]?.startsWith(COMMIT)).toBe(true);
  });

  test("without one, the graph is built, served, and then kept for the next run", async () => {
    const g = worker();
    const { keep, kept, asked } = keepOf(null);
    expect(await buildGraph(g.client, WORKER, COMMIT, keep)).toEqual(built);
    expect(ran(g, "graphify update")).toBe(true);
    const serve = g.commands.findIndex((c) => c.includes("graphify-mcp"));
    const pack = g.commands.findIndex((c) => c.includes(`gzip -c /graph/graph.json > ${GRAPH_GZ}`));
    expect(serve).toBeGreaterThan(-1);
    // Kept only once it serves.
    expect(pack).toBeGreaterThan(serve);
    expect(kept).toEqual([[asked[0] as string, built]]);
  });

  test("one that lacks too much is never kept", async () => {
    const g = guest({ ...built, links: 0 });
    const usual = g.prints;
    g.prints = (c) =>
      c.join(" ") === "cat /etc/agent-factory/manifest.json" ? '{"tools":{}}' : usual(c);
    const { keep, kept } = keepOf(null);
    await expect(buildGraph(g.client, WORKER, COMMIT, keep)).rejects.toThrow("lacks too much");
    expect(kept).toEqual([]);
  });

  test("one that cannot be packed, or is too large, is not kept, and the log says why", async () => {
    const fails = worker();
    fails.before = (command) => {
      if (command.join(" ").includes("gzip -c")) throw new Error("No space left on device");
    };
    const a = keepOf(null);
    expect(await buildGraph(fails.client, WORKER, COMMIT, a.keep)).toEqual(built);
    expect(a.kept).toEqual([]);
    expect(a.logs.join("\n")).toContain("could not be packed to be kept: ");
    const large = keepOf(null);
    await buildGraph(worker("0.9.96", String(65 * 1024 * 1024)).client, WORKER, COMMIT, large.keep);
    expect(large.kept).toEqual([]);
    expect(large.logs.join("\n")).toContain("is too large to keep");
    const odd = keepOf(null);
    await buildGraph(worker("0.9.96", "gzip: warning").client, WORKER, COMMIT, odd.keep);
    expect(odd.kept).toEqual([]);
    expect(odd.logs.join("\n")).toContain("was packed to no size it says");
    const empty = keepOf(null);
    await buildGraph(worker("0.9.96", "").client, WORKER, COMMIT, empty.keep);
    expect(empty.kept).toEqual([]);
    expect(empty.logs.join("\n")).toContain("was packed to no size it says");
  });

  test("one that cannot be placed or served is dropped, cleared away, and built anew", async () => {
    for (const failing of ["gunzip -c", "graphify-mcp"]) {
      const g = worker();
      let once = true;
      g.before = (command) => {
        if (once && command.join(" ").includes(failing)) {
          once = false;
          throw new Error("does not serve");
        }
      };
      const { keep, forgot, asked, logs } = keepOf(built);
      expect(await buildGraph(g.client, WORKER, COMMIT, keep)).toEqual(built);
      expect(forgot).toEqual(failing === "gunzip -c" ? [asked[0] as string] : []);
      expect(logs.join("\n")).toContain("could not be served, so it is built: does not serve");
      // What was placed, and its server, are gone before the build.
      const undo = g.commands.findIndex((c) => c.includes("systemctl stop af-graph af-graph-log"));
      const build = g.commands.findIndex((c) => c.includes("graphify update"));
      expect(undo).toBeGreaterThan(-1);
      expect(build).toBeGreaterThan(undo);
    }
  });

  test("a manifest that cannot be read leaves the graph built and not kept, and says so", async () => {
    const g = guest();
    const { keep, kept, asked, logs } = keepOf(built);
    expect(await buildGraph(g.client, WORKER, COMMIT, keep)).toEqual(built);
    expect(asked).toEqual([]);
    expect(kept).toEqual([]);
    expect(logs.join("\n")).toContain("its tools' version could not be read");
  });

  test("one kept under a rule less strict than today's is built anew", async () => {
    const g = worker();
    const { keep, forgot } = keepOf({ ...built, links: 0 });
    expect(await buildGraph(g.client, WORKER, COMMIT, keep)).toEqual(built);
    expect(ran(g, "gunzip -c")).toBe(false);
    expect(forgot).toHaveLength(1);
  });
});

test("a graph that lacks much of the repo is none, and what was printed says why", async () => {
  for (const bad of [{ links: 0 }, { unread: ["a.ts", "b.ts"] }]) {
    const g = guest({ ...built, ...bad });
    await expect(buildGraph(g.client, WORKER, COMMIT)).rejects.toThrow(
      /lacks too much of the repo: a line of git's/,
    );
    expect(g.commands).toHaveLength(1);
  }
});

test("a server that does not answer is not taken for an agent that did not ask", async () => {
  const g = guest();
  await buildGraph(g.client, WORKER, COMMIT);
  g.prints = (command) => {
    if (command.at(-1)?.includes("tools/list")) throw new Error("it does not answer");
    return real(g, command);
  };
  const symbols = [{ path: "a.ts", name: "save" }];
  await expect(citationsIn(g.client, WORKER, symbols)).rejects.toThrow("it does not answer");
});

test("what it sends to the worker runs there by itself", async () => {
  const g = guest();
  await buildGraph(g.client, WORKER, COMMIT);
  g.prints = (command) => real(g, command);
  const entry = { tool: "get_neighbors", node: "a.ts::save", isFound: true };
  writeFileSync(join(dir, "asked.jsonl"), `${JSON.stringify(entry)}\n`);
  const nodes = ["save()", "other()"].map((label) => ({ id: label, label, source_file: "a.ts" }));
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ nodes, links: [] }));
  const symbols = ["save", "other"].map((name) => ({ path: "a.ts", name }));
  expect(await citationsIn(g.client, WORKER, symbols)).toEqual(["asked", "missing"]);
  // The log is not the agent's to read.
  expect(g.commands.at(-1)).toStartWith("runuser -u graph -- ");
  const sent = g.commands.length;
  expect(await citationsIn(g.client, WORKER, [])).toEqual([]);
  expect(g.commands).toHaveLength(sent);
});

test("who uses what changed is asked as the agent's user", async () => {
  const g = guest();
  await buildGraph(g.client, WORKER, COMMIT);
  g.prints = (command) => real(g, command);
  const node = { id: "1", label: "save()", source_file: "a.ts", source_location: "L1" };
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ nodes: [node], links: [] }));
  const [before = "", after = ""] = ["1", "2"].map((n) => {
    writeFileSync(join(repo, "a.ts"), `export function save() { return ${n}; }\n`);
    git("add", "-A");
    return git("write-tree");
  });
  expect(await usersOfChange(g.client, WORKER, before, after)).toBe(
    "- `a.ts::save`: nothing that the graph knows of\n",
  );
  expect(g.commands.at(-1)).toStartWith("runuser -u worker -- env -C / HOME=/nonexistent ");
});

test("what an agent changed without a lookup is said, what the graph lacks is not", async () => {
  const g = guest();
  await buildGraph(g.client, WORKER, COMMIT);
  g.workspace = repo;
  g.prints = (command) => real(g, command);
  const nodes = ["save()", "load()"].map((label) => ({ id: label, label, source_file: "a.ts" }));
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ nodes, links: [] }));
  const entry = { tool: "get_neighbors", node: "a.ts::save", isFound: true };
  writeFileSync(join(dir, "asked.jsonl"), `${JSON.stringify(entry)}\n`);
  const write = (n: number) => {
    const all = ["save", "load", "fresh"].map((f) => `export function ${f}() { return ${n}; }\n`);
    writeFileSync(join(repo, "a.ts"), all.join(""));
  };
  write(1);
  writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  expect(await notLookedUp(g.client, WORKER, base)).toEqual([]);
  write(2);
  writeFileSync(join(repo, "b.ts"), "export const = 1;\n");
  const [broken, load, ...more] = await notLookedUp(g.client, WORKER, base);
  expect(broken).toBe("This is no valid code: b.ts: Unexpected token.");
  expect(load).toStartWith("The change touches `a.ts::load`, and nobody looked up who uses it.");
  expect(more).toEqual([]);
});
