import { describe, expect, test } from "bun:test";
import type { Weaker } from "../assertions";
import { DEFAULT_LANGUAGES, languageOf, parseLanguages, weaker } from "../languages";

const OLD = 'test("a", () => {\n  expect(f()).toBe(2);\n});\n';
const GONE = 'test("a", () => {\n  f();\n});\n';
const TS = ["typescript"] as const;

describe("which language judges a file", () => {
  test("a script goes to the TypeScript provider, as the guard has always read scripts", () => {
    for (const path of ["a.test.ts", "b/c.spec.tsx", "d.test.mjs", "e.test.cjs", "f.mtsx", ".ts"])
      expect(languageOf(path)?.name).toBe("typescript");
    // oxc picks its grammar by the extension as written, so these were never scripts.
    for (const path of ["a.test.TS", "b.spec.TSX", "A_test.GO", "a.java", "README"])
      expect(languageOf(path)).toBeNull();
    const each = { "a_test.go": "go", "lib.rs": "rust", "test_a.py": "python" };
    for (const [path, name] of Object.entries({
      ...each,
      "ATest.php": "php",
      "a.tftest.hcl": "hcl",
    }))
      expect(languageOf(path)?.name as string | undefined).toBe(name);
  });

  // What origin/main's weaker() answered before the providers, pinned.
  test.each([
    ["a weakened script", "a.test.ts", OLD, GONE, ["assertion"]],
    ["a weakened .mtsx script", "a.mtsx", OLD, GONE, ["assertion"]],
    ["an uppercase script that changed", "a.test.TSX", OLD, GONE, ["unreadable"]],
    // Main let this one through unread, and bun runs it as TypeScript: refused now.
    ["a new uppercase script", "a.test.TSX", null, GONE, ["unreadable"]],
    ["an unchanged uppercase script", "a.test.TSX", OLD, OLD, []],
    ["a new file of no provider's", "t/a_test.java", null, "y", []],
    ["a changed file of no provider's", "t/a_test.java", "x", "y", ["unreadable"]],
    ["an unchanged one", "t/a_test.java", "x", "x", []],
    ["a snapshot that changed", "t/__snapshots__/a.test.ts.snap", "x", "y", []],
  ] as const)("%s is judged as it was", async (_, path, before, after, kinds) => {
    expect((await weaker(path, before, after, TS)).map((w) => w.kind)).toEqual([...kinds]);
  });

  test("a script in a target that does not name TypeScript is refused, a new one too", async () => {
    const refused: Weaker[] = [
      {
        kind: "unreadable",
        what: "a typescript test file changed, and the target does not name typescript",
      },
    ];
    expect(await weaker("a.test.ts", OLD, GONE, [])).toEqual(refused);
    // A new file the guard could read but was not told to is never passed unread.
    expect(
      await weaker("a.test.ts", null, 'process.exitCode = 0;\ntest("a", () => {});\n', []),
    ).toEqual(refused);
    expect(await weaker("a.test.ts", OLD, OLD, [])).toEqual([]);
  });
});

describe("guard.languages", () => {
  test("names the target's languages; the default when left out", () => {
    expect(parseLanguages(undefined)).toEqual([...DEFAULT_LANGUAGES]);
    expect(DEFAULT_LANGUAGES).toEqual(["typescript"]);
    expect(parseLanguages(["typescript", "typescript"])).toEqual(["typescript"]);
  });

  test("refuses a language with no provider, by name, and an empty list", () => {
    expect(() => parseLanguages(["cobol"])).toThrow('"cobol" has no provider');
    expect(() => parseLanguages([])).toThrow("must be a list");
    expect(() => parseLanguages("typescript")).toThrow("must be a list");
  });
});
