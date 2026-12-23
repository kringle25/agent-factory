# Contributing

For people and agents alike. The rules that hold everywhere in the code are in [AGENTS.md](AGENTS.md); each package and folder has its own beside its files.

## Set up

Follow [Start in the README](README.md#start). `bun install` points git at `.githooks`: before a commit they lint what is staged, before a push they run every static check. Never go round them with `--no-verify`.

## Each day

| To                               | Run                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| Run one test file                | `bun run test <path>`, from the repo's root                                                       |
| Run one test                     | `bun run test <path> -t "<part of its name>"`                                                     |
| Format and lint                  | `bun run lint:fix`                                                                                |
| Know what CI will say            | `bun run qc`, `bun run test:coverage`, `bun run check:coverage`, `bun run check:tests-registered` |
| See that a guard is still missed | `bun run check:breaks`, some minutes                                                              |

[Every command](docs/reference/commands.md). Where a test belongs, and which double to use: [testing](docs/testing.md). How to add an agent, a ticket class, a target, a check or a proof: [extending](docs/extending.md).

## From a branch to main

1. **An issue first,** for anything bigger than a typo: what should be possible and when it is done (the issue form asks). It saves building what will not be taken.
2. **A branch from main.** One for each piece of work.
3. **Tests with the change.** A bug gets a test that fails before the fix. A new guard gets a line in `scripts/check-breaks.ts`.
4. **Documents with the change.** See below; CI looks.
5. **Two reviews of the whole diff before the push:** one for mistakes, one for failures that nobody would see. Fix what they find, have the fix read once more for bugs only, and push. There is no third round.
6. **A pull request** with the template filled in, and `Closes #<n>` for the issue it completes.
7. **CI is green.** A red check is repaired, not run again. A test that fails now and then has a bug: find it.
8. **A maintainer merges.** In a factory of your own, a merge goes live once your dispatcher's host deploys it: [the dispatcher's host](docs/runbooks/dispatcher-host.md#deploy) says how.

A commit message says in one line what is different for whoever uses it.

## What CI runs

On each pull request, on main, and once a day. This repo runs `.github/workflows/ci.yml`; a factory's own fork on Forgejo runs `.forgejo/workflows/ci.yml`, which adds the two jobs that ask its dispatcher (Live proofs, Deployed):

| Job                 | What                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `Checks`            | `bun run qc`                                                                                                           |
| `Test and coverage` | Every test, 80% of the lines of each file, and that each test file ran one                                             |
| `Deliberate breaks` | `bun run check:breaks`                                                                                                 |
| `Host setup`        | `infra/dispatcher/setup.sh`, for real, in a container that is thrown away                                              |
| `Security audit`    | Known holes in dependencies                                                                                            |
| `Live proofs`       | Asks the dispatcher whether its last [live proofs](docs/runbooks/live-proofs.md) hold. Only the daily run fails for it |
| `CI Gate`           | Every job above succeeded. The merge needs this one                                                                    |
| `Deployed`          | On main only, after the gate: the host has put the commit live ([runbook](docs/runbooks/dispatcher-host.md#deploy))    |

`scripts/check-quality-parity.ts` compares the file with the shape it has to have, so no job can be left out, skipped or made harmless without CI turning red.

## Documentation

A change is done when its documents are. `scripts/check-reference.ts` fails when the two are apart:

| You add, rename or remove                              | Its place                                                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------- |
| A `bun run` command or an `AF_` variable               | [`docs/reference/commands.md`](docs/reference/commands.md)                  |
| A key in `config/`                                     | [`docs/reference/configuration.md`](docs/reference/configuration.md)        |
| A job state, kind of run, step, event status or table  | [`docs/reference/state-machine.md`](docs/reference/state-machine.md)        |
| An address that the dispatcher answers                 | [`docs/reference/endpoints.md`](docs/reference/endpoints.md)                |
| A secret                                               | [`docs/reference/secrets.md`](docs/reference/secrets.md)                    |
| Something that holds back new work                     | [`docs/troubleshooting.md`](docs/troubleshooting.md)                        |
| A field of a ticket                                    | [`docs/tickets.md`](docs/tickets.md)                                        |
| A file in a package, `infra/`, `scripts/` or `config/` | That folder's `AGENTS.md`                                                   |
| A folder at the top or a package                       | [`AGENTS.md`](AGENTS.md)                                                    |
| A document                                             | [`docs/README.md`](docs/README.md), and a runbook also in the runbooks' own |

It also follows every link and every path in backticks. What it cannot tell is whether a sentence is true: that is for you and the reviewers.

A decision that everything else rests on is an ADR in [`docs/adr/`](docs/adr/README.md). It is never rewritten; a new one takes its place.

Write plainly: short sentences, what it does and not how clever it is. No em-dash. No name of a customer, an employer or another company; what belongs to one factory goes in `config/`.

## A problem with security

Do not open an issue. [SECURITY.md](SECURITY.md) says how to report it. Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md).
