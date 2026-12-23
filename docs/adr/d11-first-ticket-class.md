# D11: First ticket class

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Which tickets does the factory take on first?

## Context

Some work needs a human judgment the factory cannot prove (design, migrations, authorization, money). Starting narrow shows which tickets agents finish first time.

## Decision

Small backend bugs and improvements in ONE workspace of the target's backend. Excluded: UI (needs a designer), migrations, authorization, billing and tenancy. Track first_pass_green_rate over ~10 tickets before opening a second class.

## Consequences

- Only one class is enabled until the first has run about ten tickets with a first-pass green rate the operator accepts (architecture section 3). Replaced on 2026-12-16: all classes are on, and a ticket may name several workspaces, since a factory has to be able to do full-stack work across a whole repo.
- first_pass_green_rate and human_rewrite_rate are tracked per class from the start.
- Excluded areas stay excluded until a class rule names them.
- Narrow is the start and not the goal (2026-12-13): after this class, agents and tickets are for any part of the target and any kind of work. Each further class brings the proof that its work needs (build-spec P6.11).

See docs/architecture.md section 3.
