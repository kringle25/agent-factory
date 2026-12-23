# Stuck worker VMs

A worker VM is made for one run and destroyed when the run ends. Its name is `af-run-<run id>`, its tags are `af-worker`, `run-<run id>` and `ticket-<key>`, and its description records when it was cloned. Sizes, the per-node memory budget, the VMID range and the maximum run time are `workers.run` in `config/factory.yaml`.

Run these on the dispatcher, as its service user, from the checkout:

```bash
runuser -u dispatcher -- bun run worker:list            # node/vmid, name, age, tags; then "N worker(s)"
runuser -u dispatcher -- bun run worker:destroy <vmid>  # stops and destroys one worker
runuser -u dispatcher -- bun run worker:prove           # the whole lifecycle, for real (below)
```

`destroy` refuses a VMID that is not a worker in the pool, so it cannot reach a template or anyone else's VM. A worker that goes while it runs is not an error.

All three judge a VM by the name in its own config, read just before acting. Proxmox gives a freed VMID to the next clone, and the cluster listing lags, so neither a VMID nor a listed name is proof. `worker:list` prints `COULD NOT READ <vmid>` and exits 1 for a pool VM whose config it cannot read; that VM may be a worker.

## What removes a worker

1. The run itself: any failure between clone and ready destroys the clone, and a finished run destroys its VM.
2. The janitor, for whatever the first missed: it destroys a worker whose run is finished or unknown to the dispatcher, or that is older than `max_run_minutes`. It never touches a template or a VM whose name does not start with `af-run-`. It keeps a running worker whose clone time it cannot read, and logs that each time. One VM that cannot be read or will not go does not stop the rest; the sweep then fails naming it.

The janitor is a function in the dispatcher (`janitorSweep`). The dispatcher calls it on a timer once it has a job store (build P3); until then, use `worker:list` and `worker:destroy`. A `worker:prove` run is unknown to that store, so a timer sweep would destroy its workers: stop the dispatcher first.

## Why a worker did not start

The error names the step. The clone is already destroyed, unless the error also says `and destroying <vmid> failed too, so <name> may still be on <node>`. Then look for it with `worker:list`. While Proxmox still copies a clone it is not in the pool, so the list cannot show it yet: look again ten minutes later.

| Error                                 | Cause and fix                                                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no node can take a worker: ...`      | Each node's reason follows: no template (build one, `vm-template.md`), or its budget is used (`worker:list`; raise `node_budget_mb` with care, one node also runs CI).                                |
| `refusing to start <vmid>: ...`       | The clone's firewall is not what isolates a worker. The template is wrong: rebuild it (`vm-template.md`), then check `worker-network.md`.                                                             |
| `guest agent on <node>/<vmid> not up` | The guest did not boot or has no agent. Run `worker:prove`; if it fails the same way, rebuild the template.                                                                                           |
| `cloud-init on <vmid> failed`         | cloud-init reported a real error; the text after it is cloud-init's own. Exit 2 with only `DEPRECATED` notices is normal (Proxmox writes old keys in the user-data); exit 2 with anything else fails. |
| `... 403 ...` on any step             | The token's rights: `access:check` and `access:prove` (`proxmox-access.md`).                                                                                                                          |

## Destroying by hand, as root

Only when `worker:destroy` fails. If it failed with `WARNINGS`, the VM may be gone with a disk left behind: `pvesm list local-lvm --vmid <vmid>` shows it, and `pvesm free <volume>` removes it once no VM has that VMID. On the node `worker:list` names:

```bash
qm config <vmid> | grep -E '^(name|tags|lock)'   # the name must start with af-run-
qm unlock <vmid>                                  # only if it shows a lock and no task is running on it
qm stop <vmid> && qm destroy <vmid> --purge 1
```

## Proving the lifecycle

`worker:prove` takes the template build's lock. On each node with a budget it starts a worker, checks its hostname, the dispatcher URL file and that the `worker` user is locked and cannot use sudo, writes and reads a file through the agent, checks that its toolchain matches the target's pins and that a planted mismatch is refused, gives it a credential and requires that it is in memory and that only the `worker` user reads it, has it upload a 20 MB bundle and transcript to the real upload endpoint and requires a 401 when each token is used again, checks that the worker refuses a publicly trusted certificate in the dispatcher's place, destroys it, and asks Proxmox whether the VMID is free. Then it starts two more, tells the janitor one of their runs is unknown, and requires that only that one is destroyed. Other runs' workers are left alone. From inside each worker it also measures what the network lets through, and between those two whether one reaches the other (`worker-network.md`). It serves the endpoint itself, on a port of its own (`dispatcher.upload.proof_port`). **While the loop is on, start no proof by hand beside it:** the loop's janitor does not know the proof's workers and destroys them. Start all proofs with `agent-factory-live-proofs.service`, which tells it, or stop the dispatcher for the time (`live-proofs.md`). Expected output ends `worker lifecycle proven on <nodes>`, naming each node with a budget, exit 0. Anything else is a `PROBLEM:` line, or an error before the first worker starts (port in use, no certificate, lock held, no forge token, the forge not answering, or a pin it cannot read: it reads the target's pins first), and exit 1, and the workers it started are destroyed either way.

Measured 2026-12-12: clone to ready in 35 s and 39 s on the two worker nodes, with full clones. A linked one alone takes about a second (2026-12-17).
