# The benchmark of the agents

A set of past tickets is played again when something about an agent changes: its model, its CLI, what it is told, what it is denied, or the engineering rules. It answers one question before the change goes live: do the agents still solve as much as before, or is it worse than chance explains?

A play is a whole run on a real worker, from the ticket to the commit that would go out, with CI's part played by the target's own checks. Nothing reaches the forge or the tracker. Then the tests that came with the real fix are put into the result, and they decide. The worker that the agent is in has neither those tests nor the fix: its copy of the target ends at the commit before.

| What                     | Where                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| The tickets              | `config/benchmark/<target>.yaml`                                                           |
| The results              | config/benchmark/results.json. The first proof or play writes it, and nobody by hand       |
| The limits               | `benchmark` in `config/factory.yaml`                                                       |
| Transcripts, for 14 days | `/var/lib/agent-factory/benchmark/transcripts` on the dispatcher's host                    |
| What asks for a result   | `scripts/check-benchmark.ts`, in CI and before a push, and `dispatcher:context` for a rule |

## Try a change

Commit the change on a branch, then from that checkout:

```bash
bun run benchmark:play <profile>      # starts it on the dispatcher's host and returns
bun run benchmark:fetch               # any time: how far it is, and the results so far
bun run benchmark:stop                # ends it; what has a result stays
```

It runs beside the live release and changes nothing of it. One play takes as long as a ticket. Between two plays the live proofs get their turn, and while one is going no run starts: the pause is `live-proofs`, as theirs. `--max 1` tries one, played or not, and stops: begin with that when a credential or a CLI is new.

**What the phases buy.** `--plain` plays the same cases with no plan and no review: one session does the ticket, held to the same hooks, checks and guard and judged by the same hidden tests. What it did counts as planned, so it may change what a planned run may. What it does not have is a plan, and so no test that has to fail without its change and pass with it for each line under "Done when": the hidden tests are the only judge of whether it did what was asked. Its results are kept as `<profile>+plain`, beside the profile's, and the report gives both their score, cost and time phase by phase. Each line of a report's phases says what a call of that phase began with, before the agent did anything: that is what a leaner context would bring down.

When `benchmark:fetch` says that each ticket has its plays, commit config/benchmark/results.json with the change. `check-benchmark` is green then, or says why not.

Results that were not played yet can be waived for a while, on the operator's word only (nothing checks the name: that rests on review), as `benchmark.waived` in `config/factory.yaml`: who gave the word, on which day, until which day and why. The days are UTC, `on` may not be later than today, and `until` is at most two weeks after `on`. Until the end of that day `check-benchmark` prints what is missing and passes. A worse result, a case that is no use or plays that could not be judged still fail. After the day it fails until the waiver is removed, and it says once nothing is missing.

**A change to the context layer** (`config/context/`) is tried before it is sent: put its bundle on the host beside the live one, play with it, commit the results, and only then send it:

```bash
bun run dispatcher:context --try <hash>
bun run benchmark:play <profile> --rules <hash>
bun run dispatcher:context --send <hash>              # refuses a bundle that did worse or was never played
```

There is no way past that: a mend that cannot wait is tried and played like any other.

## Open a class

All classes of the example target are on. A new one is switched on once its cases were played and you accept what came of it. In the benchmark every class is on, so that comes first. A profile's own plays leave the cases of closed classes out, and they change nothing of its result: name them.

```bash
bun run benchmark:cases <case>                  # once: its tests fail before the fix and pass with it
bun run benchmark:play <profile> <case...>      # the cases of that class
bun run benchmark:fetch                         # says them for themselves, as "of classes that it does not work on yet"
```

Then, in one change: `enabled: true` for the class in `config/targets/<name>.yaml`, and the class with its profiles in `config/profiles.yaml`. From then on its cases count for those profiles like any other. Its labels (`pr_labels`) have to be on the forge by then.

A case says the class that its ticket gets with all classes on, and `check-benchmark` refuses one that says another.

The commits of cases are of the past, and their tools are not: a play has the template's of today, with its images under the names that the old commit uses. So a case stays playable when main takes a new version of something, and, with the new name in `moved_images`, when it takes an image from somebody else. A host that the tests of that time still look up, and those of today do not, gets its address from `past_hosts`. When its tests do not run with today's tools, `benchmark:cases` says so, and the case has had its day.

## Read the result

`subscription-1: 80 % solved, give or take 21 by chance alone` is the share of plays that were solved, each ticket counting the same. The second number is how far that share moves in 19 of 20 times when nothing has changed at all. So two results that are nearer to each other than that are the same result.

