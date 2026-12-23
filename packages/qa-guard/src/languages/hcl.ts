/** Terraform's tests (`.tftest.hcl`): each `run` block is a test. */
import grammar from "@tree-sitter-grammars/tree-sitter-hcl/tree-sitter-terraform.wasm" with {
  type: "file",
};
import type { Node } from "web-tree-sitter";
import type { Language } from "./language";
import { type TreeRules, weakerTree } from "./tree-sitter";

const blockType = (n: Node) => (n.type === "block" ? (n.namedChildren[0]?.text ?? "") : "");

const rules: TreeRules = {
  grammar,
  // The items are in the file's body.
  top: (root) => root.namedChildren.find((c) => c?.type === "body") ?? root,
  bodyOf: () => null,
  testName: (n) => (blockType(n) === "run" ? (n.namedChildren[1]?.text ?? null) : null),
  binds: () => null,
  isPrefix: () => false,
  // Terraform has no skip. `expect_failures` in a new run asserts that a validation fails, and
  // overrides stand in for what a run does not create: both are how negative tests are written.
  // Added to an old run they change it, and a new top-level block is refused as new beside it.
  forbidden: () => null,
  mayOpenAFile: (n) => n.type === "block",
};

export const hcl: Language = {
  name: "hcl",
  matches: (path) => /\.tftest\.hcl$/.test(path),
  claims: (path) => /\.tftest\.hcl$/i.test(path),
  weaker: (path, before, after) => weakerTree(rules, path, before, after),
};
