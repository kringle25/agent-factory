# Extending

How to add each kind of thing. Every way ends the same: tests, documents and reviews as in [CONTRIBUTING](../CONTRIBUTING.md). What is forgotten mostly fails CI; what does not is said here.

## An agent

A CLI that can be started with a task, works without a person, and prints what happened.

1. **Pin it** under `workers.template.tools` in `config/factory.yaml`, and have `packages/dispatcher/src/proxmox/template-plan.ts` install it and say its version in the template's manifest. Merge that first: building the template ([runbook](runbooks/vm-template.md)) takes the config that is live on the host, and a branch deployed with `--unmerged` is the live dispatcher until the next deploy.
2. **Write its adapter** in `packages/adapters/src/`, after the contract in `contract.ts`: its command and what its output means. Take the flags from the CLI's own `--help`. A limit that it would not keep to is refused, never left out in silence. Add it to `index.ts`.
3. **Its settings** in `settings.ts`: which deny rules it must have, in which file, and that no file of the target can undo them. Put its rules under `agents` in `config/factory.yaml`, and plant a missing one in `selftest.ts`.
4. **Record how it ends** with `infra/live/record-<agent>.ts` and a line in `record-agent.ts` ([runbook](runbooks/agent-recordings.md)), and run the contract suite over the recordings. They are never written by hand.
5. **Its credentials:** which `env` goes with which `kind`, in `packages/dispatcher/src/profiles.ts`.
6. **Prove it:** an entry in `PROOFS` in `infra/live/proofs.ts` and `prove-<agent>.ts`. `agent:prove`, `steps:prove` and `attacks:prove` then take it, and it runs every night by itself.
7. **Use it:** a profile in `config/profiles.yaml`, and its name in a class.

## A ticket class

1. An entry under `ticket_classes` in the target's file in `config/targets/`: workspaces, and what it may not touch. Begin with more excluded than you think.
2. Its name under `classes` in `config/profiles.yaml`.
3. `enabled: false` until an agent has done a few such tickets with somebody watching.

Classes that are on may share workspaces: a ticket is of the narrowest that accepts it. Two that are as wide and share one are refused, since nothing would tell which it is.

## A target

Today the factory works on one target at a time, the one that `workers.template.target` names. To set up another:

