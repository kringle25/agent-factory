import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  buildRules,
  ConfigError,
  compareRules,
  createRuleArgs,
  type FwRule,
  firewallRunning,
  fwOptions,
  fwSection,
  groupRules,
  groupState,
  hasSection,
  hostDropCompiled,
  hostRuleState,
  hostRules,
  inCidr,
  isIpv4,
  isNotFound,
  MANAGED,
  parseCidr,
  parseRuleLine,
  parseWorkersConfig,
  pendingSdn,
  readRules,
  recheckRules,
  replaceRulesArgs,
  splitMarked,
  stockDnsmasqProblem,
  subnetProblems,
  vmFirewallProblems,
  zoneProblems,
} from "../proxmox/network-plan";

const FIX = join(import.meta.dir, "__fixtures__", "pve");
const read = (f: string) => Bun.file(join(FIX, f)).text();
const repoConfig = async () =>
  Bun.YAML.parse(
    await Bun.file(join(import.meta.dir, "../../../../config/factory.yaml")).text(),
  ) as {
    workers: unknown;
  };

// A valid raw workers block; each test breaks one field.
type Json = string | number | boolean | Json[] | { [k: string]: Json };

function raw(): { [k: string]: Json } {
  return {
    nodes: ["pve2", "pve1"],
    pool: "agent-factory",
    storage: "local-lvm",
    network: {
      zone: "agents",
      vnet: "agents",
      subnet: "10.99.0.0/24",
      gateway: "10.99.0.1",
      dhcp_range: { start: "10.99.0.100", end: "10.99.0.250" },
      dns_server: "10.20.0.101",
      security_group: "agent-egress",
      blocked_ranges: ["10.0.0.0/8", "192.168.0.0/16"],
      allowlist: [
        { name: "forge", dest: ["10.20.0.107"], proto: "tcp", port: 443 },
        { name: "dns", dest: ["10.20.0.101"], proto: "udp", port: 53 },
      ],
      build_allowlist: [{ name: "proxy", dest: ["10.20.0.108"], proto: "tcp", port: 443 }],
      proof: {
        internet: "https://example.com/",
        home: "home.example.com",
        closed: [{ name: "the proxy", dest: "10.20.0.108", port: 443 }],
      },
    },
  };
}

const FORGE = { name: "forge", dest: ["10.20.0.107"], proto: "tcp", port: 443 };

/** Sets (or, with undefined, deletes) one dotted path of a fresh valid block. */
function rejects(path: string, value: Json | undefined, message: RegExp) {
  const r = raw();
  const keys = path.split(".");
  const last = keys.pop() as string;
  let at = r as Record<string, Json>;
  for (const k of keys) at = at[k] as Record<string, Json>;
  if (value === undefined) delete at[last];
  else at[last] = value;
  expect(() => parseWorkersConfig(r)).toThrow(message);
  try {
    parseWorkersConfig(r);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
  }
}

describe("addresses", () => {
  test("IPv4 and CIDR parsing", () => {
    expect(isIpv4("10.20.0.101")).toBe(true);
    expect(isIpv4("256.1.1.1")).toBe(false);
    expect(isIpv4("10.0.0")).toBe(false);
    expect(parseCidr("10.99.0.0/24")).toEqual({ base: 174260224, size: 256 });
    expect(parseCidr("10.99.0.1/24")).toBeNull(); // not a network address
    expect(parseCidr("10.99.0.0/33")).toBeNull();
    expect(parseCidr("10.99.0.0")).toBeNull();
    expect(inCidr("10.99.0.255", "10.99.0.0/24")).toBe(true);
    expect(inCidr("10.99.1.0", "10.99.0.0/24")).toBe(false);
    expect(inCidr("x", "10.99.0.0/24")).toBe(false);
  });
});

