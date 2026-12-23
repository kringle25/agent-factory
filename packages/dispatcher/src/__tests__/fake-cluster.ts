/** A Proxmox cluster as the pool's token sees it, for the tests of what runs on it. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type PveClient, PveError } from "../proxmox/api";
import { parseWorkersConfig } from "../proxmox/network-plan";
import { GUEST_LISTEN, GUEST_REACH } from "../proxmox/reach";
import { MANIFEST_FILE, type ToolchainWant } from "../proxmox/template-plan";
import {
  AUTH_FILE,
  GUEST_CHECK,
  GUEST_CREDENTIAL,
  GUEST_PUBLIC_TLS,
  GUEST_UPLOAD,
} from "../proxmox/worker-proof";
import {
  newStarts,
  parseRunConfig,
  type StartOptions,
  WORKER_NAME_PREFIX,
} from "../proxmox/workers";
import { answered, decoded, sent, written } from "./guest-text";

const ROOT = new URL("../../../../", import.meta.url);
export const factory = Bun.YAML.parse(
  readFileSync(new URL("config/factory.yaml", ROOT), "utf8"),
) as {
  workers: { run: Record<string, unknown> };
  dispatcher: { upload: unknown; hostname: string; address: string };
};
export const workers = parseWorkersConfig(factory.workers);
export const CERT = "-----BEGIN CERTIFICATE-----\nMA==\n-----END CERTIFICATE-----\n";
export const WANT: ToolchainWant = {
  repo: "o/target",
  pins: { bun: "1.4.5", playwright: "1.65.0", images: ["postgres:18-alpine"] },
  tools: {
    claudeCode: "2.1.346",
    codex: "0.130.0",
    opencode: "1.19.6",
    graphify: "0.9.96",
    oxcParser: "0.162.0",
    interceptor: {
      repo: "https://example.com/interceptor",
      commit: "0ce4254a4903844df65dfe38acbc6b437dc1f0db",
    },
    uv: { version: "0.13.14", sha256: "a".repeat(64) },
  },
};
/** What a template that matches WANT says about itself. */
export const MANIFEST = {
  schema: 1,
  os: {
    guest_agent_oom: "-1000",
    guest_agent_oom_policy: "continue",
    swap_bytes: String(16 * 2 ** 30),
    tmp_mount: "masked",
  },
  tools: {
    ...{
      bun: "1.4.5",
      node: "20",
      git: "2",
      choom: "2.41",
      docker: "29",
      compose: "2",
      chromium: "c",
    },
    ...{ "claude-code": "2.1.346", codex: "0.130.0", opencode: "1.19.6", uv: "0.13.14" },
    ...{
      graphify: "0.9.96",
      "graphify-mcp": "1",
      "oxc-parser": "0.162.0",
      interceptor: "0ce4254a4903844df65dfe38acbc6b437dc1f0db",
    },
  },
  target: { repo: "o/target", commit: "f".repeat(40), playwright_pin: "1.65.0" },
  images: ["postgres:18-alpine"],
};
export const TEMPLATES = { start: 9100, end: 9199 };
export const CFG = parseRunConfig(factory.workers.run, workers.nodes, TEMPLATES);
export const POOL = workers.pool;
export const NOW = Date.parse("2026-12-12T12:00:00Z");
export const GB = 2 ** 30;

/** The firewall answers Proxmox 9.3 gave for template 9103 on 2026-12-11. */
export const OPTIONS = { digest: "b5b4b38b", enable: 1, policy_in: "DROP" };
export const GROUP_RULE = {
  action: "agent-egress",
  digest: "b6f6f68a",
  enable: 1,
  pos: 0,
  type: "group",
};

export interface Vm {
  node: string;
  pool?: string | undefined;
  template: number;
  name: string;
  tags: string;
  status: "stopped" | "running";
  maxmem: number;
  description?: string;
  cores?: number;
  ciuser?: string;
  files: Record<string, string>;
  dirs: string[];
  /** Has the proof's listener. */
  listens?: boolean;
  /** Reads left that answer 403, as while Proxmox still copies a clone. */
  copying?: number;
}

