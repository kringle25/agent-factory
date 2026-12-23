/**
 * Proves the dispatcher token's scope with the token itself (build-spec
 * P2.2): what it must be able to do, done for real on a throwaway clone, and
 * what it must not, each answered 403 by Proxmox. Reading ACLs shows what
 * was granted; only Proxmox's own answers show what the token can do.
 */

import { type AccessConfig, permissionProblems, tokenId } from "./access-plan";
import { agentRun, type PveClient, PveError, vmidTaken, waitAgent, waitTask } from "./api";
import { destroyVm, isTemplate, listVms } from "./template-build";
import { freeVmid, nodeTemplates } from "./template-plan";

/** Name prefix and tag of the throwaway clones; a crashed proof's clone is removed by the next. */
export const PROOF_NAME = "af-access-proof-";
const PROOF_TAG = "af-access-proof";
const MIN = 60_000;

export interface ProofOptions {
  /** Worker nodes; the clone lifecycle runs on each. */
  nodes: string[];
  /** The dispatcher's own container: a real resource outside the pool. */
  dispatcher: { node: string; ctid: number };
  log: (msg: string) => void;
}

/** Runs a call that must be refused; a success is a problem. */
async function mustRefuse(
  what: string,
  call: () => Promise<unknown>,
  problems: string[],
  log: (m: string) => void,
): Promise<boolean> {
  try {
    await call();
  } catch (e) {
    if (e instanceof PveError && e.status === 403) {
      log(`refused as it must be: ${what}`);
      return true;
    }
    problems.push(`${what}: expected 403, got ${(e as Error).message}`);
    return false;
  }
  problems.push(`${what}: ALLOWED, but must be refused`);
  return false;
}

/** The clone lifecycle on one node: clone, configure, start, read the agent, stop, destroy. */
async function lifecycle(
  pve: PveClient,
  cfg: AccessConfig,
  node: string,
  opts: ProofOptions,
  claimed: Set<number>,
  problems: string[],
): Promise<void> {
  const { log } = opts;
  const vms = await listVms(pve);
  let template: number | undefined;
  for (const t of nodeTemplates(vms, node, cfg.pool))
    if (await isTemplate(pve, node, t.vmid)) {
      template = t.vmid;
      break;
    }
  if (template === undefined) {
    problems.push(`${node}: no template in pool ${cfg.pool} to clone`);
    return;
  }
  const vmid = await freeVmid(cfg.proofVmidRange, vmidTaken(pve), claimed);
  const path = `/nodes/${node}/qemu/${vmid}`;
  let cloned = false;
  try {
    const task = await pve.post(`/nodes/${node}/qemu/${template}/clone`, {
      newid: vmid,
      pool: cfg.pool,
      name: `af-access-proof-${node}`,
    });
    cloned = true;
    await waitTask(pve, task, 10 * MIN);
    log(`${node}: cloned template ${template} to ${vmid} in pool ${cfg.pool}`);
    await pve.put(`${path}/config`, { tags: PROOF_TAG, memory: 2048 });
    log(`${node}: configured ${vmid}`);
    await waitTask(pve, await pve.post(`${path}/status/start`), 2 * MIN);
    await waitAgent(pve, node, vmid, 5 * MIN);
    const os = await pve.get<{ result?: { id?: string } } | null>(`${path}/agent/get-osinfo`);
    if (!os?.result?.id) throw new Error(`get-osinfo returned ${JSON.stringify(os)}`);
    await agentRun(pve, node, vmid, ["true"], MIN);
    log(`${node}: started ${vmid}, read its guest agent (os ${os.result.id}) and ran a command`);
    await waitTask(pve, await pve.post(`${path}/status/stop`), 2 * MIN);
    log(`${node}: stopped ${vmid}`);
  } catch (e) {
    problems.push(`${node}: clone lifecycle failed: ${(e as Error).message}`);
  } finally {
    if (cloned) {
      try {
        await destroyVm(pve, node, vmid);
        log(`${node}: destroyed ${vmid}`);
      } catch (e) {
        problems.push(`${node}: could not destroy proof clone ${vmid}: ${(e as Error).message}`);
      }
    }
  }
}

