# Dispatcher host

The dispatcher runs in its own unprivileged Debian 13 LXC (D9): 2 cores, 4 GB RAM, 20 GB root disk, starts on boot, fixed address by DHCP reservation and a local DNS name. The node, container ID, name, address, template and backup job are in `config/factory.yaml` under `dispatcher`; the commands below write them as `<node>`, `<ctid>`, `<template>` and `<backup-storage>`.

## Layout

| Path                                                                      | Owner                | What                                                                                                                                                                              |
| ------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/opt/bun-<version>/bun`, `/usr/local/bin/bun`                            | root                 | Pinned Bun, its zip checked against `infra/dispatcher/bun-sha256.txt`                                                                                                             |
| `/opt/agent-factory`                                                      | root                 | Symlink to the live release                                                                                                                                                       |
| `/opt/agent-factory-releases/<time>-<commit>`                             | root                 | One directory per deploy; the live one and the two that were live before it are kept                                                                                              |
| `/etc/agent-factory/dispatcher.env`                                       | root:dispatcher 0640 | Config; points at secrets by path, never holds one inline                                                                                                                         |
| `/etc/agent-factory/secrets/`                                             | root:dispatcher 0750 | One file per secret, 0640, of 12 characters or more (`forge-agent-bot.token`: the bot token, scopes `write:repository,write:issue`)                                               |
| `/etc/agent-factory/secrets/forge-webhook.secret`                         | root:dispatcher 0640 | What the forge signs its webhooks with, made by `setup.sh` (see Webhooks)                                                                                                         |
| `/etc/agent-factory/secrets/operator.token`                               | root:dispatcher 0640 | What the operator shows for status, pause and resume, made by `setup.sh` (`pause-and-resume.md`)                                                                                  |
| `/etc/agent-factory/secrets/forge-deploy.token`                           | root 0600            | What reads this repo on the forge for the deployment (see Deploy)                                                                                                                 |
| `/etc/agent-factory/tls/upload.crt`                                       | root:dispatcher 0640 | The upload endpoint's self-signed certificate, made by `setup.sh`; its key is `secrets/upload.key`                                                                                |
| `/etc/agent-factory/context.md`                                           | root:dispatcher 0640 | The context layer's bundle every agent gets, put there from a checkout (see The context layer)                                                                                    |
| `/var/lib/agent-factory`                                                  | dispatcher 0750      | State (the SQLite queue, caches); the only persistent writable path                                                                                                               |
| `/var/lib/agent-factory-deploy`                                           | root 0755            | `now.json`: what the last look found. `deploys.jsonl`: how each release went. `repo.git`: a mirror of this repo. `state-before/`: the state file as it was before the last switch |
| `/etc/systemd/system/agent-factory-dispatcher.service`                    | root                 | The dispatcher itself, enabled and running                                                                                                                                        |
| `/etc/systemd/system/agent-factory-template-rebuild.{service,timer,path}` | root                 | The template rebuild, weekly by the timer and when a run asks for it by the `.path` unit (`vm-template.md`); both of these are enabled                                            |
| `/etc/systemd/system/agent-factory-live-proofs.{service,timer}`           | root                 | The nightly live proofs (`live-proofs.md`); the timer is enabled, and each deploy starts the service                                                                              |
| `/etc/systemd/system/agent-factory-state-{copy,drill}.{service,timer}`    | root                 | Copies of the state on the backup server every five minutes, and the nightly try of the newest one ([copies](state-copies.md)); both timers are enabled                           |
| `/etc/agent-factory/secrets/state-copies.token`                           | root:dispatcher 0640 | The account that puts them there                                                                                                                                                  |
| `/etc/systemd/system/agent-factory-deploy.{service,timer}`                | root                 | Looks every two minutes for a newer commit of main (see Deploy); the timer is enabled                                                                                             |

## The context layer

Every agent gets the rules and memory in `config/context/` ([architecture](../architecture.md#7-the-context-layer-d5)). Send them again after a change there, and after a rebuild of the host. From a checkout:

```bash
bun run dispatcher:context                  # prints the bundle and its hash, sends nothing
bun run dispatcher:context --send <hash>    # sends it, if it is still the bundle with that hash
```

`--send` refuses a bundle that the benchmark has not played, or that does worse: [try it first](benchmark.md#try-a-change). After a rebuild of the host, when the bundle is the old one, its results are there already.

**Read the printed bundle before you send it.** The scan finds only what looks like a secret. Anything else in a rule or note reaches every agent, and through them every pull request it writes.

| It says                                 | What to do                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `<file>: line <n> looks like a ...`     | Take the secret out of that line. The line is not printed, since it may be the secret       |
| `Nothing was sent: this bundle has ...` | A rule or note has changed since you read it. Read it again and use the new hash            |
| `the context was not put in place`      | Fix the reason and send it again. Unless it says the new one is there, the old one still is |
| `It may be there or not`                | ssh failed partway: the old or the new bundle is there, and whole. Send it again            |

## Rebuild from scratch

[A lost host](lost-host.md) has every step, from the container to the proof that it works.

## Deploy

Main deploys itself. Every two minutes the host asks the forge for the newest commit of main after the live one that has passed `CI Gate` (`infra/dispatcher/deploy-self.ts`). When there is one, it keeps new runs back (pause `deploy`), waits until none is going, and sets that commit up as below. So a merge is live a few minutes after its CI, or after the run that was going. Nobody reaches the host for it: the host asks, and CI has no login there.

A commit that failed in CI is never deployed, and neither is one that is not on main. One that did not hold is not tried again; the next commit is. One that could not be set up is tried three times within 45 minutes. New runs are let in again after every look, unless a commit is waiting for one that is going.

How it stands:

- **On the commit:** CI's job `Deployed` waits for it and is red when it did not go live. When it waits for a run the job is green and says so, since that can take hours.
- **In the chat:** the dispatcher [alerts](alerts.md) when somebody has to do something. `GET /release` is 503 then ([fields](../reference/endpoints.md#webhooks)).
- **On the host:**

```bash
pct exec <ctid> -- cat /var/lib/agent-factory-deploy/now.json            # what the last look found
pct exec <ctid> -- cat /var/lib/agent-factory-deploy/deploys.jsonl       # each release: began, and how it ended
pct exec <ctid> -- journalctl -u agent-factory-deploy.service --since today --no-pager
```

| It says                                                 | Do                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<commit> did not pass CI`                              | Mend main. Until then the release before stays live                                                                                                     |
| `it did not hold, so the release before is live again`  | The journal has what the smoke test or the unit said. Merge a fix, which then deploys itself                                                            |
| `the host is between releases`                          | The way back failed too. The journal says why. Mend that and deploy by hand                                                                             |
| `it could not be set up in 3 tries`                     | The journal says what `setup.sh` missed, for example a registry. When that is back, deploy it by hand                                                   |
| `runs: <ticket> is being worked on, and that since ...` | No run takes six hours: look at it (`bun run dispatcher:status`)                                                                                        |
| `<commit> is in CI, and that since <time>`              | No commit of main has passed for three hours. CI hangs, or its check has another name than `dispatcher.deploy.check`                                    |
| `somebody is deploying, and that since <time>`          | A setup by hand has held the lock for an hour: `fuser -v /run/lock/agent-factory-setup.lock`                                                            |
| `is live, but its setup ended with an error`            | The journal says with which. Deploy it again by hand, or merge the next commit                                                                          |
| `is live, but its setup was cut off`                    | The host went down, or somebody killed it, before the smoke test. Deploy it again by hand                                                               |
| `new runs may still be kept back`                       | The dispatcher did not take the pause `deploy` back. It is tried again at every look; its log says why                                                  |
| `the look for a newer commit failed`                    | The rest of the line says why: the forge is down, the token is wrong or missing, or a line of `deploys.jsonl` is broken                                 |
| `nothing has looked for a newer commit since <time>`    | The timer is off or the host was: `systemctl status agent-factory-deploy.timer`                                                                         |
| `somebody went back to it from <commit>`                | Nothing: you deployed an older commit, and it stays until main has a newer one                                                                          |
| `somebody deployed and main does not have`              | Nothing for a day: a branch is live (`--unmerged`). Deploy main by hand when you are done with it, also when the branch was merged under another commit |