export interface FakeOpts {
  /** What each clone's firewall answers; the default is the template's own. */
  fwOptions?: Record<string, unknown> | null;
  fwRules?: unknown;
  net0?: string;
  fail?:
    | "clone"
    | "cloneTask"
    | "cloneLost"
    | "config"
    | "start"
    | "startTask"
    | "agent"
    | "write"
    | "destroy"
    | "destroyTask";
  /** What a booted worker says of its swap and /tmp (LIVE_MEMORY). */
  liveMemory?: string;
  /** How `cloud-init status` ends; a healthy clone exits 2 with deprecation notices only. */
  cloudInit?: { exitcode: number; recoverable_errors?: Record<string, string[]> };
  /** What a worker gets from an address, unless the network is as the config says. */
  reaches?: (at: string, from: Vm) => string | undefined;
  /** curl's exit codes against a public certificate, plain and pinned; 60 is "not trusted". */
  publicTls?: string;
  credentialRead?: string;
  manifest?: object | (() => object);
  /** What the guest has to be told of the upload endpoint, if not the config's. */
  url?: string;
  /** The upload endpoint the guest reaches. */
  upload?: (req: Request) => Promise<Response>;
  /** Reads a new clone answers 403 before it joins the pool. */
  copying?: number;
  /** What the listing says instead of the truth: its status fields lag. */
  lag?: (row: Record<string, unknown>) => Record<string, unknown>;
  /** What the proof's look inside the guest finds wrong. */
  guestMiss?: string;
  /** What every `cat` in a guest answers, instead of the file. */
  reads?: string;
}

