/**
 * The dispatcher's worker VMs (build-spec P2.3, architecture section 10):
 * place, clone, configure, check the firewall, start, wait until ready, and
 * destroy; and the janitor that sweeps the pool. Everything takes a
 * PveClient, so tests drive it with a fake and only the pool-scoped token
 * (runbook proxmox-access.md) reaches the real cluster.
 *
 * Invariants:
 * - A worker is never started while vmFirewallProblems reports anything; it
 *   is destroyed instead.
 * - Every clone this module makes is destroyed if any later step fails, or
 *   the error names it.
 * - A worker is its name, not its VMID: Proxmox hands a freed VMID to the next
 *   clone, so nothing is run in or done to a VM whose config does not carry
 *   the worker's name. The cluster listing is fed by node status, which lags
 *   and can lack a name, template flag or memory, so it is never what decides.
 * - Nothing secret goes into a VM's config: cloud-init carries the user and
 *   the hostname, and the dispatcher URL is written through the guest agent.
 *
 * What the pool token sees (measured on PVE 9.3.1): a VMID that is free, one
 * outside the pool and a clone still being copied all answer 403, and none is
 * in the listing. Only /cluster/nextid (vmidTaken) tells "free" from "refused".
 */
import { redact } from "../secrets";
import {
  agentExec,
  agentRun,
  agentWriteFile,
  CommandFailed,
  type PveClient,
  PveError,
  vmidTaken,
  WorkerOutOfMemory,
  waitAgent,
  waitTask,
} from "./api";
import { vmFirewallProblems, type WorkerNetwork } from "./network-plan";
import { destroyVm, isTemplate, listVms } from "./template-build";
import { freeVmid, nodeTemplates, type PoolVm, TEMPLATE_TAG, tagged } from "./template-plan";

const MIN = 60_000;

/** Every worker VM is named with this prefix and its run id. */
export const WORKER_NAME_PREFIX = "af-run-";
const WORKER_TAG = "af-worker";
/** Where the guest finds the dispatcher (the upload endpoint, P2.3c). */
export const DISPATCHER_URL_FILE = "/etc/agent-factory/dispatcher-url";
/** The only certificate the guest accepts from the dispatcher (DISPATCHER_CURL); not a secret. */
export const DISPATCHER_CERT_FILE = "/etc/agent-factory/dispatcher.crt";
/**
 * curl, trusting the dispatcher's certificate and nothing else. `--cacert`
 * alone is not that: Debian's curl goes on trusting every public CA in its
 * default directory (measured on 8.14.1), which the empty --capath turns off.
 */
export const DISPATCHER_CURL = `curl -sS --capath /dev/null --cacert ${DISPATCHER_CERT_FILE}`;

