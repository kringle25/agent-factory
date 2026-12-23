# D14: Code graph

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Must an agent know a function's callers before it changes it, and how?

## Context

Changing a function without knowing its callers is how regressions get in. Text search misses calls through object-literal methods, callbacks, path aliases and re-exports.

## Decision

The dispatcher builds a graphify graph of the target at the run's base commit (AST build plus a call-edge augment pass covering object-literal methods, callbacks, path aliases and re-exports), cached per commit, copied read-only into the VM, and served to the agent through the graphify MCP server (`get_neighbors`, `query_graph`, `get_pr_impact`). `plan.json` must cite a caller query for every exported symbol it touches, and the plan is rejected without one. The review phase gets `get_pr_impact` for the diff. The graph is copied to `/graph` in the VM, outside the workspace, so it can never enter the diff. graphify is a Python tool (uv-installed, version pinned in the template manifest and the dispatcher host); it is the one non-Bun tool, run as an external binary, and no Python enters this repo. The call-edge pass is TypeScript maintained in this repo. The factory repo itself also gets a graph and the same rule for its own development.

## Consequences

- Every run works from a graph of its exact base commit, outside the workspace so it never enters the diff.
- A plan that touches an exported symbol without a caller query is rejected.
- The graph is built in the run's own worker, not on the dispatcher and not cached (build P5.8). Measured on the target: a build takes six to eight minutes and 5 GB of memory, and the dispatcher has 4 GB and holds every credential. Each run starts from its own commit, so a cache would rarely hit; a build on top of an older graph took as long as a fresh one.
- The review gets the callers of what the change touches from the same graph, not `get_pr_impact`: that tool asks a forge for a pull request, and during a run there is none.
- The agent has `get_neighbors`, `get_node`, `query_graph` and `shortest_path`. What else the server has asks a forge or needs a graph with clusters, which this one is built without.
- graphify is the one non-Bun tool, pinned and run as an external binary; no Python enters this repo.

See docs/architecture.md section 4, step 6a.
