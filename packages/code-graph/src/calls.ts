/**
 * The calls that graphify misses (decision D14): those in the methods of an
 * object, in a callback, at the top of a file, through a path alias, and of a
 * function that another file passes on. Each call is followed the way an
 * import is. What does not lead to exactly one node is left out, never guessed.
 */
import { basename, dirname, join, normalize } from "node:path";
import {
  bare,
  bound,
  children,
  isFunction,
  isNode,
  made,
  type Node,
} from "@agent-factory/qa-guard/tree";
import { parseSync } from "oxc-parser";
import { byFile, type Graph, type GraphLink, type GraphNode, isScript } from "./graph";

const ORIGIN = "factory-calls";

/** A name of another file, as this one has it. `*` is all of them. */
interface From {
  spec: string;
  name: string;
}
interface Module {
  imports: Map<string, From>;
  /** What each name is that the file gives out: one of its own, or another file's. */
  exports: Map<string, From | string>;
  /** The files of which it gives out everything. */
  passesOn: string[];
}

/** The name of an import or export, which can also be written as a text. */
const named = (n: unknown): string => String((isNode(n) && (n.name ?? n.value)) || "");
const list = (v: unknown): Node[] => (Array.isArray(v) ? v.filter(isNode) : []);

/** What can be read of it: a graph with most calls of a file beats one with none. */
function parse(path: string, text: string): { root: Node; isWhole: boolean } {
  const { program, errors } = parseSync(path, text, { preserveParens: false });
  return { root: program as unknown as Node, isWhole: errors.length === 0 };
}

function readModule(root: Node): Module {
  const m: Module = { imports: new Map(), exports: new Map(), passesOn: [] };
  for (const s of list(root.body)) {
    const spec = isNode(s.source) ? String(s.source.value) : undefined;
    if (s.type === "ImportDeclaration" && spec !== undefined) {
      for (const i of list(s.specifiers)) {
        const name =
          i.type === "ImportSpecifier"
            ? named(i.imported)
            : i.type === "ImportDefaultSpecifier"
              ? "default"
              : "*";
        m.imports.set(named(i.local), { spec, name });
      }
    } else if (s.type === "ExportAllDeclaration" && spec !== undefined) {
      // `* as name` gives out none of them by their own names.
      if (!isNode(s.exported)) m.passesOn.push(spec);
    } else if (s.type === "ExportDefaultDeclaration" && isNode(s.declaration)) {
      const d = s.declaration;
      m.exports.set("default", named(isNode(d.id) ? d.id : d));
    } else if (s.type === "ExportNamedDeclaration") {
      if (isNode(s.declaration)) for (const name of made(s.declaration)) m.exports.set(name, name);
      for (const e of list(s.specifiers)) {
        const name = named(e.local);
        m.exports.set(named(e.exported), spec === undefined ? name : { spec, name });
      }
    }
  }
  return m;
}

const stemOf = (path: string) => path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, "");

/** Where each way of naming a file leads, from the repo's own package.json and tsconfig files. */
class Files {
  private readonly stems = new Map<string, string>();
  /** Without a value: several packages have that name. */
  private readonly packages = new Map<string, { dir: string; exports: unknown } | undefined>();
  /** `from` and `to` end with a `*` or name one file. They count below `dir`. */
  private readonly aliases: { dir: string; from: string; to: string[] }[] = [];

