import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailed, PveError, WorkerOutOfMemory } from "../proxmox/api";
import { fwOptions, fwSection, readRules } from "../proxmox/network-plan";
import { GUEST_REACH, takesConnection } from "../proxmox/reach";
import { proveWorkers } from "../proxmox/worker-proof";
import {
  choosePlacement,
  clonedAt,
  DISPATCHER_CERT_FILE,
  DISPATCHER_URL_FILE,
  findWorker,
  janitorSweep,
  killedSince,
  listWorkers,
  memoryKills,
  NoRoom,
  NoTemplate,
  newStarts,
  parseRunConfig,
  type RunState,
  renderVmFirewall,
  startWorker,
  stopWorker,
  WORKER_NAME_PREFIX,
  workerRun,
  workerRunId,
  workerTags,
  workerWrite,
} from "../proxmox/workers";
import { openDb } from "../store";
import { checkToolchain, ToolchainDrift, WorkerBootDrift } from "../toolchain";
import { parseUploadConfig, UploadTokens, uploadHandler } from "../upload";
import {
  CERT,
  CFG,
  FakeCluster,
  type FakeOpts,
  factory,
  GB,
  GROUP_RULE,
  idle,
  MANIFEST,
  NOW,
  OPTIONS,
  opts,
  POOL,
  runs,
  TEMPLATES,
  type Vm,
  WANT,
  workers,
} from "./fake-cluster";

describe("parseRunConfig", () => {
  test("reads the config", () => {
    expect(CFG).toMatchObject({
      cores: 8,
      memoryMb: 16384,
      maxRunMinutes: 300,
      vmidRange: { start: 9200, end: 9399 },
    });
  });
  test.each([
    [{ cores: 0 }, "workers.run.cores"],
    [{ cores: 17 }, "workers.run.cores: 17 is more than the 16 threads"],
    [{ memory_mb: "8192" }, "workers.run.memory_mb"],
    [{ max_run_minutes: null }, "workers.run.max_run_minutes"],
    [{ node_budget_mb: { pve99: 1 } }, "workers.run.node_budget_mb.pve99"],
    [{ node_budget_mb: { pve2: 4096 } }, "below one worker's 16384"],
    [{ node_budget_mb: null }, "workers.run.node_budget_mb: missing"],
    [{ node_budget_mb: {} }, "workers.run.node_budget_mb: missing"],
    [{ vmid_range: { start: 9199, end: 9300 } }, "overlaps the templates' 9100-9199"],
    [{ vmid_range: { start: 9399, end: 9200 } }, "is not a VMID range"],
    [{ vmid_range: { start: 1, end: 50 } }, "is not a VMID range"],
    [{ dispatcher_url: "http://x" }, "is not https://host[:port]"],
    [{ dispatcher_url: "https://x/y" }, "is not https://host[:port]"],
  ])("refuses %j", (over, message) => {
    expect(() =>
      parseRunConfig({ ...factory.workers.run, ...over }, workers.nodes, TEMPLATES),
    ).toThrow(message);
  });
  test("refuses a missing block", () => {
    expect(() => parseRunConfig(undefined, workers.nodes, TEMPLATES)).toThrow(
      "workers.run: missing",
    );
  });
});

describe("names and tags", () => {
  test("a worker's name carries its run id; nothing else is a worker", () => {
    expect(workerRunId("af-run-r1")).toBe("r1");
    expect(workerRunId("af-run-eng-12-a")).toBe("eng-12-a");
    expect(workerRunId(`af-run-${"a".repeat(42)}`)).toBeNull();
    for (const name of ["af-run-Bad_Id", "af-run-r1-", "af-run-", "af-template-pve1", "r1"])
      expect(workerRunId(name)).toBeNull();
  });
  test("tags carry the run id and the ticket, and refuse what could break a tag list", () => {
    expect(workerTags("r1", "ENG-294")).toBe("af-worker;run-r1;ticket-eng-294");
    expect(() => workerTags("r1;af-template", "ENG-1")).toThrow("run id");
    expect(() => workerTags("r1", "ENG-1;x")).toThrow("ticket");
  });
});

describe("choosePlacement", () => {
  const t = (vmid: number, node: string) => ({
    vmid,
    node,
    pool: POOL,
    template: 1,
    name: "af-template",
    tags: "af-template;af-built-1",
  });
  const w = (vmid: number, node: string, mem = 8 * GB) => ({
    vmid,
    node,
    pool: POOL,
    template: 0,
    name: "af-run-x",
    maxmem: mem,
  });
  const templates = [t(9104, "pve2"), t(9103, "pve1")];

  test("the node with the most budget left", () => {
    expect(choosePlacement(templates, POOL, CFG, new Set())).toEqual({
      node: "pve1",
      template: 9103,
    });
    const busy = [...templates, w(9201, "pve1"), w(9202, "pve1"), w(9203, "pve1")];
    expect(choosePlacement(busy, POOL, CFG, new Set())).toEqual({ node: "pve2", template: 9104 });
  });
  test("a stopped pool VM counts; a VM outside the pool and a template do not", () => {
    const vms = [
      ...templates,
      { ...w(9201, "pve1", 24 * GB), status: "stopped" },
      { ...w(300, "pve2", 32 * GB), pool: "other" },
    ];
    expect(choosePlacement(vms, POOL, CFG, new Set())).toEqual({ node: "pve2", template: 9104 });
  });
  test("a VM listed with no memory counts as a worker, not as nothing", () => {
    const fresh = [1, 2, 3, 4, 5, 6].map((i) => ({
      ...w(9200 + i, "pve1", 0),
      maxmem: undefined,
    }));
    const only5 = { ...CFG, memoryMb: 8192, nodeBudgetMb: { pve1: 49152 } };
    const place = (n: number) =>
      choosePlacement([...templates, ...fresh.slice(0, n)] as never, POOL, only5, new Set());
    expect(place(5)).toEqual({ node: "pve1", template: 9103 });
    expect(place(6)).toEqual({ none: "pve1: 49152 of 49152 MB in use" });
  });
  test("a start under way holds its memory, once, whether or not its clone is listed", () => {
    const only5 = { ...CFG, memoryMb: 8192, nodeBudgetMb: { pve1: 16384 } };
    const place = (vms: unknown[], placed: { node: string; vmid?: number }[]) =>
      choosePlacement([...templates, ...vms] as never, POOL, only5, new Set(placed));
    const two = [{ node: "pve1" }, { node: "pve1", vmid: 9201 }];
    expect(place([], two)).toEqual({ none: "pve1: 16384 of 16384 MB in use" });
    expect(place([w(9201, "pve1")], two.slice(1))).toEqual({ node: "pve1", template: 9103 });
    expect(place([], [{ node: "pve2" }])).toEqual({ node: "pve1", template: 9103 });
  });
  test("no room anywhere names each node's reason", () => {
    const full = [t(9103, "pve1"), w(9201, "pve1", 48 * GB)];
    expect(choosePlacement(full, POOL, CFG, new Set())).toEqual({
      none: "pve2: no template; pve1: 49152 of 49152 MB in use",
    });
  });
});