describe("parseWorkersConfig", () => {
  test("accepts the repo's own config/factory.yaml", async () => {
    const cfg = parseWorkersConfig((await repoConfig()).workers);
    expect(cfg.nodes.length).toBeGreaterThan(0);
    expect(cfg.network.allowlist.length).toBeGreaterThan(0);
  });

  test("maps a valid block", () => {
    const cfg = parseWorkersConfig(raw());
    expect(cfg.network.dhcpRange).toEqual({ start: "10.99.0.100", end: "10.99.0.250" });
    expect(cfg.network.allowlist[0]).toEqual({
      name: "forge",
      dest: ["10.20.0.107"],
      proto: "tcp",
      port: 443,
    });
  });

  test("rejects each broken field, naming it", () => {
    expect(() => parseWorkersConfig(undefined)).toThrow(/missing workers block/);
    rejects("nodes", [], /nodes: must list/);
    rejects("nodes", ["pve1", "pve1"], /lists a node twice/);
    rejects("nodes", ["PVE 5"], /nodes\[0\]/);
    rejects("network", undefined, /network: missing/);
    rejects("network.subnet", "10.99.0.1/24", /network.subnet/);
    rejects("network.gateway", "10.89.0.1", /outside 10.99.0.0\/24/);
    rejects("network.dhcp_range", undefined, /dhcp_range: missing/);
    rejects("network.dhcp_range.end", "10.89.0.9", /must sit inside/);
    rejects(
      "network.dhcp_range",
      { start: "10.99.0.200", end: "10.99.0.100" },
      /start is after end/,
    );
    rejects("network.dhcp_range.start", "10.99.0.1", /contains the gateway/);
    rejects("network.blocked_ranges", [], /blocked_ranges: must list/);
    rejects("network.blocked_ranges", ["192.168.0.0/16"], /no range covers the worker subnet/);
    rejects("network.allowlist", "x", /allowlist: must be a list/);
    rejects("network.allowlist", [7], /allowlist\[0\]: must be an object/);
    rejects("network.allowlist.0.name", "a # b", /allowlist\[0\].name/);
    rejects("network.allowlist.0.dest", [], /dest: must list/);
    rejects("network.allowlist.0.dest", ["192.168.100"], /not an IPv4/);
    rejects("network.allowlist.0.dest", ["8.8.8.8"], /not in any blocked range/);
    rejects("network.allowlist.0.dest", ["10.99.0.5"], /inside the worker subnet/);
    rejects("network.allowlist.0.proto", "icmp", /must be tcp or udp/);
    rejects("network.allowlist.0.port", 0, /1 to 65535/);
    rejects("network.allowlist.0.port", 70000, /1 to 65535/);
    rejects("network.dns_server", "dns", /dns_server/);
    rejects("pool", "", /pool: must be a non-empty string/);
    // Proxmox SDN ids: letter first, letters and digits, 8 at most.
    rejects("network.zone", "agent-zone", /network.zone/);
    rejects("network.vnet", "agentsvnet", /network.vnet/);
    // Proxmox trims comments, so an edge space would read as drift forever.
    rejects("network.allowlist.0.name", "forge ", /allowlist\[0\].name/);
    rejects("network.allowlist.0.name", "a|b", /allowlist\[0\].name/);
    rejects("network.build_allowlist", undefined, /build_allowlist: must be a list/);
    rejects("network.build_allowlist.0.port", 0, /build_allowlist\[0\].port/);
    // What only a site-checking worker reaches is proven closed to every other worker.
    rejects(
      "network.recheck_allowlist",
      [{ name: "staging", dest: ["10.20.0.110"], proto: "tcp", port: 443 }],
      /lacks tcp 443 of 10.20.0.110, which only a worker checking the staging site reaches/,
    );
    // No proof can show a udp port closed to the other workers.
    rejects(
      "network.recheck_allowlist",
      [{ name: "staging", dest: ["10.20.0.108"], proto: "udp", port: 443 }],
      /recheck_allowlist\[0\].proto: must be tcp/,
    );
    rejects(
      "network.recheck_allowlist",
      [{ name: "staging", dest: ["10.20.0.108"], proto: "tcp", port: 0 }],
      /recheck_allowlist\[0\].port/,
    );
    rejects("network.proof", undefined, /proof: missing/);
    rejects("network.proof.internet", "http://example.com/", /proof.internet/);
    rejects("network.proof.home", "home", /proof.home/);
    rejects("network.proof.closed", [], /closed: must list/);
    rejects("network.proof.closed.0.dest", "8.8.8.8", /closed\[0\].dest: 8.8.8.8 is not in any/);
    // Nothing can be both.
    rejects(
      "network.proof.closed",
      [{ name: "forge", dest: "10.20.0.107", port: 443 }],
      /allowlist opens tcp 443/,
    );
    // What only the build has is what a worker could get back by mistake.
    rejects("network.proof.closed.0.port", 444, /lacks tcp 443 of 10.20.0.108/);
    // A blocked resolver with no udp 53 entry leaves workers unable to resolve.
    rejects("network.allowlist", [FORGE], /no udp 53 allowlist entry/);
  });
});