  constructor(files: ReadonlyMap<string, string>, unread: Set<string>) {
    for (const [path, text] of files) {
      if (isScript(path)) {
        const stem = stemOf(path);
        // Of a declaration and its source, the source.
        if (!this.stems.has(stem) || !path.includes(".d.")) this.stems.set(stem, path);
        continue;
      }
      let json: Record<string, unknown>;
      try {
        json = Bun.JSONC.parse(text) as Record<string, unknown>;
      } catch {
        unread.add(path);
        continue;
      }
      const dir = dirname(path);
      if (basename(path) === "package.json") {
        const { name } = json ?? {};
        if (typeof name !== "string") continue;
        const isTaken = this.packages.has(name);
        if (isTaken) unread.add(path);
        this.packages.set(name, isTaken ? undefined : { dir, exports: json.exports ?? json.main });
        continue;
      }
      const options = json?.compilerOptions as
        | { paths?: Record<string, string[]>; baseUrl?: string }
        | undefined;
      for (const [from, to] of Object.entries(options?.paths ?? {}))
        this.aliases.push({
          ...{ dir, from },
          to: to.map((t) => join(dir, options?.baseUrl ?? ".", t)),
        });
    }
  }

  private at(path: string): string | undefined {
    const stem = stemOf(normalize(path)).replace(/\/$/, "");
    return this.stems.get(stem) ?? this.stems.get(`${stem}/index`);
  }

  find(spec: string, from: string): string | undefined {
    if (spec.startsWith(".")) return this.at(join(dirname(from), spec));
    const start = (a: string) => a.slice(0, -1);
    const aliases = this.aliases
      .filter((a) => a.dir === "." || from.startsWith(`${a.dir}/`))
      .filter((a) => (a.from.endsWith("*") ? spec.startsWith(start(a.from)) : spec === a.from))
      .sort((a, b) => b.dir.length - a.dir.length || b.from.length - a.from.length);
    const there = new Set<string>();
    // Of one folder there can be several, such as tsconfig.json and tsconfig.build.json.
    for (const a of aliases.filter(
      (x) => x.dir === aliases[0]?.dir && x.from === aliases[0].from,
    )) {
      const rest = spec.slice(a.from.length - 1);
      const hits = a.to.flatMap((to) => this.at(to.endsWith("*") ? start(to) + rest : to) ?? []);
      if (hits[0]) there.add(hits[0]);
    }
    if (there.size > 0) return there.size === 1 ? [...there][0] : undefined;
    const parts = spec.split("/");
    const name = parts.splice(0, spec.startsWith("@") ? 2 : 1).join("/");
    const pkg = this.packages.get(name);
    if (!pkg) return undefined;
    let entry = pkg.exports;
    const key = parts.length > 0 ? `./${parts.join("/")}` : ".";
    if (typeof entry === "object" && entry !== null && Object.keys(entry)[0]?.startsWith("."))
      entry = (entry as Record<string, unknown>)[key];
    else if (parts.length > 0) entry = key;
    // By the conditions it has, of which only the source is a file of the repo.
    const paths = (v: unknown): string[] =>
      typeof v === "string" ? [v] : Object.values(v ?? {}).flatMap(paths);
    return paths(entry ?? "./index").flatMap((p) => this.at(join(pkg.dir, p)) ?? [])[0];
  }
}

/** What a node calls by name, and the functions it hands on by name. */
function usesOf(n: Node): { callee?: Node; passed: Node[] } {
  const one = (v: unknown) => (isNode(v) ? [bare(v)] : []);
  switch (n.type) {
    case "CallExpression":
    case "NewExpression":
      return { callee: bare(n.callee as Node), passed: list(n.arguments).map(bare) };
    case "TaggedTemplateExpression":
      return { callee: bare(n.tag as Node), passed: [] };
    case "JSXOpeningElement": {
      const name = n.name as Node;
      // In lower case it is an element of the page, whatever else has that name.
      return /^[a-z]/.test(named(name)) ? { passed: [] } : { callee: name, passed: [] };
    }
    case "JSXExpressionContainer":
      return { passed: one(n.expression) };
    case "ObjectExpression":
      return { passed: list(n.properties).flatMap((p) => one(p.value)) };
    case "ArrayExpression":
      return { passed: list(n.elements).map(bare) };
    case "ReturnStatement":
      return { passed: one(n.argument) };
    case "ArrowFunctionExpression":
      return { passed: one(n.body) };
    default:
      return { passed: [] };
  }
}

