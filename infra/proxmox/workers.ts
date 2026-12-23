#!/usr/bin/env bun
/**
 * Worker VMs from the dispatcher host (build-spec P2.3).
 *
 *   bun run worker:list             # every worker VM: node, vmid, name, age, tags
 *   bun run worker:destroy <vmid>   # stop and destroy one worker
 *   bun run worker:prove            # start, use and destroy workers for real; test the janitor
 *
 * Runs as the dispatcher's service user with the pool token. Every decision
 * is in packages/dispatcher's workers and worker-proof, which are tested.
 * Runbook: docs/runbooks/stuck-vm.md.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeProviderOf } from "../../packages/dispatcher/src/clients";
import { parseAccessConfig } from "../../packages/dispatcher/src/proxmox/access-plan";
import {
  connectPool,
  loadTarget,
  readForgeToken,
} from "../../packages/dispatcher/src/proxmox/connect";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import type { Outlook } from "../../packages/dispatcher/src/proxmox/reach";
import { acquireLock } from "../../packages/dispatcher/src/proxmox/template-build";
import {
  parseArgs,
  parseTemplateConfig,
} from "../../packages/dispatcher/src/proxmox/template-plan";
import { proveWorkers } from "../../packages/dispatcher/src/proxmox/worker-proof";
import {
  findWorker,
  listWorkers,
  parseRunConfig,
  stopWorker,
} from "../../packages/dispatcher/src/proxmox/workers";
import { openDb } from "../../packages/dispatcher/src/store";
import { targetRepo } from "../../packages/dispatcher/src/toolchain";
import {
  forProofs,
  parseUploadConfig,
  serveUploads,
  UploadTokens,
} from "../../packages/dispatcher/src/upload";
import { log, readConfig, run, warn } from "../cli";

const minutes = (ms: number) => Math.round(ms / 60_000);

/** `outlook`: how the dispatcher itself reaches an address; the real network unless a test gives one. */
export async function main(
  argv: string[],
  connect = connectPool,
  outlook?: Outlook,
): Promise<number> {
  const [cmd, ...rest] = argv;
  const vmid = cmd === "destroy" ? Number(rest.shift()) : 0;
  parseArgs([], rest, []);
  if (!["list", "destroy", "prove"].includes(cmd ?? "") || !Number.isInteger(vmid)) {
    console.error("usage: bun infra/proxmox/workers.ts list|destroy <vmid>|prove");
    return 2;
  }
  const factory = (await readConfig("factory.yaml")) as {
    workers: { access: unknown; template: unknown; run: unknown };
    dispatcher: { upload: unknown };
    forge_api: string;
  };
  const { workers: raw, dispatcher, forge_api: api } = factory;
  const provider = forgeProviderOf(factory as unknown as Record<string, unknown>);
  const workers = parseWorkersConfig(raw);
  const template = parseTemplateConfig(raw.template);
  const conf = parseRunConfig(raw.run, workers.nodes, template.vmidRange);
  const pve = await connect(parseAccessConfig(raw.access, workers), template.apiHosts);

  if (cmd === "list") {
    const { workers: found, unreadable } = await listWorkers(pve, workers.pool);
    for (const w of found) {
      const age = w.clonedAt === null ? "age unknown" : `${minutes(Date.now() - w.clonedAt)} min`;
      log(`${w.node}/${w.vmid} ${w.name}, ${age}, ${w.tags}`);
    }
    for (const u of unreadable) warn(`COULD NOT READ ${u}`);
    log(`${found.length} worker(s)${unreadable.length ? `, ${unreadable.length} unreadable` : ""}`);
    return unreadable.length ? 1 : 0;
  }
  if (cmd === "destroy") {
    const w = await findWorker(pve, workers.pool, vmid);
    const did = await stopWorker(pve, w);
    log(`${did ? "destroyed" : "already gone:"} ${w.node}/${w.vmid} (${w.name})`);
    return 0;
  }
  // The template build's lock: a build retires the template a clone reads.
  const release = await acquireLock(template.lockFile);
  let server: Awaited<ReturnType<typeof serveUploads>> | undefined;
  let dir = "";
  try {
    dir = await mkdtemp(join(tmpdir(), "af-workers-"));
    // The real endpoint with tokens of its own, beside the dispatcher's.
    const { uploads: up, run: cfg } = forProofs(parseUploadConfig(dispatcher.upload), conf, dir);
    const tokens = new UploadTokens(openDb(":memory:"));
    const target = await loadTarget(template.target);
    const repo = targetRepo({ api, token: await readForgeToken(), target, provider });
    const pins = await repo.pins(await repo.head());
    server = await serveUploads(up, tokens, log);
    const problems = await proveWorkers({
      pve,
      pool: workers.pool,
      net: workers.network,
      cfg,
      dispatcherCert: await Bun.file(up.tlsCert).text(),
      uploads: { tokens, dir: up.dir, tokenMinutes: up.tokenMinutes },
      toolchain: { repo: target.forgeRepo, pins, tools: template.tools },
      now: Date.now,
      log,
      ...(outlook ? { outlook } : {}),
    });
    for (const p of problems) warn(`PROBLEM: ${p}`);
    log(
      problems.length
        ? `${problems.length} problem(s)`
        : `worker lifecycle proven on ${Object.keys(cfg.nodeBudgetMb).join(" and ")}`,
    );
    return problems.length ? 1 : 0;
  } finally {
    try {
      await server?.stop(true);
    } finally {
      release();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) run((argv) => main(argv));
