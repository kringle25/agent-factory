/**
 * Whether an assertion with another matcher or another expected value still
 * asks for as much. Only the matchers named here may have another value: one
 * that nobody thought of may let more through, and is refused.
 */
import { bare, type Node, normal, parts, words } from "./tree";

/** These say exactly which value it is, so each may take the place of one that says less. */
const EXACT = words("toBe toEqual toStrictEqual toBeNull toBeTrue toBeFalse");
const LESS = words(
  "toBeDefined toBeTruthy toBeFalsy toBeInstanceOf toBeTypeOf toBeArray toBeObject toBeString toBeNumber toBeGreaterThan toBeGreaterThanOrEqual toBeLessThan toBeLessThanOrEqual toContain toMatch toMatchObject toStartWith toEndWith toHaveProperty toHaveLength toBeCloseTo",
);
export const stronger = (was: string, is: string, before: Node[], after: Node[]): boolean =>
  EXACT.has(is) &&
  (LESS.has(was) || (EXACT.has(was) && is !== "toEqual")) &&
  isWritten(before, after);

/** Another value is as exact as the old one. */
const VALUE = words(
  "toBe toEqual toStrictEqual toHaveLength toHaveBeenCalledTimes toHaveBeenCalledWith toHaveBeenLastCalledWith toHaveBeenNthCalledWith",
);
const ATLEAST = words("toBeGreaterThan toBeGreaterThanOrEqual assertions");
const ATMOST = words("toBeLessThan toBeLessThanOrEqual");
const PART = words("toContain toMatch toStartWith toEndWith toThrow toThrowError");

const numberOf = (n: Node | undefined): number => {
  if (n?.type === "UnaryExpression" && n.operator === "-") return -numberOf(n.argument as Node);
  return typeof n?.value === "number" ? n.value : Number.NaN;
};
const textOf = (n: Node | undefined): string | null => {
  if (typeof n?.value === "string") return n.value;
  const [only, more] = (n?.type === "TemplateLiteral" ? n.quasis : []) as Node[];
  return only && !more ? (only.value as { cooked: string }).cooked : null;
};

const WRITTEN_OUT =
  /^(?:Literal|ArrayExpression|ObjectExpression|Property|SpreadElement|TemplateLiteral|TemplateElement|UnaryExpression)$/;
interface Piece {
  at: string;
  code: string;
}
/** What is sorted in `[2, 1].sort()`, which says as much as that does; any other node as it is. */
const unsorted = (b: Node): Node => {
  const callee = b.type === "CallExpression" ? (b.callee as Node) : null;
  if (callee?.type !== "MemberExpression" || callee.computed) return b;
  const isSort = /^(?:sort|toSorted)$/.test(String((callee.property as Node).name));
  return isSort && (b.arguments as Node[]).length === 0 ? bare(callee.object as Node) : b;
};
/** What of an expected value is not written out: every name and call in it, and where. */
const unwritten = (n: Node, at: string): Piece[] => {
  const b = unsorted(bare(n));
  if (!WRITTEN_OUT.test(b.type)) return [{ at, code: normal(b) }];
  return parts(b).flatMap(([key, c], i) =>
    key === "key" && !b.computed
      ? []
      : unwritten(c, `${at}/${c.type === "Property" ? normal(c.key) : i}`),
  );
};
/**
 * `toBe(result)` would compare the code with itself. `expect.any(String)` is
 * as open as it was only where it was.
 */
function isWritten(before: Node[], after: Node[]): boolean {
  const all = (args: Node[]) => args.flatMap((n, i) => unwritten(n, String(i)));
  const was = all(before);
  const isOpen = (p: Piece) => p.code.includes('"name":"expect"');
  return all(after).every((p) =>
    was.some((w) => w.code === p.code && (w.at === p.at || !isOpen(p))),
  );
}

/** Whether `toMatchObject(n)` asks about everything that `toMatchObject(o)` did. */
function covers(o: Node, n: Node): boolean {
  const [was, is] = [bare(o), bare(n)];
  if (normal(was) === normal(is)) return true;
  const isGroup = (x: Node) => /^(?:Object|Array)Expression$/.test(x.type);
  // `{}` matches every object.
  if (!isGroup(was) || was.type !== is.type) return !isGroup(was) && !isGroup(is);
  const of = (x: Node) => parts(x).map(([, c]) => c);
  if (was.type === "ArrayExpression")
    return (
      of(was).length === of(is).length && of(was).every((x, i) => covers(x, of(is)[i] as Node))
    );
  return of(was).every((p) =>
    of(is).some((q) =>
      p.type === "Property" && q.type === "Property" && !p.computed && !q.computed
        ? normal(p.key) === normal(q.key) && covers(p.value as Node, q.value as Node)
        : normal(p) === normal(q),
    ),
  );
}

/** Why a new expected value lets more through than the old one, or null. */
export function looser(matcher: string, before: Node[], after: Node[]): string | null {
  if (normal(before) === normal(after)) return null;
  // Turned around, what asks for more lets more through.
  if (/(?:^|\.)not\./.test(matcher)) return "rules out something else";
  if (after.length < before.length) return "says less than before";
  if (!isWritten(before, after)) return "has an expected value that is not written out";
  const [b, a] = [before[0], after[0]];
  const name = matcher.split(".").at(-1) as string;
  if (VALUE.has(name)) return null;
  if (ATLEAST.has(name) || ATMOST.has(name)) {
    const [was, is] = [numberOf(b), numberOf(a)];
    return (ATLEAST.has(name) ? is >= was : is <= was)
      ? null
      : "has a limit that lets more through";
  }
  if (name === "toBeCloseTo") {
    const digits = (args: Node[]) => (args[1] ? numberOf(args[1]) : 2);
    return digits(after) >= digits(before) ? null : "compares fewer digits";
  }
  // With a value it says which one; without, a shorter path asks for less.
  if (name === "toHaveProperty") return before.length > 1 ? null : "asks for another property";
  if (name === "toMatchObject")
    return b && a && covers(b, a) ? null : "leaves out something it asked about";
  if (PART.has(name)) {
    const [was, is] = [textOf(b), textOf(a)];
    if (was !== null && is !== null)
      return is.length >= was.length && !was.includes(is) ? null : "asks for less text";
    const isNumber = !Number.isNaN(numberOf(b)) && !Number.isNaN(numberOf(a));
    return isNumber ? null : "asks for something else";
  }
  return "has another value, and nothing says that it is as exact";
}
