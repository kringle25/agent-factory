# Audit and roadmap

The seven blind spots a self-hosted agent factory hits first, each with the audit that runs before the matching build phase, the threshold that decides what happens next, and what gets built. Commands assume the dispatcher host (D9) unless they say otherwise. Every audit result is recorded in the PR that closes its build-spec row, never as a note.

The numeric thresholds are starting values, not decisions: each lives in dispatcher config and changes by PR, and D11 says which ticket classes are on.

`<target>` is the target repo checkout, `$FORGE` is the forge API base from `config/factory.yaml`, and forge calls send the token in an `Authorization: token` header, never in a URL.

## 1. External dependencies

Model APIs and seats, package registries, base images, DNS and egress. When one of them is down, queued tickets must wait, not fail.

**Audit (before P3):**

- Model reachability per profile: one minimal headless call per adapter on the template VM, recording latency and the exact error text of a forced auth failure and of a usage-limit stop (needed to classify them later).
- Registry: `bun scripts/check-audit-canary.ts` and `bun install --frozen-lockfile` on a fresh VM through the SDN egress, timed.
- Images: the cloud image URL and checksum the template build pins; `curl -sI` on it from the dispatcher host.
- DNS and egress from a VM on the `agents` VNet: `getent hosts` for the forge, the registry and each model API; `curl -sS -o /dev/null -w "%{http_code}"` to each; a blocked LAN address must time out.

**Thresholds:**

- A dependency whose failure the run cannot classify (no distinct error text) blocks P5 for that adapter until the classifier knows it.
- Three consecutive 429 or 5xx answers from one profile within 10 minutes open that profile's breaker; a forge, tracker or Proxmox outage opens the global breaker.

**Build:** `POST /pause` and `POST /resume` (P3.8), per-profile breakers (P5.3), and the global breaker (architecture section 13), which the state machine checks before every dispatch (P3.6).

## 2. Coverage versus domain invariants

High coverage proves lines ran, not that the rules the business depends on hold: money math, tenant isolation, authorization, idempotency and state transitions.

**Audit (before P3.3):**

- In `<target>`, list where each invariant lives: `git grep -nE "org_?[iI]d|tenant" -- 'apps/*/src/**' 'packages/*/src/**'` for tenancy, the authorization middleware and its callers (graph: `get_neighbors` on the guard), money and quota math, and every state-machine transition table.
- For each, find the test that would fail if the rule broke, and mutation-test one (break it, confirm a test goes red, restore).
- Check whether the invariants are written down anywhere a run can read.

**Thresholds:**

- An invariant with no test that fails when it breaks keeps its workspace out of every ticket class.
- The first class (D11) excludes authz, billing, tenancy and migrations outright, whatever the audit finds.

**Build:** repo-versioned `docs/invariants.md` in the target; the intake gate requires a ticket to name the invariants it touches; `plan.json` must cite them; the D13 review rejects tests that only restate the implementation (P3.3, P5.2, P5.6).

## 3. Post-merge drift on the protected branch

Two PRs that are each green can be red together: route tables, feature flags, lockfiles, migrations, duplicated helpers.

**Audit (before P6.4):**

- Count red runs on the target's protected branch over the last 30 days: `GET $FORGE/repos/<owner>/<repo>/actions/runs?ref=refs/heads/<branch>&event=push`, keeping runs whose `created` is within 30 days and tallying `status` (`success`, `failure`, `cancelled`). `ref` takes the full ref name (a bare branch name returns nothing), and the list comes in pages of at most 50.
- For each red run, find the merge that broke it and whether its PR was green on its own head.
- Check whether the target's branch protection requires branches to be up to date before merge; without that, drift can land.

**Thresholds:**

- A protected-branch run that is red by the code pauses new dispatch until a later run is green in the same jobs, or a person ends the pause.
- More than two drift breaks in 30 days attributable to agent PRs closes the class for review.

**Build:** post-merge watcher that opens a high-priority ticket on a red protected branch and pauses dispatch until green (P6.4).

## 4. Database migration and rollback safety

A migration that runs before the old application is replaced can break the running version, and destructive SQL cannot be undone by a revert.

**Audit (before P4.1):**

- In `<target>`: the migration runner, how it orders and records files (content hash or name), and whether applied migrations are immutable.
- Deploy order: does the schema change before or after the new application starts? Read the deploy workflow, not memory.
- Lock behavior: which statements take an exclusive lock on large tables (`ALTER TABLE ... ADD COLUMN ... NOT NULL` without default, index creation without `CONCURRENTLY`).

**Thresholds:**

