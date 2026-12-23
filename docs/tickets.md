# Tickets

How a ticket gets to an agent, and what happens to it then. The code is `intake.ts`, `propose.ts` and `follow.ts` of the dispatcher.

## Hand one over

Write the ticket as you always do and add the label `agent:ready`. The label and not a state is what counts, so a ticket can be refined anywhere.

An agent cannot ask back while it works, so it needs the [fields](#fields) below. You may fill them in yourself; the tracker's template `Ticket for an agent` has them all, and what is left as a TODO there counts as missing. A ticket that has them is started on at once. For any other the factory works them out.

## What the factory works out

It takes `agent:ready` away, adds `agent:needs-spec` and says in a comment what is missing. An agent then reads the repo and fills that in, and the result goes on the ticket as a second comment. Nobody has to accept it. What happens next depends on what it found:

- **It is one piece of work.** The fields go into the description, below what you wrote, and an agent starts on your ticket itself. Nothing is filed. If the description had some of the fields already, it moves to the end, under `What the ticket said before`.
- **It is too large for one pull request.** Several small tickets are filed below yours, each blocked by the ones that it comes after, with your ticket's labels, project and assignee, and agents start on them in that order. Yours moves to In Progress, and to Done once all of them are merged and nothing is asked. If your ticket was read again meanwhile and the factory found nothing more for an agent, it stays open when the parts merge: that read's note may name something left for a person, so it goes to In Review and you close it once every acceptance criterion is met.
- **Some of it only a person can say.** The agent searches the requirement documents first and, where it is about a law or another party, reads that on the web. What they settle is built by. What is left goes into one `DECISION:` ticket for your ticket, however many questions it has, assigned to whoever filed yours and linked to it, with what was found and the sources. Answer in a comment there and move it to Done: the factory reads the answer, writes it into your ticket and goes on by itself. Until then your ticket stays open, also after a merge (it waits in In Review). Cancel the DECISION ticket when that part is not to be done.
- **Nothing can be done before that answer.** Then only the DECISION ticket is filed, and yours waits with `agent:blocked`.
- **Part of it is in no repo of the factory's,** such as a document elsewhere. The comment names it, and nothing is filed for it.

While an agent works on your ticket, one comment says how far it is: each phase done, at work or failed, and the pull request. The factory changes that comment as the work goes on.

Is something in the comment wrong? Close the ticket that it is in, which stops the work. Change it, open it again and add `agent:ready`.

A closed ticket's pull request stays for a day. Open the ticket again within that day and add `agent:ready`, and the work goes on in that pull request; open it and work in the pull request yourself, and it stays too. After a day, if the ticket is still closed, the factory closes the pull request with a comment that says why and deletes its `agent/` branch, so the next work on the ticket starts from main. A merge before then counts as the work done. If the forge refuses, a comment here says what is left, and the factory tries again once a day.

You can go on writing in the ticket meanwhile:

- **You fill in the fields yourself.** An agent starts on the ticket as you wrote it.
- **You change the title or the text.** What was worked out from the old text is thrown away, and an agent reads the ticket again, ten minutes later at the earliest.
- **You take `agent:needs-spec` off, or close the ticket.** The factory leaves it alone. To have it back, open it and add `agent:ready`.

When the tracker refuses a part of it, the comment says which tickets are filed, which of them agents start on and which are missing. A ticket that comes back although the factory has filled it in, or has filed tickets below it already, is not worked out again by itself: add `agent:ready` once more for that.

Tickets below one that is itself blocked are filed once that is over. When the one that blocks it was dropped, the comment asks for the link to be removed, and the rest goes by itself. How often an agent works on a proposal in a day is `dispatcher.loop.proposals_per_day`; the rest waits for the next day. The daily report says how many tickets were begun as proposed, how many were changed first, and how their pull requests did.

## Fields

| Field           | Has to be there | What it says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace`     | Yes             | The part of the target that changes, such as `apps/api`, or several that one class takes together (a route, its screen and their shared type). It is where you expect the work, and no fence: when the plan shows that another part has to change too, the agent does that as well. `docs`, `e2e`, `tests` and `fixtures` need no mention, unless a guarded file there has to change. To keep the agent out of something, name it in `out_of_bounds`. Only those of a class that is on: `ticket_classes` in the target's file under `config/targets/` |
| `acceptance`    | Yes             | What is true when it is done and is not true now, one item each, so that a test can tell. At least one. A heading `Acceptance criteria` counts too                                                                                                                                                                                                                                                                                                                                                                                                    |
| `invariants`    | Yes             | The rules of the target whose code this changes, by their ids in its `docs/invariants.md`, such as `tenancy.tenant-scope`. `none` when there is none                                                                                                                                                                                                                                                                                                                                                                                                  |
| `out_of_bounds` | Yes             | What the agent has to leave alone. `none` when there is nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unlock_paths`  | No              | Guarded files that it may change: the path of one file for each item. Needed for a change to what old tests check, such as a test that says the opposite of the ticket, or to the workspace's own configuration. Most of the repo is open without it, its scripts, CI and package config too; what stays guarded is the target's `guarded_paths`, such as its hooks. Only files in its workspaces                                                                                                                                                     |

Write them in one of two ways, not in both:

- **A block** with `agent` as its language, in YAML.
- **Headings** with the same names, each with a list or a line below it.

In the block, put quotes around an item that has a colon, or `#`, `!`, `&`, `*` or `%`: YAML reads those as something else. Under the headings there can be plain text and lists only. A table, a quote, a code block or a further heading in a field is refused and not skipped, because the agent would then work on less than the ticket says.

### An example

````markdown
The export of contacts answers 500 when a contact has no name.

```agent
workspace: apps/api
acceptance:
  - "GET /contacts/export answers 200 when a contact has no name"
  - "Such a contact's name is empty in the file"
invariants: none
out_of_bounds:
  - "How a contact with a name is exported"
  - "The columns of the file and their order"
```
````

What stands outside the block is read by the agent too: how it was found, what was tried, a log.

## One after another

Work that needs several tickets in order says so with the tracker's own links: mark the later ticket as blocked by the earlier one. All of them can have `agent:ready` from the start. An agent starts on a ticket once every ticket that blocks it is done, and until then one comment says what it waits for. The factory sets a ticket to Done when its pull request is merged.

If a ticket that blocks it was cancelled, closed as a duplicate or deleted, the work it builds on will not come. The ticket then gets `agent:needs-spec`: take the link off if it can be done without that.

## A ticket that does well

- **One thing.** Name the workspaces that have to change and no other: the more there are, the longer the run and the more a person has to look at.
- **Each criterion can fail.** "Handles errors better" cannot. "Answers 400 and names the field" can.
- **Each criterion is something new.** For every one the factory runs a test twice: it has to fail without the change and pass with it. Then a reviewer judges whether the test shows what the criterion says. Only a ticket about nothing but `e2e` or `tests` asks for the tests themselves: there a new test shows its criterion by being new, as long as the change is to test files alone. A missing test for what an app or package already does goes there too. What has to stay as it is belongs in `out_of_bounds`, for no such test can show it.
- **The symptom, not a guess at the cause.** If you know the cause, say how you know.
- **Out of bounds says what is near and tempting.**

## What it cannot be about

What its class leaves out: `excluded_areas` and `excluded_paths` in the target's file. For most classes of the example target that is sign-in and rights, billing, secrets and migrations. Work on those is for agents too. Say so when you know it: with the rule under `invariants` or the file under `unlock_paths` the ticket is of a class that has them open. When only the plan shows that such a file has to change, that file opens as well. In both cases the pull request carries a label that asks a person to read it closely. To keep an agent out of them, name them in `out_of_bounds`. Closed whatever a ticket says are `.claude` and `.githooks`, and a migration that has run.

## What the labels say

| Label              | Set by                                          | Means                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent:ready`      | A person, or the factory for what it worked out | The factory may take it. Taking the label off again takes it out of the queue, also when it waits there for another try. A run that is going goes on: add `agent:stop` to stop it                                                                                                                                                                                                                      |
| `agent:active`     | The factory                                     | It has the ticket, from the start of the work until the merge, or until it gives the ticket back. Leave it on: taking it off stops nothing. To stop the work, add `agent:stop`                                                                                                                                                                                                                         |
| `agent:needs-spec` | The factory                                     | Something is missing. The factory works it out, unless its last comment asks for something                                                                                                                                                                                                                                                                                                             |
| `agent:blocked`    | The factory                                     | It cannot go on without a person: the comment says why. Add `agent:ready` for another go. That starts from the ticket's open pull request. When CI was what blocked it, no agent runs: CI judges that commit again, and an agent works only on what it then finds                                                                                                                                      |
| `agent:stop`       | A person                                        | Stop the agent on this ticket, now. Its job ends, whatever it waits for: a run that is going stops, and an answer to a question it asked starts nothing. The factory takes its own labels and this one off and says so in a comment. The pull request stays open: a merge of it is the work done, and closing the ticket takes it back a day or more after the close. Add `agent:ready` to start again |

The ticket's state follows the work: In Progress while the factory is on it, In Review when the pull request is green, Done after the merge. The whole of it is in the [state machine](reference/state-machine.md).

## Questions

When an agent finds something only a person can settle, the factory files it as a ticket of its own, titled `DECISION: <question>`, for the person whom the target's file names as `decider`. The work then goes on with a reading that is marked as proposed, or it ends blocked when no reading is safe.
