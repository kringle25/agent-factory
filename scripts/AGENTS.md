# scripts

The repo's own checks. `bun run qc` runs the static ones, and CI and the pre-push hook run the same list.

Rules beyond the root `AGENTS.md`:

- A static check is one line in `quality-checks.ts`. Nothing is added to `ci.yml` or the hook for it.
- **A check has to show that it can fail:** a `--selftest` that plants what it must find, or a test in `scripts/__tests__/`. A check that looked at nothing fails too.
- It says what is wrong and where, one line each, and ends with another code than 0.
- It finds its files itself. A list of folders to look at is forgotten when there is a new one.
- It exports `main`, and starts only under `import.meta.main`.
- `check-secrets.ts` never prints what it found.

## Files

| File                        | What it does                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `quality-checks.ts`         | The list, and what runs it. Ends with `QC failures: <n>`                             |
| `check-quality-parity.ts`   | CI, the hook and the list are the same, and no job of CI is skipped or made harmless |
| `check-reference.ts`        | The documents have what the repo has, and every link leads somewhere                 |
| `check-docs.ts`             | Each folder has its `AGENTS.md` and `CLAUDE.md`, and the decisions' index holds      |
| `check-benchmark.ts`        | The benchmark has seen the agents as they are now, and they do no worse              |
| `check-em-dash.ts`          | No em-dash                                                                           |
| `check-secrets.ts`          | Nothing that looks like a credential, in the files or in the branch's commits        |
| `check-shell.ts`            | shellcheck over every shell script                                                   |
| `check-coverage.ts`         | 80% of the lines of each file, from `bun run test:coverage`                          |
| `check-tests-registered.ts` | Each test file ran a test, from the same run                                         |
| `check-breaks.ts`           | `bun run check:breaks`: each guard is taken out once, and a test notices             |
| `check-audit-canary.ts`     | The security audit still finds a hole that is known. CI only                         |
| `check-live-proofs.ts`      | Whether the dispatcher's last live proofs hold. CI only                              |
| `check-deployed.ts`         | Whether the dispatcher's host has put this commit live. CI only                      |
