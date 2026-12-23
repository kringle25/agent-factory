import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccessConfig } from "../proxmox/access-plan";
import { type PveClient, PveError } from "../proxmox/api";
import { connectPool, lasting, loadTarget, readForgeToken } from "../proxmox/connect";
import { redact } from "../secrets";

let dir: string;
let file: string;
let access: AccessConfig;
const ENV = ["AF_PROXMOX_TOKEN_FILE", "AF_FORGE_TOKEN_FILE"] as const;
const before = ENV.map((k) => process.env[k]);

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "af-connect-"));
  file = join(dir, "token");
  access = { user: "factory@pve", token: "t1", secretFile: file } as AccessConfig;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const [i, k] of ENV.entries()) {
    const was = before[i];
    if (was === undefined) delete process.env[k];
    else process.env[k] = was;
  }
});

test("the pool is reached with the configured token and no other", async () => {
  await expect(connectPool(access, [])).rejects.toThrow(file);
  writeFileSync(file, "factory@pve!other=p00l-secret-0123\n");
  const refused = connectPool(access, []);
  await expect(refused).rejects.toThrow(`${file} does not hold factory@pve!t1's secret`);
  await expect(refused).rejects.not.toThrow("p00l-secret-0123");
  // It is a secret all the same, also without its name.
  expect(redact("p00l-secret-0123")).toBe("[REDACTED]");
  writeFileSync(file, "factory@pve!t1=short\n");
  await expect(connectPool(access, [])).rejects.toThrow(`${file}: a secret of fewer than 12`);
  // With the right one it goes on to ask the hosts.
  writeFileSync(file, "factory@pve!t1=p00l-secret-0123\n");
  await expect(connectPool(access, [])).rejects.toThrow("no hosts configured");
  process.env.AF_PROXMOX_TOKEN_FILE = join(dir, "elsewhere");
  await expect(connectPool(access, [])).rejects.toThrow("elsewhere");
});

test("a host that hangs costs no more than the limit, and nothing once let go", async () => {
  writeFileSync(file, "factory@pve!t1=p00l-secret-0123\n");
  const asked = spyOn(globalThis, "fetch").mockImplementation(
    ((_: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        const { signal } = init;
        const end = () => reject(signal?.reason);
        if (signal?.aborted) end();
        signal?.addEventListener("abort", end);
      })) as unknown as typeof fetch,
  );
  try {
    const over = new AbortController();
    const limits = { requestMs: 5, signal: over.signal };
    await expect(connectPool(access, ["a", "b"], limits)).rejects.toThrow(/timed out/);
    expect(asked).toHaveBeenCalledTimes(2);
    const left = connectPool(access, ["a"], { requestMs: 60_000, signal: over.signal });
    over.abort(new Error("let go"));
    await expect(left).rejects.toThrow("let go");
  } finally {
    asked.mockRestore();
  }
});

test("a lasting client connects anew once its host gave no answer, and not before", async () => {
  let connects = 0;
  let fails: Error | null = null;
  const pve = lasting(async () => {
    const host = ++connects;
    const say = async (what: string) => {
      if (fails) throw fails;
      return `${what} at ${host}`;
    };
    return {
      ...{ get: (p: string) => say(`get ${p}`), post: (p: string) => say(`post ${p}`) },
      ...{ put: (p: string) => say(`put ${p}`), del: (p: string) => say(`del ${p}`) },
    } as unknown as PveClient;
  });
  expect(connects).toBe(0);
  const all = await Promise.all([pve.get("/a"), pve.post("/b"), pve.put("/c"), pve.del("/d")]);
  expect(all.join()).toBe("get /a at 1,post /b at 1,put /c at 1,del /d at 1");
  fails = new PveError(403, "not allowed");
  await expect(pve.get("/a")).rejects.toThrow("not allowed");
  fails = null;
  expect(await pve.get("/a")).toBe("get /a at 1");
  fails = new Error("The socket connection was closed");
  // Asked once: what came of it is not known.
  await expect(Promise.allSettled([pve.post("/b"), pve.get("/a")])).resolves.toMatchObject([
    ...[{ status: "rejected" }, { status: "rejected" }],
  ]);
  expect(connects).toBe(1);
  fails = null;
  expect(await pve.get("/a")).toBe("get /a at 2");
  // The token was replaced: connecting reads the new one.
  fails = new PveError(401, "invalid token value");
  await expect(pve.get("/a")).rejects.toThrow("invalid token");
  fails = null;
  expect(await pve.get("/a")).toBe("get /a at 3");
});

test("a lasting client tries to connect again after it could not", async () => {
  let tries = 0;
  const pve = lasting(async () => {
    if (++tries === 1) throw new Error("no host answers");
    return { get: async () => "here" } as unknown as PveClient;
  });
  await expect(pve.get("/a")).rejects.toThrow("no host answers");
  expect(await pve.get<string>("/a")).toBe("here");
});

test("a target is read from its file", async () => {
  expect((await loadTarget("example")).protectedBranch).toBe("main");
  await expect(loadTarget("nowhere")).rejects.toThrow("nowhere.yaml");
});

test("the forge token is what its file holds, and never nothing", async () => {
  process.env.AF_FORGE_TOKEN_FILE = file;
  await expect(readForgeToken()).rejects.toThrow(file);
  writeFileSync(file, "\n");
  await expect(readForgeToken()).rejects.toThrow("is empty");
  writeFileSync(file, "abc\n");
  await expect(readForgeToken()).rejects.toThrow(`${file}: a secret of fewer than 12 characters`);
  writeFileSync(file, "a-forge-token-0123\n");
  expect(await readForgeToken()).toBe("a-forge-token-0123");
  expect(redact("a-forge-token-0123")).toBe("[REDACTED]");
});
