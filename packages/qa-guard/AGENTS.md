# @agent-factory/qa-guard

QA-integrity guard: a pure function from the changed files plus unlock paths to a list of violations.

Built in build-spec phase P4 (`docs/build-spec.md`). Design: `docs/architecture.md` section 8.

Rules beyond the root `AGENTS.md`:

- Pure and deterministic: no I/O, no clock, no network. Table-driven tests per rule. Only `main.ts` reads and writes: it is the guard as a process of its own.
- An old test is compared with a list of what may change (`assertions.ts`). Never turn that into a list of what may not.
- Fails closed: input it cannot parse is a violation, never a pass.
- The selftest (one of the quality checks) must fail when any rule is disabled: a new rule needs a planted case that breaks it.

## Files

In `src/`, with their tests in `src/__tests__/`.

| File                       | What it does                                                                      |
| -------------------------- | --------------------------------------------------------------------------------- |
| `index.ts`                 | The guard: every rule about paths, and what calls the rest                        |
| `assertions.ts`            | Whether an old test still checks all it did                                       |
| `expected.ts`              | Whether another matcher or expected value asks for as much                        |
| `added.ts`                 | Whether new test code leaves old tests alone                                      |
| `tree.ts`                  | What the comparison of two tests needs of a syntax tree                           |
| `languages/index.ts`       | Which language judges a test file, and `guard.languages`                          |
| `languages/language.ts`    | What a language provider is                                                       |
| `languages/typescript.ts`  | JavaScript and TypeScript, the first provider (`assertions.ts`)                   |
| `languages/tree-sitter.ts` | The comparison every tree-sitter language shares: a test file may only grow       |
| `languages/go.ts`          | Go: tests and suite methods, imports, what new Go code may not do                 |
| `languages/rust.ts`        | Rust: `#[test]` functions in modules, `use`, what new Rust code may not do        |
| `languages/python.ts`      | pytest and unittest                                                               |
| `languages/php.ts`         | PHPUnit                                                                           |
| `languages/hcl.ts`         | Terraform's `.tftest.hcl` runs and asserts                                        |
| `languages/wasm.d.ts`      | The type of a grammar imported as a file                                          |
| `sql.ts`                   | Which statements of a migration are safe                                          |
| `main.ts`                  | The guard as a process of its own                                                 |
| `selftest.ts`              | Changes that break a rule, and changes that break none; one of the quality checks |
| `cases.ts`                 | The same for changes to a test file                                               |
