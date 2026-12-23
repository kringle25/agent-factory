import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import { readConfig } from "../cli";
import { main } from "../proxmox/network";
import {
  type Answer,
  type Call,
  type FakeNode,
  failed,
  fakeNode,
  json,
  printed,
} from "./fake-node";

const cfg = parseWorkersConfig((await readConfig("factory.yaml")).workers);
const { zone, vnet, securityGroup: group, subnet } = cfg.network;
const SUBNET = `${zone}-${subnet.replace("/", "-")}`;

/** A cluster that keeps what it is told, and answers as Proxmox does. */
class Cluster {
  sdn = new Map<string, Record<string, unknown>>();
  groups = new Map<string, string[]>();
  hosts = new Map(cfg.nodes.map((n): [string, string[]] => [n, []]));
  options = new Map(cfg.nodes.map((n): [string, object] => [n, { nftables: 1 }]));
  clusterFw = "[OPTIONS]\nenable: 1\n";
  dnsmasq = new Map(cfg.nodes.map((n): [string, boolean] => [n, true]));
  /** What is broken, by a command's beginning. */
  broken: Record<string, Answer> = {};

  private rules(path: string): string[] | undefined {
    const [, , , last = ""] = path.split("/");
    if (path.startsWith("/cluster/firewall/groups/"))
      return this.groups.get(path.split("/")[4] ?? "");
    return path.endsWith("/firewall/rules")
      ? this.hosts.get(path.split("/")[2] ?? last)
      : undefined;
  }
  private create(path: string, o: Record<string, string>): Answer {
    if (path.startsWith("/cluster/sdn/")) {
      const range = /start-address=(.*),end-address=(.*)/.exec(o["dhcp-range"] ?? "");
      const id = o.subnet ? `${path}/${SUBNET}` : `${path}/${o.vnet ?? o.zone}`;
      this.sdn.set(id, {
        ...o,
        ...(range && { "dhcp-range": [{ "start-address": range[1], "end-address": range[2] }] }),
        ...(o.subnet && { subnet: SUBNET }),
        state: "new",
      });
    } else if (path === "/cluster/firewall/groups") this.groups.set(o.group ?? "", []);
    else {
      const line = [
        ...[o.enable === "1" ? "" : "|", o.type?.toUpperCase(), o.action],
        ...(o.iface ? ["-i", o.iface] : []),
        ...(o.dest ? ["-dest", o.dest] : []),
        ...(o.proto ? ["-p", o.proto] : []),
        ...(o.dport ? ["-dport", o.dport] : []),
        ...(o.comment ? [`# ${o.comment}`] : []),
      ];
      this.rules(path)?.splice(Number(o.pos ?? 0), 0, line.filter(Boolean).join(" "));
    }
    return {};
  }
  private pvesh([verb, path = "", ...args]: string[]): Answer {
    const o: Record<string, string> = {};
    for (let i = 0; i < args.length; i += 2) o[(args[i] ?? "").slice(2)] = args[i + 1] ?? "";
    if (verb === "create") return this.create(path, o);
    if (verb === "delete") {
      const at = path.lastIndexOf("/");
      this.rules(path.slice(0, at))?.splice(Number(path.slice(at + 1)), 1);
      return {};
    }
    if (verb === "set") {
      if (path === "/cluster/sdn") for (const v of this.sdn.values()) delete v.state;
      else this.options.set(path.split("/")[2] ?? "", {});
      return {};
    }
    if (path.endsWith("/firewall/options")) return json(this.options.get(path.split("/")[2] ?? ""));
    if (o.pending) {
      if (path.endsWith("/subnets") && !this.sdn.has(`/cluster/sdn/vnets/${vnet}`))
        return failed(`could not find vnet '${vnet}'`);
      const under = new RegExp(`^${path}/[^/]+$`);
      return json([...this.sdn].filter(([k]) => under.test(k)).map(([, v]) => v));
    }
    const found = this.sdn.get(path);
    if (found) return json(found);
    const kind = path.includes("/subnets/") ? "subnet" : path.includes("/vnets/") ? "vnet" : "zone";
    return failed(`could not find ${kind} '${path.split("/").at(-1)}'`);
  }
  answer = ({ node, argv }: Call): Answer => {
    const line = argv.join(" ");
    const broken = Object.entries(this.broken).find(([l]) => line.startsWith(l));
    if (broken) return broken[1];
    const [command, ...args] = argv;
    if (command === "pvesh") return this.pvesh(args);
    if (command === "cat") {
      if (args[0]?.endsWith("cluster.fw")) {
        const groups = [...this.groups].map(([g, r]) => `[group ${g}]\n${r.join("\n")}\n`);
        return { out: `${this.clusterFw}${groups.join("")}` };
      }
      const rules = this.hosts.get(node) ?? [];
      if (rules.length === 0) return failed(`cat: ${args[0]}: No such file or directory`, 1);
      return { out: `[RULES]\n${rules.join("\n")}\n` };
    }
    if (command === "pve-firewall") return { out: "Status: enabled/running\n" };
    if (command?.endsWith("tables-save")) {
      const is = (this.hosts.get(node) ?? []).some((r) => r.startsWith("IN DROP"));
      return { out: is ? COMPILED : "*filter\nCOMMIT\n" };
    }
    if (command === "systemctl") {
      if (args[0] === "disable") this.dnsmasq.set(node, false);
      if (args[1] !== "dnsmasq") return { out: "active\n" };
      const on = this.dnsmasq.get(node);
      if (args[0] === "is-active") return { out: on ? "active\n" : "inactive\n", code: on ? 0 : 3 };
      return { out: on ? "enabled\n" : "disabled\n", code: on ? 0 : 1 };
    }
    return {};
  };
}
const COMPILED = `*filter\n-A PVEFW-HOST-IN -i ${vnet} -j DROP\nCOMMIT\n`;

