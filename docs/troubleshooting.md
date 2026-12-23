# Troubleshooting

Begin here when something is wrong. It says where to look and which runbook settles it.

```bash
bun run dispatcher:status                                                                    # from a checkout on the operator's machine
pct exec <ctid> -- journalctl -u agent-factory-dispatcher.service -n 100 --no-pager          # on <node>
```

`<node>` and `<ctid>` are `dispatcher` in `config/factory.yaml`.

## What you see

| It is like this                                                    | Look here                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No ticket is taken                                                 | `loop.on` of the status. `false`: the loop is off (`dispatcher.loop.enabled`). Otherwise `paused` says what holds it back: [below](#what-pauses-new-work)                                                                |
| One ticket is not taken                                            | It has `agent:needs-spec`: read the comment ([tickets](tickets.md)). It waits for the tickets that block it: its comment says which. It is queued: `waits_until` of its job, or its class has no free credential profile |
| A ticket has `agent:blocked`                                       | Its comment says why. [What ends a job](#why-a-ticket-is-blocked)                                                                                                                                                        |
| A job is in `jobs.stuck`                                           | [Status](runbooks/pause-and-resume.md#status)                                                                                                                                                                            |
| `dispatcher:status` does not answer                                | [When it does not answer](runbooks/pause-and-resume.md#when-it-does-not-answer)                                                                                                                                          |
| The chat or the monitor told you                                   | Each alert links to what to do. [All of them](runbooks/alerts.md)                                                                                                                                                        |
| The dispatcher's host is gone                                      | [A lost host](runbooks/lost-host.md)                                                                                                                                                                                     |
| The state file is lost or damaged                                  | [Restore a copy](runbooks/state-copies.md#restore)                                                                                                                                                                       |
| The dispatcher does not start                                      | The last lines of its log name the key, file or secret. [Dispatcher host](runbooks/dispatcher-host.md#service)                                                                                                           |
| A deploy ended with an error                                       | [Deploy](runbooks/dispatcher-host.md#deploy) has a row for each message                                                                                                                                                  |
| CI's `Live proofs` is red                                          | [When one does not hold](runbooks/live-proofs.md#when-one-does-not-hold)                                                                                                                                                 |
| A VM `af-run-...` is still there                                   | [Stuck worker VMs](runbooks/stuck-vm.md)                                                                                                                                                                                 |
| A worker does not start                                            | [Why a worker did not start](runbooks/stuck-vm.md#why-a-worker-did-not-start)                                                                                                                                            |
| Runs end at `toolchain`, and their ticket is queued for an hour    | The target has moved a pin, and no node has a template with it yet. [Build one](runbooks/vm-template.md)                                                                                                                 |
| An upload is refused                                               | [Uploads](runbooks/dispatcher-host.md#uploads) has a row for each line of the log                                                                                                                                        |
| A webhook is refused or nothing comes in                           | [Webhooks](runbooks/dispatcher-host.md#webhooks). Nothing is lost: the dispatcher also polls                                                                                                                             |
| A credential profile is paused                                     | [When a profile is paused](runbooks/credential-profiles.md#when-a-profile-is-paused)                                                                                                                                     |
| A run went on without the code graph                               | [Code graph](runbooks/code-graph.md)                                                                                                                                                                                     |
| `403` from Proxmox                                                 | [Proxmox access](runbooks/proxmox-access.md): `access:check`, then `access:prove`                                                                                                                                        |
| A worker cannot reach something, or reaches too much               | [Worker network](runbooks/worker-network.md): `network:check`                                                                                                                                                            |
| The test "is recorded from the version that the workers run" fails | A pin of an agent's CLI has moved. [Agent recordings](runbooks/agent-recordings.md)                                                                                                                                      |
| `Unable to create '...lock': File exists`                          | [The mirror](runbooks/dispatcher-host.md#the-mirror)                                                                                                                                                                     |

## What pauses new work

`paused` in the status names these. A pause stops new runs and nothing else: what a worker has goes on, and open pull requests are followed. More on each is in [pause and resume](runbooks/pause-and-resume.md#resume).

| Pause         | Why                                                                          | Ends                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `operator`    | A person ran `dispatcher:pause`                                              | `bun run dispatcher:resume`                                                                                           |
| `live-proofs` | The live proofs are running, and no run may start beside them                | By itself when they end ([live proofs](runbooks/live-proofs.md))                                                      |
| `deploy`      | A newer commit is about to go live and waits for the runs that are going     | By itself when it is live, or the next look at main, every two minutes ([deploy](runbooks/dispatcher-host.md#deploy)) |
| `forge`       | The forge does not answer or refuses the factory's account                   | By itself, with the next poll that gets through                                                                       |
| `tracker`     | The same for the tracker                                                     | The same                                                                                                              |
| `proxmox`     | The cluster does not answer, or a worker could not be made                   | By itself, with the next sweep that gets through                                                                      |
| `access`      | An account was refused a step of a run: it has lost a right                  | Give it the right back. Then by itself                                                                                |
| `invariants`  | The target's `docs/invariants.md` cannot be read, so no ticket can be judged | Mend that file. Then by itself                                                                                        |
| `target`      | The target's protected branch or its pins cannot be read                     | By itself, with the next poll that can read them                                                                      |
| `template`    | New worker templates could not be asked for                                  | [Build them by hand](runbooks/vm-template.md), or by itself                                                           |
| `red-main`    | The target's protected branch is red by the code                             | By itself, with a green run of the same jobs, or by hand ([runbook](runbooks/red-main.md))                            |

A single ticket class can hold still too, while the others go on: `stopped` in the status' `classes`, because people rewrote too much of its work ([runbook](runbooks/daily-report.md#a-class-has-stopped)).

## Why a ticket is blocked

Nothing blocks for a trouble that is not the ticket's: then it stays queued. What does block it, and what to do before you add `agent:ready` again:

| The comment is about                       | Do                                                                                                                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A file that is guarded or out of bounds    | If the change is right, name the file in `unlock_paths`. If it is in `excluded_paths` and was not planned, say in the ticket that it has to change. What the ticket itself has in `out_of_bounds` only opens when you take it out there |
| A test that checks less than before        | Read the change. If the test has to change, name its file in `unlock_paths`                                                                                                                                                             |
| A change to git's hooks                    | The agent went wrong: say in the ticket how to do without                                                                                                                                                                               |
| A question with no safe reading            | Answer the `DECISION:` ticket, then put the answer into this one                                                                                                                                                                        |
| The plan did not pass                      | The comment has what was wrong with it. Mostly the ticket needs something that it puts out of bounds itself, or that the repo guards                                                                                                    |
| Two runs that failed, or CI that stays red | Read the [transcript](runbooks/dispatcher-host.md#transcripts) of the last run. The ticket is often too large, or a criterion contradicts the code                                                                                      |

## While you work on this repo

| It says                                        | Do                                                                                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The check `reference` fails                    | The documents and the code are apart: [where each belongs](../CONTRIBUTING.md#documentation)                                                                         |
| A check of `check-quality-parity` fails        | `ci.yml` is not what that script expects. Both change together                                                                                                       |
| `check-breaks` finds its code no longer        | You moved a guard: move its line in `scripts/check-breaks.ts` along                                                                                                  |
| `check:coverage` refuses the run               | It is of another state of the files: run `bun run test:coverage` again                                                                                               |
| `a test tried to reach <host>`                 | It has no fake node ([testing](testing.md#doubles-to-use)), or you did not start it from the repo's root                                                             |
| `knip` names an export                         | Nothing uses it: drop the export, or the code                                                                                                                        |
| `check-secrets` finds something in the history | It is in a commit of your branch, so deleting it in a later one does not help. Rewrite the branch before its first push, and replace the secret if it was a real one |
