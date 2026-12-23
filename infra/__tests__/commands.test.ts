/** Each command as the operator's shell starts it: its exit code, and what it says then. */
import { afterEach, expect, test } from "bun:test";
import { ROOT } from "../cli";
import { type FakeNode, fakeNode } from "./fake-node";

let node: FakeNode | undefined;
afterEach(() => {
  const last = node;
  node = undefined;
  last?.[Symbol.dispose]();
});

async function start(file: string, ...argv: string[]) {
  const p = Bun.spawn([process.execPath, file, ...argv], {
    ...{ cwd: ROOT.pathname, env: process.env, stdout: "pipe", stderr: "pipe" },
  });
  const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
  return { code: await p.exited, out, err };
}

test.each([
  ["infra/dispatcher/deploy.ts", "--force"],
  ["infra/dispatcher/operate.ts", "pause"],
  ["infra/dispatcher/context.ts", "--send"],
  ["infra/proxmox/access.ts", "drop"],
  ["infra/proxmox/build-template.ts", "bake"],
  ["infra/proxmox/network.ts", "drop"],
  ["infra/proxmox/workers.ts", "drop"],
])("%s says how it is used, and asks nobody", async (file, word) => {
  node = fakeNode(() => ({}));
  const { code, err } = await start(file, word);
  expect([code, err]).toEqual([2, expect.stringMatching(/usage|bun run/)]);
  expect(node.calls).toEqual([]);
});

test("a command that cannot do it fails, and the operator's says why in one line", async () => {
  node = fakeNode(() => ({}));
  node.goDown();
  const asked = await start("infra/dispatcher/operate.ts", "status");
  expect(asked.code).toBe(1);
  expect(asked.err).toMatch(/^root@\S+: ssh failed running .*No route to host\n$/);
  const checked = await start("infra/proxmox/network.ts", "check");
  expect([checked.code, checked.err]).toEqual([1, expect.stringContaining("No route to host")]);
});

test("a command's own answer is its exit code", async () => {
  node = fakeNode(() => ({ code: 22, out: "unauthorized" }));
  expect(await start("infra/dispatcher/operate.ts", "status")).toMatchObject({
    ...{ code: 22, out: "unauthorized\n" },
  });
});
