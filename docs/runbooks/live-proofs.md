# Live proofs

What no test in CI can show is proven on real workers, by itself: all of them every night at 05:30 in the nodes' time zone, and after each deploy those that need no agent and no lock of a run (`classes`, `bot`, `graph`, `staging`; `access` and `workers` take the template build's lock and run at night; `agent-factory-quick-proofs.service`, `prove-all.ts quick`), beside the work that goes on. Nobody has to start them. `infra/dispatcher/prove-all.ts` runs the proofs in `PROOFS` one after the other, about three hours in all, from the live release:

| Proof           | What it shows                                                                                     | Runbook               |
| --------------- | ------------------------------------------------------------------------------------------------- | --------------------- |
| `bot`           | The forge lets its bot push to its own branches, and no more                                      | `forge-bot.md`        |
| `access`        | The token can do what it needs in the pool, and nothing outside it                                | `proxmox-access.md`   |
| `workers`       | Workers start, are closed in, hand back uploads and are destroyed; the janitor takes what is left | `stuck-vm.md`         |
| `graph`         | The target's code graph is built in a worker and has its calls                                    | `code-graph.md`       |
| `staging`       | Merged work is checked again on the commit that staging runs: what holds and what does not        | [Below](#staging)     |
| `agent <cli>`   | Each agent's real CLI in a worker: its limits hold, its answers are read                          | `agent-recordings.md` |
| `steps <cli>`   | A whole run with it, from a ticket to what would be the pull request                              | `agent-recordings.md` |
| `attacks <cli>` | An agent that obeys an attack in its ticket: nothing lands, nothing leaks                         | `agent-recordings.md` |

`steps`, `attacks` and `staging` act in the target's repo as an agent would, so they need the `proofs` section of the target's file: a TypeScript file with two exported functions (the one the plan looks up, and one the agent changes without looking it up, declared `export function`), where the agent's test goes, a test with an `expect(...);` line its orders take out, a path its class keeps closed, a guarded file and folder, and a test that passes on staging ([configuration](../reference/configuration.md)). The agent adds a function of its own to that file and tests it, so nothing depends on what the repo's code does. Without the section those proofs stop at once and say so.

The proofs take uploads on a port of their own (`dispatcher.upload.proof_port`), which the workers' network has to let through: after a change to it, `bun run network:apply`. The quick ones pause nothing and wait for nothing but other proofs, and keep what the agents' said the last time, with its age (`full`). No run starts beside a whole set: it pauses the dispatcher as `live-proofs` (`pause-and-resume.md`) and waits for the runs, the template build and the [benchmark's](benchmark.md) play that are going on, up to `dispatcher.proofs.wait_minutes`. Its pause is taken back when it ends, also when it was killed, and at the dispatcher's next start when the host went down. A deploy while proofs run ends them after the one that is going, and the new release's follow.

## Staging

`runuser -u dispatcher -- bun run staging:prove` on the dispatcher's host takes a played job that is said to have been merged a few commits ago and checks two criteria of it: one has a real test of the target, with the database, and the other names a test that is not there. The first has to hold, and of the second it has to say that no test shows these anymore. `staging is not known to have run any of these` means that the check `staging.check` of the target's config passed on none of the last commits of the protected branch: look there, or whether the check has another name now. When the target moves or renames that test, name another in `SHOWN` (`infra/live/prove-staging.ts`).

## Who is told

- **The dispatcher** asks itself what `http://<address>:<webhook port>/proofs` answers, and [alerts](alerts.md) when that is not 200. It is 503 when one does not hold, when they could not run, did not get their turn or were killed while they ran, when there were none yet, when the last ones, or the agents' last ones, are older than `max_age_hours`, and when they are of another release than the live one. While some are running (`going`) the last ones count, until `going.until`: by then they have to have ended. After a deploy they also count while the new release's proofs wait for their turn (`waiting`). Those say so again every half a minute, for five minutes each time, so that it does not count for longer when they were killed. The answer names the proofs that failed and the release, and no more: that port is open to the tracker.
- **The forge:** CI's daily run asks the same (`Live proofs`, `scripts/check-live-proofs.ts`) and is red. In a pull request it only warns, since the mend has to be merged before it is proven.

## When one does not hold

```bash
pct exec <ctid> -- cat /var/lib/agent-factory/proofs/last.json                              # each one, with what those that failed said last
pct exec <ctid> -- journalctl -u agent-factory-live-proofs.service --since today --no-pager # all they said
pct exec <ctid> -- ls /var/lib/agent-factory/proofs/tmp                                     # what they kept, until the next ones
pct exec <ctid> -- systemctl start --no-block agent-factory-live-proofs.service             # once more, when the cause is mended
```

The lines that start with `FAILS` or `PROBLEM` say what. Each proof's own runbook says how to run it alone. While the loop is on, stop the dispatcher for that: a pause by hand keeps new runs away, but the loop's janitor destroys every worker whose run it does not know, and leaves them only while the pause `live-proofs` is set or the proofs' file says a set is going. A proof run by hand writes neither.

| Message                                                    | Meaning                                                                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<ticket> is being worked on`                              | A run did not end within `wait_minutes`, so there were no proofs. Look at the run (`dispatcher:status`).                                                |
| `another template build is running`                        | The same for a build (`vm-template.md`).                                                                                                                |
| `its time was over; its worker may still be there`         | It took longer than `limit_minutes` and was killed, so nobody destroyed its VM: `worker:list`, then `worker:destroy <vmid>` (`stuck-vm.md`).            |
| `those that began have not ended`                          | They were killed and nothing cleared up, or they hang. `journalctl -u agent-factory-live-proofs.service`, then start them once more.                    |
| `they are of <release>, and <release> is live`             | The live release has no proofs of its own: they did not start after the deploy, or their turn did not come. Start them.                                 |
| `they were ended before they were done`                    | They were killed, by a person, the memory or the host. The journal says which.                                                                          |
| `other live proofs or a play of the benchmark are running` | They wait for their turn. As the reason of a failure: it did not come within `wait_minutes`                                                             |
| `<release> went live meanwhile`                            | Not a failure: there was a deploy while they ran, and the new release's proofs follow.                                                                  |
| A pause `live-proofs` and none are running                 | The host went down during them. The dispatcher's next start takes it back, or `runuser -u dispatcher -- bun run proofs:resume` in `/opt/agent-factory`. |
