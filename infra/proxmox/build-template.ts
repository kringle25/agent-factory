#!/usr/bin/env bun

/**
 * Builds the worker VM template, one per worker node (P2.1, runbook
 * docs/runbooks/vm-template.md).
 *
 *   bun infra/proxmox/build-template.ts base [--force] [node...]
 *     Root over SSH, from the operator's machine: download and verify the
 *     pinned Debian image on each node and bake the guest agent into a copy.
 *     Needed once per image pin.
 *
 *   bun infra/proxmox/build-template.ts build [--keep-failed] [node...]
 *     On the dispatcher host, with the pool's API token and the forge bot
 *     token (no root anywhere): create a VM from the base, provision it,
 *     check its manifest, make it a template and remove the node's older
 *     templates but the newest one. A failed build is destroyed and the old
 *     template stays. One build runs at a time (workers.template.lock_file).
 *
 * Exits 0 only when every requested node succeeded.
 */

import { rm } from "node:fs/promises";
import { forgeProviderOf } from "../../packages/dispatcher/src/clients";
import type { ForgeProvider } from "../../packages/dispatcher/src/providers";
import { parseAccessConfig } from "../../packages/dispatcher/src/proxmox/access-plan";
import {
  connectPool,
  loadTarget,
  readForgeToken,
  readPackagesToken,
} from "../../packages/dispatcher/src/proxmox/connect";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import {
  buildNode,
  waitForLock,
  waitingFile,
} from "../../packages/dispatcher/src/proxmox/template-build";
import {
  type BuildParams,
  baseScript,
  bunChecksum,
  parseArgs,
  parseTemplateConfig,
  provisionScript,
  type TargetConfig,
  type TemplateConfig,
} from "../../packages/dispatcher/src/proxmox/template-plan";
import {
  mirrorBase,
  mirrorFiles,
  sourceProblems,
  stockMirror,
  toolFiles,
  writeMirrorStatus,
} from "../../packages/dispatcher/src/proxmox/tool-mirror";
import { dieClean } from "../../packages/dispatcher/src/secrets";
import { targetRepo } from "../../packages/dispatcher/src/toolchain";
import { log, ROOT, readConfig, run, warn } from "../cli";
import { remoteShell } from "./ssh";

/**
 * How long a build waits for the template lock before it fails. The proofs and plays step
 * aside while it waits, so this is one proof (17 minutes at the longest, factory.yaml) or a
 * worker tool, with room; inside the unit's 3 hours with a build after it.
 */
const LOCK_WAIT_MS = 60 * 60_000;

async function loadConfig() {
  const factory = (await readConfig("factory.yaml")) as {
    forge_api: string;
    workers: { access: unknown; template: unknown };
  };
  const workers = parseWorkersConfig(factory.workers);
  const template = parseTemplateConfig(factory.workers.template);
  const target = await loadTarget(template.target);
  const access = parseAccessConfig(factory.workers.access, workers);
  const forgeProvider = forgeProviderOf(factory as unknown as Record<string, unknown>);
  return { forgeApi: factory.forge_api, forgeProvider, workers, access, template, target };
}

// ---------------------------------------------------------------------------
// base

async function base(nodes: string[], cfg: TemplateConfig, force: boolean): Promise<boolean> {
  const results = await Promise.all(
    nodes.map(async (node) => {
      const line = `FORCE=${force ? 1 : 0} bash -s`;
      const { code, out, err } = await remoteShell(node, line, baseScript(cfg));
      for (const line of `${out}${err}`.trim().split("\n")) log(`${node}: ${line}`);
      if (code !== 0) warn(`${node}: base failed (exit ${code})`);
      return code === 0;
    }),
  );
  return results.every(Boolean);
}

// ---------------------------------------------------------------------------
// build

/** The target's head and pins at that one commit, read through the forge API. */
async function readTarget(
  api: string,
  token: string,
  target: TargetConfig,
  provider: ForgeProvider,
) {
  const repo = targetRepo({ api, token, target, provider });
  const commit = await repo.head();
  const pins = await repo.pins(commit);
  const sums = await Bun.file(new URL("infra/dispatcher/bun-sha256.txt", ROOT)).text();
  // The benchmark's commits of the past run on their own bun, each held to its pinned sha256.
  const pastBuns = target.toolchain.pastBun.map((version) => ({
    version,
    sha256: bunChecksum(sums, version),
  }));
  return { commit, pins: { ...pins, bunSha256: bunChecksum(sums, pins.bun) }, pastBuns };
}

