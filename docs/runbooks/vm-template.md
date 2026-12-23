# Worker VM template

The template every worker VM is cloned from (P2.1, architecture section 10): one per worker node, because `local-lvm` is node-local. All values come from `workers.template` in `config/factory.yaml` and from the target's `config/targets/<name>.yaml`. Templates are rebuilt weekly and on demand ("Scheduled rebuild" below).

## Two steps

| Step    | Runs where, as whom                                  | When                               | Needs                                                 |
| ------- | ---------------------------------------------------- | ---------------------------------- | ----------------------------------------------------- |
| `base`  | The operator's machine, root SSH to each worker node | Once per Debian image pin          | Root on the nodes                                     |
| `build` | The dispatcher host, as the `dispatcher` user        | Each rebuild (weekly or on demand) | The pool's API token and the forge bot token, no root |

The split exists so a rebuild never needs root anywhere. The Debian cloud image ships without the guest agent, and the API cannot install a package into a disk image, so `base` bakes the agent in once; everything else happens inside a running VM through guest-agent exec.

### base

```bash
bun run template:base            # every worker node; or name nodes: bun run template:base <node>
bun run template:base -- --force # rebuild the base, and download the image again if it fails its checksum
```

On each node it downloads the image named by `image.url` into `import.dir` (if absent) under a `.part` name, and checks it against `image.sha512` before it takes its real name; the check runs again on every run. An image that fails it stops the run, and `--force` downloads it again. It then copies the image, installs `qemu-guest-agent` in the copy through `qemu-nbd` and a chroot, and moves the result to `agent-factory-base-<image file>` with a `.recipe` file beside it. A base whose recipe file does not match the script's current recipe is rebuilt, so a change to how the base is made reaches every node on the next run. A trap unmounts everything and disconnects the nbd device on any exit. Expected last line per node: `base ready: ...` or `base exists: ...`.

To move to a new Debian image: change `image.url` and `image.sha512` (from the image directory's `SHA512SUMS`) in one PR, merge it, run `base`, deploy the dispatcher host (`dispatcher-host.md`), then `build`.

### build

For every node, start the service ("Scheduled rebuild" below). For one node, or to keep a failed build VM for inspection, as root on the dispatcher host:

```bash
cd /opt/agent-factory
runuser -u dispatcher -- /usr/local/bin/bun infra/proxmox/build-template.ts build <node>
runuser -u dispatcher -- /usr/local/bin/bun infra/proxmox/build-template.ts build --keep-failed <node>
```

Either way the build uses the deployed release: a merged change to `config/factory.yaml` or `bun-sha256.txt` counts only after a deploy (`dispatcher-host.md`).

The tokens are read from `/etc/agent-factory/secrets/proxmox-token` and `/etc/agent-factory/secrets/forge-agent-bot.token` (override with `AF_PROXMOX_TOKEN_FILE` and `AF_FORGE_TOKEN_FILE`). The API is reached on the first host in `api_hosts` that answers (any node serves the whole cluster), with TLS checked against `config/pve-root-ca.pem` (the cluster CA, a public certificate). An unknown flag or node name is an error. One build runs at a time, and the live proofs, the benchmark plays and the worker tools take the same `lock_file`. The dispatcher may ask for a rebuild while one of them has it, so a build waits for the lock: up to 60 minutes, saying in its log that it waits (it cannot tell who holds the lock) and every 10 minutes how long. While it waits it leaves its pid in `<lock_file>.waiting`, and the live proofs (the quick ones too) and the plays start nothing new while that names a live process, so the build gets the lock when the one proof that has it ends. The file goes however the wait ends; one a killed build left names a dead pid and holds nothing back. A wait that runs out fails the unit, which the rebuild alert reports. The unit takes the request file away as it starts, so a request made during the wait or the build starts another build afterwards, with the config of that moment.

What it does, per node and in parallel:

1. Reads the target's protected branch head through the forge API, then the toolchain pins at that one commit: Bun from `.tool-versions` (its checksum from `infra/dispatcher/bun-sha256.txt`), Playwright from the worker package, and the service images from the compose file.
2. Destroys any leftover build VM (tag `af-template-build`) from an earlier failed run, including one already converted.
3. Creates a bare VM in the pool with the first free VMID in `vmid_range`, tags it, then configures it: the base disk imported to `local-lvm` and grown to `build.disk_gb`, a cloud-init drive, one NIC on the `agents` VNet with `firewall=1`, the VM firewall on (`policy_in: DROP`, the `agent-egress` group, and above it the rules of `workers.network.build_allowlist`, which go before it becomes a template), and the guest agent enabled.
4. Starts it, waits for the guest agent, writes the forge token to `/run/af-build/` (tmpfs) and starts the provisioning script as a detached systemd unit (`af-provision`), so a guest-agent restart during the apt upgrade cannot kill it. The build polls the unit and rides out agent errors while it runs. The script's EXIT trap shreds the token and records the exit status in `/run/af-build/status`, whatever step fails. Log in the VM at `/var/log/agent-factory-build.log`.
5. Checks the token file is gone, reads `/etc/agent-factory/manifest.json`, and compares every measured version with what it was built to hold (below). Any mismatch fails the build.
6. Shuts it down and converts it to a template; only then does it rename it `af-template-<node>-<date>`, tag it `af-template` and `af-built-<epoch>`, and check its config marks it a template (the config, because the cluster listing takes its template flag from status data that lags).
7. Removes the node's older templates except the newest one, which stays as the rollback. One that is being cloned at that moment is kept until the next build. Workers that were made from a removed one go on: their disk is an LVM-thin snapshot, which keeps its data without the template (tried on pve2, 2026-12-17). A removal that fails is reported (the new template is ready either way) and is retried on the next build.

A failed build is destroyed (unless `--keep-failed`, which keeps the VM but still shreds the token in it) and the node's existing templates stay in place. A failed destroy is added to the error. A VM left tagged `af-template-build`, or one the build named and tagged `af-template` while its config says it is not a template, is destroyed at the start of the next build. A create whose answer is lost tags the VM, if it exists, so that sweep finds it. A build that is killed (the unit's 3 hour limit, `systemctl stop`, a reboot) destroys nothing: its VM stays until the next build of that node. Killed in the moment between creating a VM and tagging it, it leaves a nameless, untagged VM in the pool; remove that by hand. The command exits 0 only when every requested node succeeded.

