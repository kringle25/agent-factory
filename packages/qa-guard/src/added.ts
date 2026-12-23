/**
 * Whether new test code leaves alone what old tests run on. It cannot know
 * what a function does that new code calls or a module that it imports: that
 * is for the reviewers.
 */
import {
  bare,
  bound,
  chain,
  children,
  deepRoot,
  isFunction,
  isNode,
  made,
  type Node,
  nameOf,
  normal,
  parts,
  rootName,
  words,
} from "./tree";

/** `at` is in the new file, `old` in the old one. */
export interface Problem {
  kind: "marker" | "assertion";
  at?: number;
  old?: number;
  what: string;
}

const RUNNERS = /^(?:bun:test|vitest|@playwright\/test|@jest\/globals|node:test)$/;
export const RUNS = words("test it describe suite");
export const HOOKS = words("beforeEach beforeAll afterEach afterAll");
const MARKERS = words("skip only todo fixme failing skipIf todoIf runIf failingIf if fail fails");
const SWITCHED = words("xit xtest xdescribe fit ftest fdescribe");
export const MOCKS = /^(?:mock|vi|jest)$/;
const GLOBAL = /^(?:globalThis|global|window|self)$/;
const ENDS = /^(?:exit|exitCode|abort|reallyExit|kill|\[\])$/;

/** Calls with which new code changes what an old test sees, on anything but a mock of its own. */
const REPLACES =
  /^(?:spyOn|stubGlobal|stubEnv|useFakeTimers|setSystemTime|(?:clear|reset|restore)AllMocks|mock(?:Clear|Reset|Restore|Return|Resolved|Rejected|Implementation|Name).*)$/;
const REPLACES_IN = /^(?:assign|define.*|set.*|deleteProperty|getPrototypeOf)$/;
/** All of JavaScript's own ways to change a list in place. */
const MUTATES = /^(?:copyWithin|fill|pop|push|reverse|shift|sort|splice|unshift)$/;
/** Those of a Map or a Set. A database has calls of these names too, but they are waited for. */
const MUTATES_SET = /^(?:add|clear|delete|set)$/;

/** What an expression starts from, with `globalThis.x` as `x`. */
function reach(n: Node): { root: Node; of: string; names: string[]; isGlobal: boolean } {
  const { root, names } = chain(n);
  let of = nameOf(root);
  const isGlobal = GLOBAL.test(of) && names.length > 0;
  while (GLOBAL.test(of) && names.length > 0) of = names.shift() as string;
  return { root, of, names, isGlobal };
}

/** The names that code makes; `alias` has those that may stand for something older. */
interface Made {
  all: Set<string>;
  alias: Set<string>;
  /** Whether `this` is an object of a class in it. */
  isClass?: boolean;
}
const FRESH =
  /^(?:Object|Array|New|Call|Function|ArrowFunction|Class|Unary|Binary|Update)Expression$|Literal$/;
function madeIn(tree: Node): Made {
  const m: Made = { all: new Set(), alias: new Set() };
  const isFresh = (v: Node): boolean => {
    const b = bare(v);
    return b.type === "AwaitExpression" ? isFresh(b.argument as Node) : FRESH.test(b.type);
  };
  const walk = (n: Node): void => {
    for (const name of made(n)) m.all.add(name);
    if (n.type === "VariableDeclarator" && isNode(n.init) && !isFresh(n.init))
      for (const name of bound(n.id as Node)) m.alias.add(name);
    if (n.type === "AssignmentExpression" && !isFresh(n.right as Node))
      for (const name of bound(n.left as Node)) m.alias.add(name);
    if (/^For(?:Of|In)Statement$/.test(n.type))
      for (const name of made(n.left as Node)) m.alias.add(name);
    for (const c of children(n)) walk(c);
  };
  walk(tree);
  return m;
}

/** What a runner hands to tests and hooks, as `done` or a context. A table's rows are no such thing. */
function handed(tree: Node): Set<string> {
  const names = new Set<string>();
  const walk = (n: Node): void => {
    if (n.type === "CallExpression" && (RUNS.has(rootName(n)) || HOOKS.has(rootName(n)))) {
      const isTable = /^(?:CallExpression|TaggedTemplateExpression)$/.test((n.callee as Node).type);
      if (!isTable)
        for (const f of (n.arguments as Node[]).filter(isFunction))
          for (const p of f.params as Node[]) if (nameOf(p)) names.add(nameOf(p));
    }
    for (const c of children(n)) walk(c);
  };
  walk(tree);
  return names;
}

/** New code in an old test file. */
export class NewCode {
  /** Every name the old file uses. */
  private readonly names = new Set<string>();
  private readonly made: Made;
  private readonly handed: Set<string>;
  private readonly handedBefore: Set<string>;

