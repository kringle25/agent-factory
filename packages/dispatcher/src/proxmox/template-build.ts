/**
 * The template build against the Proxmox API (P2.1, runbook vm-template.md):
 * one node's build, the wait for provisioning, VM teardown, and the removal
 * of older templates. infra/proxmox/build-template.ts reads config and
 * secrets and calls buildNode per node; everything here takes a PveClient,
 * so tests drive it with a fake.
 *
 * Invariants the order of steps keeps:
 * - A VM this build creates is destroyed on any failure (unless the operator
 *   asked to keep it), and if that fails too, the error says so.
 * - The template tag goes on only after the conversion succeeded, so a VM
 *   tagged as a template is always a finished one.
 * - Older templates are removed only once the new one is listed as a
 *   finished template; the newest older one stays as the rollback.
 */

import { Database } from "bun:sqlite";
import { accessSync, constants } from "node:fs";
import {
  agentExec,
  agentRun,
  agentWriteFile,
  type PveClient,
  PveError,
  vmidTaken,
  waitAgent,
  waitTask,
} from "./api";
import { buildRules, type WorkersConfig } from "./network-plan";
import {
  BUILD_LOG,
  BUILD_NAME_PREFIX,
  BUILD_TAG,
  BUILT_TAG_PREFIX,
  type BuildParams,
  freeVmid,
  leftoverBuilds,
  MANIFEST_FILE,
  manifestProblems,
  PACKAGES_HEADER_FILE,
  PACKAGES_TOKEN_FILE,
  type PoolVm,
  PROVISION_FILE,
  PROVISION_UNIT,
  parseManifest,
  STATUS_FILE,
  staleTemplates,
  TEMPLATE_TAG,
  type TemplateConfig,
  TOKEN_FILE,
  TOOL_SOURCES_FILE,
  tagged,
} from "./template-plan";

const MIN = 60_000;
/** Every secret the build VM is given or makes; none may be left when it becomes a template. */
const SECRET_FILES = [TOKEN_FILE, PACKAGES_TOKEN_FILE, PACKAGES_HEADER_FILE];

export interface NodeBuild {
  pve: PveClient;
  node: string;
  workers: Pick<WorkersConfig, "pool" | "storage" | "network">;
  template: TemplateConfig;
  params: BuildParams;
  script: string;
  forgeToken: string;
  /** Reads the forge's copy of Bun and uv; without it the build takes them from GitHub. */
  packagesToken?: string;
  /** Told, after provisioning, where each tool came from (`bun forge`, `uv github: <why>`). */
  toolSources?: (lines: string[]) => void;
  keepFailed: boolean;
  /** Shared by every node of one run, so parallel builds pick distinct VMIDs. */
  claimed: Set<number>;
  log: (msg: string) => void;
  /** Overridable in tests; the provisioning wait polls for up to this long. */
  provisionTimeoutMs?: number;
}

/** True when an error says the VM does not exist. */
function isMissingVm(e: unknown): boolean {
  return e instanceof PveError && /does not exist|no such VM/i.test(e.message);
}

/** Stops and destroys a VM; a VM that is already gone is not an error. */
export async function destroyVm(pve: PveClient, node: string, vmid: number): Promise<void> {
  let st: { status?: string; template?: number } | null;
  try {
    st = await pve.get(`/nodes/${node}/qemu/${vmid}/status/current`);
  } catch (e) {
    if (isMissingVm(e)) return;
    throw e;
  }
  if (st?.status && st.status !== "stopped" && st.template !== 1)
    await waitTask(pve, await pve.post(`/nodes/${node}/qemu/${vmid}/status/stop`), 2 * MIN);
  await waitTask(
    pve,
    await pve.del(`/nodes/${node}/qemu/${vmid}`, { purge: 1, "destroy-unreferenced-disks": 1 }),
    5 * MIN,
  );
}

/** Every VM the token can see; an answer that is not a list is an error, never "none". */
export async function listVms(pve: PveClient): Promise<PoolVm[]> {
  const vms = await pve.get<unknown>("/cluster/resources", { type: "vm" });
  if (!Array.isArray(vms)) throw new Error(`/cluster/resources returned ${JSON.stringify(vms)}`);
  return vms as PoolVm[];
}

