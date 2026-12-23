/** A cluster whose workers are folders on this machine, where their commands run for real. */
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_FILE } from "../proxmox/template-plan";
import { FakeCluster, MANIFEST } from "./fake-cluster";
import { HostGuest, type Play } from "./host-guest";
import { workerPrints } from "./target";

/** What only a real worker has: a disk in memory, and processes of a user of its own. */
const PLAYED = {
  stat: `[ "$1 $2 $3" = "-f -c %T" ] && { echo tmpfs; exit; }
exec /usr/bin/stat "$@"`,
  pkill: "exit 1",
  // The committer's PATH is the worker's, which lacks a folder that macOS keeps tools in.
  env: `args=()
for a in "$@"; do case $a in PATH=*) a="$a:/sbin" ;; esac; args+=("$a"); done
exec /usr/bin/env "\${args[@]}"`,
};

export class WorkingCluster extends FakeCluster {
  /** Each worker there has been, the last one of a VMID. */
  readonly guests = new Map<number, HostGuest>();

  constructor(
    private readonly root: string,
    /** The clone of the target that the templates have, and the commit it was made at. */
    private readonly target: { commit: string; mirror: string },
    private readonly play: (guest: HostGuest) => Play,
  ) {
    super();
  }

  private make(vmid: number): void {
    const root = join(this.root, `vm-${vmid}`);
    mkdirSync(root);
    const guest: HostGuest = new HostGuest(root, (call) => this.play(guest)(call));
    for (const [name, script] of Object.entries(PLAYED)) {
      writeFileSync(join(root, "bin", name), `#!/bin/bash\n${script}\n`);
      chmodSync(join(root, "bin", name), 0o755);
    }
    // Of its own: what is done to it there is nothing to the next one.
    const mirror = join(root, "template.git");
    cpSync(this.target.mirror, mirror, { recursive: true });
    const target = { ...MANIFEST.target, commit: this.target.commit, mirror };
    guest.write(MANIFEST_FILE, JSON.stringify({ ...MANIFEST, target }));
    const prints = workerPrints(guest);
    guest.prints = (c) => (c.startsWith("cloud-init ") ? "" : prints(c));
    this.guests.set(vmid, guest);
  }
  /** The worker a path is about, if it is one of the calls to its guest agent. */
  private guestOf(path: string): HostGuest | undefined {
    const vmid = /\/qemu\/(\d+)\/agent\/(?:exec|exec-status|file-write)$/.exec(path)?.[1];
    return vmid && this.vms.has(Number(vmid)) ? this.guests.get(Number(vmid)) : undefined;
  }

  override async get<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    const guest = this.guestOf(path);
    return guest ? guest.get(path, params) : super.get(path, params);
  }
  override async post<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    const guest = this.guestOf(path);
    if (guest) return guest.post(path, body);
    const is = await super.post<T>(path, body);
    if (path.endsWith("/clone")) this.make(Number(body?.newid));
    return is;
  }
  override async del<T>(path: string): Promise<T> {
    const is = await super.del<T>(path);
    const vmid = Number(/\d+$/.exec(path)?.[0]);
    await this.guests.get(vmid)?.sleep(0);
    rmSync(join(this.root, `vm-${vmid}`), { recursive: true, force: true });
    return is;
  }
  override async sleep(ms: number): Promise<void> {
    this.clock += ms;
    for (const [vmid, guest] of this.guests) if (this.vms.has(vmid)) await guest.sleep(ms);
  }
}