describe("renderVmFirewall", () => {
  test("the live template's answers rebuild the file Proxmox wrote", () => {
    const text = renderVmFirewall(OPTIONS, [GROUP_RULE]);
    expect(fwOptions(text)).toEqual({ enable: "1", policy_in: "DROP" });
    expect(readRules(fwSection(text, "[RULES]")).map((r) => r.rule)).toMatchObject([
      { direction: "GROUP", action: "agent-egress", enabled: true },
    ]);
  });
  test("rules keep their order, state, scope and options", () => {
    const text = renderVmFirewall(OPTIONS, [
      {
        pos: 1,
        type: "out",
        action: "ACCEPT",
        enable: 0,
        dest: "1.1.1.1",
        proto: "tcp",
        dport: "443",
      },
      { ...GROUP_RULE, iface: "net0" },
      {
        pos: 2,
        type: "in",
        action: "ACCEPT",
        macro: "SSH",
        enable: 1,
        log: "info",
        comment: "ssh",
      },
    ]);
    expect(fwSection(text, "[RULES]").filter(Boolean)).toEqual([
      "GROUP agent-egress -i net0",
      "|OUT ACCEPT -dest 1.1.1.1 -p tcp -dport 443",
      "IN SSH(ACCEPT) -log info # ssh",
    ]);
  });
});

describe("renderVmFirewall never guesses", () => {
  const accept = { pos: 0, type: "out", action: "ACCEPT" };
  test.each([
    ["no enable", [accept, { ...GROUP_RULE, pos: 1 }], "no clear enable or pos"],
    ["an odd enable", [{ ...accept, enable: "yes" }], "no clear enable or pos"],
    ["no pos", [GROUP_RULE, { ...accept, enable: 1, pos: undefined }], "no clear enable or pos"],
    [
      "a line break in a comment",
      [{ ...accept, type: "in", enable: 1, comment: "x\nGROUP agent-egress" }],
      "line break",
    ],
  ] as [string, Record<string, unknown>[], string][])("a rule with %s", (_, rules, message) => {
    expect(() => renderVmFirewall(OPTIONS, rules)).toThrow(message);
  });
  test("an option with a line break", () => {
    expect(() => renderVmFirewall({ ...OPTIONS, log: "x\npolicy_in: DROP" }, [])).toThrow(
      "line break",
    );
  });
});

