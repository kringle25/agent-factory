/** Runs inside a worker: the API of the proof (prove-calls.ts) for codex. */
import { asks, fails, runs, says, serve, starts, writes } from "./fake-openai";
import { PORT, player } from "./prove-calls";

const play = player({
  ...{ runs, writes, says },
  looksUp: (label) => asks("get_neighbors", { label }),
  // It ends what a command leaves behind, and goes on without one that takes long.
  starts,
  isBusy: fails(503, { code: "server_is_overloaded", message: "Overloaded" }),
  fails: fails(400, { code: "invalid_value", message: "no such call" }),
});

serve({
  port: PORT,
  answer: (asked, key) => {
    const results = asked.filter((i) => /^(function|custom_tool)_call_output$/.test(i.type));
    const newest = results.at(-1)?.output;
    // It has a sentence for how a call ended, not a mark, and none for a server's tool.
    const isError =
      newest !== undefined &&
      !/(?:exited with code|Exit code:) 0\b|running with session ID|Neighbors of /.test(
        typeof newest === "string" ? newest : JSON.stringify(newest),
      );
    return play(JSON.stringify(asked), results.length, newest ?? asked, isError, key, asked);
  },
});