To stop it, for example while you look at something on the host: `systemctl stop agent-factory-deploy.timer`. Then run `bun run dispatcher:resume` too when the status has a pause `deploy`: nothing else takes it back while the timer is off. The next deploy or start of the host starts the timer again.

### The account that it reads with

An account of its own on the forge, which can only read this repo (on GitHub, a fine-grained token with Contents, Commit statuses and Actions read). The factory's own account must not be able to, since what the agents push goes through it. Put the token in place from a silent prompt, as a [credential](credential-profiles.md#put-a-secret-in-place) is, but for root alone from the first moment:

```bash
read -rs S && printf '%s' "$S" | ssh root@<node> "pct exec <ctid> -- sh -c 'f=/etc/agent-factory/secrets/forge-deploy.token; install -o root -g root -m 0600 /dev/null \$f.new && cat > \$f.new && test -s \$f.new && mv \$f.new \$f && wc -c \$f'"; unset S
pct exec <ctid> -- systemctl start agent-factory-deploy.service
```

### By hand

From a checkout on the operator's machine, which needs root SSH to `<node>`:

```bash
bun run dispatcher:deploy                        # origin/main
bun run dispatcher:deploy <commit>               # an older commit on main: this is also the rollback (below)
bun run dispatcher:deploy --unmerged <branch>    # a branch, before its merge
```

