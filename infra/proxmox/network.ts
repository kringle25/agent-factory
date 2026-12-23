#!/usr/bin/env bun
/**
 * Worker network on the Proxmox cluster (build-spec P2.3b, D4).
 *
 *   bun run network:check   # report drift; exit 1 if there is any
 *   bun run network:apply   # repair what config/factory.yaml owns, then check
 *
 * Runs from the operator's machine as root over SSH to the worker nodes in
 * config. Every decision (what the rules must be, what counts as drift) is in
 * packages/dispatcher's network-plan, which is tested; this file reads and
 * writes the cluster. What apply does not repair is in the runbook:
 * docs/runbooks/worker-network.md.
 */
import {
  firewallRunning,
  fwOptions,
  fwSection,
  groupRules,
  groupState,
  hasSection,
  hostDropCompiled,
  hostRuleState,
  hostRules,
  isNotFound,
  parseWorkersConfig,
  pendingSdn,
  replaceRulesArgs,
  stockDnsmasqProblem,
  subnetProblems,
  type WorkersConfig,
  zoneProblems,
} from "../../packages/dispatcher/src/proxmox/network-plan";
import { log, readConfig, run } from "../cli";
import { must, pvesh as pve, ssh } from "./ssh";

/**
 * A pvesh read of an SDN object: null only for Proxmox's own "could not find"
 * answer for that object; any other failure throws.
 */
async function sdnObject(
  node: string,
  path: string,
  kind: "zone" | "vnet" | "subnet",
  id: string,
): Promise<Record<string, unknown> | null> {
  const r = await ssh(node, ["pvesh", "get", path, "--output-format", "json"]);
  if (r.code === 0) return JSON.parse(r.out) as Record<string, unknown>;
  if (isNotFound(kind, id, r.err)) return null;
  throw new Error(`root@${node}: pvesh get ${path} exited ${r.code}: ${r.err.trim()}`);
}

/** A file under /etc/pve; a file that does not exist reads as empty. */
async function readFile(node: string, path: string): Promise<string> {
  const r = await ssh(node, ["cat", path]);
  if (r.code === 0) return r.out;
  if (r.err.includes("No such file or directory")) return "";
  throw new Error(`root@${node}: cat ${path} exited ${r.code}: ${r.err.trim()}`);
}

function subnetId(cfg: WorkersConfig): string {
  return `${cfg.network.zone}-${cfg.network.subnet.replace("/", "-")}`;
}

async function sdnPending(cfg: WorkersConfig): Promise<string[]> {
  const via = cfg.nodes[0] as string;
  const lists = await Promise.all(
    [
      "/cluster/sdn/zones",
      "/cluster/sdn/vnets",
      `/cluster/sdn/vnets/${cfg.network.vnet}/subnets`,
    ].map((p) =>
      pve<Record<string, unknown>[]>(via, p, ["--pending", "1"]).catch((e: Error) => {
        // The VNet may not exist yet; then it has no subnets to be pending.
        if (p.endsWith("/subnets") && isNotFound("vnet", cfg.network.vnet, e.message)) return [];
        throw e;
      }),
    ),
  );
  return pendingSdn(cfg.network, lists.flat());
}