/** It becomes part of a DNS name and a directory name, so no dash at either end. */
export const RUN_ID = /^(?=.{1,41}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TICKET = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

interface Range {
  start: number;
  end: number;
}

export interface RunConfig {
  cores: number;
  memoryMb: number;
  /** Memory the factory may use on each node; a node not listed takes no workers. */
  nodeBudgetMb: Record<string, number>;
  maxRunMinutes: number;
  vmidRange: Range;
  dispatcherUrl: string;
}

/** Threads of pve2, the smallest node workers run on (2026-12-19). */
const MAX_CORES = 16;

function posInt(v: unknown, path: string): number {
  if (!Number.isInteger(v) || (v as number) <= 0)
    throw new Error(`workers.run.${path}: ${JSON.stringify(v)} is not a positive integer`);
  return v as number;
}

/** Reads `workers.run`. `templates` is the template build's VMID range, which must not overlap. */
export function parseRunConfig(raw: unknown, nodes: string[], templates: Range): RunConfig {
  if (raw === null || typeof raw !== "object") throw new Error("workers.run: missing");
  const r = raw as Record<string, unknown>;
  const budget = r.node_budget_mb as Record<string, unknown> | null;
  if (!budget || typeof budget !== "object" || Object.keys(budget).length === 0)
    throw new Error("workers.run.node_budget_mb: missing");
  const nodeBudgetMb: Record<string, number> = {};
  for (const [node, mb] of Object.entries(budget)) {
    if (!nodes.includes(node))
      throw new Error(
        `workers.run.node_budget_mb.${node}: not a worker node (${nodes.join(", ")})`,
      );
    nodeBudgetMb[node] = posInt(mb, `node_budget_mb.${node}`);
  }
  const range = r.vmid_range as { start?: unknown; end?: unknown } | null;
  const start = posInt(range?.start, "vmid_range.start");
  const end = posInt(range?.end, "vmid_range.end");
  if (start < 100 || start > end)
    throw new Error(`workers.run.vmid_range: ${JSON.stringify(range)} is not a VMID range`);
  if (start <= templates.end && templates.start <= end)
    throw new Error(
      `workers.run.vmid_range: ${start}-${end} overlaps the templates' ${templates.start}-${templates.end}`,
    );
  const url = r.dispatcher_url;
  if (typeof url !== "string" || !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(url))
    throw new Error(
      `workers.run.dispatcher_url: ${JSON.stringify(url)} is not https://host[:port]`,
    );
  const memoryMb = posInt(r.memory_mb, "memory_mb");
  for (const [node, mb] of Object.entries(nodeBudgetMb))
    if (mb < memoryMb)
      throw new Error(
        `workers.run.node_budget_mb.${node}: ${mb} is below one worker's ${memoryMb}`,
      );
  const cores = posInt(r.cores, "cores");
  // Proxmox refuses to start a VM with more cores than its node has threads, and pve2 has 16:
  // past that, a run would fail only when it is placed there.
  if (cores > MAX_CORES)
    throw new Error(
      `workers.run.cores: ${cores} is more than the ${MAX_CORES} threads of the smallest worker node`,
    );
  return {
    cores,
    memoryMb,
    nodeBudgetMb,
    maxRunMinutes: posInt(r.max_run_minutes, "max_run_minutes"),
    vmidRange: { start, end },
    dispatcherUrl: url,
  };
}

/** The run id from a VM's name, or null when it is not a worker's or carries none. */
export function workerRunId(name: string): string | null {
  const id = name.slice(WORKER_NAME_PREFIX.length);
  return name.startsWith(WORKER_NAME_PREFIX) && RUN_ID.test(id) ? id : null;
}

/** Tags for a worker: the factory marker, the run id and the ticket key. */
export function workerTags(runId: string, ticket: string): string {
  if (!RUN_ID.test(runId))
    throw new Error(`run id ${JSON.stringify(runId)} is not lowercase letters, digits and dashes`);
  if (!TICKET.test(ticket)) throw new Error(`ticket ${JSON.stringify(ticket)} is not a ticket key`);
  return [WORKER_TAG, `run-${runId}`, `ticket-${ticket.toLowerCase()}`].join(";");
}

/** Starts under way in this process, shared by every startWorker call. */
export interface Starts {
  vmids: Set<number>;
  /** A start's memory, held from placement until it settles; Proxmox shows the clone only once copied. */
  placed: Set<{ node: string; vmid?: number }>;
}

export const newStarts = (): Starts => ({ vmids: new Set(), placed: new Set() });

/** Nothing was cloned, for every node's budget is taken. The same start works once a worker is gone. */
export class NoRoom extends Error {}
/** Nothing was cloned, for no node has a template. */
export class NoTemplate extends Error {}

/**
 * The node for a new worker: among the nodes with a template and a budget,
 * the one with the most budget left after counting the pool VMs on it and
 * the starts under way, provided one more worker fits. The token cannot read
 * a node's own memory (that needs Sys.Audit, which the pool token
 * deliberately lacks), so the budget is what keeps workers off the CI
 * runners' memory.
 */
export function choosePlacement(
  vms: (PoolVm & { maxmem?: number })[],
  pool: string,
  cfg: RunConfig,
  placed: Starts["placed"],
): { node: string; template: number } | { none: string } {
  const reasons: string[] = [];
  let best: { node: string; template: number; left: number } | null = null;
  for (const [node, budget] of Object.entries(cfg.nodeBudgetMb)) {
    const template = nodeTemplates(vms, node, pool)[0];
    if (!template) {
      reasons.push(`${node}: no template`);
      continue;
    }
    // A VM that is not a template counts whether running or not: a stopped
    // worker is about to start or about to be destroyed. One listed with no
    // memory (its node has not reported yet) counts as a worker.
    const here = vms.filter((v) => v.pool === pool && v.node === node && v.template !== 1);
    const listed = new Set(here.map((v) => v.vmid));
    const unlisted = [...placed].filter((p) => p.node === node && !listed.has(p.vmid ?? -1));
    const used =
      here.reduce((sum, v) => sum + Math.ceil((v.maxmem || cfg.memoryMb * 2 ** 20) / 2 ** 20), 0) +
      unlisted.length * cfg.memoryMb;
    const left = budget - used - cfg.memoryMb;
    if (left < 0) {
      reasons.push(`${node}: ${used} of ${budget} MB in use`);
      continue;
    }
    if (!best || left > best.left) best = { node, template: template.vmid, left };
  }
  return best
    ? { node: best.node, template: best.template }
    : { none: reasons.join("; ") || "no node has a budget" };
}

/**
 * The VM firewall file Proxmox would write, rebuilt from the API's answers
 * (the token reads the API, not /etc/pve), so vmFirewallProblems reads the
 * same text it reads from the file. A field it does not model is kept as an
 * option, so such a rule can never pass as a plain group (`ipversion`, which
 * Proxmox derives from the addresses, is left out). Throws when a rule does
 * not say whether it is enabled or where it stands, or when a line break
 * would turn one answer into two lines: the check must not guess.
 */
export function renderVmFirewall(
  options: Record<string, unknown>,
  rules: Record<string, unknown>[],
): string {
  for (const answer of [options, ...rules]) {
    if (Object.entries(answer).some(([k, v]) => /[\r\n]/.test(`${k}${v}`)))
      throw new Error(`firewall answer holds a line break: ${JSON.stringify(answer)}`);
  }
  for (const r of rules) {
    if (!["0", "1"].includes(String(r.enable)) || !/^\d+$/.test(String(r.pos)))
      throw new Error(`firewall rule has no clear enable or pos: ${JSON.stringify(r)}`);
  }
  const opt = Object.entries(options)
    .filter(([k]) => k !== "digest")
    .map(([k, v]) => `${k}: ${v}`);
  const known = new Set([
    "pos",
    "digest",
    "type",
    "action",
    "enable",
    "comment",
    "macro",
    "ipversion",
  ]);
  const flag: Record<string, string> = {
    iface: "-i",
    source: "-source",
    dest: "-dest",
    proto: "-p",
    dport: "-dport",
  };
  const lines = [...rules]
    .sort((a, b) => Number(a.pos) - Number(b.pos))
    .map((r) => {
      const type = String(r.type ?? "").toUpperCase();
      const action = r.macro ? `${r.macro}(${r.action})` : String(r.action ?? "");
      const opts = Object.entries(r)
        .filter(([k, v]) => !known.has(k) && v !== undefined && v !== "")
        .map(([k, v]) => `${flag[k] ?? `-${k}`} ${v}`);
      const comment = typeof r.comment === "string" && r.comment ? ` # ${r.comment}` : "";
      return `${Number(r.enable) === 1 ? "" : "|"}${[type, action, ...opts].join(" ")}${comment}`;
    });
  return `[OPTIONS]\n\n${opt.join("\n")}\n\n[RULES]\n\n${lines.join("\n")}\n`;
}

/** A VM's config as strings, the form vmFirewallProblems reads. */
function configStrings(c: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, String(v)]));
}

