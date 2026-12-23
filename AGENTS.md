# agent-factory

A self-hosted dispatcher that turns tracker tickets (Linear or Jira) into CI-verified pull requests (Forgejo or GitHub) using ephemeral Proxmox VMs. Read `docs/architecture.md` before changing behavior and `docs/build-spec.md` for the order of work. Decisions live in `docs/adr/`.

## Layout

| Path                  | What                                                                     |
| --------------------- | ------------------------------------------------------------------------ |
| `packages/dispatcher` | Webhooks, queue, state machine, orchestration, clients                   |
| `packages/adapters`   | Agent CLI adapters behind one contract                                   |
| `packages/qa-guard`   | Pure diff guard                                                          |
| `packages/code-graph` | What graphify lacks: missed calls, the query log                         |
| `packages/context`    | The context layer: rules and memory for agents                           |
| `scripts/`            | Repo checks, each with a proof that it can fail                          |
| `config/`             | All environment and target-specific values                               |
| `infra/dispatcher/`   | The dispatcher host: deploy, setup, systemd units                        |
| `infra/proxmox/`      | Network, pool access, VM template, workers                               |
| `infra/live/`         | What runs against real workers: proofs, recordings                       |
| `docs/`               | Every document; `docs/README.md` finds the right one                     |
| `.forgejo/`           | CI, and the forms for pull requests and issues                           |
| `.github/`            | This repo's CI on GitHub: `.forgejo`'s without its dispatcher's two jobs |
| `.githooks/`          | What runs before a commit and a push                                     |

Every package, `infra/`, `config/` and `scripts/` have an `AGENTS.md` of their own, with the rules there and what each file is for. Read it before editing there. `docs/reference/` has every command, config key, state, endpoint and secret, `docs/extending.md` how to add each kind of thing, and `docs/glossary.md` what the words mean.

## Commands

```bash
bun install                 # also sets core.hooksPath to .githooks
bun run qc                  # the quality list CI and pre-push run; prints QC failures: N
bun run test:coverage       # tests, lcov and junit from one run
bun run check:coverage      # per-file 80% line floor over that run
bun run check:tests-registered  # every test file registers at least one test
bun audit --audit-level=moderate  # dependency advisories (CI security job)
```

A new static check is added to `scripts/quality-checks.ts` and nowhere else; `check-quality-parity.ts` fails if CI or pre-push drifts from that list.

## Rules

- Bun and TypeScript only. No npm, npx or Python in this repo (graphify is an external pinned tool, see D14).
- `docs/testing.md` says which test goes where. Tests live in `__tests__/` next to the code. Use real things we own (SQLite, git, a fixture repo). Test doubles only at external boundaries: Proxmox API, tracker API, Forgejo API, agent CLIs (recorded transcripts).
- Every source file outside `infra/live/` needs 80% line coverage, and a file no test imports counts as 0%.
- A new check ships with a `--selftest`, or a test in `scripts/__tests__/`, that plants a violation and fails. A new guard gets a line in `scripts/check-breaks.ts`.
- A new assertion is proven by breaking what it guards and watching it fail.
- A change is done when its documents are. `scripts/check-reference.ts` fails when something new is not in its place; `CONTRIBUTING.md` has the table of places.
- No target-specific value in code: forge repo, paths, check commands and guarded paths go in `config/`.
- Never put a token in a URL; use an `Authorization` header. Never log a secret.
- No em-dashes anywhere (CI enforces it).
- Never bypass hooks with `--no-verify`.
- Docs and code name no customer, employer or third-party company; tool and platform names (Proxmox, Forgejo, Bun) are fine. Target-specific names (hosts, orgs, repos) live in `config/`, not in docs or code. One exception: an ADR's `## Locked by` quote and `## Decision` text are verbatim records of what was decided and stay as written.

## Pull requests

- One branch for each piece of work, from main; the body has `Closes #<n>` for each issue it completes, and names no issue it does not close (CONTRIBUTING.md).
- Both reviewers (code review and silent-failure review) read the final diff before every push.
- Forge CI (`CI Gate`) is the merge gate; a person merges.
