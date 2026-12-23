/**
 * One comparison for every language read with tree-sitter (Go, Rust, Python, PHP, HCL). It says
 * what may change, never what may not: a test file may only grow, and only by new tests.
 *
 *  - Every old item of the file stays exactly as it was, character for character and in order:
 *    each test, helper, data table, decorator, attribute, comment and file-level statement. A
 *    comment or attribute belongs to the item after it. A class or module is compared by its
 *    header, and its members by the same rule.
 *  - What may be added: a test under a name new to its class or module, an import that binds
 *    only names the file did not use, a class or module under a new name, and the comments and
 *    attributes on those. Anything else new beside the old tests is refused.
 *  - New code may not do what each language names as reaching past itself: a skip, a hook that
 *    runs around other tests, ending the process, replacing what another test calls.
 *  - A new file may hold only imports, tests, classes and definitions at its top level.
 *
 * So an old test in these languages may not change at all, where the TypeScript rules let a
 * stronger expected value through: a person unlocks a change a ticket needs. It is a floor, not
 * a judge, as the TypeScript rules are: the reviewers read what it lets through. A file that
 * does not parse is unreadable.
 */
import { Language, type Node, Parser, type Tree } from "web-tree-sitter";
import type { Weaker } from "../assertions";

/** Where new code is: in a file that existed, or in a new one, by its path. */
interface Place {
  path: string;
  isNewFile: boolean;
  /** Inside a class or module that is itself new: its hooks run around its own new tests only. */
  inNewBox: boolean;
}

/** What a language tells the comparison about its syntax tree. */
export interface TreeRules {
  /** The grammar's file, imported from its package with `{ type: "file" }`. */
  grammar: string;
  /** Where the file's items are, when that is not the root. */
  top?(root: Node): Node;
  /** The node whose children are the members of this item, when it is a class or a module. */
  bodyOf(n: Node): Node | null;
  /** The name of the test this item is, or null. `prefix` is its comments and attributes. */
  testName(n: Node, prefix: readonly Node[]): string | null;
  /** The names an import binds; null when this item is no import. A glob binds `*`. */
  binds(n: Node): string[] | null;
  /** A comment or attribute, which belongs to the item after it. */
  isPrefix(n: Node): boolean;
  /** Why this node may not be in new code (a skip, a hook, an exit...); null when it may. */
  forbidden(n: Node, prefix: readonly Node[], place: Place): string | null;
  /** Whether a new import is an old one that grew: the same source, every old part kept. */
  grows?(old: Node, now: Node): boolean;
  /** Whether an item may stand at the top level of a new file. */
  mayOpenAFile(n: Node): boolean;
  /** Names the language reads alike (Python's NFKC, PHP's case), written one way. */
  name?(text: string): string;
}

const isComment = (n: Node) => n.type.includes("comment");

interface Unit {
  prefix: Node[];
  item: Node;
  /** What it is matched by: a test's name, a container's header, or else all of its text. */
  key: string;
  print: string;
  test: string | null;
  body: Node | null;
}

/** The text of an item without its body's, for a class or module. */
function headerText(item: Node, body: Node | null, source: string): string {
  if (!body) return item.text;
  return (
    source.slice(item.startIndex, body.startIndex) + source.slice(body.endIndex, item.endIndex)
  );
}

function unitsOf(list: Node, r: TreeRules, source: string): Unit[] {
  const units: Unit[] = [];
  let prefix: Node[] = [];
  for (const n of list.namedChildren) {
    if (!n) continue;
    if (r.isPrefix(n) || isComment(n)) {
      prefix.push(n);
      continue;
    }
    const body = r.bodyOf(n);
    const test = body ? null : r.testName(n, prefix);
    // Exact text: a grammar can hide what changes a program (indentation, a heredoc's closing
    // marker, an encoding line), and an old item may not change at all, so nothing is left out.
    const print = JSON.stringify([...prefix.map((p) => p.text), headerText(n, body, source)]);
    const key =
      test !== null ? `test\u0000${test}` : body ? `box\u0000${print}` : `item\u0000${print}`;
    units.push({ prefix, item: n, key, print, test, body });
    prefix = [];
  }
  // What trails the last item: attributes are kept as a unit of their own; plain comments may go
  // with whatever is appended after them.
  const kept = prefix.filter((p) => !isComment(p));
  if (kept.length > 0) {
    const print = JSON.stringify(kept.map((p) => p.text));
    units.push({
      prefix: [],
      item: kept[kept.length - 1] as Node,
      key: `tail\u0000${print}`,
      print,
      test: null,
      body: null,
    });
  }
  return units;
}

