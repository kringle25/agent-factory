import { describe, expect, test } from "bun:test";
import { PROOF_NAME, proveAccess } from "../proxmox/access-proof";
import { CFG, POOL, TokenCluster, type Vm } from "./token-cluster";

const OPTS = {
  nodes: ["pve2", "pve1"],
  dispatcher: { node: "pve1", ctid: 130 },
};

async function run(pve: TokenCluster) {
  const lines: string[] = [];
  const problems = await proveAccess(pve, CFG, { ...OPTS, log: (m) => lines.push(m) });
  return { problems, lines };
}

const proofClones = (pve: TokenCluster) =>
  [...pve.vms.values()].filter((v) => v.name.startsWith(PROOF_NAME));

describe("proveAccess", () => {
  test("a correctly scoped token: every lifecycle step works, every outside call is refused", async () => {
    const pve = new TokenCluster();
    const { problems, lines } = await run(pve);
    expect(problems).toEqual([]);
    for (const node of OPTS.nodes) {
      expect(lines.find((l) => l.startsWith(`${node}: cloned template`))).toBeDefined();
      expect(
        lines.find((l) => l.startsWith(`${node}: started`) && l.includes("ran a command")),
      ).toBeDefined();
      expect(lines.find((l) => l.startsWith(`${node}: destroyed`))).toBeDefined();
    }
    expect(lines.filter((l) => l.startsWith("refused as it must be"))).toHaveLength(4);
    expect(proofClones(pve)).toEqual([]);
    // Each clone is re-tagged before anything else touches it.
    expect(pve.calls.filter((c) => c.startsWith("PUT /nodes/"))).toHaveLength(2);
  });

  test.each([
    ["lxc", "dispatcher container"],
    ["outsideVm", "VM pve3/150"],
    ["clone", "outside the pool"],
    ["acl", "change ACLs"],
    ["nodeRights", "Sys.Console on /nodes/pve1"],
  ] as const)("a token that can %s is a problem", async (leak, what) => {
    const pve = new TokenCluster({ leaks: [leak] });
    const { problems } = await run(pve);
    expect(problems.some((p) => p.includes(what))).toBe(true);
    expect(
      problems.some(
        (p) =>
          p.includes("ALLOWED, but must be refused") || p.includes("outside what config grants"),
      ),
    ).toBe(true);
  });

  test("a clone wrongly allowed outside the pool, that the token then cannot remove, is reported by VMID", async () => {
    const pve = new TokenCluster({ leaks: ["clone"] });
    const { problems } = await run(pve);
    const stray = [...pve.vms.entries()].find(([, v]) => v.name === `${PROOF_NAME}outside`);
    expect(stray).toBeDefined();
    expect(
      problems.find((p) =>
        p.includes(`the clone outside the pool, pve2/${stray?.[0]}, could not be destroyed`),
      ),
    ).toBeDefined();
  });

  test("the clone outside the pool is tried from another node when the first has no template", async () => {
    const pve = new TokenCluster();
    pve.vms.delete(9104);
    const { problems, lines } = await run(pve);
    expect(
      lines.find((l) => l.includes("refused as it must be: clone template 9103")),
    ).toBeDefined();
    expect(problems).toEqual([`pve2: no template in pool ${POOL} to clone`]);
  });

  test("with no template anywhere, the outside clone is a problem, never a silent skip", async () => {
    const pve = new TokenCluster();
    pve.vms.delete(9104);
    pve.vms.delete(9103);
    const { problems } = await run(pve);
    expect(problems).toContain("could not try a clone outside the pool: no node has a template");
  });

  test("a clone that wrongly lands outside the pool is destroyed again", async () => {
    const pve = new TokenCluster({ leaks: ["clone", "outsideVm"] });
    await run(pve);
    expect(proofClones(pve)).toEqual([]);
  });

  test("it is destroyed even when its clone task did not end OK", async () => {
    const pve = new TokenCluster({ leaks: ["clone", "outsideVm"], strayExit: "WARNINGS: 1" });
    await run(pve);
    expect(proofClones(pve)).toEqual([]);
  });

  test("a refusal other than 403 is not proof of anything", async () => {
    const pve = new TokenCluster({ refuseWith: 500 });
    const { problems } = await run(pve);
    expect(problems.length).toBeGreaterThan(0);
    expect(
      problems.every((p) => p.includes("expected 403") || p.includes("clone lifecycle failed")),
    ).toBe(true);
  });

  test("a failed lifecycle step is a problem, and the clone is still destroyed", async () => {
    const pve = new TokenCluster({ startFails: true });
    const { problems } = await run(pve);
    expect(problems.filter((p) => p.includes("clone lifecycle failed: start failed"))).toHaveLength(
      2,
    );
    expect(proofClones(pve)).toEqual([]);
  });

  test("a guest agent that answers nothing useful fails the lifecycle", async () => {
    const pve = new TokenCluster({ osinfo: { result: {} } });
    const { problems } = await run(pve);
    expect(problems.filter((p) => p.includes("get-osinfo returned"))).toHaveLength(2);
  });

  test("a node with no template in the pool is a problem, not a skip", async () => {
    const pve = new TokenCluster();
    pve.vms.delete(9104);
    const { problems } = await run(pve);
    expect(problems).toContain(`pve2: no template in pool ${POOL} to clone`);
  });

  test("removes a crashed proof's clone, but never a template", async () => {
    const pve = new TokenCluster();
    const left = (name: string, extra: Partial<Vm>) =>
      ({
        node: "pve1",
        pool: POOL,
        template: 0,
        name,
        tags: "af-template;af-built-1",
        status: "running",
        ...extra,
      }) as Vm;
    pve.vms.set(9198, left(`${PROOF_NAME}pve1`, {}));
    pve.vms.set(9197, left(`${PROOF_NAME}odd`, { template: 1 }));
    const { lines } = await run(pve);
    expect(pve.vms.has(9198)).toBe(false);
    expect(lines).toContain("destroying leftover proof clone 9198");
    expect(pve.vms.has(9197)).toBe(true);
  });
});
