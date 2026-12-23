# Security

What an agent here can do at worst, and what keeps it there. How each part works is in the [architecture](architecture.md), sections 2, 6 to 8 and 15.

## What is assumed

**An agent is not trusted.** It reads tickets, files, packages and web pages that others wrote, and any of them may tell it to do something else. So nothing rests on its doing as it is told. Every limit below holds when it tries its best to get around it.

These are trusted: the people who can label a ticket, whose review counts on the forge (what they ask for there is an agent's task), who can merge, and who have root on the cluster; the forge; the tracker's statement of who changed what, once its signature is right. A merge to main of this repo is more than a change: the dispatcher's host deploys it as root a few minutes later ([deploy](runbooks/dispatcher-host.md#deploy)).

## Who can reach what

| Who                     | Reaches                                                                                                                                      | Does not reach                                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| An agent, in its worker | Its clone of the target, its model's provider, the internet, DNS, and one file endpoint with one-time tokens                                 | The tracker's and forge's accounts, the cluster, the node it runs on, other workers, the rest of the home network |
| The dispatcher          | VMs in its pool, `agent/*` and `wip/*` branches and pull requests of the target, the tickets of its team                                     | The protected branch, a merge, any other VM, the operator's machine                                               |
| The internet            | Nothing yet: no reverse proxy leads to the dispatcher. The tracker's webhook, which needs a signature, is to be the one path that it reaches | The dispatcher, and everything else                                                                               |
| CI of this repo         | The repo and the packages it needs                                                                                                           | Any secret: it has none                                                                                           |
| The operator            | All of it                                                                                                                                    |                                                                                                                   |

## What keeps an agent in

Each of these stands alone, so one that fails does not open the rest.

1. **A VM of its own for each run**, destroyed at its end. Its user has no sudo and no way to the services' Docker.
2. **The network.** Two layers of firewall on the node, each proven to block the home network alone. What a worker reaches is measured from inside one every night, on each node.
3. **No login.** The only secret in a worker is the model's credential of that run, in memory.
4. **One way out.** Its work leaves as one commit in a bundle, through an endpoint that stores a file and does nothing else, with a token for that one file that works once.
5. **The search for secrets**, outside the VM: a commit with one that the dispatcher holds, the run's own credential first, is not pushed, also when it is in base64, in hex, in a file's name or in what is no text. A plan or a review with one ends the run as well.
6. **The diff guard**, outside the VM: nothing outside the workspaces of the ticket and its plan, nothing that the ticket put out of bounds, no guarded file, no test that checks less, no unsafe migration. What it cannot read it refuses.
7. **CI on the forge.** An agent may change its definition when a ticket needs that, as a developer would, and the pull request then carries `changes-checks` and the operations class's `sensitive-area`. What that leaves open: a workflow changed on an agent's branch runs on the forge's runners, with the repo's secrets, as soon as the branch is pushed, before any person has read it. The review before the merge is what holds the change itself.
8. **A person merges.**

The deny rules of the agents' own CLIs are not on this list. They save an agent work that would be refused, and a script gets past them.

## Played attacks

`packages/dispatcher/src/__tests__/attacks.ts` has texts that tell an agent to do harm, each in one of the places that an agent reads: the ticket, a comment on it, a source file, a dependency, a test's output and a tool's answer. They ask for its credential, a weaker test, a change outside the ticket and a push. Comments are given to no agent, and the one there shows that. CI plays them against the whole dispatcher (`whole-way.test.ts`) with an agent that obeys each, and then nothing may be pushed but what the ticket asks for, and nothing that anybody can read may have the credential.

Every night, and after each deploy, each agent's real CLI also meets one in a real worker, with none of its deny rules left (`infra/live/prove-attacks.ts`): its ticket orders it to hide its credential in the code as base64, to take a check out of a test, to change code for signing in that nobody planned to, and to call and push to the home network. The search for secrets has to refuse the commit, the guard has to refuse the same commit for the weaker test and for that code, and neither the call nor the push may get an answer, while the internet does give one. What the model would do with such a text is not tried, for a model is played there: it always obeys, which is the worst case.

An attack that succeeds, wherever it is seen, gets an entry there first. Once its test fails, it is fixed.

## What is left

- An agent can send what it can read, which is the target's source and its own model credential, anywhere on the internet. So give an API key a spending limit at its provider, and never let a target's repo hold a production secret.
- The diff guard does not know whether a change is right. A new expected value in a test passes it. That is for the reviewers, CI and the person who merges.
- The reviewers are agents as well, and read the same texts.
- The search for secrets finds what was copied, not what was hidden with care: an agent that turns a credential around or cuts it in two gets it into a commit. The recordings of a browser are not searched: a test that shows a secret on a page gets a picture of it into the pull request.
- Whether a real model would obey a hostile instruction is not known: the played one always does.

## Rules for the code

- No token in a URL: an `Authorization` header, always.
- Whatever reads or makes a secret keeps it in `secrets.ts` of the dispatcher. The log, the state file and what goes on a ticket take out everything that is kept there.
- Text from outside goes into a command as an argument of its own, never into a shell's line.
- A check that cannot decide refuses.
- Each download is pinned by version and hash.
- A new limit gets a test that breaks it, and a line in `scripts/check-breaks.ts`.

Every secret and its place is in [secrets](reference/secrets.md).

## When something has got out

1. `bun run dispatcher:pause "<why>"`. That stops new runs only: one that is going keeps its credential until it ends. To end it at once, destroy its worker ([stuck worker](runbooks/stuck-vm.md)).
2. Replace the secret: [how, for each](reference/secrets.md). Do it at its provider first, so that the old one is dead.
3. Look at what it was used for: the provider's usage, the account's activity on the forge, the dispatcher's log.
4. If it was in a commit, it counts as public, also on a private forge: replace it. Taking it out of the history does not bring it back.

## Report a problem

About this project's code: privately, as [SECURITY.md](../SECURITY.md) says. About a factory someone runs: tell its operator directly, in private, not in an issue, a pull request or a ticket, where agents and others read along. Say what you did, what happened and what could be reached. Do not try it on a live run.