/** A cluster as the pool token sees it: a VMID outside the pool, or gone, is a 403. */
export class FakeCluster implements PveClient {
  vms = new Map<number, Vm>();
  calls: string[] = [];
  private manifest(): object {
    const m = this.opts.manifest ?? MANIFEST;
    return typeof m === "function" ? (m as () => object)() : m;
  }
  constructor(readonly opts: FakeOpts = {}) {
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
        maxmem: 8 * GB,
        files: {},
        dirs: [],
      });
  }
  add(vmid: number, v: Partial<Vm>): void {
    this.vms.set(vmid, {
      node: "pve1",
      pool: POOL,
      template: 0,
      name: `af-run-r${vmid}`,
      tags: "af-worker",
      status: "running",
      maxmem: 8 * GB,
      files: {},
      dirs: [],
      ...v,
    });
  }
  execs: Record<string, unknown>[] = [];
  /** Git's settings and hooks in every guest: each where it was read, then what it is. Null: unreadable. */
  hooks: string[][] | null = [
    ["file:.git/config", "core.hookspath\n.githooks"],
    ["hook", `.githooks/pre-commit\n+x ${"0".repeat(64)} -`],
  ];
  /** What was run as root in a guest, by the first words of each script. */
  scripts: string[] = [];
  /** Every command line that a guest was given, whole. */
  commands: string[][] = [];
  /** A finished command, in the guest agent's exec-status shape. */
  private async exec(v: Vm, cmd: string[]): Promise<Record<string, unknown>> {
    const done = (exitcode: number, out = "") => ({
      ...{ exited: 1, exitcode, "out-data": answered(out) },
    });
    this.commands.push(cmd);
    if (cmd[2]?.includes('mkdir -m 0700 "$1"')) v.dirs.push(cmd[4] as string);
    if (cmd[0] === "runuser") {
      this.scripts.push("read hooks");
      if (!this.hooks) return done(1);
      return done(0, Buffer.from(this.hooks.flat().join("\0")).toString("base64"));
    }
    if (cmd[2]?.includes("pkill -KILL -u worker")) this.scripts.push("end processes");
    // A booted worker: 16 GiB of swap less its header page, and /tmp on its disk.
    if (cmd[2]?.includes("swapon --show"))
      return done(0, this.opts.liveMemory ?? `${16 * 2 ** 30 - 4096}\next2/ext3\n`);
    if (cmd.join(" ") === "cloud-init status --wait --format=json") {
      const { exitcode, ...answer } = this.opts.cloudInit ?? {
        exitcode: 2,
        recoverable_errors: { DEPRECATED: ["sudo: false"] },
      };
      return done(exitcode, JSON.stringify(answer));
    }
    if (cmd[2] === GUEST_CHECK) {
      const right = cmd[4] === v.name && cmd[5] === (this.opts.url ?? CFG.dispatcherUrl);
      const miss = this.opts.guestMiss ?? (right ? "" : `wrong arguments ${cmd.slice(4)}`);
      return done(miss ? 1 : 0, miss);
    }
    if (cmd[2] === GUEST_UPLOAD) {
      const auth = (v.files[AUTH_FILE] ?? "").trim().replace("Authorization: ", "");
      const res = await this.opts.upload?.(
        new Request(`${CFG.dispatcherUrl}${cmd[4]}`, {
          method: "PUT",
          headers: { Authorization: auth },
          body: "payload",
        }),
      );
      const sum = createHash("sha256").update("payload").digest("hex");
      return done(0, `${res?.status} ${sum}\n`);
    }
    if (cmd[2] === GUEST_CREDENTIAL) {
      const given = v.files["/run/agent-factory/credential.env"]?.match(/^PROOF='(.*)'\n$/)?.[1];
      const sum = createHash("sha256")
        .update(given ?? "")
        .digest("hex");
      return done(0, this.opts.credentialRead ?? `${sum}\n`);
    }
    if (cmd[2] === GUEST_LISTEN) {
      v.listens = true;
      return done(0, "10.99.0.101\n");
    }
    if (cmd[2] === GUEST_REACH) {
      const open = workers.network.allowlist
        .filter((e) => e.proto === "tcp")
        .flatMap((e) => e.dest.map((ip) => `${ip}:${e.port}`));
      const how = (at: string) =>
        this.opts.reaches?.(at, v) ??
        (open.includes(at) || (v.listens && at.startsWith("10.99.")) ? "open" : "silent");
      return done(
        0,
        cmd
          .slice(4)
          .map((at) => `${at} ${how(at)}\n`)
          .join(""),
      );
    }
    if (cmd[2] === GUEST_PUBLIC_TLS) return done(0, this.opts.publicTls ?? "0 60 ");
    if (cmd.join(" ") === `cat ${MANIFEST_FILE}`) return done(0, JSON.stringify(this.manifest()));
    if (cmd[2]?.startsWith('[ "$(sha256sum < '))
      return done(0, this.opts.reads ?? `${cmd[5]}${v.files["/tmp/af-proof"]}`);
    if (cmd[0] === "cat") return done(0, this.opts.reads ?? v.files[cmd[1] as string]);
    if (cmd[0] === "mkdir") v.dirs.push(cmd[2] as string);
    if (cmd[0] === "rm") {
      const gone = cmd.at(-1) as string;
      v.dirs = v.dirs.filter((d) => d !== gone);
      for (const f of Object.keys(v.files)) if (f.startsWith(`${gone}/`)) delete v.files[f];
    }
    return done(0, "ok\n");
  }
  private vm(id: number): Vm {
    const v = this.vms.get(id);
    if (v?.pool !== POOL || v.copying) {
      if (v?.copying) v.copying--;
      throw new PveError(403, `Permission check failed (/vms/${id}, VM.Audit)`);
    }
    return v;
  }
  async get<T>(path: string, params?: Record<string, string | number>): Promise<T> {
    this.calls.push(`GET ${path}`);
    if (path === "/cluster/resources")
      return [...this.vms.entries()]
        .filter(([, v]) => v.pool === POOL && !v.copying)
        .map(([vmid, { files: _, ...v }]) => ({ vmid, ...v }))
        .map(this.opts.lag ?? ((row) => row)) as T;
    if (path === "/cluster/nextid") {
      if (this.vms.has(Number(params?.vmid))) throw new PveError(400, "guest ID is already in use");
      return params?.vmid as T;
    }
    if (/\/tasks\//.test(path)) {
      for (const [fail, type, exitstatus] of [
        ["cloneTask", "clone", "clone failed: no space"],
        ["startTask", "start", "start failed: out of memory"],
        ["destroyTask", "destroy", "WARNINGS: 1"],
      ])
        if (this.opts.fail === fail && path.includes(encodeURIComponent(`:${type}:`)))
          return { status: "stopped", exitstatus } as T;
      return { status: "stopped", exitstatus: "OK" } as T;
    }
    const m = /^\/nodes\/\w+\/qemu\/(\d+)\/(.+)$/.exec(path);
    if (!m) throw new Error(`fake: unexpected GET ${path}`);
    const v = this.vm(Number(m[1]));
    switch (m[2]) {
      case "config":
        return {
          name: v.name,
          template: v.template,
          tags: v.tags,
          description: v.description,
          net0: this.opts.net0 ?? "virtio=BC:24:11:00:00:01,bridge=agents,firewall=1",
        } as T;
      case "status/current":
        return { status: v.status, template: v.template } as T;
      case "firewall/options":
        return (this.opts.fwOptions === undefined ? OPTIONS : this.opts.fwOptions) as T;
      case "firewall/rules":
        return (this.opts.fwRules === undefined ? [GROUP_RULE] : this.opts.fwRules) as T;
      case "agent/exec-status":
        return this.execs[Number(params?.pid)] as T;
    }
    throw new Error(`fake: unexpected GET ${path}`);
  }
  async post<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    this.calls.push(`POST ${path}`);
    const m = /^\/nodes\/(\w+)\/qemu\/(\d+)\/(.+)$/.exec(path);
    if (!m) throw new Error(`fake: unexpected POST ${path}`);
    const node = m[1] as string;
    const v = this.vm(Number(m[2]));
    switch (m[3]) {
      case "clone":
        if (this.opts.fail === "clone") throw new PveError(500, "clone refused");
        if (body?.pool !== POOL) throw new PveError(403, "Permission check failed (/vms/<new>)");
        if (body?.full !== 0) throw new Error("fake: a full clone was asked for");
        this.add(Number(body?.newid), {
          node,
          name: String(body?.name),
          tags: v.tags,
          status: "stopped",
          description: String(body?.description),
          copying: this.opts.copying ?? 0,
        });
        // Proxmox removes the target of a clone that fails (seen as a free VMID).
        if (this.opts.fail === "cloneTask") this.vms.delete(Number(body?.newid));
        if (this.opts.fail === "cloneLost") throw new Error("The socket connection was closed");
        return `UPID:${node}:0000:clone:` as T;
      case "status/start":
        if (this.opts.fail === "start") throw new PveError(500, "start failed: out of memory");
        v.status = "running";
        break;
      case "status/stop":
        v.status = "stopped";
        break;
      case "agent/ping":
        if (this.opts.fail === "agent") throw new PveError(596, "Connection timed out");
        break;
      case "agent/exec":
        return {
          pid: this.execs.push(await this.exec(v, decoded(sent(body?.command as string[])))) - 1,
        } as T;
      case "agent/file-write":
        if (this.opts.fail === "write") throw new PveError(500, "guest-file-open failed");
        for (const dir of [
          "/etc/agent-factory",
          "/run/agent-factory",
          "/run/agent-factory-reviewer",
        ])
          if (String(body?.file).startsWith(`${dir}/`) && !v.dirs.includes(dir))
            throw new PveError(500, "guest-file-open failed: no such directory");
        v.files[String(body?.file)] = written(body);
        return null as T;
      default:
        throw new Error(`fake: unexpected POST ${path}`);
    }
    return `UPID:${node}:0000:${String(m[3]).replace("status/", "")}:` as T;
  }
  async put<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    this.calls.push(`PUT ${path}`);
    const m = /^\/nodes\/\w+\/qemu\/(\d+)\/config$/.exec(path);
    if (!m) throw new Error(`fake: unexpected PUT ${path}`);
    if (this.opts.fail === "config") throw new PveError(500, "config refused");
    const v = this.vm(Number(m[1]));
    if (body?.tags) v.tags = String(body.tags);
    if (body?.cores) v.cores = Number(body.cores);
    if (body?.memory) v.maxmem = Number(body.memory) * 2 ** 20;
    if (body?.ciuser) v.ciuser = String(body.ciuser);
    return null as T;
  }
  async del<T>(path: string): Promise<T> {
    this.calls.push(`DELETE ${path}`);
    const m = /^\/nodes\/(\w+)\/qemu\/(\d+)$/.exec(path);
    if (!m) throw new Error(`fake: unexpected DELETE ${path}`);
    if (this.opts.fail === "destroy") throw new PveError(500, "destroy refused");
    if (this.vm(Number(m[2])).status !== "stopped") throw new PveError(500, "VM is running");
    this.vms.delete(Number(m[2]));
    return `UPID:${m[1]}:0000:destroy:` as T;
  }
  clock = 0;
  async sleep(ms: number) {
    this.clock += ms;
  }
  now() {
    return this.clock;
  }
}

export function opts(
  pve: PveClient,
  over: Partial<StartOptions> = {},
): StartOptions & { lines: string[] } {
  const lines: string[] = [];
  return {
    pve,
    pool: POOL,
    net: workers.network,
    cfg: CFG,
    dispatcherCert: CERT,
    runId: "r1",
    ticket: "ENG-294",
    starts: newStarts(),
    log: (m) => lines.push(m),
    now: () => NOW,
    lines,
    ...over,
  };
}

export const runs = (pve: FakeCluster) =>
  [...pve.vms.values()].filter((v) => v.name.startsWith(WORKER_NAME_PREFIX));
export const idle = (o: StartOptions) => o.starts.vmids.size + o.starts.placed.size === 0;
