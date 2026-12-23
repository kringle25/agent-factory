#!/usr/bin/env bun
/**
 * The dispatcher's Proxmox access (build-spec P2.2, D9).
 *
 *   bun run access:check   # report drift; exit 1 if there is any
 *   bun run access:apply   # repair what config/factory.yaml owns, then check
 *   bun run access:prove   # on the dispatcher, with the token: show its scope
 *
 * check and apply run from the operator's machine as root over SSH to the
 * node hosting the dispatcher container; prove runs on the dispatcher as its
 * service user and uses nothing but the token. Every decision is in
 * packages/dispatcher's access-plan and access-proof, which are tested.
 * Runbook: docs/runbooks/proxmox-access.md.
 */
import {
  type AccessConfig,
  type AccessState,
  accessProblems,
  applyCommands,
  createTokenScript,
  isMissing,
  parseAccessConfig,
  proofTargetProblems,
  secretCheckArgs,
  secretProblems,
  tokenHashArgs,
} from "../../packages/dispatcher/src/proxmox/access-plan";
import { proveAccess } from "../../packages/dispatcher/src/proxmox/access-proof";
import { connectPool } from "../../packages/dispatcher/src/proxmox/connect";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import { acquireLock } from "../../packages/dispatcher/src/proxmox/template-build";
import {
  parseArgs,
  parseTemplateConfig,
} from "../../packages/dispatcher/src/proxmox/template-plan";
import { log, readConfig, run, warn } from "../cli";
import { must, pvesh, ssh } from "./ssh";

async function loadConfig() {
  const factory = (await readConfig("factory.yaml")) as {
    dispatcher: { node: string; ctid: number };
    workers: { access: unknown; template: unknown };
  };
  const workers = parseWorkersConfig(factory.workers);
  const d = factory.dispatcher;
  if (typeof d?.node !== "string" || !Number.isInteger(d.ctid))
    throw new Error(`dispatcher: node and ctid are required, got ${JSON.stringify(d)}`);
  const access = parseAccessConfig(factory.workers.access, workers);
  const template = parseTemplateConfig(factory.workers.template);
  const p = access.proofVmidRange;
  const t = template.vmidRange;
  // The proof's clones share the template build's lock, so they live in its range.
  if (p.start < t.start || p.end > t.end)
    throw new Error(
      `workers.access.proof_vmid_range ${p.start}-${p.end} is not inside workers.template.vmid_range ${t.start}-${t.end}`,
    );
  return { workers, access, template, dispatcher: { node: d.node, ctid: d.ctid } };
}

/** A pvesh read whose own "does not exist" answer is null; any other failure throws. */
async function maybe<T>(
  node: string,
  path: string,
  kind: "user" | "pool",
  id: string,
): Promise<T | null> {
  const r = await ssh(node, ["pvesh", "get", path, "--output-format", "json"]);
  if (r.code === 0) return JSON.parse(r.out) as T;
  if (isMissing(kind, id, r.err)) return null;
  throw new Error(`root@${node}: pvesh get ${path} exited ${r.code}: ${r.err.trim()}`);
}

async function readState(node: string, cfg: AccessConfig): Promise<AccessState> {
  const [roles, acls, user, pool] = await Promise.all([
    pvesh<AccessState["roles"]>(node, "/access/roles"),
    pvesh<AccessState["acls"]>(node, "/access/acl"),
    maybe<AccessState["user"]>(node, `/access/users/${cfg.user}`, "user", cfg.user),
    maybe<AccessState["pool"]>(node, `/pools/${cfg.pool}`, "pool", cfg.pool),
  ]);
  if (!Array.isArray(roles) || !Array.isArray(acls))
    throw new Error("/access/roles or /access/acl did not return a list");
  return { roles, acls, user, pool };
}

async function check(ctx: Awaited<ReturnType<typeof loadConfig>>): Promise<string[]> {
  const { node, ctid } = ctx.dispatcher;
  const state = await readState(node, ctx.access);
  const problems = accessProblems(ctx.access, state);
  const resources = await pvesh<Parameters<typeof proofTargetProblems>[2]>(
    node,
    "/cluster/resources",
    ["--type", "vm"],
  );
  problems.push(...proofTargetProblems(ctx.access, ctx.dispatcher, resources));
  if (state.user?.tokens?.[ctx.access.token]) {
    const r = await ssh(node, ["pct", "exec", String(ctid), "--", ...secretCheckArgs(ctx.access)]);
    const h = await ssh(node, tokenHashArgs(ctx.access));
    problems.push(
      ...secretProblems(
        ctx.access,
        r.code === 0 ? r.out : `exit ${r.code}: ${r.err.trim()}`,
        h.out.trim() || `exit ${h.code}: ${h.err.trim()}`,
      ),
    );
  }
  return problems;
}

async function apply(ctx: Awaited<ReturnType<typeof loadConfig>>): Promise<void> {
  const { node, ctid } = ctx.dispatcher;
  const state = await readState(node, ctx.access);
  for (const cmd of applyCommands(ctx.access, state)) {
    log(`applying: ${cmd.join(" ")}`);
    await must(node, cmd);
  }
  const after = await readState(node, ctx.access);
  if (after.user && !after.user.tokens?.[ctx.access.token]) {
    log(`creating token on ${node}; its secret goes straight to CT ${ctid}`);
    const r = await ssh(node, ["bash", "-s"], createTokenScript(ctx.access, ctid));
    for (const line of `${r.out}${r.err}`.trim().split("\n")) log(`${node}: ${line}`);
    if (r.code !== 0) throw new Error(`token creation failed (exit ${r.code})`);
    // The token's own ACLs could only be granted once it existed.
    for (const cmd of applyCommands(ctx.access, await readState(node, ctx.access))) {
      log(`applying: ${cmd.join(" ")}`);
      await must(node, cmd);
    }
  }
}

async function prove(
  ctx: Awaited<ReturnType<typeof loadConfig>>,
  connect: typeof connectPool,
): Promise<string[]> {
  // The template build's lock: a build retires the template a clone reads.
  const release = await acquireLock(ctx.template.lockFile);
  try {
    const pve = await connect(ctx.access, ctx.template.apiHosts);
    return await proveAccess(pve, ctx.access, {
      nodes: ctx.workers.nodes,
      dispatcher: ctx.dispatcher,
      log,
    });
  } finally {
    release();
  }
}

function report(problems: string[], ok: string): boolean {
  for (const p of problems) warn(`DRIFT: ${p}`);
  log(problems.length ? `${problems.length} problem(s)` : ok);
  return problems.length === 0;
}

export async function main(argv: string[], connect = connectPool): Promise<number> {
  const [cmd, ...rest] = argv;
  parseArgs([], rest, []);
  const ctx = await loadConfig();
  switch (cmd) {
    case "check":
      return report(await check(ctx), "access matches config") ? 0 : 1;
    case "apply":
      await apply(ctx);
      return report(await check(ctx), "access matches config") ? 0 : 1;
    case "prove":
      return report(
        await prove(ctx, connect),
        "token scope proven: its rights are exactly the configured ones, VMs in the pool work, guests outside it and ACL changes are refused",
      )
        ? 0
        : 1;
    default:
      console.error("usage: bun infra/proxmox/access.ts check|apply|prove");
      return 2;
  }
}

if (import.meta.main) run((argv) => main(argv));
