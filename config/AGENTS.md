# config

Every value that belongs to your factory or to a target, and no secret. The files here are examples to change: `bun run af setup` writes your own, and `bun run af check` reads them as the dispatcher does. What each key does: `docs/reference/configuration.md`.

Rules beyond the root `AGENTS.md`:

- A secret is named here by its path on the dispatcher's host, never by its value.
- A key that is missing or wrong is refused by what reads it, with the key's name. One that nothing reads is refused among the webhooks' senders, in the profiles and in the ticket classes only. The code that reads a part has its check, and a new key needs a line there, in the reference and here as a comment that says why its value is what it is.
- A value that names this factory, a host, an organization or a repo stays in this folder.
- A change counts after the next deploy. One to the network or the access needs `network:apply` or `access:apply` as well, and one to a tool's version a new template.
- **Loosening something is a decision, not a setting:** a class that is turned on, an exclusion, a guarded path or a deny rule that goes, an address that workers may reach. Say so in the pull request.
- Do not run a formatter over the YAML files: their comments are laid out by hand.

## Files

The benchmark's results go in benchmark/results.json, which the first proof or play writes (`benchmark:cases`, `benchmark:fetch`) and nobody by hand. A fresh clone has none: until it is there, `check-benchmark` asks for no results.

| File                              | What it does                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `factory.yaml`                    | Hosts, ports, sizes, the workers' network, the template and the versions of its tools, the agents' deny rules             |
| `profiles.yaml`                   | What agents sign in with, their limits, and which class uses which                                                        |
| `targets/example.yaml`            | An example target, a monorepo: its repo, pins, commands, ticket classes and guarded paths. `af setup` copies it for yours |
| `benchmark/example.yaml`          | Example past tickets that agents are tried on, with the tests that decide. Replace them with your repo's                  |
| `context/context.yaml`            | Which rule files every agent gets and which each ticket class adds, and how much memory an agent is given                 |
| `context/rules/working.md`        | An example rule file: how to work                                                                                         |
| `context/rules/verification.md`   | An example rule file: how to know it works                                                                                |
| `context/rules/backend.md`        | An example rule file for one ticket class                                                                                 |
| `context/memory/inbox/example.md` | An example proposed note: what a run taught, for one class                                                                |
| `context/memory/inbox/README.md`  | Where people propose notes, until one accepts them; `example.md` is one                                                   |
| `pve-root-ca.pem`                 | The public certificate that the cluster's API is checked against. An example: put your cluster's here                     |