describe("desired rules", () => {
  const net = parseWorkersConfig(raw()).network;

  test("a site-checking worker gets only its allowlist above the group, and none is the default", () => {
    expect(recheckRules(net)).toEqual([]);
    const r = raw();
    (r.network as Record<string, unknown>).recheck_allowlist = [
      { name: "staging", dest: ["10.20.0.108"], proto: "tcp", port: 443 },
    ];
    expect(recheckRules(parseWorkersConfig(r).network)).toEqual([
      {
        type: "out",
        action: "ACCEPT",
        dest: "10.20.0.108",
        proto: "tcp",
        dport: "443",
        comment: "agent-factory: staging",
        enable: 1,
      },
    ]);
  });

  test("the group: every allowlist entry, then the IPv4 drop, then the IPv6 drop", () => {
    const rules = groupRules(net);
    expect(rules.map((r) => `${r.action} ${r.dest}`)).toEqual([
      "ACCEPT 10.20.0.107",
      "ACCEPT 10.20.0.101",
      "DROP 10.0.0.0/8,192.168.0.0/16",
      "DROP ::/0",
    ]);
    expect(
      rules.every((r) => r.enabled && r.direction === "OUT" && r.comment?.startsWith(MANAGED)),
    ).toBe(true);
  });

  test("what only the build reaches is in no worker's rules", () => {
    const proxy = { dest: "10.20.0.108", proto: "tcp", dport: "443" };
    expect(buildRules(net)).toEqual([
      { type: "out", action: "ACCEPT", enable: 1, ...proxy, comment: `${MANAGED}proxy` },
    ]);
    const open = groupRules(net).filter((r) => r.action === "ACCEPT");
    expect(open.flatMap((r) => r.dest?.split(",") ?? [])).not.toContain(proxy.dest);
  });

  test("the host matches the VNet interface, so IPv6 and forged sources are covered", () => {
    expect(hostRules(net).map((r) => `${r.action} -i ${r.iface} ${r.dport ?? ""}`)).toEqual([
      "ACCEPT -i agents 67",
      "DROP -i agents ",
    ]);
    expect(hostRules(net).every((r) => r.source === undefined)).toBe(true);
  });
});

