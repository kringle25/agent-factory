# D3: The dispatcher alone moves agent tickets

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

A tracker's own integration with the forge may move a ticket when a pull request opens or merges. Who moves an agent's ticket?

## Context

Trackers link to forges: Linear's GitHub integration and Jira's development tools can move a ticket when a branch or pull request that names it opens or merges, and some teams run a bridge of their own that does the same. If one also acted on an agent's pull request, two writers would move the same ticket, and each would undo the other.

## Decision

The dispatcher alone moves the tickets it works on. Any other tool that moves tickets on pull request events skips pull requests whose head branch starts with `agent/`. People's pull requests are unchanged.

## Consequences

- The dispatcher is the only writer for agent tickets.
- An operator turns off, or narrows, the tracker's own automation for `agent/` branches when setting the factory up (install, "The tracker").
- A bridge of one's own needs a test that an `agent/` head branch is skipped and a person's branch is not.

See docs/architecture.md section 3.
