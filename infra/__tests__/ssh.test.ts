import { afterEach, expect, test } from "bun:test";
import { must, pvesh, ssh } from "../proxmox/ssh";
import { type FakeNode, failed, fakeNode, json } from "./fake-node";

let node: FakeNode | undefined;
afterEach(() => {
  const last = node;
  node = undefined;
  last?.[Symbol.dispose]();
});

test("a command arrives whole, whatever is in it, and so does its input", async () => {
  node = fakeNode(() => ({ code: 3, out: "said\n", err: "why" }));
  const odd = [`it's "a" $(id) \\`, "", "two\nlines", "* ?"];
  expect(await ssh("n1", ["pvesh", ...odd], "in\nput")).toEqual({
    ...{ code: 3, out: "said\n", err: "why" },
  });
  expect(node.calls).toEqual([{ node: "n1", argv: ["pvesh", ...odd], stdin: "in\nput" }]);
});

test("no connection is no answer", async () => {
  node = fakeNode(() => ({}));
  node.goDown();
  await expect(ssh("n1", ["cat", "x"])).rejects.toThrow(
    "root@n1: ssh failed running cat x: ssh: connect to host n1: No route to host",
  );
  expect(node.calls).toEqual([]);
});

test("a test that has no answer is no command that worked", async () => {
  const own = fakeNode(() => {
    throw new Error("the test's own mistake");
  });
  expect((await ssh("n1", ["cat", "x"])).code).toBe(254);
  expect(() => own[Symbol.dispose]()).toThrow("the test's own mistake");
});

test("a fake node is refused where ssh is the real one", () => {
  const path = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  try {
    expect(() => fakeNode(() => ({}))).toThrow("ssh is the real one here");
  } finally {
    process.env.PATH = path;
  }
});

test("what must succeed says why it did not", async () => {
  node = fakeNode(({ argv }) =>
    argv[0] === "pvesh" ? json({ a: 1 }) : failed("no such thing\n", 2),
  );
  await expect(must("n1", ["cat", "x"])).rejects.toThrow("root@n1: cat x exited 2: no such thing");
  expect(await pvesh<object>("n1", "/version", ["--full", "1"])).toEqual({ a: 1 });
  expect(node.lines().at(-1)).toBe("pvesh get /version --full 1 --output-format json");
});

test("without a fake node, a test reaches no host", async () => {
  await expect(ssh("pve.example", ["cat", "x"])).rejects.toThrow(
    "a test tried to reach pve.example",
  );
});
