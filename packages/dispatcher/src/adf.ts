/**
 * Markdown to Atlassian Document Format and back, for Jira: the dispatcher writes and
 * reads tickets in Markdown, and Jira's REST API v3 keeps them as ADF documents.
 *
 * What the factory writes is carried across: headings, paragraphs, bullet and numbered lists
 * (nested by indentation), code blocks, quotes, rules, links, code, bold and italic, and its
 * folds (`>>> Title` ... `>>>`, `ticket-text.ts`), which become Jira's own expand and are read
 * back as folds, so the intake reads a Jira ticket by the same rules as a Linear one.
 *
 * Measured on a Jira Cloud site on 2026-12-23: Jira refuses (400) a quote in a quote, an empty
 * quote and a heading in a quote, and takes an expand and a list in a list item. So in a quote
 * only paragraphs, lists and code are written: a heading or a rule there becomes a paragraph,
 * a quote in it is unwrapped, and an empty one is left out.
 *
 * Read the other way, a node the factory does not write is read as its text or its address:
 * a smart link as its URL, a mention, status or date as its text, a picture or a file as
 * `[attachment]`. So what a person wrote reaches the agent, though its form may change.
 */

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}
export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

/**
 * Inline Markdown: `code`, **bold**, *italic*, [text](url), as text nodes with marks. An emphasis
 * star opens only after a space, a `(` or the start, before a letter that is not a space, and
 * closes only before a space, punctuation or the end: so `apps/*\/src` and `2*3` stay as they
 * are.
 */
function inline(text: string): AdfNode[] {
  const out: AdfNode[] = [];
  const pattern =
    /(`[^`]+`)|(?<=^|[\s(])(\*\*[^*\s](?:[^*]*[^*\s])?\*\*)(?=$|[\s.,;:!?)])|(?<=^|[\s(])(\*[^*\s](?:[^*]*[^*\s])?\*)(?=$|[\s.,;:!?)])|(\[[^\]]+\]\([^)\s]+\))/g;
  let at = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > at) out.push({ type: "text", text: text.slice(at, m.index) });
    const [whole] = m;
    if (m[1]) out.push({ type: "text", text: whole.slice(1, -1), marks: [{ type: "code" }] });
    else if (m[2])
      out.push({ type: "text", text: whole.slice(2, -2), marks: [{ type: "strong" }] });
    else if (m[3]) out.push({ type: "text", text: whole.slice(1, -1), marks: [{ type: "em" }] });
    else {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(whole) as RegExpExecArray;
      out.push({
        type: "text",
        text: link[1] as string,
        marks: [{ type: "link", attrs: { href: link[2] } }],
      });
    }
    at = m.index + whole.length;
  }
  if (at < text.length) out.push({ type: "text", text: text.slice(at) });
  return out.filter((n) => n.text !== "");
}

const paragraph = (lines: string[]): AdfNode => {
  const content: AdfNode[] = [];
  lines.forEach((line, i) => {
    if (i > 0) content.push({ type: "hardBreak" });
    content.push(...inline(line));
  });
  return { type: "paragraph", content };
};

const FENCE = /^\s{0,3}(`{3,})\s*([^`\s]*)[^`]*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
// Only the form the factory writes (`ticket-text.ts`): a diff's `+++ b/file` line is no fold.
const FOLD_OPEN = /^>>>[ \t]*(.*)$/;
const FOLD_CLOSE = /^>>>\s*$/;
const isOrdered = (line: string) => /^\s*\d/.test(line);
const indentOf = (line: string) => (/^(\s*)/.exec(line)?.[1] ?? "").replace(/\t/g, "  ").length;
const isBlank = (line: string | undefined) => line === undefined || line.trim() === "";

/** The line that closes the fold opened at `i`, counting the folds opened inside it; -1 if none. */
function closeOf(lines: string[], i: number): number {
  let depth = 1;
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j] as string;
    const open = FOLD_OPEN.exec(line);
    if (open && (open[1] as string).trim() !== "") depth++;
    else if (FOLD_CLOSE.test(line) && --depth === 0) return j;
  }
  return -1;
}

/**
 * The lines of one list, from `i`: deeper items nested in the item before them, deeper lines that
 * are no item part of it (a wrapped line, or a paragraph after a blank line), and a blank line
 * between two of its items no end of it, so its numbers go on.
 */
