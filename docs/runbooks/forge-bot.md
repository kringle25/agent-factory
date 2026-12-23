# The forge's bot

`agent-bot` is the factory's account on the forge, and has access to the target's repo only. It pushes to `agent/*` and `wip/*` and opens pull requests; the dispatcher does nothing else with it. So that whoever gets hold of its token can do little more, three things on the forge hold it to that:

| What                                                     | What it refuses the bot                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `infra/forge/bot-branches.sh` in the repo's hooks folder | A push to anything but its own branches, and a file or a branch made over the API elsewhere |
| A rule for tags in the repo's settings                   | A tag that can publish something, also the one that comes with a release                    |
| A team that may write code, issues and pull requests     | The start of a workflow, such as the target's deployment; a release; a change of the wiki   |

The protected branch has its own rule besides.

## How the hook works

The forge has no rule for which branches one account may push to. It does run each executable file in `hooks/pre-receive.d` of a repo at every push, with the pusher's name in `GITEA_PUSHER_NAME`. The hook ends at once for everybody else, and refuses the whole push when the bot names a ref that is not its own. The name in it has to be the one in `dispatcher.webhooks.forge.self`, which a test compares.

## Put it in place

Once for each target, with the token of an owner of the organization. In the forge's web pages the same is under the organization's teams and the repo's settings.

| Call                                                 | Body                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /orgs/<org>/teams`                             | `{"name":"agents","permission":"write","includes_all_repositories":false,"units_map":{"repo.code":"write","repo.issues":"write","repo.pulls":"write","repo.actions":"read"}}`. The answer has its `id` |
| `PUT /teams/<id>/repos/<org>/<repo>`                 |                                                                                                                                                                                                        |
| `PUT /teams/<id>/members/agent-bot`                  |                                                                                                                                                                                                        |
| `DELETE /repos/<org>/<repo>/collaborators/agent-bot` | While the bot is one, with write, the team limits nothing                                                                                                                                              |
| `POST /repos/<org>/<repo>/tag_protections`           | `{"name_pattern":"*v*","whitelist_usernames":[...],"whitelist_teams":[...]}`, with whoever makes releases, and the accounts that tag for them                                                          |

The rule is not for every tag. The target's deployment to production moves a tag of its own, `deployed/production-migrations`, with the account that its workflows run as, and the forge cannot name that account in a rule: it would be refused as well. Each tag that starts one of the target's workflows has a `v` in its name, and that one has none. Look at both again when a workflow gets another tag to start on. No other rule may cover that tag: `GET /repos/<org>/<repo>/tag_protections` lists them, and the proof cannot tell a rule that covers too much.

Then the hook, and again when the file changes. Copy `infra/forge/bot-branches.sh` to the forge's host, and there, in the folder of the repo (its name is in lower case):

```bash
cd <repos>/<owner>/<repo>.git/hooks && ls -ln pre-receive.d                             # whose files these are
install -o <uid> -g <gid> -m 755 <path>/bot-branches.sh pre-receive.d/agent-bot         # the same owner
```

A repo that was made lately has no `hooks` folder: make `hooks/pre-receive.d` with the same owner first. The hook counts from the next push on, without a restart. Then see that all of it holds, on the dispatcher's host, and push to some branch yourself:

```bash
cd /opt/agent-factory && runuser -u dispatcher -- bun run bot:prove
```

**To take the hook away again,** delete that one file.

## What is proven

`bot:prove` uses the bot's own token. It pushes a commit without a file to `agent/proof-...` and `wip/proof-...`, which has to work, and to `not-the-bots/...`, which has to be refused. It asks for a tag with a `v` in its name, and for the start of a workflow that does not exist. What does get through is taken back. The [live proofs](live-proofs.md) do it every night, since an update of the forge could stop running the hook or give the name another way. Until the next night such a change goes unseen.

- `FAILS: the bot may push to its own branches`: the hook refuses too much. No run can hand in its work: compare the file with the one in this repo.
- `FAILS: ... a branch that is not its own`: the hook is missing or not executable, or the forge no longer gives it the name. Look at `hooks/pre-receive.d`, and what the forge's release notes say of hooks.
- `FAILS: ... a tag that could publish`, `FAILS: ... the start of a workflow`: the rule or the team is not as above.
- `the push to ... failed`, `the forge answered ...`: the forge is down, or does not know the token.
- `... on the forge and has to be deleted by hand`: do that, and then look at the hook, or for a tag at its rule.

## What is left

Tried on 2026-12-13 with the forge's release 17.0.2 and all of the above in place: over the API the bot can still delete or rename a branch that no rule protects. Whoever has the commits can push it again; a pull request from it closes.

By its rule, and not tried: a tag without a `v` it can delete and make anew elsewhere. `deployed/production-migrations` tells the target's CI which migrations production has had. Moved to a commit with a new one, it makes the check for statements that lock a large table pass that one over. So whoever has the token can switch that check off for a pull request, until the next deployment moves the tag back. A person still reads the migration before it is merged.

A workflow file that is pushed to `agent/*` was not tried. The forge takes workflows from the pushed commit, so take it that whoever has the token can run one, with what the target's workflows can reach. The dispatcher itself never pushes one: they are among the [guarded paths](../architecture.md).
