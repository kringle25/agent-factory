/**
 * Worker network isolation (D4, architecture section 15): what the firewall
 * on the worker nodes must contain, read from config/factory.yaml, compared
 * with what Proxmox actually holds, and turned into pvesh commands.
 *
 * Two layers, each proven to block on its own:
 * - a cluster security group on every worker VM: the allowlist, then a drop
 *   of every blocked IPv4 range (LAN, carrier-grade NAT, link-local and other workers)
 *   and of all IPv6, which the worker subnet does not have;
 * - a host rule on every worker node: input arriving on the worker VNet is
 *   dropped except DHCP, so a worker cannot reach the node it runs on. It
 *   matches the interface, not a source address, so it holds for IPv6
 *   link-local and for a forged source.
 *
 * Both run on the iptables firewall. The nftables backend (a Proxmox tech
 * preview) drops SDN DHCP as invalid conntrack before any rule is read, so
 * the VNet firewall it would enable is not used (measured 2026-12-12).
 */

type Proto = "tcp" | "udp";

interface AllowEntry {
  name: string;
  dest: string[];
  proto: Proto;
  port: number;
}

export interface WorkerNetwork {
  zone: string;
  vnet: string;
  subnet: string;
  gateway: string;
  dhcpRange: { start: string; end: string };
  dnsServer: string;
  securityGroup: string;
  blockedRanges: string[];
  allowlist: AllowEntry[];
  /** What only the VM reaches that a template is built in, beside the allowlist. */
  buildAllowlist: AllowEntry[];
  /**
   * What a worker that checks merged work on the target's staging site reaches, beside the
   * allowlist, once its own tests have passed and only for the site's tests (`recheck.ts`).
   */
  recheckAllowlist: AllowEntry[];
  /** What the worker proof asks from inside a worker (`reach.ts`). */
  proof: {
    /** A server on the internet with a publicly trusted certificate. */
    internet: string;
    /**
     * A name that the world's DNS has the site's own public address for. The
     * router leads that one back in, to the reverse proxy, so it is closed too.
     */
    home: string;
    /** TCP ports on the LAN that no worker may get an answer from. */
    closed: { name: string; dest: string; port: number }[];
  };
}

export interface WorkersConfig {
  nodes: string[];
  pool: string;
  storage: string;
  network: WorkerNetwork;
}

/** One firewall rule as Proxmox stores it, top to bottom. */
export interface FwRule {
  direction: "IN" | "OUT" | "GROUP";
  /** ACCEPT, DROP or REJECT; for a GROUP line, the group name. */
  action: string;
  enabled: boolean;
  iface?: string;
  source?: string;
  dest?: string;
  proto?: string;
  dport?: string;
  comment?: string;
  /** For a rule this code does not manage: its options, unparsed. */
  other?: string;
}

/** Every rule this code writes carries this comment prefix. */
export const MANAGED = "agent-factory: ";

export class ConfigError extends Error {
  override name = "ConfigError";
}

// ---------------------------------------------------------------------------
// Addresses

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIpv4(s: string): boolean {
  return IPV4.test(s);
}

function ipToInt(ip: string): number {
  return ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
}

/** A CIDR whose address is the network address of its prefix. */
export function parseCidr(cidr: string): { base: number; size: number } | null {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(cidr);
  if (!m?.[1] || !m[2] || !isIpv4(m[1])) return null;
  const prefix = Number(m[2]);
  if (prefix > 32) return null;
  const size = 2 ** (32 - prefix);
  const base = ipToInt(m[1]);
  if (base % size !== 0) return null;
  return { base, size };
}

export function inCidr(ip: string, cidr: string): boolean {
  const c = parseCidr(cidr);
  if (!c || !isIpv4(ip)) return false;
  const n = ipToInt(ip);
  return n >= c.base && n < c.base + c.size;
}

function cidrInside(inner: string, outer: string): boolean {
  const i = parseCidr(inner);
  const o = parseCidr(outer);
  if (!i || !o) return false;
  return i.base >= o.base && i.base + i.size <= o.base + o.size;
}

// ---------------------------------------------------------------------------
// Config

function need<T>(cond: T, path: string, what: string): asserts cond {
  if (!cond) throw new ConfigError(`workers.${path}: ${what}`);
}

