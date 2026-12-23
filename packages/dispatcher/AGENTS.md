# @agent-factory/dispatcher

The dispatcher: webhook server, durable queue, state machine, run orchestration, tracker and forge clients, Proxmox client, status and pause endpoints.

Built in build-spec phase P3 (`docs/build-spec.md`). Design: `docs/architecture.md` sections 3, 4, 9-14, 16.

Rules beyond the root `AGENTS.md`:

- It is the only component that writes to the tracker, pushes, or opens PRs. Nothing here may be callable from inside a worker VM, with one exception: the one-time upload endpoint (`src/upload.ts`), which stores a file and does nothing else.
- Every external write is idempotent and recorded as an event before and after it happens. For what a ticket shows, those are the job's change of state and `told`. The dispatcher may die before or after any of them, and each may fail or lose its answer: `whole-way.test.ts` does all four to each kind of change, and fails on one it does not know (`docs/testing.md`). What taking a proposal writes meets a failure at each place in `follow.test.ts`.
- No target-specific value in code: read it from `config/`.

## Files

In `src/`, with their tests in `src/__tests__/`.

**What runs always.** `main.ts` starts the webhooks and the operator's endpoint. The loop, with what follows tickets and takes uploads, starts with them when `dispatcher.loop.enabled` says so.

| File             | What it does                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `main.ts`        | The process: reads the config, starts the servers. Anything missing or wrong ends it with the reason       |
| `outside.ts`     | Connects the loop to the real cluster, forge, tracker and workers                                          |
| `assemble.ts`    | Puts the loop together from its parts. The whole-way test runs the same one                                |
| `target.ts`      | All that a target's file in `config/targets/` says                                                         |
| `webhooks.ts`    | Takes the tracker's and the forge's webhooks, checks who sent them, and puts them in the inbox             |
| `operator.ts`    | Status, pause, resume and what a deployment asks, on the host itself only                                  |
| `upload.ts`      | The one endpoint that a worker reaches: one file for one token                                             |
| `proofs.ts`      | What the last live proofs found, for `GET /proofs`; whether a set is going, for the janitor                |
| `deploys.ts`     | How the host keeps up with main, for `GET /release`                                                        |
| `copies.ts`      | Copies of the state on the backup server: make one, try it out, put one back                               |
| `alerts.ts`      | Looks every minute for what a person has to know, and tells a chat channel; `GET /health`                  |
| `numbers.ts`     | What came of each class's tickets and how well: the daily report, the status, and the classes that stopped |
| `benchmark.ts`   | The benchmark's cases and results, how good they are, and whether a change is worse than chance explains   |
| `bench-parts.ts` | What an agent is made of: a result counts only for the same parts                                          |
| `bench-play.ts`  | Plays a past ticket with the real steps and judges it by tests that the agent never sees                   |
| `secret-ages.ts` | Which secrets on the host are too old, or have no owner                                                    |
| `store.ts`       | The state file: jobs, leases, runs, events, pauses. Its schema, and what may follow what                   |
| `loop.ts`        | One turn after the other: jobs that were left, the outside, new work, the sweep                            |
| `follow.ts`      | Brings jobs in step with tickets, pull requests and CI, and shows each job on its ticket                   |
| `red-ci.ts`      | Why a CI run is red: by the code or by its machines, read from the ends of the logs                        |
| `red-main.ts`    | Whether the target's protected branch is red: the pause and the one ticket of it                           |
| `asked.ts`       | What people ask for in their reviews of a pull request, for the agent that does it                         |
| `profiles.ts`    | The credential profiles: limits, pauses, which class uses which                                            |
| `secrets.ts`     | Every secret that this process holds, to take them out of whatever is written, or to find them in it       |
| `say.ts`         | Gives an error other words without making it another error                                                 |

**A run, about in its order**

