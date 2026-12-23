/**
 * The graph comes first: a hook of claude-code in a worker that refuses a search
 * of the source for a name in the code (a function, type or constant) until the
 * code graph has been asked about it. On 2026-12-20 an agent spent its 200 turns
 * on about a hundred searches by hand and ran out before its work was done, with
 * a graph of the repo beside it. What the graph does not hold stays open: text,
 * words, logs, locale files, docs, anything outside the source, and a grep that
 * filters what another command printed.
 *
 * claude-code runs with --no-session-persistence, so there is no transcript to
 * read: the same hook runs before each call of the graph's MCP server and keeps
 * what was asked in a file of the session's own.
 *
 * `decide` is the whole rule (graph-first-decide.ts). The hook carries that file's
 * source, transpiled, so the settings are the same text in every process.
 */
import { readFileSync } from "node:fs";

export { decide } from "./graph-first-decide";

/** decide, as JavaScript, from its file as it is written. */
const decideSource = (): string =>
  new Bun.Transpiler({ loader: "ts" })
    .transformSync(readFileSync(new URL("./graph-first-decide.ts", import.meta.url), "utf8"))
    .replace(/^export\s+function decide/m, "function decide");

/**
 * The hook as claude-code runs it, its input on stdin. A call of the graph is kept in the
 * session's file; a search is judged against that file. A fault lets the call through and says
 * so on stderr, which claude-code shows as the hook's error: no search waits on a broken hook.
 */
const hookScript = (): string => `${decideSource()}
const input = await Bun.stdin.json();
const kept = "/tmp/af-graph-asked-" + String(input.session_id ?? "run").replace(/[^\\w-]/g, "");
const tool = String(input.tool_name ?? "");
if (tool.startsWith("mcp__graph__")) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(kept, JSON.stringify(input.tool_input ?? {}) + "\\n");
} else {
  let asked = "";
  try { asked = await Bun.file(kept).text(); } catch {}
  const why = decide(tool, input.tool_input ?? {}, asked);
  if (why) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } }));
}
`;

/**
 * The settings entry: before each search, and before each call of the graph to keep it. Run
 * from / with no home, so the repo's bunfig and .env have no part in it; bun is in every worker.
 */
export const graphFirstHooks = () => {
  const script = Buffer.from(hookScript()).toString("base64");
  const command = `cd / && HOME=/nonexistent /usr/local/bin/bun -e "$(printf %s ${script} | base64 -d)"`;
  return {
    PreToolUse: [
      { matcher: "Bash|Grep|mcp__graph__.*", hooks: [{ type: "command", command, timeout: 10 }] },
    ],
  };
};