## Changing the template

A change to the provisioning script is proven by a real build of its branch before the pull request, not by running its step on a clone of a finished template. A finished template already holds what later steps make (`/etc/agent-factory` is one), so a step can pass there and fail in a fresh build. Missed 2026-12-20: the browser step wrote into `/etc/agent-factory` before anything made it, passed on a clone, and failed on both nodes once merged.

To build a branch, copy its tree to the dispatcher host outside `/opt/agent-factory` and run the build from there for one node, as root on the host:

```bash
# from a checkout of the branch, on this machine:
git archive --format=tar HEAD | ssh root@pve1 "pct exec 200 -- bash -c 'rm -rf /var/lib/agent-factory/branch-build && mkdir -p /var/lib/agent-factory/branch-build && tar -x -C /var/lib/agent-factory/branch-build && chown -R dispatcher:dispatcher /var/lib/agent-factory/branch-build'"
# then as root on the dispatcher host (installed as a release is, with no scripts):
cd /var/lib/agent-factory/branch-build
runuser -u dispatcher -- /usr/local/bin/bun install --frozen-lockfile --production --ignore-scripts
runuser -u dispatcher -- /usr/local/bin/bun infra/proxmox/build-template.ts build --keep-failed <node>
```

A build that passes becomes that node's newest template, the previous one staying as the rollback, as the merge would do anyway. A failed one leaves its VM for inspection; read the whole of `/var/log/agent-factory-build.log` in it, since the error is often the last line, after the output of the command before it.

## Scheduled rebuild

`agent-factory-template-rebuild.timer` on the dispatcher host runs `build` for every worker node on Sundays at 04:00 in the nodes' time zone, from the deployed release. A rebuild missed while the host was down runs when it is back. A run that finds its node's template too old asks for one too: the dispatcher writes `workers.template.rebuild_file`, `agent-factory-template-rebuild.path` sees it and starts the same service, and the ticket waits for the new template. The same rebuild on demand, as root on the host:

```bash
systemctl start --no-block agent-factory-template-rebuild.service   # rebuild now
systemctl status agent-factory-template-rebuild.service             # how the last one ended
journalctl -u agent-factory-template-rebuild.service -I -g '(?i)failed'   # why the last one failed
journalctl -u agent-factory-template-rebuild.service -I             # all the last one did
systemctl list-timers agent-factory-template-rebuild.timer          # when the next one is due
```

