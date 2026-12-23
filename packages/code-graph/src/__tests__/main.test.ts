import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Changed, Graph } from "../graph";
import { main } from "../main";

const dir = mkdtempSync(join(tmpdir(), "code-graph-main-"));
const repo = join(dir, "repo");
const graph = join(dir, "graph.json");
const git = (...args: string[]) => {
  const r = Bun.spawnSync([
    "git",
    "-C",
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    ...args,
  ]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const write = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
};
const commit = () => {
  git("add", "-A");
  git("commit", "-qm", "x");
  return git("rev-parse", "HEAD");
};
let first = "";

beforeAll(async () => {
  mkdirSync(repo);
  git("init", "-q");
  write({
    "lib.ts": "export function save() {}\n",
    "old.ts": "export function old() {}\n",
    "use.ts": `import { save } from "./lib";\nsave();\n`,
    "bad.ts": "const = 1;\n",
    "note.md": "a",
    "name with\nbreak.ts": "save();\n",
  });
  symlinkSync("nowhere.ts", join(repo, "link.ts"));
  first = commit();
  const node = (file: string, label: string) => ({
    ...{ id: `${file}#${label}`, label, source_file: file, source_location: "L1" },
  });
  await Bun.write(
    join(dir, "raw.json"),
    JSON.stringify({
      nodes: [
        ...[node("lib.ts", "lib.ts"), node("lib.ts", "save()"), node("old.ts", "old()")],
        node("use.ts", "use.ts"),
      ],
      links: [],
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true }));

test("adds the missed calls to a graph and says what it could not read", async () => {
  expect(await main(["augment", repo, join(dir, "raw.json"), graph])).toEqual({
    // Not whole, and not in what graphify made of it.
    ...{ files: 5, nodes: 4, links: 1, added: 1, unread: ["bad.ts", "name with\nbreak.ts"] },
  });
  const { links } = (await Bun.file(graph).json()) as Graph;
  expect(links).toMatchObject([{ source: "use.ts#use.ts", target: "lib.ts#save()" }]);
});

test("says who uses what changed between two trees", async () => {
  write({
    "lib.ts": "export function save(a: string) {}\n",
    "bad.ts": "const = 2;\n",
    "note.md": "b",
    "new.ts": "export const fresh = 1;\n",
  });
  rmSync(join(repo, "old.ts"));
  const second = commit();
  expect(
    await main(["users", graph, repo, first, second]),
  ).toBe(`- what is in \`bad.ts\` could not be compared: bad.ts: Unexpected token
- \`lib.ts::save\`: use.ts (use.ts:L2)
- \`old.ts::old\`: nothing that the graph knows of
`);
  expect(await main(["users", graph, repo, second, second])).toBe("");
  // What an agent puts in an object's place is not looked at.
  git("replace", git("rev-parse", `${second}^{tree}`), git("rev-parse", `${first}^{tree}`));
  expect(await main(["users", graph, repo, first, second])).toContain("old.ts::old");
  await expect(main(["users", graph, repo, first, "nowhere"])).rejects.toThrow("git diff: ");
});

test("says what was exported and changed, and what is no valid code any more", async () => {
  write({
    "api.ts":
      "const own = 1;\nexport const given = 1;\nexport const same = 1;\nconst late = 1;\nexport { late };\n",
    "gone.ts": "export function gone() {}\nfunction inner() {}\n",
    "turned.ts": "export const turned = 1;\n",
    "ok.ts": "export const ok = 1;\n",
  });
  const before = commit();
  write({
    "api.ts":
      "const own = 2;\nexport const given = 2;\nexport const same = 1;\nconst late = 2;\nexport const added = 1;\n",
    "ok.ts": "export const = 1;\n",
    "bad.ts": "const = 3;\n",
  });
  rmSync(join(repo, "gone.ts"));
  rmSync(join(repo, "turned.ts"));
  symlinkSync("api.ts", join(repo, "turned.ts"));
  expect(await main(["changed", repo, before, commit()])).toEqual({
    symbols: [
      { path: "api.ts", name: "given" },
      // No longer given out, under a name of its own.
      { path: "api.ts", name: "late" },
      { path: "gone.ts", name: "gone" },
      { path: "turned.ts", name: "turned" },
    ],
    broken: ["ok.ts: Unexpected token"],
  });
});

test("a member of an exported class counts, its constructor and another class's do not", async () => {
  const classes = (n: number) => `class Store { constructor() { ${n}; } save() { ${n}; } same() {} }
export { Store };
class Own { load() { ${n}; } }
export default class { run() { ${n}; } }
`;
  // What is no valid code before is for the reviewers, not for the agent.
  write({ "a.ts": classes(1), "data.ts": "const = 1;\n" });
  const before = commit();
  write({ "a.ts": classes(2), "data.ts": "const = 2;\n" });
  const after = commit();
  const { symbols, broken } = (await main(["changed", repo, before, after])) as Changed;
  expect(symbols.map((s) => s.name).sort()).toEqual([".run", ".save", "Store", "default"]);
  expect(broken).toEqual([]);
  writeFileSync(join(repo, "graph.json"), JSON.stringify({ nodes: [], links: [] }));
  expect(await main(["users", join(repo, "graph.json"), repo, before, after])).toContain(
    "what is in `data.ts` could not be compared",
  );
});

test("what is given out further down as the default counts by its own name", async () => {
  const text = (n: number) => `class Page { draw() { ${n}; } }
function own() { ${n}; }
export default Page;
`;
  write({ "a.ts": text(1) });
  const before = commit();
  write({ "a.ts": text(2) });
  const { symbols } = (await main(["changed", repo, before, commit()])) as Changed;
  expect(symbols.map((s) => s.name).sort()).toEqual([".draw", "Page"]);
});

test("says how much a long text leaves out", async () => {
  const names = Array.from({ length: 1000 }, (_, i) => `a_rather_long_name_${i}`);
  write({ "many.ts": names.map((n) => `export const ${n} = 1;`).join("\n") });
  const before = commit();
  rmSync(join(repo, "many.ts"));
  const text = (await main(["users", graph, repo, before, commit()])) as string;
  expect(text.length).toBeLessThan(20_100);
  const kept = text.split("\n").filter((l) => l.startsWith("- `"));
  expect(text).toEndWith(`\n- and ${1000 - kept.length} more\n`);
});

test("says of each symbol whether it was looked up", async () => {
  const log = join(dir, "asked.jsonl");
  const entry = { tool: "get_neighbors", node: "lib.ts::save", isFound: true };
  writeFileSync(log, `${JSON.stringify(entry)}\n`);
  const symbols = [
    { path: "lib.ts", name: "save" },
    { path: "old.ts", name: "old" },
    { path: "lib.ts", name: "other" },
  ];
  expect(await main(["cited", log, graph, JSON.stringify(symbols)])).toEqual([
    "asked",
    "missing",
    "unknown",
  ]);
});

test("serves until it is ended", async () => {
  const at = join(import.meta.dir, "../main.ts");
  const log = join(dir, "served.jsonl");
  const child = Bun.spawn(["bun", at, "serve", "0", "http://127.0.0.1:1", log], { stderr: "pipe" });
  const isUp = async () => {
    for (let i = 0; i < 100; i++) {
      if (await Bun.file(log).exists()) return true;
      await Bun.sleep(50);
    }
    return false;
  };
  expect(await isUp()).toBe(true);
  expect(child.exitCode).toBeNull();
  child.kill();
  await child.exited;
});

test("a worker has the parser that it is tested with", async () => {
  const root = join(import.meta.dir, "../../../..");
  const config = Bun.YAML.parse(await Bun.file(join(root, "config/factory.yaml")).text()) as {
    workers: { template: { tools: { oxc_parser: string } } };
  };
  const parser = Bun.resolveSync("oxc-parser/package.json", import.meta.dir);
  expect(config.workers.template.tools.oxc_parser).toBe((await Bun.file(parser).json()).version);
});

test("knows no other command", async () => {
  await expect(main(["other"])).rejects.toThrow("there is no command other");
});