1. A file in `config/targets/` with every key of the [reference](reference/configuration.md#configtargetsnameyaml).
2. In that repo: `docs/invariants.md` with one heading for each rule, hooks, and pins of its tools in files.
3. On the forge: the account of the factory may read it, push `agent/*` and `wip/*`, and open pull requests, and may neither push to the protected branch nor merge. The branch needs at least one required check.
4. `workers.template.target`, a new template, then `bun run steps:prove <agent>`.

The proofs in `infra/live/` still name the first target's file. Change that with the second one.

## A rule of the diff guard

`packages/qa-guard`. It takes files before and after and gives violations, without reading or asking anything else.

1. A planted case in `selftest.ts`, or in `cases.ts` when it is about a test file, that breaks the rule, and one near it that does not. See the first one get through.
2. The rule. What it cannot read is a violation. Say what may change, not what may not.
3. A line in `scripts/check-breaks.ts`.
4. Section 8 of the [architecture](architecture.md#8-qa-integrity-guard-qa-guard).

A path that is guarded in one target only is no rule: it goes into `guard.guarded_paths` of that target.

## A language

`packages/qa-guard/src/languages`. A provider says which files it reads (matched as the language's own tools match them) and how an old and a new test of it are compared: what was there has to stay, and only what it lists may change.

1. The provider, in a file of its own, and its name in `LANGUAGE_NAMES` and `LANGUAGES`.
2. Planted cases for it in the guard's tests: a test file weakened in each way it refuses, and one changed in each way it allows. See the first get through without the provider.
3. A line in `scripts/check-breaks.ts` for each way it refuses.
4. The target that uses it names it in `guard.languages`. Until then its test files are refused when they change, never judged by another language.

## A tracker

`packages/dispatcher/src/providers.ts` says what the dispatcher needs of a tracker (`TicketTracker`) and the errors it throws; `clients.ts` builds the one `dispatcher.loop.tracker.provider` names. Linear (`tracker.ts`) is the first and Jira Cloud (`jira.ts`) the second: read `jira.ts`'s header for what a second tracker had to measure and work around.

1. A class that implements `TicketTracker`, in a file of its own. It throws only `TrackerError` (and `TooManyLinks`) for what its API answers, with `later` for what may work later (a rate limit, an outage) and `whose: "factory"` for the factory's own access or setup, which fails every ticket alike. Each write can be repeated after a crash or a lost answer and changes nothing the second time, and nothing a person changed since the read is undone.
2. Its name in `TRACKER_PROVIDERS` and a `case` in `trackerOf`; tsc refuses one without the other. Its config keys in `parseLoopConfig` (`assemble.ts`), refused when given to another provider.
3. Its webhook in `webhooks.ts`: the header its signature comes in, checked in constant time against the raw body; the delivery id that makes a retry a repeat; how old a delivery may be; and what in its body names the ticket and who changed it. `dispatcher.webhooks.tracker.provider` names it, and the dispatcher refuses to start when that is not the loop's tracker.
4. Where its text format is not Markdown, a converter both ways that writes only what the tracker takes (`adf.ts` for Jira).
5. A fake that answers as the real one was measured to (`__tests__/jira-fake.ts`), tests for each method's contract, a line in `scripts/check-breaks.ts` for each guard, its calls listed in `whole-way.test.ts`, and its keys in the configuration reference.
6. A live proof against a real account, run every night.

## A forge

`providers.ts` says what the dispatcher needs of a forge (`CodeForge`) and the errors it throws (`ForgeError` and its kinds); `clients.ts` builds the one `forge_provider` names. Forgejo (`forge.ts`) is the first and GitHub (`github.ts`) the second, whose header lists what GitHub does differently and how each is handled.

1. A class that implements `CodeForge`, in a file of its own, refusing what each method says it MUST refuse (a branch that is not an agent's, a pull request that is not the factory's), and throwing only the providers' errors.
2. Its name in `FORGE_PROVIDERS` and a `case` in `forgeOf`.
3. How it tells a draft run from a full one, where required checks come from, how a red job's log is read, and how a recording is attached when it has no upload for a pull request.
4. What is still each product's own outside the interfaces, as the header of `providers.ts` lists it: the target's files, the webhooks, the tool mirror.
5. A fake (`__tests__/github-fake.ts` serves git's own HTTP server behind an API in the measured shapes), a line in `scripts/check-breaks.ts` for each refusal, its calls listed in `whole-way.test.ts`, and its keys in the configuration reference.
6. A live proof against a real repository, run every night.

## A tool in the worker

1. Its version, and its hash when it is a download, under `workers.template.tools`.
2. Its step in `template-plan.ts`, and its version in the manifest.
3. Deploy, build a template, and look at it with `bun run worker:prove`.

A tool that only the target needs goes into the target's own pins and setup, under `toolchain` and `work` in its file.

## Move a pin

| Pin                             | Also needed                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent's CLI                  | New [recordings](runbooks/agent-recordings.md), then `agent:prove` and `steps:prove` for it                                                         |
| `graphify`, `oxc_parser`        | `bun run graph:prove` ([runbook](runbooks/code-graph.md)). `oxc_parser` also in `packages/code-graph/package.json`; a test holds the two together   |
| `interceptor` (repo and commit) | A new template: its build builds Interceptor at the commit and proves the browser before it keeps the template ([runbook](runbooks/vm-template.md)) |
| The Debian image                | `bun run template:base` on every node, then new templates                                                                                           |
| The backup client               | Version and hash in `infra/dispatcher/backup-client-sha256.txt`, from the `Packages` index that the file names                                      |
| Bun of this repo                | Its hashes in `infra/dispatcher/bun-sha256.txt`, `packageManager` in `package.json` and the version in `ci.yml`, all in one pull request            |
| A tool of the target            | Nothing here: the next template has it, and until then runs wait for it                                                                             |
| Bun of a target                 | Its hashes in `infra/dispatcher/bun-sha256.txt` from its release `SHASUMS256.txt`, merged and deployed before the next template is built            |

After a deploy the live proofs run by themselves, and show it as well.

## A step of a run

1. Its name in `STEPS` in `packages/dispatcher/src/store.ts`, where it belongs in the order.
2. What it does, in `runner.ts` or, for what an agent does, `steps.ts`. It records what a later step needs as the data of its event. It can be done twice, for a dispatcher can die in it.
3. Whose fault a failure is: only the ticket's own counts against the ticket.
4. The test of a ticket's whole way, `whole-way.test.ts`, has a run that ends there.
5. The [state machine](reference/state-machine.md#steps-of-a-run).

## A change to the state file

A new entry at the end of `MIGRATIONS` in `store.ts`. One that has shipped is never changed. Think of the release before: it refuses a file that is newer than itself, so after such a deploy there is no simple way back ([rollback](runbooks/dispatcher-host.md)).

## A check

A static one: an entry in `QUALITY_CHECKS` in `scripts/quality-checks.ts`, and nothing anywhere else. A test or selftest plants what it has to find. A check that needs a job of its own in CI: [testing](testing.md#adding-one).

## A live proof

For what only a real worker can show: [testing](testing.md#adding-one).

## A package

Only when something needs to run or be tested without the rest. `packages/<name>/` with `package.json` (`@agent-factory/<name>`), `src/index.ts`, tests in `src/__tests__/`, an `AGENTS.md` that names each of its files, and a `CLAUDE.md` with the one line `@AGENTS.md`. Add it to the table in the root's [AGENTS.md](../AGENTS.md).

## A runbook

When something new can break, or has to be done by a person now and then. `docs/runbooks/<name>.md`: the exact command, what it answers when it worked, and a table of what it says when it did not. Add it to [the runbooks' index](runbooks/README.md) and to [the documents](README.md#run-it).
