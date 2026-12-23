# D7: Language

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Which language: TypeScript on Bun, or Rust?

## Context

The dispatcher is mostly I/O glue (webhooks, APIs, process control). The forge bridge and the target repo's guards are TypeScript on Bun, and iteration speed matters while ticket classes are being learned.

## Decision

TypeScript on Bun; durable queue in bun:sqlite. Rust considered and rejected for velocity/ecosystem; qa-guard may be ported to Rust later behind its diff-in/verdict-out boundary.

## Consequences

- One language across the factory and its tooling.
- The durable queue is bun:sqlite, with no separate database service.
- qa-guard keeps a narrow diff-in, verdict-out boundary so a Rust port stays possible.

See docs/architecture.md section 12.
