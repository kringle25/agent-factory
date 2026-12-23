/** How a command ends. That each one is started this way is in commands.test.ts. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { keepSecret } from "../../packages/dispatcher/src/secrets";
import { dieBriefly, ROOT, readConfig, run } from "../cli";
import { fakeNode } from "./fake-node";

let ended: Promise<number>;
const said: string[] = [];
let spies: { mockRestore: () => void }[];
const LOOSE = ["uncaughtException", "unhandledRejection"] as const;
let before: unknown[];
beforeEach(() => {
  before = LOOSE.flatMap((e) => process.listeners(e as "exit"));
  said.length = 0;
  const { promise, resolve } = Promise.withResolvers<number>();
  ended = promise;
  spies = [
    spyOn(process, "exit").mockImplementation(((code: number) => resolve(code)) as never),
    spyOn(console, "error").mockImplementation((text: string) => void said.push(text)),
  ];
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  // The errors of later tests are not for a command that ended.
  for (const e of LOOSE as unknown as "exit"[])
    for (const l of process.listeners(e)) if (!before.includes(l)) process.off(e, l);
});

test("its answer is the exit code", async () => {
  run(async () => 7, dieBriefly);
  expect(await ended).toBe(7);
  expect(said).toEqual([]);
});

test("an error is one line, without a secret", async () => {
  keepSecret("a-secret-of-this-test");
  run(async () => {
    throw new Error("no use for a-secret-of-this-test");
  }, dieBriefly);
  expect(await ended).toBe(1);
  expect(said).toEqual(["no use for [REDACTED]"]);
});

test("a bug is said with its place", async () => {
  run(async () => (undefined as unknown as { a: { b: number } }).a.b, dieBriefly);
  expect(await ended).toBe(1);
  expect(said.join()).toContain("cli.test.ts:");
});

test("an error that nothing waits for ends it too, without a secret", async () => {
  const script = `
    import { keepSecret } from "./packages/dispatcher/src/secrets";
    import { dieBriefly, run } from "./infra/cli";
    keepSecret("a-secret-of-this-test");
    run(async () => {
      Promise.reject(new Error("no use for a-secret-of-this-test"));
      await Bun.sleep(5_000);
      return 0;
    }, dieBriefly);`;
  const p = Bun.spawn([process.execPath, "-e", script], { cwd: ROOT.pathname, stderr: "pipe" });
  const err = await p.stderr.text();
  expect(await p.exited).toBe(1);
  expect(err).toContain("no use for [REDACTED]");
  expect(err).not.toContain("a-secret-of-this-test");
});

test("only a test can name another config", async () => {
  using node = fakeNode(() => ({}));
  await node.config((f) => Object.assign(f, { forge_api: "https://other.example.com" }));
  const other = { forge_api: "https://other.example.com" };
  expect(await readConfig("factory.yaml")).toMatchObject(other);
  process.env.NODE_ENV = "production";
  try {
    expect(await readConfig("factory.yaml")).not.toMatchObject(other);
  } finally {
    process.env.NODE_ENV = "test";
  }
});
