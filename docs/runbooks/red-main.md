# The protected branch is red

Two pull requests can each be green and fail together. The dispatcher follows the CI of the target's protected branch, whoever merged (`packages/dispatcher/src/red-main.ts`), and when it is red by the code:

- No new run starts. `dispatcher:status` lists the pause `red-main` with what failed and the ticket. Runs that are going end as usual, open pull requests are followed, and merged work is still checked on staging. The repair of a pull request is a new run and waits too: its CI may be red only because this branch is.
- One ticket is filed, of high priority, for the person of `decisions.decider`. It has what failed with its address on the forge, and what was merged since those jobs were last green, newest first. What fails later is added to it as a comment.

A failure of the machines (a runner that died, an action that could not be fetched) does neither. The log says so: `failed by its machines`.

## Find what broke it

1. Open the failed job from the ticket. The first error in its log names a file or a test. When it names something outside the repo, such as a security advisory published since the last green run, no merge broke it: mend that, and skip the next two steps.
2. Go through the merges that the ticket lists, newest first, for one that touches that file, what it tests, or what both use. When two do, it is most likely the two together.
3. Not clear? Try it: in a clone of the target, run the failed test at the commit that the ticket calls the last good one, then halfway between the two, and so on (`git bisect start --first-parent <red> <good>`).

## Mend it

When a merge broke it and the fix is not at hand, revert that merge: on a branch, `git revert -m 1 <merge>`, and a pull request like any other. Otherwise mend it forward. For an advisory that is an update of the dependency it names. The factory does neither by itself: a person decides.

## How the pause ends

**By itself**, when a run of the protected branch is green in every kind of job that had failed. The failed run itself, run again, will do. The ticket gets a comment; close it when you are content with the fix.

That may take until the next nightly run: a push to the first target's main does not run the tests again, so only the nightly run can show that they pass. The run of the pull request that mends it does not count, for it may have run a part of the tests only.

**By hand**, when you know that it is mended and do not want to wait, or that new work can go on in spite of it:

```bash
bun run dispatcher:resume red-main
```

It worked when the answer says `"resumed": true` and `paused` does not list `red-main`. What has failed until then holds back nothing any more. The next run that is red by the code pauses again and files a new ticket, also when it is for the same reason.

Do it by hand too when the job that failed has been renamed or removed since: it will never be green.

## It does not pause though the branch is red

| Look at                                    | Why                                                                                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main_ci` in `config/targets/<name>.yaml`  | Only runs of that workflow count, and none of the jobs in `ignore_jobs` or `gate_jobs`                                                                   |
| The log for `failed by its machines`       | It was taken for a fault of the machines. What only a command printed counts as the code's when the next run that had the job and can tell says the same |
| The log for `its CI could not be followed` | The forge or the tracker did not answer. The next poll looks again. After an hour of that the loop counts as failed, and the monitor alerts              |
| `loop.last_turn` in the status             | Old: the loop is off or a part of it fails. The log names it as `watching the protected branch`                                                          |
| When it broke                              | What is older than two days when the dispatcher first sees it starts nothing: nobody watched then, and the job may not be there any more                 |