export interface Worker {
  node: string;
  vmid: number;
  name: string;
}

interface LiveVm {
  name: string;
  template: boolean;
  description: unknown;
  tags: string;
}

/**
 * What holds a VMID now, from its config; null when the VMID is free. A VM
 * that exists but cannot be read is an error, never "free".
 */
async function readVm(pve: PveClient, node: string, vmid: number): Promise<LiveVm | null> {
  let c: Record<string, unknown> | null;
  try {
    c = await pve.get(`/nodes/${node}/qemu/${vmid}/config`);
  } catch (e) {
    if (await vmidTaken(pve)(vmid)) throw e;
    return null;
  }
  if (typeof c?.name !== "string") throw new Error(`config of VM ${vmid} has no name`);
  return {
    name: c.name,
    template: Number(c.template) === 1,
    description: c.description,
    tags: String(c.tags ?? ""),
  };
}

/** Whether the VMID still holds this worker, and not a later one or nothing. */
async function holds(pve: PveClient, w: Worker): Promise<boolean> {
  const vm = await readVm(pve, w.node, w.vmid);
  if (vm?.name !== w.name) return false;
  if (vm.template) throw new Error(`VM ${w.vmid} (${w.name}) is a template`);
  return true;
}

/**
 * Stops and destroys a worker. False when there was nothing to destroy: the
 * worker was already gone, whatever holds its VMID now.
 */
