/** Runs inside a worker: the API of the proof (prove-calls.ts) for opencode. */
import { breaksOff, fails, says, uses } from "./fake-anthropic";
import { DENIED_TOOLS, PORT, player } from "./prove-calls";

const runs = (command: string) => uses("bash", { command, description: "a step" });
const others = (DENIED_TOOLS.opencode ?? []).map(([tool, input]) => uses(tool, input));
const answers = {
  ...{ runs, says, breaksOff },
  looksUp: (label: string) => uses("graph_get_neighbors", { label }),
  writes: (filePath: string, line: string) => uses("write", { filePath, content: `${line}\n` }),
  starts: (command: string) => runs(`nohup ${command} > /dev/null 2>&1 & echo started`),
  isBusy: fails(529, "overloaded_error", "Overloaded", { "retry-after": "1" }),
  fails: fails(400, "invalid_request_error", "no such call"),
};
const play = player(answers, others);

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    if (new URL(req.url).pathname !== "/v1/messages") return Response.json({});
    const asked = (await req.json()) as { messages: { role: string; content: unknown }[] };
    const { messages } = asked;
    const turn = messages.filter((m) => m.role === "assistant").length;
    const newest = messages.at(-1);
    const isError = JSON.stringify(newest).includes('"is_error":true');
    // The proof has the form in which the others send it.
    const key = `Bearer ${req.headers.get("x-api-key")}`;
    return play(JSON.stringify(messages[0]), turn, newest, isError, key, asked)();
  },
});