describe("startWorker", () => {
  test("sizes the clone from the config, not from the template or a fixed number", async () => {
    const pve = new FakeCluster();
    await startWorker({ ...opts(pve), cfg: { ...CFG, cores: 3 } });
    expect((pve.vms.get(9200) as Vm).cores).toBe(3);
  });

  test("makes a linked clone in the pool, sizes and tags it, checks the firewall, starts it and leaves the dispatcher URL", async () => {
    const pve = new FakeCluster();
    const o = opts(pve);
    const w = await startWorker(o);
    expect(w).toEqual({ node: "pve1", vmid: 9200, name: "af-run-r1" });
    const vm = pve.vms.get(9200) as Vm;
    expect(vm).toMatchObject({
      name: "af-run-r1",
      pool: POOL,
      tags: "af-worker;run-r1;ticket-eng-294",
      cores: 8,
      maxmem: 16 * GB,
      ciuser: "worker",
      status: "running",
    });
    expect(clonedAt(vm.description)).toBe(NOW);
    expect(vm.files).toEqual({
      [DISPATCHER_URL_FILE]: `${CFG.dispatcherUrl}\n`,
      [DISPATCHER_CERT_FILE]: CERT,
    });
    // The firewall was read before the start.
    const start = pve.calls.findIndex((c) => c.endsWith("/status/start"));
    expect(pve.calls.findIndex((c) => c.endsWith("/firewall/rules"))).toBeLessThan(start);
    expect(idle(o)).toBe(true);
  });

  test.each([
    ["no security group", { fwRules: [] }, "security group agent-egress is not the first"],
    [
      "an outbound rule before the group",
      {
        fwRules: [
          { pos: 0, type: "out", action: "ACCEPT", enable: 1 },
          { ...GROUP_RULE, pos: 1 },
        ],
      },
      "is not the first",
    ],
    ["the group disabled", { fwRules: [{ ...GROUP_RULE, enable: 0 }] }, "is not the first"],
    [
      "the group on one interface",
      { fwRules: [{ ...GROUP_RULE, iface: "net0" }] },
      "is not the first",
    ],
    ["the firewall off", { fwOptions: { ...OPTIONS, enable: 0 } }, "firewall is not enabled"],
    [
      "an accepting inbound policy",
      { fwOptions: { ...OPTIONS, policy_in: "ACCEPT" } },
      "policy_in is not DROP",
    ],
    [
      "a NIC without the firewall",
      { net0: "virtio=BC:24:11:00:00:01,bridge=agents" },
      "net0 does not have firewall=1",
    ],
    [
      "a NIC on the LAN bridge",
      { net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1" },
      "net0 is not on bridge agents",
    ],
    ["unreadable options", { fwOptions: null }, "could not read the firewall"],
    ["unreadable rules", { fwRules: null }, "could not read the firewall"],
  ] as [string, FakeOpts, string][])(
    "never starts a VM with %s, and destroys it",
    async (_, fake, message) => {
      const pve = new FakeCluster(fake);
      await expect(startWorker(opts(pve))).rejects.toThrow(message);
      expect(pve.calls.filter((c) => c.endsWith("/status/start"))).toEqual([]);
      expect(runs(pve)).toEqual([]);
    },
  );

  test.each([
    ["cloneTask", "clone failed: no space"],
    ["config", "config refused"],
    ["start", "out of memory"],
    ["startTask", "out of memory"],
    ["agent", "Connection timed out"],
    ["write", "guest-file-open failed"],
  ] as const)("a failed %s destroys the clone and says why", async (fail, message) => {
    const pve = new FakeCluster({ fail });
    const o = opts(pve);
    const error = (await startWorker(o).catch((e) => e)) as Error;
    expect(error.message).toContain(message);
    expect(error.message).not.toContain("failed too");
    expect(runs(pve)).toEqual([]);
    expect(idle(o)).toBe(true);
  });

  test("cloud-init with nothing to say is a ready worker too", async () => {
    const pve = new FakeCluster({ cloudInit: { exitcode: 0 } });
    await expect(startWorker(opts(pve))).resolves.toBeDefined();
  });

  test.each([
    ["an error", { exitcode: 1 }],
    [
      "a recoverable error that is not a deprecation",
      { exitcode: 2, recoverable_errors: { DEPRECATED: ["a"], WARNING: ["no user"] } },
    ],
    ["exit 2 with no reason", { exitcode: 2, recoverable_errors: {} }],
    ["exit 2 and no answer to read", { exitcode: 2 }],
  ])("a clone whose cloud-init ends with %s is destroyed", async (_, cloudInit) => {
    const pve = new FakeCluster({ cloudInit });
    await expect(startWorker(opts(pve))).rejects.toThrow("cloud-init on 9200 failed");
    expect(runs(pve)).toEqual([]);
  });

  test("a clone whose answer was lost is waited for, then destroyed", async () => {
    const pve = new FakeCluster({ fail: "cloneLost", copying: 4 });
    const o = opts(pve);
    await expect(startWorker(o)).rejects.toThrow("socket connection was closed");
    expect(runs(pve)).toEqual([]);
    expect(pve.clock).toBeGreaterThan(0);
    expect(idle(o)).toBe(true);
  });

  /** Loses the clone's answer; `late` runs the clone for real after that many waits. */
  const losesAnswer = (late: number) => {
    const pve = new FakeCluster();
    const post = pve.post.bind(pve);
    const sleep = pve.sleep.bind(pve);
    let clone: (() => Promise<unknown>) | undefined;
    pve.post = (async (p: string, b?: Record<string, unknown>) => {
      if (!p.endsWith("/clone")) return post(p, b);
      clone = () => post(p, b);
      throw new PveError(596, "Connection timed out");
    }) as typeof pve.post;
    pve.sleep = async (ms) => {
      await sleep(ms);
      if (--late === 0) await clone?.();
    };
    return pve;
  };

  test("a clone that appears only after its answer was lost is destroyed", async () => {
    const pve = losesAnswer(3);
    await expect(startWorker(opts(pve))).rejects.toThrow("Connection timed out");
    expect(pve.clock).toBeGreaterThanOrEqual(15_000);
    expect(runs(pve)).toEqual([]);
  });

  test("a lost clone that never appears is still named, as it may come later", async () => {
    const pve = losesAnswer(-1);
    await expect(startWorker(opts(pve))).rejects.toThrow(
      "af-run-r1 has not appeared as 9200 on pve1 in 60 s",
    );
  });

  test("a clone that stays out of reach is named in the error", async () => {
    const pve = new FakeCluster({ fail: "cloneLost", copying: 1e9 });
    await expect(startWorker(opts(pve))).rejects.toThrow("af-run-r1 may still be on pve1");
  });

  test("a lost answer never destroys another VM that took the VMID", async () => {
    const pve = new FakeCluster();
    const post = pve.post.bind(pve);
    pve.post = (async (p: string, b?: Record<string, unknown>) => {
      if (!p.endsWith("/clone")) return post(p, b);
      pve.add(9200, { name: "af-run-other" });
      throw new Error("The socket connection was closed");
    }) as typeof pve.post;
    await expect(startWorker(opts(pve))).rejects.toThrow("socket connection was closed");
    expect(runs(pve).map((v) => v.name)).toEqual(["af-run-other"]);
  });

  test("a clone call that fails releases its VMID and destroys nothing", async () => {
    const pve = new FakeCluster({ fail: "clone" });
    const o = opts(pve);
    await expect(startWorker(o)).rejects.toThrow("clone refused");
    expect(idle(o)).toBe(true);
    expect(pve.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  test("a destroy that fails too is named with the VMID", async () => {
    const pve = new FakeCluster({ fail: "destroy", fwRules: [] });
    await expect(startWorker(opts(pve))).rejects.toThrow(
      "destroying 9200 failed too, so af-run-r1 may still be on pve1: destroy refused",
    );
  });

  test("refuses to clone a VM that is not a template", async () => {
    // The listing lags the config, as Proxmox's does.
    const pve = new FakeCluster({ lag: (r) => (r.vmid === 9103 ? { ...r, template: 1 } : r) });
    (pve.vms.get(9103) as Vm).template = 0;
    await expect(startWorker(opts(pve))).rejects.toThrow("is not a template");
    expect(runs(pve)).toEqual([]);
  });

  test("two starts at once take different VMIDs, and a taken one is free again later", async () => {
    const pve = new FakeCluster();
    const starts = newStarts();
    pve.add(9200, { name: "af-run-old" });
    const got = await Promise.all(
      ["r1", "r2"].map((runId) => startWorker(opts(pve, { starts, runId }))),
    );
    expect(got.map((w) => w.vmid).sort()).toEqual([9201, 9202]);
    expect(starts.vmids.size).toBe(0);
    pve.vms.delete(9200);
    expect((await startWorker(opts(pve, { starts, runId: "r3" }))).vmid).toBe(9200);
  });

  test("starts at once never take more than the budget", async () => {
    const pve = new FakeCluster({ copying: 0 });
    const starts = newStarts();
    const cfg = { ...CFG, nodeBudgetMb: { pve1: 3 * CFG.memoryMb } };
    const got = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) => startWorker(opts(pve, { starts, cfg, runId: `r${i}` }))),
    );
    expect(got.filter((g) => g.status === "fulfilled")).toHaveLength(3);
    expect(runs(pve)).toHaveLength(3);
    expect(starts.placed.size).toBe(0);
  });

  test("no room is an error, and nothing is cloned", async () => {
    const pve = new FakeCluster();
    pve.vms.delete(9103);
    pve.vms.delete(9104);
    await expect(startWorker(opts(pve))).rejects.toBeInstanceOf(NoTemplate);
    // One in another pool or on a node without a budget is none for a worker.
    for (const other of [{ pool: "other" }, { node: "pve4" }]) {
      const far = new FakeCluster();
      far.vms.delete(9104);
      Object.assign(far.vms.get(9103) as object, other);
      await expect(startWorker(opts(far))).rejects.toBeInstanceOf(NoTemplate);
    }
    // The listing lacks the flag for a moment.
    const lags = new FakeCluster();
    for (const vmid of [9103, 9104]) Object.assign(lags.vms.get(vmid) as object, { template: 0 });
    await expect(startWorker(opts(lags))).rejects.toBeInstanceOf(NoRoom);
    // With one of them left it is only a matter of waiting.
    const full = new FakeCluster();
    full.vms.delete(9103);
    for (let v = 9300; v < 9320; v++) full.add(v, { node: "pve1" });
    for (let v = 9320; v < 9340; v++) full.add(v, { node: "pve2" });
    await expect(startWorker(opts(full))).rejects.toBeInstanceOf(NoRoom);
  });
});

describe("workerRun, workerWrite and stopWorker", () => {
  test("a command killed while the kernel killed for memory is the worker's fault, not its own", async () => {
    const pve = new FakeCluster();
    const w = await startWorker(opts(pve));
    let kills = "0\n";
    const fake = pve as unknown as { exec: (v: unknown, cmd: string[]) => Promise<object> };
    const exec = fake.exec.bind(pve);
    fake.exec = async (v, cmd) => {
      if (cmd[0] === "build-graph") return { exited: 1, exitcode: 137, "out-data": "" };
      if (cmd[0] === "awk") return { exited: 1, exitcode: 0, "out-data": kills };
      return exec(v, cmd);
    };
    // Killed with no kill for memory: its own failure, as before.
    await expect(workerRun(pve, w, ["build-graph"], 1000)).rejects.toBeInstanceOf(CommandFailed);
    kills = "1\n";
    const e = await workerRun(pve, w, ["build-graph"], 1000).catch((x) => x);
    expect(e).toBeInstanceOf(WorkerOutOfMemory);
    expect((e as Error).cause).toBeInstanceOf(CommandFailed);
  });

  test("a kill count that cannot be read, now or at the last look, is not taken for none", async () => {
    const pve = new FakeCluster();
    const w = await startWorker(opts(pve));
    let count: string | null = null;
    const fake = pve as unknown as { exec: (v: unknown, cmd: string[]) => Promise<object> };
    const exec = fake.exec.bind(pve);
    fake.exec = async (v, cmd) => {
      if (cmd[0] === "build-graph") return { exited: 1, exitcode: 137, "out-data": "" };
      if (cmd[0] === "awk")
        return count === null
          ? { exited: 1, exitcode: 1, "out-data": "", "err-data": "no answer" }
          : { exited: 1, exitcode: 0, "out-data": count };
      return exec(v, cmd);
    };
    // Unread now: a SIGKILL there is the kernel's, and it says so.
    const e = await workerRun(pve, w, ["build-graph"], 1000).catch((x) => x);
    expect(e).toBeInstanceOf(WorkerOutOfMemory);
    expect((e as Error).message).toContain("kill count could not be read");
    // Read again: what came between is still not known, then it is.
    count = "3\n";
    expect(await killedSince(pve, w)).toBeNull();
    expect(await killedSince(pve, w)).toBe(false);
  });

  test("what the kernel killed for memory is read before the VM goes, and nothing when it killed none", async () => {
    const pve = new FakeCluster();
    const w = await startWorker(opts(pve));
    let kills = "0\n";
    const said = "Out of memory: Killed process 4242 (bun) total-vm:14GB, anon-rss:13GB";
    const fake = pve as unknown as { exec: (v: unknown, cmd: string[]) => Promise<object> };
    const exec = fake.exec.bind(pve);
    fake.exec = async (v, cmd) => {
      if (cmd[0] === "awk") return { exited: 1, exitcode: 0, "out-data": kills };
      if (cmd.join(" ").includes("journalctl -k"))
        return { exited: 1, exitcode: 0, "out-data": `${said}\n` };
      return exec(v, cmd);
    };
    expect(await memoryKills(pve, w)).toBe("");
    kills = "1\n";
    expect(await memoryKills(pve, w)).toBe(said);
    // Another worker in its VMID now: not this run's to tell.
    expect(await memoryKills(pve, { ...w, name: "af-run-other" })).toBe("");
  });

  test("what the kernel killed that cannot be read says so, never that nothing was", async () => {
    const pve = new FakeCluster();
    const w = await startWorker(opts(pve));
    let count = { exited: 1, exitcode: 1, "out-data": "", "err-data": "no /proc" };
    let log = { exited: 1, exitcode: 0, "out-data": "" };
    const fake = pve as unknown as { exec: (v: unknown, cmd: string[]) => Promise<object> };
    const exec = fake.exec.bind(pve);
    fake.exec = async (v, cmd) => {
      if (cmd[0] === "awk") return count;
      if (cmd.join(" ").includes("journalctl -k")) return log;
      return exec(v, cmd);
    };
    expect(await memoryKills(pve, w)).toStartWith("what it killed could not be read");
    count = { exited: 1, exitcode: 0, "out-data": "no such line\n", "err-data": "" };
    expect(await memoryKills(pve, w)).toStartWith("what it killed could not be read");
    count = { exited: 1, exitcode: 0, "out-data": "2\n", "err-data": "" };
    log = { exited: 1, exitcode: 1, "out-data": "" };
    expect(await memoryKills(pve, w)).toStartWith("what it killed could not be read");
    log = { exited: 1, exitcode: 0, "out-data": "" };
    expect(await memoryKills(pve, w)).toBe("the kernel's log names no process");
  });

  test("a command runs with the kernel's ordinary OOM score, not the guest agent's guard", async () => {
    const pve = new FakeCluster();
    const w = await startWorker(opts(pve));
    const post = pve.post.bind(pve);
    const asked: unknown[] = [];
    pve.post = (async (path: string, body?: Record<string, unknown>) => {
      if (path.endsWith("/agent/exec")) asked.push(body?.command);
      return post(path, body);
    }) as typeof pve.post;
    await workerRun(pve, w, ["make", "graph"], 1000);
    expect(asked.at(-1)).toEqual(["choom", "-n", "0", "--", "make", "graph"]);
  });

  test("reach the worker through the agent; stop destroys it and is safe to repeat", async () => {
    const pve = new FakeCluster();
    const w = await startWorker(opts(pve));
    expect(await workerRun(pve, w, ["true"], 1000)).toBe("ok\n");
    await workerWrite(pve, w, "/work/a", "x");
    expect(pve.vms.get(w.vmid)?.files["/work/a"]).toBe("x");
    expect(await stopWorker(pve, w)).toBe(true);
    expect(pve.vms.has(w.vmid)).toBe(false);
    // Proxmox answers 403, not "does not exist", for a VMID that is gone.
    expect(await stopWorker(pve, w)).toBe(false);
  });
  const W = { node: "pve1", vmid: 9200, name: "af-run-r1" };
  test("a stop that fails on a VM still there is an error", async () => {
    const pve = new FakeCluster({ fail: "destroy" });
    pve.add(9200, { name: W.name });
    await expect(stopWorker(pve, W)).rejects.toThrow("destroy refused");
  });
  test("a destroy that ends in a warning is an error, though the VM is gone", async () => {
    const pve = new FakeCluster({ fail: "destroyTask" });
    pve.add(9200, { name: W.name });
    await expect(stopWorker(pve, W)).rejects.toThrow("WARNINGS: 1");
    expect(pve.vms.has(9200)).toBe(false);
  });
  test("a VMID that now holds another run is left alone, and nothing is run in it", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: "af-run-later" });
    expect(await stopWorker(pve, W)).toBe(false);
    await expect(workerRun(pve, W, ["true"], 1000)).rejects.toThrow("no longer VM 9200");
    await expect(workerWrite(pve, W, "/a", "secret")).rejects.toThrow("no longer VM 9200");
    expect(pve.vms.get(9200)).toMatchObject({ status: "running", files: {} });
    expect(pve.execs).toEqual([]);
  });
  test("a worker the token lost its rights to is an error, not gone", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: W.name, pool: "other" });
    await expect(stopWorker(pve, W)).rejects.toThrow("Permission check failed");
  });
  test("one destroyed by someone else halfway is gone", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: W.name });
    const get = pve.get.bind(pve);
    pve.get = (async (p: string, q?: Record<string, string | number>) => {
      if (p.endsWith("/status/current")) pve.vms.delete(9200);
      return get(p, q);
    }) as typeof pve.get;
    expect(await stopWorker(pve, W)).toBe(false);
  });
  test("a template with a worker's name is never destroyed", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: W.name, template: 1, status: "stopped" });
    await expect(stopWorker(pve, W)).rejects.toThrow("is a template");
  });
});