export async function stopWorker(pve: PveClient, w: Worker): Promise<boolean> {
  if (!(await holds(pve, w))) return false;
  try {
    await destroyVm(pve, w.node, w.vmid);
  } catch (e) {
    // A 403 can mean someone else destroyed it in between. Any other error
    // stands even if the VM is gone: a destroy that ends in a warning can
    // leave the disk behind.
    if (!(e instanceof PveError && e.status === 403) || (await holds(pve, w))) throw e;
    return false;
  }
  return true;
}

/**
 * Destroys a clone in whatever state a failed start left it. While Proxmox
 * still copies it, the clone is not in the pool and answers 403, so that is
 * waited out. After a `lost` answer the clone may not exist yet either, so
 * "nothing there" counts only once it has held for a minute, and even then
 * the error says where it may still turn up.
 */
async function discardClone(pve: PveClient, w: Worker, lost: boolean): Promise<void> {
  const start = pve.now();
  const deadline = start + 10 * MIN;
  for (;;) {
    try {
      if ((await stopWorker(pve, w)) || !lost) return;
      if (pve.now() - start >= MIN)
        throw new Error(`${w.name} has not appeared as ${w.vmid} on ${w.node} in 60 s`);
    } catch (e) {
      if (!(e instanceof PveError && e.status === 403) || pve.now() >= deadline) throw e;
    }
    await pve.sleep(5000);
  }
}

/** Waits for cloud-init, which sets the hostname and the user after the agent already answers. */
async function waitCloudInit(pve: PveClient, w: Worker): Promise<void> {
  const command = ["cloud-init", "status", "--wait", "--format=json"];
  const r = await agentExec(pve, w.node, w.vmid, command, 5 * MIN);
  if (r.exitcode === 0) return;
  // Exit 2 is "done with recoverable errors". Every clone gives it, for
  // deprecated keys in the user-data Proxmox writes; anything else counts.
  if (r.exitcode === 2) {
    let kinds: string[] = [];
    try {
      kinds = Object.keys(JSON.parse(r.out).recoverable_errors);
    } catch {
      // Not an answer that clears the exit code; reported below.
    }
    if (kinds.length > 0 && kinds.every((k) => k === "DEPRECATED")) return;
  }
  throw new Error(
    `cloud-init on ${w.vmid} failed (exit ${r.exitcode}): ${r.err.trim() || r.out.trim()}`,
  );
}

export interface StartOptions {
  pve: PveClient;
  pool: string;
  net: WorkerNetwork;
  cfg: RunConfig;
  /** The upload endpoint's certificate (PEM). */
  dispatcherCert: string;
  runId: string;
  ticket: string;
  starts: Starts;
  log: (msg: string) => void;
  now?: () => number;
}

/** Sizes a fresh clone, checks its firewall, starts it and waits until it is ready. */
async function bringUp(o: StartOptions, w: Worker, tags: string): Promise<void> {
  const { pve, cfg } = o;
  const path = `/nodes/${w.node}/qemu/${w.vmid}`;
  // Until here the clone carries the template's tags. Proxmox writes the VM
  // name as the hostname.
  await pve.put(`${path}/config`, {
    tags,
    cores: cfg.cores,
    memory: cfg.memoryMb,
    ciuser: "worker",
  });
  const [fwOptions, fwRules, config] = await Promise.all([
    pve.get<Record<string, unknown> | null>(`${path}/firewall/options`),
    pve.get<Record<string, unknown>[] | null>(`${path}/firewall/rules`),
    pve.get<Record<string, unknown> | null>(`${path}/config`),
  ]);
  if (!fwOptions || !Array.isArray(fwRules) || !config)
    throw new Error(`could not read the firewall or config of ${w.vmid}`);
  const problems = vmFirewallProblems(
    o.net,
    renderVmFirewall(fwOptions, fwRules),
    configStrings(config),
  );
  if (problems.length) throw new Error(`refusing to start ${w.vmid}: ${problems.join("; ")}`);
  await waitTask(pve, await pve.post(`${path}/status/start`), 2 * MIN);
  await waitAgent(pve, w.node, w.vmid, 5 * MIN);
  await waitCloudInit(pve, w);
  const dir = DISPATCHER_URL_FILE.replace(/\/[^/]+$/, "");
  await agentRun(pve, w.node, w.vmid, ["mkdir", "-p", dir], MIN);
  await agentWriteFile(pve, w.node, w.vmid, DISPATCHER_URL_FILE, `${cfg.dispatcherUrl}\n`);
  await agentWriteFile(pve, w.node, w.vmid, DISPATCHER_CERT_FILE, o.dispatcherCert);
}

