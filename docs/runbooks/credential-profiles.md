# Credential profiles

What the agents sign in with, how much they may use, and which ticket class runs on which profile: `config/profiles.yaml`. The secrets themselves are files on the dispatcher's host.

## Put a secret in place

1. Make it. For a Claude subscription, run `claude setup-token` on a machine where that account is signed in. For an API key, make one in the provider's console.
2. Send it from a prompt that does not echo, in bash or zsh. This way it is in no shell history, no command line and no file:

   ```bash
   read -rs S && printf '%s' "$S" | wc -c && printf '%s' "$S" | ssh root@<node> "pct exec <ctid> -- sh -c 'f=/etc/agent-factory/secrets/<profile>; install -o root -g dispatcher -m 0640 /dev/null \$f.new && cat > \$f.new && test -s \$f.new && mv \$f.new \$f && wc -c \$f'"; unset S
   ```

   Paste the secret at the silent prompt and press Enter. `<profile>` is the file name in the profile's `secret_file`; `<node>` and `<ctid>` are `dispatcher` in `config/factory.yaml`. It worked when it prints the same size in bytes twice, what you pasted and the file on the host: a connection that broke off can leave less. One number only means the host was not reached, and the file that was there is untouched. The next run shows whether the secret is right.

The dispatcher reads the file anew for each run, so nothing has to be restarted. Replacing a secret is the same command. If its profile was paused because the old one was refused, resume it (below).

## Add, change or turn off a profile

Edit `config/profiles.yaml`, merge it and deploy (`dispatcher-host.md`). A file that is wrong ends the dispatcher at start with the name of the key, and the deploy goes back to the release before.

- **Add:** a new entry under `profiles`, its name in a class under `classes`, and its file's owner and age limit under `dispatcher.secrets.files` in `config/factory.yaml`. `env` is what the CLI reads that kind of secret from; another name is refused. The order there is the order of use: a run takes the first one that is neither full nor paused, and accounts that are alike share the work.
- **One more account of the same kind:** copy the profile under a new name with its own `secret_file`, give that file its owner and age limit as above, put the profile in the same classes and change nothing else but `concurrency`. The [benchmark](benchmark.md) asks for no plays of it, since it is the same agent. Put its secret in place before the deploy. The two then share the work: one after the other by how much each may do, and at the same time first one run each. When one reaches its limit the other goes on alone. With another `model` or `review_model`, or without one, it is not alike and waits for its turn in the order. `shares_with` in `bun run dispatcher:status` shows whether it worked. More accounts give more runs at once only as far as `dispatcher.loop.max_jobs` and the workers' memory (`workers.run.node_budget_mb`) go, both in `config/factory.yaml`.
- **codex:** runs with an API key only. It has `call_usd` in the place of `max_turns` and `max_budget_usd`, since it keeps to neither: that is what each call counts for against `daily_usd`. Set it to what the dearest call may cost, and a spending limit in the provider's console as well: only that one stops a single call that costs more. The file has an example.
- **opencode:** as codex, but it says what a call cost when it knows the model's price. The model is written `provider/model`, and `env` goes by the provider; `anthropic`, `openai` and `openrouter` are taken. Set `call_usd` as for codex: a call of which not every step is known counts for that, or for what is known if that is more. The file has an example.
- **From the subscription to an API key:** add the key's profile and put it in the class in the subscription's place. The file has an example.
- **Another for the reviews:** with a second profile in the class, the reviewers of a run use that one while it is free and not paused, and its calls and cost count there. Of several, one of another provider than the run's goes first. An API key of the same provider is not asked for the review of a subscription's run: the run's own subscription does that at no further cost. With one profile the run reviews itself on that. Two providers in a class give the second opinion the review is for.
- **Turn off:** take its name out of every class. Runs that use it go on to their end.

The limits under `limits` are for each call of the agent, and a run makes several. `daily_usd` is for the whole day (UTC). A run that is going when the day's money is used up goes on to its end, so a day can cost more than that.

## When a profile is paused

`bun run dispatcher:status` shows each profile with `paused`:

| `paused`                                                   | What happened                                                                                                            | Ends                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `null`                                                     | It is not paused                                                                                                         |                                                                |
| `until` is a time                                          | The provider failed, after the agent's CLI had tried again by itself; the subscription is used up; or the day's money is | By itself, at that time                                        |
| `until` is `null`, and the reason says `The credential of` | Its secret cannot be used                                                                                                | By itself, once the secret is right: see below                 |
| `until` is `null`                                          | Something only a person can end: the sign-in or the payment is refused, or the model does not exist                      | When you have removed the cause and resumed it, as shown below |

```bash
bun run dispatcher:resume <profile>
```

It worked when the answer says `"resumed": true`. After the day's money this helps for one call only: the next one pauses the profile again. Raise `daily_usd` instead. Tickets lose nothing by a pause: they stay queued, and go on with the next profile of their class if there is one.

When the reason says `The credential of <profile> cannot be used`, its file is missing or empty, or holds fewer than 12 characters, more than one line, a space, a quote, a character that is not ASCII, or the secret of another profile that is alike. A limit that it has reached as well shows after that. Put the right one in place: the next poll finds it, and nothing has to be resumed. The other profiles go on meanwhile.

## What a profile has used

`last_24h` of each profile counts the calls of the agent, their tokens and their cost, as the CLI said them. Input tokens include what came from the cache. `calls_without_usage` and `calls_without_cost` are calls that did not say, such as one that was cut off, so the true numbers are higher. A call that was underway when the dispatcher itself was killed is not in them. For a subscription `cost_usd` is what the same work would have cost with an API key; nobody is charged for it. `null`: no call named a cost.

`today`, for a profile with a cap, is what counts against it since midnight UTC. Each of its `calls_without_cost` counts as all that one call may cost (`max_budget_usd`, or `call_usd` with codex and opencode), so `counted_usd` can be more than was spent. With codex that is every call whose provider answered at all, and nothing to look into; with claude-code, look at why those calls failed first.

The dispatcher's log has a line for every pause of a profile, with its end and the reason.