async function check(cfg: WorkersConfig): Promise<string[]> {
  const net = cfg.network;
  const via = cfg.nodes[0] as string;
  const problems: string[] = [];

  const zone = await sdnObject(via, `/cluster/sdn/zones/${net.zone}`, "zone", net.zone);
  if (!zone) problems.push(`SDN zone ${net.zone} is missing`);
  else problems.push(...zoneProblems(net, cfg.nodes, zone));
  const vnet = await sdnObject(via, `/cluster/sdn/vnets/${net.vnet}`, "vnet", net.vnet);
  if (!vnet) problems.push(`VNet ${net.vnet} is missing`);
  else if (vnet.zone !== net.zone) problems.push(`VNet ${net.vnet} is in zone ${vnet.zone}`);
  if (vnet) {
    const sub = await sdnObject(
      via,
      `/cluster/sdn/vnets/${net.vnet}/subnets/${subnetId(cfg)}`,
      "subnet",
      subnetId(cfg),
    );
    if (!sub) problems.push(`subnet ${net.subnet} is missing`);
    else problems.push(...subnetProblems(net, sub));
  }
  problems.push(...(await sdnPending(cfg)));

  const clusterFw = await readFile(via, "/etc/pve/firewall/cluster.fw");
  if (fwOptions(clusterFw).enable !== "1") problems.push("datacenter firewall is not enabled");
  problems.push(...groupState(net, clusterFw));

  for (const node of cfg.nodes) {
    const opts = await pve<Record<string, unknown>>(node, `/nodes/${node}/firewall/options`);
    if (Number(opts.nftables) === 1) {
      problems.push(`${node}: nftables firewall is on; it drops SDN DHCP (runbook), use iptables`);
    }
    if (opts.enable !== undefined && Number(opts.enable) !== 1)
      problems.push(`${node}: host firewall is disabled`);
    const status = await must(node, ["pve-firewall", "status"]);
    if (!firewallRunning(status)) problems.push(`${node}: pve-firewall is ${status.trim()}`);
    const zoneDns = await ssh(node, ["systemctl", "is-active", `dnsmasq@${net.zone}`]);
    if (zoneDns.out.trim() !== "active") {
      const why = zoneDns.out.trim() || `no state (${zoneDns.err.trim()})`;
      problems.push(`${node}: dnsmasq@${net.zone} is ${why}`);
    }
    for (const q of ["is-enabled", "is-active"] as const) {
      const r = await ssh(node, ["systemctl", q, "dnsmasq"]);
      const p = stockDnsmasqProblem(q, r.out, r.err);
      if (p) problems.push(`${node}: ${p}`);
    }
    problems.push(
      ...hostRuleState(net, await readFile(node, `/etc/pve/nodes/${node}/host.fw`), node).problems,
    );

    // The files say what should be enforced; the compiled rules say what is.
    // Only the host drop is checked here: Proxmox compiles a security group
    // only on a node where a guest uses it, so its chain proves nothing on a
    // node with no worker yet. A VM's own firewall is what vmFirewallProblems
    // checks; the dispatcher calls it before starting a worker once the start
    // path exists (P2.3).
    for (const [tool, family] of [
      ["iptables-save", "IPv4"],
      ["ip6tables-save", "IPv6"],
    ] as const) {
      if (!hostDropCompiled(net.vnet, await must(node, [tool]))) {
        problems.push(`${node}: ${family} host drop on ${net.vnet} is not compiled`);
      }
    }
  }
  return problems;
}

