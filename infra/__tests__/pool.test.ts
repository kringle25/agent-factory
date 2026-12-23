/** The commands that work in the pool: the workers', and the template build. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BuilderPve } from "../../packages/dispatcher/src/__tests__/builder-pve";
import { CERT, CFG, FakeCluster, runs } from "../../packages/dispatcher/src/__tests__/fake-cluster";
import { freePort } from "../../packages/dispatcher/src/__tests__/ports";
import { loadTarget } from "../../packages/dispatcher/src/proxmox/connect";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import { acquireLock } from "../../packages/dispatcher/src/proxmox/template-build";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import { readConfig } from "../cli";
import { withWorker } from "../live/one-worker";
import { main as template } from "../proxmox/build-template";
import { main as workers } from "../proxmox/workers";
import { type Answer, type FakeNode, failed, fakeNode, printed } from "./fake-node";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PINS = { bun: "1.4.5", playwright: "1.65.0", images: ["postgres:18-alpine"] };

const { workers: raw } = (await readConfig("factory.yaml")) as { workers: { template: unknown } };
const { nodes } = parseWorkersConfig(raw);
const [first = "", second = ""] = nodes;
const plan = parseTemplateConfig(raw.template);
const target = await loadTarget(plan.target);
/** What a template built from the config and those pins says about itself. */
const MANIFEST = {
  ...{
    schema: 1,
    node: first,
    base_image: plan.image.name,
    os: {
      ...{
        debian: "13",
        kernel: "6",
        guest_agent_oom: "-1000",
        guest_agent_oom_policy: "continue",
      },
      ...{ swap_bytes: String(16 * 2 ** 30), tmp_mount: "masked" },
    },
    images: PINS.images,
  },
  tools: {
    ...{
      bun: PINS.bun,
      node: "20",
      git: "2",
      choom: "2.41",
      docker: "29",
      compose: "2",
      chromium: "c",
    },
    ...{ "claude-code": plan.tools.claudeCode, codex: plan.tools.codex },
    ...{ opencode: plan.tools.opencode, uv: plan.tools.uv.version, playwright: PINS.playwright },
    ...{ graphify: plan.tools.graphify, "graphify-mcp": "1", "oxc-parser": plan.tools.oxcParser },
    interceptor: plan.tools.interceptor.commit,
  },
  target: {
    ...{ repo: target.forgeRepo, commit: COMMIT, playwright_pin: PINS.playwright },
    mirror: `/srv/agent-factory/mirrors/${target.forgeRepo.split("/")[1]}.git`,
  },
};
/** The config with every file and port the commands take on the dispatcher in the test's folder. */
const here = (port = 1) =>
  node.config((f) => {
    const { workers: w, dispatcher: d } = f as never as {
      workers: { template: { lock_file: string; rebuild_file: string } };
      dispatcher: { upload: object };
    };
    w.template.lock_file = `${node.dir}/lock`;
    w.template.rebuild_file = `${node.dir}/wanted`;
    const [dir, tls_cert, tls_key] = ["up", "crt", "key"].map((n) => `${node.dir}/${n}`);
    Object.assign(d.upload, { proof_port: port, dir, tls_cert, tls_key, min_free_mb: 1 });
  });

let answer: (node: string) => Answer;
let node: FakeNode;
let forge: { mockRestore: () => void };
beforeEach(async () => {
  answer = () => ({});
  node = fakeNode((call) => answer(call.node));
  await Bun.write(`${node.dir}/forge-token`, "a-forge-token-of-the-tests\n");
  process.env.AF_FORGE_TOKEN_FILE = `${node.dir}/forge-token`;
  // Never the host's own status of the tool copy.
  process.env.AF_TOOL_MIRROR_DIR = `${node.dir}/tool-mirror`;
  const real = globalThis.fetch;
  const faked = async (url: string, init?: RequestInit) => {
    const path = /\/api\/v1\/repos\/[^/]+\/[^/]+(\/.*)$/.exec(String(url))?.[1];
    if (!path) {
      // The test's own upload server, and nobody else's.
      if (new URL(url).hostname !== "localhost") throw new Error(`a test tried to reach ${url}`);
      return real(url, init);
    }
    if (path.startsWith("/branches/")) return Response.json({ commit: { id: COMMIT } });
    if (path.includes("tool-versions")) return new Response(`bun ${PINS.bun}\n`);
    if (path.includes("package.json"))
      return new Response(`{ "playwright": "${PINS.playwright}" }`);
    return new Response(`services:\n  db:\n    image: ${PINS.images[0]}\n`);
  };
  forge = spyOn(globalThis, "fetch").mockImplementation(faked as unknown as typeof fetch);
});
afterEach(() => {
  forge.mockRestore();
  delete process.env.AF_FORGE_TOKEN_FILE;
  delete process.env.AF_TOOL_MIRROR_DIR;
  node[Symbol.dispose]();
});

