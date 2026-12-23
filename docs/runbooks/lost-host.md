# A lost host

The dispatcher's container is gone or cannot be trusted any more. Nothing has to be saved from it: the code is in this repo, the state is on the backup server ([copies](state-copies.md)), and every secret can be made anew. Runs that were going are lost and done again. Workers they left are destroyed by the new dispatcher.

You need this repo, root SSH to the nodes, an admin of the forge, the tracker and the backup server, and the agents' subscriptions. `<node>`, `<ctid>` and the rest are `dispatcher` in `config/factory.yaml`.

**How long it takes:** the machine's part of "From nothing" took 83 seconds on 2026-12-13, on a container beside the live one, up to a drill that held. The state was nearly empty. The address (2), the new secrets (5) and the live proofs were left out: they come on top, and the proofs alone take up to three hours.

## The short way

When only the container broke and its last nightly backup is good, take that: it has every secret and transcript. Destroy the broken container first (`pct stop <ctid>`, `pct destroy <ctid>`), once you are sure about the backup:

```bash
pvesm list <backup-storage> --vmid <ctid>
pct restore <ctid> <backup-storage>:backup/ct/<ctid>/<timestamp> --storage local-lvm
pct start <ctid>
```

Its state is from that night, so [restore](state-copies.md#restore) the newest copy over it. Then go to [Prove it](#prove-it). Do not take this way when somebody may have got into the host.

## From nothing

1. **The container.** On `<node>`; `pveam available --section system` lists the current Debian 13 template, so change `config/factory.yaml` when its name has moved:

   ```bash
   pveam update
   pveam download local <template>
   pct create <ctid> local:vztmpl/<template> \
     --hostname dispatcher --cores 2 --memory 4096 --swap 1024 \
     --rootfs local-lvm:20 --net0 name=eth0,bridge=vmbr0,ip=dhcp \
     --unprivileged 1 --onboot 1
   pct start <ctid>
   ```

2. **Its address.** Point the DHCP reservation for `dispatcher.address` at the new MAC (`pct exec <ctid> -- cat /sys/class/net/eth0/address`), then restart the container. The name, the webhooks and the workers' network all go by that address, so nothing else changes. With another address, change the DNS record and `config/factory.yaml`, and run `bun run network:apply`.

3. **The release.** `bun run dispatcher:deploy` from a checkout. It ends with `dispatcher host ready` and warns about each secret that is not there yet. The dispatcher runs with an empty queue and can do nothing, since it has no account anywhere. Stop it again:

   ```bash
   pct exec <ctid> -- systemctl stop agent-factory-deploy.timer agent-factory-live-proofs.timer agent-factory-state-copy.timer agent-factory-state-drill.timer agent-factory-deploy.service agent-factory-live-proofs.service agent-factory-quick-proofs.service agent-factory-state-copy.service agent-factory-state-drill.service agent-factory-dispatcher.service
   ```

4. **The state.** Replace the [token of the copies](state-copies.md#the-account), put it in place, then [restore](state-copies.md#restore), without the start at the end.

5. **The other secrets.** Make each one new and delete the old one where it came from, so that what was on the old host opens nothing any more:

   | File                                                                            | How                                                                                                                                                                         |
   | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `proxmox-token`                                                                 | [Proxmox access](proxmox-access.md), the rotation                                                                                                                           |
   | `forge-agent-bot.token`, `forge-deploy.token`                                   | A new token for each account on the forge ([secrets](../reference/secrets.md)). For the second also its [owner and mode](dispatcher-host.md#the-account-that-it-reads-with) |
   | `forge-webhook.secret`                                                          | `setup.sh` has made a new one: give it to the [forge's webhook](dispatcher-host.md#webhooks)                                                                                |
   | `tracker-webhook.secret`                                                        | From the tracker, once it is in use                                                                                                                                         |
   | `linear-app-client-secret`                                                      | Rotate the secret on the "Agent Factory" app in the tracker (Administration, API) and put the new one here                                                                  |
   | `alerts-webhook.url`                                                            | A new webhook in the [chat](alerts.md#the-channel)                                                                                                                          |
   | One for each [credential profile](credential-profiles.md#put-a-secret-in-place) | Sign in again, or a new API key                                                                                                                                             |
   | `operator.token`, `upload.key`                                                  | Made by `setup.sh`; nobody else has them                                                                                                                                    |

6. **The context layer.** `bun run dispatcher:context`, read it, and [send it](dispatcher-host.md#the-context-layer).

7. **Start it**, and put the container back into the backup job (`dispatcher.backup.job`) if its ID has changed:

   ```bash
   pct exec <ctid> -- systemctl start agent-factory-deploy.timer agent-factory-live-proofs.timer agent-factory-state-copy.timer agent-factory-state-drill.timer agent-factory-dispatcher.service
   ```

The worker templates are on the nodes and stay. When those are gone too: [worker template](vm-template.md).

## Prove it

```bash
bun run dispatcher:status                                                               # the jobs from before are there
curl -s http://<address>:<webhook port>/health                                          # 200, once the chat has its address
pct exec <ctid> -- systemctl start agent-factory-state-copy.service                     # copies go on from here
pct exec <ctid> -- systemctl start agent-factory-state-drill.service
pct exec <ctid> -- systemctl start --no-block agent-factory-live-proofs.service         # three hours; then GET /proofs is 200
```
