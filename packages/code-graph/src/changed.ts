/** What a change touches in a file, and who uses that. */
import { children, isNode, made, type Node } from "@agent-factory/qa-guard/tree";
import { parseSync } from "oxc-parser";
import { byFile, type CodeSymbol, type Graph, idOf } from "./graph";

/** A name, which can also be written as a text. */
const textOf = (n: Node): string => String(n.name ?? n.value);

/**
 * The text of everything that has a name at the top of a file, members of
 * classes as `.name`, with how it is given out. `*` is what it passes on whole.
 * With the names of what it exports, the members of such a class among them.
 */
function readNames(path: string, text: string) {
  const { program, errors } = parseSync(path, text);
  if (errors[0]) throw new Error(`${path}: ${errors[0].message}`);
  const texts = new Map<string, string>();
  const exported = new Set<string>();
  const members: [of: string, name: string][] = [];
  const add = (name: string, n: Node, given = "") => {
    texts.set(name, `${texts.get(name) ?? ""}${given} ${text.slice(n.start, n.end)}`);
    if (given) exported.add(name);
  };
  for (const s of children(program as unknown as Node)) {
    const given = /^Export/.test(s.type) ? s.type : "";
    const n = given && isNode(s.declaration) ? s.declaration : s;
    if (n === s && given) {
      const from = isNode(s.source) ? s.source.value : "";
      if (s.type === "ExportAllDeclaration") add("*", s);
      // One of its own under the name it has here: that is what the graph has.
      for (const e of children(s).filter((c) => c.type === "ExportSpecifier"))
        add(textOf((from ? e.exported : e.local) as Node), e, `export ${from}`);
    } else if (n.type === "VariableDeclaration")
      for (const d of children(n))
        for (const name of made({ ...n, declarations: [d] })) add(name, d, given);
    else {
      // One of the ways to call a function that has several.
      const isOverload = n.type === "TSDeclareFunction";
      const names = made(isOverload ? { ...n, type: "FunctionDeclaration" } : n);
      // `export default name` gives out one of its own.
      if (names.length === 0 && s.type === "ExportDefaultDeclaration")
        names.push(n.type === "Identifier" ? textOf(n) : "default");
      for (const name of names) add(name, n, given);
    }
    if (n.type !== "ClassDeclaration" || !isNode(n.body)) continue;
    const [name = "default"] = made(n);
    for (const { key, computed, ...member } of children(n.body))
      if (isNode(key) && !computed && key.type !== "PrivateIdentifier") {
        add(`.${textOf(key)}`, member as Node);
        members.push([name, `.${textOf(key)}`]);
      }
  }
  // A class can be given out further down. Who calls its constructor uses the class.
  for (const [name, member] of members)
    if (exported.has(name) && member !== ".constructor") exported.add(member);
  return { texts, exported };
}

/** What has a name at the top of `before` and is gone or different in `after`. Throws on what is no valid code. */
export function changedNames(path: string, before: string, after: string | null): string[] {
  const then = readNames(path, after ?? "").texts;
  return [...readNames(path, before).texts].flatMap(([name, t]) =>
    then.get(name) === t ? [] : [name],
  );
}

/** Whether a file exports the name. Throws on what is no valid code. */
export function exportsOf(path: string, text: string): (name: string) => boolean {
  const { exported } = readNames(path, text);
  return (name) => exported.has(name);
}

/** Says where something is, not that it is used. */
const STRUCTURE = new Set(["contains", "method", "declares", "defines", "imports_from", "cites"]);
const PER_SYMBOL = 20;

/**
 * A line for each symbol with who uses it by the graph. What only imports it is
 * named when nothing else in its file uses it.
 */
export function usersOf(graph: Graph, symbols: readonly CodeSymbol[]): string[] {
  const nodes = byFile(graph);
  const labels = new Map(graph.nodes.map((n) => [n.id, n.label ?? n.id]));
  const ids = new Map<string, string>();
  const known = new Set<string>();
  for (const s of symbols)
    for (const n of nodes.get(s.path) ?? [])
      if (n.label === s.name || n.label === `${s.name}()`) {
        ids.set(n.id, idOf(s));
        known.add(idOf(s));
      }
  const used = new Map<string, Map<string, { text: string; isImport: boolean }[]>>();
  for (const l of graph.links) {
    const symbol = ids.get(l.target);
    if (symbol === undefined || STRUCTURE.has(l.relation) || l.source === l.target) continue;
    const files = used.get(symbol) ?? new Map();
    used.set(symbol, files);
    const text = `${labels.get(l.source)} (${l.source_file}:${l.source_location})`;
    const uses = files.get(l.source_file) ?? [];
    files.set(l.source_file, [...uses, { text, isImport: l.relation === "imports" }]);
  }
  return symbols.map(idOf).map((symbol) => {
    if (!known.has(symbol)) return `\`${symbol}\`: the graph does not have it`;
    const all = [...(used.get(symbol)?.values() ?? [])].flatMap((uses) => {
      const real = uses.filter((u) => !u.isImport);
      return [...new Set((real.length > 0 ? real : uses).map((u) => u.text))];
    });
    const more = all.length > PER_SYMBOL ? `, and ${all.length - PER_SYMBOL} more` : "";
    return `\`${symbol}\`: ${all.slice(0, PER_SYMBOL).join(", ") || "nothing that the graph knows of"}${more}`;
  });
}