let cluster: Cluster;
let node: FakeNode;
beforeEach(() => {
  cluster = new Cluster();
  node = fakeNode((call) => cluster.answer(call));
});
afterEach(() => node[Symbol.dispose]());
const apply = () => printed(() => main(["apply"], 0));
const check = () => printed(() => main(["check"]));

/** One that is as the config says. */
const asMade = async () => expect((await apply()).code).toBe(0);

test("a cluster with nothing becomes what the config says, and then stays as it is", async () => {
  const before = await check();
  expect(before.code).toBe(1);
  expect(before.out).toContain(`PROBLEM SDN zone ${zone} is missing`);
  expect(before.out).toContain(`PROBLEM security group ${group} is missing`);
  expect(await apply()).toMatchObject({
    code: 0,
    out: expect.stringMatching(/apply SDN[\s\S]*worker network problems: 0$/),
  });
  const changes = () => node.lines().filter((l) => /^pvesh (create|set|delete)/.test(l)).length;
  const done = changes();
  expect(done).toBeGreaterThan(5);
  expect((await apply()).code).toBe(0);
  expect(changes()).toBe(done);
});

test("each thing that is not as it should be is named", async () => {
  await asMade();
  const [first = "", second = ""] = cfg.nodes;
  cluster.sdn.set(`/cluster/sdn/vnets/${vnet}`, { vnet, zone: "other", state: "changed" });
  cluster.sdn.delete(`/cluster/sdn/vnets/${vnet}/subnets/${SUBNET}`);
  cluster.clusterFw = "[OPTIONS]\nenable: 0\n";
  cluster.groups.get(group)?.pop();
  cluster.hosts.get(first)?.reverse();
  cluster.hosts.set(second, []);
  cluster.options.set(first, { nftables: 1, enable: 0 });
  cluster.dnsmasq.set(second, true);
  cluster.broken = {
    "pve-firewall": { out: "Status: disabled/running\n" },
    [`systemctl is-active dnsmasq@${zone}`]: { code: 3, err: "gone" },
  };
  const { code, out } = await check();
  expect(code).toBe(1);
  for (const what of [
    `VNet ${vnet} is in zone other`,
    `subnet ${subnet} is missing`,
    `${vnet} is changed, not applied`,
    "datacenter firewall is not enabled",
    `group ${group} rule `,
    `${first}: nftables firewall is on`,
    `${first}: host firewall is disabled`,
    `${first}: pve-firewall is Status: disabled/running`,
    `${first}: dnsmasq@${zone} is no state (gone)`,
    `${first} host rule 0: want`,
    `${second} host rule 0: missing`,
    `${second}: the stock dnsmasq service is enabled`,
    `${second}: IPv4 host drop on ${vnet} is not compiled`,
    `${second}: IPv6 host drop on ${vnet} is not compiled`,
  ])
    expect(out).toContain(what);
});

test("changed rules are written again, and others of the node stay behind them", async () => {
  await asMade();
  const [first = ""] = cfg.nodes;
  cluster.groups.get(group)?.shift();
  cluster.hosts.get(first)?.unshift("IN ACCEPT -p tcp -dport 22 # mine");
  expect((await apply()).code).toBe(0);
  expect(cluster.hosts.get(first)?.at(-1)).toBe("IN ACCEPT -p tcp -dport 22 # mine");
});

test("changes that an earlier run left waiting are applied", async () => {
  await asMade();
  const at = cluster.sdn.get(`/cluster/sdn/zones/${zone}`);
  if (at) at.state = "changed";
  expect((await check()).code).toBe(1);
  expect((await apply()).code).toBe(0);
});

test("a read that fails is never taken for something missing", async () => {
  await asMade();
  for (const what of [
    "pvesh get /cluster/sdn/zones/",
    "cat /etc/pve/firewall/cluster.fw",
    "pvesh get /cluster/sdn/vnets --pending",
  ]) {
    cluster.broken = { [what]: failed("no quorum", 13) };
    const why = await check().then(String, (e: Error) => e.message);
    expect(why).toContain(what);
    expect(why).toContain("exited 13: no quorum");
  }
});

test("other words are no use of it", async () => {
  expect(await printed(() => main(["prove"]))).toMatchObject({
    ...{ code: 2, err: expect.stringContaining("usage") },
  });
  expect(node.calls).toEqual([]);
});
