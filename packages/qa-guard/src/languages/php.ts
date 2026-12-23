/** PHP's PHPUnit: test methods in classes. */
import grammar from "tree-sitter-php/tree-sitter-php.wasm" with { type: "file" };
import type { Node } from "web-tree-sitter";
import type { Language } from "./language";
import { type TreeRules, weakerTree } from "./tree-sitter";

const method = (n: Node) =>
  n.type === "member_call_expression" || n.type === "scoped_call_expression"
    ? (n.childForFieldName("name")?.text ?? "")
    : "";

/** What a `use` binds: each clause's alias, or the last part of its name. */
function useNames(n: Node): string[] {
  const out: string[] = [];
  for (const c of n.namedChildren) {
    if (c?.type !== "namespace_use_clause") continue;
    const alias = c.childForFieldName("alias")?.text;
    out.push(
      alias ??
        c.text
          .replace(/\s+as\s+.*/, "")
          .split("\\")
          .pop() ??
        "*",
    );
  }
  return out.length > 0 ? out : ["*"];
}

/** The attribute names on a declaration, without their namespace. */
function attributesOf(n: Node): string[] {
  const out: string[] = [];
  const visit = (m: Node) => {
    if (m.type === "attribute") out.push((m.firstNamedChild?.text ?? "").split("\\").pop() ?? "");
    if (m.type === "attribute_list" || m.type === "attribute_group")
      for (const c of m.namedChildren) if (c) visit(c);
  };
  for (const c of n.namedChildren) if (c?.type === "attribute_list") visit(c);
  return out;
}

/** A docblock's annotations, on one line or many. */
const annotations = (prefix: readonly Node[]) =>
  prefix.flatMap((p) =>
    /^\/\*\*/.test(p.text) ? [...p.text.matchAll(/@(\w+)/g)].map((m) => m[1] ?? "") : [],
  );

const HOOK_ATTRIBUTE =
  /^(Before|After|BeforeClass|AfterClass|PreCondition|PostCondition|RunInSeparateProcess|RunTestsInSeparateProcesses)$/;
/** Attributes a new test method may carry. */
const PLAIN_ATTRIBUTE =
  /^(Test|TestWith|TestWithJson|TestDox|DataProvider|DataProviderExternal|Depends\w*|Covers\w*|Uses\w*|Small|Medium|Large|Ticket)$/;
const SKIP_ATTRIBUTE =
  /^(Requires\w*|Group|Skip\w*|ExcludeGlobalVariableFromBackup|DoesNotPerformAssertions|WithoutErrorHandler)$/;

const rules: TreeRules = {
  grammar,
  bodyOf: (n) => (n.type === "class_declaration" ? n.childForFieldName("body") : null),
  testName: (n, prefix) => {
    if (n.type !== "method_declaration") return null;
    const name = n.childForFieldName("name")?.text ?? "";
    const marked = attributesOf(n).includes("Test") || annotations(prefix).includes("test");
    return name.toLowerCase().startsWith("test") || marked ? name : null;
  },
  binds: (n) => (n.type === "namespace_use_declaration" ? useNames(n) : null),
  isPrefix: () => false,
  // PHP reads class, function and method names without regard to case.
  name: (text) => text.toLowerCase(),
  forbidden: (n, prefix, place) => {
    if (/^(markTestSkipped|markTestIncomplete)$/.test(method(n))) return "a skip";
    if (n.type === "assignment_expression" || n.type === "augmented_assignment_expression") {
      const left = n.childForFieldName("left");
      if (
        left?.type === "scoped_property_access_expression" ||
        /^\$GLOBALS\b/.test(left?.text ?? "")
      )
        return "it changes a value other tests use";
    }
    if (n.type === "global_declaration") return "it changes a value other tests use";
    if (
      n.type === "function_call_expression" &&
      /^\\?(putenv|ini_set|define|set_error_handler|set_exception_handler|register_shutdown_function)$/i.test(
        n.childForFieldName("function")?.text ?? "",
      )
    )
      return "it changes a value other tests use";
    if (n.type === "throw_expression" && /Skipped|Incomplete/.test(n.text)) return "a skip";
    if (
      n.type === "exit_statement" ||
      /^(exit|die)$/.test(
        n.type === "function_call_expression" ? (n.childForFieldName("function")?.text ?? "") : "",
      )
    )
      return "it ends the process";
    if (n.type === "method_declaration") {
      // In a new class its hooks run around its own new tests only. A new method in an old
      // class that is no test is refused as new beside the old tests.
      const hooks = !place.inNewBox;
      for (const a of attributesOf(n)) {
        if (hooks && HOOK_ATTRIBUTE.test(a)) return "it runs around other tests";
        if (SKIP_ATTRIBUTE.test(a)) return "a skip or a condition on the test";
        // Any other attribute only by its own name: an alias (`use ...\Before as Prep`) hides
        // what it is.
        if (hooks && !PLAIN_ATTRIBUTE.test(a)) return "an attribute that can change how tests run";
      }
      for (const a of annotations(prefix)) {
        if (
          hooks &&
          /^(before|after|beforeClass|afterClass|preCondition|postCondition|runInSeparateProcess)$/i.test(
            a,
          )
        )
          return "it runs around other tests";
        if (/^(requires|group|skip)$/i.test(a)) return "a skip or a condition on the test";
      }
    }
    return null;
  },
  mayOpenAFile: (n) =>
    [
      "php_tag",
      "namespace_definition",
      "namespace_use_declaration",
      "declare_statement",
      "class_declaration",
      "text_interpolation",
    ].includes(n.type),
};

export const php: Language = {
  name: "php",
  matches: (path) => /\.php$/.test(path),
  claims: (path) => /\.php$/i.test(path),
  weaker: (path, before, after) => weakerTree(rules, path, before, after),
};