  constructor(was: Node, is: Node) {
    const use = (n: Node): void => {
      if (n.type === "Identifier") this.names.add(String(n.name));
      for (const [key, c] of parts(n)) if (n.computed || !/^(?:property|key)$/.test(key)) use(c);
    };
    use(was);
    this.made = madeIn(is);
    this.handed = handed(is);
    this.handedBefore = handed(was);
  }

  /** Whether it can change what the old code beside it does. */
  problems(tree: Node): Problem[] {
    const found = additions(tree, true, this.handed);
    const no = (n: Node, what: string) => found.push({ kind: "assertion", at: n.start, what });

    /** `local`: what the function around it makes itself. */
    const walk = (n: Node, place: string, sameScope: boolean, local: Made | null): void => {
      const owns = (name: string, isWhole: boolean): boolean => {
        const own = local?.all.has(name) ? local : this.made;
        if (own === this.made && this.names.has(name)) return false;
        return own.all.has(name) && (isWhole || !own.alias.has(name));
      };
      if (n.type === "ImportDeclaration" && (n.specifiers as Node[]).length === 0)
        no(n, "a new import that only runs something");

      const isLoop = /^For(?:Of|In)Statement$/.test(n.type);
      const target =
        n.type === "AssignmentExpression" ||
        (isLoop && (n.left as Node).type !== "VariableDeclaration")
          ? n.left
          : n.type === "UpdateExpression" || n.operator === "delete"
            ? n.argument
            : null;
      if (isNode(target)) {
        const { root, of, isGlobal } = reach(target);
        const isWhole = bare(target) === root;
        const isOwnThis = root.type === "ThisExpression" && local?.isClass;
        if (!isOwnThis)
          for (const name of isWhole ? bound(root) : [of])
            if (isGlobal || !owns(name, isWhole))
              no(n, `new code changes \`${name || "this"}\`, which old tests may use`);
      }

      if (n.type === "CallExpression") {
        const { root, of, names } = reach(n.callee as Node);
        const name = names.at(-1) ?? of;
        const isOwn = names.length > 0 && (owns(of, false) || isNewMock(root));
        const isSet = MUTATES_SET.test(name) && place === "expression";
        const isChange =
          (names.length > 0 && of !== "" && (MUTATES.test(name) || isSet)) || REPLACES.test(name);
        const inObject = /^(?:Object|Reflect)$/.test(of) && REPLACES_IN.test(name);
        if (inObject || (isChange && !isOwn)) no(n, `new code beside old tests calls \`${name}\``);
        if (!local && of === "expect" && /^(?:assertions|hasAssertions)$/.test(name))
          no(n, "new code says how many assertions an old test has");
      }
      if (n.type === "Identifier" && !local?.all.has(String(n.name)))
        if (
          this.handedBefore.has(String(n.name)) &&
          !/^(?:property|key|object|params|id)$/.test(place)
        )
          no(n, `new code uses \`${n.name}\`, which can end an old test`);

      if (sameScope || (n.kind === "var" && !local))
        for (const name of made(n))
          if (this.names.has(name)) no(n, `new code gives \`${name}\` another meaning`);
      const inside = sameScope && !/^(?:Block|For|Switch)/.test(n.type) && !isFunction(n);
      const isClass = n.type.startsWith("Class");
      const own = isClass
        ? { ...(local ?? madeIn(n)), isClass }
        : (local ?? (isFunction(n) ? madeIn(n) : null));
      for (const [key, c] of parts(n)) walk(c, key, inside, own);
    };
    walk(tree, "", true, null);
    return found;
  }
}

/** `mock(...)`, `vi.fn(...)`: one that nobody else has. */
function isNewMock(call: Node): boolean {
  if (call.type !== "CallExpression") return false;
  const { of, names } = reach(call.callee as Node);
  return /^(?:mock|(?:vi|jest)\.fn)$/.test([of, ...names].join("."));
}