async function apply(cfg: WorkersConfig): Promise<void> {
  const net = cfg.network;
  const via = cfg.nodes[0] as string;
  let sdnChanged = false;
  const step = (s: string) => log(`- ${s}`);

  for (const node of cfg.nodes) {
    step(`${node}: dnsmasq installed, stock service off`);
    await must(node, [
      "sh",
      "-c",
      "DEBIAN_FRONTEND=noninteractive apt-get install -y -q dnsmasq >/dev/null",
    ]);
    await must(node, ["systemctl", "disable", "--now", "dnsmasq"]);
    const opts = await pve<Record<string, unknown>>(node, `/nodes/${node}/firewall/options`);
    if (Number(opts.nftables) === 1) {
      step(`${node}: nftables firewall off`);
      await must(node, ["pvesh", "set", `/nodes/${node}/firewall/options`, "--delete", "nftables"]);
    }
  }

  // An existing zone, VNet or subnet that differs from config is reported by
  // check and changed by hand: changing one reloads every node's networking.
  if (!(await sdnObject(via, `/cluster/sdn/zones/${net.zone}`, "zone", net.zone))) {
    step(`create zone ${net.zone}`);
    await must(via, [
      "pvesh",
      "create",
      "/cluster/sdn/zones",
      "--zone",
      net.zone,
      "--type",
      "simple",
      "--nodes",
      cfg.nodes.join(","),
      "--dhcp",
      "dnsmasq",
      "--ipam",
      "pve",
    ]);
    sdnChanged = true;
  }
  if (!(await sdnObject(via, `/cluster/sdn/vnets/${net.vnet}`, "vnet", net.vnet))) {
    step(`create VNet ${net.vnet}`);
    await must(via, [
      "pvesh",
      "create",
      "/cluster/sdn/vnets",
      "--vnet",
      net.vnet,
      "--zone",
      net.zone,
    ]);
    sdnChanged = true;
  }
  const subPath = `/cluster/sdn/vnets/${net.vnet}/subnets`;
  if (!(await sdnObject(via, `${subPath}/${subnetId(cfg)}`, "subnet", subnetId(cfg)))) {
    step(`create subnet ${net.subnet}`);
    await must(via, [
      "pvesh",
      "create",
      subPath,
      "--subnet",
      net.subnet,
      "--type",
      "subnet",
      "--gateway",
      net.gateway,
      "--snat",
      "1",
      "--dhcp-dns-server",
      net.dnsServer,
      "--dhcp-range",
      `start-address=${net.dhcpRange.start},end-address=${net.dhcpRange.end}`,
    ]);
    sdnChanged = true;
  }
  // Pending changes left by an earlier run that stopped before applying count too.
  if (sdnChanged || (await sdnPending(cfg)).length > 0) {
    step("apply SDN (reloads networking on every node)");
    await must(via, ["pvesh", "set", "/cluster/sdn"]);
  }

  const clusterFw = await readFile(via, "/etc/pve/firewall/cluster.fw");
  const header = `[group ${net.securityGroup}]`;
  if (!hasSection(clusterFw, header)) {
    step(`create security group ${net.securityGroup}`);
    await must(via, [
      "pvesh",
      "create",
      "/cluster/firewall/groups",
      "--group",
      net.securityGroup,
      "--comment",
      "agent-factory worker VMs (config/factory.yaml)",
    ]);
  }
  if (groupState(net, clusterFw).length > 0) {
    step(`rewrite security group ${net.securityGroup}`);
    const old = fwSection(clusterFw, header).map((_, i) => i);
    for (const a of replaceRulesArgs(
      `/cluster/firewall/groups/${net.securityGroup}`,
      old,
      groupRules(net),
    )) {
      await must(via, ["pvesh", ...a]);
    }
  }

  for (const node of cfg.nodes) {
    const state = hostRuleState(net, await readFile(node, `/etc/pve/nodes/${node}/host.fw`), node);
    if (state.problems.length === 0) continue;
    step(`${node}: rewrite host rules`);
    for (const a of replaceRulesArgs(
      `/nodes/${node}/firewall/rules`,
      state.positions,
      hostRules(net),
    )) {
      await must(node, ["pvesh", ...a]);
    }
  }
}

/** The firewall daemon compiles rules on a 10 s cycle. */
const COMPILED_MS = 12_000;

export async function main([mode]: string[], compiledMs = COMPILED_MS): Promise<number> {
  if (mode !== "check" && mode !== "apply") {
    console.error("usage: bun infra/proxmox/network.ts check|apply");
    return 2;
  }
  const cfg = parseWorkersConfig((await readConfig("factory.yaml")).workers);
  if (mode === "apply") {
    await apply(cfg);
    await Bun.sleep(compiledMs);
  }
  const problems = await check(cfg);
  for (const p of problems) log(`PROBLEM ${p}`);
  log(`worker network problems: ${problems.length}`);
  return problems.length > 0 ? 1 : 0;
}

if (import.meta.main) run((argv) => main(argv));
