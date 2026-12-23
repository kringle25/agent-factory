# The daily report

Once a day, at `dispatcher.report.hour` (UTC), the factory says in the [alerts' channel](alerts.md#the-channel) what it did since the report before and how well. The same numbers are in `bun run dispatcher:status` under `classes`, at any time. They are counted from what the dispatcher recorded (`packages/dispatcher/src/numbers.ts`); no agent is asked.

Nothing in it needs an answer. What does need one is an [alert](alerts.md).

## What each number means

For each ticket class:

| In the report                       | In `classes` of the status  | Means                                                                                                                                                                                                                                                       |
| ----------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `taken on`                          | `taken`                     | Tickets that a person or the factory marked ready and that had all they need                                                                                                                                                                                |
| `sent back`                         | `sent_back`                 | Tickets in which something was missing. Their comment says what                                                                                                                                                                                             |
| `green`                             | `green`, `minutes_to_green` | Tickets whose pull request passed every check for the first time, and how long after the ticket was taken on that was, on average                                                                                                                           |
| `merged`                            | `merged`                    | Their pull request was merged                                                                                                                                                                                                                               |
| `closed without a merge`            | `closed_unmerged`           | A person did not want it                                                                                                                                                                                                                                    |
| `blocked`                           | `blocked`                   | Tickets that a person has to look at, with where the work stopped: a step of the run, CI, staging, before a run, or the dispatcher died on it. The ticket's comment says why                                                                                |
| `taken back by a person`            | `taken_back`                | The ticket was closed or lost its label before its pull request had ended                                                                                                                                                                                   |
| `runs for each ticket that ended`   | `runs_per_ticket`           | How many workers a ticket needed, on average. 1 is the best there is; each fix of a red CI and each request of a review is one more                                                                                                                         |
| `green at the first try`            | `last.green_first_try`      | Of the last tickets (`dispatcher.report.last`): those whose first pull request passed every check without a fix. One that was blocked, or whose pull request was closed, before that counts as not. One that was taken back says nothing and is left out    |
| `rewritten or closed by people`     | `last.rewritten`            | Of the last pull requests that ended: those that were closed without a merge, and those that were merged with more than `dispatcher.report.people_percent` of their changed lines written by people                                                         |
| `and of ... more that is not known` | `last.people_unknown`       | Merged, but the forge has not said yet who wrote what, or could not                                                                                                                                                                                         |
| `of the last ... tickets proposed`  | `proposed`                  | Of the last tickets that the factory [proposed](../tickets.md#what-the-factory-works-out): how many were begun as it wrote them, how many with something else in their fields, and how many pull requests of both were merged without people rewriting them |
| `no case of the benchmark yet`      | not there                   | Of those, the ones that were merged and that nobody has [made a case of](benchmark.md#add-a-ticket), with the number of the pull request                                                                                                                    |

The report counts the time since the one before; the status counts 30 days (`last_30_days`). `no ticket yet`, `no ... to count yet` and `null` mean that there is nothing to count: that is not 0 %.

Then, for each credential profile, what its agents used in that time ([profiles](credential-profiles.md)), and how it stands now: how many tickets wait, are in review or are worked on, which are stuck, and what holds back new work.

**Who wrote what** is read from the pull request's commits after the merge: added and deleted lines, by the address of each commit's author. Commits that only merge another branch are left out. So this is not seen: a person's change that was put into a commit of the factory (`--amend`), and what a person wrote to solve a merge conflict.

## A class has stopped

The alert `the ticket class <name> takes no new runs` means that people rewrote or closed more than `dispatcher.report.max_rewritten_percent` of its last `dispatcher.report.last` pull requests. As many as that of a full number are needed: with 30 % of ten it takes four, also when there were only four so far. Tickets of that class stay queued, and so does a fix that needs a new run; what a worker already has goes on to its end. Other classes are not held back.

It does not open by itself, because nothing new is made that could be better. Look at the pull requests that the alert names and at what people changed in them: is it the tickets, the target's rules for agents, the model, or the class itself? When you have changed that, or think that it was right to change nothing:

```bash
bun run dispatcher:resume class <name>
```

It worked when the answer says `"resumed": true`; the alert is over within `dispatcher.alerts.settle_minutes`. The pull requests that ended before that moment do not count as rewritten any more, so it takes as many again to stop the class. `green at the first try` goes on over the same tickets. `"resumed": false` means that it had not stopped, and then nothing is forgotten.

## No report came

| What you see                                | Cause                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The monitor alerts                          | The chat does not take it, or the dispatcher is down ([the monitor](alerts.md#the-monitor-alerts)). The report waits and is sent when the chat takes it |
| The alert `the daily report cannot be made` | The rest of the line says why. It is tried again every minute, and then covers all the time since the last one                                          |
| Nothing, and it is after its hour           | Look in the log for `alerts: the daily report is made`: it is in the channel then, perhaps in one message with an alert                                 |

After some days on which the host was down there is one report about all of them. Up to when the last one reaches is `reported` in `dispatcher.alerts.file`. Two of the same day mean that the dispatcher died after it had sent the first and before it had saved that.

Why something is not known is in the log: `what people changed in its pull request ... is not known`.
