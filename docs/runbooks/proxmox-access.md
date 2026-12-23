# Proxmox access

The dispatcher's access to the cluster (D9, build-spec P2.2): a resource pool for every factory VM and template, and one API token that can work on VMs in that pool and nothing outside it. All values come from `workers.access`, `workers.pool`, `workers.storage`, `workers.network.zone` and `dispatcher` in `config/factory.yaml`.

## What it is

- **The pool** holds the worker VMs and templates. It holds no storage: storage is granted by ACL.
- **The user** `user` exists only to own the token. It has no password and no realm login.
- **The token** `user!token` has privilege separation on, so it gets the intersection of its own ACLs and the user's, never more than the user. Every ACL is granted to both.
- **Four roles**, each the smallest set its job needs (the list is `ROLES` in `packages/dispatcher/src/proxmox/access-plan.ts`):

| Role                     | Granted on                  | For                                                                            |
| ------------------------ | --------------------------- | ------------------------------------------------------------------------------ |
| `AgentFactoryWorker`     | `/pool/<pool>`              | clone, configure, template, start, stop, destroy VMs and use their guest agent |
| `AgentFactoryStorage`    | `/storage/<storage>`        | allocate the worker disks                                                      |
| `AgentFactoryImportRead` | `/storage/<import_storage>` | read the base image the template build imports                                 |
| `AgentFactorySDN`        | `/sdn/zones/<zone>`         | attach a NIC to the worker VNet                                                |

A VM privilege granted on the pool reaches only VMs in the pool, and Proxmox checks a new VM's clone or create against the pool it names. That is why every VM is cloned or created into the pool, and why a clone with no pool is refused.

Two things this scope still allows, by design:

- `Datastore.Audit` on the two storages lists every volume on them, so the token can see other guests' disk and backup names (names only, never data).
- `VM.Allocate` on a pool VM lets the token change that VM's ACLs (Proxmox's `check_perm_modify`), granting a role made only of privileges it holds there. It cannot grant more than it has, and `check` reports any ACL on a pool VM, whoever holds it.

- **The secret** lives only on the dispatcher container, at `secret_file`, mode `0640 root:dispatcher`, one line `user!token=<uuid>`. It never passes through the operator's machine.

## Check and repair

From the operator's machine, with root SSH to the node hosting the dispatcher container:

```bash
bun run access:check   # prints DRIFT lines and "N problem(s)", or "access matches config"; exits 1 on drift
bun run access:apply   # repairs what it owns (below), then runs check
```

`check` reads and never writes. It reports:

- the pool missing, or holding storage;
- a role missing, or with any privilege more or less than its list;
- the user missing, disabled or set to expire; the token missing, set to expire, or without privilege separation; any other token on the user;
- for the user and the token: an ACL missing, an extra one (anything not in the table above, including a grant on `/`), or one that does not propagate;
- any ACL on a pool VM, for anyone;
- the dispatcher container or a `proof_outside` VM not existing where config says, or sitting in the pool (the proof's refusals would then prove nothing);
- the secret file not `640 root:dispatcher`, not exactly one line in the right shape, unreadable, or holding a different secret than Proxmox has for the token (compared by SHA-256 on each side; neither the secret nor its hash is printed).

ACLs of other users and tokens are not its business. An SSH failure or a `pvesh` error other than Proxmox's own "No such user" or "pool ... does not exist" stops the run; neither reads as a clean result.

`apply` creates a missing pool, role or user, removes storage from the pool, rewrites a role's privileges, re-enables the user, clears an expiry, turns privilege separation back on, removes an extra ACL, and adds a missing one. Proxmox refuses an ACL for a token that does not exist, so the token's ACLs are added after the token is created, in the same run. Each command is printed before it runs.

`apply` never removes a token. An extra token is reported by `check` and removed by hand (`pveum user token remove <user> <token>`) once you know what uses it.

## Creating or rotating the token

When the user has no token, `apply` creates it. One script runs as root on the dispatcher's node: it asks Proxmox for a new token, checks the answer is that token with a UUID secret, and writes it into the container through `pct exec`. The secret exists only in Proxmox's answer and the file. If the answer is wrong, the write fails or the script is interrupted, it removes the token again, because nothing could ever use it, and says what is left. It holds a lock on the node and refuses to run when the token already exists, so it never removes a token another run made.

To rotate, with new work [paused and no run going](../reference/secrets.md#replace-one-while-the-factory-works), because the old secret is dead the moment step 1 runs:

1. `ssh root@<dispatcher node> pveum user token remove <user> <token>` (`workers.access.user` and `.token`). Proxmox drops the token's ACLs with it.
2. `bun run access:apply` (creates the new token, writes its secret and grants its ACLs again; expect `token ... created; secret written to ...`)
3. `runuser -u dispatcher -- bun run access:prove` on the dispatcher (below). The dispatcher needs no restart: it reads the file again when Proxmox refuses the secret it has.

## Proving the scope

On the dispatcher, as its service user, with the token and nothing else:

```bash
runuser -u dispatcher -- bun run access:prove
```

It reads the token from `secret_file` (refusing a file that holds any other token's secret), takes the template build's lock (a build retires the template a clone reads), then:

- asks Proxmox for the token's own effective rights (`GET /access/permissions`) and requires exactly the configured ones: the four granted paths with their roles' privileges, plus the worker role on each pool VM, and nothing else;
- on each worker node, clones the newest template into the pool at a VMID from `proof_vmid_range` (named `af-access-proof-<node>`), re-tags it, sets its memory, starts it, waits for the guest agent, reads its OS info, runs a command, stops it and destroys it;
- requires a 403 for: reading the dispatcher container, reading each VM in `proof_outside`, cloning a template with no pool, and changing an ACL on the pool (re-granting its own pool role, which changes nothing if it were allowed).

Expected output ends `token scope proven: its rights are exactly the configured ones, VMs in the pool work, guests outside it and ACL changes are refused`, exit 0. Any step that fails, any extra or missing right, any call that is allowed, and any refusal that is not a 403 is a `DRIFT:` line and exit 1. A clone in the pool is destroyed whatever happens; one left by a proof that crashed is found by its name (`af-access-proof-`) and destroyed by the next proof, or by the next template build. A clone wrongly allowed outside the pool is destroyed at once; if that fails, the `DRIFT:` line names its VMID for removal as root, because no sweep can see it.

## Known failures

| Symptom                                           | Cause and fix                                                                                                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `could not read it (exit 1: ...No such file...)`  | The secret file is gone. Remove the token by hand and run `apply` to make a new one (the old secret cannot be read back).                      |
| `clone lifecycle failed: ... 403` on one node     | That node's disk storage is not covered: check `workers.storage` names storage present on every worker node, then `access:check`.              |
| `no template in pool ... to clone`                | No finished template on that node: build one (`vm-template.md`).                                                                               |
| `holds a different secret from ...`               | The token was replaced and the file not rewritten (or the reverse). Rotate it (above).                                                         |
| `proof_outside VM ... is not a qemu guest on ...` | The VM named in `workers.access.proof_outside` moved or is gone. Point it at a VM outside the pool that exists.                                |
| `another template build is running`               | A build holds the lock. Wait for it; the proof and the build never run together.                                                               |
| A refusal reported as `expected 403, got ... 500` | Proxmox failed rather than refused. Read the message; a node down or the cluster without quorum shows this way. It is never counted as a pass. |
