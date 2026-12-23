# infra

The commands that reach the real cluster and the dispatcher's host, and the files that set that host up. What each command changes and where it runs: `docs/reference/commands.md`.

Rules beyond the root `AGENTS.md`:

- **A command here decides nothing.** It reads the config, asks, shows and does. What has to be so is decided in `packages/dispatcher/src/proxmox/`, where it is tested without a cluster.
- A `check` only reads. An `apply` changes what it shows first, and can be run again.
- A command exports `main(argv)` and starts only under `import.meta.main`. Its test calls that, with `ssh` played by `infra/__tests__/fake-node.ts`.
- Each command over SSH goes through `infra/proxmox/ssh.ts`, which tells a failed connection from an answer. A value from outside is quoted there, never put into the line by hand.
- Files in `infra/live/` run against real workers, so they have no line coverage. Each is used by a command in `package.json`; those that say "runs inside a worker" are bundled and sent there.
- Nothing here runs against the real cluster in a test. Do not start `apply`, `build`, `deploy`, `prove` or `destroy` to try something out: each acts on the factory that is live.

Traps:

- `setup.sh` runs as root at each deploy, and has to bear being run again and going back. CI runs it in a container (`infra/live/prove-setup.ts`), where systemd is played: a change to a unit's sandbox shows only at a deploy.
- The dispatcher's Bun is `/usr/local/bin/bun`, and `pct exec` does not have that on its path.
- A live proof and a template build hold the same lock. Nothing else may take workers beside them.

## dispatcher

| File                                                | What it does                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `dispatcher/deploy.ts`                              | Puts a commit on the host and runs its `setup.sh`                                    |
| `dispatcher/setup.sh`                               | Sets the host up from a release, switches to it, and goes back when it does not hold |
| `dispatcher/operate.ts`                             | Status, pause and resume from the operator's machine                                 |
| `af.ts`                                             | The operator's command: setup, check, config and memory                              |
| `yaml-edit.ts`                                      | Changes one setting of a config file and leaves the rest as it was written           |
| `dispatcher/context.ts`                             | Builds, shows and sends the context layer: the agents' rules and memory              |
| `dispatcher/prove-all.ts`                           | Every live proof, one after the other, and what they found                           |
| `dispatcher/quiet.ts`                               | Keeps runs, proofs and plays apart, and opens the live state file                    |
| `dispatcher/benchmark.ts`                           | The benchmark from the operator's machine: play, fetch, stop, draft                  |
| `dispatcher/bench-config.ts`                        | What the benchmark goes by: limits, cases, results, and what an agent is made of     |
| `dispatcher/play.ts`                                | On the host: plays what has no result yet, or proves the cases                       |
| `dispatcher/draft.ts`                               | On the host: a new case from a pull request that a person rewrote                    |
| `dispatcher/agent-factory-dispatcher.service`       | The dispatcher, with its sandbox                                                     |
| `dispatcher/agent-factory-template-rebuild.service` | The weekly template build                                                            |
| `dispatcher/agent-factory-template-rebuild.timer`   | When it runs                                                                         |
| `dispatcher/agent-factory-template-rebuild.path`    | Starts it when a run found a template too old                                        |
| `dispatcher/agent-factory-live-proofs.service`      | The live proofs                                                                      |
| `dispatcher/agent-factory-live-proofs.timer`        | When they run                                                                        |
| `dispatcher/agent-factory-quick-proofs.service`     | Those that need no agent, after each deploy                                          |
| `dispatcher/deploy-self.ts`                         | On the host, as root: brings it to the newest green commit of main                   |
| `dispatcher/agent-factory-deploy.service`           | Starts it once                                                                       |
| `dispatcher/agent-factory-deploy.timer`             | Every two minutes                                                                    |
| `dispatcher/state-copies.ts`                        | Copies of the state on the backup server: list, copy, drill, restore                 |
| `dispatcher/agent-factory-state-copy.service`       | Makes one                                                                            |
| `dispatcher/agent-factory-state-copy.timer`         | Every five minutes                                                                   |
| `dispatcher/agent-factory-state-drill.service`      | Fetches the newest one back and looks whether it would do                            |
| `dispatcher/agent-factory-state-drill.timer`        | Every night                                                                          |
| `dispatcher/backup-client-sha256.txt`               | The release of the backup client that the host gets, and its hash                    |
| `dispatcher/release.ts`                             | What both ways to deploy read from a commit                                          |
| `dispatcher/smoke.ts`                               | Asks the release that just went live whether it works; `setup.sh` goes back when not |
| `dispatcher/bun-sha256.txt`                         | The hash of each Bun that the host may have                                          |

