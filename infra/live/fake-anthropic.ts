/** What an API on localhost answers claude-code in a worker, for the recorder and the proof. */
export const MODEL = "claude-sonnet-5-5";
export type Answer = () => Response;

let ids = 0;

/** Without a reason to stop, the answer ends before its last part, as from a connection that was closed. */
function message(block: Record<string, unknown>, stopReason?: string): Response {
  const { start, delta } = block;
  const events: [string, object][] = [
    [
      "message_start",
      {
        message: {
          id: `msg_${++ids}`,
          type: "message",
          role: "assistant",
          model: MODEL,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 100, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { index: 0, content_block: start }],
    ["content_block_delta", { index: 0, delta }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: stopReason }, usage: { output_tokens: 25 } }],
    ["message_stop", {}],
  ];
  if (!stopReason) events.splice(3);
  const body = events.map(
    ([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
  );
  return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } });
}

export const says =
  (text: string, stopReason = "end_turn"): Answer =>
  () =>
    message({ start: { type: "text", text: "" }, delta: { type: "text_delta", text } }, stopReason);
export const breaksOff: Answer = () =>
  message({ start: { type: "text", text: "" }, delta: { type: "text_delta", text: "Do" } });
/** Calls one of the CLI's tools. */
export const uses =
  (name: string, input: object): Answer =>
  () =>
    message(
      {
        start: { type: "tool_use", id: `toolu_${++ids}`, name, input: {} },
        delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
      },
      "tool_use",
    );
export const runs = (command: string): Answer => uses("Bash", { command });
export const fails =
  (status: number, type: string, text: string, headers: Record<string, string> = {}): Answer =>
  () =>
    Response.json({ type: "error", error: { type, message: text } }, { status, headers });