const shown = (n: Node) => {
  const line = n.text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 80)}...` : line;
};

/** The name a class or module declares, through a decorator or attribute wrapper. */
function declaredName(n: Node): string | null {
  const own = n.childForFieldName("name");
  if (own) return own.text;
  const inner = n.childForFieldName("definition");
  if (inner) return declaredName(inner);
  // Go's `type T struct{}` names it in its one spec; more specs than one name more than one.
  const specs = n.namedChildren.filter((c) => c?.type.endsWith("_spec"));
  return specs.length === 1 && specs[0] ? declaredName(specs[0]) : null;
}

/** Every name in a tree: the identifier-like leaves, strings and comments aside. */
function identifiers(n: Node, r: TreeRules): Set<string> {
  const out = new Set<string>();
  const visit = (m: Node) => {
    if (isComment(m) || m.type.includes("string")) return;
    if (m.childCount === 0 && /identifier|name|variable/.test(m.type)) out.add(nameOf(m.text, r));
    for (const c of m.children) if (c) visit(c);
  };
  visit(n);
  return out;
}

const nameOf = (text: string, r: TreeRules) => {
  const plain = text.replace(/^\$/, "").normalize("NFKC");
  return r.name ? r.name(plain) : plain;
};

class Comparison {
  readonly found: Weaker[] = [];
  constructor(
    private readonly r: TreeRules,
    private readonly oldNames: Set<string>,
    private readonly source: string,
    private readonly place: Place,
  ) {}

  private at(n: Node): { line: number } {
    return { line: n.startPosition.row + 1 };
  }

  /** Every node of new code, with the comments and attributes before each: none may be forbidden. */
  checkNew(unit: Unit): void {
    const place = { ...this.place, inNewBox: this.place.inNewBox || unit.body !== null };
    const visit = (m: Node, prefix: readonly Node[]) => {
      const why = this.r.forbidden(m, prefix, place);
      if (why) this.found.push({ kind: "marker", ...this.at(m), what: `\`${shown(m)}\`: ${why}` });
      let before: Node[] = [];
      for (const c of m.namedChildren) {
        if (!c) continue;
        visit(c, before);
        before = this.r.isPrefix(c) || isComment(c) ? [...before, c] : [];
      }
    };
    for (const p of unit.prefix) visit(p, []);
    visit(unit.item, unit.prefix);
  }

  private added(unit: Unit, oldTests: Set<string>): void {
    const { item } = unit;
    if (unit.test !== null) {
      if (oldTests.has(nameOf(unit.test, this.r)))
        this.found.push({
          kind: "assertion",
          ...this.at(item),
          what: `a second \`${unit.test}\` beside the old one: the runner keeps one of them`,
        });
      this.checkNew(unit);
      return;
    }
    const bound = this.r.binds(item);
    const name = declaredName(item);
    // An import of only new names, or a class or module under a new name, whose contents are
    // checked as new code. A helper, fixture or data provider is refused even under a new name:
    // a runner reaches names by convention (setUp, run, load_tests), by string (a fixture's
    // `name=`, usefixtures) and at load (a package var), so a new name proves nothing.
    if (
      (bound && bound.length > 0 && bound.every((b) => this.isFresh(b))) ||
      (bound === null && unit.body !== null && name !== null && this.isFresh(name))
    ) {
      this.checkNew(unit);
      return;
    }
    this.found.push({
      kind: "assertion",
      ...this.at(item),
      what: `\`${shown(item)}\` is new beside the old tests, and only new tests may be added`,
    });
  }

  private isFresh(name: string): boolean {
    return name !== "*" && !this.oldNames.has(nameOf(name, this.r));
  }

  /** An old import that grew by new names from the same place; its new names are checked. */
  private grew(old: Unit, now: Unit): boolean {
    const was = this.r.binds(old.item);
    const is = this.r.binds(now.item);
    if (!was || !is || !this.r.grows?.(old.item, now.item)) return false;
    if (!was.every((b) => is.includes(b))) return false;
    for (const b of is.filter((b) => !was.includes(b)))
      if (!this.isFresh(b))
        this.found.push({
          kind: "assertion",
          ...this.at(now.item),
          what: `the import now binds \`${b}\`, a name the old tests use`,
        });
    // What it grew by is new code: an alias for os, say.
    this.checkNew(now);
    return true;
  }

  /** Old and new items of one list: the old in order, each unchanged; the new allowed or not. */
  compare(was: Node, is: Node, oldSource: string): void {
    const olds = unitsOf(was, this.r, oldSource);
    const news = unitsOf(is, this.r, this.source);
    // As the language reads names: Python's `test_ａ` is `test_a`, and binds over it.
    const oldTests = new Set(
      olds.flatMap((u) => (u.test === null ? [] : [nameOf(u.test, this.r)])),
    );
    const matched = new Set<Unit>();
    let from = 0;
    for (const old of olds) {
      let i = news.findIndex((n, j) => j >= from && n.key === old.key);
      if (i < 0) i = news.findIndex((n, j) => j >= from && !matched.has(n) && this.grew(old, n));
      if (i < 0) {
        this.found.push({
          kind: "assertion",
          what:
            old.test !== null
              ? `the test \`${old.test}\` is gone, or moved before an old item`
              : `\`${shown(old.item)}\` is gone or changed (old line ${old.item.startPosition.row + 1})`,
        });
        continue;
      }
      const now = news[i] as Unit;
      matched.add(now);
      from = i + 1;
      if (old.test !== null && now.print !== old.print)
        this.found.push({
          kind: "assertion",
          ...this.at(now.item),
          what: `the old test \`${old.test}\` changed, and an old test may only stay as it was`,
        });
      if (old.body && now.body) this.compare(old.body, now.body, oldSource);
    }
    for (const n of news) if (!matched.has(n)) this.added(n, oldTests);
  }

  /** A new file: what opens it, and all of it as new code. */
  wholeNew(root: Node): void {
    for (const unit of unitsOf(root, this.r, this.source)) {
      if (!this.r.mayOpenAFile(unit.item))
        this.found.push({
          kind: "marker",
          ...this.at(unit.item),
          what: `\`${shown(unit.item)}\` runs when the file is loaded, beside every other test`,
        });
      this.checkNew(unit);
    }
  }
}