test("workers are listed with their age", async () => {
  const pve = new FakeCluster();
  const cloned = new Date(Date.now() - 5 * 60_000).toISOString().replace(/\.\d+Z/, "Z");
  pve.add(9300, { name: "af-run-one", description: `cloned ${cloned}` });
  pve.add(9301, { name: "af-run-two", description: "" });
  const { code, out } = await printed(() => workers(["list"], async () => pve));
  expect(code).toBe(0);
  expect(out).toMatch(/\/9300 af-run-one, 5 min, /);
  expect(out).toMatch(/\/9301 af-run-two, age unknown, /);
  expect(out).toEndWith("2 worker(s)");
});

test("one worker is destroyed by its number, and nothing that is none", async () => {
  const pve = new FakeCluster();
  pve.add(9300, { name: "af-run-one" });
  const run = (...argv: string[]) => printed(() => workers(argv, async () => pve));
  expect(await run("destroy", "9300")).toMatchObject({
    ...{ code: 0, out: expect.stringMatching(/^destroyed \w+\/9300 \(af-run-one\)$/) },
  });
  expect(pve.vms.has(9300)).toBeFalse();
  await expect(run("destroy", "9100")).rejects.toThrow("9100");
  for (const words of [["destroy", "x"], ["drop"], []]) expect((await run(...words)).code).toBe(2);
});

test("the base image is made on each node, and one that fails is said", async () => {
  answer = (n) => (n === second ? failed("sha512 mismatch", 1) : { out: "base ready\n" });
  const run = (...argv: string[]) => printed(() => template(argv));
  const { code, out, err } = await run("base");
  expect(code).toBe(1);
  expect(out).toContain(`${first}: base ready`);
  expect(out).toContain(`${second}: sha512 mismatch`);
  expect(err).toBe(`${second}: base failed (exit 1)`);
  expect(node.calls.map((c) => [c.node, c.argv.join(" "), c.force]).sort()).toEqual(
    [...nodes].sort().map((n) => [n, "bash -s", "0"]),
  );
  expect((await run("base", "--force", first)).code).toBe(0);
  expect(node.calls.at(-1)).toMatchObject({ node: first, force: "1" });
  expect((await run("bake")).code).toBe(2);
  await expect(run("base", "pve99")).rejects.toThrow("pve99");
});

test("a build that fails says so last, in one line, and lets the next one in", async () => {
  await here();
  // The node refuses to make the VM.
  const pve = new BuilderPve({
    node: first,
    fail: (method, path) =>
      method === "POST" && path.endsWith("/qemu") ? new Error("no space\nand more") : undefined,
  });
  for (let i = 0; i < 2; i++) {
    const { code, out, err } = await printed(() => template(["build", first], async () => pve));
    expect(code).toBe(1);
    expect(out).toContain(`at ${COMMIT}: {"bun":"1.4.5"`);
    expect(err.split("\n").at(-1)).toBe(`FAILED: ${first}: no space`);
  }
  expect(pve.vms.size).toBe(0);
});

test("a build asked for while the lock is held waits for it, says so in its waiting file, then builds", async () => {
  await here();
  // The proofs, a play or a worker tool have the lock when the dispatcher asks for a rebuild.
  const held = await acquireLock(`${node.dir}/lock`);
  const pve = new BuilderPve({ node: first, provisionExit: 0, manifest: MANIFEST });
  const going = printed(() => template(["build", first], async () => pve));
  await Bun.sleep(300);
  expect(pve.vms.size).toBe(0);
  // While it waits, its pid is where the proofs look before each one.
  expect(Number(await Bun.file(`${node.dir}/lock.waiting`).text())).toBe(process.pid);
  held();
  const { code, out } = await going;
  expect(out).toContain(
    "waiting: a template build, the live proofs, a play or a worker tool is running",
  );
  expect(code).toBe(0);
  expect([...pve.vms.values()].map((v) => v.template)).toEqual([1]);
  expect(await Bun.file(`${node.dir}/lock.waiting`).exists()).toBe(false);
}, 20_000);

