# D12: Repo engineering standards

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Which engineering standards does the factory's own repo meet?

## Context

The factory will write code for other repos under strict standards; its own code should meet the same bar.

## Decision

The same documentation and testing as the repos it works on: root + per-package CLAUDE.md (and AGENTS.md), docs/ (architecture, ADRs with index, runbooks), native .githooks (pre-commit lint, pre-push the whole quality list CI's Checks job runs), Biome, single-tsconfig `tsc` typecheck, bun tests co-located in `__tests__` with real infra (doubles only at external boundaries: Proxmox, Linear, Forgejo, model CLIs), 80% per-file line coverage gate, guards with --selftest, forge CI (.forgejo/workflows) as the merge gate with branch protection, Renovate, PR template, both pre-push reviewers, Linear-linked PRs.

## Consequences

- Every package carries AGENTS.md and a CLAUDE.md importing it; docs/ holds architecture, ADRs and runbooks.
- CI is the merge gate: one quality list run by CI and pre-push, 80% per-file line coverage, selftests on every guard.
- Both reviewers read every PR before it is pushed.

See docs/architecture.md section 18.
