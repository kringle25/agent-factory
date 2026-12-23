# Alerts

Nobody has to look at the factory to know that it is in trouble. Two things tell you, and neither can stand in for the other:

- **The dispatcher** looks every minute for the troubles below (`packages/dispatcher/src/alerts.ts`) and posts what is new and what is over to a chat channel, in the form of Slack's incoming webhooks.
- **The monitor**, on another machine, asks `http://<address>:<webhook port>/health` every minute and alerts when the answer is not 200. A process cannot say that it is dead, so this is for the dispatcher itself: it is down, its host is down, its loop has stopped, or its alerts do not get through. Give it an address of its own, or it goes silent with the address of the dispatcher's.

A trouble is told once, when it has lasted `dispatcher.alerts.settle_minutes`, and once more when it has been gone that long. One that ends by itself before that is not told, and neither is a restart. What was told is in `dispatcher.alerts.file`, so a deploy does not tell it again. What the chat did not take is there too, and is sent every minute until it does, also when the trouble is over by then.

Once a day the channel also gets the [daily report](daily-report.md).

## What is told

| Alert                                                         | What to do                                                                                                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<ticket> is stuck: ...`                                      | [Status](pause-and-resume.md#status), then [its VM](stuck-vm.md)                                                                                       |
| `<ticket> gets nowhere: ...`                                  | [Below](#a-ticket-gets-nowhere)                                                                                                                        |
| `<ticket> was merged ...`                                     | [Below](#merged-work-does-not-hold-on-staging)                                                                                                         |
| `no new work since ..., paused by <pause>: ...`               | The row of that pause in [troubleshooting](../troubleshooting.md#what-pauses-new-work)                                                                 |
| `credential profile <name> is paused ...`                     | Its budget or allowance is used up, or it has to sign in again: [profiles](credential-profiles.md#when-a-profile-is-paused)                            |
| `the ticket class <name> takes no new runs: ...`              | [A class has stopped](daily-report.md#a-class-has-stopped)                                                                                             |
| `the last rebuild of the worker templates failed`             | [Worker template](vm-template.md). Runs go on with the templates from before                                                                           |
| `the timer of the template rebuild is ...`                    | `systemctl start agent-factory-template-rebuild.timer` on the host, or deploy                                                                          |
| `nothing waits for the runs that ask for a new template: ...` | `systemctl start agent-factory-template-rebuild.path` on the host, or deploy. Until then only the weekly rebuild helps a run whose template is old     |
| `main does not go live: ...`                                  | The message's row in [deploy](dispatcher-host.md#deploy)                                                                                               |
| `the live proofs do not hold: ...`                            | [When one does not hold](live-proofs.md#when-one-does-not-hold)                                                                                        |
| `the state is not copied: ...`                                | [When an alert came](state-copies.md#when-an-alert-came). The factory works on, but a lost host would cost more than minutes                           |
| `a copy of the state may be of no use: ...`                   | The same                                                                                                                                               |
| `the secret <file> ...`                                       | Its row in [secrets](../reference/secrets.md#on-the-dispatchers-host) says how to replace it, or give it an owner and a limit in `config/factory.yaml` |
| `the daily report cannot be made: ...`                        | [No report came](daily-report.md#no-report-came)                                                                                                       |
| `only ... % is free on the disk ...`                          | [Below](#the-disk-runs-low)                                                                                                                            |
| `cannot tell whether something is wrong with ...`             | The look itself failed or hung, and the rest of the line says why. What it told before counts until it can look again                                  |
| The monitor: not 200, or no answer                            | [Below](#the-monitor-alerts)                                                                                                                           |

Not told for the first day, because it is part of the work: a pause by a person, for the live proofs or for a deployment. After a day somebody has forgotten it.

Not told here: that the nightly backup of the whole container failed. The container cannot see it, and the cluster reports on its own jobs. What the factory itself cannot do without, its state, is in the copies above.

## A ticket gets nowhere

Its runs end before an agent has started, for one of two reasons that are tried again without a limit and pause nothing, since no tokens are spent. This is told when it has gone on for longer than one run may take, counted from the first of them. A run that got further, or ended for another reason, starts the count anew: those are counted elsewhere, or pause new work and are told as that. The line ends with what the last one met:

- **`no node could take a worker`**: the nodes are full, or `workers.node_budget_mb` in `config/factory.yaml` is smaller than one worker. [A VM that hangs](stuck-vm.md) may hold the room.
- **`the forge or the tracker did not answer`**: the dispatcher's log has the answer it got. When it lasts, the forge's or the tracker's own status page says more.

To take the ticket away from the factory, remove its `agent:ready`. The alert ends when a run gets further.

## Merged work does not hold on staging

After a merge the tests of the ticket's acceptance criteria run once more, on the commit that staging runs (architecture section 4, step 17). The ticket says what came of it.

- **`... on staging it doesn't do what was asked for`**: the ticket is open again and `agent:blocked`, and its comment names the criterion, the commit and the last that the test printed. Look at what was merged since: either that or this work has to change. Add `agent:ready` to have an agent do it on a new branch, or mend it yourself.
- **`... couldn't be confirmed on staging ...`**: nothing could be shown, for the reason that follows. Where staging is not known to have run the merge, look at the check that `staging.check` in the target's config names, on the protected branch's last commits. Where the worker or the template failed, the row for that in [troubleshooting](../troubleshooting.md) helps. Where it says that no test shows these anymore, other work removed or renamed the test: see that the new one still covers the criterion. It is not tried again by itself: run the tests that the pull request lists, or look at the site.

