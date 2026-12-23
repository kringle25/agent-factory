/**
 * Whether a test file that changed still checks all it did. What was there has
 * to stay, statement by statement. Beside new code, only this may change:
 *
 *  - the title of a test;
 *  - an expected value, as long as it lets no more through, and a matcher for
 *    one that says exactly which value it is (`expected.ts`);
 *  - a list, an object or an import, which may get more, unless it is what an
 *    assertion asks about, a replacement of a module or a test's options;
 *  - a value that is waited for now.
 *
 * Everything else is refused, named here or not: the ways to keep an assertion
 * and stop it from counting have no end, so this does not look for them. New
 * code beside an old test may not end it early, change or hide a name it uses,
 * or replace what runs it (`added.ts`).
 *
 * It is a floor, not a judge: whether a new value is the right one, and what
 * the functions and modules do that a test uses, is for the two reviewers
 * (architecture section 4, step 8a).
 */
import { parseSync } from "oxc-parser";
import {
  additions,
  askedAbout,
  HOOKS,
  MOCKS,
  NewCode,
  type Problem,
  RUNS,
  sameButWaits,
} from "./added";
import { looser, stronger } from "./expected";
import {
  bare,
  chain,
  children,
  isFunction,
  isNode,
  made,
  type Node,
  nameOf,
  normal,
  rootName,
  SAYS_NOTHING,
} from "./tree";

/** One way in which a test file checks less than before. */
export interface Weaker {
  kind: "marker" | "assertion" | "unreadable";
  line?: number;
  what: string;
}

const isExpect = (call: Node): boolean =>
  call.type === "CallExpression" && nameOf(chain(call.callee as Node).root) === "expect";

class Comparison {
  private readonly known = new Map<Node, Map<Node, Problem[]>>();
  private readonly asked: Set<string>;
  private readonly code: NewCode;

  constructor(
    private readonly was: Node,
    private readonly is: Node,
    private readonly source: string,
  ) {
    this.asked = askedAbout(was);
    this.code = new NewCode(was, is);
  }

  problems(): Problem[] {
    return this.compare(this.was, this.is);
  }

  private text(n: Node): string {
    const line = this.source.slice(n.start, n.end).replace(/\s+/g, " ");
    return line.length > 100 ? `${line.slice(0, 100)}...` : line;
  }
  private gone(o: Node): Problem[] {
    return [{ kind: "assertion", old: o.start, what: `\`${this.text(o)}\` is gone` }];
  }
  private changed(o: Node, n: Node, how = "changed"): Problem[] {
    return [{ kind: "assertion", old: o.start, at: n.start, what: `\`${this.text(o)}\` ${how}` }];
  }

  /** What is wrong with `n` in the place of `o`; nothing when it checks as much. */
  private compare(o: Node, n: Node): Problem[] {
    const of = this.known.get(o) ?? new Map<Node, Problem[]>();
    this.known.set(o, of);
    const known = of.get(n);
    if (known) return known;
    const found = this.differ(bare(o), bare(n));
    of.set(n, found);
    return found;
  }

  private differ(o: Node, n: Node): Problem[] {
    if (n.type === "AwaitExpression" && o.type !== n.type)
      return this.compare(o, n.argument as Node);
    if (o.type !== n.type) return this.changed(o, n);
    switch (o.type) {
      case "CallExpression":
        return this.call(o, n);
      case "ObjectExpression":
        return this.more(o, n, this.object(o, n));
      case "ArrayExpression":
        return this.more(o, n, this.list(o, n));
      case "ImportDeclaration":
        return this.more(o, n, this.imports(o, n));
      case "VariableDeclarator":
        // `expect(ALLOWED).toContain(status)`: a longer list lets more through.
        if (this.asked.has(nameOf(o.id as Node)) && !sameButWaits(o, n)) return this.changed(o, n);
        return this.fields(o, n);
      default:
        return this.fields(o, n);
    }
  }

