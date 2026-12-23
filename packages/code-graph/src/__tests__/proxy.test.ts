import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { citations, startProxy } from "../proxy";

const dir = mkdtempSync(join(tmpdir(), "code-graph-proxy-"));
const log = join(dir, "asked.jsonl");
/** What the server behind it was sent, and what it says. */
let sent: { method: string; params?: { arguments?: Record<string, unknown> } }[] = [];
let said = "Neighbors of save():\n  <-- go()";
/** What it says instead when asked with this budget. */
let saidWith: Record<number, string> = {};
let isError = false;
let status = 200;
/** In place of an answer. */
let body = "";

const upstream = Bun.serve({
  ...{ port: 0, hostname: "127.0.0.1" },
  fetch: async (req) => {
    const asked = (await req.json()) as (typeof sent)[number] & { id: number };
    sent.push(asked);
    const text = saidWith[Number(asked.params?.arguments?.token_budget)] ?? said;
    if (body && status === 200) return new Response(body);
    if (status !== 200) return new Response("no", { status });
    if (asked.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    const tools = ["get_neighbors", "get_node", "list_prs", "graph_stats"].map((name) => ({
      name,
    }));
    const result =
      asked.method === "tools/list"
        ? { tools, nextCursor: "x" }
        : { content: [{ type: "text", text }], isError };
    return Response.json({ jsonrpc: "2.0", id: asked.id, result });
  },
});
const proxy = startProxy({ port: 0, upstream: upstream.url.href, log });
afterAll(async () => {
  await Promise.all([proxy.stop(true), upstream.stop(true)]);
  rmSync(dir, { recursive: true });
});
beforeEach(() => {
  sent = [];
  saidWith = {};
  said = "Neighbors of save():\n  <-- go()";
  isError = false;
  status = 200;
  body = "";
  writeFileSync(log, "");
});

const post = (body: unknown) =>
  fetch(proxy.url, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const ask = (name: string, args: Record<string, unknown>) =>
  post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const entries = () =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test("shows an agent only the tools that help it here", async () => {
  const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(await res.json()).toEqual({
    ...{ jsonrpc: "2.0", id: 1 },
    result: { tools: [{ name: "get_neighbors" }, { name: "get_node" }], nextCursor: "x" },
  });
  const refused = await ask("list_prs", {});
  expect(await refused.json()).toMatchObject({ error: { code: -32602 } });
  expect(sent).toHaveLength(1);
  expect(entries()).toEqual([]);
});

test("a lookup is written down with whether the graph has it", async () => {
  const res = await ask("get_neighbors", { label: "a.ts::save", relation_filter: "calls" });
  expect(await res.json()).toMatchObject({ result: { content: [{ text: said }] } });
  said = "No node matching 'a.ts::gone' found.";
  await ask("get_neighbors", { node_id: "a.ts::gone" });
  said = "Node: save()";
  isError = true;
  await ask("get_node", { label: "save" });
  expect(entries()).toEqual([
    { tool: "get_neighbors", node: "a.ts::save", filter: "calls", isFound: true },
    { tool: "get_neighbors", node: "a.ts::gone", isFound: false },
    { tool: "get_node", node: "save", isFound: false },
  ]);
});

test("no agent reaches another graph through it", async () => {
  await ask("get_neighbors", { label: "x", project_path: "/workspace" });
  expect(sent[0]?.params?.arguments).toEqual({ label: "x", token_budget: 10_000 });
});

test("an answer that graphify cuts short is a lookup too", async () => {
  said =
    "[!] TRUNCATED: showing 22 of 5445 lines (~10000-token budget). Raise the token budget\n\nNeighbors of save():\n  <-- go()";
  await ask("get_neighbors", { label: "a.ts::save" });
  said = "[!] TRUNCATED: showing 22 of 30 nodes\n\nAmbiguous: 'a.ts::run' matches 30 nodes";
  await ask("get_neighbors", { label: "a.ts::run" });
  expect(entries().map((e) => e.isFound)).toEqual([true, false]);
});

// Who uses it comes last in the answer, so that is what a small one leaves out.
test("an agent is given who uses a symbol, however little it asks for", async () => {
  for (const token_budget of [800, 20_000, "many", undefined])
    await ask("get_neighbors", { label: "x", token_budget });
  await ask("query_graph", { question: "x", token_budget: 800 });
  expect(sent.map((s) => s.params?.arguments?.token_budget)).toEqual([
    10_000, 20_000, 10_000, 10_000, 800,
  ]);
});

test("an answer that is cut before anyone who uses it is asked for whole", async () => {
  const cut = (full: number) =>
    `[!] TRUNCATED: showing 2 of 9 lines (~10000-token budget). Raise the token budget to ${full} to get all 9 (token_budget=${full}). Narrow it.\n\nNeighbors of save():\n  --> fs()`;
  const whole = "Neighbors of save():\n  --> fs()\n  <-- go()";
  saidWith = { 10000: cut(10_400), 10400: whole };
  const res = await ask("get_neighbors", { label: "a.ts::save" });
  expect(await res.json()).toMatchObject({ result: { content: [{ text: whole }] } });
  expect(sent.map((s) => s.params?.arguments?.token_budget)).toEqual([10_000, 10_400]);
  // One that shows somebody is enough, and what only a file needs would fill the agent's context.
  for (const said of [`${cut(10_400)}\n  <-- go()`, cut(90_000)]) {
    sent = [];
    saidWith = { 10000: said };
    await ask("get_neighbors", { label: "a.ts::save" });
    expect(sent).toHaveLength(1);
  }
  expect(entries().map((e) => e.isFound)).toEqual([true, true, true]);
});

test("an answer in words that it does not know is said", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  for (said of ["No node matching 'x' found.", "No exact match for 'x'.", "Ambiguous: 'x'"])
    await ask("get_neighbors", { label: "x" });
  expect(logged).not.toHaveBeenCalled();
  said = "CUT SHORT\nNeighbors of save():";
  await ask("get_neighbors", { label: "x" });
  said = "Error executing get_node: boom";
  await ask("get_node", { label: "x" });
  expect(logged.mock.calls.map(([line]) => line)).toEqual([
    "an answer of get_neighbors that is not known here: CUT SHORT\nNeighbors of save():",
    "an answer of get_node that is not known here: Error executing get_node: boom",
  ]);
  logged.mockRestore();
  expect(entries().some((e) => e.isFound)).toBe(false);
});

test("arguments that are no object are refused", async () => {
  for (const args of ['{"label":"x"}', 5, true, ["x"]]) {
    const params = { name: "get_neighbors", arguments: args };
    const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    expect(await res.json()).toMatchObject({ id: 1, error: { code: -32602 } });
  }
  expect(sent).toEqual([]);
});

test("what is no lookup passes as it is, and what the server refuses too", async () => {
  const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect([note.status, await note.text()]).toEqual([202, ""]);
  status = 400;
  const failed = await ask("get_neighbors", { label: "x" });
  expect([failed.status, await failed.text()]).toEqual([400, "no"]);
  expect(entries()).toEqual([]);
});

test("takes one message at a time", async () => {
  expect((await fetch(proxy.url)).status).toBe(405);
  for (const body of ["{", "null", "[]"]) expect((await post(body)).status).toBe(400);
  expect(sent).toEqual([]);
});

test("does not start without a log it can write", () => {
  expect(() => startProxy({ port: 0, upstream: "", log: join(dir, "no/log") })).toThrow("ENOENT");
});

test("a server that does not answer is said to the agent, which can ask again", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  body = "not JSON";
  const gone = startProxy({ port: 0, upstream: "http://127.0.0.1:1", log });
  const params = { name: "get_neighbors", arguments: { label: "a.ts::save" } };
  const asked = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
  for (const url of [proxy.url, gone.url]) {
    const res = await fetch(url, { method: "POST", body: asked });
    expect(await res.json()).toMatchObject({ id: 1, error: { code: -32603 } });
  }
  // Only a lookup is noted.
  const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await fetch(gone.url, { method: "POST", body: list });
  await gone.stop(true);
  status = 503;
  await ask("get_neighbors", { label: "a.ts::save" });
  expect(logged).toHaveBeenCalledTimes(4);
  logged.mockRestore();
  const entry = { tool: "get_neighbors", node: "a.ts::save", isFound: false, isFailed: true };
  expect(entries()).toEqual([entry, entry, entry]);
  const node = { id: "x", label: "save()", source_file: "a.ts" };
  const cited = () =>
    citations(log, { nodes: [node], links: [] }, [{ path: "a.ts", name: "save" }]);
  expect(cited).toThrow("the code graph did not answer when an agent asked for a.ts::save");
  // It asked again and had its answer.
  appendFileSync(log, `${JSON.stringify({ tool: "get_neighbors", node: "x", isFound: true })}\n`);
  expect(cited()).toEqual(["asked"]);
});

