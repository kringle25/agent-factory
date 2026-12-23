import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyOf, CALL } from "../../../../infra/dispatcher/operate";
import { serveOperator } from "../operator";
import { openDb, Store } from "../store";

const store = new Store(openDb(":memory:"));
const server = serveOperator(0, {
  store,
  token: "0p3rator-01234",
  profiles: { p1: { kind: "api-key", provider: "x", call: { model: "m" } } },
  classes: { small: ["p1"] },
  numbers: { status: () => [], openAgain: () => false },
  vms: async () => ({ workers: [], unreadable: [] }),
  lastTurn: () => null,
  stuckMs: 1,
  log: () => {},
});
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "af-operate-"));
  writeFileSync(join(dir, "token"), "0p3rator-01234\n");
  writeFileSync(join(dir, "wrong"), "n0t-it\n");
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server.stop(true);
});

/** The command as it runs on the dispatcher's host. */
const call = async (token: string, method: string, path: string, body = "") => {
  const url = `http://127.0.0.1:${server.port}${path}`;
  const p = Bun.spawn(["bash", "-c", CALL, "-", join(dir, token), method, url], {
    stdin: new Blob([body]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { out: await new Response(p.stdout).text(), code: await p.exited };
};

test("a pause arrives with its reason as it was typed", async () => {
  const reason = `it's "down" $(id) \\ \n\u00e9`;
  expect((await call("token", "POST", "/pause", JSON.stringify({ reason }))).code).toBe(0);
  expect(store.pauses()[0]?.reason).toBe(reason);
  expect((await call("token", "GET", "/status")).out).toContain('"source": "operator"');
  expect((await call("token", "POST", "/resume")).code).toBe(0);
  expect(store.pauses()).toEqual([]);
});

test("what is typed is what is sent, and nothing else is", () => {
  expect(bodyOf("status", "")).toBe("");
  expect(bodyOf("resume", "")).toBe("");
  expect(bodyOf("resume", "p1")).toBe('{"profile":"p1"}');
  expect(bodyOf("resume", "red-main")).toBe('{"pause":"red-main"}');
  expect(bodyOf("resume", "class small")).toBe('{"class":"small"}');
  expect(bodyOf("pause", "a why")).toBe('{"reason":"a why"}');
  for (const [what, text] of [
    ["pause", ""],
    ["status", "x"],
    ["stop", ""],
    [undefined, ""],
  ] as const)
    expect(bodyOf(what, text)).toBeNull();
});

test("a resume can name a profile", async () => {
  store.pauseProfile("p1", null, "sign in again");
  const said = await call("token", "POST", "/resume", '{"profile":"p1"}');
  expect(JSON.parse(said.out)).toEqual({ resumed: true, profile: "p1" });
  expect(store.isPaused("p1")).toBe(false);
});

test("a refusal is a failure, and still says why", async () => {
  expect(await call("token", "POST", "/pause")).toMatchObject({
    code: 22,
    out: expect.stringContaining("the body must be"),
  });
  for (const token of ["wrong", "nowhere"]) {
    const { code, out } = await call(token, "POST", "/pause", '{"reason":"x"}');
    expect(code).toBe(22);
    expect(out).toContain("unauthorized");
  }
  expect(store.pauses()).toEqual([]);
});
