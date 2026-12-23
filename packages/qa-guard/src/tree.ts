/** What the comparison of two test files needs to know about a syntax tree. */
export interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export const words = (text: string) => new Set(text.split(" "));
export const isNode = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && typeof (v as Node).type === "string";
/** The nodes right below one, each with the name of its place. */
export const parts = (n: Node): [key: string, node: Node][] =>
  Object.entries(n).flatMap(([key, v]) =>
    (Array.isArray(v) ? v : [v]).filter(isNode).map((c): [string, Node] => [key, c]),
  );
export const children = (n: Node): Node[] => parts(n).map(([, c]) => c);
export const isFunction = (n: Node): boolean =>
  /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(n.type);

/** Where it stands, how it is quoted and its TypeScript type say nothing about what runs. */
export const SAYS_NOTHING = new Set(["start", "end", "raw", "typeAnnotation", "returnType"]);
const CAST = /^TS(?:As|Satisfies|NonNull)Expression$|^TSTypeAssertion$/;
export const bare = (n: Node): Node => (CAST.test(n.type) ? bare(n.expression as Node) : n);

/** The same for the same code, however it is laid out or quoted. */
export const normal = (v: unknown): string =>
  JSON.stringify(v, (key, x) => {
    if (SAYS_NOTHING.has(key)) return undefined;
    if (typeof x === "bigint") return `${x}n`;
    return isNode(x) ? bare(x) : x;
  }) ?? "";

/** `a.b["c"]` as its root and names; a computed name that is no text is "[]". */
export function chain(node: Node): { root: Node; names: string[] } {
  const names: string[] = [];
  let root = bare(node);
  while (root.type === "MemberExpression" || root.type === "ChainExpression") {
    if (root.type === "MemberExpression") {
      const p = root.property as Node;
      if (!root.computed) names.unshift(String(p.name));
      else names.unshift(typeof p.value === "string" ? p.value : "[]");
    }
    root = bare((root.object ?? root.expression) as Node);
  }
  return { root, names };
}
export const nameOf = (n: Node): string => (n.type === "Identifier" ? String(n.name) : "");
/** The name an expression starts with, also through the calls in it. */
export function deepRoot(n: Node): string {
  let { root } = chain(n);
  while (root.type === "CallExpression" || root.type === "TaggedTemplateExpression")
    root = chain((root.callee ?? root.tag) as Node).root;
  return nameOf(root);
}
/** The name a call starts with, also through `test.each(table)(...)`. */
export const rootName = (call: Node): string => deepRoot(call.callee as Node);

/** The names that a pattern binds. */
export function bound(p: Node): string[] {
  if (p.type === "Identifier") return [String(p.name)];
  const inner =
    p.type === "Property" ? p.value : p.type === "AssignmentPattern" ? p.left : undefined;
  return isNode(inner) ? bound(inner) : children(p).flatMap(bound);
}
/** The names that a declaration makes. */
export function made(n: Node): string[] {
  if (n.type === "VariableDeclaration")
    return (n.declarations as Node[]).flatMap((d) => bound(d.id as Node));
  if (/^Import.*Specifier$/.test(n.type)) return bound(n.local as Node);
  return n.type.endsWith("Declaration") && isNode(n.id) ? bound(n.id) : [];
}
