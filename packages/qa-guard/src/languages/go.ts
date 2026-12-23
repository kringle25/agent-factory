/** Go's `testing` package: test functions, and suite methods named `Test...`. */
import grammar from "tree-sitter-go/tree-sitter-go.wasm" with { type: "file" };
import type { Node } from "web-tree-sitter";
import type { Language } from "./language";
import { type TreeRules, weakerTree } from "./tree-sitter";

const called = (n: Node) =>
  n.type === "call_expression" ? (n.childForFieldName("function")?.text ?? "") : "";

/** An import's name: its alias, or the last part of its path; `.` and `_` reach past a name. */
function importNames(n: Node): string[] {
  const names: string[] = [];
  const visit = (m: Node) => {
    if (m.type === "import_spec") {
      const alias = m.childForFieldName("name")?.text;
      const path = (m.childForFieldName("path")?.text ?? "").replace(/^"|"$/g, "");
      if (alias) names.push(alias === "." || alias === "_" ? "*" : alias);
      else
        names.push(
          path
            .split("/")
            .filter((p) => !/^v\d+$/.test(p))
            .pop()
            ?.split(".")[0] ?? "*",
        );
      return;
    }
    for (const c of m.namedChildren) if (c) visit(c);
  };
  visit(n);
  return names;
}

const declared = (n: Node) => n.childForFieldName("name")?.text ?? "";

/** The names the function around a node declares itself: its receiver, parameters and locals. */
function declaredIn(n: Node): Set<string> {
  let fn: Node | null = n.parent;
  while (fn && !/^(function_declaration|method_declaration|func_literal)$/.test(fn.type))
    fn = fn.parent;
  const own = new Set<string>();
  if (!fn) return own;
  const visit = (m: Node) => {
    if (/^(parameter_declaration|variadic_parameter_declaration|var_spec|const_spec)$/.test(m.type))
      for (const c of m.namedChildren) if (c?.type === "identifier") own.add(c.text);
    if (m.type === "short_var_declaration" || m.type === "range_clause")
      for (const id of m.childForFieldName("left")?.descendantsOfType("identifier") ?? [])
        if (id) own.add(id.text);
    for (const c of m.namedChildren) if (c) visit(c);
  };
  visit(fn);
  return own;
}

const rules: TreeRules = {
  grammar,
  bodyOf: () => null,
  testName: (n) => {
    if (n.type !== "function_declaration" && n.type !== "method_declaration") return null;
    const name = declared(n);
    // TestMain is the package's setup, run around every test: no test of its own.
    if (name === "TestMain" || !/^(Test|Benchmark|Fuzz|Example)/.test(name)) return null;
    // A suite method is keyed by its receiver's type too: two suites may each have TestA.
    const receiver = n.childForFieldName("receiver")?.text.replace(/\s+/g, "") ?? "";
    return receiver ? `${receiver}.${name}` : name;
  },
  binds: (n) => (n.type === "import_declaration" ? importNames(n) : null),
  grows: (old, now) => {
    const specs = (n: Node) => n.descendantsOfType("import_spec").map((s) => s?.text ?? "");
    const after = specs(now);
    return specs(old).every((s) => after.includes(s));
  },
  isPrefix: () => false,
  forbidden: (n) => {
    if (/\.(Skip|Skipf|SkipNow)$/.test(called(n))) return "a skip";
    if (/^(os\.Exit|syscall\.Exit|runtime\.Goexit)$/.test(called(n))) return "it ends the process";
    if (n.type === "function_declaration" && /^(init|TestMain)$/.test(declared(n)))
      return "it runs around every test of the package";
    if (
      n.type === "method_declaration" &&
      /^(Setup|TearDown)(Test|Suite|SubTest)$|^(Before|After)Test$|^HandleStats$/.test(declared(n))
    )
      return "testify runs it around the suite's tests";
    // Under another name, os.Exit or os.Setenv would pass the checks that read it as written.
    if (
      n.type === "import_spec" &&
      n.childForFieldName("name") &&
      /"(os|syscall|runtime|flag)"/.test(n.text)
    )
      return "it brings in os, syscall, runtime or flag under another name";
    if (/^(os\.(Setenv|Unsetenv|Clearenv|Chdir)|flag\.Set)$/.test(called(n)))
      return "it changes a value other tests use";
    if (
      n.type === "assignment_statement" ||
      n.type === "inc_statement" ||
      n.type === "dec_statement"
    ) {
      const left =
        (n.childForFieldName("left") ?? n.firstNamedChild)?.text.split(/[.[]/)[0]?.trim() ?? "";
      if (left && left !== "_" && !declaredIn(n).has(left))
        return "it changes a value other tests use";
    }
    if (n.type === "comment" && /^\/\/(go:|\s*\+build)/.test(n.text))
      return "a build constraint decides whether the file is built at all";
    return null;
  },
  mayOpenAFile: (n) =>
    [
      "package_clause",
      "import_declaration",
      "function_declaration",
      "method_declaration",
      "type_declaration",
    ].includes(n.type),
};

export const go: Language = {
  name: "go",
  // Helpers beside the tests are Go too, and are kept as they were like any old item.
  matches: (path) => /\.go$/.test(path),
  claims: (path) => /\.go$/i.test(path),
  weaker: (path, before, after) => weakerTree(rules, path, before, after),
};