/**
 * Waits for the detached provisioning unit to finish and returns its exit
 * status, read from the file its EXIT trap writes. Guest-agent errors (5xx,
 * network) are retried until `maxFailures` in a row, because the agent can
 * restart under the upgrade while the unit keeps running. A unit that stops
 * without writing a status is a failure.
 */
export async function waitProvision(
  pve: PveClient,
  node: string,
  vmid: number,
  timeoutMs: number,
  pollMs = 10_000,
  maxFailures = 30,
): Promise<number> {
  const deadline = pve.now() + timeoutMs;
  const readStatus = async (): Promise<number | undefined> => {
    const r = await agentExec(pve, node, vmid, ["cat", STATUS_FILE], MIN);
    if (r.exitcode !== 0) return undefined;
    const s = r.out.trim();
    // Empty is "not yet": never read as exit status 0.
    if (s === "") return undefined;
    if (!/^\d+$/.test(s)) throw new Error(`${STATUS_FILE} holds ${JSON.stringify(r.out)}`);
    return Number(s);
  };
  let failures = 0;
  let lastError = "";
  for (;;) {
    try {
      const done = await readStatus();
      if (done !== undefined) return done;
      const a = await agentExec(pve, node, vmid, ["systemctl", "is-active", PROVISION_UNIT], MIN);
      const state = a.out.trim();
      if (!["active", "activating", "reloading"].includes(state)) {
        // It may have finished between the two reads.
        const late = await readStatus();
        if (late !== undefined) return late;
        throw new Error(`provisioning unit is ${state || "gone"} and left no exit status`);
      }
      failures = 0;
    } catch (e) {
      // A 5xx from Proxmox, or a system error (connection refused, reset).
      const transient =
        e instanceof PveError
          ? e.status >= 500
          : typeof (e as { code?: unknown }).code === "string";
      if (!transient) throw e;
      failures++;
      lastError = (e as Error).message;
      if (failures >= maxFailures)
        throw new Error(
          `guest agent on ${node}/${vmid} failed ${failures} polls in a row: ${lastError}`,
        );
    }
    if (pve.now() >= deadline)
      throw new Error(`provisioning on ${node}/${vmid} still running after ${timeoutMs} ms`);
    await pve.sleep(pollMs);
  }
}

/** Whether the VM's config marks it a template; the config is authoritative. */
export async function isTemplate(pve: PveClient, node: string, vmid: number): Promise<boolean> {
  const c = await pve.get<{ template?: unknown } | null>(`/nodes/${node}/qemu/${vmid}/config`);
  if (c === null || typeof c !== "object")
    throw new Error(`config of VM ${vmid} is ${JSON.stringify(c)}`);
  return Number(c.template) === 1;
}

/** The last lines of the build log, or why they could not be read. */
async function logTail(pve: PveClient, node: string, vmid: number): Promise<string> {
  try {
    const t = await agentExec(pve, node, vmid, ["tail", "-n", "60", BUILD_LOG], MIN);
    return `last lines of ${BUILD_LOG}:\n${t.out}`;
  } catch (e) {
    return `could not read ${BUILD_LOG}: ${(e as Error).message}`;
  }
}

/**
 * Takes away what only the build may reach, so that clones of the template do
 * not. Throws unless the security group is all that is left.
 */
async function closeToBuild(pve: PveClient, path: string, group: string): Promise<void> {
  const read = async () => {
    const rules = await pve.get<unknown>(path);
    if (!Array.isArray(rules)) throw new Error(`${path} returned ${JSON.stringify(rules)}`);
    return rules as { type?: string; action?: string; pos?: number }[];
  };
  const extra = (await read()).filter((r) => r.type !== "group").map((r) => Number(r.pos));
  // The last one first: each that goes moves those below it up.
  for (const pos of extra.sort((a, b) => b - a)) await pve.del(`${path}/${pos}`);
  const left = await read();
  if (left.length !== 1 || left[0]?.type !== "group" || left[0].action !== group)
    throw new Error(`the template would keep other rules than its group: ${JSON.stringify(left)}`);
}

