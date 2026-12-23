# Documents

Every document of this repo, by what you want to do. One that is missing here fails CI.

## Understand it

| Document                        | What it answers                                                                |
| ------------------------------- | ------------------------------------------------------------------------------ |
| [README](../README.md)          | What this is, how a ticket becomes a pull request, and its status              |
| [Architecture](architecture.md) | How it works and why, part by part                                             |
| [Security](security.md)         | Who can reach what, what an agent can do at worst, and how to report a problem |
| [Glossary](glossary.md)         | What the words mean here                                                       |
| [Decisions](adr/README.md)      | What was decided, and why                                                      |

## Run your own

| Document              | What it answers                                                       |
| --------------------- | --------------------------------------------------------------------- |
| [Install](install.md) | From a fresh clone to a first ticket worked by an agent, step by step |

## Give it work

| Document              | What it answers                                                     |
| --------------------- | ------------------------------------------------------------------- |
| [Tickets](tickets.md) | What a ticket has to say, with an example, and what the labels mean |

## Change it

| Document                                  | What it answers                                                                    |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| [Contributing](../CONTRIBUTING.md)        | Setup, daily commands, reviews, pull requests, CI                                  |
| [Code of conduct](../CODE_OF_CONDUCT.md)  | How we treat each other here                                                       |
| [Reporting a problem](../SECURITY.md)     | How to report a security problem in private                                        |
| [Testing](testing.md)                     | Which test goes where, and which double to use                                     |
| [Extending](extending.md)                 | How to add an agent, a ticket class, a target, a guard, a tool, a proof, a package |
| [Build spec](build-spec.md)               | What is built in which order, and what comes next                                  |
| [Audit and roadmap](audit-and-roadmap.md) | What was there before this, and what was taken from it                             |

## Look something up

| Document                                    | What it has                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| [Commands](reference/commands.md)           | Every `bun run` command: where it runs and whether it changes something |
| [Configuration](reference/configuration.md) | Every key in `config/`                                                  |
| [State machine](reference/state-machine.md) | Every state of a job, step of a run, event and table                    |
| [Endpoints](reference/endpoints.md)         | Every address that the dispatcher answers, and how                      |
| [Secrets](reference/secrets.md)             | Every secret by name and place, and how to replace it                   |

## Run it

Begin with [troubleshooting](troubleshooting.md) when something is wrong. The [runbooks](runbooks/README.md) have the procedures:

| Runbook                                                  | For                                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| [The protected branch is red](runbooks/red-main.md)      | Finding what broke it, and ending the pause                                 |
| [Status, pause and resume](runbooks/pause-and-resume.md) | What it is doing now, and how to hold it back                               |
| [Dispatcher host](runbooks/dispatcher-host.md)           | Deploy, rollback, logs, webhooks, uploads, backup and restore               |
| [Live proofs](runbooks/live-proofs.md)                   | What runs every night on real workers, and what to do when it does not hold |
| [The benchmark](runbooks/benchmark.md)                   | Trying a change to the agents on past tickets before it goes live           |
| [A lost host](runbooks/lost-host.md)                     | The dispatcher's host is gone: make it anew                                 |
| [Copies of the state](runbooks/state-copies.md)          | Where they are, and how to put one back                                     |
| [Alerts](runbooks/alerts.md)                             | What the factory tells you by itself, and what to do then                   |
| [The daily report](runbooks/daily-report.md)             | What the factory did and how well, and a ticket class that has stopped      |
| [Credential profiles](runbooks/credential-profiles.md)   | What the agents sign in with, and what they have used                       |
| [Stuck worker VMs](runbooks/stuck-vm.md)                 | A VM that should be gone, or one that does not start                        |
| [Worker template](runbooks/vm-template.md)               | Build, check and roll back what workers are cloned from                     |
| [Worker network](runbooks/worker-network.md)             | What a worker reaches, and how to prove it                                  |
| [Proxmox access](runbooks/proxmox-access.md)             | The dispatcher's rights on the cluster                                      |
| [Forge's bot](runbooks/forge-bot.md)                     | What holds it to its own branches                                           |
| [Agent recordings](runbooks/agent-recordings.md)         | When the version of an agent's CLI moves                                    |
| [Code graph](runbooks/code-graph.md)                     | How good the graph of the target is, and a run without one                  |
