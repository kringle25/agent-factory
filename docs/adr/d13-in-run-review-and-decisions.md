# D13: In-run review and decisions

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Do agents review their own work before a push, and how do they ask a person what only a person can decide?

## Context

Careful human work runs two review passes before a push and files DECISION tickets for questions only a person can answer. Agents should work the same way, without being able to write to the tracker.

## Decision

Phase 3 review before any push: two fresh agent contexts (code reviewer, silent-failure hunter), on a different provider than the implementer when a second profile exists. Pass 1 whole diff, implementer fixes, pass 2 fix commits only and bugs only, then the run proceeds; no third round. Decisions: the agent searches the target's requirement docs first and lists only open questions in `result.json` `decisions` (question, options, quoted doc text, blocking flag). The dispatcher alone files each as `DECISION: <question>` assigned to the configured decider; blocking stops the run with `agent:blocked`, non-blocking continues on a proposed reading marked in the PR body and the ticket stays open until the decider rules. Review also runs on every follow-up fix.

## Consequences

- Review converges in two passes; there is no third round.
- Agents only list questions; the dispatcher files the tickets and assigns the decider.
- A blocking question stops the run; a non-blocking one ships on a marked proposed reading and the ticket stays open.

See docs/architecture.md section 4, steps 8a and 8b.