It unpacks the commit (from git, so no local edit goes along) into a new release directory, then runs that release's `infra/dispatcher/setup.sh` with the Bun pin and hostname the commit names. `setup.sh` first checks everything the release needs: its packages install, its units verify, and the service user can load its code under each service's sandbox. Only then does it switch Bun on the PATH, the units and `/opt/agent-factory`, together. Then a smoke test (`infra/dispatcher/smoke.ts`) asks the new dispatcher for its release, its status and a write to its state file. If the new release does not come up or does not pass, it switches all three back. Every deploy starts the dispatcher on the new release, also one that had been stopped by hand: to hold back work, pause it (`pause-and-resume.md`) instead of stopping it.

A rollback goes back as far as the first commit with `agent-factory-template-rebuild.timer`; an older one is refused, because its `setup.sh` knows no releases. Before going back to one without `packages/dispatcher/src/main.ts`, run `systemctl disable --now agent-factory-dispatcher.service` on the host: the older `setup.sh` expects a unit that is enabled to come up. If that deploy then goes back, it leaves the dispatcher off: `systemctl enable --now agent-factory-dispatcher.service`. Going back past the first commit with `infra/dispatcher/deploy-self.ts` leaves the timer behind without its script: run `systemctl disable --now agent-factory-deploy.timer` on the host first. A release that changed the state file's schema is another limit for a rollback by hand: the dispatcher before it refuses the file, so going back past one means restoring the file from before it (`state-before/` when that was the last switch, else Backup and restore). When the switch itself fails, `setup.sh` does that: it puts the file from before the switch back, keeps the newer one in `state-before-newer/`, and says so. No job from before the switch is lost. What the failed release wrote in the minute that it was up is only in that newer file, and the dispatcher asks the forge and the tracker for it again.

It worked when the last line reads `dispatcher host ready: <release>, bun <bun-version>, ..., quick live proofs going, all of them next <date>` (or `after the ones that run now`); a `WARNING:` line before it names a secret that is not in place yet, engineering rules that are missing or made from an older list, or old releases that could not be removed. Otherwise it failed:

| Last line                                                    | The host now                                                                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<release> is still in use, so it stays ...`                 | No failure: live proofs or a template rebuild still work in an old release. The next deploy removes it.                                                                                      |
| `... is live again`                                          | The switch failed, for the reason on the line before. The old release is live and running.                                                                                                   |
| `... the host is between releases`                           | The switch back failed too. Fix the reasons shown and deploy again. The state file from before the switch is in `/var/lib/agent-factory-deploy/state-before/`.                               |
| `... there is no release to go back to`                      | The first deploy to this host failed. Fix the reason and deploy again.                                                                                                                       |
| `the switch worked, but ... is now <state>`                  | The new release is live, without a working dispatcher: it died after the check that it stays up. Nothing was switched back. Read its log, then deploy a fix or the release before.           |
| `the switch worked, but the quick live proofs did not start` | The new release is live and its dispatcher runs. Only the quick live proofs of this deploy are missing. See `systemctl status agent-factory-quick-proofs.service`, then deploy again.        |
| `another setup is running on this host`                      | Nothing changed. Wait for it, for example when the connection of an earlier deploy dropped.                                                                                                  |
| An `ssh failed` error                                        | Unknown: `setup.sh` may still be running or may have stopped. `readlink /opt/agent-factory` on the host names the live release. Deploy again.                                                |
| Anything else                                                | The release that was live still is (on a first deploy, none). Host packages, the users and modes, or the upload certificate may have been updated, which the old release works with as well. |

The script is idempotent and repairs drift: every run re-checks the Bun zip against the committed hash and replaces a binary that differs, resets the env file to root:dispatcher 0640, resets the binary to root:root 0755, fails on any `systemd-analyze verify` warning, on any drop-in for one of its units and on a sandbox setting outside the markers, and runs Bun as the service user under each unit's own sandbox lines (the block between `# sandbox:begin` and `# sandbox:end`) before reporting ready. To upgrade Bun, add the new version's hashes to `bun-sha256.txt` from its release `SHASUMS256.txt` in the same PR that bumps `packageManager`, then deploy; the dispatcher is restarted onto the new binary and must still be running 15 seconds later, without a restart in between.

The upload certificate is kept across runs and replaced when it is missing, carries another name, does not match its key or has under 90 days left; the script then prints `made a new upload certificate for <hostname>` with the reason. "For another name" on a host that was working means `dispatcher.hostname` in the deployed commit is wrong: fix it and deploy again. A worker started before the change holds the old certificate, so replace it when no run is live, restart the dispatcher, and run `runuser -u dispatcher -- bun run worker:prove`, which uploads from a real worker.

## Uploads

A worker fetches what its template's mirror lacks of the target with `GET https://<hostname>:<port>/runs/<run id>/source`, and hands back its bundle, its transcript and what its browsers recorded with `PUT https://<hostname>:<port>/runs/<run id>/<bundle|transcript|recordings>` and a one-time token. Port, directory, token life and size caps are `dispatcher.upload` in `config/factory.yaml`; files land in `<dir>/<run id>/`, on the root disk and so in the nightly backup, until the run ends. Every request is one log line:

