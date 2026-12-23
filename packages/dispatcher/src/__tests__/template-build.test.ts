import { describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { type PveClient, PveError } from "../proxmox/api";
import {
  acquireLock,
  buildNode,
  destroyVm,
  type NodeBuild,
  removeStale,
  waitForLock,
  waitProvision,
} from "../proxmox/template-build";
import {
  BUILD_TAG,
  BUILT_TAG_PREFIX,
  type BuildParams,
  PACKAGES_HEADER_FILE,
  PACKAGES_TOKEN_FILE,
  PROVISION_UNIT,
  parseTargetConfig,
  parseTemplateConfig,
  STATUS_FILE,
  TEMPLATE_TAG,
  TOKEN_FILE,
} from "../proxmox/template-plan";
import { type BuilderOpts, BuilderPve, NODE, type Vm } from "./builder-pve";

const ROOT = new URL("../../../../", import.meta.url);
const yaml = async (p: string) =>
  Bun.YAML.parse(await Bun.file(new URL(p, ROOT)).text()) as Record<string, unknown>;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const POOL = "agent-factory";

async function setup(opts: BuilderOpts = {}, keepFailed = false) {
  const factory = (await yaml("config/factory.yaml")) as {
    workers: { template: unknown; pool: string };
  };
  const template = parseTemplateConfig(factory.workers.template);
  const target = parseTargetConfig("example", await yaml("config/targets/example.yaml"));
  const params: BuildParams = {
    node: NODE,
    baseImage: template.image.name,
    target,
    commit: COMMIT,
    pins: {
      bun: "1.4.5",
      bunSha256: "a".repeat(64),
      playwright: "1.65.0",
      images: ["postgres:18-alpine"],
    },
    tools: template.tools,
  };
  const manifest = {
    schema: 1,
    node: NODE,
    base_image: params.baseImage,
    os: {
      debian: "13.3",
      kernel: "6.12",
      guest_agent_oom: "-1000",
      guest_agent_oom_policy: "continue",
      swap_bytes: String(16 * 2 ** 30),
      tmp_mount: "masked",
    },
    tools: {
      bun: "1.4.5",
      node: "20.19.2",
      git: "2.47.3",
      choom: "2.41.5",
      docker: "29.10.2",
      compose: "5.8.1",
      "claude-code": template.tools.claudeCode,
      codex: template.tools.codex,
      opencode: template.tools.opencode,
      uv: template.tools.uv.version,
      graphify: template.tools.graphify,
      "graphify-mcp": "1.21.0",
      "oxc-parser": template.tools.oxcParser,
      interceptor: template.tools.interceptor.commit,
      playwright: "1.65.0",
      chromium: "chromium-1254",
    },
    target: {
      repo: target.forgeRepo,
      commit: COMMIT,
      mirror: "/srv/agent-factory/mirrors/app.git",
      playwright_pin: "1.65.0",
    },
    images: ["postgres:18-alpine"],
  };
  const pve = new BuilderPve({ provisionExit: 0, manifest, ...opts });
  const logs: string[] = [];
  const b: NodeBuild = {
    pve,
    node: NODE,
    workers: {
      pool: POOL,
      storage: "local-lvm",
      network: {
        ...{ vnet: "agents", securityGroup: "agent-egress" },
        buildAllowlist: [
          { name: "a", dest: ["10.20.0.107"], proto: "tcp", port: 443 },
          { name: "b", dest: ["10.20.0.108"], proto: "tcp", port: 443 },
        ],
      } as unknown as NodeBuild["workers"]["network"],
    },
    template,
    params,
    script: "#!/bin/bash\n",
    forgeToken: "template-forge-token",
    packagesToken: "template-packages-token",
    keepFailed,
    claimed: new Set(),
    log: (msg) => logs.push(msg),
  };
  return { pve, b, logs, manifest };
}

const tmpl = (t: number) => ({
  node: NODE,
  pool: POOL,
  tags: `${TEMPLATE_TAG};${BUILT_TAG_PREFIX}${t}`,
  name: "t",
  template: 1,
  status: "stopped",
});

describe("buildNode", () => {
  test("success: a finished, listed template; the newest older one kept, the rest removed", async () => {
    const { pve, b } = await setup();
    pve.vms.set(9100, tmpl(100));
    pve.vms.set(9101, tmpl(200));
    pve.vms.set(9150, tmpl(50));
    const vmid = await buildNode(b);
    expect(vmid).toBe(9102);
    const vm = pve.vms.get(vmid) as Vm;
    expect(vm.template).toBe(1);
    // The build VM is sized from the config (8 cores since 2026-12-19), and the template keeps it.
    const { workers } = (await yaml("config/factory.yaml")) as { workers: { template: unknown } };
    const { build } = parseTemplateConfig(workers.template);
    expect(build.cores).toBe(8);
    expect(vm.cores).toBe(build.cores);
    expect(vm.pool).toBe(POOL);
    expect(vm.tags).toMatch(new RegExp(`^${TEMPLATE_TAG};${BUILT_TAG_PREFIX}\\d+$`));
    // 9101 is the rollback; 9100 and 9150 are gone.
    expect([...pve.vms.keys()].sort()).toEqual([9101, 9102]);
    // The template tag goes on only after the conversion.
    const convert = pve.calls.indexOf(`POST /nodes/${NODE}/qemu/${vmid}/template`);
    const retag = pve.calls.findIndex((c) =>
      c.startsWith(`PUT /nodes/${NODE}/qemu/${vmid}/config tags=${TEMPLATE_TAG};`),
    );
    expect(convert).toBeGreaterThan(-1);
    expect(retag).toBeGreaterThan(convert);
    // Created bare in the pool, tagged as a build at once.
    expect(pve.calls.indexOf(`PUT /nodes/${NODE}/qemu/${vmid}/config tags=${BUILD_TAG}`)).toBe(
      pve.calls.indexOf(`POST /nodes/${NODE}/qemu`) + 2,
    );
    // Provisioning runs detached, and the token never stays.
    expect(pve.files.has(TOKEN_FILE)).toBe(false);
  });

  test("only the build reaches what it alone needs: the template keeps the group and nothing else", async () => {
    const { pve, b } = await setup();
    await buildNode(b);
    const { buildAllowlist, securityGroup } = b.workers.network;
    expect(buildAllowlist.length).toBeGreaterThan(0);
    expect(pve.rulesAtStart.map((r) => r.dest ?? r.action)).toEqual([
      ...buildAllowlist.map((e) => e.dest.join(",")).reverse(),
      securityGroup,
    ]);
    expect(pve.rules.map((r) => r.action)).toEqual([securityGroup]);
  });

  test("a rule of the build's that stays fails the build before the conversion", async () => {
    const { pve, b } = await setup();
    const del = pve.del.bind(pve);
    pve.del = (async (path: string, q?: Record<string, string | number>) =>
      path.includes("/firewall/") ? null : del(path, q)) as typeof pve.del;
    await expect(buildNode(b)).rejects.toThrow("would keep other rules than its group");
    expect(pve.calls.some((c) => c.endsWith("/template"))).toBe(false);
    expect(pve.vms.size).toBe(0);
  });

  test("a build whose group is not the workers' fails as well", async () => {
    const { pve, b } = await setup();
    const del = pve.del.bind(pve);
    pve.del = (async (path: string, q?: Record<string, string | number>) => {
      for (const r of pve.rules) if (r.type === "group") r.action = "another";
      return del(path, q);
    }) as typeof pve.del;
    await expect(buildNode(b)).rejects.toThrow("would keep other rules than its group");
  });

  test("a leftover build VM from an earlier run is destroyed first", async () => {
    const { pve, b, logs } = await setup();
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: BUILD_TAG,
      name: "x",
      template: 0,
      status: "running",
    });
    await buildNode(b);
    expect(logs).toContain("destroying leftover build VM 9100");
    expect(pve.vms.get(9100)?.tags ?? "").not.toContain(BUILD_TAG);
  });

  test("a failed provisioning destroys the VM, reports the exit status and the log, keeps the old template", async () => {
    const { pve, b } = await setup({ provisionExit: 3 });
    pve.vms.set(9100, tmpl(100));
    await expect(buildNode(b)).rejects.toThrow(
      /provisioning exited 3; last lines of .*:\nE: the log tail/,
    );
    expect([...pve.vms.keys()]).toEqual([9100]);
  });

  test("a unit that stops without a status is a failure", async () => {
    const { pve, b } = await setup({ provisionExit: undefined, unitState: "failed" });
    await expect(buildNode(b)).rejects.toThrow(
      /provisioning unit is failed and left no exit status/,
    );
    expect(pve.vms.size).toBe(0);
  });

  test("--keep-failed keeps the VM and removes the token the failed script left", async () => {
    const { pve, b, logs } = await setup({ provisionExit: 1 }, true);
    await expect(buildNode(b)).rejects.toThrow(/provisioning exited 1/);
    expect(pve.vms.has(9100)).toBe(true);
    // The fake script left both tokens (it failed before its trap); the build removed both.
    expect(pve.files.has(TOKEN_FILE)).toBe(false);
    expect(pve.files.has(PACKAGES_TOKEN_FILE)).toBe(false);
    expect(logs).toContain(
      "build failed; VM 9100 kept for inspection (--keep-failed), no token in it",
    );
  });

  test("--keep-failed says so when the token could not be removed from the kept VM", async () => {
    const { pve, b, logs } = await setup({ provisionExit: 1, shredFails: true }, true);
    await expect(buildNode(b)).rejects.toThrow(/provisioning exited 1/);
    // Every file is tried, and each left behind is named: the package token too.
    expect(pve.files.has(TOKEN_FILE)).toBe(true);
    expect(logs.at(-1)).toBe(
      `build failed; VM 9100 kept for inspection (--keep-failed), but these could not be removed: ${TOKEN_FILE}, ${PACKAGES_TOKEN_FILE}; destroy the VM or remove them by hand`,
    );
  });

  test("a create whose answer is lost tags the VM so the next run sweeps it", async () => {
    const { pve, b, logs } = await setup();
    (pve as unknown as { opts: BuilderOpts }).opts.fail = (m, p, q) => {
      if (m !== "POST" || p !== `/nodes/${NODE}/qemu`) return undefined;
      // Proxmox accepted it; the answer never arrived.
      pve.vms.set(Number(q?.vmid), {
        node: NODE,
        pool: POOL,
        tags: "",
        name: "VM",
        template: 0,
        status: "stopped",
      });
      return Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    };
    await expect(buildNode(b)).rejects.toThrow("socket hang up");
    expect(pve.vms.get(9100)?.tags).toBe(BUILD_TAG);
    expect(logs).toContain("create answer lost; VM 9100 exists and is tagged for the next sweep");
    expect(pve.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  test("a create Proxmox refuses never destroys the VM that holds the id", async () => {
    const foreign: Vm = {
      node: NODE,
      pool: "someone-else",
      tags: "",
      name: "theirs",
      template: 0,
      status: "running",
    };
    const { pve, b } = await setup();
    // Someone else's VM takes the id between the free-id check and the create.
    (pve as unknown as { opts: BuilderOpts }).opts.fail = (m, p) => {
      if (m !== "POST" || p !== `/nodes/${NODE}/qemu`) return undefined;
      pve.vms.set(9100, foreign);
      return new PveError(500, "unable to create VM 9100 - file exists");
    };
    await expect(buildNode(b)).rejects.toThrow(/file exists/);
    expect(pve.vms.get(9100)).toBe(foreign);
    expect(pve.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  test("a failed destroy after a failed build is in the error, with the original cause", async () => {
    const { b } = await setup({
      provisionExit: 2,
      fail: (m) => (m === "DELETE" ? new PveError(500, "storage is locked") : undefined),
    });
    const e = (await buildNode(b).catch((x) => x)) as Error;
    expect(e.message).toMatch(
      /provisioning exited 2.*; and VM 9100 could not be destroyed: .*storage is locked/s,
    );
    expect((e.cause as Error).message).toMatch(/provisioning exited 2/);
  });

  test("a failed conversion leaves nothing tagged as a template", async () => {
    const { pve, b } = await setup({ taskExit: { template: "can't convert" } });
    await expect(buildNode(b)).rejects.toThrow(/can't convert/);
    expect([...pve.vms.values()].some((v) => v.tags.includes(TEMPLATE_TAG))).toBe(false);
    expect(pve.vms.size).toBe(0);
  });

  test("a failed resize task fails the build: the resize is waited on", async () => {
    const { pve, b } = await setup({ taskExit: { resize: "storage full" } });
    await expect(buildNode(b)).rejects.toThrow(/storage full/);
    expect(pve.vms.size).toBe(0);
  });

  test("a manifest that does not match the pins fails the build and destroys the VM", async () => {
    const { pve, b, manifest } = await setup();
    (pve as unknown as { opts: BuilderOpts }).opts.manifest = {
      ...manifest,
      tools: { ...manifest.tools, codex: "" },
    };
    await expect(buildNode(b)).rejects.toThrow(
      /manifest does not match the pins:\n {2}codex is ""/,
    );
    expect(pve.vms.size).toBe(0);
  });

  test("a listing that still reads the new template as a VM does not fail the build", async () => {
    // The live failure: pve2's new template read through pve1 still had
    // template 0 in /cluster/resources right after the conversion.
    const { pve, b } = await setup({ rrdStale: [9101] });
    pve.vms.set(9100, tmpl(100));
    expect(await buildNode(b)).toBe(9101);
    expect(pve.vms.get(9101)?.template).toBe(1);
    expect(pve.vms.has(9100)).toBe(true);
  });

  test("a conversion the config does not show fails the build before anything old is removed", async () => {
    const { pve, b } = await setup();
    pve.vms.set(9100, tmpl(100));
    pve.vms.set(9099, tmpl(50));
    const real = pve.get.bind(pve);
    pve.get = (<T>(path: string, params?: Record<string, string | number>) =>
      path === `/nodes/${NODE}/qemu/9101/config`
        ? Promise.resolve({ name: "x" } as T)
        : real<T>(path, params)) as PveClient["get"];
    await expect(buildNode(b)).rejects.toThrow("VM 9101 is not a template after conversion");
    expect(pve.vms.has(9100)).toBe(true);
    expect(pve.vms.has(9099)).toBe(true);
    expect(pve.vms.has(9101)).toBe(false);
  });

  test("a build that died between its conversion and its template tag is destroyed", async () => {
    const { pve, b } = await setup();
    pve.vms.set(9100, { ...tmpl(100), tags: BUILD_TAG });
    await buildNode(b);
    expect(pve.calls).toContain(`DELETE /nodes/${NODE}/qemu/9100`);
  });

  test("the leftover sweep never destroys a finished template the listing misreads", async () => {
    // After a node reboot the listing reads template 0 for its templates.
    const { pve, b } = await setup({ rrdStale: [9100] });
    pve.vms.set(9100, tmpl(100));
    await buildNode(b);
    expect(pve.vms.get(9100)?.template).toBe(1);
    expect(pve.calls).not.toContain(`DELETE /nodes/${NODE}/qemu/9100`);
  });

  test("the package token reaches the VM beside the forge token, and one left behind is a failure", async () => {
    const { pve, b } = await setup();
    const realGuest = (pve as unknown as { guest: (c: string[]) => unknown }).guest.bind(pve);
    let given: string | undefined;
    (pve as unknown as { guest: (c: string[]) => unknown }).guest = (c: string[]) => {
      if (c[0] === "systemd-run") given = pve.files.get(PACKAGES_TOKEN_FILE);
      const r = realGuest(c);
      if (c[0] === "systemd-run") pve.files.set(PACKAGES_HEADER_FILE, "Authorization: token x");
      return r;
    };
    await expect(buildNode(b)).rejects.toThrow(
      `${PACKAGES_HEADER_FILE} still exists after provisioning`,
    );
    expect(given).toBe("template-packages-token");
  });

  test("where each tool came from reaches the host, so a GitHub download can be told", async () => {
    const { b } = await setup({ toolSources: "bun forge\nuv github: the forge did not give it\n" });
    const told: string[][] = [];
    await buildNode({ ...b, toolSources: (lines) => told.push(lines) });
    expect(told).toEqual([["bun forge", "uv github: the forge did not give it"]]);
  });

  test("a node that fails after its downloads still says where its tools came from", async () => {
    const { b } = await setup({
      provisionExit: 1,
      toolSources: "bun github: the forge did not give it\n",
    });
    const told: string[][] = [];
    await expect(buildNode({ ...b, toolSources: (lines) => told.push(lines) })).rejects.toThrow(
      /provisioning exited 1/,
    );
    expect(told).toEqual([["bun github: the forge did not give it"]]);
  });

  test("without a package token, no file for it is written", async () => {
    const { pve, b } = await setup();
    const { packagesToken: _, ...without } = b;
    const writes: string[] = [];
    const realPost = pve.post.bind(pve);
    pve.post = ((path: string, q?: Record<string, unknown>) => {
      if (path.endsWith("/agent/file-write")) writes.push(String(q?.file));
      return realPost(path, q);
    }) as typeof pve.post;
    await buildNode(without);
    expect(writes).not.toContain(PACKAGES_TOKEN_FILE);
  });

  test("the token left in the VM is a failure", async () => {
    const { pve, b } = await setup();
    const realGuest = (pve as unknown as { guest: (c: string[]) => unknown }).guest.bind(pve);
    (pve as unknown as { guest: (c: string[]) => unknown }).guest = (c: string[]) => {
      const r = realGuest(c);
      if (c[0] === "systemd-run") pve.files.set(TOKEN_FILE, "template-forge-token");
      return r;
    };
    await expect(buildNode(b)).rejects.toThrow(`${TOKEN_FILE} still exists after provisioning`);
  });
});

describe("removeStale", () => {
  test("tries every old template, skips one being cloned, and says the new one is ready when any fail", async () => {
    const pve = new BuilderPve({
      cloning: [9101],
      fail: (m, p) =>
        m === "DELETE" && p.endsWith("/9102") ? new PveError(500, "locked") : undefined,
    });
    for (const [id, t] of [
      [9100, 100],
      [9101, 200],
      [9102, 300],
      [9103, 400],
      [9104, 500],
    ] as const)
      pve.vms.set(id, tmpl(t));
    const logs: string[] = [];
    // 9104 is new, 9103 the rollback; 9100-9102 are stale, 9101 is being cloned.
    await expect(removeStale(pve, NODE, 9104, POOL, (m) => logs.push(m))).rejects.toThrow(
      "template 9104 is ready, but removing older templates failed: 9102: ",
    );
    expect(pve.vms.has(9100)).toBe(false);
    expect(pve.vms.has(9101)).toBe(true);
    expect(logs).toContain("keeping older template 9101: it is being cloned");
    expect(pve.vms.has(9103)).toBe(true);
  });
});

describe("destroyVm", () => {
  test("a VM that is already gone is not an error", async () => {
    const pve = new BuilderPve();
    await destroyVm(pve, NODE, 9199);
    expect(pve.calls).toEqual([`GET /nodes/${NODE}/qemu/9199/status/current`]);
  });

  test("any other error is", async () => {
    const pve = new BuilderPve({ fail: () => new PveError(403, "Permission check failed") });
    await expect(destroyVm(pve, NODE, 9199)).rejects.toThrow(/Permission check failed/);
  });
});

describe("waitProvision", () => {
  test("rides out guest-agent errors while the unit runs, then reads the status", async () => {
    const pve = new BuilderPve({ provisionExit: undefined, unitState: "active" });
    let polls = 0;
    (pve as unknown as { opts: BuilderOpts }).opts.fail = (_m, p) => {
      if (!p.endsWith("/agent/exec")) return undefined;
      polls++;
      if (polls >= 2 && polls <= 6) return new PveError(500, "QEMU guest agent is not running");
      if (polls === 9) pve.files.set(STATUS_FILE, "0\n");
      return undefined;
    };
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: "",
      name: "x",
      template: 0,
      status: "running",
    });
    expect(await waitProvision(pve, NODE, 9100, 60 * 60_000, 1000)).toBe(0);
  });

  test("an agent that restarts between polls and forgets the pid is ridden out too", async () => {
    const pve = new BuilderPve({ provisionExit: undefined, unitState: "active" });
    let statusPolls = 0;
    (pve as unknown as { opts: BuilderOpts }).opts.fail = (_m, p) => {
      if (!p.endsWith("/agent/exec-status")) return undefined;
      statusPolls++;
      if (statusPolls === 1)
        return new PveError(500, "VM 9100 qga command 'guest-exec-status' failed - got timeout");
      if (statusPolls === 2) {
        pve.files.set(STATUS_FILE, "0\n");
        return new PveError(
          500,
          "VM 9100 qga command 'guest-exec-status' failed - Invalid parameter 'pid'",
        );
      }
      return undefined;
    };
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: "",
      name: "x",
      template: 0,
      status: "running",
    });
    expect(await waitProvision(pve, NODE, 9100, 60 * 60_000, 1000)).toBe(0);
    expect(statusPolls).toBeGreaterThanOrEqual(2);
  });

  test("gives up after too many failed polls in a row", async () => {
    const pve = new BuilderPve({
      fail: (_m, p) => (p.endsWith("/agent/exec") ? new PveError(500, "agent down") : undefined),
    });
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: "",
      name: "x",
      template: 0,
      status: "running",
    });
    await expect(waitProvision(pve, NODE, 9100, 60 * 60_000, 1000, 5)).rejects.toThrow(
      "guest agent on pve1/9100 failed 5 polls in a row: agent down",
    );
  });

  test("a client error is not retried", async () => {
    const pve = new BuilderPve({
      fail: (_m, p) =>
        p.endsWith("/agent/exec") ? new PveError(403, "Permission check failed") : undefined,
    });
    const e = (await waitProvision(pve, NODE, 9100, 60_000, 1000).catch((x) => x)) as Error;
    expect(e.message).toBe("Permission check failed");
    expect(pve.calls.filter((c) => c.endsWith("/agent/exec"))).toHaveLength(1);
  });

  test("an empty status file is not yet a status: never read as exit 0", async () => {
    const pve = new BuilderPve({ provisionExit: undefined, unitState: "active" });
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: "",
      name: "x",
      template: 0,
      status: "running",
    });
    // The trap's write is atomic now; an empty file must still not pass.
    pve.files.set(STATUS_FILE, "");
    let polls = 0;
    (pve as unknown as { opts: BuilderOpts }).opts.fail = (_m, p) => {
      if (p.endsWith("/agent/exec") && ++polls === 7) pve.files.set(STATUS_FILE, "4\n");
      return undefined;
    };
    expect(await waitProvision(pve, NODE, 9100, 60 * 60_000, 1000)).toBe(4);
  });

  test("a unit still running at the deadline is an error", async () => {
    const pve = new BuilderPve({ provisionExit: undefined, unitState: "active" });
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: "",
      name: "x",
      template: 0,
      status: "running",
    });
    await expect(waitProvision(pve, NODE, 9100, 5000, 1000)).rejects.toThrow(
      /still running after 5000 ms/,
    );
  });

  test("a status file that is not a number is an error", async () => {
    const pve = new BuilderPve();
    pve.vms.set(9100, {
      node: NODE,
      pool: POOL,
      tags: "",
      name: "x",
      template: 0,
      status: "running",
    });
    pve.files.set(STATUS_FILE, "garbage");
    await expect(waitProvision(pve, NODE, 9100, 5000, 1000)).rejects.toThrow(/holds "garbage"/);
  });

  test("names the unit it checks", () => {
    expect(PROVISION_UNIT).toBe("af-provision");
  });
});

