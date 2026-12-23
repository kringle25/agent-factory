import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { giveCredential } from "../credential";
import { dataHoldsSecret, dieClean, holdsSecret, keepOnce, keepSecret, redact } from "../secrets";
import { openDb } from "../store";
import { UploadTokens } from "../upload";
import { FakeCluster } from "./fake-cluster";

const W = { node: "pve1", vmid: 9200, name: "af-run-r9200" };

test("a kept secret is taken out in each form it is written in", () => {
  const secret = keepSecret('a"b/c+d=\\(0)!~123456');
  const inForm = new URLSearchParams({ s: secret }).toString().slice(2);
  const inJson = JSON.stringify(secret).slice(1, -1);
  for (const form of [secret, inJson, encodeURIComponent(secret), inForm])
    expect(redact(`<${form}> ${form}`)).toBe("<[REDACTED]> [REDACTED]");
  expect(redact("nothing here")).toBe("nothing here");
});

test("also in base64 and in hex, wherever in a longer text it starts", () => {
  const secret = keepSecret("k?y>~0123456789-é");
  for (const before of ["", "a", "ab", "abc"])
    for (const form of ["base64", "base64url", "hex"] as const) {
      const text = Buffer.from(`${before}${secret} and more`).toString(form);
      expect([form, holdsSecret(text)]).toEqual([form, true]);
      expect(Buffer.from(redact(text).split("[REDACTED]")[0] ?? "", form).toString()).not.toContain(
        "k?",
      );
    }
  expect(holdsSecret(Buffer.from(secret).toString("hex").toUpperCase())).toBe(true);
  expect(holdsSecret(secret.replace("3", "3\n  "))).toBe(true);
  expect(holdsSecret("k?y>~0123456789")).toBe(false);
});

test("one that works once is kept as texts write it", () => {
  keepOnce("once-0123456789");
  expect(redact("once-0123456789")).toBe("[REDACTED]");
});

test("data holds a secret in any of its texts and names", () => {
  const secret = keepSecret("in-data-0123456789");
  expect(dataHoldsSecret({ a: [1, null, { b: `x ${secret}` }] })).toBe(true);
  expect(dataHoldsSecret({ [secret]: 1 })).toBe(true);
  expect(dataHoldsSecret([{ a: "in-data" }, undefined, 7])).toBe(false);
});

test("of two secrets that begin alike none leaves its end behind", () => {
  keepSecret("pool-token-1234");
  keepSecret("pool-token-1234-and-more");
  expect(redact("pool-token-1234-and-more")).toBe("[REDACTED]");
});

test("one that ordinary text could hold is refused", () => {
  expect(() => keepSecret("main")).toThrow("fewer than 12");
  expect(redact("main")).toBe("main");
});

test("an upload token is kept from the start", () => {
  const token = new UploadTokens(openDb(":memory:")).mint("r1", "bundle", 1000);
  expect(redact(token)).toBe("[REDACTED]");
});

test("the credential is the worker's alone, and in no command line", async () => {
  const pve = new FakeCluster();
  pve.add(W.vmid, {});
  const value = 'cred-$(id)"&*0123';
  await giveCredential(pve, W, { name: "AGENT_KEY", value });
  expect(pve.vms.get(W.vmid)?.files["/run/agent-factory/credential.env"]).toBe(
    `AGENT_KEY='${value}'\n`,
  );
  expect(redact(value)).toBe("[REDACTED]");
  expect(pve.commands.length).toBe(2);
  expect(pve.commands.flat().join()).not.toContain(value);
  expect(pve.calls.at(-1)).toContain("exec-status");
  expect(pve.commands.at(-1)?.[2]).toContain("chown worker:worker");
});

