import { expect, test } from "bun:test";
import { missingCalls } from "../calls";
import { type Graph, type GraphNode, isConfig } from "../graph";

/** A graph that has every name of these files that is written `/*name*\/` before its line, and no call. */
function graphOf(files: Record<string, string>): Graph {
  const nodes: GraphNode[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (!/\.[jt]sx?$/.test(file)) continue;
    const name = file.slice(file.lastIndexOf("/") + 1);
    nodes.push({ id: `${file}#`, label: name, source_file: file, source_location: "L1" });
    for (const [i, line] of text.split("\n").entries()) {
      const label = line.match(/\/\/ (\S+)$/)?.[1];
      if (label)
        nodes.push({
          ...{ id: `${file}#${label}@${i + 1}`, label },
          ...{ source_file: file, source_location: `L${i + 1}` },
        });
    }
  }
  return { nodes, links: [] };
}
const added = (files: Record<string, string>, graph = graphOf(files)) => {
  const { links, unread } = missingCalls(graph, new Map(Object.entries(files)));
  expect(unread).toEqual([]);
  return links.map((l) => `${l.source.replace(/#$/, "")} > ${l.target} ${l.source_location}`);
};
const LIB = "export function save() {} // save()";

test("a method of an object, a callback and the top of a file are the callers they are", () => {
  expect(
    added({
      "lib.ts": LIB,
      "rule.ts": `import { save } from "./lib";
export const rule = { // rule
  check() {
    return save();
  },
};`,
      "callback.ts": `import { save } from "./lib";
export function all(xs: string[]) { // all()
  xs.forEach((x) => save());
}`,
      "top.ts": `import { save } from "./lib";

save();`,
    }),
  ).toEqual([
    "rule.ts#rule@2 > lib.ts#save()@1 L4",
    "callback.ts#all()@2 > lib.ts#save()@1 L3",
    "top.ts > lib.ts#save()@1 L3",
  ]);
});

test("a method of a class calls in its own name, not in that of one with the same name", () => {
  expect(
    added({
      "lib.ts": LIB,
      "two.ts": `import { save } from "./lib";
class A { // A
  run() {} // .run()
}
class B { // B
  run() { // .run()
    save();
  }
}`,
    }),
  ).toEqual(["two.ts#.run()@6 > lib.ts#save()@1 L7"]);
});

test("reads every file that can set an alias or name a package", () => {
  const names = ["package.json", "a/tsconfig.json", "tsconfig.base.json", "jsconfig.json"];
  expect(names.filter(isConfig)).toEqual(names);
  expect(["a/mypackage.json", "package-lock.json", "tsconfig.ts"].filter(isConfig)).toEqual([]);
});

test("an import is followed to where the name is made", () => {
  const use = (spec: string, what = "{ save }", call = "save()") =>
    `import ${what} from "${spec}";\n${call};`;
  const files = {
    "lib/save.ts": LIB,
    "lib/index.ts": `export { save as keep } from "./save";\nexport * from "./save";`,
    "lib/named.ts": `export * as lib from "./save";`,
    // Nobody calls what only says that it is there.
    "lib/save.d.ts": "export declare function save(): void; // save()",
    "base/tsconfig.base.json": JSON.stringify({
      compilerOptions: { baseUrl: "./src", paths: { "~/*": ["gone/*", "*"], same: ["save"] } },
    }),
    "base/src/save.ts": LIB,
    "lib/default.ts": `import { save } from "./save";\nexport default save;`,
    "web/tsconfig.json": `{ // with a comment
      "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } },
    }`,
    "web/src/save.ts": LIB,
    "pkg/package.json": JSON.stringify({
      name: "@x/pkg",
      exports: {
        ".": { types: "./dist/a.d.ts", default: "./src/a.ts" },
        "./deep": "./src/deep.ts",
      },
    }),
    "pkg/src/a.ts": LIB,
    "pkg/src/deep.ts": LIB,
    "plain/package.json": JSON.stringify({ name: "plain", main: "./main.js" }),
    "plain/main.ts": LIB,
    "plain/other.ts": LIB,
    "a.ts": use("./lib"),
    "b.ts": use("./lib", "{ keep as k }", "k()"),
    "c.ts": use("./lib/save.js", "* as lib", "lib.save()"),
    "d.ts": use("./lib/default", "s", "s()"),
    "web/src/e.ts": use("@/save"),
    "base/src/e.ts": use("~/save"),
    "base/src/same.ts": use("same"),
    "f.ts": use("@x/pkg"),
    "g.ts": use("@x/pkg/deep"),
    "h.ts": use("plain"),
    "i.ts": use("plain/other"),
    // The alias of another project, a package that is not here and an entry that is not given.
    "j.ts": use("@/save"),
    "k.ts": use("elsewhere"),
    "l.ts": use("@x/pkg/src/deep"),
    "m.ts": use("./lib/named"),
  };
  expect(added(files)).toEqual([
    "a.ts > lib/save.ts#save()@1 L2",
    "b.ts > lib/save.ts#save()@1 L2",
    "c.ts > lib/save.ts#save()@1 L2",
    "d.ts > lib/save.ts#save()@1 L2",
    "web/src/e.ts > web/src/save.ts#save()@1 L2",
    "base/src/e.ts > base/src/save.ts#save()@1 L2",
    "base/src/same.ts > base/src/save.ts#save()@1 L2",
    "f.ts > pkg/src/a.ts#save()@1 L2",
    "g.ts > pkg/src/deep.ts#save()@1 L2",
    "h.ts > plain/main.ts#save()@1 L2",
    "i.ts > plain/other.ts#save()@1 L2",
  ]);
});