/** Builds one node's template. Resolves only when the new template is listed and older ones are handled. */
export async function buildNode(b: NodeBuild): Promise<number> {
  const { pve, node, workers, template: cfg, params, log } = b;
  const pool = workers.pool;
  const vmPath = (vmid: number) => `/nodes/${node}/qemu/${vmid}`;

  const vms = await listVms(pve);
  for (const vmid of leftoverBuilds(vms, node, pool)) {
    // The listing's template flag comes from RRD status data, which reads 0
    // until the node reports (after a reboot, or when pvestatd stalls). Only
    // the VM's config says for certain whether it is a finished template. One
    // still tagged as a build was never finished, converted or not.
    const unfinished = vms.some((v) => v.vmid === vmid && tagged(v, BUILD_TAG));
    if (!unfinished && (await isTemplate(pve, node, vmid))) continue;
    log(`destroying leftover build VM ${vmid}`);
    await destroyVm(pve, node, vmid);
  }

  const vmid = await freeVmid(cfg.vmidRange, vmidTaken(pve), b.claimed);
  log(`creating build VM ${vmid} from ${cfg.image.name}`);
  const builtAt = Math.floor(Date.now() / 1000);
  const stamp = new Date(builtAt * 1000).toISOString().slice(0, 10).replaceAll("-", "");

  // Set once Proxmox accepted the create: from then on the VMID is this
  // build's to destroy. A refused create (the id was taken after all) must
  // never destroy whatever holds that id.
  let created = false;
  // Where Bun and uv came from, told once: a GitHub download while the forge has the copy is told.
  let told = false;
  const tellSources = async () => {
    const sources = await agentRun(pve, node, vmid, ["cat", TOOL_SOURCES_FILE], MIN);
    told = true;
    b.toolSources?.(sources.split("\n").filter((l) => l.trim() !== ""));
  };
  try {
    // Proxmox checks create options against /vms/<id>, which a VM not yet in
    // the pool does not inherit; so a bare VM is created with pool rights
    // alone, tagged at once, and configured once it is in the pool.
    let createTask: unknown;
    try {
      createTask = await pve.post(`/nodes/${node}/qemu`, { vmid, pool });
    } catch (e) {
      // A refusal (PveError) means nothing was created. A lost answer may
      // hide an accepted create: tag the VM as a build if it is there, so the
      // next run sweeps it. Pool rights refuse the tag on anyone else's VM.
      if (!(e instanceof PveError)) {
        await pve
          .put(`${vmPath(vmid)}/config`, { tags: BUILD_TAG })
          .then(() => log(`create answer lost; VM ${vmid} exists and is tagged for the next sweep`))
          .catch(() => undefined);
      }
      throw e;
    }
    created = true;
    await waitTask(pve, createTask, 2 * MIN);
    await pve.put(`${vmPath(vmid)}/config`, {
      name: `${BUILD_NAME_PREFIX}build-${node}`,
      tags: BUILD_TAG,
    });
    // Async (POST), because importing the base disk is a task.
    await waitTask(
      pve,
      await pve.post(`${vmPath(vmid)}/config`, {
        ostype: "l26",
        cpu: "host",
        cores: cfg.build.cores,
        memory: cfg.build.memoryMb,
        scsihw: "virtio-scsi-single",
        scsi0: `${workers.storage}:0,import-from=${cfg.import.storage}:import/${cfg.image.name},discard=on,ssd=1`,
        ide2: `${workers.storage}:cloudinit`,
        ipconfig0: "ip=dhcp",
        // The provisioning script upgrades; cloud-init doing it too races it for the apt lock.
        ciupgrade: 0,
        net0: `virtio,bridge=${workers.network.vnet},firewall=1`,
        agent: "enabled=1",
        serial0: "socket",
        vga: "serial0",
        boot: "order=scsi0",
      }),
      10 * MIN,
    );
    // Resize is a task too (PVE returns its UPID).
    await waitTask(
      pve,
      await pve.put(`${vmPath(vmid)}/resize`, { disk: "scsi0", size: `${cfg.build.diskGb}G` }),
      5 * MIN,
    );
    // The build VM gets the worker firewall, and the template keeps it for its clones.
    await pve.put(`${vmPath(vmid)}/firewall/options`, { enable: 1, policy_in: "DROP" });
    const rules = `${vmPath(vmid)}/firewall/rules`;
    await pve.post(rules, { type: "group", action: workers.network.securityGroup, enable: 1 });
    // After it, for Proxmox puts each new rule above the others.
    for (const rule of buildRules(workers.network)) await pve.post(rules, rule);
    await waitTask(pve, await pve.post(`${vmPath(vmid)}/status/start`), 2 * MIN);
    await waitAgent(pve, node, vmid, 5 * MIN);
    log("guest agent up; provisioning (this takes a while)");

    await agentRun(pve, node, vmid, ["install", "-d", "-m", "0700", "/run/af-build"], MIN);
    await agentWriteFile(pve, node, vmid, TOKEN_FILE, b.forgeToken);
    if (b.packagesToken)
      await agentWriteFile(pve, node, vmid, PACKAGES_TOKEN_FILE, b.packagesToken);
    await agentWriteFile(pve, node, vmid, PROVISION_FILE, b.script);
    // Detached from the guest agent, which the upgrade may restart.
    await agentRun(
      pve,
      node,
      vmid,
      ["systemd-run", `--unit=${PROVISION_UNIT}`, "--quiet", "bash", PROVISION_FILE],
      MIN,
    );
    const code = await waitProvision(pve, node, vmid, b.provisionTimeoutMs ?? 90 * MIN);
    if (code !== 0)
      throw new Error(`provisioning exited ${code}; ${await logTail(pve, node, vmid)}`);
    // The tokens must be gone before this disk becomes a template.
    for (const f of SECRET_FILES) {
      const gone = await agentExec(pve, node, vmid, ["test", "!", "-e", f], MIN);
      if (gone.exitcode !== 0) throw new Error(`${f} still exists after provisioning`);
    }
    // Where Bun and uv came from: a GitHub download while the forge has the copy is told.
    await tellSources();
    const manifest = parseManifest(await agentRun(pve, node, vmid, ["cat", MANIFEST_FILE], MIN));
    const problems = manifestProblems(manifest, params);
    if (problems.length > 0)
      throw new Error(`manifest does not match the pins:\n  ${problems.join("\n  ")}`);
    log(`manifest OK: ${JSON.stringify(manifest.tools)}`);

    await waitTask(
      pve,
      await pve.post(`${vmPath(vmid)}/status/shutdown`, { timeout: 180 }),
      5 * MIN,
    );
    await closeToBuild(pve, rules, workers.network.securityGroup);
    // Still tagged as a build: a failure from here on is swept as one.
    await waitTask(pve, await pve.post(`${vmPath(vmid)}/template`), 5 * MIN);
    await pve.put(`${vmPath(vmid)}/config`, {
      name: `${BUILD_NAME_PREFIX}${node}-${stamp}`,
      tags: `${TEMPLATE_TAG};${BUILT_TAG_PREFIX}${builtAt}`,
      description: `agent-factory worker template, ${params.target.forgeRepo} at ${params.commit}. Manifest: ${MANIFEST_FILE}`,
    });
    // Checked on the config, not /cluster/resources: the listing's template
    // flag comes from RRD status data and lags the conversion (measured: a
    // pve2 template read through pve1 was missing at once, listed later).
    if (!(await isTemplate(pve, node, vmid)))
      throw new Error(`VM ${vmid} is not a template after conversion`);
  } catch (e) {
    const err = e as Error;
    if (!created) throw err;
    // A node that failed after its downloads still says where its tools came from.
    if (!told)
      await tellSources().catch((x: Error) =>
        log(`where its tools came from could not be read: ${x.message}`),
      );
    if (b.keepFailed) {
      // A kept VM keeps running, so every secret is tried, and those left are named.
      const each = SECRET_FILES.map((f) => `[ ! -e ${f} ] || shred -u ${f} || echo ${f}`);
      const left = await agentExec(pve, node, vmid, ["sh", "-c", each.join("; ")], MIN).then(
        (r) =>
          r.exitcode === 0
            ? r.out.trim().split(/\s+/).filter(Boolean).join(", ")
            : `exit ${r.exitcode}`,
        (x: unknown) => (x as Error).message,
      );
      log(
        left === ""
          ? `build failed; VM ${vmid} kept for inspection (--keep-failed), no token in it`
          : `build failed; VM ${vmid} kept for inspection (--keep-failed), but these could not be removed: ${left}; destroy the VM or remove them by hand`,
      );
      throw err;
    }
    log(`build failed; destroying VM ${vmid}`);
    try {
      await destroyVm(pve, node, vmid);
    } catch (d) {
      throw new Error(
        `${err.message}; and VM ${vmid} could not be destroyed: ${(d as Error).message}`,
        {
          cause: err,
        },
      );
    }
    throw err;
  }
  log(`template ${vmid} ready`);
  await removeStale(pve, node, vmid, pool, log);
  return vmid;
}