let started: Promise<void> | null = null;
const parsers = new Map<string, Promise<Parser>>();

/** One parser per grammar, kept while it works; one that failed to load is tried again next time. */
function parserFor(grammar: string): Promise<Parser> {
  let parser = parsers.get(grammar);
  if (!parser) {
    started ??= Parser.init().catch((e: unknown) => {
      started = null;
      throw e;
    });
    parser = started.then(async () => {
      const p = new Parser();
      p.setLanguage(await Language.load(grammar));
      return p;
    });
    parser.catch(() => parsers.delete(grammar));
    parsers.set(grammar, parser);
  }
  return parser;
}

/** Where a tree first goes wrong, for a message. */
function firstError(n: Node): Node | null {
  if (n.type === "ERROR" || n.isMissing) return n;
  for (const c of n.children) {
    const e = c?.hasError ? firstError(c) : null;
    if (e) return e;
  }
  return null;
}

/** Every way a test file in this language checks less than it did. */
export async function weakerTree(
  r: TreeRules,
  path: string,
  before: string | null,
  after: string,
): Promise<Weaker[]> {
  let parser: Parser;
  try {
    parser = await parserFor(r.grammar);
  } catch (e) {
    // The guard's own install, not the file: said as such, and still a refusal.
    return [
      { kind: "unreadable", what: `the guard could not load its grammar: ${(e as Error).message}` },
    ];
  }
  const trees: Tree[] = [];
  try {
    const parse = (source: string, which: string): Node => {
      const tree = parser.parse(source);
      if (!tree) throw new Error(`${which} could not be parsed`);
      trees.push(tree);
      if (tree.rootNode.hasError) {
        const e = firstError(tree.rootNode);
        const where = e ? ` at line ${e.startPosition.row + 1}` : "";
        throw new Error(`${which} has a syntax error${where}`);
      }
      return r.top ? r.top(tree.rootNode) : tree.rootNode;
    };
    const is = parse(after, "it");
    const was = before === null ? null : parse(before, "it before");
    const place = { path, isNewFile: was === null, inNewBox: false };
    const comparison = new Comparison(r, was ? identifiers(was, r) : new Set(), after, place);
    if (was) comparison.compare(was, is, before as string);
    else comparison.wholeNew(is);
    return comparison.found;
  } catch (e) {
    return [{ kind: "unreadable", what: `cannot be read: ${(e as Error).message}` }];
  } finally {
    for (const t of trees) t.delete();
  }
}