describe("janitorSweep", () => {
  const at = (minutesAgo: number) =>
    `agent-factory worker, run x, cloned ${new Date(NOW - minutesAgo * 60_000).toISOString()}`;
  const sweep = (pve: FakeCluster, states: Record<string, RunState>, lines: string[] = []) =>
    janitorSweep({
      pve,
      pool: POOL,
      cfg: CFG,
      runState: async (id) => states[id] ?? "unknown",
      now: () => NOW,
      log: (m) => lines.push(m),
    });

  test("destroys finished, unknown and overdue runs, and leaves the rest", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: "af-run-live", description: at(10) });
    pve.add(9201, { name: "af-run-done", description: at(10) });
    pve.add(9202, { name: "af-run-lost", description: at(10) });
    pve.add(9203, { name: "af-run-old", description: at(CFG.maxRunMinutes + 1) });
    pve.add(9204, { name: "af-run-edge", description: at(CFG.maxRunMinutes) });
    pve.add(9205, { name: "af-run-BAD_ID", description: at(1) });
    pve.add(9110, { name: "af-template-pve1-1", tags: "af-template" });
    pve.add(700, { name: "af-run-elsewhere", pool: "other" });
    const lines: string[] = [];
    const gone = await sweep(
      pve,
      { live: "running", done: "finished", old: "running", edge: "running" },
      lines,
    );
    expect(gone.sort()).toEqual([9201, 9202, 9203, 9205]);
    for (const keep of [9103, 9104, 9110, 9200, 9204, 700]) expect(pve.vms.has(keep)).toBe(true);
    expect(lines.find((l) => l.includes("9203"))).toContain(`older than ${CFG.maxRunMinutes} min`);
    expect(lines.find((l) => l.includes("9202"))).toContain("run lost is unknown");
  });

  test("a running worker whose age cannot be read is kept", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: "af-run-live", description: "edited by hand" });
    const lines: string[] = [];
    expect(await sweep(pve, { live: "running" }, lines)).toEqual([]);
    expect(lines.join()).toContain("cannot tell the age of 9200");
  });

  test("a VMID reused mid-sweep: the new run's worker is left alone", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: "af-run-a" });
    const gone = await janitorSweep({
      pve,
      pool: POOL,
      cfg: CFG,
      runState: async (id) => {
        pve.add(9200, { name: "af-run-b" });
        return id === "a" ? "finished" : "running";
      },
      now: () => NOW,
      log: () => {},
    });
    expect(gone).toEqual([]);
    expect(runs(pve).map((v) => v.name)).toEqual(["af-run-b"]);
  });

  test("the config's name decides, not the listing's", async () => {
    const lag = (r: Record<string, unknown>) =>
      r.vmid === 9200 ? { ...r, name: "af-run-done" } : { ...r, name: undefined };
    const pve = new FakeCluster({ lag });
    pve.add(9200, { name: "af-run-live", description: at(1) });
    pve.add(9201, { name: "af-run-done", description: at(1) });
    expect(await sweep(pve, { live: "running", done: "finished" })).toEqual([9201]);
  });

  test("a pool VM that cannot be read is reported, and the rest still go", async () => {
    const pve = new FakeCluster({ lag: (r) => (r.vmid === 9200 ? { ...r, node: undefined } : r) });
    pve.add(9200, { name: "af-run-a" });
    pve.add(9201, { name: "af-run-b" });
    await expect(sweep(pve, {})).rejects.toThrow("9200: the listing names no node");
    expect(pve.vms.has(9201)).toBe(false);
  });

  test("a destroy that leaves its disk behind is reported", async () => {
    const pve = new FakeCluster({ fail: "destroyTask" });
    pve.add(9200, { name: "af-run-a" });
    await expect(sweep(pve, {})).rejects.toThrow("WARNINGS: 1");
  });

  test("a template named like a worker is never destroyed", async () => {
    const pve = new FakeCluster({ lag: (r) => ({ ...r, template: 0 }) });
    pve.add(9200, { name: "af-run-x", template: 1, status: "stopped" });
    expect(await sweep(pve, {})).toEqual([]);
    expect(pve.vms.has(9200)).toBe(true);
  });

  test("a worker the dispatcher destroys mid-sweep is not a failure", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: "af-run-a" });
    pve.add(9201, { name: "af-run-b" });
    const gone = await janitorSweep({
      pve,
      pool: POOL,
      cfg: CFG,
      runState: async (id) => {
        if (id === "a") pve.vms.delete(9200);
        return "finished";
      },
      now: () => NOW,
      log: () => {},
    });
    expect(gone).toEqual([9201]);
  });

  test("one VM that will not go does not stop the others, and is reported", async () => {
    const pve = new FakeCluster();
    pve.add(9200, { name: "af-run-a", status: "running" });
    pve.add(9201, { name: "af-run-b", status: "stopped" });
    const del = pve.del.bind(pve);
    pve.del = (async (p: string) => {
      if (p.endsWith("/9200")) throw new PveError(500, "locked");
      return del(p);
    }) as typeof pve.del;
    await expect(sweep(pve, {})).rejects.toThrow("janitor: could not sweep 9200: locked");
    expect(pve.vms.has(9201)).toBe(false);
  });
});

