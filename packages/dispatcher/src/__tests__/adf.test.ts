import { describe, expect, test } from "bun:test";
import { type AdfNode, fromAdf, toAdf } from "../adf";
import { fold, quote, quoteTail } from "../ticket-text";

/** What Jira refused on 2026-12-23: a quote in a quote, an empty quote, a heading or rule in one. */
function refusedByJira(nodes: AdfNode[], inQuote = false): string[] {
  return nodes.flatMap((n) => {
    const here: string[] = [];
    const allowed = [
      "paragraph",
      "bulletList",
      "orderedList",
      "codeBlock",
      "listItem",
      "text",
      "hardBreak",
    ];
    if (inQuote && !allowed.includes(n.type)) here.push(`${n.type} in a quote`);
    if (n.type === "blockquote" && !n.content?.length) here.push("an empty quote");
    return [...here, ...refusedByJira(n.content ?? [], inQuote || n.type === "blockquote")];
  });
}
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const text = (t: string): AdfNode => ({ type: "text", text: t });

describe("Markdown and Jira's documents", () => {
  test("what the factory writes comes back as it was", () => {
    const md = [
      "## Acceptance criteria",
      "",
      "- the list shows **every** scan",
      "- a link to [the run](https://example.com/r/1)",
      "",
      "1. first",
      "2. second with `code`",
      "",
      "> a quote",
      "",
      "```ts",
      "const a = 1;",
      "```",
      "",
      "---",
      "",
      "A paragraph",
      "with a second line and *stress*.",
    ].join("\n");
    expect(fromAdf(toAdf(md))).toBe(md);
  });

  test("a fold is Jira's expand, read back as a fold", () => {
    const doc = toAdf(fold("Why it stopped", "The tests failed.\n\n- one\n- two"));
    expect(doc.content[0]?.type).toBe("expand");
    expect(doc.content[0]?.attrs).toEqual({ title: "Why it stopped" });
    expect(fromAdf(doc)).toBe(">>> Why it stopped\n\nThe tests failed.\n\n- one\n- two\n\n>>>");
    expect(refusedByJira(doc.content)).toEqual([]);
  });

  test("a quote holds only what Jira takes in one, whatever the agent wrote", () => {
    const agent = "## Summary\n\n> it said\n>\n> more\n\n---\n\n- a point";
    for (const md of [quote(agent), quoteTail(agent, 2000), "> ## heading\n> ---\n> > deep", ">"])
      expect(refusedByJira(toAdf(md).content)).toEqual([]);
    expect(fromAdf(toAdf(quote(agent)))).toContain("> Summary");
  });

  test("lists keep their nesting", () => {
    const md = "- a\n  - a1\n  - a2\n- b";
    const doc = toAdf(md);
    expect(doc.content).toHaveLength(1);
    expect(doc.content[0]?.content?.[0]?.content?.[1]?.type).toBe("bulletList");
    expect(fromAdf(doc)).toBe(md);
  });

  test("a star in a path is not emphasis", () => {
    const md = "see apps/*/src and packages/*/src, 2*3*4 and a *word*";
    const doc = toAdf(md);
    const marked = doc.content[0]?.content?.filter((n) => n.marks?.length) ?? [];
    expect(marked.map((n) => n.text)).toEqual(["word"]);
    expect(fromAdf(doc)).toBe(md);
  });

  test("a fence with more than a language after it, or indented, is still code", () => {
    const doc = toAdf("```ts title=x\n# not a heading\n**not bold**\n```\n\n   ```\nx\n   ```");
    expect(doc.content.map((n) => n.type)).toEqual(["codeBlock", "codeBlock"]);
    expect(doc.content[0]?.content?.[0]?.text).toBe("# not a heading\n**not bold**");
  });

  test("the document has the shapes Jira takes", () => {
    expect(toAdf("# Title\n\nText with **bold**.")).toEqual({
      type: "doc",
      version: 1,
      content: [
        { type: "heading", attrs: { level: 1 }, content: [text("Title")] },
        p(
          text("Text with "),
          { type: "text", text: "bold", marks: [{ type: "strong" }] },
          text("."),
        ),
      ],
    });
  });

  test("what a person wrote in nodes the factory does not write is read, not lost", () => {
    const doc = {
      type: "doc" as const,
      version: 1 as const,
      content: [
        { type: "panel", attrs: { panelType: "info" }, content: [p(text("inside a panel"))] },
        p(
          { type: "mention", attrs: { id: "1", text: "@a reviewer" } },
          text(" see "),
          { type: "inlineCard", attrs: { url: "https://example.com" } },
          text(" "),
          { type: "status", attrs: { text: "BLOCKED" } },
          text(" by "),
          { type: "date", attrs: { timestamp: "1766448000000" } },
        ),
        { type: "mediaSingle", content: [{ type: "media", attrs: { id: "x" } }] },
        { type: "blockCard", attrs: { url: "https://wiki.example.com/page" } },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { state: "DONE" }, content: [text("done one")] },
            { type: "taskItem", attrs: { state: "TODO" }, content: [text("open one")] },
          ],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [p(text("a"))] },
                { type: "tableCell", content: [p(text("b"))] },
              ],
            },
          ],
        },
      ],
    };
    expect(fromAdf(doc)).toBe(
      [
        "inside a panel",
        "@a reviewer see https://example.com [BLOCKED] by 2025-12-23",
        "[attachment]",
        "https://wiki.example.com/page",
        "- [x] done one\n- [ ] open one",
        "| a | b |",
      ].join("\n\n"),
    );
  });

  test("a stray fold line, with no title, is text, and nothing hangs", () => {
    for (const md of [">>>", "+++", "a\n>>>\nb", ">>>\n+++\n>>>", "> \n>>>"]) {
      const doc = toAdf(md);
      expect(fromAdf(doc).replace(/\s+/g, "")).toContain(
        ">>>".slice(0, md.includes(">>>") ? 3 : 0),
      );
    }
    expect(fromAdf(toAdf("+++"))).toBe("+++");
  });

  test("an empty description is empty, and so is none", () => {
    expect(fromAdf(null)).toBe("");
    expect(toAdf("")).toEqual({ type: "doc", version: 1, content: [] });
  });
});

