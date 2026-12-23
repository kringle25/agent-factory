/**
 * Runs inside a worker, for graph:prove: how many calls the code graph has of
 * those that the text of the repo shows. It looks for them in a way of its own:
 * a function whose name the repo has once, imported by that name and called.
 *
 *   recall.js <repo> <graph.json>
 */
import type { Graph } from "../../packages/code-graph/src/graph";

const [, , repo = "", path = ""] = process.argv;
const { nodes, links } = (await Bun.file(path).json()) as Graph;
const listed = Bun.spawnSync(["git", "-C", repo, "ls-files", "-z"]).stdout.toString().split("\0");

const fileOf = new Map(nodes.map((n) => [n.id, n.source_file]));
/** The callers that graphify had missed, by what they call. It gives its own links an origin too. */
const added = new Map<string, string[]>();
for (const l of links)
  if (l._origin === "factory-calls")
    added.set(l.target, [...(added.get(l.target) ?? []), fileOf.get(l.source) ?? ""]);
const calls = new Set(
  links.filter((l) => l.relation === "calls").map((l) => `${fileOf.get(l.source)} ${l.target}`),
);
/** The functions by name; `null` for a name that several nodes have. */
const byName = new Map<string, { id: string; file: string | undefined } | null>();
for (const { id, label = "", source_file: file } of nodes) {
  // A short name is a word too, and stands in comments.
  const name = label.match(/^(\w{6,})\(\)$/)?.[1];
  if (name) byName.set(name, byName.has(name) ? null : { id, file });
}

const packages: string[] = [];
for (const file of listed.filter((f) => /(?:^|\/)package\.json$/.test(f)))
  packages.push(
    (await Bun.file(`${repo}/${file}`).text()).match(/"name"\s*:\s*"([^"]+)"/)?.[1] ?? "",
  );
/** Whether an import can lead into this repo: another package's function can have the same name. */
const isOurs = (from: string) =>
  /^(?:\.|@\/|~\/)/.test(from) || packages.some((p) => p !== "" && `${from}/`.startsWith(`${p}/`));

let shown = 0;
const missed: string[] = [];
for (const file of listed.filter((f) => /\.tsx?$/.test(f))) {
  const text = await Bun.file(`${repo}/${file}`).text();
  /** By the name that it has here. */
  const imported = new Map<string, string>();
  for (const [, names = "", from = ""] of text.matchAll(
    /^import\s*\{([^}]*)\}\s*from\s*["']([^"']*)["']/gm,
  ))
    if (isOurs(from))
      for (const name of names.split(",")) {
        const [there = "", here = there] = name.trim().split(/\s+as\s+/);
        imported.set(here, there);
      }
  const called = new Set([...text.matchAll(/\b(\w+)\s*\(/g)].map(([, name]) => name));
  for (const [here, name] of imported) {
    const made = byName.get(name);
    if (!made || made.file === file || !called.has(here)) continue;
    shown++;
    if (!calls.has(`${file} ${made.id}`)) missed.push(`${file}: ${name} of ${made.file}`);
  }
}
/** One with a call that graphify had missed, to ask the server about. With few, or its answer is cut. */
const [one] = [...byName].flatMap(([name, made]) => {
  const callers = (made && added.get(made.id)?.filter((c) => c !== made.file)) ?? [];
  return made && callers.length > 0 && callers.length < 5
    ? [{ label: `${made.file}::${name}`, caller: callers[0] }]
    : [];
});
/** The function with the most callers, whose answer is cut. */
const callers = new Map<string, number>();
for (const l of links)
  if (l.relation === "calls") callers.set(l.target, (callers.get(l.target) ?? 0) + 1);
const [most] = [...byName]
  .flatMap(([name, made]) =>
    made ? [{ label: `${made.file}::${name}`, callers: callers.get(made.id) ?? 0 }] : [],
  )
  .sort((a, b) => b.callers - a.callers);
console.log(JSON.stringify({ shown, missed: missed.length, some: missed.slice(0, 20), one, most }));
