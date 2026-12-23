# Status, pause and resume

Asks the running dispatcher what it is doing, and holds back new work. Each command runs from a checkout on the operator's machine, which needs root SSH to `dispatcher.node` (`config/factory.yaml`):

```bash
bun run dispatcher:status
bun run dispatcher:pause "<why>"
bun run dispatcher:resume
bun run dispatcher:resume <credential profile>
bun run dispatcher:resume red-main
bun run dispatcher:resume class <ticket class>
```

They reach `http://127.0.0.1:<port>` on the dispatcher's own host (`dispatcher.operator` in `config/factory.yaml`), which nothing outside that host can. The token is `/etc/agent-factory/secrets/operator.token`, made by `setup.sh` at a deploy; it never leaves the host. To replace it, delete the file and deploy again.

While the loop that takes and follows tickets is off (`loop.on` is `false`; `dispatcher-host.md`, The loop), webhooks are only stored, and what this page says about polls, sweeps and runs does not happen.

## Pause

A pause stops new runs. What a worker already has goes on to its end: a run in a VM finishes, and its branch is still pushed and its PR opened. Tickets stay queued, webhooks are still taken in, and PRs are still followed.

It worked when the answer lists `"source": "operator"` under `paused`. The pause stays until `dispatcher:resume`, also over a restart or a deploy. A second pause replaces the reason of the first.

## Resume

`dispatcher:resume` takes back the operator's pause and that of a deployment, which pauses again within two minutes while it still waits for a run. It takes back nothing else; with the name of a credential profile, that profile's pause instead (`credential-profiles.md`), and with `red-main`, that of a red protected branch (`red-main.md`). With `class <name>` a ticket class takes new runs again that had stopped because people rewrote too much of its work (`daily-report.md`). `"resumed": false` means there was none. If `paused` still lists something, that keeps new work back:

| `source`      | What is wrong                                                                                                        | Lifted by                                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `forge`       | The forge does not answer, or refuses the factory's account                                                          | The next poll that gets through                                                                                     |
| `tracker`     | The same for the tracker                                                                                             | The next poll that gets through                                                                                     |
| `proxmox`     | The cluster does not answer, or a clone, a VM's start, the toolchain check in it or handing it the credential failed | The next janitor sweep that gets through. It comes back with the next run if the sweep does not need what is broken |
| `access`      | The forge or the tracker refused the factory a step of a run: an account lost a right                                | The next run that gets its PR through, or 20 minutes without another refusal. Give the account its right            |
| `invariants`  | The target's invariants document cannot be read or does not fit the ticket classes, so no ticket can be judged       | The next poll that finds it right                                                                                   |
| `target`      | The protected branch or its toolchain pins cannot be read                                                            | The next poll that can read them                                                                                    |
| `template`    | Asking for new worker templates failed                                                                               | The next poll that can ask. `vm-template.md` builds them by hand                                                    |
| `red-main`    | The target's protected branch is red by the code. The reason names what failed and the ticket                        | A run of that branch in which the same jobs are green, or `dispatcher:resume red-main` (`red-main.md`)              |
| `live-proofs` | Nothing: the live proofs or a play of the [benchmark](benchmark.md) are running, and no run may start beside them    | Their end (`live-proofs.md`)                                                                                        |

The reason in the answer is the error as it came. None of these has to be lifted by hand; remove the cause. Only `red-main` may be, when you know better than the last run.

## Status

| Field        | Says                                                                                                                                                                                                                                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loop`       | `on`: whether it takes tickets at all (`dispatcher.loop.enabled`). `last_turn`: when it last looked for work and every part of that worked. More than a few minutes ago: it hangs, or a part fails each time. Read the log and restart it                                                                                                                               |
| `paused`     | What holds back new work, and since when. Empty: nothing does, as long as the loop goes round                                                                                                                                                                                                                                                                           |
| `queued`     | How many tickets wait for their first run, or for another try at it, by ticket class                                                                                                                                                                                                                                                                                    |
| `jobs`       | Each ticket the factory has not finished with: its state, why, and since when it is there or a worker last took it; its PR; its run with the VM and the last step that began or ended. `waits_until`: nobody takes it up before then                                                                                                                                    |
| `jobs.stuck` | The ticket's worker died, or its run has recorded nothing for 10 minutes longer than a whole run may take (`workers.run.max_run_minutes`). Read the log (`dispatcher-host.md`, Service); a restart of the dispatcher takes the ticket up again                                                                                                                          |
| `vms`        | The worker VMs the cluster lists now, with their status and age. A VM whose run is over goes with the next sweep (`stuck-vm.md`). `missing`: VMs of a run that the cluster does not list: gone, or the factory's token may no longer see them (`proxmox-access.md`). `unreadable`: listed, but the cluster would not say what they are. `unknown`: why there is no list |
| `last_24h`   | How many tickets came to review, to a person (`needs_spec`, `blocked`) or to an end in the last 24 hours. One that went from review to done counts under both                                                                                                                                                                                                           |
| `classes`    | Each ticket class: whether it has stopped, what came of its tickets in the last 30 days, and how its last ones went (`daily-report.md`)                                                                                                                                                                                                                                 |
| `profiles`   | Each credential profile: whether it is paused, until when and why, and what it used in the last 24 hours (`credential-profiles.md`)                                                                                                                                                                                                                                     |

## When it does not answer

| It says                                             | Cause                                                                                                                                         |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `root@<node>: ssh failed ...`                       | No SSH to the node                                                                                                                            |
| `curl: (7) Failed to connect`                       | The dispatcher is down: `dispatcher-host.md`. With `operator.token: No such file` before it, its release is from before this endpoint: deploy |
| `operator.token: No such file` and `"unauthorized"` | The token file was deleted after the dispatcher started. Deploy                                                                               |
| `"unauthorized"` alone                              | The token file changed after the dispatcher started. Restart the dispatcher                                                                   |
