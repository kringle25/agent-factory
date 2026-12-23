/** A Proxmox that keeps what a template build makes there, for the tests of the build. */

import { type PveClient, PveError } from "../proxmox/api";
import {
  MANIFEST_FILE,
  PACKAGES_HEADER_FILE,
  PACKAGES_TOKEN_FILE,
  STATUS_FILE,
  TOKEN_FILE,
  TOOL_SOURCES_FILE,
} from "../proxmox/template-plan";

const SECRETS = [TOKEN_FILE, PACKAGES_TOKEN_FILE, PACKAGES_HEADER_FILE];

import { answered, decoded, sent, written } from "./guest-text";

export const NODE = "pve1";

export interface Vm {
  node: string;
  pool: string;
  tags: string;
  name: string;
  template: number;
  status: string;
  /** What the build sized it with, once it has. */
  cores?: number;
}

export interface BuilderOpts {
  /** The one node it has; NODE unless given. */
  node?: string;
  /** Exit status the provisioning unit records; undefined = it never writes one. */
  provisionExit?: number | undefined;
  /** The unit's state after it ran. */
  unitState?: string;
  /** The manifest the guest holds. */
  manifest?: unknown;
  /** Called on every request; return an error to fail it. */
  fail?: (method: string, path: string, body?: Record<string, unknown>) => Error | undefined;
  /** Task exit status by task type (create, config, resize, template, ...). */
  taskExit?: Record<string, string>;
  /** VMIDs a clone is running from. */
  cloning?: number[];
  /** VMIDs whose /cluster/resources entry reads template 0 (stale RRD data), as after a node reboot. */
  rrdStale?: number[];
  /** The guest's shred of the token fails. */
  shredFails?: boolean;
  /** What the script says each tool came from; both from the forge unless given. */
  toolSources?: string;
}

/** A Proxmox that keeps state and answers in the real API's shapes (data unwrapped). */
export class BuilderPve implements PveClient {
  vms = new Map<number, Vm>();
  files = new Map<string, string>();
  /** The VM's firewall, top to bottom, and what it was while the build ran in it. */
  rules: Record<string, unknown>[] = [];
  rulesAtStart: Record<string, unknown>[] = [];
  calls: string[] = [];
  private tasks = new Map<string, string>();
  private execs = new Map<number, { exitcode: number; out: string }>();
  private pid = 0;
  private clock = 0;
  private readonly node: string;
  constructor(private opts: BuilderOpts = {}) {
    this.node = opts.node ?? NODE;
  }

  now() {
    return this.clock;
  }
  async sleep(ms: number) {
    this.clock += ms;
  }

  private task(type: string, vmid: number | string, node = this.node): string {
    const upid = `UPID:${node}:0000:0000:${(this.tasks.size + 1).toString(16)}:${type}:${vmid}:af@pve!t:`;
    this.tasks.set(upid, this.opts.taskExit?.[type] ?? "OK");
    return upid;
  }

  private vm(path: string): [number, Vm] {
    const id = Number(path.split("/")[4]);
    const vm = this.vms.get(id);
    if (!vm)
      throw new PveError(
        500,
        `Configuration file 'nodes/${this.node}/qemu-server/${id}.conf' does not exist`,
      );
    return [id, vm];
  }

  private guest(cmd: string[]): { exitcode: number; out: string } {
    const [c, ...a] = cmd;
    if (c === "install" || c === "shred") {
      if (c === "shred") this.files.delete(a[1] as string);
      return { exitcode: 0, out: "" };
    }
    if (c === "sh" && String(a[1]).includes("shred")) {
      // Only what the command names, as the shell would; a failed shred is echoed.
      const named = SECRETS.filter((f) => String(a[1]).includes(f));
      if (this.opts.shredFails)
        return { exitcode: 0, out: named.filter((f) => this.files.has(f)).join("\n") };
      for (const f of named) this.files.delete(f);
      return { exitcode: 0, out: "" };
    }
    if (c === "systemd-run") {
      // The script: shreds the token (a failing run before the trap leaves
      // it), writes the manifest, records its status.
      if (this.opts.provisionExit === 0) for (const f of SECRETS) this.files.delete(f);
      this.files.set(TOOL_SOURCES_FILE, this.opts.toolSources ?? "bun forge\nuv forge\n");
      if (this.opts.manifest !== undefined)
        this.files.set(MANIFEST_FILE, JSON.stringify(this.opts.manifest));
      if (this.opts.provisionExit !== undefined)
        this.files.set(STATUS_FILE, `${this.opts.provisionExit}\n`);
      return { exitcode: 0, out: "" };
    }
    if (c === "cat") {
      const f = this.files.get(a[0] as string);
      return f === undefined ? { exitcode: 1, out: "" } : { exitcode: 0, out: f };
    }
    if (c === "systemctl") return { exitcode: 3, out: `${this.opts.unitState ?? "inactive"}\n` };
    if (c === "test") return { exitcode: this.files.has(a[2] as string) ? 1 : 0, out: "" };
    if (c === "tail") return { exitcode: 0, out: "E: the log tail\n" };
    throw new Error(`fake guest: unexpected command ${cmd.join(" ")}`);
  }

