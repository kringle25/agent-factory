# D10: First credential profile

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Which credential profile do the first runs use?

## Context

The first runs are experiments. A subscription seat costs nothing extra per run, at the price of usage limits and no dollar metering.

## Decision

A subscription seat first, until runs are many enough for metered spending to pay. Profile #1 = Claude Max OAuth token (CLAUDE_CODE_OAUTH_TOKEN via `claude setup-token`), concurrency 1-2, turn + wall-clock caps (no dollar cap on OAuth), breaker pauses on usage-limit errors. Switch to a dedicated API-key profile later by config only.

## Consequences

- Caps are turns and wall-clock time, not dollars.
- The breaker pauses the profile on a usage-limit error so tickets wait instead of failing.
- Moving to a dedicated API-key profile is a config change, not code.

See docs/architecture.md section 6.