async function build(
  nodes: string[],
  ctx: Awaited<ReturnType<typeof loadConfig>>,
  keepFailed: boolean,
  connect: typeof connectPool,
  lockWaitMs: number,
): Promise<boolean> {
  // The dispatcher may ask for a rebuild while the proofs, a play or a worker tool hold the
  // lock, so it is waited for. The proofs and plays start nothing new while this file names
  // a live build; it goes however the wait ends. A wait that runs out fails the unit, which
  // the alerts see. A request made meanwhile starts another build after this one.
  const waiting = waitingFile(ctx.template.lockFile);
  await Bun.write(waiting, `${process.pid}\n`);
  let release: () => void;
  try {
    release = await waitForLock(ctx.template.lockFile, lockWaitMs, 2_000, log);
  } finally {
    await rm(waiting, { force: true });
  }
  try {
    const pve = await connect(ctx.access, ctx.template.apiHosts);
    const forgeToken = await readForgeToken();
    const target = await readTarget(ctx.forgeApi, forgeToken, ctx.target, ctx.forgeProvider);
    log(`target ${ctx.target.forgeRepo} at ${target.commit}: ${JSON.stringify(target.pins)}`);
    // The forge's copy of Bun and uv: every problem with it is kept for the alerts, and the
    // build goes on, taking from GitHub what the forge does not give.
    const mirrorTold: string[] = [];
    const packagesToken = await readPackagesToken().catch((e: Error) => {
      mirrorTold.push(`the package token cannot be read: ${e.message}`);
      return undefined;
    });
    const tools = { target: ctx.target, pins: target.pins, tools: ctx.template.tools };
    // A target on GitHub: its forge keeps no copies, so there is none to stock, and nothing to tell.
    const base = mirrorBase(tools);
    const isMirrored = base !== null && packagesToken !== undefined;
    if (base === null)
      log("tool mirror: the target's forge keeps no copies: Bun and uv come from GitHub");
    else if (packagesToken === undefined && mirrorTold.length === 0)
      mirrorTold.push(
        "there is no package token (forge-packages.token): Bun and uv come from GitHub",
      );
    if (base !== null && packagesToken !== undefined) {
      // What the forge lacks of this build's pins is put there first, so the VM finds it.
      // The buns of the past too, which the build fetches as it does today's.
      const stocked = await stockMirror(
        base,
        packagesToken,
        mirrorFiles({ ...tools, pastBuns: target.pastBuns }),
      );
      for (const line of stocked.said) log(`tool mirror: ${line}`);
      mirrorTold.push(...stocked.problems);
    }
    for (const p of mirrorTold) warn(`tool mirror: ${p}`);
    const toolNames = toolFiles(tools).map((f) => f.name);
    const nodeTold = new Map<string, string[]>();
    const claimed = new Set<number>();
    const results = await Promise.allSettled(
      nodes.map((node) => {
        const params: BuildParams = {
          node,
          baseImage: ctx.template.image.name,
          target: ctx.target,
          commit: target.commit,
          pins: target.pins,
          tools: ctx.template.tools,
          pastBuns: target.pastBuns,
        };
        return buildNode({
          pve,
          node,
          workers: ctx.workers,
          template: ctx.template,
          params,
          script: provisionScript(params),
          forgeToken,
          ...(packagesToken !== undefined && { packagesToken }),
          // Each node's own status, so building one node leaves the others' standing.
          toolSources: (lines) => {
            for (const l of lines) log(`${node}: tool from ${l}`);
            nodeTold.set(node, sourceProblems(node, lines, isMirrored, toolNames));
          },
          keepFailed,
          claimed,
          log: (msg) => log(`${node}: ${msg}`),
        });
      }),
    );
    // A status that cannot be written fails the run, so the rebuild alert tells what this cannot.
    let written = true;
    const write = (name: string, problems: string[]) =>
      writeMirrorStatus(name, problems).catch((e: Error) => {
        written = false;
        warn(`tool mirror: the status ${name} could not be written: ${e.message}`);
      });
    await write("template-stock", mirrorTold);
    for (const [node, problems] of nodeTold) {
      for (const p of problems) warn(`tool mirror: ${p}`);
      await write(`template-${node}`, problems);
    }
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        const reason = r.reason as Error | undefined;
        warn(`${nodes[i]}: FAILED: ${reason?.stack ?? String(r.reason)}`);
      }
    });
    // Again in one line each, last, where a reader of the journal looks first.
    results.forEach((r, i) => {
      if (r.status === "rejected") warn(`FAILED: ${nodes[i]}: ${firstLine(r.reason)}`);
    });
    return written && results.every((r) => r.status === "fulfilled");
  } finally {
    release();
  }
}

const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

export async function main(
  [cmd, ...args]: string[],
  connect = connectPool,
  lockWaitMs = LOCK_WAIT_MS,
): Promise<number> {
  const ctx = await loadConfig();
  let ok: boolean;
  if (cmd === "base") {
    const { nodes, flags } = parseArgs(ctx.workers.nodes, args, ["--force"]);
    ok = await base(nodes, ctx.template, flags.has("--force"));
  } else if (cmd === "build") {
    const { nodes, flags } = parseArgs(ctx.workers.nodes, args, ["--keep-failed"]);
    ok = await build(nodes, ctx, flags.has("--keep-failed"), connect, lockWaitMs);
  } else {
    console.error(
      "usage: build-template.ts base [--force] [node...] | build [--keep-failed] [node...]",
    );
    return 2;
  }
  return ok ? 0 : 1;
}

if (import.meta.main) {
  const die = dieClean();
  const start = (argv: string[]) => main(argv);
  run(start, (e) => {
    // Once more in one line, last, where a reader of the journal looks first.
    process.on("exit", () => warn(`FAILED: ${firstLine(e)}`));
    return die(e);
  });
}