test("a call without arguments is the server's to refuse", async () => {
  said = "Provide a node label or id";
  const params = { name: "get_neighbors", arguments: null };
  expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params })).status).toBe(200);
  expect(entries()).toEqual([{ tool: "get_neighbors", isFound: false }]);
});

test("a name that several have is not looked up before one of them is", async () => {
  said = "Ambiguous: 'a.ts::save' matches 2 nodes in different files.\n  Neighbors of ";
  await ask("get_neighbors", { label: "a.ts::save" });
  expect(entries()).toEqual([{ tool: "get_neighbors", node: "a.ts::save", isFound: false }]);
});

test("of several with one name, each has to be looked up", () => {
  const nodes = ["one", "two"].map((id) => ({ id, label: ".run()", source_file: "a.ts" }));
  const cited = () => citations(log, { nodes, links: [] }, [{ path: "./a.ts", name: ".run" }]);
  for (const [node, is] of [
    ["one", "missing"],
    ["two", "asked"],
  ] as const) {
    appendFileSync(log, `${JSON.stringify({ tool: "get_neighbors", node, isFound: true })}\n`);
    expect(cited()).toEqual([is]);
  }
});

test("a symbol is cited by a lookup of who calls it, however that names it", () => {
  const asked = [
    { tool: "get_neighbors", node: "./a.ts::plain()", isFound: true },
    { tool: "get_neighbors", node: "a.ts::run", filter: "calls", isFound: true },
    { tool: "get_neighbors", node: "a.ts::twice", isFound: true },
    { tool: "get_neighbors", node: "a.ts::twice", isFound: false },
    { tool: "get_neighbors", node: "a.ts::several", isFound: false },
    { tool: "get_neighbors", node: "id_of_byId", isFound: true },
    // Who imports it is not who calls it, a look at a node is not either, and a bare name could be another's.
    { tool: "get_neighbors", node: "a.ts::filtered", filter: "imports", isFound: true },
    { tool: "get_node", node: "a.ts::seen", isFound: true },
    { tool: "get_neighbors", node: "bare", isFound: true },
    { tool: "query_graph", isFound: true },
    { tool: "get_neighbors", node: "a.ts::typo", isFound: true },
  ];
  for (const e of asked) appendFileSync(log, `${JSON.stringify(e)}\n`);
  const names = ["plain", ".run", "twice", "byId", "several", "filtered", "seen", "bare"];
  const nodes = names.map((name) => ({
    ...{ id: `id_of_${name}`, label: `${name}()`, source_file: "a.ts" },
  }));
  const symbols = [...names, "typo"].map((name) => ({ path: "a.ts", name }));
  expect(citations(log, { nodes, links: [] }, symbols)).toEqual([
    ...(["asked", "asked", "asked", "asked"] as const),
    ...(["missing", "missing", "missing", "missing", "unknown"] as const),
  ]);
});
