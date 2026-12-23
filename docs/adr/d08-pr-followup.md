# D8: pr-followup.ts

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

What happens when an agent's pull request gets review comments or a red CI run after its first push?

## Context

An agent PR can get review comments or a red CI run after the first push. Handling them by hand would defeat the factory; handling them without limits risks retry loops.

## Decision

Review comment: fresh VM on same branch, threads as task, push fix, ticket stays In Progress. CI failure: classify from job logs; infra -> rerun whole run once (never one job); code -> fresh VM with failing log excerpt, max 2 attempts per PR; still red -> agent:blocked + classified Linear comment. qa-guard re-runs on every follow-up.

## Consequences

- Infra failures rerun the whole run once, never a single job (later jobs read earlier jobs' artifacts).
- Code failures get at most two fresh-VM attempts per PR before `agent:blocked`.
- qa-guard and the D13 review run on every follow-up, not only the first push.

See docs/architecture.md section 11.
