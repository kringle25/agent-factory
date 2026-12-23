# D6: Repo

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Does the factory's code live in a product's repo, or in a repo of its own?

## Context

The factory is separate from any product it works on, and it needs its own history, CI and review.

## Decision

The factory is a repo of its own. A target repo is named in its configuration and never holds any of it.

## Consequences

- One factory can work on any target, and a target needs no change to be worked on beyond its tickets.
- The factory's own CI and review hold it to its own standards (D12).

See docs/architecture.md section 18.