/**
 * Removes the node's older templates (all but the new one and the newest
 * older one), skipping any that is being cloned right now. A worker that was
 * made from one keeps its data: on LVM-thin a snapshot outlives its origin.
 * Tries every one; throws at the end if any failed, saying the new template
 * is ready.
 */
export async function removeStale(
  pve: PveClient,
  node: string,
  keep: number,
  pool: string,
  log: (msg: string) => void,
): Promise<void> {
  const stale = staleTemplates(await listVms(pve), node, keep, pool);
  if (stale.length === 0) return;
  const tasks = await pve.get<unknown>("/cluster/tasks");
  if (!Array.isArray(tasks)) throw new Error(`/cluster/tasks returned ${JSON.stringify(tasks)}`);
  const cloning = new Set(
    (tasks as { type?: string; id?: string; endtime?: number }[])
      .filter((t) => t.type === "qmclone" && !t.endtime)
      .map((t) => t.id),
  );
  const failed: string[] = [];
  for (const old of stale) {
    if (cloning.has(String(old))) {
      log(`keeping older template ${old}: it is being cloned`);
      continue;
    }
    log(`removing older template ${old}`);
    try {
      await destroyVm(pve, node, old);
    } catch (e) {
      failed.push(`${old}: ${(e as Error).message}`);
    }
  }
  if (failed.length > 0)
    throw new Error(
      `template ${keep} is ready, but removing older templates failed: ${failed.join("; ")}`,
    );
}

