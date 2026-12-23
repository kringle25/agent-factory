# Runbooks

Operator procedures for the factory. Each runbook lands with the build-spec row that creates the thing it operates, and names the exact commands, the expected output and how to tell it worked.

| Runbook                  | Covers                                                                                                             | Lands with |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------- |
| `dispatcher-host.md`     | The dispatcher LXC: deploy, service start, stop, logs, backup, restore; sending the agents' engineering rules      | P1.6       |
| `bot-token-rotation.md`  | Not written yet. Rotating the forge bot token and confirming the old one is dead                                   | P1.4       |
| `forge-bot.md`           | What holds the forge's bot to its own branches: put it in place, prove it, what it leaves open                     | P1.4       |
| `proxmox-access.md`      | The factory pool and the dispatcher's pool-scoped token: check, apply, rotate, prove scope                         | P2.2       |
| `worker-network.md`      | The worker VNet, security group and host rules: check, apply, prove isolation                                      | P2.3b      |
| `vm-template.md`         | Building, testing and rolling back the worker VM template                                                          | P2.1, P2.5 |
| `stuck-vm.md`            | Finding and destroying a VM with no job; reaper behavior                                                           | P2.3       |
| `pause-and-resume.md`    | Pausing dispatch, reading `/status`, resuming; what each breaker means and what lifts it                           | P3.8       |
| `agent-recordings.md`    | Recording how an agent's CLI ends and proving its deny rules, when its pin moves                                   | P5.1       |
| `live-proofs.md`         | The proofs on real workers that run every night and after a deploy: who is told, and what to do                    | P5.12      |
| `benchmark.md`           | Trying a model, a CLI, a prompt or a rule on past tickets before it goes live; adding a ticket                     | P6.9       |
| `alerts.md`              | What the factory tells a person by itself, who watches the factory, and what to do with each alert                 | P5.15      |
| `daily-report.md`        | What the factory did and how well, once a day: what each number means, and opening a ticket class that has stopped | P6.5       |
| `state-copies.md`        | Copies of the state on the backup server: look, what an alert means, restore, the account                          | P5.16      |
| `lost-host.md`           | The dispatcher's host is gone: make it anew from nothing, with every secret by name, and prove it                  | P5.16      |
| `code-graph.md`          | Measuring the code graph of the target; a run whose graph could not be built                                       | P5.8       |
| `credential-profiles.md` | Adding, rotating and disabling a profile; usage-limit pauses                                                       | P5.3       |
| `red-main.md`            | The target's protected branch is red: finding what broke it, and ending the pause                                  | P6.4       |