/**
 * Clones a worker and brings it up. On any failure the clone is destroyed
 * and the error rethrown; if it could not be destroyed, the error names it.
 */
export async function startWorker(o: StartOptions): Promise<Worker> {
  const { pve, pool, cfg, runId, starts, log } = o;
  const tags = workerTags(runId, o.ticket);
  const name = `${WORKER_NAME_PREFIX}${runId}`;
  const vms = await listVms(pve);
  // No await between the choice and the reservation, or two starts would
  // both be given the last of a node's budget.
  const place = choosePlacement(vms, pool, cfg, starts.placed);
  if ("none" in place) {
    // The tag alone will do here: the listing may lack the template flag for a moment.
    const any = vms.some(
      (v) => v.pool === pool && (v.node ?? "") in cfg.nodeBudgetMb && tagged(v, TEMPLATE_TAG),
    );
    throw new (any ? NoRoom : NoTemplate)(`no node can take a worker: ${place.none}`);
  }
  const { node, template } = place;
  const mine: { node: string; vmid?: number } = { node };
  starts.placed.add(mine);
  try {
    if (!(await isTemplate(pve, node, template)))
      throw new Error(`VM ${template} on ${node} is not a template`);
    const vmid = await freeVmid(cfg.vmidRange, vmidTaken(pve), starts.vmids);
    mine.vmid = vmid;
    const w: Worker = { node, vmid, name };
    // Whether there is a clone to destroy, and whether there may be one.
    let made = false;
    let lost = false;
    try {
      log(`cloning template ${template} to ${vmid} on ${node} as ${name}`);
      let task: unknown;
      try {
        task = await pve.post(`/nodes/${node}/qemu/${template}/clone`, {
          newid: vmid,
          pool,
          name,
          // Linked: a full one copies 7 GB, and held up the CI runners on the same disk.
          full: 0,
          description: `agent-factory worker, run ${runId}, cloned ${new Date((o.now ?? Date.now)()).toISOString()}`,
        });
      } catch (e) {
        // Proxmox said no (4xx, or 500 with its reason), or the answer was
        // lost on the way (no answer, a proxy error) and it may be cloning.
        lost = !(e instanceof PveError && e.status >= 400 && e.status <= 500);
        throw e;
      }
      made = true;
      await waitTask(pve, task, 10 * MIN);
      await bringUp(o, w, tags);
      log(`${name} (${node}/${vmid}) is ready`);
      return w;
    } catch (e) {
      if (!made && !lost) throw e;
      const why = (e as Error).message;
      log(`destroying ${name} (${node}/${vmid}): ${why}`);
      try {
        await discardClone(pve, w, lost);
      } catch (d) {
        throw new Error(
          `${why}; and destroying ${vmid} failed too, so ${name} may still be on ${node}: ${(d as Error).message}`,
        );
      }
      throw e;
    }
  } finally {
    starts.placed.delete(mine);
    if (mine.vmid !== undefined) starts.vmids.delete(mine.vmid);
  }
}

/** The worker was destroyed, whatever has its VMID now. */
export class WorkerGone extends Error {}

async function mustHold(pve: PveClient, w: Worker): Promise<void> {
  if (!(await holds(pve, w)))
    throw new WorkerGone(`${w.name} is no longer VM ${w.vmid} on ${w.node}`);
}

