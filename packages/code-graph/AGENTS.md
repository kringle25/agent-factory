# @agent-factory/code-graph

The part of the code graph (D14) that graphify does not do: the calls it misses, the log of what an agent asked, and who uses what a change touches.

Design: `docs/architecture.md` section 4, step 6a.

Rules beyond the root `AGENTS.md`:

- `main.ts` runs inside a worker VM, as one bundled file. It finds `oxc-parser` in the template (`workers.template.tools.oxc_parser` of `config/factory.yaml`), so that pin and this package's version are the same; a test holds them together.
- A call that cannot be followed to one node of the graph is left out, never guessed.
- A file that is not whole in the graph is named in `unread`, never skipped in silence. A link that leads to no file is none.
- `bun run graph:prove` measures the recall on the target in a real worker. Run it when the graphify pin or `calls.ts` changes.

## Files

In `src/`, with their tests in `src/__tests__/`.

| File         | What it does                                                |
| ------------ | ----------------------------------------------------------- |
| `main.ts`    | What a worker runs, as one file with five commands          |
| `calls.ts`   | The calls that graphify misses                              |
| `changed.ts` | What a change touches, and who uses that                    |
| `proxy.ts`   | Stands before graphify's server and writes down each lookup |
| `graph.ts`   | The fields of `graph.json` that are used                    |