test("a build that waits past its time fails, holds nothing back, and leaves the request alone", async () => {
  await here();
  const held = await acquireLock(`${node.dir}/lock`);
  // Asked for while it waited: that one is for the next build, which reads the new config.
  await Bun.write(`${node.dir}/wanted`, "too old\n");
  const pve = new BuilderPve({ node: first, provisionExit: 0, manifest: MANIFEST });
  await expect(template(["build", first], async () => pve, 50)).rejects.toThrow(/waited 0 minutes/);
  held();
  expect(pve.vms.size).toBe(0);
  expect(await Bun.file(`${node.dir}/lock.waiting`).exists()).toBe(false);
  expect(await Bun.file(`${node.dir}/wanted`).text()).toBe("too old\n");
}, 20_000);

test("a build leaves a template, and tells it what the target pins", async () => {
  await here();
  const pve = new BuilderPve({ node: first, provisionExit: 0, manifest: MANIFEST });
  const { code, err } = await printed(() => template(["build", first], async () => pve));
  // No package token here: the build goes on from GitHub, and that is told, for the alerts too.
  expect(code).toBe(0);
  expect(err.trim()).toBe(
    "tool mirror: there is no package token (forge-packages.token): Bun and uv come from GitHub",
  );
  expect([...pve.vms.values()].map((v) => v.template)).toEqual([1]);
  const status = (name: string) => Bun.file(`${node.dir}/tool-mirror/${name}.json`).json();
  expect((await status("template-stock")).problems).toEqual([
    "there is no package token (forge-packages.token): Bun and uv come from GitHub",
  ]);
  expect((await status(`template-${first}`)).problems).toEqual([]);
});

test("the proof of the workers serves its own uploads, and frees the lock and the port", async () => {
  const port = freePort();
  await here(port);
  const made = Bun.spawnSync([
    ...["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    ...["-nodes", "-keyout", `${node.dir}/key`, "-out", `${node.dir}/crt`, "-days", "2"],
    ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
  ]);
  expect(made.exitCode).toBe(0);
  const ca = await Bun.file(`${node.dir}/crt`).text();
  const upload = async (req: Request) =>
    fetch(`https://localhost:${port}${new URL(req.url).pathname}`, {
      ...{ method: "PUT", headers: req.headers, body: await req.text(), tls: { ca } },
    });
  // Beside the dispatcher's own, on the proofs' port.
  const url = `https://${new URL(CFG.dispatcherUrl).hostname}:${port}`;
  // The dispatcher's own look at the closed addresses, without the network: on a machine
  // off the home network they answer nothing, and the proof failed for that alone.
  const { network } = parseWorkersConfig(
    ((await readConfig("factory.yaml")) as { workers: unknown }).workers,
  );
  const home = network.blockedRanges.find((r) => r.endsWith("/32"))?.replace("/32", "");
  if (!home) throw new Error("workers.network.blocked_ranges names no home address");
  // Counted apart: each is a call the network would otherwise get.
  let answered = 0;
  let looked = 0;
  const outlook = {
    answers: async () => {
      answered++;
      return true;
    },
    address: async () => {
      looked++;
      return home;
    },
  };
  const prove = (pve: FakeCluster) => printed(() => workers(["prove"], async () => pve, outlook));
  const good = await prove(new FakeCluster({ manifest: MANIFEST, upload, url }));
  expect(good.err).toBe("");
  expect(good).toMatchObject({
    code: 0,
    out: expect.stringContaining(`proven on ${nodes.join(" and ")}`),
  });
  // Asked of the fake, never of the network: both questions.
  expect(answered).toBeGreaterThan(0);
  expect(looked).toBeGreaterThan(0);
  const bad = await prove(new FakeCluster({ manifest: MANIFEST, upload, url, reads: "nope" }));
  // It fails for the fault planted, and not for a network it could not reach.
  // Plain checks: toMatchObject with an asymmetric matcher wrote the matcher into what it
  // checked (Bun 1.4.5, not 1.5.0), so bad.err would no longer have been the text read after it.
  expect(bad.code).toBe(1);
  expect(bad.err).toContain('read back "nope"');
  expect(bad.err).not.toContain("does not answer the dispatcher");
});

test("a live tool's worker is gone after it, whatever the tool did", async () => {
  await here();
  await Bun.write(`${node.dir}/crt`, CERT);
  const pve = new FakeCluster();
  const logs: string[] = [];
  const use = (act: () => Promise<void>) =>
    withWorker(
      "try",
      (m) => logs.push(m),
      act,
      async () => pve,
    );
  let there = 0;
  const gone = await use(async () => {
    there = runs(pve).length;
  });
  expect([there, gone, runs(pve)]).toEqual([1, true, []]);
  const failing = use(async () => {
    throw new Error("the tool's own error");
  });
  await expect(failing).rejects.toThrow("the tool's own error");
  expect(runs(pve)).toEqual([]);
});