function str(v: unknown, path: string, pattern?: RegExp): string {
  need(typeof v === "string" && v.length > 0, path, "must be a non-empty string");
  if (pattern) need(pattern.test(v as string), path, `must match ${pattern}`);
  return v as string;
}

function ip(v: unknown, path: string): string {
  const s = str(v, path);
  need(isIpv4(s), path, `"${s}" is not an IPv4 address`);
  return s;
}

function cidr(v: unknown, path: string): string {
  const s = str(v, path);
  need(parseCidr(s), path, `"${s}" is not a network CIDR`);
  return s;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;
// Proxmox SDN zone and VNet ids: a letter, then letters and digits, 8 at most.
const SDN_ID = /^[a-z][a-z0-9]{0,7}$/;
// A rule comment: no `#`, newline or pipe (they would corrupt the .fw line),
// and no space at either end (Proxmox trims it, so it would read as drift).
const COMMENT = /^[^#\n|\s]([^#\n|]*[^#\n|\s])?$/;

/** Validates the `workers` block of config/factory.yaml. Throws ConfigError naming the field. */
export function parseWorkersConfig(raw: unknown): WorkersConfig {
  need(raw && typeof raw === "object", "", "missing workers block");
  const w = raw as Record<string, unknown>;
  need(Array.isArray(w.nodes) && w.nodes.length > 0, "nodes", "must list at least one node");
  const nodes = (w.nodes as unknown[]).map((n, i) => str(n, `nodes[${i}]`, NAME));
  need(new Set(nodes).size === nodes.length, "nodes", "lists a node twice");

  const n = w.network as Record<string, unknown> | undefined;
  need(n && typeof n === "object", "network", "missing");
  const subnet = cidr(n.subnet, "network.subnet");
  const gateway = ip(n.gateway, "network.gateway");
  need(inCidr(gateway, subnet), "network.gateway", `${gateway} is outside ${subnet}`);

  const r = n.dhcp_range as Record<string, unknown> | undefined;
  need(r && typeof r === "object", "network.dhcp_range", "missing");
  const start = ip(r.start, "network.dhcp_range.start");
  const end = ip(r.end, "network.dhcp_range.end");
  need(
    inCidr(start, subnet) && inCidr(end, subnet),
    "network.dhcp_range",
    `must sit inside ${subnet}`,
  );
  need(ipToInt(start) <= ipToInt(end), "network.dhcp_range", "start is after end");
  need(
    !(ipToInt(gateway) >= ipToInt(start) && ipToInt(gateway) <= ipToInt(end)),
    "network.dhcp_range",
    `contains the gateway ${gateway}`,
  );

  need(
    Array.isArray(n.blocked_ranges) && n.blocked_ranges.length > 0,
    "network.blocked_ranges",
    "must list at least one range",
  );
  const blockedRanges = (n.blocked_ranges as unknown[]).map((c, i) =>
    cidr(c, `network.blocked_ranges[${i}]`),
  );
  // The worker subnet itself must be blocked, or one worker can reach another.
  need(
    blockedRanges.some((b) => cidrInside(subnet, b)),
    "network.blocked_ranges",
    `no range covers the worker subnet ${subnet}`,
  );

  /** Each entry of a list: its path and fields, with a name and a port. */
  const entries = (raw: unknown, path: string) => {
    need(Array.isArray(raw), path, "must be a list");
    return (raw as unknown[]).map((e, i) => {
      const p = `${path}[${i}]`;
      need(e && typeof e === "object", p, "must be an object");
      const o = e as Record<string, unknown>;
      const name = str(o.name, `${p}.name`, COMMENT);
      need(
        Number.isInteger(o.port) && (o.port as number) >= 1 && (o.port as number) <= 65535,
        `${p}.port`,
        "must be an integer from 1 to 65535",
      );
      return { p, o, name, port: o.port as number };
    });
  };
  /** An address on the LAN, which the drops are about. */
  const lan = (v: unknown, at: string, path: string): string => {
    const d = ip(v, at);
    // An entry for an address no range blocks does nothing and hides a typo.
    need(
      blockedRanges.some((b) => inCidr(d, b)),
      path,
      `${d} is not in any blocked range, so the entry does nothing`,
    );
    need(!inCidr(d, subnet), path, `${d} is inside the worker subnet`);
    return d;
  };
  const allowed = (raw: unknown, path: string): AllowEntry[] =>
    entries(raw, path).map(({ p, o, name, port }) => {
      need(
        Array.isArray(o.dest) && o.dest.length > 0,
        `${p}.dest`,
        "must list at least one address",
      );
      const dest = (o.dest as unknown[]).map((d, j) => lan(d, `${p}.dest[${j}]`, `${p}.dest`));
      need(o.proto === "tcp" || o.proto === "udp", `${p}.proto`, "must be tcp or udp");
      return { name, dest, proto: o.proto as Proto, port };
    });
  const allowlist = allowed(n.allowlist, "network.allowlist");
  const buildAllowlist = allowed(n.build_allowlist, "network.build_allowlist");
  // A factory whose targets have no staging site to check leaves it out. Only tcp: the proof
  // below shows a tcp port closed to every other worker, and has no way to show that of udp.
  const recheckAllowlist =
    n.recheck_allowlist === undefined
      ? []
      : allowed(n.recheck_allowlist, "network.recheck_allowlist");
  for (const [i, e] of recheckAllowlist.entries())
    need(e.proto === "tcp", `network.recheck_allowlist[${i}].proto`, "must be tcp");

  const proof = n.proof as Record<string, unknown> | undefined;
  need(proof && typeof proof === "object", "network.proof", "missing");
  const internet = str(proof.internet, "network.proof.internet", /^https:\/\/[a-z0-9.-]+\/$/);
  const home = str(proof.home, "network.proof.home", /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
  const closed = entries(proof.closed, "network.proof.closed").map(({ p, o, name, port }) => {
    const dest = lan(o.dest, `${p}.dest`, `${p}.dest`);
    need(
      !allowlist.some((e) => e.proto === "tcp" && e.port === port && e.dest.includes(dest)),
      p,
      `the allowlist opens tcp ${port} of ${dest}`,
    );
    return { name, dest, port };
  });
  need(closed.length > 0, "network.proof.closed", "must list at least one address");
  // What workers lost to the build VM is what would come back by mistake.
  for (const [list, who] of [
    [buildAllowlist, "the build VM"],
    [recheckAllowlist, "a worker checking the staging site"],
  ] as const)
    for (const e of list.filter((b) => b.proto === "tcp"))
      for (const d of e.dest)
        need(
          closed.some((c) => c.dest === d && c.port === e.port),
          "network.proof.closed",
          `lacks tcp ${e.port} of ${d}, which only ${who} reaches`,
        );

  const dnsServer = ip(n.dns_server, "network.dns_server");
  // DHCP hands workers this resolver; if the group blocks it, nothing resolves.
  need(
    blockedRanges.every((b) => !inCidr(dnsServer, b)) ||
      allowlist.some((e) => e.proto === "udp" && e.port === 53 && e.dest.includes(dnsServer)),
    "network.dns_server",
    `${dnsServer} is blocked and no udp 53 allowlist entry names it`,
  );

  return {
    nodes,
    pool: str(w.pool, "pool", NAME),
    storage: str(w.storage, "storage", NAME),
    network: {
      zone: str(n.zone, "network.zone", SDN_ID),
      vnet: str(n.vnet, "network.vnet", SDN_ID),
      subnet,
      gateway,
      dhcpRange: { start, end },
      dnsServer,
      securityGroup: str(n.security_group, "network.security_group", NAME),
      blockedRanges,
      allowlist,
      buildAllowlist,
      recheckAllowlist,
      proof: { internet, home, closed },
    },
  };
}

// ---------------------------------------------------------------------------
// Desired rules

const accept = (e: AllowEntry): FwRule => ({
  direction: "OUT",
  action: "ACCEPT",
  enabled: true,
  dest: e.dest.join(","),
  proto: e.proto,
  dport: String(e.port),
  comment: MANAGED + e.name,
});

/**
 * What the VM that a template is built in has above the group, as the API takes
 * it. `vmFirewallProblems` refuses to start a worker that still has one.
 */
export const buildRules = (net: WorkerNetwork): Record<string, string | number>[] =>
  net.buildAllowlist.map(accept).map(({ direction, enabled: _, ...rule }) => ({
    type: direction.toLowerCase(),
    ...(rule as Record<string, string>),
    enable: 1,
  }));

/**
 * What a worker checking the staging site gets above the group, once its own tests have passed
 * (`recheck.ts`). The group comes first while it starts, as `vmFirewallProblems` asks.
 */
export const recheckRules = (net: WorkerNetwork): Record<string, string | number>[] =>
  net.recheckAllowlist.map(accept).map(({ direction, enabled: _, ...rule }) => ({
    type: direction.toLowerCase(),
    ...(rule as Record<string, string>),
    enable: 1,
  }));

/** The security group, top to bottom: each allowlist entry, then the drops. */
export function groupRules(net: WorkerNetwork): FwRule[] {
  return [
    ...net.allowlist.map(accept),
    {
      direction: "OUT",
      action: "DROP",
      enabled: true,
      dest: net.blockedRanges.join(","),
      comment: `${MANAGED}no LAN, CGNAT, link-local or other workers`,
    },
    {
      direction: "OUT",
      action: "DROP",
      enabled: true,
      dest: "::/0",
      comment: `${MANAGED}no IPv6, the worker subnet has none`,
    },
  ];
}

/** The rules every worker node carries above any other, top to bottom. */
export function hostRules(net: WorkerNetwork): FwRule[] {
  return [
    {
      direction: "IN",
      action: "ACCEPT",
      enabled: true,
      iface: net.vnet,
      proto: "udp",
      dport: "67",
      comment: `${MANAGED}worker DHCP`,
    },
    {
      direction: "IN",
      action: "DROP",
      enabled: true,
      iface: net.vnet,
      comment: `${MANAGED}workers never reach this node`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Reading what Proxmox holds

const OPTION_KEYS: Record<string, keyof FwRule> = {
  "-i": "iface",
  "-source": "source",
  "-dest": "dest",
  "-p": "proto",
  "-dport": "dport",
};

/** Splits a rule line into its enabled flag, direction, action, options and comment. */
function splitRule(line: string): {
  enabled: boolean;
  direction: FwRule["direction"];
  action: string;
  options: string[];
  comment?: string;
} {
  let body = line.trim();
  // A leading `|` is how Proxmox stores a disabled rule, which is also what
  // the API creates when `--enable 1` is left out.
  const enabled = !body.startsWith("|");
  if (!enabled) body = body.slice(1).trim();
  let comment: string | undefined;
  const hash = body.indexOf("#");
  if (hash >= 0) {
    comment = body.slice(hash + 1).trim();
    body = body.slice(0, hash).trim();
  }
  const [direction, action, ...options] = body.split(/\s+/);
  if (direction !== "IN" && direction !== "OUT" && direction !== "GROUP") {
    throw new Error(`unrecognised firewall rule: ${line}`);
  }
  if (!action) throw new Error(`firewall rule without an action: ${line}`);
  return comment
    ? { enabled, direction, action, options, comment }
    : { enabled, direction, action, options };
}

/**
 * Parses one rule line in full. Throws on an option this code does not model,
 * because skipping it would make two different rules look equal; use it only
 * for rules this code wrote.
 */
export function parseRuleLine(line: string): FwRule {
  const { options, ...rule } = splitRule(line);
  for (let i = 0; i < options.length; i += 2) {
    const key = options[i] ?? "";
    const value = options[i + 1];
    const field = OPTION_KEYS[key];
    if (!field || value === undefined) throw new Error(`unsupported option ${key} in: ${line}`);
    (rule as unknown as Record<string, string>)[field] = value;
  }
  return rule;
}

/**
 * Every rule of a section, in order. A rule whose options this code models is
 * parsed in full, so it compares field by field; any other (`-log`, `-sport`,
 * `-icmp-type`) keeps its options as text, so it is read, never refused. A
 * managed rule edited to carry such an option then reads as drift, which
 * apply replaces.
 */
export function readRules(lines: string[]): { pos: number; rule: FwRule; managed: boolean }[] {
  return lines.map((line, pos) => {
    const split = splitRule(line);
    const managed = split.comment?.startsWith(MANAGED) ?? false;
    const { options, ...rest } = split;
    if (options.every((o, i) => i % 2 === 1 || (OPTION_KEYS[o] && options[i + 1] !== undefined))) {
      return { pos, rule: parseRuleLine(line), managed };
    }
    const rule: FwRule = options.length > 0 ? { ...rest, other: options.join(" ") } : rest;
    return { pos, rule, managed };
  });
}

/** The rule lines of one `[section]` of a .fw file (`[RULES]`, `[group name]`). */
export function fwSection(text: string, header: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    // A section header may carry a comment: `[group agent-egress] # ...`.
    const head = /^(\[[^\]]*\])\s*(#.*)?$/.exec(line);
    if (head?.[1]) {
      inside = head[1].toLowerCase() === header.toLowerCase();
      continue;
    }
    if (!inside || line === "" || line.startsWith("#")) continue;
    out.push(line);
  }
  return out;
}

/** Whether a .fw file has the section at all (an empty section is still there). */
export function hasSection(text: string, header: string): boolean {
  return text
    .split("\n")
    .some(
      (raw) =>
        /^(\[[^\]]*\])\s*(#.*)?$/.exec(raw.trim())?.[1]?.toLowerCase() === header.toLowerCase(),
    );
}

/** The `[OPTIONS]` of a .fw file as key/value pairs. */
export function fwOptions(text: string): Record<string, string> {
  const opts: Record<string, string> = {};
  for (const line of fwSection(text, "[OPTIONS]")) {
    const m = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (m?.[1]) opts[m[1]] = (m[2] ?? "").trim();
  }
  return opts;
}

function describe(r: FwRule): string {
  const parts = [r.enabled ? "" : "(disabled) ", r.direction, " ", r.action];
  for (const k of ["iface", "source", "dest", "proto", "dport", "other"] as const) {
    if (r[k] !== undefined) parts.push(` ${k}=${r[k]}`);
  }
  return parts.join("");
}

/** Differences between two ordered rule lists. Empty means identical. */
export function compareRules(want: FwRule[], have: FwRule[], where: string): string[] {
  const problems: string[] = [];
  const len = Math.max(want.length, have.length);
  for (let i = 0; i < len; i++) {
    const w = want[i];
    const h = have[i];
    if (!w) {
      problems.push(`${where} rule ${i}: unexpected ${describe(h as FwRule)}`);
    } else if (!h) {
      problems.push(`${where} rule ${i}: missing ${describe(w)}`);
    } else if (describe(w) !== describe(h)) {
      problems.push(`${where} rule ${i}: want ${describe(w)}, have ${describe(h)}`);
    } else if ((w.comment ?? "") !== (h.comment ?? "")) {
      // Managed rules are found by their comment, so a wrong one is drift too.
      problems.push(
        `${where} rule ${i}: comment is "${h.comment ?? ""}", want "${w.comment ?? ""}"`,
      );
    }
  }
  return problems;
}

/**
 * A node's host rules against the plan: the managed rules must be exactly
 * `hostRules`, and must be the first rules of the file, contiguous, so no
 * other rule can accept worker traffic before the drop. `positions` are the
 * managed rules' current places, for a rewrite.
 */
export function hostRuleState(
  net: WorkerNetwork,
  hostFw: string,
  node: string,
): { problems: string[]; positions: number[] } {
  const rules = readRules(fwSection(hostFw, "[RULES]"));
  const managed = rules.filter((r) => r.managed);
  const problems = compareRules(
    hostRules(net),
    managed.map((m) => m.rule),
    `${node} host`,
  );
  if (!managed.every((m, i) => m.pos === i)) {
    problems.push(`${node} host: managed rules are not the first rules of the file`);
  }
  return { problems, positions: managed.map((m) => m.pos) };
}

/** The security group against the plan. Every rule in it counts, managed or not. */
export function groupState(net: WorkerNetwork, clusterFw: string): string[] {
  const header = `[group ${net.securityGroup}]`;
  if (!hasSection(clusterFw, header)) return [`security group ${net.securityGroup} is missing`];
  const have = readRules(fwSection(clusterFw, header)).map((r) => r.rule);
  return compareRules(groupRules(net), have, `group ${net.securityGroup}`);
}

/** The SDN zone against the plan, given `pvesh get /cluster/sdn/zones/<zone>`. */
export function zoneProblems(
  net: WorkerNetwork,
  nodes: string[],
  zone: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  if (zone.type !== "simple") out.push(`zone ${net.zone} is ${zone.type}, not simple`);
  if (zone.dhcp !== "dnsmasq") out.push(`zone ${net.zone} has no dnsmasq DHCP`);
  if (zone.ipam !== "pve") out.push(`zone ${net.zone} IPAM is ${zone.ipam}, not pve`);
  const zn = String(zone.nodes ?? "")
    .split(",")
    .filter(Boolean)
    .sort();
  if (zn.join(",") !== [...nodes].sort().join(",")) {
    out.push(`zone ${net.zone} nodes are [${zn}], config says [${nodes}]`);
  }
  return out;
}

/** The subnet against the plan, given `pvesh get .../subnets/<id>`. */
export function subnetProblems(net: WorkerNetwork, sub: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (sub.gateway !== net.gateway)
    out.push(`subnet gateway is ${sub.gateway}, config says ${net.gateway}`);
  if (Number(sub.snat) !== 1) out.push("subnet SNAT is off");
  if (sub["dhcp-dns-server"] !== net.dnsServer) {
    out.push(`subnet DHCP DNS server is ${sub["dhcp-dns-server"]}, config says ${net.dnsServer}`);
  }
  const ranges = Array.isArray(sub["dhcp-range"])
    ? (sub["dhcp-range"] as Record<string, unknown>[])
    : [];
  const got = ranges.map((r) => `${r["start-address"]}-${r["end-address"]}`).join(",");
  const want = `${net.dhcpRange.start}-${net.dhcpRange.end}`;
  if (got !== want) out.push(`subnet DHCP range is ${got || "none"}, config says ${want}`);
  return out;
}

/**
 * SDN objects of this network with changes not yet applied, from the
 * `--pending 1` listings of zones, VNets and subnets. Proxmox marks such an
 * object with a `state` field (new, changed, deleted).
 */
export function pendingSdn(net: WorkerNetwork, listings: Record<string, unknown>[]): string[] {
  const ours = new Set([net.zone, net.vnet, `${net.zone}-${net.subnet.replace("/", "-")}`]);
  return listings
    .filter((o) => o.state !== undefined && ours.has(String(o.subnet ?? o.vnet ?? o.zone)))
    .map((o) => `${o.type ?? "sdn"} ${o.subnet ?? o.vnet ?? o.zone} is ${o.state}, not applied`);
}

/**
 * Why a worker VM must not start yet, given its firewall file and its config
 * (`qm config` as key/value). Empty means its isolation is in place.
 */
export function vmFirewallProblems(
  net: WorkerNetwork,
  vmFw: string,
  vmConfig: Record<string, string>,
): string[] {
  const problems: string[] = [];
  for (const k of Object.keys(vmConfig)
    .filter((k) => /^hostpci\d+$/.test(k))
    .sort()) {
    problems.push(`${k} passes a host device through, which bypasses the VNet and its firewall`);
  }
  if (vmConfig.args) problems.push("args passes raw QEMU options, which can add a NIC");
  const nics = Object.keys(vmConfig).filter((k) => /^net\d+$/.test(k));
  if (nics.length === 0) problems.push("the VM has no network interface");
  // Every NIC, not just net0: one more on the LAN bridge bypasses everything.
  for (const k of nics.sort()) {
    const line = vmConfig[k] ?? "";
    if (!/(^|,)firewall=1(,|$)/.test(line)) problems.push(`${k} does not have firewall=1`);
    if (!new RegExp(`(^|,)bridge=${net.vnet}(,|$)`).test(line)) {
      problems.push(`${k} is not on bridge ${net.vnet}`);
    }
  }
  const opts = fwOptions(vmFw);
  if (opts.enable !== "1") problems.push("firewall is not enabled (enable: 1)");
  if (opts.policy_in !== "DROP") problems.push("policy_in is not DROP");
  // The group must be the first enabled rule that can pass outbound traffic,
  // or an earlier OUT ACCEPT opens what the group closes. It must also carry
  // no options: a group scoped to one interface (`-i net0`) leaves every
  // other NIC to the rules below it and to policy_out.
  const first = readRules(fwSection(vmFw, "[RULES]"))
    .map((r) => r.rule)
    .find((r) => r.enabled && r.direction !== "IN");
  const whole = first?.iface === undefined && first?.other === undefined;
  if (first?.direction !== "GROUP" || first.action !== net.securityGroup || !whole) {
    problems.push(
      `security group ${net.securityGroup} is not the first enabled outbound rule` +
        (first ? ` (first is ${describe(first)})` : " (none is attached and enabled)"),
    );
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Commands

/**
 * pvesh arguments that create `rule` at `path`. Proxmox always inserts a new
 * rule at the top (it ignores `--pos` on create, measured 2026-12-12).
 * `--enable 1` is always passed: without it Proxmox stores the rule disabled.
 */
export function createRuleArgs(path: string, rule: FwRule): string[] {
  if (rule.direction === "GROUP") {
    return ["create", path, "--type", "group", "--action", rule.action, "--enable", "1"];
  }
  const args = ["create", path, "--type", rule.direction.toLowerCase(), "--action", rule.action];
  if (rule.iface) args.push("--iface", rule.iface);
  if (rule.source) args.push("--source", rule.source);
  if (rule.dest) args.push("--dest", rule.dest);
  if (rule.proto) args.push("--proto", rule.proto);
  if (rule.dport) args.push("--dport", rule.dport);
  if (rule.comment) args.push("--comment", rule.comment);
  args.push("--enable", "1");
  return args;
}

/**
 * Commands that put `want` at the top of `path` and remove the old rules at
 * `oldPositions`. The new rules are created first, bottom up (each lands at
 * the top), so the drop is in place before any old rule goes: a failure part
 * way leaves rules duplicated, never missing. The old rules have then moved
 * down by `want.length` and are deleted highest first, so the rest keep
 * their numbers.
 */
export function replaceRulesArgs(path: string, oldPositions: number[], want: FwRule[]): string[][] {
  const add = [...want].reverse().map((r) => createRuleArgs(path, r));
  const del = [...oldPositions]
    .sort((a, b) => b - a)
    .map((pos) => ["delete", `${path}/${pos + want.length}`]);
  return [...add, ...del];
}

// ---------------------------------------------------------------------------
// Reading command output (each matched in tests against output in PVE 9.3's own shape)

/**
 * Splits remote output from the exit-code marker the remote shell prints
 * after the command. Null means no marker: SSH itself failed, which must
 * never be read as the command's answer.
 */
export function splitMarked(raw: string, marker: string): { code: number; out: string } | null {
  const at = raw.lastIndexOf(`\n${marker}`);
  if (at < 0) return null;
  // Digits only: Number("") is 0, which would read a cut-off marker as success.
  const tail = raw.slice(at + 1 + marker.length).trim();
  return { code: /^\d+$/.test(tail) ? Number(tail) : Number.NaN, out: raw.slice(0, at) };
}

/** Whether pvesh's stderr is its own "this object does not exist" answer. */
export function isNotFound(kind: "zone" | "vnet" | "subnet", id: string, stderr: string): boolean {
  return stderr.includes(`could not find ${kind} '${id}'`);
}

/** Whether `pve-firewall status` says the firewall is enabled and running. */
export function firewallRunning(status: string): boolean {
  return /^Status: enabled\/running$/m.test(status);
}

/** Whether an iptables-save or ip6tables-save dump holds the compiled host drop. */
export function hostDropCompiled(vnet: string, saved: string): boolean {
  return saved.split("\n").some((l) => l.trim() === `-A PVEFW-HOST-IN -i ${vnet} -j DROP`);
}

const STOCK_OK: Record<"is-enabled" | "is-active", string[]> = {
  "is-enabled": ["disabled", "masked", "not-found"],
  "is-active": ["inactive", "failed"],
};

/**
 * The stock dnsmasq service must be off, or it fights the zone's dnsmasq for
 * the DHCP port. systemctl prints the state on stdout and exits non-zero for
 * normal states, so the state itself is read: only known off states pass,
 * and no answer at all is an error, not a pass.
 */
export function stockDnsmasqProblem(
  query: "is-enabled" | "is-active",
  stdout: string,
  stderr: string,
): string | null {
  const state = stdout.trim();
  if (state === "") throw new Error(`systemctl ${query} dnsmasq gave no state: ${stderr.trim()}`);
  return STOCK_OK[query].includes(state)
    ? null
    : `the stock dnsmasq service is ${state} (${query})`;
}