| File              | What it does                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `intake.ts`       | Whether a ticket says enough, and all that is missing if not                                                                 |
| `scope.ts`        | Where the work on a ticket may go, once it is planned                                                                        |
| `runner.ts`       | Takes a job through its steps, records each, and decides what a failure means                                                |
| `steps.ts`        | What the runner has the agent's side do in each step                                                                         |
| `toolchain.ts`    | The target's pins, and whether the worker has them                                                                           |
| `mirror.ts`       | The dispatcher's clone of the target: what goes to a worker and what comes back                                              |
| `transfer.ts`     | Files between the dispatcher and a worker that the guest agent cannot carry                                                  |
| `prepare.ts`      | The clone in the worker, its branch, and the target's setup                                                                  |
| `confine.ts`      | Done by root before the agent is there: the services, and what it may not change                                             |
| `credential.ts`   | Puts the agent's credential into the worker's memory                                                                         |
| `graph.ts`        | Builds the code graph in the worker, and reads what the agent asked it                                                       |
| `graph-cache.ts`  | Keeps the code graph a worker built for the next run at the same commit and tools, fetches it, drops one that does not serve |
| `agent-call.ts`   | One start of an agent's CLI, its limits and how it ended                                                                     |
| `phases.ts`       | What the agent is told to plan and to do                                                                                     |
| `plan.ts`         | What a plan has to have, and what is wrong with one                                                                          |
| `decisions.ts`    | Questions that only a person can settle                                                                                      |
| `review-phase.ts` | Has two reviewers read the change and a third judge the criteria, in two passes                                              |
| `review.ts`       | What a review comes to, and the record without which nothing is pushed                                                       |
| `workspace.ts`    | The states of a workspace before there is a commit                                                                           |
| `hooks.ts`        | Which git hooks a commit runs, and whether the agent changed that                                                            |
| `checks.ts`       | The commit with the target's hooks, and its fast checks                                                                      |
| `aside.ts`        | What is done in a worker beside the runs: its VM, its files and its end                                                      |
| `propose.ts`      | Has an agent work out what a ticket lacks that was sent back                                                                 |
| `proposal.ts`     | What such a proposal says, how it is checked and shown, and what a ticket says once work begins by it                        |
| `progress.ts`     | The one comment that says on a ticket how far its work is, phase by phase                                                    |
| `ticket-text.ts`  | Agent and check text on a ticket: folded, quoted, cut to fit, kept from closing a fold, notifying or fetching                |
| `recheck.ts`      | Runs those tests once more after the merge, on the commit that staging runs                                                  |
| `evidence.ts`     | Runs the test of each acceptance criterion, without the change and with it, and keeps what its browser recorded              |
| `handback.ts`     | The commit, the transcript and the recordings on their way out of the worker                                                 |
| `changes.ts`      | What a commit changes, whether a secret is in it, and what the diff guard says of it                                         |

**What is outside**

| File                        | What it does                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `forge.ts`                  | Forgejo, the first forge: push, pull request, CI checks and logs                                      |
| `github.ts`                 | GitHub, the second forge: the same contract over its REST and GraphQL APIs                            |
| `tracker.ts`                | Linear, the first tracker: labels, states, comments, a description written in, a split, the template  |
| `jira.ts`                   | Jira Cloud, the second tracker: the same contract over its REST API v3, measured on a site of its own |
| `adf.ts`                    | Markdown to Jira's document format and back, for descriptions and comments                            |
| `providers.ts`              | What the dispatcher needs of a tracker and of a forge, and the errors each throws                     |
| `clients.ts`                | Builds the tracker and forge clients of the providers the config names                                |
| `proxmox/api.ts`            | The cluster's API, its tasks and the guest agent                                                      |
| `proxmox/connect.ts`        | The logins for the cluster and the forge                                                              |
| `proxmox/workers.ts`        | Start, find and destroy workers, and the janitor                                                      |
| `proxmox/worker-proof.ts`   | `worker:prove`                                                                                        |
| `proxmox/reach.ts`          | What a worker reaches, measured from inside one                                                       |
| `proxmox/template-plan.ts`  | What a template has: its config, its scripts and the check of it                                      |
| `proxmox/template-build.ts` | Builds one on a node and removes the older ones                                                       |
| `proxmox/tool-mirror.ts`    | The forge's copy of Bun and uv that a template build downloads first, and putting what it lacks there |
| `proxmox/network-plan.ts`   | What the workers' firewall has to be, and what differs                                                |
| `proxmox/access-plan.ts`    | What the dispatcher's rights have to be, and what differs                                             |
| `proxmox/access-proof.ts`   | `access:prove`                                                                                        |