/** The names that are made here for what is inside, each with its declaration if it has one. */
function madeIn(n: Node): [name: string, by: Node | undefined][] {
  const by = (v: unknown): [string, Node][] =>
    isNode(v) ? made(v).map((name): [string, Node] => [name, v]) : [];
  const none = (v: unknown): [string, undefined][] =>
    isNode(v) ? bound(v).map((name): [string, undefined] => [name, undefined]) : [];
  /** A `var` is there in the whole function, whatever block it stands in. */
  const vars = (c: Node): [string, Node][] =>
    isFunction(c) ? [] : [...(c.kind === "var" ? by(c) : []), ...children(c).flatMap(vars)];
  switch (n.type) {
    case "BlockStatement":
    case "StaticBlock":
      return list(n.body).flatMap(by);
    case "SwitchCase":
      return list(n.consequent).flatMap(by);
    case "ForStatement":
      return by(n.init);
    case "ForInStatement":
    case "ForOfStatement":
      return by(n.left);
    case "CatchClause":
      return none(n.param);
    // Its own name, which only it has.
    case "ClassExpression":
      return none(n.id);
    default:
      if (!isFunction(n)) return [];
      return [
        ...(n.type === "FunctionExpression" ? none(n.id) : []),
        ...list(n.params).flatMap(none),
        ...(isNode(n.body) ? vars(n.body) : []),
      ];
  }
}

const isName = (n: Node): boolean => n.type === "Identifier" || n.type === "JSXIdentifier";
type Inner = ReadonlyMap<string, Node | undefined>;
const isCallable = (n: GraphNode) => n.label?.endsWith("()") === true;

/**
 * The calls to add to this graph, from the repo's scripts and what `isConfig`
 * names. `unread` are the files of which something or everything is missing:
 * one that is no valid code, or that the graph does not have.
 */
