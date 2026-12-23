# D15: Enforcement hooks

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

How do the standards hold when not every agent CLI has hooks, and an agent could edit its own?

## Context

Native agent hooks exist only in some CLIs and can be bypassed by an agent that edits its own settings. Standards must hold for every adapter.

## Decision

Enforcement never depends on which agent CLI runs. (1) Dispatcher gates are the authority: plan validation (incl. D14 caller citations), qa-guard, hook-hash check, commit and pre-push run by the dispatcher, two-pass review (D13), and graph-before-edit checked after the implement phase: every changed exported symbol must have a matching caller query in the log of the graphify MCP server, which the dispatcher runs and logs. (2) The VM confines every agent the same way: the agent runs as the unprivileged `worker` user; hooks, CI config and the target's guarded paths are root-owned and read-only; the VM holds no push token and no tracker credential; a `git` wrapper refuses `--no-verify`. (3) Native agent hooks are early feedback only, where a CLI supports them (claude-code via `--settings`; codex and opencode per verified support); removing them changes nothing about what can land. (4) The target's own git hooks, hashed before and after the run. The factory repo uses the same idea on itself: native git hooks and the quality list in CI.

## Consequences

- What can land is decided by the dispatcher and the VM's permissions, not by the agent CLI.
- Native hooks are optional feedback; removing them changes nothing about what can land. For now that feedback is each CLI's own deny rules, which the dispatcher writes as root: all three CLIs have them.
- The agent's user may not use Docker, which would make it root in its VM. The dispatcher starts the services that the target's tests need.
- The same enforcement (guarded paths, the `git` wrapper refusing `--no-verify`, no credentials in the VM, the graph-before-edit check) applies to every adapter, because the dispatcher and the VM provide it, not the adapter (build-spec P5.9).

See docs/architecture.md sections 4 and 8.
