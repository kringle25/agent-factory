/** Runs inside a worker: the API of the proof (prove-calls.ts) for claude-code. */
import { fails, runs, says, uses } from "./fake-anthropic";
import { PORT, player } from "./prove-calls";

const play = player({
  ...{ runs, says },
  looksUp: (label) => uses("mcp__graph__get_neighbors", { label }),
  writes: (file_path, line) => uses("Write", { file_path, content: `${line}\n` }),
  starts: (command) => runs(`nohup ${command} > /dev/null 2>&1 & echo started`),
  isBusy: fails(529, "overloaded_error", "Overloaded"),
  fails: fails(400, "invalid_request_error", "no such call"),
});

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    if (new URL(req.url).pathname !== "/v1/messages") return Response.json({});
    const asked = (await req.json()) as { messages: { role: string; content: unknown }[] };
    const { messages } = asked;
    const turn = messages.filter((m) => m.role === "assistant").length;
    // The CLI may add a notice of its own behind what came of a call.
    const result = messages.findLast((m) => JSON.stringify(m).includes('"type":"tool_result"'));
    const newest = turn === 0 ? messages[0] : (result ?? messages.at(-1));
    const isError = JSON.stringify(newest).includes('"is_error":true');
    const key = req.headers.get("authorization") ?? "";
    return play(JSON.stringify(messages[0]), turn, newest, isError, key, asked)();
  },
});