A change is blocked when a result that bad, or worse, would come by chance in less than `benchmark.worse_below` of cases (Fisher's exact test over the tickets that both played). It is compared with the newest five other results of that profile, not only the one before, so that a decline in small steps does not pass. The more results there are, the clearer the difference to one of them has to be: the limit is divided by their number. A profile that is new is compared with the results of the others. Only a result that played at least half of the same tickets (and two at least) is compared with: one about a single ticket could never show a change to be worse. The first result of all has nothing to be compared with: it passes when it solved at least `benchmark.min_percent`, and a person has to take it otherwise.

A play whose agent ran but whose result could not be judged (its worker broke under the hidden tests, twice) is not counted, since the cluster may be why. It is kept under `dropped`, with what it cost, and a result with more than one such play in five is no result: find out why first.

With few plays only a big difference is seen, and one change in twenty that is as good as before is blocked. More plays are the answer to both: raise `benchmark.times` and play again, which adds to what is there. Never take a result out of the file to get past the check.

In CI nobody knows which rules are live. There the check is green when the profile did well enough with any rules, and it says so; a try with worse ones blocks nothing there: `dispatcher:context --send` does not send them.

`went wrong` counts the reasons of the plays that were not solved: the hidden tests fail, cannot be run with the change (in two workers, though they run with the real fix), the step at which the run was blocked, or a cost past the limit of a play. A CLI that never got going (it did not start, or broke off without its own end) says nothing of its agent, and that play is not counted. `runs` counts the runs its agent began in: one the cluster turned away first is no try. The transcript of each is on the host, named after its run, and each start has names of its own. A play that was stopped for its cost has one too, unless the log says `its transcript is lost`. A run that `benchmark:stop` cuts off leaves none.

## What it costs

`benchmark.max_usd` is for all results that are kept, together and through every start: the control arm's plays count, and so do those with other words for the agents. What plays cost, those too that came to nothing, is in the results, and a new start begins with it. A profile's daily limits know nothing of it. `benchmark.play_usd` is what one play may cost: a call's cost is known when it ends, and past that the play is stopped before its next call and counts as not solved. A CLI that names no price cannot be held to it: its calls end at their minutes, and its plays are booked at `benchmark.play_usd`. So no play begins that the money left cannot pay at `benchmark.play_usd`. The total can still pass `benchmark.max_usd` by a little: by what the last call of each play that goes past `benchmark.play_usd` costs over it. `benchmark.at_once` plays go together, but no more than their profile's `concurrency`. A play whose CLI names no price counts `benchmark.play_usd`; one that never got as far as an agent costs nothing. A play is booked in `begun.json`, beside the results, before it begins: one that went down with its process or the host counts `benchmark.play_usd` at the next start, under `wasted`. With a subscription the prices are what the same calls would have cost with a key: nothing is paid, but the plan's limits are used, which the factory's own runs then do not have.

## Add a ticket

The set has to grow with what goes wrong. The daily report names each pull request that was merged after a person had to rewrite it and that is no case yet:

```bash
bun run benchmark:draft <number of the pull request>
```

It prints a case with the ticket, the commit before the fix, and the tests that the pull request added. Finish it by hand:

1. Take out of the description what tells where or how it was fixed. Say what has to be right, with the exact words or numbers that the tests look for: an agent that cannot know them cannot be judged by them. The same goes for a new function or file that the tests import: without its name in the ticket no change can pass them.
2. Keep the tests that decide. A name is the titles of its `describe`s and its own, with a blank between them. A test that passes before the fix shows nothing.
3. Look at what the fix changed in tests that were there before. Where an old test says the opposite of the ticket, put its file in `unlock_paths`: without that the guard refuses every change that does what the ticket asks. The proof does not see this, because it does not run the guard.
4. Put it into `config/benchmark/<target>.yaml`, commit, and prove it:

```bash
bun run benchmark:cases <id>          # on real workers: its tests fail at the base and pass with the fix, and the hooks and checks let the fix through
bun run benchmark:fetch
```

The last part takes the longest, as long as the workspace's tests. It is there because a hook or check of that time that cannot pass in a worker would send back whatever an agent does. So the real fix is held to the checks of every workspace that it changes, as an agent's change is, and not only of those that the ticket names. A check of today that the target did not have yet at the case's base goes into `checks_since` with the commit that brought it, and is left out there. One thing is known and seen to: code of before the factory was only worked on where `sh` is bash, so it is in the workers of a play, and only there. Another: a case's own tests are written for the bun its commit pins (`.tool-versions`), and some fail on a later one. So a play and a proof run on that bun. The template has each bun of `toolchain.past_bun` (target config, with its sha256 in `infra/dispatcher/bun-sha256.txt`) beside today's. A case that pins a bun not in that list stops with a message saying what to add, and is not tried again. Its browser tests are the same: they need the browsers of the Playwright the commit pins, so the template installs those of each version in `toolchain.past_playwright` too, lists them in `/opt/ms-playwright/.agent-factory-versions`, and a case whose Playwright is not there stops with a message saying what to add, and is not tried again. A misspelled `toolchain` key is refused rather than read as an empty list. Nothing rebuilds the template when the list changes: run `bun run template:build` after changing it. Both lists change together when a case is added on a commit of a new bun or Playwright.

A case that is not proven is not played. A proof is of the case, of the target's checks (`work.checks`, `work.workspace_checks` and `checks_since`) and of what they run with (`work.setup`, `work.evidence`, `moved_images` and `past_hosts`): when one of these changes, every case has to be proven again. That needs workers, and no agent. Any change to it but `from` makes it another case, which has no plays yet: then every profile needs new ones.

A ticket is suited when its fix came with tests that are not in an excluded path, its base has the toolchain that the template has, its base is newer than any check that fails with time (a check that fails with time is one that reads something that changes, such as a security audit of published advisories), and its description could be taken on (`docs/tickets.md`).

## When it does not go

| It says                                                         | Meaning                                                                                                                                         |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `the live state file has schema ...`                            | The branch changes the state file's schema, and the live release could not read it any more. Play from a commit without that change             |
| `other live proofs or a play of the benchmark are running`      | Not a failure: it waits for its turn, up to `dispatcher.proofs.wait_minutes`                                                                    |
| `... was not played: ...`                                       | No verdict on the agent: the worker, the provider or the host failed. It is played again, and three in a row end it. Start it again when mended |
| `could not be tried: ...`                                       | No verdict on the case. Prove it again                                                                                                          |
| `IS NO USE: ...`                                                | The case's tests do not tell the fix from what was before, or the target's hooks or checks stop the real fix. Change the case, or take another  |
| `no result with the new ...`                                    | What it names has changed since the last plays. Play                                                                                            |
| A pause `live-proofs`, and neither proofs nor plays are running | The host went down. The dispatcher's next start takes it back, or `runuser -u dispatcher -- bun run proofs:resume` in `/opt/agent-factory`      |