  private handle(method: string, path: string, q?: Record<string, unknown>): unknown {
    const injected = this.opts.fail?.(method, path, q);
    if (injected) throw injected;
    if (method === "GET" && path === "/cluster/resources")
      return [...this.vms].map(([vmid, v]) => ({
        vmid,
        ...v,
        // Like Proxmox: the flag comes from RRD status data, not the config.
        template: this.opts.rrdStale?.includes(vmid) ? 0 : v.template,
      }));
    if (method === "GET" && path === "/cluster/nextid") {
      if (this.vms.has(Number(q?.vmid))) throw new PveError(400, `VM ${q?.vmid} already exists`);
      return q?.vmid;
    }
    if (method === "GET" && path === "/cluster/tasks")
      return (this.opts.cloning ?? []).map((id) => ({ type: "qmclone", id: String(id) }));
    let m = path.match(/^\/nodes\/([^/]+)\/tasks\/([^/]+)\/status$/);
    if (m) {
      const exit = this.tasks.get(decodeURIComponent(m[2] as string));
      if (exit === undefined) throw new PveError(500, "no such task");
      return { status: "stopped", exitstatus: exit };
    }
    if (method === "POST" && path === `/nodes/${this.node}/qemu`) {
      const vmid = Number(q?.vmid);
      if (this.vms.has(vmid)) throw new PveError(500, `unable to create VM ${vmid} - file exists`);
      this.vms.set(vmid, {
        node: this.node,
        pool: String(q?.pool),
        tags: "",
        name: `VM ${vmid}`,
        template: 0,
        status: "stopped",
      });
      return this.task("qmcreate", vmid);
    }
    m = path.match(/^\/nodes\/[^/]+\/qemu\/\d+(\/.*)?$/);
    if (!m) throw new Error(`fake: unexpected ${method} ${path}`);
    const rest = m[1] ?? "";
    if (method === "DELETE" && rest === "") {
      const [id] = this.vm(path);
      this.vms.delete(id);
      return this.task("qmdestroy", id);
    }
    const [id, vm] = this.vm(path);
    const at = /^\/firewall\/rules\/(\d+)$/.exec(rest);
    if (method === "DELETE" && at) {
      this.rules.splice(Number(at[1]), 1);
      return null;
    }
    switch (`${method} ${rest}`) {
      case "PUT /config":
        if (q?.name) vm.name = String(q.name);
        if (q?.tags !== undefined) vm.tags = String(q.tags);
        return null;
      case "POST /config":
        if (q?.cores) vm.cores = Number(q.cores);
        return this.task("config", id);
      case "PUT /resize":
        return this.task("resize", id);
      case "PUT /firewall/options":
        return null;
      case "POST /firewall/rules":
        // As Proxmox does: on top, whatever `pos` says.
        this.rules.unshift({ ...q });
        return null;
      case "GET /firewall/rules":
        return this.rules.map((r, pos) => ({ ...r, pos }));
      case "POST /status/start":
        this.rulesAtStart = [...this.rules];
        vm.status = "running";
        return this.task("qmstart", id);
      case "POST /status/stop":
      case "POST /status/shutdown":
        vm.status = "stopped";
        return this.task("qmstop", id);
      case "POST /template":
        if ((this.opts.taskExit?.template ?? "OK") === "OK") vm.template = 1;
        return this.task("template", id);
      case "GET /config":
        // Proxmox omits template when it is 0.
        return vm.template ? { template: 1, name: vm.name } : { name: vm.name };
      case "GET /status/current":
        return { status: vm.status, template: vm.template || undefined };
      case "POST /agent/ping":
        return {};
      case "POST /agent/file-write":
        this.files.set(String(q?.file), written(q));
        return null;
      case "POST /agent/exec": {
        this.pid++;
        this.execs.set(this.pid, this.guest(decoded(sent(q?.command as string[]))));
        return { pid: this.pid };
      }
      case "GET /agent/exec-status": {
        const r = this.execs.get(Number(q?.pid));
        if (!r) throw new PveError(500, "unknown pid");
        return { exited: 1, exitcode: r.exitcode, "out-data": answered(r.out) };
      }
    }
    throw new Error(`fake: unexpected ${method} ${path}`);
  }

  private async call<T>(method: string, path: string, q?: Record<string, unknown>): Promise<T> {
    this.calls.push(`${method} ${path}${q?.tags !== undefined ? ` tags=${q.tags}` : ""}`);
    return this.handle(method, path, q) as T;
  }
  get<T>(path: string, params?: Record<string, string | number>) {
    return this.call<T>("GET", path, params);
  }
  post<T>(path: string, body?: Record<string, unknown>) {
    return this.call<T>("POST", path, body);
  }
  put<T>(path: string, body?: Record<string, unknown>) {
    return this.call<T>("PUT", path, body);
  }
  del<T>(path: string, params?: Record<string, string | number>) {
    return this.call<T>("DELETE", path, params);
  }
}