/** Another process has the lock, so it can be waited for. No other failure can. */
export class LockTaken extends Error {}

/**
 * Takes the build lock and returns the function that gives it back. It is an
 * exclusive SQLite transaction on an empty file, because Bun has no flock: the
 * kernel drops it when its process dies, so there is no stale lock to judge.
 * The file itself stays.
 */
export async function acquireLock(
  path: string,
  holder = "another template build is",
): Promise<() => void> {
  const db = new Database(path, { create: true });
  try {
    // SQLite opens a file it cannot write read-only, where this transaction
    // is a shared lock that any number of builds would get.
    accessSync(path, constants.W_OK);
    db.run("BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if ((e as { code?: string }).code !== "SQLITE_BUSY") throw e;
    throw new LockTaken(`${holder} running (lock ${path})`);
  }
  return () => db.close();
}

/** Where a build that waits for the lock leaves its pid, so the proofs and plays step aside. */
export const waitingFile = (lockFile: string): string => `${lockFile}.waiting`;

/** Who may hold the template lock: the waiter cannot tell which one does. */
export const LOCK_HOLDERS = "a template build, the live proofs, a play or a worker tool is";

/**
 * The build lock, waited for while another holds it: a rebuild the dispatcher
 * asks for while the proofs or a worker tool have the lock would otherwise be
 * dropped. Says that it waits, then how long every `tellMs`; gives up after
 * `forMs` with a LockTaken that says how long it waited.
 */
export async function waitForLock(
  path: string,
  forMs: number,
  everyMs: number,
  told: (line: string) => void,
  tellMs = 10 * 60_000,
): Promise<() => void> {
  const began = Date.now();
  let toldAt = 0;
  while (true) {
    try {
      return await acquireLock(path, LOCK_HOLDERS);
    } catch (e) {
      if (!(e instanceof LockTaken)) throw e;
      const waited = Date.now() - began;
      const minutes = Math.round(waited / 60_000);
      if (waited >= forMs) throw new LockTaken(`${e.message}, waited ${minutes} minutes`);
      if (toldAt === 0) {
        told(`waiting: ${e.message}`);
        toldAt = Date.now();
      } else if (Date.now() - toldAt >= tellMs) {
        told(`still waiting, ${minutes} minutes so far`);
        toldAt = Date.now();
      }
      await Bun.sleep(everyMs);
    }
  }
}
