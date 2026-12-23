/**
 * What an API on localhost answers codex in a worker, for the recorder and the
 * proof. codex asks over a WebSocket, as it does its real provider, and over
 * HTTP once that has failed often enough.
 */
export const MODEL = "gpt-5.5";
/** The events of one answer. */
export type Answer = () => object[];
/** All that codex was told so far, and what came of its calls. */
export type Asked = { type: string; role?: string; output?: unknown; content?: unknown }[];
interface Request {
  input: Asked;
  /** Over a WebSocket it sends only what is new since that answer. */
  previous_response_id?: string;
  generate?: boolean;
  tools?: { type: string; name?: string }[];
}
interface Connection {
  key: string;
  asked: Asked;
}

let ids = 0;
const created = () => ({ type: "response.created", response: { id: `resp_${++ids}` } });
const tokens = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 40 },
  output_tokens: 25,
  output_tokens_details: { reasoning_tokens: 5 },
  total_tokens: 125,
};
const gives =
  (item: object, last: object = { type: "response.completed", response: { usage: tokens } }) =>
  () => {
    const first = created();
    const end = last as { response: object };
    return [
      first,
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: `item_${++ids}`, ...item },
      },
      { ...end, response: { ...first.response, ...end.response } },
    ];
  };

const message = (content: object) => ({ type: "message", role: "assistant", content: [content] });
export const says = (text: string): Answer => gives(message({ type: "output_text", text }));
export const refuses = (refusal: string): Answer => gives(message({ type: "refusal", refusal }));
export const isCut = (text: string): Answer =>
  gives(message({ type: "output_text", text }), {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  });
const calls =
  (args: object): Answer =>
  () =>
    gives({
      type: "function_call",
      call_id: `call_${++ids}`,
      name: "exec_command",
      arguments: JSON.stringify(args),
    })();
/** How long codex hears what a command says, at the most. It is 10 s when nobody asks for more. */
export const HEARS_MS = 30_000;
/** Runs a command and hears all it says, unless that takes longer still. */
export const runs = (cmd: string): Answer => calls({ cmd, yield_time_ms: HEARS_MS });
/** Runs one that goes on by itself. */
export const starts = (cmd: string): Answer => calls({ cmd });
/** Writes a file with the CLI's own tool for that. */
export const writes =
  (path: string, line: string): Answer =>
  () =>
    gives({
      type: "custom_tool_call",
      call_id: `call_${++ids}`,
      name: "apply_patch",
      input: `*** Begin Patch\n*** Add File: ${path}\n+${line}\n*** End Patch\n`,
    })();
/** What codex calls the tools of its MCP server `graph`, as its last request said. */
let graph: string | undefined;
const look = ({ tools }: Request) => {
  graph = tools?.find((t) => t.type === "namespace" && t.name?.includes("graph"))?.name ?? graph;
};
/** Calls one of the tools of that server. */
export const asks =
  (name: string, args: object): Answer =>
  () =>
    gives({
      ...{ type: "function_call", call_id: `call_${++ids}`, namespace: graph, name },
      arguments: JSON.stringify(args),
    })();
/** Refuses a request over the open connection. */
export const fails =
  (status: number, error: object): Answer =>
  () => [{ type: "error", status, error }];
/** Takes the request and then fails. */
export const breaks =
  (code: string, text: string): Answer =>
  () => {
    const first = created();
    const error = { code, message: text };
    return [
      first,
      { type: "response.failed", response: { ...first.response, status: "failed", error } },
    ];
  };

/** `refused` answers every request with this status in place of a connection. */
export function serve(o: {
  port?: number;
  refused?: { status: number; error: object } | undefined;
  answer: (asked: Asked, key: string) => Answer;
}): Bun.Server<Connection> {
  return Bun.serve<Connection>({
    port: o.port ?? 0,
    hostname: "127.0.0.1",
    fetch: async (req, server) => {
      if (!new URL(req.url).pathname.endsWith("/responses")) return Response.json({});
      if (o.refused) return Response.json({ error: o.refused.error }, { status: o.refused.status });
      const key = req.headers.get("authorization") ?? "";
      if (server.upgrade(req, { data: { key, asked: [] } })) return undefined;
      const request = (await req.json()) as Request;
      look(request);
      const events = o.answer(request.input, key)();
      const [failed] = events as { type: string; status: number; error: object }[];
      if (failed?.type === "error")
        return Response.json({ error: failed.error }, { status: failed.status });
      const lines = events.map(
        (e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`,
      );
      return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      message: (ws, text) => {
        const asked = JSON.parse(String(text)) as Request;
        look(asked);
        const before = asked.previous_response_id ? ws.data.asked : [];
        ws.data.asked = [...before, ...asked.input];
        // It first sends what does not change, and wants no answer to that yet.
        const answer: Answer =
          asked.generate === false
            ? () => {
                const first = created();
                const response = { ...first.response, usage: { ...tokens, input_tokens: 0 } };
                return [first, { type: "response.completed", response }];
              }
            : o.answer(ws.data.asked, ws.data.key);
        for (const event of answer()) ws.send(JSON.stringify(event));
      },
    },
  });
}
