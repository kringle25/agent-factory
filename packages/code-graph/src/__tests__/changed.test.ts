import { expect, test } from "bun:test";
import { changedNames, usersOf } from "../changed";
import type { Graph } from "../graph";

const BEFORE = `import { x } from "./x";
export const A = 1, B = 2;
export function same() { return x; }
function changed() { return 1; }
export type T = string;
export class C {
  one() { return 1; }
  two() { return 2; }
}
export default function main() {}
`;

test("names what is different or gone, down to the method", () => {
  const after = BEFORE.replace("B = 2", "B = 3")
    .replace("changed() { return 1; }", "changed() { return 2; }")
    .replace("string", "number")
    .replace("return 2; }\n}", "return 3; }\n}")
    .replace("main()", "main(a: string)")
    .replace("./x", "./y");
  expect(changedNames("a.ts", BEFORE, after)).toEqual(["B", "changed", "T", "C", ".two", "main"]);
  expect(changedNames("a.ts", BEFORE, BEFORE)).toEqual([]);
  // New names have no users yet.
  expect(changedNames("a.ts", BEFORE, `${BEFORE}export const fresh = 1;`)).toEqual([]);
  expect(changedNames("a.ts", BEFORE, null)).toEqual([
    "A",
    "B",
    "same",
    "changed",
    "T",
    "C",
    ".one",
    ".two",
    "main",
  ]);
});

test("how it is given out counts too", () => {
  const before = `import { x } from "./x";
export function f() {}
const g = 1, h = 2;
export const i = 3;
export { g as G, h as "a b" };
export { y, z as Z } from "./y";
export * from "./all";
export default x;
`;
  const after = (from: string, to: string) =>
    changedNames("a.ts", before, before.replace(from, to));
  expect(after("export function", "function")).toEqual(["f"]);
  expect(after("export const", "const")).toEqual(["i"]);
  expect(after("g as G, ", "")).toEqual(["g"]);
  expect(after("g as G", "g")).toEqual(["g"]);
  expect(after("y, ", "")).toEqual(["y"]);
  expect(after('"./y"', '"./z"')).toEqual(["y", "Z"]);
  expect(after('export * from "./all";', "")).toEqual(["*"]);
  expect(after("default x", "default 1")).toEqual(["x"]);
});

test("a member of a class goes by its name, if others can use it by one", () => {
  const before = `class C { "a b"() { return 1; } [k]() { return 1; } #own = 1; }`;
  expect(changedNames("a.ts", before, before.replaceAll("1", "2"))).toEqual(["C", ".a b"]);
});

test("each of several declarations of one name counts", () => {
  const before = "function f(a: string): void;\nfunction f(a: unknown) {}";
  expect(changedNames("a.ts", before, before.replace("string", "number"))).toEqual(["f"]);
});

test("says when it is no valid code", () => {
  expect(() => changedNames("a.ts", "const = 1", "")).toThrow("a.ts: ");
  expect(() => changedNames("a.ts", "", "const = 1")).toThrow("a.ts: ");
});

const node = (file: string, label: string) => ({
  ...{ id: `${file}#${label}`, label, source_file: file, source_location: "L1" },
});
const link = (source: string, target: string, relation = "calls", line = 1) => ({
  ...{ source, target, relation, source_file: source.split("#")[0] as string },
  source_location: `L${line}`,
});
const graph: Graph = {
  nodes: [
    ...[node("lib.ts", "lib.ts"), node("lib.ts", "save()"), node("lib.ts", "C")],
    ...[node("lib.ts", ".run()"), node("lib.ts", "idle()")],
    ...[node("a.ts", "a.ts"), node("a.ts", "go()"), node("b.ts", "b.ts")],
  ],
  links: [
    link("lib.ts#lib.ts", "lib.ts#save()", "contains"),
    link("lib.ts#save()", "lib.ts#save()"),
    link("a.ts#a.ts", "lib.ts#save()", "imports"),
    link("a.ts#go()", "lib.ts#save()", "calls", 7),
    link("a.ts#go()", "lib.ts#save()", "calls", 7),
    link("b.ts#b.ts", "lib.ts#save()", "imports", 2),
    link("lib.ts#C", "lib.ts#.run()", "method"),
    link("a.ts#go()", "lib.ts#.run()", "calls", 8),
  ],
};
const of = (...names: string[]) =>
  usersOf(
    graph,
    names.map((name) => ({ path: "lib.ts", name })),
  );

test("lists who uses each, an import only where there is no more than that", () => {
  expect(of("save", ".run", "C", "gone")).toEqual([
    "`lib.ts::save`: go() (a.ts:L7), b.ts (b.ts:L2)",
    "`lib.ts::.run`: go() (a.ts:L8)",
    "`lib.ts::C`: nothing that the graph knows of",
    "`lib.ts::gone`: the graph does not have it",
  ]);
});

test("says how many users a long line leaves out", () => {
  const links = Array.from({ length: 21 }, (_, i) => link(`u${i}.ts`, "lib.ts#save()"));
  const [line] = usersOf({ ...graph, links }, [{ path: "lib.ts", name: "save" }]);
  expect(line).toContain("(u19.ts:L1), and 1 more");
  expect(line).not.toContain("u20.ts");
});