The alert ends when the ticket gets a new job, and after a week in any case.

## The monitor alerts

```bash
curl -s http://<address>:<webhook port>/health                                              # what is wrong, when it answers
pct exec <ctid> -- systemctl status agent-factory-dispatcher.service --no-pager             # on <node>, when it does not
pct exec <ctid> -- journalctl -u agent-factory-dispatcher.service -n 100 --no-pager
```

| `problem`                                    | Meaning                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alerts do not get through, ...`             | The log's last line `alerts: not told yet` says why: no address, a wrong one, or the chat does not answer. The `alerts:` lines before it are what waits                                                                                                                     |
| `what was told cannot be saved, ...`         | The disk is full, or `dispatcher.alerts.file` cannot be written. A restart would tell everything again, and lose what waits                                                                                                                                                 |
| `nothing looks for troubles any more`        | The looks hang. The log's last `alerts:` lines, then restart the service                                                                                                                                                                                                    |
| `the loop that works on tickets has stopped` | No turn has ended with all its parts done for 15 minutes. Read the log: a part that fails says so, and one ticket or pull request that cannot be followed only once, when it began. If nothing is there it hangs, so restart the service: a job goes on after its last step |
| No answer at all                             | The service or the host is down: [service](dispatcher-host.md#service)                                                                                                                                                                                                      |

## The disk runs low

```bash
pct exec <ctid> -- df -h /var/lib/agent-factory
pct exec <ctid> -- du -xh --max-depth=2 /var/lib/agent-factory /opt /var/log
```

Transcripts are the first to grow; those older than `dispatcher.transcripts.keep_days` are removed by themselves, so a lower number frees space at the next deploy. The journal: `journalctl --vacuum-size=200M`. Otherwise give the container a larger disk (`pct resize`). Never delete `state.sqlite` or one of the files beside it.

## The channel

The address of the channel's webhook is a secret: whoever has it can post there. Make one in the chat for that channel alone, and put it in place as a [credential](credential-profiles.md#put-a-secret-in-place) is, as `alerts-webhook.url`. No restart: within a minute the channel gets `The factory's alerts come here from now on.`, and `/health` is 200. Without that message the address does not work. One that stops working later shows with the first alert it does not take: that alert waits, and `/health` is 503 until it got through.

Without that file the dispatcher works all the same, but `/health` is 503, so the monitor says that nobody would be told.

## Prove it

Once when the monitor is set up, and when it has moved to another machine. Pause first, so that no run is cut off:

```bash
bun run dispatcher:pause "proving the monitor"
pct exec <ctid> -- systemctl stop agent-factory-dispatcher.service                          # on <node>
# The monitor alerts in the channel within its interval and retries.
pct exec <ctid> -- systemctl start agent-factory-dispatcher.service
# It says that it is over. Then:
bun run dispatcher:resume
```

That each kind of trouble becomes one alert is tested in CI (`packages/dispatcher/src/__tests__/alerts.test.ts`), with the trouble planted and the chat played.