function list(lines: string[], i: number): { node: AdfNode; next: number } {
  const first = lines[i] as string;
  const base = indentOf(first);
  const ordered = isOrdered(first);
  const items: AdfNode[] = [];
  const isOwn = (line: string | undefined) =>
    line !== undefined && !isBlank(line) && !ITEM.test(line) && indentOf(line) > base;
  while (i < lines.length) {
    const line = lines[i] as string;
    const next = lines[i + 1];
    if (isBlank(line) && next !== undefined && ITEM.test(next) && indentOf(next) === base) {
      if (isOrdered(next) !== ordered) break;
      i++;
      continue;
    }
    const m = ITEM.exec(line);
    if (!m || indentOf(line) < base) break;
    if (indentOf(line) > base) {
      const inner = list(lines, i);
      const last = items.at(-1);
      if (last) last.content = [...(last.content ?? []), inner.node];
      i = inner.next;
      continue;
    }
    if (isOrdered(line) !== ordered) break;
    // The item's paragraphs, each as its lines: a wrapped line goes on the last, a blank line
    // before an indented one begins another.
    const paras: string[][] = [[m[3] as string]];
    i++;
    while (i < lines.length) {
      if (isOwn(lines[i])) {
        paras[paras.length - 1]?.push((lines[i] as string).trim());
        i++;
      } else if (isBlank(lines[i]) && isOwn(lines[i + 1])) {
        paras.push([]);
        i++;
      } else break;
    }
    items.push({ type: "listItem", content: paras.map((p) => paragraph(p)) });
  }
  return { node: { type: ordered ? "orderedList" : "bulletList", content: items }, next: i };
}

/** What may stand in a quote: Jira refuses the rest there (measured). */
function forQuote(nodes: AdfNode[]): AdfNode[] {
  return nodes.flatMap((n): AdfNode[] => {
    if (n.type === "blockquote") return forQuote(n.content ?? []);
    if (n.type === "heading") return [{ type: "paragraph", content: n.content ?? [] }];
    if (n.type === "rule") return [paragraph(["---"])];
    if (n.type === "expand") return forQuote(n.content ?? []);
    return [n];
  });
}

/** Markdown as the blocks of an ADF document. */
function blocks(lines: string[]): AdfNode[] {
  const content: AdfNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^\\s{0,3}${fence[1]}\`*\\s*$`);
      const code: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i] as string)) code.push(lines[i++] as string);
      i++;
      content.push({
        type: "codeBlock",
        ...(fence[2] ? { attrs: { language: fence[2] } } : {}),
        content: code.length ? [{ type: "text", text: code.join("\n") }] : [],
      });
      continue;
    }
    const open = FOLD_OPEN.exec(line);
    // A fold only with its close: one that is never closed is text, as is what follows it.
    const close = open && (open[1] as string).trim() !== "" ? closeOf(lines, i) : -1;
    if (open && close > i) {
      const inner = lines.slice(i + 1, close);
      i = close + 1;
      const body = blocks(inner);
      content.push({
        type: "expand",
        attrs: { title: (open[1] as string).trim() },
        content: body.length ? body.map(nested) : [paragraph([""])],
      });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      content.push({
        type: "heading",
        attrs: { level: (heading[1] as string).length },
        content: inline(heading[2] as string),
      });
      i++;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      content.push({ type: "rule" });
      i++;
      continue;
    }
    if (ITEM.test(line)) {
      const { node, next } = list(lines, i);
      content.push(node);
      i = next;
      continue;
    }
    if (/^>(?!>>)\s?/.test(line) || line === ">") {
      const quoted: string[] = [];
      while (i < lines.length && /^>(?!>>)/.test(lines[i] as string))
        quoted.push((lines[i++] as string).replace(/^>\s?/, ""));
      const inside = forQuote(blocks(quoted));
      if (inside.length) content.push({ type: "blockquote", content: inside });
      continue;
    }
    if (line.trim() === "") {
      i++;
      continue;
    }
    // Its first line is taken whatever it is (a stray `>>>` with no title, say), so no line can
    // keep the loop where it is.
    const para: string[] = [lines[i++] as string];
    while (
      i < lines.length &&
      (lines[i] as string).trim() !== "" &&
      !FENCE.test(lines[i] as string) &&
      !/^(#{1,6}\s|>|\s*([-*+]|\d+[.)])\s)/.test(lines[i] as string) &&
      !FOLD_OPEN.test(lines[i] as string)
    )
      para.push(lines[i++] as string);
    content.push(paragraph(para));
  }
  return content;
}