| Line                                       | Meaning                                                                                                                                                                                                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stored <n> bytes, sha256 <hash>`          | Done (201).                                                                                                                                                                                                                                    |
| `refused, <why>`                           | 401. `token expired`: raise `token_minutes` only if uploads start that late. `token already used or voided`: a new upload needs a new token. `unknown token`, `no token` or `token is for <run>/<file>`: the caller is not the hand-back step. |
| `refused, already stored`                  | 409: an earlier upload of this file finished, and the first one stays. To take it again, delete the stored file before minting a token.                                                                                                        |
| `refused, over <n> bytes`                  | 413: raise `max_mb` only if the file is what it should be.                                                                                                                                                                                     |
| `failed: <reason>`                         | 500: the connection dropped, sent nothing for a minute or was still sending after `token_minutes`, the file was empty, or the disk has under `min_free_mb` to spare (`df -h <dir>`). Nothing partial is kept.                                  |
| `<method> "<path>": refused, ...`          | 404 or 405: the path or method is wrong, so the fault is in the hand-back step, not the network.                                                                                                                                               |
| `download <run>/source: sending <n> bytes` | The worker is getting the target's newer commits.                                                                                                                                                                                              |
| `removed <file>, left by ...`              | At start: the dispatcher was killed during an upload. Harmless.                                                                                                                                                                                |

`runuser -u dispatcher -- bun run worker:prove` exercises all of it from real workers (`stuck-vm.md`).

### Transcripts

What the agents of a run were told and printed is kept without secrets as `<dir>/<run id>.txt.gz`, with the directory and the number of days under `dispatcher.transcripts` in `config/factory.yaml`. Read one on the host:

```bash
runuser -u dispatcher -- zless /var/lib/agent-factory/transcripts/<run id>.txt.gz
```

Each part begins with `===== <call>: task`, `out` or `err`, in the order the calls began. `its transcript is lost: <why>` in the log means the run went on without it. The oldest are deleted whenever a new one comes in.

### The mirror

If a fetch or a run's hand-back fails with `Unable to create '...lock': File exists`, git was killed while it wrote there. With no run live and the service stopped, delete that one lock file and start the service.

`pct exec` runs with `PATH=/sbin:/bin:/usr/sbin:/usr/bin`, so call `/usr/local/bin/bun` by its full path there.

## Service

```bash
pct exec <ctid> -- systemctl status agent-factory-dispatcher.service --no-pager
pct exec <ctid> -- journalctl -u agent-factory-dispatcher.service -n 100 --no-pager
```

It starts on boot and after a crash. When something it needs is missing or wrong it ends at once and the last lines say what. `WARNING: ... is missing or empty, so this starts with an empty queue` is right only on a new host: after that, the path or a restore is wrong, so stop it and look.

## The loop

It takes tickets, follows them to the merge and removes what runs leave. `dispatcher.loop` in `config/factory.yaml` has all it needs, and `loop.on` of `bun run dispatcher:status` says whether it runs. To switch it on, in this order:

1. The client secret of the factory's app in the tracker, in the file that `dispatcher.loop.tracker.secret_file` names, with its `client_id` beside it ([secrets](../reference/secrets.md)).
2. The forge bot's token in `forge-agent-bot.token`, with write access to the target, the target's webhook, and the bot's name in `dispatcher.webhooks.forge.self`.
3. What the agents sign in with, in the `secret_file` of each profile in `config/profiles.yaml`.
4. The agents' engineering rules on the host (above).
5. `bun run network:check` prints no problem, and the last live proofs hold (`live-proofs.md`).
6. Set `enabled: true`, merge it and deploy.

When one of the files in 1, 2 or 4 is missing, the new release does not start, and the host goes back to the one before. The same goes for a wrong value in the config. What can only be found out by asking does not keep it from starting: a credential of 3 that cannot be read, and a forge, a tracker or a cluster that does not answer or refuses the factory, pause new work, and the status says so.

To switch it off, set `enabled: false` and deploy. Jobs stay in the state file and go on when it is on again. To stop only new work, pause it (`pause-and-resume.md`).

A stop of the service ends the runs and destroys their workers, which may take up to five minutes; after that systemd kills what is left, and the next start sweeps it up. A run that has handed its work back goes on from there. One whose agent is still at work starts again from the beginning, so its tokens are spent twice: a deployment waits for the runs (Deploy), and so should you.

## Webhooks

The forge and the tracker post to `http://<hostname>:<port>/webhooks/forge` and `/webhooks/tracker`. Port, secret files and the factory's own accounts are `dispatcher.webhooks` in `config/factory.yaml`; a sender that is not there is not served, and the log says so at start.

