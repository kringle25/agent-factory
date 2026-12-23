/** A Proxmox cluster as the pool's token sees it, for the tests of what that token may do. */
import { readFileSync } from "node:fs";
import { type AccessConfig, parseAccessConfig, ROLES } from "../proxmox/access-plan";
import { type PveClient, PveError } from "../proxmox/api";
import { parseWorkersConfig } from "../proxmox/network-plan";

const ROOT = new URL("../../../../", import.meta.url);
const factory = Bun.YAML.parse(readFileSync(new URL("config/factory.yaml", ROOT), "utf8")) as {
  workers: { access: unknown };
};
export const CFG: AccessConfig = parseAccessConfig(
  factory.workers.access,
  parseWorkersConfig(factory.workers),
);
export const POOL = CFG.pool;

export interface Vm {
  node: string;
  pool?: string | undefined;
  template: number;
  name: string;
  tags: string;
  status: "stopped" | "running";
}

type Leak = "lxc" | "outsideVm" | "clone" | "acl" | "nodeRights";

/**
 * A cluster as the pool-scoped token sees it: VMs in the pool answer, and
 * anything else is refused with 403, unless a leak is switched on.
 */
export class TokenCluster implements PveClient {
  vms = new Map<number, Vm>();
  calls: string[] = [];
  constructor(
    readonly opts: {
      leaks?: Leak[];
      startFails?: boolean;
      refuseWith?: number;
      osinfo?: unknown;
      /** Exit status of the clone made outside the pool. */
      strayExit?: string;
    } = {},
  ) {
    for (const [vmid, node] of [
      [9103, "pve1"],
      [9104, "pve2"],
    ] as const)
      this.vms.set(vmid, {
        node,
        pool: POOL,
        template: 1,
        name: `af-template-${node}`,
        tags: "af-template;af-built-1",
        status: "stopped",
      });
    this.vms.set(150, {
      node: "pve3",
      template: 0,
      name: "someone-else",
      tags: "",
      status: "running",
    });
  }
  private leaks(l: Leak) {
    return this.opts.leaks?.includes(l) ?? false;
  }
  private deny(what: string): never {
    throw new PveError(this.opts.refuseWith ?? 403, `Permission check failed (${what})`);
  }
  private vm(id: number): Vm {
    const v = this.vms.get(id);
    // Proxmox checks /vms/<id> before looking the VM up: a VMID outside the
    // pool, existing or not, is a 403 for this token.
    if (v?.pool !== POOL && !this.leaks("outsideVm")) this.deny(`/vms/${id}, VM.Audit`);
    if (!v)
      throw new PveError(500, `Configuration file 'nodes/x/qemu-server/${id}.conf' does not exist`);
    return v;
  }

  async get<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    this.calls.push(`GET ${path}`);
    if (path === "/access/permissions") {
      const worker = Object.fromEntries((ROLES.AgentFactoryWorker ?? []).map((p) => [p, 1]));
      const perms: Record<string, Record<string, number>> = {
        [`/pool/${POOL}`]: worker,
        "/storage/local-lvm": { "Datastore.AllocateSpace": 1, "Datastore.Audit": 1 },
        "/storage/local": { "Datastore.Audit": 1 },
        "/sdn/zones/agents": { "SDN.Use": 1 },
      };
      for (const [vmid, v] of this.vms) if (v.pool === POOL) perms[`/vms/${vmid}`] = worker;
      if (this.leaks("nodeRights")) perms["/nodes/pve1"] = { "Sys.Console": 1 };
      return perms as T;
    }
    if (path === "/cluster/resources")
      return [...this.vms.entries()]
        .filter(([, v]) => v.pool === POOL)
        .map(([vmid, v]) => ({ vmid, ...v })) as T;
    if (path === `/pools/${POOL}`)
      return {
        members: [...this.vms.entries()]
          .filter(([, v]) => v.pool === POOL)
          .map(([vmid]) => ({ vmid })),
      } as T;
    if (path === "/cluster/nextid") {
      if (this.vms.has(Number(params?.vmid))) throw new PveError(400, "VM already exists");
      return params?.vmid as T;
    }
    if (/^\/nodes\/\w+\/tasks\//.test(path)) {
      const stray = path.includes(encodeURIComponent(":stray:"));
      return { status: "stopped", exitstatus: (stray && this.opts.strayExit) || "OK" } as T;
    }
    if (/^\/nodes\/\w+\/lxc\//.test(path)) {
      if (this.leaks("lxc")) return { status: "running" } as T;
      this.deny("/vms/130, VM.Audit");
    }
    let m =
      /^\/nodes\/\w+\/qemu\/(\d+)\/(config|status\/current|agent\/get-osinfo|agent\/exec-status)$/.exec(
        path,
      );
    if (m) {
      const v = this.vm(Number(m[1]));
      if (m[2] === "config") return { template: v.template, tags: v.tags } as T;
      if (m[2] === "status/current") return { status: v.status, template: v.template } as T;
      if (m[2] === "agent/get-osinfo")
        return (this.opts.osinfo ?? { result: { id: "debian" } }) as T;
      return { exited: 1, exitcode: 0 } as T;
    }
    m = null;
    throw new Error(`fake: unexpected GET ${path}`);
  }
  async post<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    this.calls.push(`POST ${path}`);
    const m =
      /^\/nodes\/(\w+)\/qemu\/(\d+)\/(clone|status\/start|status\/stop|agent\/ping|agent\/exec)$/.exec(
        path,
      );
    if (!m) throw new Error(`fake: unexpected POST ${path}`);
    const node = m[1] as string;
    const v = this.vm(Number(m[2]));
    if (m[3] === "clone") {
      if (body?.pool !== POOL && !this.leaks("clone")) this.deny("/vms/<new>, VM.Allocate");
      this.vms.set(Number(body?.newid), {
        node,
        pool: body?.pool as string | undefined,
        template: 0,
        name: String(body?.name),
        tags: v.tags, // a clone keeps its template's tags
        status: "stopped",
      });
      if (body?.pool !== POOL) return `UPID:${node}:0000:stray:` as T;
    } else if (m[3] === "status/start") {
      if (this.opts.startFails) throw new PveError(500, "start failed: out of memory");
      v.status = "running";
    } else if (m[3] === "status/stop") v.status = "stopped";
    else if (m[3] === "agent/ping" && v.status !== "running")
      throw new PveError(500, "QEMU guest agent is not running");
    else if (m[3] === "agent/exec") return { pid: 1 } as T;
    return `UPID:${node}:0000:${m[3]}:` as T;
  }
  async put<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    this.calls.push(`PUT ${path}`);
    if (path === "/access/acl") {
      if (this.leaks("acl")) return null as T;
      this.deny("/access, Permissions.Modify");
    }
    const m = /^\/nodes\/\w+\/qemu\/(\d+)\/config$/.exec(path);
    if (!m) throw new Error(`fake: unexpected PUT ${path}`);
    const v = this.vm(Number(m[1]));
    if (typeof body?.tags === "string") v.tags = body.tags;
    return null as T;
  }
  async del<T>(path: string): Promise<T> {
    this.calls.push(`DELETE ${path}`);
    const m = /^\/nodes\/(\w+)\/qemu\/(\d+)$/.exec(path);
    if (!m) throw new Error(`fake: unexpected DELETE ${path}`);
    this.vm(Number(m[2]));
    this.vms.delete(Number(m[2]));
    return `UPID:${m[1]}:0000:destroy:` as T;
  }
  async sleep() {}
  now() {
    return 0;
  }
}