  /** Everything below two nodes of the same type, up to the first thing that is wrong. */
  private fields(o: Node, n: Node, skip = ""): Problem[] {
    const isBody = /^(?:Program|BlockStatement)$/.test(o.type);
    for (const key of new Set([...Object.keys(o), ...Object.keys(n)])) {
      if (SAYS_NOTHING.has(key) || key === skip) continue;
      const [a, b] = [o[key], n[key]];
      let found: Problem[] = [];
      if (isBody && key === "body") found = this.statements(a as Node[], b as Node[]);
      else if (isNode(a) && isNode(b)) found = this.compare(a, b);
      else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every(isNode))
        found = a.flatMap((x, i) => (isNode(b[i]) ? this.compare(x, b[i]) : this.changed(o, n)));
      else if (normal(a ?? null) !== normal(b ?? null)) found = this.changed(o, n);
      if (found.length > 0) return found;
    }
    return [];
  }

  /** What was added to a list, an object or an import is new code like any other. */
  private more(o: Node, n: Node, added: Node[] | null): Problem[] {
    return added ? added.flatMap((a) => this.code.problems(a)) : this.changed(o, n);
  }

  /** What `is` has beside every old element in its order, or null when one is gone. */
  private beside(was: Node[], is: Node[]): Node[] | null {
    const added: Node[] = [];
    let at = 0;
    for (const e of was) {
      while (at < is.length && this.compare(e, is[at] as Node).length > 0)
        added.push(is[at++] as Node);
      if (at++ >= is.length) return null;
    }
    return [...added, ...is.slice(at)];
  }

  private imports(o: Node, n: Node): Node[] | null {
    const [was, is] = [o.specifiers as Node[], n.specifiers as Node[]].map(
      (all) => new Map(all.map((s) => [normal(s), s])),
    ) as [Map<string, Node>, Map<string, Node>];
    // `import type` of the same names would leave the test with the globals.
    const isSame = normal({ ...o, specifiers: [] }) === normal({ ...n, specifiers: [] });
    if (!isSame || ![...was.keys()].every((s) => is.has(s))) return null;
    const added = [...is].filter(([s]) => !was.has(s)).map(([, s]) => s);
    return added.length > 0 ? [{ ...n, specifiers: added }] : [];
  }

  private list(o: Node, n: Node): Node[] | null {
    const [was, is] = [o.elements, n.elements] as [unknown[], unknown[]];
    // One that is left out is none of the nodes.
    if (!was.every(isNode) || !is.every(isNode)) return normal(o) === normal(n) ? [] : null;
    return this.beside(was, is);
  }

  private object(o: Node, n: Node): Node[] | null {
    const was = o.properties as Node[];
    const added = this.beside(was, n.properties as Node[]);
    if (!added || added.length === 0) return added;
    const plain = (p: Node) => p.type === "Property" && !p.computed;
    const keyOf = (p: Node) => String((p.key as Node).name ?? (p.key as Node).value);
    const keys = new Set(was.filter(plain).map(keyOf));
    // One that comes twice, or is worked out, could replace what is there.
    return [...was, ...added].every(plain) && !added.some((p) => keys.has(keyOf(p))) ? added : null;
  }

  private call(o: Node, n: Node): Problem[] {
    const [was, is] = [chain(o.callee as Node), chain(n.callee as Node)];
    const [before, after] = [o.arguments as Node[], n.arguments as Node[]];
    const [from, to] = [was.names.join("."), is.names.join(".")];
    const isCount = nameOf(was.root) === "expect" && from === "assertions";
    if (isCount || (isExpect(was.root) && was.names.length > 0)) {
      // What is asked about stays to the letter, but may be waited for now.
      if (!sameButWaits(was.root, is.root)) return this.changed(o, n);
      if (from !== to) return stronger(from, to, before, after) ? [] : this.changed(o, n);
      const why = looser(to, before, after);
      return why ? this.changed(o, n, why) : [];
    }
    const name = rootName(o);
    if ((RUNS.has(name) && before.length > 1) || (HOOKS.has(name) && before.some(isFunction)))
      return this.run(o, n, name);
    // One more name in a replaced module may be the one under test.
    if (MOCKS.test(name)) return normal(o) === normal(n) ? [] : this.changed(o, n);
    return this.fields(o, n);
  }

  /** `test("title", () => {})` and its kind. */
  private run(o: Node, n: Node, name: string): Problem[] {
    const [before, after] = [o.arguments as Node[], n.arguments as Node[]];
    const callee = this.compare(o.callee as Node, n.callee as Node);
    if (callee.length > 0) return callee;
    if (before.length !== after.length) return this.changed(o, n);
    const isTitle = (a: Node) => /^(?:Literal|TemplateLiteral)$/.test(a.type);
    return before.flatMap((a, i) => {
      const b = after[i] as Node;
      if (normal(a) === normal(b)) return [];
      if (i === 0 && isTitle(a) && isTitle(b)) return this.code.problems(b);
      // Anything else that is no function is an option, such as `retry` or `skip`.
      if (!isFunction(a) || a.type !== b.type) return this.changed(o, n);
      // A test may wait now. A `describe` that waits loses the tests behind that.
      if (a.async !== b.async && /^(?:describe|suite)$/.test(name)) return this.changed(o, n);
      return this.fields(a, b, "async");
    });
  }

  /** Every old statement in its order, with new ones only beside them. */
  private statements(was: Node[], is: Node[]): Problem[] {
    const found: Problem[] = [];
    const more: Node[] = [];
    let at = 0;
    for (const o of was) {
      let to = at;
      while (to < is.length && this.compare(o, is[to] as Node).length > 0) to++;
      if (to >= is.length) {
        // The one it most likely was, for the message.
        to = is.findIndex((n, i) => i >= at && this.head(n) === this.head(o));
        found.push(...(to < 0 ? this.gone(o) : this.compare(o, is[to] as Node)));
        if (found.length >= 20) return found;
        if (to < 0) continue;
      }
      more.push(...is.slice(at, to));
      at = to + 1;
    }
    more.push(...is.slice(at));
    for (const n of more) found.push(...this.code.problems(n), ...this.ends(n));
    return found;
  }

  /** What a statement is about, however the rest of it changed. */
  private head(n: Node): string {
    const e = n.type === "ExpressionStatement" ? bare(n.expression as Node) : n;
    const call = e.type === "AwaitExpression" ? bare(e.argument as Node) : e;
    if (call.type === "CallExpression") {
      const { root } = chain(call.callee as Node);
      if (RUNS.has(rootName(call))) return `test ${normal((call.arguments as Node[])[0])}`;
      return normal(root.type === "CallExpression" ? root : call.callee);
    }
    if (n.type === "ImportDeclaration") return normal(n.source);
    return made(n).join() || n.type;
  }

  /** New code after which an old statement beside it may not run. */
  private ends(n: Node, inLoop = false, inSwitch = false): Problem[] {
    if (isFunction(n) || n.type.startsWith("Class")) return [];
    const isEnd =
      /^(?:Return|Throw|Labeled)Statement$/.test(n.type) ||
      (n.type === "ContinueStatement" && !inLoop) ||
      (n.type === "BreakStatement" && !inLoop && !inSwitch);
    if (isEnd) return [{ kind: "assertion", at: n.start, what: "new code ends an old test early" }];
    const loop = inLoop || /^(?:For|While|DoWhile)/.test(n.type);
    const cases = inSwitch || n.type === "SwitchStatement";
    return children(n).flatMap((c) => this.ends(c, loop, cases));
  }
}

/** Throws naming the first thing that is no valid code. */
function read(path: string, source: string): Node {
  const { program, errors } = parseSync(path, source, { preserveParens: false });
  const error = errors[0];
  if (error) throw new Error(error.message);
  return program as unknown as Node;
}

/**
 * Every way in which a JavaScript or TypeScript test file that changed checks less than it did
 * (the TypeScript language provider, `languages/typescript.ts`).
 */
export function weakerScript(path: string, before: string | null, after: string): Weaker[] {
  let found: Problem[];
  let reading = "cannot be read";
  try {
    const is = read(path, after);
    reading = "could not be read before";
    const was = before === null ? null : read(path, before);
    reading = "cannot be compared";
    found = was ? new Comparison(was, is, before as string).problems() : additions(is, false);
  } catch (e) {
    // Also when it is nested too deep to walk through.
    return [{ kind: "unreadable", what: `${reading}: ${(e as Error).message}` }];
  }
  const lineOf = (text: string, at: number) => text.slice(0, at).split("\n").length;
  return found.map(({ kind, at, old, what }) => ({
    kind,
    ...(at === undefined ? {} : { line: lineOf(after, at) }),
    what: old === undefined ? what : `${what} (old line ${lineOf(before ?? "", old)})`,
  }));
}
