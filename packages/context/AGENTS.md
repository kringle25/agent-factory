# @agent-factory/context

The context layer: the rules every agent follows, and the notes of what the factory has learned, read from `config/context/` into one bundle the dispatcher gives each worker.

Design: `docs/architecture.md`, "The context layer". Use: `docs/runbooks/dispatcher-host.md`.

Rules beyond the root `AGENTS.md`:

- Only notes in `config/context/memory/` reach an agent. A note in `memory/inbox/` is a proposal until a person accepts it.
- The bundle is checked whole: its hash covers everything in it, and one line that looks like a secret stops it being built (`infra/dispatcher/context.ts`). An error names the file and line, never what it found.
- A worker gets the rules for its ticket's class and the notes for it, newest first, as many as `memory.most_bytes` holds. Nothing else of the layer.

## Files

In `src/`, with their tests in `src/__tests__/`.

| File        | What it does                                                                         |
| ----------- | ------------------------------------------------------------------------------------ |
| `layer.ts`  | Reads `context.yaml`, the rule files and the notes; picks those for a ticket's class |
| `bundle.ts` | The layer as one file with its hash, and the worker's context files made from it     |
| `index.ts`  | What the other packages use                                                          |