test("its folder is root's alone, new, and in memory", async () => {
  const pve = new FakeCluster();
  pve.add(W.vmid, {});
  await giveCredential(pve, W, { name: "AGENT_KEY", value: "cred-of-a-folder" });
  const [bash, c, make, dash] = pve.commands[0] as [string, string, string, string];
  const home = mkdtempSync(join(tmpdir(), "af-cred-"));
  const run = (kind: string) => {
    writeFileSync(join(home, "stat"), `#!/bin/sh\necho ${kind}\n`);
    chmodSync(join(home, "stat"), 0o755);
    const env = { PATH: `${home}:/usr/bin:/bin` };
    return Bun.spawnSync([bash, c, make, dash, join(home, "d")], { env }).exitCode;
  };
  try {
    expect(run("tmpfs")).toBe(0);
    expect(statSync(join(home, "d")).mode & 0o777).toBe(0o700);
    expect(run("tmpfs")).not.toBe(0);
    rmSync(join(home, "d"), { recursive: true });
    expect(run("ext2/ext3")).not.toBe(0);
    expect(existsSync(join(home, "d"))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("its file is the worker's to read and nobody's to write, and its folder opens last", async () => {
  const pve = new FakeCluster();
  pve.add(W.vmid, {});
  await giveCredential(pve, W, { name: "AGENT_KEY", value: "cred-of-a-file-01" });
  const [bash, c, give, dash] = pve.commands[1] as [string, string, string, string];
  const home = mkdtempSync(join(tmpdir(), "af-cred-"));
  const [folder, file] = [join(home, "d"), join(home, "d", "f")];
  try {
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(file, "x", { mode: 0o644 });
    // Only root may do the real one. This says who it is for, and whether the folder is open by then.
    const chown = `#!/bin/sh\necho "$1"; ls -ld "${folder}" | cut -c1-10\n`;
    writeFileSync(join(home, "chown"), chown, { mode: 0o755 });
    const env = { PATH: `${home}:/usr/bin:/bin` };
    const done = Bun.spawnSync([bash, c, give, dash, folder, file], { env });
    expect(done.stdout.toString()).toBe("worker:worker\ndrwx------\n");
    expect([folder, file].map((p) => statSync(p).mode & 0o777)).toEqual([0o711, 0o400]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(["setTimeout(() => { throw new Error(s) }, 1)", "Promise.reject(new Error(s))"])(
  "an error that nothing catches ends the process and says no secret: %s",
  async (late) => {
    const from = JSON.stringify(new URL("../secrets.ts", import.meta.url).pathname);
    const code = `const { dieClean, keepSecret } = await import(${from});
const s = keepSecret("late-" + "secret-0123");
dieClean();
${late};
await Bun.sleep(2000);`;
    const p = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
    expect(await p.exited).toBe(1);
    expect(out + err).toContain("[REDACTED]");
    expect(out + err).not.toContain("late-secret");
  },
);

test.each([
  ["AGENT_KEY", "0123456789'; id"],
  ["AGENT_KEY", "0123456789\nid=1"],
  ["AGENT_KEY", "0123456789 id"],
  ["a; id", "secrets-value-0123"],
  ["AGENT_KEY", "short"],
])("a credential that a shell would read as something else is refused: %s", async (name, value) => {
  const pve = new FakeCluster();
  pve.add(W.vmid, {});
  const given = giveCredential(pve, W, { name, value });
  await expect(given).rejects.toThrow();
  await expect(given).rejects.not.toThrow(value);
  expect(pve.commands).toEqual([]);
});

test("an error that is caught can end the process in the same way", () => {
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  const said = spyOn(console, "error").mockImplementation(() => {});
  const die = dieClean();
  try {
    const e = new Error("no", { cause: new Error(keepSecret("caught-secret-0123")) });
    expect(() => die(e)).toThrow("exit 1");
    expect(said.mock.calls.join()).toContain("[REDACTED]");
    expect(said.mock.calls.join()).not.toContain("caught-secret-0");
  } finally {
    process.off("uncaughtException", die);
    process.off("unhandledRejection", die);
    said.mockRestore();
    exit.mockRestore();
  }
});