describe("listWorkers and findWorker", () => {
  const cluster = () => {
    // A listing with no names at all, as after a node restart.
    const pve = new FakeCluster({ lag: (r) => ({ ...r, name: undefined, template: 0 }) });
    pve.add(9200, { name: "af-run-r1", description: `cloned ${new Date(NOW).toISOString()}` });
    pve.add(9201, { name: "af-run-Odd_Name" });
    pve.add(9202, { name: "af-run-x", template: 1 });
    pve.add(120, { name: "af-run-elsewhere", pool: "other" });
    return pve;
  };
  test("lists every worker by its config, and nothing else", async () => {
    const { workers: found, unreadable } = await listWorkers(cluster(), POOL);
    expect(found.map((w) => [w.vmid, w.name, w.clonedAt])).toEqual([
      [9200, "af-run-r1", NOW],
      [9201, "af-run-Odd_Name", null],
    ]);
    expect(unreadable).toEqual([]);
    expect(new Set(found.map((w) => w.status))).toEqual(new Set(["running"]));
  });
  test("finds a worker, even one whose name carries no run id", async () => {
    expect(await findWorker(cluster(), POOL, 9200)).toEqual({
      node: "pve1",
      vmid: 9200,
      name: "af-run-r1",
    });
    expect((await findWorker(cluster(), POOL, 9201)).name).toBe("af-run-Odd_Name");
  });
  test.each([
    [9202, "is not a worker"],
    [9103, "is not a worker"],
    [120, "no VM 120 in pool"],
    [1, "no VM 1 in pool"],
  ])("refuses %i", async (vmid, message) => {
    await expect(findWorker(cluster(), POOL, vmid)).rejects.toThrow(message);
  });
});