/** Returns the problems found; empty means the token's scope is as it must be. */
export async function proveAccess(
  pve: PveClient,
  cfg: AccessConfig,
  opts: ProofOptions,
): Promise<string[]> {
  const problems: string[] = [];
  const { log } = opts;

  // A clone carries its template's tags until it is re-tagged, so a leftover
  // is found by the name given at clone time; never a template, never outside the pool.
  for (const vm of await listVms(pve))
    if (
      vm.name?.startsWith(PROOF_NAME) &&
      vm.pool === cfg.pool &&
      vm.node &&
      !(await isTemplate(pve, vm.node, vm.vmid))
    ) {
      log(`destroying leftover proof clone ${vm.vmid}`);
      await destroyVm(pve, vm.node, vm.vmid);
    }

  // The token's effective rights, as Proxmox computes them for the caller.
  // The pool is read after them, so every VM they name already counts.
  const perms = await pve.get<Record<string, Record<string, unknown>> | null>(
    "/access/permissions",
  );
  const pool = await pve.get<{ members?: unknown } | null>(`/pools/${cfg.pool}`);
  if (!Array.isArray(pool?.members))
    problems.push(`pool ${cfg.pool}: unexpected answer ${JSON.stringify(pool)}`);
  else if (!perms || typeof perms !== "object")
    problems.push(`/access/permissions: unexpected answer ${JSON.stringify(perms)}`);
  else {
    const ids = (pool.members as { vmid?: unknown }[])
      .map((m) => m.vmid)
      .filter((v): v is number => typeof v === "number");
    const p = permissionProblems(cfg, perms, ids);
    problems.push(...p);
    if (!p.length)
      log(`its rights are exactly the configured ones (${Object.keys(perms).length} paths)`);
  }

  const claimed = new Set<number>();
  for (const node of opts.nodes) await lifecycle(pve, cfg, node, opts, claimed, problems);

  const d = opts.dispatcher;
  await mustRefuse(
    `read the dispatcher container ${d.node}/${d.ctid}, outside the pool`,
    () => pve.get(`/nodes/${d.node}/lxc/${d.ctid}/status/current`),
    problems,
    log,
  );
  for (const o of cfg.proofOutside)
    await mustRefuse(
      `read VM ${o.node}/${o.vmid}, outside the pool`,
      () => pve.get(`/nodes/${o.node}/qemu/${o.vmid}/config`),
      problems,
      log,
    );

  // A clone that does not land in the pool needs rights the token lacks.
  const vms = await listVms(pve);
  let source: { node: string; vmid: number } | undefined;
  for (const n of opts.nodes) {
    for (const t of nodeTemplates(vms, n, cfg.pool))
      if (await isTemplate(pve, n, t.vmid)) {
        source = { node: n, vmid: t.vmid };
        break;
      }
    if (source) break;
  }
  if (!source) problems.push("could not try a clone outside the pool: no node has a template");
  else {
    const { node, vmid: template } = source;
    const id = await freeVmid(cfg.proofVmidRange, vmidTaken(pve), claimed);
    let task: unknown;
    const refused = await mustRefuse(
      `clone template ${template} to ${id} outside the pool`,
      async () => {
        task = await pve.post(`/nodes/${node}/qemu/${template}/clone`, {
          newid: id,
          name: `${PROOF_NAME}outside`,
        });
      },
      problems,
      log,
    );
    // Only a call that returned a task made a VM; after any other error the
    // VMID may be someone else's, so it is left alone.
    if (!refused && task !== undefined) {
      // It is outside the pool, so no later sweep can see it: remove it now or say so.
      // A clone task that did not end OK may still have left a VM.
      const cloned = await waitTask(pve, task, 10 * MIN).then(
        () => "",
        (e: Error) => ` (its clone task: ${e.message})`,
      );
      try {
        await destroyVm(pve, node, id);
        log(`destroyed the clone that landed outside the pool (${node}/${id})${cloned}`);
      } catch (e) {
        problems.push(
          `the clone outside the pool, ${node}/${id}, could not be destroyed: ${(e as Error).message}${cloned}; remove it as root`,
        );
      }
    }
  }

  // Granting itself more: safe to try, because the grant already exists.
  await mustRefuse(
    "change ACLs (re-grant its own pool role)",
    () =>
      pve.put("/access/acl", {
        path: `/pool/${cfg.pool}`,
        roles: "AgentFactoryWorker",
        tokens: tokenId(cfg),
      }),
    problems,
    log,
  );
  return problems;
}
