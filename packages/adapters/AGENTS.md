# @agent-factory/adapters

Agent adapters: one contract, one implementation per agent CLI (claude-code, codex, opencode).

Built in build-spec phase P5 (`docs/build-spec.md`). Design: `docs/architecture.md` section 5.

Rules beyond the root `AGENTS.md`:

- An adapter (`src/contract.ts`) says which command to run in the VM and what its output meant. It runs nothing, holds no credential and imports no vendor SDK.
- Every adapter passes the shared contract suite (`src/__tests__/contract-suite.ts`); a new adapter is not done until it does.
- The suite's recordings come from the real CLI and are never written or edited by hand. They are made again when the CLI's pin moves: `docs/runbooks/agent-recordings.md`.
- A limit that a CLI would not keep to is refused by its `command`, never left out without a word.
- A CLI that says what each step used, and never the sum, has `steps`: the dispatcher looks for those lines in all of the output, and takes the last MiB of them. The rest it reads only from the end.
- A CLI that can ask its provider without end has `isStuck`, and the dispatcher ends such a call.
- An agent's settings come from `agentSettings` (`src/settings.ts`) and nowhere else; it refuses them when a deny rule is missing.
- Flags are taken from the installed CLI's `--help` and noted with the version, never guessed.

## Files

In `src/`, with their tests in `src/__tests__/`.

| File                    | What it does                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `contract.ts`           | What an adapter is, and how a call can end                                                            |
| `claude-code.ts`        | claude-code                                                                                           |
| `codex.ts`              | codex                                                                                                 |
| `opencode.ts`           | opencode                                                                                              |
| `output.ts`             | What they read alike in the output of their CLIs                                                      |
| `settings.ts`           | The settings an agent's CLI starts with, and the deny rules it must have                              |
| `graph-first.ts`        | The hook in claude-code's settings that has a search of the source for a name wait for the code graph |
| `graph-first-decide.ts` | The hook's rule alone, so its source can be written into the hook as it is                            |
| `selftest.ts`           | Plants settings without a deny rule; one of the quality checks                                        |