describe("waitForLock", () => {
  const path = () => `${process.env.TMPDIR ?? "/tmp"}/af-wait-${process.pid}-${Math.random()}`;

  test("waits while another holds it, says so without guessing who, and takes it when it is free", async () => {
    const p = path();
    const other = await acquireLock(p);
    const told: string[] = [];
    const going = waitForLock(p, 5_000, 10, (l) => told.push(l));
    await Bun.sleep(60);
    other();
    (await going)();
    expect(told).toEqual([
      `waiting: a template build, the live proofs, a play or a worker tool is running (lock ${p})`,
    ]);
  });

  test("tells how long it has waited, now and then", async () => {
    const p = path();
    const other = await acquireLock(p);
    const told: string[] = [];
    const going = waitForLock(p, 5_000, 10, (l) => told.push(l), 40);
    await Bun.sleep(150);
    other();
    (await going)();
    expect(told[0]).toStartWith("waiting: ");
    expect(told.length).toBeGreaterThan(1);
    expect(told.slice(1).every((l) => /^still waiting, \d+ minutes so far$/.test(l))).toBe(true);
  });

  test("gives up after its time, saying how long it waited", async () => {
    const p = path();
    const other = await acquireLock(p);
    // Raced against a second, so a wait that never ends fails here rather than hanging.
    const ended = waitForLock(p, 50, 10, () => {}).then(
      () => "taken",
      (e: Error) => e.message,
    );
    expect(await Promise.race([ended, Bun.sleep(1_000).then(() => "still waiting")])).toMatch(
      /^a template build, the live proofs, a play or a worker tool is running \(lock .*\), waited 0 minutes$/,
    );
    other();
  });
});

