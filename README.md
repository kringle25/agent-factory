# Agent Factory

A self-hosted factory that turns tickets into pull requests. Label a ticket `agent:ready`, and a coding agent works on it in a virtual machine of its own. What the agent makes is checked, reviewed and pushed as a pull request. CI says whether it is good, and a person merges it.

The **dispatcher** does everything that has an effect outside: it starts and destroys the machines, pushes, opens the pull request, follows CI and keeps the ticket up to date. The **agent** edits files in its machine and nothing else. It has no login for the forge, the tracker or the cluster.

## What it works with

| Part                            | Choices                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Workers                         | [Proxmox VE](https://www.proxmox.com/): every worker is a VM cloned from a template the factory builds, on a network it sets up |
| Forge (where the code is)       | Forgejo or GitHub                                                                                                               |
| Tracker (where the tickets are) | Linear or Jira Cloud                                                                                                            |
| Agents                          | Claude Code, Codex or opencode, each with a subscription or an API key                                                          |
| Target repo                     | Any git repo whose tests run from the command line; TypeScript is judged most closely today                                     |

The forge and tracker are providers behind one interface each ([extending](docs/extending.md) says how to add another).

## How a ticket becomes a pull request

1. **Intake.** The ticket has to say what to change, how that is tested, and what is out of bounds ([tickets](docs/tickets.md)). If it does not, an agent reads the repo and works out what is missing; what only a person can decide becomes one `DECISION:` ticket.
2. **A worker.** A VM is cloned from a template that has the target repo and its tools, on a network that reaches the internet and nothing else of yours.
3. **Plan, then work.** The agent writes a plan, which is checked before it may start. Then it makes the change. The target repo's own hooks and tests run, and what they say goes back to it.
4. **Review.** The dispatcher runs a test for each acceptance criterion, which has to fail without the change and pass with it. Two fresh reviewers read the change and a third judges the criteria, and the agent answers each finding.
5. **Out of the machine.** One commit is handed back, the VM is destroyed, and the diff guard looks for anything an agent may not do: weaken a test, touch a guarded file, go where neither the ticket nor the plan does.
6. **Pull request and CI.** The dispatcher pushes, opens the pull request and follows CI. Red: the agent repairs it, a set number of times at most. Green: the ticket goes to review.
7. **A person merges.** Nothing here can.

The [architecture](docs/architecture.md) has the whole of it, and the [state machine](docs/reference/state-machine.md) every state and step.

## The context layer

What every agent follows, and what the factory has learned, live in `config/context/` as plain files you keep in git:

- **rules**: Markdown files of how work is done here. `context.yaml` names those every agent gets and those each ticket class adds.
- **memory**: one note per thing learned from a run. You propose notes into `memory/inbox/` (`bun run af memory add`) and accept the ones that hold. Agents get the notes for their ticket's class, so they act the same from one run to the next.

`bun run dispatcher:context` shows what agents will get; with `--send <hash>` it sends that to the dispatcher. New rules go live once the benchmark has seen agents do no worse with them.

## Start

To work on the factory itself you need [Bun](https://bun.sh) in the version `package.json` names under `packageManager`, git, `shellcheck`, `openssl` and `curl`.

```bash
git clone <this repo> && cd agent-factory
bun install      # also points git at this repo's hooks
bun run test     # every test; nothing outside your machine is reached
bun run qc       # every static check; ends with "QC failures: 0"
```

[CONTRIBUTING](CONTRIBUTING.md) goes on from there.

To run a factory of your own you need a Proxmox VE cluster, a Forgejo or GitHub repository, and a Linear workspace or a Jira Cloud project. [Install](docs/install.md) goes from a fresh clone to a first ticket worked by an agent: `bun run af setup` asks for each part and writes `config/`, and `bun run af check` says what is wrong.

## Status

Young software, built for one team's repo and opened up from there. Every step of a run is proven against real workers by the live proofs, but expect to read the runbooks, to make the example target your repo's, and to find rough edges. Issues and pull requests are welcome.

## Where things are

| Folder      | What is in it                                                                           |
| ----------- | --------------------------------------------------------------------------------------- |
| `packages/` | The dispatcher, the agents' adapters, the diff guard, the code graph, the context layer |
| `config/`   | Every value that belongs to your factory or to a target repo, with examples             |
| `infra/`    | The dispatcher's host, the cluster, and what runs against real workers                  |
| `scripts/`  | The repo's own checks                                                                   |
| `docs/`     | [Every document, by what you want to do](docs/README.md)                                |

An agent that works on this repo begins with [AGENTS.md](AGENTS.md). Something broken? [Troubleshooting](docs/troubleshooting.md).

## Licence

[Apache License 2.0](LICENSE).