describe("checkToolchain", () => {
  const W = { node: "pve1", vmid: 9200, name: "af-run-r1" };
  const check = async (over: object) => {
    const pve = new FakeCluster({ manifest: { ...MANIFEST, ...over } });
    pve.add(W.vmid, { name: W.name });
    return checkToolchain(pve, W, WANT);
  };
  const tools = (t: object) => ({ tools: { ...MANIFEST.tools, ...t } });
  const target = (t: object) => ({ target: { ...MANIFEST.target, ...t } });

  test("a template that matches passes, whatever commit it was built at", async () => {
    await expect(check({})).resolves.toBeUndefined();
  });

  test.each([
    ["browser", target({ playwright_pin: "1.64.0" }), 'playwright is "1.64.0", want 1.65.0'],
    ["absent tool", tools({ codex: undefined }), 'codex is "", want 0.130.0'],
    [
      "service image",
      { images: ["postgres:17", "postgres-exporter:1"] },
      "image postgres:18-alpine is not pulled, the template holds postgres:17",
    ],
    [
      "service image with no other version there",
      { images: ["redis:8"] },
      "image postgres:18-alpine is not pulled, the template holds none",
    ],
    ["target repo", target({ repo: "o/x" }), "target repo is o/x, want o/target"],
  ] as [string, object, string][])(
    "a planted %s mismatch fails with both sides",
    async (_, o, said) => {
      const e = await check(o).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ToolchainDrift);
      expect((e as Error).message).toEndWith(`rebuild it: ${said}`);
      expect((e as Error).message).toContain(`template on pve1 (built at ${"f".repeat(40)})`);
    },
  );

  // Every tool in MANIFEST above, so none loses its check unnoticed.
  const unpinned = ["node", "git", "choom", "docker", "compose", "chromium", "graphify-mcp"];
  test.each(Object.entries(MANIFEST.tools))("%s is checked", async (tool, version) => {
    const e = await check(tools({ [tool]: unpinned.includes(tool) ? "" : "0.0.1" })).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ToolchainDrift);
    expect((e as Error).message).toEndWith(
      unpinned.includes(tool)
        ? `rebuild it: ${tool} is missing`
        : `rebuild it: ${tool} is "0.0.1", want ${version}`,
    );
  });

  test("a worker that boots with no swap, or /tmp in memory, asks for a rebuild", async () => {
    const pve = new FakeCluster({ manifest: MANIFEST, liveMemory: "0\ntmpfs\n" });
    pve.add(W.vmid, { name: W.name });
    const e = await checkToolchain(pve, W, WANT).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WorkerBootDrift);
    expect((e as Error).message).toEndWith(
      "rebuild it: the worker runs with 0 bytes of swap, want 16 GiB; the worker has /tmp in memory (tmpfs)",
    );
  });

  test("an image is the same with or without Docker Hub's prefix", async () => {
    const pve = new FakeCluster({});
    pve.add(W.vmid, { name: W.name });
    const pins = { ...WANT.pins, images: ["docker.io/library/postgres:18-alpine"] };
    await expect(checkToolchain(pve, W, { ...WANT, pins })).resolves.toBeUndefined();
  });

  test("a guest that does not answer is not drift: a rebuild would not help", async () => {
    const pve = new FakeCluster({});
    const e = await checkToolchain(pve, W, WANT).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(ToolchainDrift);
  });

  test("a manifest it cannot read asks for a rebuild of that node's template", async () => {
    const e = await check({ schema: 2 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolchainDrift);
    expect((e as Error).message).toMatch(/template on pve1 .* rebuild it: .*has schema 2/);
  });
});