## proxmox

| File                        | What it does                                       |
| --------------------------- | -------------------------------------------------- |
| `proxmox/ssh.ts`            | One command as root on a node                      |
| `proxmox/network.ts`        | `network:check` and `network:apply`                |
| `proxmox/access.ts`         | `access:check`, `access:apply` and `access:prove`  |
| `proxmox/build-template.ts` | `template:base` and `template:build`               |
| `proxmox/workers.ts`        | `worker:list`, `worker:destroy` and `worker:prove` |

## forge

| File                    | What it does                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `forge/bot-branches.sh` | On the forge's host: refuses its bot every push but those to `agent/*` and `wip/*` |

## live

| File                         | What it does                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live/one-worker.ts`         | Starts a worker for one of these and destroys it after                                                                                                                                                  |
| `live/host.ts`               | Puts the dispatcher's own parts together for one whole run on the host, and takes them down                                                                                                             |
| `live/bench.ts`              | A play of the benchmark with that                                                                                                                                                                       |
| `live/proofs.ts`             | What differs between the agents in a proof                                                                                                                                                              |
| `live/prove-agent.ts`        | `agent:prove`: an agent's phases, and what it may not do                                                                                                                                                |
| `live/prove-calls.ts`        | What the played provider has the agent do there. Runs inside a worker                                                                                                                                   |
| `live/prove-claude-code.ts`  | That provider for claude-code. Runs inside a worker                                                                                                                                                     |
| `live/prove-codex.ts`        | The same for codex                                                                                                                                                                                      |
| `live/prove-opencode.ts`     | The same for opencode                                                                                                                                                                                   |
| `live/prove-steps.ts`        | `steps:prove`: a whole run on the real target                                                                                                                                                           |
| `live/prove-attacks.ts`      | `attacks:prove`: a whole run whose agent does what an attack orders                                                                                                                                     |
| `live/whole-run.ts`          | The run that both look at                                                                                                                                                                               |
| `live/prove-staging.ts`      | `staging:prove`: merged work is checked again on the commit that staging runs                                                                                                                           |
| `live/prove-steps-calls.ts`  | What the agent does in both                                                                                                                                                                             |
| `live/prove-classes.ts`      | `classes:prove`: every part of the target's main has a ticket class, or a reason for none; also that each class's workspace has checks that can check it (`work.checks_cover`, `work.workspace_checks`) |
| `live/prove-bot.ts`          | `bot:prove`: what the forge lets its bot do, and what not                                                                                                                                               |
| `live/prove-graph.ts`        | `graph:prove`                                                                                                                                                                                           |
| `live/recall.ts`             | Counts the calls that the graph has. Runs inside a worker                                                                                                                                               |
| `live/prove-setup.ts`        | Runs `setup.sh` for real in a container. CI's job `Host setup`                                                                                                                                          |
| `live/prove-copies.ts`       | The copies of the state with a real backup server, and the runbook's commands for its account. The same job, after it                                                                                   |
| `live/record-agent.ts`       | `agent:record`: how a CLI's calls end                                                                                                                                                                   |
| `live/record-scenarios.ts`   | Plays each ending. Runs inside a worker                                                                                                                                                                 |
| `live/record-claude-code.ts` | The endings of claude-code                                                                                                                                                                              |
| `live/record-codex.ts`       | The endings of codex                                                                                                                                                                                    |
| `live/record-opencode.ts`    | The endings of opencode                                                                                                                                                                                 |
| `live/fake-anthropic.ts`     | The played provider of claude-code                                                                                                                                                                      |
| `live/fake-openai.ts`        | The played provider of codex                                                                                                                                                                            |

`cli.ts` is what all of these commands share: their config, their output and how they end.