/** What new test code may not have anywhere; `beside` is for code in an old file. */
export function additions(tree: Node, beside: boolean, given = handed(tree)): Problem[] {
  const found: Problem[] = [];
  const marker = (n: Node, name: string) =>
    found.push({ kind: "marker", at: n.start, what: `a new \`${name}\`` });
  const no = (n: Node, what: string) => found.push({ kind: "assertion", at: n.start, what });

  const imports = (n: Node): void => {
    const from = String((n.source as Node).value);
    if (/^(?:node:)?process$/.test(from)) no(n, "`process` is used under another name");
    for (const s of n.specifiers as Node[]) {
      const local = nameOf(s.local as Node);
      const name = isNode(s.imported) ? nameOf(s.imported) : "";
      if ((RUNS.has(local) || local === "expect") && !RUNNERS.test(from))
        no(n, `\`${local}\` comes from somewhere else`);
      const isPlain = s.type === "ImportDefaultSpecifier" ? RUNS.has(local) : name === local;
      if (RUNNERS.test(from) && !isPlain) no(n, `\`${from}\` is used under another name`);
      if (SWITCHED.has(name)) marker(s, name);
    }
  };
  const member = (n: Node, place: string): void => {
    const { of, names } = reach(n);
    const [first, last] = [names[0] as string, names.at(-1) as string];
    const runner = RUNS.has(of) ? of : deepRoot(n);
    if (RUNS.has(runner) && (MARKERS.has(last) || last === "[]")) marker(n, `${runner}.${last}`);
    if (given.has(of) && MARKERS.has(last) && place === "callee") marker(n, `${of}.${last}`);
    if (of === "[]" || (of === "process" && ENDS.test(first)))
      no(n, "new code ends the test process");
    if (of === "expect" && /^(?:extend|addEqualityTesters|\[\])$/.test(first))
      no(n, "new code replaces matchers");
    // All but `fn` acts on what old tests share.
    if (beside && MOCKS.test(of) && names.length > 0 && first !== "fn")
      no(n, `new code beside old tests calls \`${of}.${first}\``);
  };
  const call = (n: Node): void => {
    const { of, names } = reach(n.callee as Node);
    const name = names.at(-1) ?? of;
    if (name === "eval" || (name === "Function" && names.length === 0)) no(n, "new code runs text");
    const [arg] = (n.arguments ?? []) as Node[];
    if (name === "require" && RUNNERS.test(String(arg?.value)))
      no(n, "what runs the tests is used under another name");
    if (RUNS.has(rootName(n)))
      for (const o of n.arguments as Node[])
        if (o.type === "ObjectExpression")
          for (const p of o.properties as Node[]) {
            const key = isNode(p.key) ? String(p.key.name ?? p.key.value) : "";
            if (MARKERS.has(key)) marker(p, `${key}:`);
          }
  };
  const name = (n: Node, place: string): void => {
    const it = String(n.name);
    if (SWITCHED.has(it) && place === "callee") marker(n, it);
    const isAlone = !/^(?:callee|object|tag)$/.test(place);
    const isGiven = /^(?:init|right|value|elements)$/.test(place);
    if (
      (isAlone && (RUNS.has(it) || it === "expect" || it === "process")) ||
      (isGiven && (MOCKS.test(it) || GLOBAL.test(it) || it === "eval")) ||
      (/^(?:init|right)$/.test(place) && /^(?:Object|Reflect)$/.test(it))
    )
      no(n, `\`${it}\` is used under another name`);
  };

  const walk = (n: Node, place: string): void => {
    if (n.type === "ImportDeclaration") {
      imports(n);
      return;
    }
    if (n.type === "ImportExpression" && RUNNERS.test(String((n.source as Node).value)))
      no(n, "what runs the tests is used under another name");
    if (n.type === "MemberExpression") member(n, place);
    if (/^(?:Call|New)Expression$/.test(n.type)) call(n);
    if (n.type === "Identifier" && place !== "name") name(n, place);
    if (n.type === "AssignmentExpression") {
      const { of } = reach(n.left as Node);
      if (RUNS.has(of) || of === "expect") no(n, "new code changes what runs the tests");
    }
    for (const [key, c] of parts(n))
      walk(c, /^(?:property|key)$/.test(key) && !n.computed ? "name" : key);
  };
  walk(tree, "");
  return found;
}

/** Names of which an assertion asks: `expect(NAME...)`. */
export function askedAbout(tree: Node): Set<string> {
  const asked = new Set<string>();
  const walk = (n: Node): void => {
    const [arg] = (n.type === "CallExpression" ? n.arguments : []) as Node[];
    if (arg && nameOf(bare(n.callee as Node)) === "expect") asked.add(nameOf(chain(arg).root));
    for (const c of children(n)) walk(c);
  };
  walk(tree);
  asked.delete("");
  return asked;
}

/** The same code, apart from what is waited for now and was not. */
export function sameButWaits(o: unknown, n: unknown): boolean {
  if (Array.isArray(o) && Array.isArray(n))
    return o.length === n.length && o.every((x, i) => sameButWaits(x, n[i]));
  if (!isNode(o) || !isNode(n)) return normal(o ?? null) === normal(n ?? null);
  const [was, is] = [bare(o), bare(n)];
  if (is.type === "AwaitExpression" && was.type !== is.type) return sameButWaits(was, is.argument);
  return (
    was.type === is.type &&
    [...new Set([...Object.keys(was), ...Object.keys(is)])].every(
      (k) => /^(?:start|end|raw|typeAnnotation|returnType)$/.test(k) || sameButWaits(was[k], is[k]),
    )
  );
}