/** Runs a command in the worker as root through the guest agent; throws unless it exits 0. */
export async function workerRun(
  pve: PveClient,
  w: Worker,
  command: string[],
  timeoutMs: number,
): Promise<string> {
  await mustHold(pve, w);
  // What the guest agent starts would take on its OOM score of -1000 (template-plan), and the
  // kernel could then kill none of it, a graph build that fills the worker neither: each command
  // is weighed as anything else is.
  try {
    return await agentRun(pve, w.node, w.vmid, [...KILLABLE, ...command], timeoutMs);
  } catch (e) {
    // Killed (SIGKILL is 137), and only then: if the kernel killed for memory since it last
    // looked, or that cannot be known, it was that, not the command's own failure.
    if (e instanceof CommandFailed && e.why.startsWith("exited 137")) {
      const rose = await killedSince(pve, w);
      if (rose !== false)
        throw new WorkerOutOfMemory(
          `${command[0] ?? "a command"} was killed: the worker ran out of memory${rose === null ? ` (${KILLS_UNREAD})` : ""}`,
          { cause: e },
        );
    }
    throw e;
  }
}
/** How many processes the kernel of the worker has killed for memory since it booted; throws when unread. */
async function memoryKillCount(pve: PveClient, w: Worker, timeoutMs: number): Promise<number> {
  const args = ["awk", '$1 == "oom_kill" { print $2 }', "/proc/vmstat"];
  const shown = (await agentRun(pve, w.node, w.vmid, args, timeoutMs)).trim();
  if (!/^\d+$/.test(shown))
    throw new Error(`the kernel's kill count reads ${JSON.stringify(shown)}`);
  return Number(shown);
}
/** What each worker's kill count was when it was last read; absent once a read failed. */
const killsSeen = new Map<string, number>();
/** Workers whose count could not be read once: what came between is not known. */
const killsLost = new Set<string>();
/**
 * Whether the kernel of the worker has killed for memory since this was last asked of it: a
 * test killed earlier, which the agent outlives (OOMPolicy=continue), is then not taken for
 * what ends a later command or call. Null when that is not known: the count cannot be read
 * now, or could not be at the last look. A worker lives for one run and starts at none.
 */
export async function killedSince(pve: PveClient, w: Worker): Promise<boolean | null> {
  const key = `${w.node}/${w.vmid}/${w.name}`;
  let now: number;
  try {
    now = await memoryKillCount(pve, w, MIN);
  } catch {
    killsSeen.delete(key);
    killsLost.add(key);
    return null;
  }
  const before = killsSeen.get(key);
  killsSeen.set(key, now);
  if (killsLost.delete(key)) return null;
  return now > (before ?? 0);
}
/** Said of a SIGKILL when the kill count could not be read: only the kernel sends one there. */
export const KILLS_UNREAD =
  "the kernel's kill count could not be read, and nothing else in a worker ends a command with SIGKILL";
/**
 * What the kernel of the worker said when it killed for memory: the lines that name the process
 * and its size; empty when it killed nothing, or when the VMID holds another worker now. Read
 * before the VM goes, which takes the only record with it (2026-12-20: a worker ran out of
 * memory and nobody could say why). Never throws, and what it cannot read it says so.
 */
export async function memoryKills(pve: PveClient, w: Worker): Promise<string> {
  try {
    if (!(await holds(pve, w))) return "";
    // Short: it comes before the VM is stopped, and a guest agent that does not answer
    // would hold the stop up.
    if ((await memoryKillCount(pve, w, LOOK_MS)) === 0) return "";
    const said = await agentRun(pve, w.node, w.vmid, ["bash", "-c", KILLED_FOR_MEMORY], LOOK_MS);
    return redact(said.trim()).slice(-MEMORY_KILLS_SHOWN) || "the kernel's log names no process";
  } catch (e) {
    return `what it killed could not be read: ${e instanceof Error ? e.message : String(e)}`;
  }
}
/** The kernel's lines that name what it killed for memory; a log that cannot be read fails. */
const KILLED_FOR_MEMORY = `set -o pipefail
journalctl -k --no-pager -o cat | { grep -E 'Out of memory|oom-kill|Killed process' || [ $? = 1 ]; } | tail -n 20`;
const MEMORY_KILLS_SHOWN = 4000;
const LOOK_MS = 15_000;

/** Runs the rest with the kernel's ordinary OOM score (util-linux, in every worker). */
export const KILLABLE = ["choom", "-n", "0", "--"];

/** Writes a file in the worker through the guest agent. */
export async function workerWrite(
  pve: PveClient,
  w: Worker,
  path: string,
  content: string,
): Promise<void> {
  await mustHold(pve, w);
  await agentWriteFile(pve, w.node, w.vmid, path, content);
}

