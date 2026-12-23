# Agent factory: design decisions

One ADR per decision. Each file records the question, its context, the decision and its consequences.

These were written down for this repository's first release, from the decisions the factory was built on, so each stands as it holds now. From here on the rule below applies.

`scripts/check-docs.ts` enforces this index: every row has a well-formed ID, appears once, and links its own `dNN[b]-slug.md` file; every link resolves; every file in this directory is such a file with a row; each file has the four sections and a `- Status:` of Locked or Superseded that agrees with its row.

A decision changes only by a new ADR that supersedes the old one; the old file stays, its status and its row become Superseded, and the row links the replacement after its own file. (The link to the replacement is a convention; the check verifies that every link resolves, not that one exists.)

| #   | Decision                                                          | Status            |
| --- | ----------------------------------------------------------------- | ----------------- |
| D1  | [Agent runtime](d01-agent-runtime.md)                             | LOCKED 2026-12-11 |
| D1b | [Credentials](d01b-credentials.md)                                | LOCKED 2026-12-11 |
| D2  | [Tracker intake](d02-tracker-intake.md)                           | LOCKED 2026-12-11 |
| D3  | [Agent tickets](d03-bridge-skips-agent-branches.md)               | LOCKED 2026-12-11 |
| D4  | [Network isolation](d04-network-isolation.md)                     | LOCKED 2026-12-11 |
| D5  | [Context layer](d05-context-layer.md)                             | LOCKED 2026-12-11 |
| D6  | [Repo](d06-repo.md)                                               | LOCKED 2026-12-11 |
| D7  | [Language](d07-language.md)                                       | LOCKED 2026-12-11 |
| D8  | [pr-followup.ts](d08-pr-followup.md)                              | LOCKED 2026-12-11 |
| D9  | [Dispatcher host](d09-dispatcher-host.md)                         | LOCKED 2026-12-11 |
| D10 | [First credential profile](d10-first-credential-profile.md)       | LOCKED 2026-12-11 |
| D11 | [First ticket class](d11-first-ticket-class.md)                   | LOCKED 2026-12-11 |
| D12 | [Repo engineering standards](d12-repo-engineering-standards.md)   | LOCKED 2026-12-11 |
| D13 | [In-run review and decisions](d13-in-run-review-and-decisions.md) | LOCKED 2026-12-11 |
| D14 | [Code graph](d14-code-graph.md)                                   | LOCKED 2026-12-11 |
| D15 | [Enforcement hooks](d15-enforcement.md)                           | LOCKED 2026-12-11 |
