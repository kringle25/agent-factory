/**
 * Stands before graphify's MCP server in a worker. It passes on what helps an
 * agent here and writes down each lookup before the agent has the answer, where
 * the agent cannot write. An agent that goes round it only lacks the entry.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { byFile, type CodeSymbol, type Graph, idOf } from "./graph";

/**
 * graphify has more: some ask a forge for pull requests, some are about the
 * communities and key figures that a graph built without clusters lacks.
 */
const TOOLS = new Set(["get_neighbors", "get_node", "query_graph", "shortest_path"]);
const MAX_BODY = 1024 * 1024;

/** One lookup of an agent's. */
interface Asked {
  tool: string;
  /** What it looked up, for a tool that looks up one node. */
  node?: string;
  /** Only relations with this in their name. */
  filter?: string;
  /** Whether the graph has exactly one node for it, whose neighbors it then was given. */
  isFound: boolean;
  /** The server gave no answer, which is not the agent's doing. */
  isFailed?: true;
}

interface Message {
  id?: unknown;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> | null };
}
interface Answer {
  result?: { tools?: { name: string }[]; content?: { text?: string }[]; isError?: boolean };
}

/**
 * How graphify begins when it has the node, below its notice that the answer
 * is cut short. For a name with several it lists their ids, to be asked again.
 */
const FOUND = /^(?:\[!\] TRUNCATED: [^\n]*\n\s*)?(?:Neighbors of |Node: )/;
/** How it begins when it does not. Any other beginning is one that a new version of it has. */
const NOT_FOUND = /^(?:\[!\] TRUNCATED: [^\n]*\n\s*)?(?:No |Ambiguous: |Provide a node )/;
/** The budget that shows all of an answer cut short, which its notice names. */
const FULL_BUDGET = /^\[!\] TRUNCATED: [^\n]*\(token_budget=(\d+)\)/;
/** Of the answer on neighbors, a line with one that uses the node. */
const USER_LINE = /^ {2}<-- /m;
/**
 * The least that an answer on neighbors may have, in graphify's tokens. It puts
 * who uses the node last, which its default of 2000 cuts off from some 60 lines on.
 */
const MIN_BUDGET = 10_000;
/** The most that an agent is given without asking for it. Only files need more. */
const MAX_BUDGET = 40_000;
const ANSWER_MS = 60_000;

