# D1: Agent runtime

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Should the dispatcher be tied to one agent CLI, or run any of them behind one contract, so that providers and models can be swapped?

## Context

The first workers run one agent CLI, but the operator expects to move between frontier providers, local models and accounts. Tying the dispatcher to one CLI's flags, output format and hooks would make every switch a rewrite.

## Decision

Provider adapters behind one contract (in: workspace, context, phase, budget, timeout; out: worktree + result.json). Adapters: claude-code (`claude -p`, 2.1.346), codex (`codex exec --json`, 0.130.0), opencode (`opencode run -m provider/model --format json`, 1.0.193).

## Consequences

- The dispatcher talks only to the adapter contract; a new provider is one adapter plus its probes.
- The CLI version each adapter was checked against is listed in the architecture's adapter table (section 5).
- Nothing that has to hold (enforcement, review, push) may rely on one CLI's features; see D15.
- The CLIs differ in what they can limit, count and refuse. What one lacks is written down with what stands in for it, and a setting it would ignore is refused (section 5).

See docs/architecture.md section 5.
