import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { decide, graphFirstHooks } from "../graph-first";

const bash = (command: string, asked = "") => decide("Bash", { command }, asked);
const SRC = ["apps", "web", "src"].join("/");

describe("the graph comes first", () => {
  test("a search of the source for a name waits for the graph", () => {
    expect(bash(`grep -rn "useCartState" ${SRC}`)).toContain("useCartState");
    expect(bash("rg applicabilityLawName")).toContain("applicabilityLawName");
    expect(bash("git grep -n DSA_ART28_QUESTION")).toContain("DSA_ART28_QUESTION");
    expect(bash("git -C /workspace grep -n CheckoutDialog")).toContain("CheckoutDialog");
    expect(decide("Grep", { pattern: "CheckoutDialog", path: "apps/web" }, "")).toContain(
      "CheckoutDialog",
    );
    // A bar in quotes is part of the pattern, not a pipe.
    expect(bash(`grep -rnE "useCartState|CheckoutDialog" ${SRC}`)).toContain("CheckoutDialog");
    // Each name of an alternation that the graph has not been asked about.
    const why = bash(
      `cd /workspace; grep -n "Applicability\\|onSave\\|upsertProfile" ${SRC}/m.tsx`,
    );
    expect(why).toContain("upsertProfile");
    expect(why).toContain("onSave");
    // Where a cd took it, behind what only runs it, and its own value options.
    expect(bash("cd apps/web && grep -rn useCartState src")).toContain("useCartState");
    expect(bash(`timeout 30 grep -rn useCartState ${SRC}`)).toContain("useCartState");
    expect(bash(`rg --max-depth 2 useCartState ${SRC}`)).toContain("useCartState");
  });

  test("once the graph has been asked about a name, its search goes through: the whole name", () => {
    const asked = `{"label":"${SRC}/m.ts::useCartState"}\n`;
    expect(bash(`grep -rn "useCartState" ${SRC}`, asked)).toBeNull();
    // Asked about a longer name, a shorter one inside it is not.
    expect(bash(`grep -rn "useMarker" ${SRC}`, asked)).toContain("useMarker");
  });

  test("what the graph does not hold stays open", () => {
    // Words, text with spaces, punctuation, and names it does not hold.
    for (const p of ["error", "could not be read", "data-testid", "TODO", "JSON", "user_id"])
      expect(bash(`grep -rn "${p}" ${SRC}`)).toBeNull();
    // Logs, locale files, docs, the tmp folder, SQL, and searches kept to such files.
    expect(bash('grep -n "useCartState" /tmp/t.log')).toBeNull();
    expect(bash(`grep -rn "markerTitle" ${SRC}/locales/en.json`)).toBeNull();
    expect(bash('grep -rn "CheckoutDialog" docs/guide')).toBeNull();
    expect(bash("cd docs && rg CheckoutDialog")).toBeNull();
    expect(bash(`grep -rn --include=*.json markerTitle ${SRC}`)).toBeNull();
    expect(bash(`rg -g '*.md' CheckoutDialog ${SRC}`)).toBeNull();
    expect(decide("Grep", { pattern: "CheckoutDialog", glob: "*.md" }, "")).toBeNull();
    // A grep or rg that filters what another command printed.
    expect(bash("bun test apps/web | grep CheckoutDialog")).toBeNull();
    expect(bash("bun test apps/web 2>&1 | rg CheckoutDialog")).toBeNull();
    // Nothing that is no search.
    expect(bash(`bun test ${SRC}/m.test.ts`)).toBeNull();
    expect(decide("Read", { file_path: `${SRC}/m.ts` }, "")).toBeNull();
  });

  test("the settings entry runs it before each search and each call of the graph", () => {
    const { PreToolUse } = graphFirstHooks();
    expect(PreToolUse).toHaveLength(1);
    expect(PreToolUse[0]?.matcher).toBe("Bash|Grep|mcp__graph__.*");
    expect(PreToolUse[0]?.hooks).toHaveLength(1);
    expect(PreToolUse[0]?.hooks[0]).toMatchObject({ type: "command", timeout: 10 });
  });

  test("the hook as claude-code runs it: it keeps a graph call, and then lets its search through", async () => {
    const session = `t${crypto.randomUUID().slice(0, 8)}`;
    rmSync(`/tmp/af-graph-asked-${session}`, { force: true });
    const command = graphFirstHooks().PreToolUse[0]?.hooks[0]?.command ?? "";
    const hook = async (tool_name: string, tool_input: object) => {
      const p = Bun.spawn(["bash", "-c", command.replace("/usr/local/bin/bun", process.execPath)], {
        stdin: new TextEncoder().encode(
          JSON.stringify({ tool_name, tool_input, session_id: session }),
        ),
        stdout: "pipe",
      });
      expect(await p.exited).toBe(0);
      return (await new Response(p.stdout).text()).trim();
    };
    const search = { command: `grep -rn "useCartState" ${SRC}` };
    // No transcript is written in a run (--no-session-persistence): nothing asked yet.
    const refused = JSON.parse(await hook("Bash", search));
    expect(refused.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(refused.hookSpecificOutput.permissionDecisionReason).toContain("useCartState");
    expect(await hook("mcp__graph__query_graph", { question: "who uses useCartState" })).toBe("");
    expect(await hook("Bash", search)).toBe("");
    rmSync(`/tmp/af-graph-asked-${session}`, { force: true });
  });
});
