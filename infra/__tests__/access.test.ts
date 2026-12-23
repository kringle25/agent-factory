import { afterEach, beforeEach, expect, test } from "bun:test";
import { TokenCluster } from "../../packages/dispatcher/src/__tests__/token-cluster";
import {
  type AccessState,
  parseAccessConfig,
  tokenId,
} from "../../packages/dispatcher/src/proxmox/access-plan";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import { readConfig } from "../cli";
import { main } from "../proxmox/access";
import {
  type Answer,
  type Call,
  type FakeNode,
  failed,
  fakeNode,
  json,
  printed,
} from "./fake-node";

const { workers, dispatcher: host } = (await readConfig("factory.yaml")) as {
  workers: { access: unknown };
  dispatcher: { node: string; ctid: number };
};
const cfg = parseAccessConfig(workers.access, parseWorkersConfig(workers));
const SHA = "a".repeat(64);

/** A cluster's users, roles and rights, changed as `pveum` changes them. */
class Access {
  state: AccessState = { roles: [], acls: [], user: null, pool: null };
  secret: Answer = { out: `640 root dispatcher format=ok sha=${SHA}` };
  broken: Record<string, Answer> = {};

  private pveum([what, verb, ...a]: string[]): Answer {
    const s = this.state;
    const flag = (name: string) => a[a.indexOf(name) + 1] ?? "";
    if (what === "pool" && verb === "add") s.pool = { members: [] };
    if (what === "role") {
      s.roles = s.roles.filter((r) => r.roleid !== a[0]);
      s.roles.push({ roleid: a[0] ?? "", privs: flag("--privs") });
    }
    if (what === "user" && verb === "add") s.user = { enable: 1, expire: 0, tokens: {} };
    if (what === "acl") {
      const ugid = a.includes("--tokens") ? flag("--tokens") : flag("--users");
      const is = { path: a[0] ?? "", ugid, roleid: flag("--roles") };
      s.acls = s.acls.filter(
        (x) => `${x.path} ${x.ugid} ${x.roleid}` !== `${is.path} ${ugid} ${is.roleid}`,
      );
      if (verb === "modify") s.acls.push({ ...is, propagate: 1 });
    }
    return {};
  }
  answer = ({ argv }: Call): Answer => {
    const line = argv.join(" ");
    const broken = Object.entries(this.broken).find(([l]) => line.startsWith(l));
    if (broken) return broken[1];
    const [command, , path = ""] = argv;
    if (command === "pveum") return this.pveum(argv.slice(1));
    if (command === "pct") return this.secret;
    if (command === "sh") return { out: `${SHA}\n` };
    if (command === "bash") {
      if (this.state.user) this.state.user.tokens = { [cfg.token]: { privsep: 1, expire: 0 } };
      return { out: `token ${tokenId(cfg)} created\n` };
    }
    if (path === "/access/roles") return json(this.state.roles);
    if (path === "/access/acl") return json(this.state.acls);
    if (path === "/cluster/resources")
      return json([
        { vmid: host.ctid, node: host.node, type: "lxc" },
        ...cfg.proofOutside.map((o) => ({ ...o, type: "qemu" })),
      ]);
    if (path.startsWith("/access/users/"))
      return this.state.user ? json(this.state.user) : failed(`No such user ('${cfg.user}')\n`);
    return this.state.pool ? json(this.state.pool) : failed(`pool '${cfg.pool}' does not exist\n`);
  };
}

let access: Access;
let node: FakeNode;
beforeEach(() => {
  access = new Access();
  node = fakeNode((call) => access.answer(call));
});
afterEach(() => node[Symbol.dispose]());
const changes = () => node.lines().filter((l) => /^(pveum|bash)/.test(l)).length;

test("from nothing to exactly the configured access, and no further", async () => {
  const before = await printed(() => main(["check"]));
  expect(before.code).toBe(1);
  expect(before.err).toContain(`DRIFT: pool ${cfg.pool} does not exist`);
  expect(before.err).toContain(`DRIFT: user ${cfg.user} does not exist`);
  expect(changes()).toBe(0);

  const made = await printed(() => main(["apply"]));
  expect(made.out).toContain(`token ${tokenId(cfg)} created`);
  expect(made).toMatchObject({
    code: 0,
    err: "",
    out: expect.stringMatching(/access matches config$/),
  });
  const token = node.calls.find((c) => c.argv[0] === "bash");
  expect(token).toMatchObject({ node: host.node, argv: ["bash", "-s"] });
  expect(token?.stdin).toContain(`pct exec ${host.ctid}`);
  // The token's own rights come after it, or Proxmox refuses them.
  const at = node.lines().findIndex((l) => l.startsWith("bash"));
  const granted = node.lines().flatMap((l, i) => (l.includes("--tokens") ? [i] : []));
  expect(granted.length).toBe(4);
  expect(Math.min(...granted)).toBeGreaterThan(at);

  const done = changes();
  expect((await printed(() => main(["apply"]))).code).toBe(0);
  expect(changes()).toBe(done);
});

test("a secret that is not as it must be is drift, and is not shown", async () => {
  await printed(() => main(["apply"]));
  access.secret = { out: `644 root root format=ok sha=${"b".repeat(64)}` };
  const { code, err } = await printed(() => main(["check"]));
  expect(code).toBe(1);
  expect(err).toContain("is 644 root:root, want 640 root:dispatcher");
  expect(err).toContain("holds a different secret");
  access.secret = failed("stat: cannot statx", 1);
  access.broken = { "sh -c": failed("awk: cannot open", 2) };
  expect((await printed(() => main(["check"]))).err).toContain("could not read it (exit 1: stat:");
});

test("what cannot be read or made stops it", async () => {
  access.broken = { "pvesh get /access/users": failed("no quorum", 2) };
  await expect(printed(() => main(["check"]))).rejects.toThrow("exited 2: no quorum");
  access.broken = { "pvesh get /access/roles": json({}) };
  await expect(printed(() => main(["check"]))).rejects.toThrow("did not return a list");
  access.broken = { "bash -s": failed("another access:apply is creating a token", 1) };
  await expect(printed(() => main(["apply"]))).rejects.toThrow("token creation failed (exit 1)");
});

test("the proof works with the token alone", async () => {
  await node.config((f: Record<string, never>) => {
    (f as never as { workers: { template: { lock_file: string } } }).workers.template.lock_file =
      `${node.dir}/lock`;
  });
  const cluster = new TokenCluster();
  const good = await printed(() => main(["prove"], async () => cluster));
  expect(good).toMatchObject({ code: 0, out: expect.stringContaining("token scope proven") });
  const bad = await printed(() =>
    main(["prove"], async () => new TokenCluster({ leaks: ["acl"] })),
  );
  expect(bad).toMatchObject({ code: 1, err: expect.stringContaining("change ACLs") });
  expect(node.calls).toEqual([]);
});

test("a config that cannot be right is refused, and so are other words", async () => {
  expect((await printed(() => main(["drop"]))).code).toBe(2);
  await node.config((f) => {
    (f as never as { dispatcher: { ctid: string } }).dispatcher.ctid = "x";
  });
  await expect(main(["check"])).rejects.toThrow("node and ctid are required");
  await node.config((f) => {
    const w = (f as never as { workers: { access: { proof_vmid_range: object } } }).workers;
    w.access.proof_vmid_range = { start: 9190, end: 9250 };
  });
  await expect(main(["check"])).rejects.toThrow("is not inside workers.template.vmid_range");
});