**Forge.** In the target repo's settings, Webhooks, add one of type Forgejo:

- Target URL `http://<hostname>:<port>/webhooks/forge`, method POST, content type `application/json`.
- Secret: the content of `/etc/agent-factory/secrets/forge-webhook.secret`.
- Custom events: every pull request event, and workflow run success, failure, cancelled and skipped.

The forge only posts to hosts its `app.ini` names under `[webhook] ALLOWED_HOST_LIST`, so the dispatcher's hostname has to be there. A delivery shows in the hook's own page on the forge, with the answer it got; the forge does not retry one that failed, and the dispatcher's polling catches up on it.

**Tracker.** Not in use while the factory signs in with a person's API key: every change that person makes would be taken for the factory's and ignored. The loop asks the tracker every `poll_minutes` instead, so a ticket is noticed a few minutes later. A webhook needs an identity of the factory's own. An OAuth application with client credentials acts as itself (<https://linear.app/developers/oauth-2-0-authentication>). Its webhook sends issue events to the public address of `/webhooks/tracker`; its signing secret goes in `tracker-webhook.secret` beside the forge's, and `dispatcher.webhooks.tracker` gets that path as `secret_file` and the application's actor id as `self`. Take that id from `actor.id` in a delivery the application itself caused: with the wrong one, its own changes start work. Linear does not say whether a retry carries a new `webhookTimestamp`; if it keeps the old one, retries are refused and polling catches up.

To replace a secret, write the new one (for the forge, delete the file and deploy), restart the dispatcher and give the sender the same one; what arrives in between is refused and caught up on.

Every request is one log line, starting `forge webhook` or `tracker webhook`:

| Line                                         | Meaning                                                                                                                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ticket ...`, `pull ...` or `ci ...`         | 200: in the inbox. `a repeat`: this delivery had been received before.                                                                                                                                                         |
| `ignored, <why>`                             | 200: the factory's own change, or an event it has no use for.                                                                                                                                                                  |
| `refused, the signature is missing or wrong` | 401: the secrets differ, or the sender is not who it says.                                                                                                                                                                     |
| `refused, its time is <n> s behind ours`     | 401: a replay, or a clock is wrong (`timedatectl`).                                                                                                                                                                            |
| `signed but unreadable, <field> ...`         | 400: the sender changed its format. Its changes are missed until `webhooks.ts` reads the new one, except for what polling finds.                                                                                               |
| `failed: <reason>`                           | 500: the change was not stored, mostly because the state file could not be written. Once that is fixed, send the delivery again from the hook's page on the forge; the id in the line names it. The tracker retries by itself. |
| `broke off: <reason>`                        | The body did not arrive whole: the sender hung up or sent nothing for 10 seconds, so send the delivery again from the hook's page. Or it is over 5 MB, and sending it again does not help.                                     |

## Backup and restore

There are two, for two kinds of trouble:

- **[Copies of the state](state-copies.md)**, every five minutes: for a state file that is lost or damaged, and for a host that is made anew ([a lost host](lost-host.md)).
- **The nightly backup of the whole container**, by the job named in `config/factory.yaml` (keep 7 daily, 4 weekly, 2 monthly): for a container that broke. It also has the secrets and the transcripts. Its state is from that night, so put the newest copy over it.

The state says what was true when it was copied. A job that was running then has an expired lease by now, so the dispatcher carries it on, queues it again, or blocks it if that was its last try (architecture section 12). What happened after the copy, the dispatcher finds on the forge and the tracker and goes on from there: the table in architecture section 12 says what it does with each. So start it as it is; its log has a line for every pull request it took over.

One thing it cannot see: a pull request from a numbered branch (`agent/eng-1-7`, a ticket's second job) that a person merged or closed and whose branch was deleted since the copy. That ticket is worked once more, unless it is closed itself.