test("a function handed on by its name is used, a constant is not called", () => {
  expect(
    added({
      "lib.ts": `${LIB}
export const LIMIT = 1; // LIMIT
export function Page() {} // Page()`,
      "more.ts": `import { save } from "./lib";
export const list = [save]; // list
export function pick() { // pick()
  return save;
}
export const give = () => save; // give()
export const sql = () => save\`x\`; // sql()`,
      "use.tsx": `import { LIMIT, Page, save } from "./lib";
on("x", save, LIMIT);
export const table = { save: save as Fn }; // table
export const page = () => <Page onClick={save} />; // page()
export const made = new Page(); // made`,
    }),
  ).toEqual([
    "more.ts#list@2 > lib.ts#save()@1 L2",
    "more.ts#pick()@3 > lib.ts#save()@1 L4",
    "more.ts#give()@6 > lib.ts#save()@1 L6",
    "more.ts#sql()@7 > lib.ts#save()@1 L7",
    "use.tsx > lib.ts#save()@1 L2",
    "use.tsx#table@3 > lib.ts#save()@1 L3",
    "use.tsx#page()@4 > lib.ts#Page()@3 L4",
    "use.tsx#page()@4 > lib.ts#save()@1 L4",
    "use.tsx#made@5 > lib.ts#Page()@3 L5",
  ]);
});

test("a name that is made anew inside is not the one of the other file", () => {
  const all = `export function plain(save: () => void) { save(); } // plain()
export function within() { // within()
  const save = () => 1; // save()
  return [1].map(() => save());
}
export function later() { // later()
  for (const save of []) save();
  for (let save = f; ; ) save();
  for (const save in {}) save();
  try { g(); } catch (save) { save(); }
  switch (1) { default: const save = f; save(); }
  ((save) => save.save())(f);
  (function save() { save(); })();
  (class save { static { save(); } });
}
export class K { // K
  static { const save = f; save(); }
}
export function old() { // old()
  if (f) { var save = f; }
  save();
}`;
  expect(
    added({
      "lib.ts": LIB,
      "a.ts": `import { save } from "./lib";\n${all}`,
      "b.ts": `import * as save from "./lib";\nexport const b = (save) => save.save(); // b()`,
      // What is made in one function is not there in the one around it.
      "d.ts": `import { save } from "./lib";
export function d() { // d()
  g(() => { var save = f; });
  save();
}`,
      // An element of the page and not the function beside it.
      "c.tsx": "export function form() {} // form()\nexport const c = () => <form />; // c()",
    }),
  ).toEqual(["a.ts#within()@3 > a.ts#save()@4 L5", "d.ts#d()@2 > lib.ts#save()@1 L4"]);
});

test("what could be one of several is left out", () => {
  expect(
    added({
      "lib.ts": `export function save() {} // save()
function other() { function save() {} } // save()`,
      "use.ts": `import { save } from "./lib";\nsave();`,
      // Not imported, so not the one of lib.ts.
      "global.ts": "save();\nlib.save();",
      "loop.ts": `export * from "./loop2";`,
      "loop2.ts": `export * from "./loop";`,
      "default.ts": "export default function main() {} // main()",
      "all.ts": `export * from "./default";`,
      // That does not give out the default.
      "use3.ts": `import main from "./all";\nmain();`,
      "p/tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./one/*"], "#": ["./one/lib"] } } }`,
      "p/tsconfig.build.json": `{ "compilerOptions": { "paths": { "@/*": ["./two/*"], "#": ["./gone"] } } }`,
      "p/one/lib.ts": LIB,
      "p/two/lib.ts": LIB,
      "p/use4.ts": `import { save } from "@/lib";\nsave();`,
      "use2.ts": `import { gone } from "./loop";\ngone();`,
    }),
  ).toEqual([]);
});

test("a call that the graph has is not added again", () => {
  const files = {
    "lib.ts": LIB,
    "use.ts": `import { save } from "./lib";
export function a() { save(); save(); a(); } // a()
save();`,
  };
  const graph = graphOf(files);
  expect(added(files, graph)).toEqual(["use.ts#a()@2 > lib.ts#save()@1 L2"]);
  graph.links.push({ source: "use.ts#a()@2", target: "lib.ts#save()@1", relation: "calls" });
  expect(added(files, graph)).toEqual([]);
  // That it is imported is no call.
  graph.links[0] = { ...graph.links[0], relation: "imports" } as Graph["links"][number];
  expect(added(files, graph)).toHaveLength(1);
});

test("a file that cannot be read is named, and the others still count", () => {
  const files = {
    "lib.ts": LIB,
    "use.ts": `import { save } from "./lib";\nsave();`,
    "broken.ts": "export const = ;",
    "package.json": "{",
  };
  Object.assign(files, {
    // Which of the two an import means is not known.
    "p1/package.json": `{ "name": "twin", "main": "./lib.ts" }`,
    "p1/lib.ts": LIB,
    "p2/package.json": `{ "name": "twin", "main": "./lib.ts" }`,
    "p2/lib.ts": LIB,
    "use4.ts": `import { save } from "twin";\nsave();`,
  });
  const { links, unread } = missingCalls(graphOf(files), new Map(Object.entries(files)));
  expect(links).toHaveLength(1);
  expect(unread.sort()).toEqual(["broken.ts", "p2/package.json", "package.json"]);
});
