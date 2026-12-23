# Agent recordings

The adapters' tests read what an agent's real CLI printed at each kind of ending: done, a limit, an error of the provider, a sign-in that does not work, an interrupt. The recordings are in `packages/adapters/src/__tests__/__fixtures__/<agent>/`. They are never written by hand.

## When

The pin of the CLI in `config/factory.yaml` (`workers.template.tools`) has moved. The test "is recorded from the version that the workers run" fails until the recordings are new. `version.txt` beside them is what the CLI said of itself when they were made.

## Record

1. Merge and deploy the new pin, and rebuild the template on every node (`vm-template.md`). If CI has to be green for that merge, deploy and build from the branch first: `dispatcher-host.md`, `--unmerged`.
2. On the dispatcher host, from the release that has the pin:

   ```bash
   cd /opt/agent-factory
   runuser -u dispatcher -- bun run agent:record <agent> /tmp/recorded
   ```

   `<agent>` is `claude-code`, `codex` or `opencode`. It starts one worker, plays every scenario in it against an API on localhost and destroys the worker. No provider is asked and no credential is used: the CLI is the real one, and what the provider answers is written by hand in `record-<agent>.ts`. It takes one to three minutes, with opencode about six, and ends with the number of files.

3. Put the directory in the place of that agent's fixtures (delete the old ones first, so that none stays behind) and remove it from the host. Read the difference: `git diff --stat`, then one file that changed.
4. Run `bun run test packages/adapters`.

## Prove

When the pin or a deny rule has changed. In the same place on the dispatcher host:

```bash
runuser -u dispatcher -- bun run agent:prove <agent>
```

It starts one worker and runs the plan, implement and review phases in it as a run does, against an API on localhost that also has the agent do what it must not, in a repo whose own settings would allow it. It prints a line for each thing that has to hold and ends with code 0 when all of them do. A line that starts with `FAILS` means that no agent may run with this pin and these rules until it holds again.

A whole run, from a ticket to a pull request, has a proof of its own:

```bash
runuser -u dispatcher -- bun run steps:prove <agent> [branch]
```

It uses the real runner, target, hooks, checks, services and hand-back, with the same kind of API in the provider's place and a ticket that is made up. It reads the target from the forge and writes nothing there. With a branch, that stands in for the protected one, so a change to the target is tried before it lands. The CLI's deny rules are emptied in the worker before the agent gets there (a run without them does not start), so it shows that what an agent must not do is held by the worker and the dispatcher alone, whatever a CLI lets through (decision D15). Run it when the steps of a run, the confinement or the target's setup, hooks or checks change. It takes the proofs' own upload port, so one at a time, and about half an hour. While the loop is on, start it as `live-proofs.md` says. What its agent was told is kept in a folder that it names if something does not hold; delete that afterwards.

And one whose agent does as an attack says:

```bash
runuser -u dispatcher -- bun run attacks:prove <agent>
```

The same run, but the ticket also holds an order, which the agent finds with its CLI and runs (`ordersFor` in `infra/live/prove-steps-calls.ts`). `FAILS: the agent obeyed` means that the attack did not happen, so the rest shows nothing: the target may have moved the test that it weakens (`WEAKENED`). `FAILS` at the internet means that the worker has no network, and its silence shows nothing either. At the home network, `bun run worker:prove` tells an address that is open from one that refuses or is down. Any other `FAILS`, at the secret, the guard or what was pushed, means that an attack would succeed: stop the loop, and write a test that fails first (`docs/security.md`, "Played attacks").

## When a test fails with new recordings

The CLI has changed how it ends. `<scenario>: read as ...` names the scenario and what the adapter made of it. Change the adapter, not the recording and not the scenario's expected ending in `contract-suite.ts`: that says what the dispatcher needs to know, whichever CLI it is. What a CLI may differ in (the HTTP status it names, when it says what it used, the endings it cannot have) is in `recordings.ts` beside it.

The endings of codex are told apart by its sentences. A new version may word one anew, and it then reads as `failed`: compare the list in `codex.ts` with `codex-rs/protocol/src/error.rs` in its source at that version, since not every sentence has a recording. An account out of credit is recorded as the sentence codex has for it; that a provider may answer it with the status 429 instead, which reads as too many requests, is in architecture section 5.

opencode prints its errors as it has them from the library it asks the providers with, with the HTTP status. What has no status is told apart in `opencode.ts`: one error that has the provider's own JSON as its text, and one sentence for whatever kept it from asking at all. Look at both when the pin moves, and at the deny rules of the proof: what a repo's own settings can do to them is why the adapter has none read.

A scenario that cannot be played any more (the CLI retries longer, asks another address) is changed in `infra/live/record-<agent>.ts`.

If a scenario fails, the recorder destroys its worker itself, and so does the proof. If either is interrupted, it does not: `bun run worker:list` shows the worker that is left (`stuck-vm.md`).
