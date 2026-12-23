# Install

From a fresh clone to a first ticket worked by an agent and opened as a pull request. Each step says what it needs, what to run, and how you know it worked; the runbook it links has every detail. Do them in this order: each one needs the ones before it.

## What you need

|                      |                                                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Proxmox VE cluster | With SDN, which the workers' network is made of (built and proven on PVE 9.3). Workers are VMs on it, and the dispatcher runs in a container on one of its nodes. Plan on 16 GB of memory per worker that runs at once |
| A forge              | A Forgejo instance, or GitHub. The target repo is there, with its CI                                                                                                                                                   |
| A tracker            | A Linear workspace, or a Jira Cloud project                                                                                                                                                                            |
| An agent             | A Claude subscription or an API key for Claude Code, Codex or opencode                                                                                                                                                 |
| A backup server      | Proxmox Backup Server, for copies of the dispatcher's state (optional at first, needed before you rely on it)                                                                                                          |
| A chat webhook       | Where the factory tells people that something is wrong, for example a Slack incoming webhook (optional at first)                                                                                                       |
| Your machine         | [Bun](https://bun.sh) in the version `package.json` names, git, `openssl`, `curl`, `shellcheck`, and root SSH to the cluster's nodes                                                                                   |

## 1. Clone, install, and see it pass

```bash
git clone <this repo> agent-factory && cd agent-factory
bun install
bun run test    # nothing outside your machine is reached
bun run qc      # ends with "QC failures: 0"
```

If either fails on a fresh clone, that is a bug in this repo: please report it.

## 2. Tell it what it works with

```bash
bun run af setup
```

It asks for the forge (Forgejo or GitHub, its API, the repo and the bot account the factory works as), the tracker (Linear or Jira, and how the factory signs in), a name for the target repo, and who decides questions only a person can. It changes `config/factory.yaml` and writes `config/targets/<name>.yaml` and `config/benchmark/<name>.yaml`, and refuses to write anything the dispatcher would not accept. `bun run af setup --answers <file>` takes the same answers from a YAML file instead.

Then make the target file your repo's. It starts as a copy of `config/targets/example.yaml`, an example monorepo:

- `work`: how your repo installs and runs its tests;
- `ticket_classes`: which parts of the repo agents take on, and what each class leaves out;
- `guard`: what no agent may touch, and which files are tests;
- `label_paths`: which changes get which pull request labels.

One value lives outside `config/`: the `MIRROR` line of `infra/dispatcher/setup.sh`, where the host fetches Bun before it can read the config. `bun run test` fails until it names the forge and owner of the target `factory.yaml` names, and says what it should be.

The dispatcher's host deploys this repo from your forge, config and all (`dispatcher.deploy.repo` in `factory.yaml`). So put the repo there, with `config/` committed, and set `dispatcher.deploy` to it; `config/` is your factory's own from now on.

[configuration](reference/configuration.md) has every key. Check it at any time:

```bash
bun run af check --offline   # reads every config file as the dispatcher does
```

## 3. Write what agents follow

`config/context/` is the factory's context layer: the rules every agent follows, and the notes of what it has learned ([architecture](architecture.md#7-the-context-layer-d5)). It ships with an example set. Change `config/context/rules/` to how work is done in your repo, and name in `context.yaml` which rules each ticket class adds. Memory starts empty. When a run teaches something worth keeping, propose a note (`bun run af memory add`); an accepted one (`bun run af memory accept <file>`) reaches agents with the next bundle. `memory/inbox/example.md` shows what one looks like.

## 4. The forge

The factory needs an account of its own on the forge (the bot), which may push only to its own branches, and webhooks to the dispatcher.

- **Forgejo:** [the forge's bot](runbooks/forge-bot.md) makes the account, its token and the pre-receive hook that keeps it to `agent/*` branches, and proves it with `bun run bot:prove`.
- **GitHub:** make a machine account with write access to the repo. Protect the default branch with a ruleset that requires the CI checks and a review, and allows the bot no push to it; the bot pushes only `agent/*` branches. Give it a fine-grained token with Contents, Pull requests and Actions (read and write) on that repo. Its workflow has to run on `pull_request` with the types `opened`, `synchronize`, `reopened` and `ready_for_review`. Its webhook (content type `application/json`) sends the events Pull requests, Pull request reviews, Pull request review comments, Issue comments, Workflow runs and Statuses. "GitHub" here means github.com: GitHub Enterprise is not supported yet. GitHub keeps no copies of the tools a host and a template fetch, so leave `MIRROR` in `infra/dispatcher/setup.sh` empty; `bun run test` says so too.

On both: the labels the target file names (`label_paths`, `pr_labels`) have to exist on the repo, and the forge's webhook goes to `http://<dispatcher address>:<webhooks port>/webhooks/forge` with the secret `setup.sh` makes (step 7). The dispatcher reads each delivery the way the forge that `forge_provider` names signs and sends it.

## 5. The tracker

- **Linear:** make an OAuth app for the factory (Administration, API), with client credentials on, so what the factory does bears its own name. Its client id goes in `dispatcher.loop.tracker.client_id`, its secret in the file `secret_file` names. Make the labels `agent:ready`, `agent:active`, `agent:needs-spec`, `agent:blocked` and `agent:stop` in the team, and check that the states in the target file's `tracker.states` exist.
- **Jira Cloud:** make an account for the factory and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) for it. Give it every permission in the project, and every issue security level if the project uses them. The project needs a subtask issue type and the link types "Blocks" and "Relates" (Jira has both by default). Labels need not be made: Jira makes them when they are first used. For webhooks, a Jira admin makes one under Settings, System, WebHooks, to `/webhooks/tracker`, with a secret, and `dispatcher.webhooks.tracker.provider: jira`.

On both: if the tracker moves tickets by itself when a branch or pull request names one (Linear's GitHub integration, Jira's development tools), keep it off `agent/` branches, since the dispatcher moves those tickets itself ([D3](adr/d03-bridge-skips-agent-branches.md)).

Then check both forge and tracker from your machine. The config names the secrets' files on the dispatcher's host; put a copy of each in a folder of your own under the same file name (`forge-agent-bot.token` for the forge's), and name that folder. It signs in as the bot and refuses a token that is someone else's:

```bash
bun run af check --secrets <folder>
```

## 6. The cluster

In this order, each with its check:

1. [The workers' network](runbooks/worker-network.md): `bun run network:apply`, then `bun run network:check`. Workers reach the internet and what the allowlist names, and nothing else of yours.
2. [The dispatcher's access](runbooks/proxmox-access.md): `bun run access:apply`. A token that may manage workers in its pool and nothing else.
3. [The worker template](runbooks/vm-template.md): `bun run template:base`, then `bun run template:build`. A VM template on each worker node with your repo, its toolchain and the agents' CLIs.

Put your cluster's CA certificate in `config/pve-root-ca.pem` (on a node: `/etc/pve/pve-root-ca.pem`) in place of the example one.

## 7. The dispatcher's host

[A lost host](runbooks/lost-host.md#from-nothing) makes the container from nothing: steps 1 to 3 there make it and deploy the release (`bun run dispatcher:deploy`), which ends with `dispatcher host ready` and names each secret that is still missing. Put each in place as [secrets](reference/secrets.md) says, then:

- a [credential profile](runbooks/credential-profiles.md) for the agents (`config/profiles.yaml`);
- the context layer: `bun run dispatcher:context`, read it, then `--send <hash>`. The dispatcher cannot start without it. On a factory that has played no benchmark yet this first one goes out without a benchmark; from the first play on, a change is tried and played before it is sent ([benchmark](runbooks/benchmark.md)). Restart the dispatcher after a send, as the command says;
- [state copies](runbooks/state-copies.md) and [alerts](runbooks/alerts.md), when you have them.

## 8. Prove it

```bash
bun run dispatcher:status                      # the dispatcher answers, and nothing is paused
runuser -u dispatcher -- bun run worker:prove  # on the host: a real worker starts, uploads, and is destroyed
```

The live proofs run every night and show whether every step works on real workers ([live proofs](runbooks/live-proofs.md)).

## 9. A first ticket

Pick something small in a part of the repo that a class takes, and write the ticket with what to change, how it is tested, and what is out of bounds ([tickets](tickets.md)); a template in your tracker with those fields saves writing them each time. Add the label `agent:ready`. The ticket soon gets `agent:active` and a comment that says how far the work is. When it is done, the pull request is open, its CI has run, and the ticket is In Review. Read the pull request as you would a colleague's, and merge it if it is good: nothing in the factory can.

## When something is wrong

[Troubleshooting](troubleshooting.md) starts from what you see. `bun run dispatcher:status` says what the dispatcher is doing and why something waits, and every runbook ends with its known failures.
