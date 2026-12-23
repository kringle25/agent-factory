/** Python's pytest and unittest. */
import grammar from "tree-sitter-python/tree-sitter-python.wasm" with { type: "file" };
import type { Node } from "web-tree-sitter";
import type { Language } from "./language";
import { type TreeRules, weakerTree } from "./tree-sitter";

const definition = (n: Node): Node =>
  n.type === "decorated_definition" ? (n.childForFieldName("definition") ?? n) : n;

const called = (n: Node) =>
  n.type === "call" ? (n.childForFieldName("function")?.text ?? "") : "";

/** What an import binds: `import a.b` binds a, `as c` binds c, `from x import *` binds `*`. */
function importNames(n: Node): string[] {
  const out: string[] = [];
  const bind = (m: Node) => {
    if (m.type === "aliased_import") out.push(m.childForFieldName("alias")?.text ?? "*");
    else if (m.type === "dotted_name") out.push(m.text.split(".")[0] ?? "*");
    else if (m.type === "wildcard_import") out.push("*");
  };
  if (n.type === "import_statement") for (const c of n.namedChildren) if (c) bind(c);
  if (n.type === "import_from_statement") {
    const from = n.childForFieldName("module_name");
    for (const c of n.namedChildren) if (c && c.id !== from?.id) bind(c);
  }
  return out;
}

/** The names a new def or class makes itself: its parameters and what it assigns plainly. */
function ownNames(scope: Node): Set<string> {
  // Not other parameters: a fixture is shared. Not `m = app`: that is the shared value again.
  const own = new Set<string>(["self", "cls"]);
  const visit = (m: Node) => {
    if (m.type === "assignment" && m.childForFieldName("left")?.type === "identifier") {
      const right = m.childForFieldName("right")?.type ?? "";
      if (!/^(identifier|attribute|subscript)$/.test(right))
        own.add(m.childForFieldName("left")?.text ?? "");
    }
    for (const c of m.namedChildren) if (c) visit(c);
  };
  visit(scope);
  return own;
}

/** A decorator a new test may carry: a plain name or call of one, and no skip or setup. */
const PLAIN_DECORATOR = /^@[\w.]+(\([^()]*(\([^()]*\)[^()]*)*\))?$/s;

const rules: TreeRules = {
  grammar,
  bodyOf: (n) => {
    const d = definition(n);
    return d.type === "class_definition" ? d.childForFieldName("body") : null;
  },
  testName: (n) => {
    const d = definition(n);
    if (d.type !== "function_definition") return null;
    // A fixture runs around tests, whatever it is called.
    if (
      n.type === "decorated_definition" &&
      /\bfixture\b/.test(n.text.slice(0, n.text.indexOf("def")))
    )
      return null;
    const name = d.childForFieldName("name")?.text ?? "";
    return name.startsWith("test") ? name : null;
  },
  binds: (n) =>
    n.type === "import_statement" || n.type === "import_from_statement" ? importNames(n) : null,
  grows: (old, now) =>
    old.type === "import_from_statement" &&
    now.type === "import_from_statement" &&
    old.childForFieldName("module_name")?.text === now.childForFieldName("module_name")?.text,
  isPrefix: () => false,
  name: (text) => text,
  forbidden: (n, _prefix, place) => {
    if (n.type === "decorator") {
      if (
        /\b(skip\w*|xfail|expectedFailure|autouse|usefixtures|fixture)\b/.test(
          n.text.normalize("NFKC"),
        )
      )
        return "a skip or a setup";
      if (!PLAIN_DECORATOR.test(n.text.trim())) return "a decorator that runs code of its own";
      // Its own call may take literals; a call inside them runs when the file loads.
      if (n.descendantsOfType("call").length > 1) return "a decorator that runs code of its own";
    }
    if (n.type === "global_statement" || n.type === "nonlocal_statement")
      return "it changes a value other tests use";
    if (
      n.type === "string" &&
      n.descendantsOfType("interpolation").length > 0 &&
      n.parent?.type === "expression_statement"
    )
      return "an f-string runs code when the file loads";
    if (
      (n.type === "import_from_statement" || n.type === "import_statement") &&
      /\b(_exit|exit|abort|kill)\b/.test(n.text)
    )
      return "it brings in a way to end the process";
    if (
      n.type === "call" &&
      /^(vars|setattr|delattr)$|\.__dict__\.update$|^vars\(.*\)\.update$/.test(called(n))
    )
      return "it changes a value other tests use";
    const fn = called(n).normalize("NFKC");
    if (/(^|\.)(skip|xfail|skipTest|importorskip|SkipTest)$/.test(fn)) return "a skip";
    if (n.type === "raise_statement" && /SkipTest|Skipped/.test(n.text)) return "a skip";
    if (/^(os\._exit|sys\.exit|exit|quit|os\.kill|os\.abort)$/.test(fn))
      return "it ends the process";
    if (/^(globals|setattr|delattr|__import__|exec|eval|compile|builtins\.\w+)$/.test(fn))
      return "it can replace what other tests call";
    if (n.type === "comment" && n.startPosition.row < 2 && /coding[:=]/.test(n.text))
      return "an encoding line changes how the whole file reads";
    if (n.type === "class_definition") {
      const header = n.text.slice(0, n.text.indexOf(":"));
      if (/\(.*(=|\().*\)/s.test(header)) return "a class header that runs code";
      for (const m of n.childForFieldName("body")?.namedChildren ?? [])
        if (
          m &&
          !/function_definition|decorated_definition|comment|pass_statement/.test(m.type) &&
          !(m.type === "expression_statement" && m.firstNamedChild?.type === "string")
        )
          return "a class body that runs code when the file loads";
    }
    if (n.type === "default_parameter" || n.type === "typed_default_parameter") {
      if (/\(/.test(n.childForFieldName("value")?.text ?? ""))
        return "a default that runs code when the file loads";
    }
    if (n.type === "assignment" || n.type === "augmented_assignment") {
      const left = n.childForFieldName("left");
      const root =
        left?.type === "attribute" || left?.type === "subscript"
          ? left.text.split(/[.[]/)[0]
          : null;
      let scope: Node | null = n.parent;
      while (scope && scope.type !== "function_definition") scope = scope.parent;
      if (root && (!scope || !ownNames(scope).has(root)))
        return "it changes a value other tests use";
    }
    if (place.isNewFile && /(^|\/)conftest\.py$/.test(place.path) && n.parent?.type === "module")
      return "conftest.py runs around every test beside it";
    return null;
  },
  mayOpenAFile: (n) =>
    [
      "import_statement",
      "import_from_statement",
      "function_definition",
      "decorated_definition",
      "class_definition",
      "future_import_statement",
    ].includes(n.type) ||
    (n.type === "expression_statement" && n.firstNamedChild?.type === "string"),
};

export const python: Language = {
  name: "python",
  matches: (path) => /\.py$/.test(path),
  claims: (path) => /\.py$/i.test(path),
  weaker: (path, before, after) => weakerTree(rules, path, before, after),
};