export function startProxy(o: { port: number; upstream: string; log: string }) {
  // Now, or the first agent would find out that this cannot be written.
  appendFileSync(o.log, "");
  return Bun.serve({
    ...{ port: o.port, hostname: "127.0.0.1", idleTimeout: 120 },
    maxRequestBodySize: MAX_BODY,
    fetch: async (req) => {
      // It keeps no sessions and sends nothing of its own accord.
      if (req.method !== "POST") return new Response(null, { status: 405 });
      let asked: Message;
      try {
        asked = (await req.json()) as Message;
      } catch {
        return new Response("not JSON", { status: 400 });
      }
      if (typeof asked !== "object" || asked === null || Array.isArray(asked))
        return new Response("one message at a time", { status: 400 });
      const name = asked.params?.name ?? "";
      const args = asked.params?.arguments ?? {};
      const isCall = asked.method === "tools/call";
      const refuse = (code: number, message: string) =>
        Response.json({ jsonrpc: "2.0", id: asked.id, error: { code, message } });
      if (isCall && !TOOLS.has(name)) return refuse(-32602, `there is no tool ${name} here`);
      if (typeof args !== "object" || Array.isArray(args))
        return refuse(-32602, "the arguments have to be an object");
      // The path of another graph.
      delete args.project_path;
      if (name === "get_neighbors")
        args.token_budget = Math.max(Number(args.token_budget) || 0, MIN_BUDGET);
      const headers = new Headers({ "content-type": "application/json" });
      for (const key of ["accept", "mcp-protocol-version"]) {
        const value = req.headers.get(key);
        if (value) headers.set(key, value);
      }
      const node = args.label || args.node_id || args.id;
      const note = (how: Pick<Asked, "isFound" | "isFailed">) => {
        const entry: Asked = {
          tool: name,
          ...(typeof node === "string" && { node: node.slice(0, 500) }),
          ...(typeof args.relation_filter === "string" && {
            filter: args.relation_filter.slice(0, 100),
          }),
          ...how,
        };
        appendFileSync(o.log, `${JSON.stringify(entry)}\n`);
      };
      const readsAnswer = isCall || asked.method === "tools/list";
      const send = async () => {
        const signal = AbortSignal.timeout(ANSWER_MS);
        const res = await fetch(o.upstream, {
          ...{ method: "POST", headers, body: JSON.stringify(asked), signal },
        });
        const text = await res.text();
        if (res.status >= 500) throw new Error(`${res.status} ${text.slice(0, 500)}`);
        const answer: Answer = res.ok && readsAnswer ? JSON.parse(text) : {};
        const said = answer.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
        return { res, text, answer, said };
      };
      let got: Awaited<ReturnType<typeof send>>;
      try {
        got = await send();
        // What the node uses comes first, and can fill the answer by itself.
        const full = Number(FULL_BUDGET.exec(got.said)?.[1]);
        if (name === "get_neighbors" && full <= MAX_BUDGET && !USER_LINE.test(got.said)) {
          args.token_budget = full;
          got = await send();
        }
      } catch (e) {
        // systemd starts the server again when it has died.
        console.error(`no answer from ${o.upstream}: ${e}`);
        if (isCall) note({ isFound: false, isFailed: true });
        return refuse(-32603, "the code graph did not answer: ask again in a few seconds");
      }
      const { res, text, answer, said } = got;
      const pass = (body: string) =>
        new Response(body || null, {
          status: res.status,
          headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
        });
      if (!res.ok || !readsAnswer) return pass(text);
      const { result } = answer;
      if (!isCall) {
        if (result?.tools) result.tools = result.tools.filter((t) => TOOLS.has(t.name));
        return pass(JSON.stringify(answer));
      }
      const isFound = result?.isError !== true && FOUND.test(said);
      // Or every lookup would go uncounted from that version on, and nothing say why.
      if (!isFound && name.startsWith("get_") && !NOT_FOUND.test(said))
        console.error(`an answer of ${name} that is not known here: ${said.slice(0, 300)}`);
      note({ isFound });
      return pass(text);
    },
  });
}

/** Whether an agent looked up who uses a symbol. `unknown`: the graph has no such symbol. */
export type Citation = "asked" | "unknown" | "missing";

/** The same for every way of writing a symbol that graphify takes. */
const plain = (id: string) => id.replace(/^\.\//, "").replace(/\(\)$/, "").replace("::.", "::");

/**
 * The answer for each symbol, by the log. Fails when an agent asked for one and
 * the server had no answer, then or later.
 */
export function citations(log: string, graph: Graph, symbols: readonly CodeSymbol[]): Citation[] {
  const found = new Set<string>();
  const failed = new Set<string>();
  for (const line of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
    const { tool, node, filter = "", isFound, isFailed } = JSON.parse(line) as Asked;
    // A filter that leaves the calls out does not show who calls it.
    if (tool !== "get_neighbors" || !node || !"calls".includes(filter.toLowerCase())) continue;
    if (isFound) found.add(plain(node));
    if (isFailed) failed.add(plain(node));
  }
  const nodes = byFile(graph);
  return symbols.map((s) => {
    const path = s.path.replace(/^\.\//, "");
    const id = plain(idOf(s));
    const ids = (nodes.get(path) ?? [])
      .filter((n) => plain(idOf({ path, name: n.label ?? "" })) === id)
      .map((n) => n.id);
    if (ids.length === 0) return "unknown";
    // A name that several have is asked for by their ids, and which one is meant is not known.
    if (found.has(id) || ids.every((i) => found.has(i))) return "asked";
    if ([id, ...ids].some((i) => failed.has(i)))
      throw new Error(`the code graph did not answer when an agent asked for ${id}`);
    return "missing";
  });
}