A rebuild that fails on any node leaves the unit `failed`, with a `FAILED:` line per node in the journal (or systemd's `Failed with result 'timeout'` when it was cut off), and that node keeps the template it had; a node that succeeded has its new one. Nothing retries a failed rebuild before the next Sunday: start the unit again, which rebuilds every node. A reboot during a rebuild is not retried either, and it clears the unit's `failed` state, so the templates themselves are the record: each one's name ends in the date it was built. Until alerts reach the chat channel (build-spec P6.5), the journal and the unit's state are the only report.

## What the template holds

| Item                                                          | Where                                                         | Pinned by                                                                                                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Debian 13, `qemu-guest-agent`                                 | the base image                                                | `image.url`, `image.sha512`                                                                                                                                                                                         |
| git, jq, build tools, Node.js (the codex launcher runs on it) | apt                                                           | Debian repos at build time                                                                                                                                                                                          |
| Docker CE and compose                                         | apt (Docker's repo key checked by fingerprint)                | Docker repo at build time                                                                                                                                                                                           |
| Bun                                                           | `/usr/local/bin/bun`                                          | target `.tool-versions`, checksum file                                                                                                                                                                              |
| uv                                                            | `/usr/local/bin/uv`                                           | `tools.uv` (version and SHA-256)                                                                                                                                                                                    |
| claude-code, codex, opencode                                  | `/opt/bun/bin`, root-owned                                    | `tools.claude_code`, `tools.codex`, `tools.opencode`                                                                                                                                                                |
| graphify and `graphify-mcp`                                   | `/usr/local/bin`, root-owned                                  | `tools.graphify`                                                                                                                                                                                                    |
| `oxc-parser`, for this repo's part of the code graph          | `/opt/bun`, root-owned                                        | `tools.oxc_parser`, the same version that `packages/code-graph` has                                                                                                                                                 |
| Playwright Chromium and its system libraries                  | `/opt/ms-playwright`                                          | the target's Playwright pin                                                                                                                                                                                         |
| Bare mirror of the target                                     | `/srv/agent-factory/mirrors/<repo>.git`, root-owned, readable | the branch head at build time                                                                                                                                                                                       |
| The target's package cache                                    | `/home/worker/.bun/install/cache`                             | the target's lockfile at that commit                                                                                                                                                                                |
| The target's service images                                   | Docker's image store                                          | the target's compose file                                                                                                                                                                                           |
| No other login user                                           | `/etc/passwd`, `/etc/cloud/cloud.cfg.d/99-agent-factory.cfg`  | the image's `debian` user and its sudoers file are removed; cloud-init's default user is redefined as `worker` (locked, no sudo), so the `users: [default]` that Proxmox always writes recreates nothing on a clone |

Tools are root-owned so an agent cannot replace them. `worker` is in no group but its own, and the build fails if it is: whoever may use Docker is root in the VM, and could undo what the dispatcher takes from the agent (architecture section 4, step 6b). The dispatcher starts the target's services instead. The boundary for everything outside is still the VM and its network (worker-network.md). SSH is disabled: the dispatcher reaches a worker only through the guest agent.

The guest agent is how the dispatcher hears every command end. On 2026-12-20 three runs of one ticket lost finished work: each VM peaked at 15 to 16 GB, and the guest agent then knew nothing of its command, as one started anew would. Either the kernel killed it, or it killed a command the guest agent ran and systemd's default `OOMPolicy=stop` stopped the guest agent's whole service with it; which of the two was not seen. A drop-in in `/etc/systemd/system/qemu-guest-agent.service.d/` closes both: `OOMScoreAdjust=-1000` (the kernel never picks the guest agent) and `OOMPolicy=continue` (a command of its being killed leaves it running). The score would pass to every command the guest agent starts, so `workerRun` runs each one under `choom -n 0`: the kernel can still kill a memory hog there, and that command ends with its own failure.

A worker also has the room a laptop has. A Mac compresses memory and swaps, so a test that runs away slows it down; a worker had neither, and on 2026-12-20 an agent copied the repo into `/tmp`, which Debian 13 keeps in memory, until the kernel killed what ran. So the template has a 16 GiB swap file on its disk, made at build time but not turned on until a clone boots (what the build paged out, its tokens among it, would stay in the image), and `/tmp` is on the disk (`tmp.mount` masked). The disk is 64 GB to hold both. Every run checks what its worker booted with, its swap and the filesystem `/tmp` is on, not only the manifest; a worker without them asks for a new template, also on a branch whose pins differ from the protected branch's. Each agent call runs with `OOMPolicy=continue`, so a test the kernel kills ends as a failed command the agent sees, not as its whole session. A call or command that ends by SIGKILL is the worker's doing when the kernel's kill count rose since it was last read, or when the count cannot be read (only the kernel sends SIGKILL there, and the run says it could not tell); a call that ran out of its time never is. Before a worker is destroyed, what its kernel said of any kill for memory is logged with the run, also for a run out of its time, since the VM takes the only record with it; what cannot be read is logged as such, and while the dispatcher stops the read is skipped with a line that says so.

A worker has a real browser an agent drives, as a person does on a laptop. Interceptor (pinned in `workers.template.tools.interceptor` by repo and commit) is built from source into `/opt/interceptor`, with its CLI as `interceptor` and its native-messaging host registered for Chrome. `af-browser start`, run as any user, starts Playwright's Chrome for Testing (which still loads an unpacked extension) with Interceptor's extension, on an Xvfb screen of its own, with a profile in that user's home, as one process group it records; it returns once interceptor lists the browser and answers through it, and fails at once with the browser's log when it ends. `af-browser stop` ends that group and the daemon the CLI may have started by itself (by its process name), and fails if any of it outlives the stop. The build proves it before the template is kept: no secret of the build may be on disk when Interceptor's code is built, a page served on the VM with a word only it has is opened and read, a pixel screenshot of it is a real JPEG or PNG of more than 2 KB, and after the stop no worker process is left. The manifest records the full commit Interceptor was built from (`tools.interceptor`), and a template from another commit is drift. Before it, a worker had no browser, and work that has the target's guide captures retaken waited on a person (2026-12-20).

Before the disk becomes a template it is sealed: apt caches cleared, `cloud-init clean`, the machine id emptied and the SSH host keys removed, so every clone gets its own identity.

## The manifest

`/etc/agent-factory/manifest.json` records what was measured by running each tool, not what config asked for, so an install that silently failed shows up. `schema: 1`, the node, base image, OS (with the guest agent's `OOMScoreAdjust` and `OOMPolicy` as systemd has them, `guest_agent_oom` and `guest_agent_oom_policy`; the swap it has in bytes, `swap_bytes`, and whether `tmp.mount` is masked, `tmp_mount`), `tools` (bun, node, git, docker, compose, claude-code, codex, opencode, uv, graphify, graphify-mcp as its MCP package version, oxc-parser once it has parsed a line, chromium as the installed browser directory), `target` (repo, commit, mirror path, and the Playwright pin it was built for, which is declared: no version can be measured that does not echo the pin) and `images`. The build refuses a template whose manifest differs from its pins; `worker:prove` compares it with the target's pins again on a live worker, and so will every run before its agent starts, once runs exist (build P3).

### A run failed with "does not match the target's toolchain"

The target moved a pin, or `workers.template.tools` in `config/factory.yaml` changed, after the template was built. The message names the node and everything that differs, for example `bun is "1.4.5", want 1.4.6`. If it was `tools`, deploy the merged change first (`dispatcher-host.md`); a new agent CLI also needs new recordings (`agent-recordings.md`). Then rebuild on that node with `build` (above). If it wants a Bun version with no line in `infra/dispatcher/bun-sha256.txt`, the build says so; add the checksum, merge and deploy first. `runuser -u dispatcher -- bun run worker:prove` then shows the new template matches. "Has a manifest this version cannot read" has the same cause and the same fix: the template was built by another version of the build script.

Images are compared by tag: new content under the same tag is not seen as drift and arrives with the next rebuild.

## Rights the build uses

The token `agent-factory@pve!dispatcher` (and its user) hold:

- `AgentFactoryWorker` on `/pool/agent-factory`: create, configure (including the cloud-init drive, `VM.Config.CDROM`), power, template and destroy VMs in the pool, guest-agent exec and file write.
- `AgentFactoryStorage` (`Datastore.AllocateSpace`, `Datastore.Audit`) on `/storage/local-lvm`, for the VM disks.
- `AgentFactoryImportRead` (`Datastore.Audit`) on `/storage/local`, so `import-from` can read the base image. The `local` storage carries the `import` content type for this.
- `AgentFactorySDN` (`SDN.Use`) on `/sdn/zones/agents`, to attach a NIC to the VNet.

Proxmox checks most create options against `/vms/<id>`, which a VM not yet in the pool does not inherit. So the build creates a bare VM with only an id and the pool, then configures it once it is a pool member. A rights error names the path and the privilege, for example `403 Permission check failed (/vms/9100, VM.Config.CDROM)`.

The forge bot (`agent-bot`) has read access to the target repo, which the clone and the pin reads need.

## The forge's copy of Bun and uv

GitHub's release downloads have failed builds and the host's setup, so the forge keeps a copy of the pinned Bun and uv in its generic package registry (`<forge>/api/packages/acme/generic/<name>/<version>/<file>`), read and written with ci-bot's `write:package` token in `forge-packages.token` ([secrets](../reference/secrets.md)).

- **A template build** puts any pinned file the forge lacks there first, from GitHub, once its sha256 matches the pin. The build VM downloads from the forge with that token on tmpfs, shredded before the disk becomes a template, and takes a file from GitHub only when the forge does not give the pinned one. Each node logs where each tool came from (`tool from bun forge`).
- **`setup.sh`** reads the host's Bun from the forge the same way, and puts it there when the forge lacked it.
- **The sha256 check is the same** wherever a file comes from.

Each writer leaves what went wrong in a status file: the template build in `/var/lib/agent-factory/tool-mirror/`, as `template-stock.json` for its stocking and `template-<node>.json` for each node it built (so building one node leaves the others' standing), and `setup.sh` in `/var/lib/agent-factory-deploy/tool-mirror.json`. The alerts tell each problem as `the forge's copy of Bun and uv: <file>: ...`. What each one means:

| Alert says                                                       | What to do                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `refused the package token (401)` or `(403)`                     | The token is revoked or lacks `write:package`: make a new one for the CI account and put it in place ([secrets](../reference/secrets.md))                                                                          |
| `... has sha256 ..., not the pinned ...`                         | The forge holds another file under that version, and Forgejo never replaces a stored file: delete that package version on the forge (Packages, then the version, then Delete); the next build stores the right one |
| `there is no package token` or `the package token file is empty` | Put the token in place                                                                                                                                                                                             |
| `<node>: bun came from GitHub: the forge did not give ...`       | The build VM could not reach the forge's package registry, or the forge failed then. Look at the node's `tool from` lines and the worker firewall's allowlist                                                      |
| `its status file cannot be read`                                 | The status file is damaged: the next build or deploy writes it again                                                                                                                                               |

A clean build or deploy writes its file with no problems, and the alert is over. A file not written for 15 days (two weekly rebuilds) is told too, as `its status was last written N days ago`: its writer has stopped, so look at the rebuild timer or the deploys. A status that cannot be written fails the rebuild, so the rebuild alert tells it.

## Known failures

| Symptom                                                          | Cause and fix                                                                                  |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `forge GET /branches/main: 404`                                  | The bot cannot see the target repo: grant `agent-bot` read on it.                              |
| `403 Permission check failed (/vms/<id>, <privilege>)`           | The worker role lacks that privilege: add it to `AgentFactoryWorker`.                          |
| `provisioning exited N` with the log's last lines                | Read the lines; rerun with `--keep-failed` and inspect the VM through `qm guest exec` as root. |
| `manifest does not match the pins`                               | An install did not produce the pinned version; the listed tool says which.                     |
| `another template build is running`                              | A build or a `worker:prove` holds `lock_file`. Wait for it to end.                             |
| `image ... fails its checksum; rerun with --force`               | The image on the node is corrupt or replaced: `base --force` downloads it again.               |
| `template N is ready, but removing older templates failed`       | The new template is in use; the next build retries the removal.                                |
| `guest agent on <node>/<vmid> not up after`                      | The base has no guest agent (rerun `base --force`) or the VM did not boot (check its console). |
| `base` first run fails on a node where `import` was just enabled | Proxmox creates the import directory later; the script now creates it itself.                  |