describe("acquireLock", () => {
  const path = () => `${process.env.TMPDIR ?? "/tmp"}/af-lock-${process.pid}-${Math.random()}`;

  test("one holder at a time; released on demand", async () => {
    const p = path();
    const release = await acquireLock(p);
    await expect(acquireLock(p)).rejects.toThrow(/another template build is running/);
    release();
    (await acquireLock(p))();
  });

  test("another process holds it until it dies, however it dies", async () => {
    const p = path();
    const module = new URL("../proxmox/template-build.ts", import.meta.url).pathname;
    const code = `const release = await (await import(${JSON.stringify(module)})).acquireLock(${JSON.stringify(p)});
      console.log("held"); setInterval(() => release, 1000);`;
    const holder = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe" });
    for await (const _ of holder.stdout) break; // it says so once it holds the lock
    await expect(acquireLock(p)).rejects.toThrow(/another template build is running/);
    holder.kill("SIGKILL");
    await holder.exited;
    (await acquireLock(p))();
  });

  // Root can write to any file, and then the lock holds.
  test.skipIf(process.getuid?.() === 0)("a lock file it cannot write to is refused", async () => {
    const p = path();
    (await acquireLock(p))();
    chmodSync(p, 0o444);
    await expect(acquireLock(p)).rejects.toThrow(/EACCES/);
  });

  test("a lock file that cannot be used is not taken for a running build", async () => {
    const p = path();
    await Bun.write(p, "x".repeat(1024));
    await expect(acquireLock(p)).rejects.toThrow(/not a database/);
  });
});

describe("listing", () => {
  test("a listing that is not a list fails the cleanup instead of reading as no VMs", async () => {
    const pve = new BuilderPve();
    const real = pve.get.bind(pve);
    pve.get = (<T>(path: string, params?: Record<string, string | number>) =>
      path === "/cluster/resources"
        ? Promise.resolve(null as T)
        : real<T>(path, params)) as PveClient["get"];
    await expect(removeStale(pve, NODE, 9104, POOL, () => {})).rejects.toThrow(
      "/cluster/resources returned null",
    );
  });
});