describe("reading .fw files", () => {
  const repoNet = async () => parseWorkersConfig((await repoConfig()).workers).network;

  test("the hand-made group differs from the plan in what it opens, its comments and what came later", async () => {
    const old = await read("cluster.fw");
    const net = await repoNet();
    expect(groupState(net, old)[0]).toMatch(/rule 0: want .* dport=53, have .* dest=10.20.0.107 /);
    // Without what only the build reaches now, or nobody.
    const problems = groupState(net, old.replace(/^OUT ACCEPT .*# forge.*\n/gm, ""));
    expect(problems).toHaveLength(6);
    for (const p of problems.slice(0, 3))
      expect(p).toMatch(/^group agent-egress rule \d: comment is "[^"]+", want "agent-factory: /);
    expect(problems[3]).toMatch(/rule 3: want OUT ACCEPT .* dport=8444, have OUT DROP /);
    expect(problems[4]).toMatch(/rule 4: missing OUT DROP dest=10\.0\.0\.0\/8,/);
    expect(problems[5]).toBe("group agent-egress rule 5: missing OUT DROP dest=::/0");
  });

  test("a missing group is one problem, an empty one lists every rule missing", async () => {
    const net = await repoNet();
    expect(groupState(net, "[OPTIONS]\nenable: 1\n")).toEqual([
      "security group agent-egress is missing",
    ]);
    expect(hasSection("[group agent-egress] # c\n", "[group agent-egress]")).toBe(true);
    expect(groupState(net, "[group agent-egress]\n")).toHaveLength(groupRules(net).length);
  });

  test("an unmanaged rule inside the group is drift", async () => {
    const net = await repoNet();
    const fw = (await read("cluster.fw")).replace(
      "[group agent-egress] # agent-factory worker VMs: allowlist to LAN, internet open\n",
      "[group agent-egress]\nOUT ACCEPT -log info\n",
    );
    expect(groupState(net, fw)[0]).toMatch(
      /rule 0: want OUT ACCEPT dest=.*, have OUT ACCEPT other=-log info/,
    );
  });

  test("the live host file is in sync; the first, source-matched one is not", async () => {
    const net = await repoNet();
    expect(hostRuleState(net, await read("host.fw"), "pve1")).toEqual({
      problems: [],
      positions: [0, 1],
    });
    const old = hostRuleState(net, await read("host-source.fw"), "pve1");
    expect(old.positions).toEqual([0, 1]);
    expect(old.problems).toEqual([
      "pve1 host rule 0: want IN ACCEPT iface=agents proto=udp dport=67, have IN ACCEPT source=10.99.0.0/24 proto=udp dport=67",
      "pve1 host rule 1: want IN DROP iface=agents, have IN DROP source=10.99.0.0/24",
    ]);
  });

  test("an unmanaged rule between or above the managed ones is drift", async () => {
    const net = await repoNet();
    const host = await read("host.fw");
    const between = host.replace(
      "IN DROP -i agents",
      "IN ACCEPT -source 10.99.0.0/24 -log info\nIN DROP -i agents",
    );
    expect(hostRuleState(net, between, "n")).toEqual({
      problems: ["n host: managed rules are not the first rules of the file"],
      positions: [0, 2],
    });
    const above = host.replace("[RULES]\n", "[RULES]\nIN ACCEPT -p tcp -dport 8006 -i vmbr0\n");
    expect(hostRuleState(net, above, "n").problems).toEqual([
      "n host: managed rules are not the first rules of the file",
    ]);
  });

  test("operator rules with options this code does not model are read, not refused", async () => {
    const host = `${await read("host.fw")}IN ACCEPT -i vmbr0 -p icmp -icmp-type echo-request -log nolog\n`;
    expect(hostRuleState(await repoNet(), host, "n").problems).toEqual([]);
    const rules = readRules(fwSection(host, "[RULES]"));
    expect(rules[2]).toEqual({
      pos: 2,
      managed: false,
      rule: {
        direction: "IN",
        action: "ACCEPT",
        enabled: true,
        other: "-i vmbr0 -p icmp -icmp-type echo-request -log nolog",
      },
    });
  });

  test("a managed rule with an option this code does not write is drift, not a crash", async () => {
    const net = await repoNet();
    const host = (await read("host.fw")).replace(
      "IN DROP -i agents #",
      "IN DROP -i agents -log nolog #",
    );
    expect(hostRuleState(net, host, "n")).toEqual({
      problems: [
        "n host rule 1: want IN DROP iface=agents, have IN DROP other=-i agents -log nolog",
      ],
      positions: [0, 1],
    });
  });

  test("a leading pipe is a disabled rule, and compare reports it", () => {
    const r = parseRuleLine("|OUT DROP -dest 10.0.0.0/8 # agent-factory: x");
    expect(r.enabled).toBe(false);
    expect(compareRules([{ ...r, enabled: true }], [r], "g")).toEqual([
      "g rule 0: want OUT DROP dest=10.0.0.0/8, have (disabled) OUT DROP dest=10.0.0.0/8",
    ]);
  });

  test("unknown rule shapes are errors, not skipped", () => {
    expect(() => parseRuleLine("FORWARD ACCEPT -dest 1.2.3.4")).toThrow(/unrecognised/);
    expect(() => readRules(["FORWARD ACCEPT"])).toThrow(/unrecognised/);
    expect(() => parseRuleLine("IN")).toThrow(/without an action/);
    expect(() => parseRuleLine("IN ACCEPT -dest")).toThrow(/unsupported option -dest/);
  });

  test("compare reports missing and extra rules", () => {
    const a: FwRule = { direction: "IN", action: "DROP", enabled: true };
    expect(compareRules([a], [], "h")).toEqual(["h rule 0: missing IN DROP"]);
    expect(compareRules([], [a], "h")).toEqual(["h rule 0: unexpected IN DROP"]);
  });

  test("fwSection skips comments and blank lines, and stops at the next section", () => {
    const text = "[RULES]\n# note\n\nIN DROP\n[OPTIONS]\nenable: 1\n";
    expect(fwSection(text, "[RULES]")).toEqual(["IN DROP"]);
    expect(fwSection(text, "[group none]")).toEqual([]);
    expect(fwOptions(text)).toEqual({ enable: "1" });
  });
});

describe("SDN state", () => {
  const net = parseWorkersConfig(raw()).network;
  // Shapes as pvesh returned them on the cluster, 2026-12-12.
  const zone = {
    zone: "agents",
    type: "simple",
    dhcp: "dnsmasq",
    ipam: "pve",
    nodes: "pve2,pve1",
  };
  const sub = {
    gateway: "10.99.0.1",
    snat: 1,
    "dhcp-dns-server": "10.20.0.101",
    "dhcp-range": [{ "start-address": "10.99.0.100", "end-address": "10.99.0.250" }],
  };

  test("a zone and subnet that match config have no problems", () => {
    expect(zoneProblems(net, ["pve1", "pve2"], zone)).toEqual([]);
    expect(subnetProblems(net, sub)).toEqual([]);
  });

  test("each zone field is compared", () => {
    expect(
      zoneProblems(net, ["pve2", "pve1"], {
        ...zone,
        type: "vlan",
        dhcp: undefined,
        ipam: "netbox",
        nodes: "pve2",
      }),
    ).toEqual([
      "zone agents is vlan, not simple",
      "zone agents has no dnsmasq DHCP",
      "zone agents IPAM is netbox, not pve",
      "zone agents nodes are [pve2], config says [pve2,pve1]",
    ]);
  });

  test("each subnet field is compared, the DHCP range included", () => {
    expect(
      subnetProblems(net, {
        gateway: "10.99.0.2",
        snat: 0,
        "dhcp-dns-server": "1.1.1.1",
        "dhcp-range": [{ "start-address": "10.99.0.10", "end-address": "10.99.0.250" }],
      }),
    ).toEqual([
      "subnet gateway is 10.99.0.2, config says 10.99.0.1",
      "subnet SNAT is off",
      "subnet DHCP DNS server is 1.1.1.1, config says 10.20.0.101",
      "subnet DHCP range is 10.99.0.10-10.99.0.250, config says 10.99.0.100-10.99.0.250",
    ]);
    expect(subnetProblems(net, { ...sub, "dhcp-range": undefined })).toEqual([
      "subnet DHCP range is none, config says 10.99.0.100-10.99.0.250",
    ]);
  });

  test("only this network's objects with a state are pending", () => {
    expect(
      pendingSdn(net, [
        { zone: "agents", type: "simple" },
        { vnet: "agents", zone: "agents", type: "vnet", state: "changed" },
        { subnet: "agents-10.99.0.0-24", vnet: "agents", type: "subnet", state: "new" },
        { zone: "other", type: "simple", state: "new" },
      ]),
    ).toEqual([
      "vnet agents is changed, not applied",
      "subnet agents-10.99.0.0-24 is new, not applied",
    ]);
  });
});

describe("vmFirewallProblems", () => {
  const net = parseWorkersConfig(raw()).network;
  const CFG = { net0: "virtio=BC:24:11:FA:90:08,bridge=agents,firewall=1", memory: "4096" };
  const GROUP_PROBLEM = /security group agent-egress is not the first enabled outbound rule/;

  test("the real test VM is isolated", async () => {
    expect(vmFirewallProblems(net, await read("vm.fw"), CFG)).toEqual([]);
  });

  test("every NIC is checked, not just net0", async () => {
    const vm = await read("vm.fw");
    expect(vmFirewallProblems(net, vm, { ...CFG, net1: "virtio=X,bridge=vmbr0" })).toEqual([
      "net1 does not have firewall=1",
      "net1 is not on bridge agents",
    ]);
    expect(vmFirewallProblems(net, vm, { memory: "1" })).toEqual([
      "the VM has no network interface",
    ]);
  });

  test("each missing firewall piece is named", async () => {
    const vm = await read("vm.fw");
    expect(vmFirewallProblems(net, vm.replace("enable: 1", "enable: 0"), CFG)).toEqual([
      "firewall is not enabled (enable: 1)",
    ]);
    expect(
      vmFirewallProblems(net, vm.replace("policy_in: DROP", "policy_in: ACCEPT"), CFG),
    ).toEqual(["policy_in is not DROP"]);
    expect(vmFirewallProblems(net, vm.replace("GROUP agent-egress", ""), CFG)[0]).toMatch(
      GROUP_PROBLEM,
    );
    expect(
      vmFirewallProblems(net, vm.replace("GROUP agent-egress", "|GROUP agent-egress"), CFG)[0],
    ).toMatch(GROUP_PROBLEM);
  });

  test("an outbound accept above the group opens what it closes", async () => {
    const vm = (await read("vm.fw")).replace(
      "GROUP agent-egress",
      "OUT ACCEPT -dest 192.168.0.0/16\nGROUP agent-egress",
    );
    expect(vmFirewallProblems(net, vm, CFG)).toEqual([
      "security group agent-egress is not the first enabled outbound rule (first is OUT ACCEPT dest=192.168.0.0/16)",
    ]);
    // A disabled rule above it and an IN rule are fine.
    const ok = (await read("vm.fw")).replace(
      "GROUP agent-egress",
      "|OUT ACCEPT -dest 192.168.0.0/16\nGROUP agent-egress",
    );
    expect(vmFirewallProblems(net, ok, CFG)).toEqual([]);
  });

  test("a group scoped to one interface leaves the others unfiltered", async () => {
    const vm = (await read("vm.fw")).replace("GROUP agent-egress", "GROUP agent-egress -i net0");
    const two = { ...CFG, net1: "virtio=X,bridge=agents,firewall=1" };
    expect(vmFirewallProblems(net, vm, two)[0]).toMatch(GROUP_PROBLEM);
    const elsewhere = (await read("vm.fw")).replace(
      "GROUP agent-egress",
      "GROUP agent-egress -i net1\nOUT ACCEPT -i net0",
    );
    expect(vmFirewallProblems(net, elsewhere, CFG)[0]).toMatch(GROUP_PROBLEM);
  });

  test("a passed-through PCI device is refused: it never touches the bridge", async () => {
    expect(
      vmFirewallProblems(net, await read("vm.fw"), { ...CFG, hostpci0: "0000:01:00.0" }),
    ).toEqual(["hostpci0 passes a host device through, which bypasses the VNet and its firewall"]);
    expect(
      vmFirewallProblems(net, await read("vm.fw"), { ...CFG, args: "-nic bridge,br=vmbr0" }),
    ).toEqual(["args passes raw QEMU options, which can add a NIC"]);
  });
});

describe("commands", () => {
  const net = parseWorkersConfig(raw()).network;

  test("every created rule passes --enable 1", () => {
    for (const r of [...groupRules(net), ...hostRules(net)]) {
      expect(createRuleArgs("/p", r).slice(-2)).toEqual(["--enable", "1"]);
    }
    expect(
      createRuleArgs("/v", { direction: "GROUP", action: "agent-egress", enabled: true }),
    ).toEqual(["create", "/v", "--type", "group", "--action", "agent-egress", "--enable", "1"]);
  });

  test("a rule's fields map to pvesh options", () => {
    expect(createRuleArgs("/p", hostRules(net)[0] as FwRule)).toEqual([
      "create",
      "/p",
      "--type",
      "in",
      "--action",
      "ACCEPT",
      "--iface",
      "agents",
      "--proto",
      "udp",
      "--dport",
      "67",
      "--comment",
      `${MANAGED}worker DHCP`,
      "--enable",
      "1",
    ]);
  });

  test("replace creates first, so no step ever leaves the drop missing", () => {
    const want = hostRules(net);
    const cmds = replaceRulesArgs("/h", [0, 3, 1], want);
    // Created bottom up: the drop goes in first, each new rule lands on top.
    expect(cmds.slice(0, 2).map((c) => c[5])).toEqual(["DROP", "ACCEPT"]);
    // Then the old rules, shifted down by the two new ones, highest first.
    expect(cmds.slice(2)).toEqual([
      ["delete", "/h/5"],
      ["delete", "/h/3"],
      ["delete", "/h/2"],
    ]);
  });

  test("replaying the commands on a model list gives exactly the plan, then the rest", () => {
    // Simulate Proxmox: create inserts at the top, delete removes by position.
    const other: FwRule = { direction: "IN", action: "ACCEPT", enabled: true, other: "-i vmbr0" };
    const stale: FwRule = {
      direction: "IN",
      action: "DROP",
      enabled: true,
      source: "x",
      comment: `${MANAGED}old`,
    };
    let list: FwRule[] = [stale, other, { ...stale }];
    const want = hostRules(net);
    for (const c of replaceRulesArgs("/h", [0, 2], want)) {
      if (c[0] === "create") list = [want.find((w) => w.action === c[5]) as FwRule, ...list];
      else list.splice(Number((c[1] as string).split("/").pop()), 1);
    }
    expect(list).toEqual([...want, other]);
  });
});

describe("reading command output, in the shape PVE 9.3 prints it", () => {
  test("pvesh's missing-object answer is told from any other error", async () => {
    const zone = await read("pvesh-missing-zone.stderr");
    expect(isNotFound("zone", "nozone", zone)).toBe(true);
    expect(isNotFound("zone", "agents", zone)).toBe(false);
    expect(isNotFound("vnet", "nozone", zone)).toBe(false);
    expect(
      isNotFound("subnet", "agents-10.99.0.0-24", await read("pvesh-missing-subnet.stderr")),
    ).toBe(true);
    expect(isNotFound("zone", "agents", "500 cluster not ready - no quorum?")).toBe(false);
  });

  test("the firewall status line", async () => {
    expect(firewallRunning(await read("pve-firewall-status.txt"))).toBe(true);
    expect(firewallRunning("Status: enabled/stopped")).toBe(false);
    expect(firewallRunning("Status: disabled/running")).toBe(false);
    expect(firewallRunning("")).toBe(false);
  });

  test("the compiled host drop, IPv4 and IPv6", async () => {
    for (const f of ["iptables-host-in.txt", "ip6tables-host-in.txt"]) {
      const saved = await read(f);
      expect(hostDropCompiled("agents", saved)).toBe(true);
      expect(hostDropCompiled("agent", saved)).toBe(false);
      expect(
        hostDropCompiled("agents", saved.replace("-i agents -j DROP", "-i agents -j RETURN")),
      ).toBe(false);
    }
  });

  test("the stock dnsmasq: only known off states pass, no answer is an error", () => {
    expect(stockDnsmasqProblem("is-enabled", "disabled\n", "")).toBeNull();
    expect(stockDnsmasqProblem("is-enabled", "not-found\n", "")).toBeNull();
    expect(stockDnsmasqProblem("is-active", "inactive\n", "")).toBeNull();
    for (const s of ["enabled", "enabled-runtime", "linked", "alias", "indirect", "generated"]) {
      expect(stockDnsmasqProblem("is-enabled", s, "")).toBe(
        `the stock dnsmasq service is ${s} (is-enabled)`,
      );
    }
    for (const s of ["active", "activating", "reloading"]) {
      expect(stockDnsmasqProblem("is-active", s, "")).toBe(
        `the stock dnsmasq service is ${s} (is-active)`,
      );
    }
    expect(() => stockDnsmasqProblem("is-active", "", "Failed to connect to bus")).toThrow(
      /gave no state: Failed to connect to bus/,
    );
  });

  test("the exit marker: SSH failure, empty output, output ending without a newline", () => {
    const M = "__rc=";
    expect(splitMarked("", M)).toBeNull();
    expect(splitMarked("partial output", M)).toBeNull();
    expect(splitMarked(`\n${M}0`, M)).toEqual({ code: 0, out: "" });
    expect(splitMarked(`abc\n${M}255`, M)).toEqual({ code: 255, out: "abc" });
    // Output that itself contains the marker text: the last one is the real one.
    expect(splitMarked(`x\n${M}0\ny\n${M}1`, M)).toEqual({ code: 1, out: `x\n${M}0\ny` });
    expect(Number.isNaN(splitMarked(`a\n${M}`, M)?.code)).toBe(true);
  });
});
