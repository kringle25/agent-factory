import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./ports";

const PORTS = new URL("./ports.ts", import.meta.url).pathname;
let dir: string;
/** One port, reserved for this test in the machine's own folder, so no other copy uses it. */
let port: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-ports-"));
  port = freePort();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Starts a process that asks for `port` alone, with `dir` as its folder; what it says, first line. */
function ask(stay = false) {
  const code = `
    const { freePort } = await import(${JSON.stringify(PORTS)});
    try { console.log("got " + freePort({ from: ${port}, to: ${port + 1} })); }
    catch (e) { console.log("none: " + e.message); }
    // A timer keeps it alive: an await that never settles alone does not, from Bun 1.5 on.
    if (${stay}) setInterval(() => {}, 1 << 30);`;
  const proc = Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, AF_TEST_PORTS_DIR: dir },
    stdout: "pipe",
  });
  const first = (async () => {
    const reader = proc.stdout.getReader();
    let said = "";
    while (!said.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return said.trim();
  })();
  return { proc, first };
}
const reservation = () => join(dir, String(port));

test("a port that one process holds is not given to another", async () => {
  const one = ask(true);
  try {
    expect(await one.first).toBe(`got ${port}`);
    expect(await ask().first).toStartWith("none: ");
  } finally {
    one.proc.kill();
  }
});

test("a reservation is not taken over while its process lives", async () => {
  writeFileSync(reservation(), String(process.pid));
  expect(await ask().first).toStartWith("none: ");
  expect(existsSync(reservation())).toBe(true);
});

test("what a dead process left is cleared, and the port given again", async () => {
  const dead = Bun.spawn([process.execPath, "-e", ""]);
  await dead.exited;
  writeFileSync(reservation(), String(dead.pid));
  expect(await ask().first).toBe(`got ${port}`);
});

test("a reservation that is still being written holds", async () => {
  writeFileSync(reservation(), "");
  expect(await ask().first).toStartWith("none: ");
});

test("a port that something else listens on is given back", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  try {
    expect(await ask().first).toStartWith("none: ");
    expect(existsSync(reservation())).toBe(false);
  } finally {
    other.stop(true);
  }
});

test("a sweep that a dead process left does not stop the next", async () => {
  const dead = Bun.spawn([process.execPath, "-e", ""]);
  await dead.exited;
  writeFileSync(join(dir, ".sweeping"), String(dead.pid));
  writeFileSync(reservation(), String(dead.pid));
  expect(await ask().first).toBe(`got ${port}`);
});

test("a sweep under way in a live process is left to it", async () => {
  const dead = Bun.spawn([process.execPath, "-e", ""]);
  await dead.exited;
  writeFileSync(join(dir, ".sweeping"), String(process.pid));
  writeFileSync(reservation(), String(dead.pid));
  expect(await ask().first).toStartWith("none: ");
  expect(existsSync(join(dir, ".sweeping"))).toBe(true);
});

test("a port that something listens on at every address is given back", async () => {
  const other = Bun.serve({ hostname: "0.0.0.0", port, fetch: () => new Response() });
  try {
    expect(await ask().first).toStartWith("none: ");
    expect(existsSync(reservation())).toBe(false);
  } finally {
    other.stop(true);
  }
});