/** In an expand, an expand is Jira's nestedExpand. */
const nested = (n: AdfNode): AdfNode => (n.type === "expand" ? { ...n, type: "nestedExpand" } : n);

/** Markdown as an ADF document. */
export function toAdf(markdown: string): AdfDoc {
  return { type: "doc", version: 1, content: blocks(markdown.replace(/\r\n?/g, "\n").split("\n")) };
}

/** Text nodes with marks as inline Markdown; what is not text, as its text or address. */
function inlineOf(nodes: AdfNode[] = []): string {
  return nodes
    .map((n) => {
      if (n.type === "hardBreak") return "\n";
      if (n.type === "mention") return `@${String(n.attrs?.text ?? "someone").replace(/^@/, "")}`;
      if (n.type === "emoji") return String(n.attrs?.text ?? n.attrs?.shortName ?? "");
      if (n.type === "inlineCard") return String(n.attrs?.url ?? "");
      if (n.type === "status") return `[${String(n.attrs?.text ?? "")}]`;
      if (n.type === "date") {
        const at = Number(n.attrs?.timestamp);
        return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : "";
      }
      if (n.type === "mediaInline") return "[attachment]";
      if (n.type !== "text") return inlineOf(n.content);
      let t = n.text ?? "";
      for (const m of n.marks ?? []) {
        if (m.type === "code") t = `\`${t}\``;
        else if (m.type === "strong") t = `**${t}**`;
        else if (m.type === "em") t = `*${t}*`;
        else if (m.type === "link") t = `[${t}](${String(m.attrs?.href ?? "")})`;
      }
      return t;
    })
    .join("");
}

/** An ADF document, or any part of one, as Markdown. */
export function fromAdf(doc: AdfNode | AdfDoc | null | undefined): string {
  if (!doc) return "";
  const out = (nodes: AdfNode[] = [], indent = ""): string[] =>
    nodes.flatMap((n): string[] => {
      switch (n.type) {
        case "paragraph":
          return [indent + inlineOf(n.content).replaceAll("\n", `\n${indent}`)];
        case "heading":
          return [`${"#".repeat(Number(n.attrs?.level ?? 1))} ${inlineOf(n.content)}`];
        case "codeBlock": {
          const lang = String(n.attrs?.language ?? "");
          return [`\`\`\`${lang}\n${(n.content ?? []).map((c) => c.text ?? "").join("")}\n\`\`\``];
        }
        case "rule":
          return ["---"];
        case "blockquote":
          return [out(n.content).join("\n\n").replace(/^/gm, "> ")];
        case "bulletList":
        case "orderedList":
        case "taskList":
          return [
            (n.content ?? [])
              .map((item, k) => {
                const mark =
                  n.type === "orderedList"
                    ? `${k + 1}.`
                    : n.type === "taskList"
                      ? `- [${item.attrs?.state === "DONE" ? "x" : " "}]`
                      : "-";
                if (item.type === "taskItem") return `${indent}${mark} ${inlineOf(item.content)}`;
                const parts = item.content ?? [];
                const [head, ...rest] = parts;
                const first = head ? out([head], "").join("\n") : "";
                const tail = out(rest, `${indent}  `);
                return [`${indent}${mark} ${first.trimStart()}`, ...tail].join("\n");
              })
              .join("\n"),
          ];
        case "expand":
        case "nestedExpand":
          return [`>>> ${String(n.attrs?.title ?? "")}`, ...out(n.content, indent), ">>>"];
        case "mediaSingle":
        case "mediaGroup":
        case "media":
          return ["[attachment]"];
        case "blockCard":
        case "embedCard":
          return [String(n.attrs?.url ?? "")];
        case "table":
          return [
            (n.content ?? [])
              .map(
                (row) =>
                  `| ${(row.content ?? []).map((cell) => out(cell.content).join(" ")).join(" | ")} |`,
              )
              .join("\n"),
          ];
        case "panel":
        case "doc":
          return out(n.content, indent);
        default:
          return n.content ? out(n.content, indent) : n.text ? [n.text] : [];
      }
    });
  return out(doc.type === "doc" ? doc.content : [doc])
    .filter((b) => b !== "")
    .join("\n\n");
}
