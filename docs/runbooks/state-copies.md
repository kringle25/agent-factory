# Copies of the state

The dispatcher's state is one SQLite file (`dispatcher.state_file`). Every five minutes the host puts a copy of it on the backup server, and every night it fetches the newest one back and looks whether it would do. So a host that is lost costs at most the last five minutes of what only the state knows, and the dispatcher finds most of that again on the forge and the tracker ([architecture, section 12](../architecture.md#12-durable-state)).

| Part                                            | What it is                                                                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-factory-state-copy.timer`                | Every five minutes: SQLite makes a copy of one moment while the dispatcher goes on writing, checks it, and `proxmox-backup-client` sends it                 |
| `agent-factory-state-drill.timer`               | 03:30 in the nodes' time zone: fetches the newest copy, opens it as the live release would, checks it, and compares every event and job with the live state |
| `dispatcher.copies` in `config/factory.yaml`    | The server, the account, and how old each may get before somebody is told                                                                                   |
| `/etc/agent-factory/secrets/state-copies.token` | The account's token. Without it no copy is made, and the [alerts](alerts.md) say so                                                                         |
| `/var/lib/agent-factory/copies/`                | `copied.json` and `drilled.json`: how the last one of each went                                                                                             |

The server's own prune job decides how long copies stay. Only the state is in them: transcripts are in the nightly backup of the container, and the target's mirror is fetched again.

## Look

On `<node>`; `<ctid>` is `dispatcher.ctid`:

```bash
pct exec <ctid> -- sh -c 'cat /var/lib/agent-factory/copies/*.json'                     # the last good ones, and what went wrong since
pct exec <ctid> -- journalctl -u agent-factory-state-copy.service -n 20 --no-pager
pct exec <ctid> -- journalctl -u agent-factory-state-drill.service -n 20 --no-pager
```

And on the host, in `/opt/agent-factory`:

```bash
runuser -u dispatcher -- /usr/local/bin/bun run state:copies list                       # the newest first
runuser -u dispatcher -- /usr/local/bin/bun run state:copies drill
```

## When an alert came

| It says                                                  | Do                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no copy of the state has been made yet`                 | The token is missing: [the account](#the-account)                                                                                                                                                                                                                                                                          |
| `... ended with 255: ...`                                | The rest of the line is the server's answer. `authentication failed`: make a new token. A certificate error: the server has a new one, so put its fingerprint into `dispatcher.copies.fingerprint` after you have compared it on the server itself (`proxmox-backup-manager cert info`). No connection: the server is down |
| `the server has ..., which this host did not make`       | This host is new or came back from a backup, so its state is older than the copies. [Restore](#restore) the newest one. Only when you want to begin without it: [copy over](#leave-the-old-copies-behind)                                                                                                                  |
| `... ends at event ..., and the last copy had event ...` | The state file is another one than at the last copy. [Restore](#restore) the newest one. After a deploy that was taken back with the state from before it, which the log of that deploy says, there is nothing to restore: [copy over](#leave-the-old-copies-behind)                                                       |
| `the copy lacks ... events`                              | The newest copy is older than the server says. Look at the copy timer's log, and do not count on the copies until the drill holds                                                                                                                                                                                          |
| `... is damaged`, `rows that point to nothing`           | For the live file: pause, and restore the newest copy that the drill finds good. For a copy: see whether the next one is good, and look at the server's verify job                                                                                                                                                         |
| `the copy's events ... are not those of the live state`  | Somebody has changed the live state by hand, or put an older one in place. Find out which before you trust either                                                                                                                                                                                                          |
| `the newest copy on the server is ...`                   | This host thinks that it copies and the server has nothing new. Look at the server                                                                                                                                                                                                                                         |
| A copy that `may be of no use`                           | Run the drill by hand once the reason is gone, or wait for the night                                                                                                                                                                                                                                                       |

## Restore

For a host that is there and has lost or damaged its state. For one that is gone, begin with [a lost host](lost-host.md).

```bash
systemctl stop agent-factory-deploy.timer agent-factory-live-proofs.timer agent-factory-state-copy.timer agent-factory-state-drill.timer agent-factory-deploy.service agent-factory-live-proofs.service agent-factory-quick-proofs.service agent-factory-state-copy.service agent-factory-state-drill.service agent-factory-dispatcher.service
cd /opt/agent-factory
runuser -u dispatcher -- /usr/local/bin/bun run state:copies restore                    # the newest, or: restore <name from the list>
systemctl start agent-factory-deploy.timer agent-factory-live-proofs.timer agent-factory-state-copy.timer agent-factory-state-drill.timer agent-factory-dispatcher.service
```

It says which copy is in place now and where it has put the file that was there (`state.sqlite.before-<time>`): delete that one once all is well. It refuses while one of those runs: the first five could start the others. Job numbers go on 1000 after the last one in the copy, since those in between may be in the names of branches and comments.

Start it as it is. What happened after the copy, each run and each poll finds out for itself, and the log has a line for every pull request that it took over.

### Leave the old copies behind

Only when you are sure that the state on this host is the one to go on with. The older copies stay on the server until it prunes them:

```bash
runuser -u dispatcher -- /usr/local/bin/bun run state:copies copy over
```

## The account

One of its own on the backup server: it can add copies and read its own ones, and cannot delete any, so a host that somebody has taken over cannot either. Once, on the backup server, with the names from `dispatcher.copies.repository` (`<user>@pbs!<token>@<server>:<datastore>`) and `dispatcher.copies.namespace`:

```bash
proxmox-backup-debug api create /admin/datastore/<datastore>/namespace --name <namespace> --output-format json
proxmox-backup-manager user create <user>@pbs --comment "copies of the dispatcher's state"
```

Its token, which needs the rights too:

```bash
proxmox-backup-manager user generate-token <user>@pbs <token>                           # shows its secret once
for who in '<user>@pbs' '<user>@pbs!<token>'; do
  proxmox-backup-manager acl update /datastore/<datastore>/<namespace> DatastoreBackup --auth-id "$who"
done
```

Put the secret in place as a [credential](credential-profiles.md#put-a-secret-in-place) is, as `state-copies.token`. The next copy is made within five minutes. Then run the drill once.

To replace the token, take the old one away, which takes its rights too, and make it again as above. With the same name the copies stay its own:

```bash
proxmox-backup-manager user delete-token <user>@pbs <token>
```

CI runs these commands on a real server before every merge (`infra/live/prove-copies.ts`).
