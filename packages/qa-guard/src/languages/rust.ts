/** Rust's built-in tests: `#[test]` functions (also `#[tokio::test]` and the like) in modules. */
import grammar from "tree-sitter-rust/tree-sitter-rust.wasm" with { type: "file" };
import type { Node } from "web-tree-sitter";
import type { Language } from "./language";
import { type TreeRules, weakerTree } from "./tree-sitter";

/** What a `use` binds, read from its tree: an alias, the last name of a path, `*` for a glob or list. */
function useNames(n: Node): string[] {
  const arg = n.childForFieldName("argument");
  if (!arg) return ["*"];
  if (arg.type === "use_as_clause") return [arg.childForFieldName("alias")?.text ?? "*"];
  if (arg.type === "identifier") return [arg.text];
  if (arg.type === "scoped_identifier") return [arg.childForFieldName("name")?.text ?? "*"];
  return ["*"];
}

const isTestAttribute = (p: Node) =>
  p.type === "attribute_item" && /#\[(\w+::)*test(_case)?\b/.test(p.text);
/** Attributes a new item may carry. */
const PLAIN = /^#\[((\w+::)*test(_case)?\b|cfg\(test\)\]$|derive\(|allow\(|expect\()/;

const rules: TreeRules = {
  grammar,
  bodyOf: (n) =>
    n.type === "mod_item" || n.type === "impl_item" ? n.childForFieldName("body") : null,
  testName: (n, prefix) => {
    if (n.type !== "function_item") return null;
    return prefix.some(isTestAttribute) ? (n.childForFieldName("name")?.text ?? null) : null;
  },
  binds: (n) => (n.type === "use_declaration" ? useNames(n) : null),
  isPrefix: (n) => n.type === "attribute_item" || n.type === "inner_attribute_item",
  forbidden: (n) => {
    if (n.type === "inner_attribute_item") return "it applies to everything around it";
    if (n.type === "use_declaration" && /\bprocess\b|\benv::(set_var|remove_var)\b/.test(n.text))
      return "it brings in a way to end the process or change what other tests use";
    // Writing a static takes unsafe; an atomic or a lock behind one is beyond this floor.
    if (n.type === "unsafe_block") return "unsafe code can change a value other tests use";
    if (
      n.type === "call_expression" &&
      /(^|::)env::(set_var|remove_var|set_current_dir)$/.test(
        n.childForFieldName("function")?.text ?? "",
      )
    )
      return "it changes a value other tests use";
    if (n.type === "attribute_item") {
      if (/#\[(ignore|should_panic)\b/.test(n.text)) return "a skip";
      if (!PLAIN.test(n.text.replace(/\s+/g, "")))
        return "an attribute that can switch tests off or rewrite them";
    }
    if (n.type === "macro_definition") return "a macro can replace an assertion other tests use";
    if (
      n.type === "macro_invocation" &&
      /^(std::)?process::exit$/.test(n.childForFieldName("macro")?.text ?? "")
    )
      return "it ends the process";
    if (
      n.type === "call_expression" &&
      /(^|::)process::(exit|abort)$/.test(n.childForFieldName("function")?.text ?? "")
    )
      return "it ends the process";
    return null;
  },
  mayOpenAFile: (n) =>
    [
      "use_declaration",
      "function_item",
      "mod_item",
      "struct_item",
      "enum_item",
      "impl_item",
      "trait_item",
      "const_item",
      "type_item",
    ].includes(n.type),
};

export const rust: Language = {
  name: "rust",
  matches: (path) => /\.rs$/.test(path),
  claims: (path) => /\.rs$/i.test(path),
  weaker: (path, before, after) => weakerTree(rules, path, before, after),
};