interface ListedWorker extends Worker {
  /** When it was cloned (epoch ms), from the description startWorker writes; null when unreadable. */
  clonedAt: number | null;
  tags: string;
  /** "running" or "stopped", as the listing has it a few seconds late. */
  status: string;
}

export function clonedAt(description: unknown): number | null {
  const m = /cloned (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(String(description ?? ""));
  const t = m ? Date.parse(m[1] as string) : Number.NaN;
  return Number.isFinite(t) ? t : null;
}

/** Every worker in the pool, judged by its config, and each pool VM that could not be judged. */
export async function listWorkers(
  pve: PveClient,
  pool: string,
): Promise<{ workers: ListedWorker[]; unreadable: string[] }> {
  const workers: ListedWorker[] = [];
  const unreadable: string[] = [];
  for (const v of await listVms(pve)) {
    if (v.pool !== pool || v.template === 1) continue;
    try {
      if (!v.node) throw new Error("the listing names no node");
      const vm = await readVm(pve, v.node, v.vmid);
      if (!vm || vm.template || !vm.name.startsWith(WORKER_NAME_PREFIX)) continue;
      workers.push({
        node: v.node,
        vmid: v.vmid,
        name: vm.name,
        clonedAt: clonedAt(vm.description),
        tags: vm.tags,
        status: v.status ?? "unknown",
      });
    } catch (e) {
      unreadable.push(`${v.vmid}: ${(e as Error).message}`);
    }
  }
  return { workers, unreadable };
}

/** The worker with this VMID, for an operator's destroy; throws for anything that is not one. */
export async function findWorker(pve: PveClient, pool: string, vmid: number): Promise<Worker> {
  const listed = (await listVms(pve)).find((v) => v.vmid === vmid && v.pool === pool);
  if (!listed?.node) throw new Error(`no VM ${vmid} in pool ${pool}`);
  const vm = await readVm(pve, listed.node, vmid);
  if (!vm) throw new Error(`VM ${vmid} is already gone`);
  if (vm.template || !vm.name.startsWith(WORKER_NAME_PREFIX))
    throw new Error(`VM ${vmid} (${vm.name}) is not a worker`);
  return { node: listed.node, vmid, name: vm.name };
}

export type RunState = "running" | "finished" | "unknown";

/**
 * Destroys every worker in the pool whose run is finished or unknown, or that
 * is older than the maximum run time. A running worker whose age cannot be
 * read is kept, and logged each time. Templates and VMs that are not workers
 * are never touched. Returns the VMIDs destroyed; a VM that could not be
 * judged or destroyed is reported in the error after the rest are done.
 */
export async function janitorSweep(o: {
  pve: PveClient;
  pool: string;
  cfg: RunConfig;
  runState: (runId: string) => Promise<RunState>;
  now: () => number;
  log: (msg: string) => void;
  /**
   * Leaves every worker this refuses; the live proof sweeps only its own. Asked
   * after the workers are listed, so what it reads is as new as the list.
   */
  only?: (w: Worker) => boolean | Promise<boolean>;
}): Promise<number[]> {
  const destroyed: number[] = [];
  const { workers, unreadable: failed } = await listWorkers(o.pve, o.pool);
  for (const w of workers) {
    if (o.only && !(await o.only(w))) continue;
    const what = `${w.vmid} (${w.name})`;
    try {
      const runId = workerRunId(w.name);
      const state = runId ? await o.runState(runId) : "unknown";
      const age = w.clonedAt === null ? Number.NaN : o.now() - w.clonedAt;
      const old = age > o.cfg.maxRunMinutes * MIN;
      if (state === "running" && !old) {
        if (!(age >= 0)) o.log(`janitor: cannot tell the age of ${what}; its run is running`);
        continue;
      }
      const why = old ? `older than ${o.cfg.maxRunMinutes} min` : `run ${runId ?? "?"} is ${state}`;
      o.log(`janitor: destroying ${what}: ${why}`);
      if (await stopWorker(o.pve, w)) destroyed.push(w.vmid);
      else o.log(`janitor: ${what} was already gone`);
    } catch (e) {
      failed.push(`${w.vmid}: ${(e as Error).message}`);
    }
  }
  if (failed.length) throw new Error(`janitor: could not sweep ${failed.join("; ")}`);
  return destroyed;
}