- Any of `DROP`, `TRUNCATE`, a column or table rename, a type narrowing, `NOT NULL` without a backfill, or a production backfill in a diff fails `qa-guard` unless the ticket's `unlock_paths` names the file.
- An edit to an applied migration always fails, whatever the ticket says (architecture section 8.1).
- Migrations stay out of the first class entirely (D11).

**Build:** the static SQL rules in `qa-guard` enforcing expand-and-contract (P4.1).

## 5. Template drift

The VM template pins a runtime, package manager, hook tools, browsers and agent CLIs. The target moves its pins independently.

**Audit (before P2.4):**

- On the template: `bun --version`, `git --version`, each agent CLI's `--version`, the installed test browser revision, `graphify --version`.
- In `<target>` at the run's base commit: the runtime version its version file pins, the test library version that decides the browser revision, the service images its local infra uses. `config/targets/<target>.yaml` says where each is.

**Thresholds:**

- Any mismatch fails the run at boot, before an agent starts, with both versions in the failure where the target pins one.

**Build:** boot-time toolchain assertion against the template manifest, and a weekly rebuild timer plus an on-demand command (P2.4, P2.5).

## 6. Spec quality

Most agent failures trace back to the ticket, not the agent. Which ticket classes pass first time and which get rewritten by people decides where the factory is worth running.

**Audit (from P6.2):**

- Per class: tickets dispatched, PRs green without follow-up (first pass), and `human_rewrite_rate` as architecture section 14 defines it (closed without merge, or heavy human follow-up commits).
- Intake rejections and the gap each one named.

**Thresholds:**

- `first_pass_green_rate` of at least 60% over the first 10 tickets of a class. It was to hold before a second class opened, until the operator had all of them opened (D11).
- `human_rewrite_rate` above 30% over any 10 consecutive tickets disables the class for review. Built (P6.5): the fourth of ten stops it, and a person opens it again ([runbook](runbooks/daily-report.md#a-class-has-stopped)).

**Build:** metrics from the `events` table and the intake gate's `agent:needs-spec` path (P3.3, P6.5), in the daily report and the status.

## 7. Operator observability

The operator has to see queue depth, stuck VMs, retry loops, breaker state and spend without opening a dashboard, and worker VMs must never carry the operator's own tooling.

**Audit (before P3.8):**

- What exists today: forge Actions and the chat channel only. Confirm there is no other place an operator would look.
- What the dispatcher can measure cheaply from its own tables: queue depth, job age and step, VMs alive (`GET https://<pve-node>:8006/api2/json/pools/<pool>` with the pool-scoped token in an `Authorization: PVEAPIToken=...` header), breaker state, spend and tokens per profile.

**Thresholds:**

- A job is reported as stuck in `/status` and the digest when its worker died, or when its run has recorded nothing for longer than a whole run may take plus 10 minutes. No step may take longer than a run.
- A VM alive with no job is destroyed by the reaper and counted.

**Build:** read-only `GET /status` JSON and a daily digest to the chat channel (P3.8, P6.5).

## Roadmap

The build spec (`docs/build-spec.md`) holds every row and each phase's exit; the gate column copies each phase's Exit line word for word, so change both together.

| Phase | What lands                                                                                    | Gate to the next phase (build-spec Exit)                                                                                                        |
| ----- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| P1    | Repo, CI, ADRs, this document, bot account, draft-to-ready probe, dispatcher LXC              | repo green on its own CI, the bot can push a branch and open a PR, draft-to-ready behavior proven                                               |
| P2    | VM template, pool-scoped token, SDN, upload endpoint, drift check, rebuild                    | a scripted clone, ready, run `bun --version`, destroy cycle works on every worker node, and a planted orphan VM is swept                        |
| P3    | Queue, webhooks, intake gate, tracker and forge clients, state machine, `/status`, pause      | a fake agent (a script that edits one file) drives a fixture ticket from `agent:ready` to an open draft PR on a scratch repo, through a real VM |
| P4    | `qa-guard`, hook hashing, deny-rule assertion, context layer, secret hygiene                  | every guard's selftest fails when its rule is disabled, and a fixture run with a planted secret leaks it nowhere                                |
| P5    | Adapter contract, three adapters, profiles, review, decisions, graph, enforcement             | all three adapters green on the same contract suite; a recorded 429 leaves the ticket queued                                                    |
| P6    | First class on the target, one supervised run, follow-ups, watcher, digest, failure injection | the Goal holds on a real ticket, and every row of the architecture's failure table has been exercised once                                      |

All ticket classes are on (D11). A new one is a new class rule plus an audit of the invariants it would touch (section 2).
