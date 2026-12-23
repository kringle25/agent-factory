# D1b: Credentials

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Which kinds of credentials pay for runs: API keys, subscription seats, or both?

## Context

Runs can be paid for with API keys (metered in dollars) or subscription seats (metered in turns and time, with usage limits). Both kinds will be in use, sometimes for the same ticket class.

## Decision

Credential profiles of every kind: API keys (dollar cap per ticket) and subscription OAuth incl. Max/Pro/Team/Enterprise seats (turn/time cap). Each profile: kind, secret ref, concurrency, spend rule, breaker. Ticket class routes to an ordered profile list. Caveat noted: check plan terms before unattended use of a per-person seat.

## Consequences

- Spend rules differ by kind: a dollar cap per ticket for keys, turn and wall-clock caps for seats.
- A profile's breaker opens when the agent's CLI gives up after repeated 429 or 5xx answers, a usage-limit response pauses the profile until its reset, and meanwhile the class uses its next profile (architecture sections 6 and 13).
- Plan terms for unattended use of a per-person seat must be checked before such a profile is enabled.

See docs/architecture.md section 6.
