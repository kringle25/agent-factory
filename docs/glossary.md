# Glossary

What the words mean in this repo. Where one names something in the code, that is where to read on.

| Word                   | Means                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **Adapter**            | What the dispatcher knows of one agent's CLI: the command to run and how to read its output (`packages/adapters`)  |
| **Agent**              | A coding CLI with a model behind it, at work in a worker: claude-code, codex or opencode                           |
| **Base**               | The commit of the protected branch that a run starts from                                                          |
| **Bundle**             | The file in which a worker hands back its commit: git's own format                                                 |
| **Call**               | One start of an agent's CLI, with one task. A run makes several                                                    |
| **Claim**              | Taking a job that waits for work, which begins a lease                                                             |
| **Class**              | A kind of ticket: which workspaces, what it may not touch, and which credential profiles work on it                |
| **Code graph**         | Who calls what in the target, built in the worker for each run. Agents ask it, and what they asked is written down |
| **Confinement**        | What root sets up in a worker before the agent is there, so that the agent cannot change it (`confine.ts`)         |
| **Context files**      | The two files that tell an agent how a run works, what its ticket says and which engineering rules hold            |
| **Credential profile** | A sign-in for one agent with its limits (`config/profiles.yaml`)                                                   |
| **Deliberate break**   | A guard taken out in a copy of the repo, to see a test notice (`scripts/check-breaks.ts`)                          |
| **Delivery**           | One webhook as it came in                                                                                          |
| **Deny rule**          | Something that an agent's CLI is told to refuse                                                                    |
| **Diff guard**         | What reads a run's commit outside the VM and refuses a change that an agent may not make (`packages/qa-guard`)     |
| **Dispatcher**         | The service that does everything with an effect outside                                                            |
| **Drift**              | What is there is not what the config says: of the network, the access, or a template's tools                       |
| **Event**              | One line of what a job has been through; it is never changed                                                       |
| **Follow-up**          | A run that repairs an open pull request                                                                            |
| **Guarded path**       | A file that changes only when the ticket names it in `unlock_paths`                                                |
| **Hand-back**          | The step in which a run's work leaves its worker                                                                   |
| **Hint**               | What a webhook is to the dispatcher: a reason to look, and no fact                                                 |
| **Intake gate**        | What judges whether a ticket says enough                                                                           |
| **Invariant**          | A rule of the target that must always hold, with an id, in the target's `docs/invariants.md`                       |
| **Janitor**            | What destroys workers that should be gone                                                                          |
| **Job**                | The factory's work on one ticket, from its label to its end                                                        |
| **Lease**              | The time for which one worker has a job. Writes for a job need its lease                                           |
| **Live proof**         | A check on real workers with the real CLIs, in which only the model's provider is played                           |
| **Loop**               | The dispatcher's turn: look after jobs that were left, follow the outside, start what there is room for, sweep     |
| **Mirror**             | A bare clone of the target: one on the dispatcher, one in each template                                            |
| **Operator**           | The person who runs this factory                                                                                   |
| **Pause**              | A reason for which no new run starts                                                                               |
| **Pin**                | The exact version of a tool                                                                                        |
| **Pool**               | The Proxmox pool with all of the factory's VMs. The dispatcher's token reaches nothing outside it                  |
| **Recording**          | What a real CLI printed at one kind of ending, kept for the tests                                                  |
| **Release**            | One deployed commit, in a folder of its own on the dispatcher's host                                               |
| **Run**                | One try at a job, in one worker                                                                                    |
| **Selftest**           | A check's proof that it can fail: it plants what the check must find                                               |
| **Context layer**      | The rules agents follow and the factory's memory, in `config/context/` (`packages/context`)                        |
| **State file**         | The SQLite file with everything that the dispatcher has to remember                                                |
| **Target**             | A repo that the factory works on                                                                                   |
| **Template**           | The VM that workers are cloned from, with the target's tools and a mirror of it                                    |
| **Transcript**         | What the agents of a run were told and printed, kept without secrets                                               |
| **Worker**             | The VM of one run. In the state file also: whoever holds a job's lease                                             |
| **Workspace**          | The part of the target that a ticket is about. In a worker, `/workspace` is the whole clone                        |
