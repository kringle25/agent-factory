# D2: Tracker intake

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

How does a ticket say it is for an agent, and how does the factory show where it is: with new workflow states, or with labels on the states a team already has?

## Context

The team's tracker workflow already uses Todo, In Progress, In Review and Done. New states would change the shared workflow for everyone.

## Decision

Labels on existing ENG states: `agent:ready` (trigger), `agent:needs-spec` (intake gate rejected, comment says what is missing), `agent:blocked` (needs a human). States unchanged: Todo, In Progress, In Review, Done. Labels not created until build.

## Consequences

- Agent ownership is visible only through labels; the board looks as it does today.
- The labels are created during the build, not before.
- `agent:active` (the factory has the ticket) came with the tested restore, 2026-12-12: without it, a ticket that was taken after the last copy of the state would look like a person's and be lost.
- The intake gate's rejection reason goes in a comment beside `agent:needs-spec`.
- What a ticket lacks is worked out by the factory, which then starts by it without a person accepting it (2026-12-15). Tickets are handed over as people write them. This replaced `agent:accept`, a label by which a person took a proposal, which had come two days before: it made people do for each ticket what the factory was there to do. A person still reads and merges every pull request.

See docs/architecture.md section 3.