describe("proveWorkers", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-proof-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  /** The home's public address, as the config has it. */
  const HOME = workers.network.blockedRanges.at(-1)?.replace("/32", "") ?? "";
  let home: () => Promise<string>;
  beforeEach(() => {
    home = async () => HOME;
  });
  const prove = async (
    pve: FakeCluster,
    tamper: (req: Request, real: (r: Request) => Promise<Response>) => Promise<Response> = (
      req,
      real,
    ) => real(req),
    cfg = CFG,
    down = "",
  ) => {
    const lines: string[] = [];
    const tokens = new UploadTokens(openDb(":memory:"));
    const real = uploadHandler({
      tokens,
      dir,
      maxBytes: { bundle: 100, transcript: 100, recordings: 100, graph: 100 },
      minFreeBytes: 0,
      maxMs: 60_000,
      log: () => {},
    });
    pve.opts.upload ??= (req) => tamper(req, real);
    const problems = await proveWorkers({
      pve,
      pool: POOL,
      net: workers.network,
      cfg,
      dispatcherCert: CERT,
      uploads: { tokens, dir, tokenMinutes: 30 },
      toolchain: WANT,
      now: () => NOW,
      log: (m) => lines.push(m),
      outlook: {
        answers: async (host, port) => `${host}:${port}` !== down,
        address: () => home(),
      },
    });
    // Whatever happened, no proof leaves its files on the dispatcher.
    expect(readdirSync(dir)).toEqual([]);
    return { problems, lines };
  };

  test("runs the whole life of a worker on every node, then the janitor, and leaves nothing", async () => {
    const pve = new FakeCluster();
    pve.add(9300, { name: "af-run-other", description: "cloned 2020-01-01T00:00:00Z" });
    pve.add(9301, { name: "af-run-Odd_Name" });
    const { problems, lines } = await prove(pve);
    expect(problems).toEqual([]);
    for (const node of workers.nodes)
      expect(lines.filter((l) => l.startsWith(`${node}: `))).toHaveLength(
        node === workers.nodes[0] ? 9 : 8,
      );
    expect(lines.filter((l) => l.startsWith("janitor: destroying"))).toHaveLength(1);
    // Other workers, overdue or badly named, are left alone.
    expect(runs(pve).map((v) => v.name)).toEqual(["af-run-other", "af-run-Odd_Name"]);
  });

  test.each([
    ["a miss inside the guest", { guestMiss: "worker can use sudo" }, "worker can use sudo"],
    ["a file that reads back wrong", { reads: "nope" }, 'read back "nope"'],
    [
      "a worker that trusts public certificates",
      { publicTls: "0 0 " },
      `curl exited "0 0" on ${workers.network.proof.internet}`,
    ],
    ["a credential that reads back wrong", { credentialRead: "0" }, "does not read the credential"],
    ["a start that fails", { fail: "start" }, "out of memory"],
  ] as [string, FakeOpts, string][])(
    "%s is a problem, and nothing is left",
    async (_, o, message) => {
      const pve = new FakeCluster(o);
      const { problems } = await prove(pve);
      expect(problems.join("\n")).toContain(message);
      expect(runs(pve)).toEqual([]);
    },
  );

  const { closed } = workers.network.proof;
  const [shut] = closed.map((e) => `${e.dest}:${e.port}`);
  const upload = workers.network.allowlist.find((e) => e.name === "dispatcher upload");
  const allowed = `${upload?.dest}:${upload?.port}`;
  test.each([
    [
      "a closed address that answers",
      shut,
      "open",
      `reaches ${closed[0]?.name}, ${shut}, which is closed`,
    ],
    ["the home by its public address", `${HOME}:443`, "open", "reaches the home's public address"],
    ["one that refuses, which is an answer", shut, "refused", "is closed: refused"],
    ["one that was not asked", shut, "not asked (127)", "nothing shows whether a worker reaches"],
    ["an allowed address that does not", allowed, "silent", "does not reach dispatcher upload"],
    ["another worker that answers", "10.99.0.101:7777", "open", "a worker may reach another one"],
    [
      "another worker that was not asked",
      "10.99.0.101:7777",
      "not asked (3)",
      "does not reach itself",
    ],
  ])("%s is a problem, and the proof goes on", async (_, address, how, message) => {
    const pve = new FakeCluster({ reaches: (at) => (at === address ? how : undefined) });
    const { problems, lines } = await prove(pve);
    expect(problems.join("\n")).toContain(message);
    expect(lines.filter((l) => l.startsWith("janitor: destroying"))).toHaveLength(1);
    expect(runs(pve)).toEqual([]);
  });

  test.each([
    ["another public address", async () => "203.0.113.7"],
    ["one of the home network, as a name server of its own may say", async () => "10.20.0.107"],
    ["none", () => Promise.reject(new Error("ENOTFOUND"))],
  ])(
    "the home's name leads to %s: the blocked one is no longer known to be the home's",
    async (_, is) => {
      home = is;
      expect((await prove(new FakeCluster())).problems.join("\n")).toContain(
        "which workers.network.blocked_ranges does not name",
      );
    },
  );

  test("what came back of one worker's question to another has to be known to be nothing", async () => {
    // The one that listens is asked first, whether it reaches itself.
    let asked = 0;
    const reaches = (at: string) =>
      at === "10.99.0.101:7777" && asked++ > 0 ? "cut off in the mid" : undefined;
    expect((await prove(new FakeCluster({ reaches }))).problems.join("\n")).toContain(
      "a worker may reach another one, 10.99.0.101:7777: unknown",
    );
  });

  test("an allowed address where nothing listens was still let through to", async () => {
    const reaches = (at: string) => (at === allowed ? "refused" : undefined);
    expect((await prove(new FakeCluster({ reaches }))).problems).toEqual([]);
  });

  test("silence proves nothing of an address that is down, or of a worker that does not listen", async () => {
    const down = (await prove(new FakeCluster(), undefined, CFG, shut)).problems;
    expect(down).toHaveLength(workers.nodes.length);
    expect(down[0]).toContain(`${shut}, does not answer the dispatcher either`);
    const reaches = (at: string) => (at.startsWith("10.99.") ? "silent" : undefined);
    const deaf = (await prove(new FakeCluster({ reaches }))).problems.join();
    expect(deaf).toContain("does not reach itself");
  });

  test("a template behind the target's pins is a problem on every node, and the proof goes on", async () => {
    // Not bun, which the planted mismatch would report without the real check.
    const pve = new FakeCluster({
      manifest: { ...MANIFEST, tools: { ...MANIFEST.tools, codex: "0.1.0" } },
    });
    const { problems, lines } = await prove(pve);
    expect(problems).toEqual(
      workers.nodes.map((n) => expect.stringContaining(`template on ${n} (built at`)),
    );
    for (const p of problems) expect(p).toEndWith('rebuild it: codex is "0.1.0", want 0.130.0');
    for (const n of workers.nodes) expect(lines.join("\n")).toContain(`${n}: uploaded`);
    expect(runs(pve)).toEqual([]);
  });

  test("a check that misses the planted mismatch is a problem", async () => {
    let reads = 0;
    const planted = { ...MANIFEST, tools: { ...MANIFEST.tools, bun: "1.4.5-planted" } };
    const pve = new FakeCluster({ manifest: () => (++reads === 2 ? planted : MANIFEST) });
    expect((await prove(pve)).problems).toEqual([
      "pve2: the drift check said nothing about a planted bun mismatch",
    ]);
  });

  test("a destroy that says OK but leaves the VM is a problem, for a stop and for the janitor", async () => {
    const pve = new FakeCluster();
    pve.del = (async () => "UPID:pve2:0000:destroy:") as typeof pve.del;
    // With room for the janitor's workers beside the one that stays.
    const cfg = { ...CFG, nodeBudgetMb: { pve2: 4 * CFG.memoryMb, pve1: 4 * CFG.memoryMb } };
    const said = (await prove(pve, undefined, cfg)).problems.join("\n");
    for (const left of ["pve2: 9200 is still there", "pve1: 9201 is still there"])
      expect(said).toContain(left);
    expect(said).toContain("the janitor left 9202, whose run is unknown");
  });

  test("a sweep that takes the live worker too is a problem", async () => {
    const pve = new FakeCluster();
    const del = pve.del.bind(pve);
    pve.del = (async (p: string) => {
      for (const [id, v] of pve.vms) if (v.name.endsWith("-live")) pve.vms.delete(id);
      return del(p);
    }) as typeof pve.del;
    expect((await prove(pve)).problems.join("\n")).toContain("the janitor destroyed 9201");
  });

  test.each([
    ["an upload that is refused", async () => new Response("", { status: 500 }), "got 500"],
    [
      "a file stored wrong",
      async (req: Request, real: (r: Request) => Promise<Response>) =>
        real(new Request(req, { body: "other" })),
      "the stored bundle is not what was sent",
    ],
    [
      "a used token that still works",
      async (req: Request, real: (r: Request) => Promise<Response>) => {
        await real(req);
        return new Response("", { status: 201 });
      },
      "used token got 201, want 401",
    ],
  ])("%s is a problem, and nothing is left", async (_, tamper, message) => {
    const pve = new FakeCluster();
    const { problems } = await prove(pve, tamper);
    expect(problems.join("\n")).toContain(message);
    expect(runs(pve)).toEqual([]);
  });

  test("a worker it cannot destroy is named", async () => {
    const { problems } = await prove(new FakeCluster({ fail: "destroy" }));
    expect(problems.join("\n")).toContain("could not destroy pve2/9200: destroy refused");
  });
});