describe("the second reviews' cases", () => {
  test("a diff's +++ line is no fold, and nothing after it is swallowed", () => {
    const md = "Patch:\n\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\n+b\n\nThanks";
    const doc = toAdf(md);
    expect(doc.content.some((n) => n.type === "expand")).toBe(false);
    expect(fromAdf(doc)).toContain("+++ b/f.ts");
    expect(fromAdf(doc)).toMatch(/Thanks$/);
    // Nor a +++ line that another one closes: the factory's folds are >>> alone.
    const closed = toAdf("+++ Not a fold\n\nbody\n\n+++");
    expect(closed.content.some((n) => n.type === "expand")).toBe(false);
  });

  test("a fold that is never closed is text, and nested folds close in pairs", () => {
    expect(toAdf(">>> Never closed\n\nbody").content.some((n) => n.type === "expand")).toBe(false);
    const nested = ">>> Outer\n\n>>> Inner\n\nx\n\n>>>\n\nafter inner\n\n>>>";
    const doc = toAdf(nested);
    expect(doc.content).toHaveLength(1);
    expect(doc.content[0]?.content?.map((n) => n.type)).toEqual(["nestedExpand", "paragraph"]);
    expect(fromAdf(doc)).toBe(nested);
  });

  test("a list item's own lines and paragraphs stay in it, and the numbers go on", () => {
    const doc = toAdf("1. first\n   wrapped on\n\n   with a paragraph\n2. second");
    expect(doc.content.map((n) => n.type)).toEqual(["orderedList"]);
    expect(doc.content[0]?.content).toHaveLength(2);
    expect(fromAdf(doc)).toContain("first\nwrapped on");
  });
});