export function missingCalls(
  graph: Graph,
  files: ReadonlyMap<string, string>,
): { links: GraphLink[]; unread: string[] } {
  const unread = new Set<string>();
  const at = new Files(files, unread);
  const nodes = byFile(graph);
  const modules = new Map<string, Module>();
  for (const [path, text] of files) {
    if (!isScript(path)) continue;
    const { root, isWhole } = parse(path, text);
    modules.set(path, readModule(root));
    if (!isWhole || !nodes.has(path)) unread.add(path);
  }

  const nodeFor = (path: string, name: string): GraphNode | undefined => {
    const here = nodes.get(path) ?? [];
    for (const label of [`${name}()`, name]) {
      const hits = here.filter((n) => n.label === label);
      if (hits.length > 0) return hits.length === 1 ? hits[0] : undefined;
    }
    return undefined;
  };
  const follow = ({ spec, name }: From, from: string, seen: Set<string>) => {
    const path = at.find(spec, from);
    return path === undefined ? undefined : given(path, name, seen);
  };
  /** The node of what a file gives out under a name, wherever that is made. */
  const given = (path: string, name: string, seen: Set<string>): GraphNode | undefined => {
    const m = modules.get(path);
    const key = `${path} ${name}`;
    if (!m || seen.has(key)) return undefined;
    seen.add(key);
    const out = m.exports.get(name);
    if (out !== undefined) {
      if (typeof out !== "string") return follow(out, path, seen);
      const imported = m.imports.get(out);
      return imported ? follow(imported, path, seen) : nodeFor(path, out);
    }
    // `export *` leaves the default one out.
    for (const spec of name === "default" ? [] : m.passesOn) {
      const hit = follow({ spec, name }, path, seen);
      if (hit) return hit;
    }
    return undefined;
  };

  const fileOf = new Map(graph.nodes.map((n) => [n.id, n.source_file]));
  const pairs = new Set<string>();
  for (const l of graph.links) {
    if (l.relation !== "calls") continue;
    pairs.add(`${l.source} ${l.target}`);
    pairs.add(`${l.source_file ?? fileOf.get(l.source)} ${l.target}`);
  }

  const links: GraphLink[] = [];
  for (const [path, m] of modules) {
    const here = nodes.get(path);
    if (!here) continue;
    const text = files.get(path) as string;
    const breaks = [...text.matchAll(/\n/g)].map((b) => b.index);
    const lineOf = (n: Node): string => {
      let [low, high] = [0, breaks.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((breaks[middle] as number) < n.start) low = middle + 1;
        else high = middle;
      }
      return `L${low + 1}`;
    };
    const ofFile = here.find(
      (n) => n.source_location === "L1" && n.label && isScript(n.label) && path.endsWith(n.label),
    );

    /** A name is made more than once in many files, so by its line too. */
    const madeAt = (n: Node, name: string): GraphNode | undefined => {
      const line = lineOf(n);
      return here.find(
        (x) => x.source_location === line && (x.label === `${name}()` || x.label === name),
      );
    };
    /** What a name stands for, where `inner` are the names made around it below the top of the file. */
    const meant = (name: string, inner: Inner): GraphNode | undefined => {
      if (inner.has(name)) {
        const by = inner.get(name);
        return by && madeAt(by, name);
      }
      const imported = m.imports.get(name);
      return imported ? follow(imported, path, new Set()) : nodeFor(path, name);
    };
    const called = (callee: Node, inner: Inner): GraphNode | undefined => {
      if (isName(callee)) return meant(String(callee.name), inner);
      const object = callee.object;
      const property = callee.property;
      if (callee.computed || !isNode(object) || !isName(object) || !isNode(property))
        return undefined;
      if (inner.has(String(object.name))) return undefined;
      const all = m.imports.get(String(object.name));
      return all?.name === "*"
        ? follow({ ...all, name: named(property) }, path, new Set())
        : undefined;
    };
    /** The node of a construct that can be what calls. */
    const ownerAt = (n: Node): GraphNode | undefined => {
      let name = "";
      if (/^(?:FunctionDeclaration|ClassDeclaration|VariableDeclarator)$/.test(n.type))
        name = isNode(n.id) && isName(n.id) ? named(n.id) : "";
      else if (/^(?:MethodDefinition|PropertyDefinition)$/.test(n.type)) name = `.${named(n.key)}`;
      return name ? madeAt(n, name) : undefined;
    };
    const add = (target: GraphNode | undefined, owner: GraphNode | undefined, n: Node) => {
      const source = owner ?? ofFile;
      if (!target || !source || source.id === target.id) return;
      // Of the file as a whole only when nothing in it was known to call this.
      const pair = `${owner ? owner.id : path} ${target.id}`;
      if (pairs.has(pair)) return;
      pairs.add(pair);
      pairs.add(`${path} ${target.id}`);
      links.push({
        ...{ source: source.id, target: target.id, relation: "calls", context: "call" },
        ...{ confidence: "EXTRACTED", confidence_score: 1, weight: 1 },
        ...{ source_file: path, source_location: lineOf(n), _origin: ORIGIN },
      });
    };
    const visit = (n: Node, above: GraphNode | undefined, around: Inner): void => {
      const owner = ownerAt(n) ?? above;
      const names = madeIn(n);
      const inner = names.length > 0 ? new Map([...around, ...names]) : around;
      const { callee, passed } = usesOf(n);
      if (callee) add(called(callee, inner), owner, n);
      for (const p of passed) {
        const target = isName(p) ? meant(String(p.name), inner) : undefined;
        if (target && isCallable(target)) add(target, owner, p);
      }
      for (const c of children(n)) visit(c, owner, inner);
    };
    // Read once more: all trees of a large repo at once are gigabytes.
    visit(parse(path, text).root, undefined, new Map());
  }
  return { links, unread: [...unread] };
}