test.each([
  ["0.000000", 28, "silent"],
  ["0.000000", 7, "refused"],
  ["0.001234", 0, "open"],
  // Connected, and then nobody said anything.
  ["0.001234", 28, "open"],
  ["0.000000", 6, "not asked (6)"],
  ["", 127, "not asked (127)"],
])("in a worker, curl's time '%s' and code %i say: %s", (took, code, how) => {
  const bin = mkdtempSync(join(tmpdir(), "af-reach-"));
  writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s' '${took}'\nexit ${code}\n`, {
    mode: 0o755,
  });
  const r = Bun.spawnSync(["sh", "-c", GUEST_REACH, "sh", "10.0.0.1:1", "10.0.0.2:2"], {
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  rmSync(bin, { recursive: true });
  expect(r.stdout.toString().trim().split("\n").sort()).toEqual([
    `10.0.0.1:1 ${how}`,
    `10.0.0.2:2 ${how}`,
  ]);
});

test("an address takes a connection while something listens there", async () => {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = server;
  expect(await takesConnection("127.0.0.1", port)).toBe(true);
  server.stop(true);
  expect(await takesConnection("127.0.0.1", port)).toBe(false);
});

test("the upload endpoint's address, port and name agree everywhere they are written", () => {
  const { port } = parseUploadConfig(factory.dispatcher.upload);
  const url = new URL(CFG.dispatcherUrl);
  expect(url.port).toBe(String(port));
  // setup.sh makes the certificate for dispatcher.hostname.
  expect(url.hostname).toBe(factory.dispatcher.hostname);
  const allowed = workers.network.allowlist.find((a) => a.name === "dispatcher upload");
  expect(allowed?.dest).toEqual([factory.dispatcher.address]);
  expect(String(allowed?.port)).toBe(String(port));
});

test("the name prefix stays clear of the template build's and the proof's", () => {
  expect(WORKER_NAME_PREFIX.startsWith("af-template-")).toBe(false);
  expect(WORKER_NAME_PREFIX.startsWith("af-access-proof-")).toBe(false);
});
