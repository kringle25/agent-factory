/**
 * Changes to a config file that leave the rest of it as it was written. Reading a whole file into
 * a document and writing it out again reflows its lines, pads its lists and moves its comments,
 * so a person's config would come back in another shape after one setting changed. Here only the
 * text of what changes is replaced: a value in its place, a collection in the style it had (on
 * one line or as a block), a key under its own name, and a key that is not there yet added as the
 * last of its parent's, with what it needs above it.
 */
import {
  isCollection,
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  stringify,
} from "yaml";

type Path = readonly (string | number)[];

/** A value on one line, as the config files write them: `[a, b]` and `{ a: 1 }`. */
function flow(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(flow).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length
      ? `{ ${entries.map(([k, v]) => `${scalar(k)}: ${flow(v)}`).join(", ")} }`
      : "{}";
  }
  return scalar(value);
}

/**
 * A scalar as YAML writes it, quoted only when it has to be, and on one line: a long one is not
 * folded, and one with a line break is double-quoted (JSON's quoting is YAML's), since a block
 * scalar would have to be set in to wherever it lands.
 */
const scalar = (value: unknown) =>
  typeof value === "string" && /[\r\n]/.test(value)
    ? JSON.stringify(value)
    : stringify(value, { lineWidth: 0 }).trimEnd();

/** A collection as a block, each line after the first set in by `indent`. */
const block = (value: unknown, indent: string) =>
  stringify(value, { lineWidth: 0 })
    .trimEnd()
    .split("\n")
    .map((line, i) => (i === 0 ? line : `${indent}${line}`))
    .join("\n");

/** The column a position of the text is at. */
const column = (text: string, at: number) => at - (text.lastIndexOf("\n", at - 1) + 1);

const isFlow = (node: Node) => isCollection(node) && node.flow === true;

function pairOf(text: string, path: Path) {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`it does not read as YAML: ${doc.errors[0]?.message}`);
  const parent = path.length > 1 ? doc.getIn(path.slice(0, -1), true) : doc.contents;
  const key = path.at(-1);
  const pair =
    isMap(parent) && key !== undefined
      ? (parent.items.find((p) => isScalar(p.key) && p.key.value === key) as
          | Pair<Node, Node>
          | undefined)
      : undefined;
  return { doc, parent: parent as Node | null | undefined, pair };
}

/**
 * The text with `node` made `value`: a scalar in its place, a collection on one line if it was on
 * one line, else a block set in `indent` columns.
 */
function replaceNode(text: string, node: Node, value: unknown, indent: number): string {
  const [start, ends] = node.range as [number, number, number];
  // A block's range takes in the line break after its last line: that stays.
  let end = ends;
  while (end > start && text[end - 1] === "\n") end--;
  const isNested = value !== null && typeof value === "object";
  const next = !isNested
    ? scalar(value)
    : isFlow(node) || !isCollection(node)
      ? flow(value)
      : block(value, " ".repeat(indent));
  return text.slice(0, start) + next + text.slice(end);
}

/**
 * The text with the setting at `path` made `value`, and nothing else changed. What it writes is
 * read again: unless it reads, with `value` at `path` and every other setting as it was, it is
 * refused, so no splice can land a setting in the wrong place without a word.
 */
export function setIn(text: string, path: Path, value: unknown): string {
  const out = splice(text, path, value);
  const after = parseDocument(out, { uniqueKeys: true });
  const was = parseDocument(text).toJS() as unknown;
  const want = structuredClone(was ?? {}) as Record<string | number, unknown>;
  let at: Record<string | number, unknown> = want;
  for (const k of path.slice(0, -1)) {
    if (at[k] === undefined || at[k] === null) at[k] = {};
    at = at[k] as Record<string | number, unknown>;
  }
  at[path.at(-1) as string | number] = value;
  if (after.errors.length || !Bun.deepEquals(after.toJS(), want))
    throw new Error(
      `${path.join(".")} could not be written in place: change it by hand (${after.errors[0]?.message ?? "the file would read otherwise"})`,
    );
  return out;
}

function splice(text: string, path: Path, value: unknown): string {
  if (!path.length) throw new Error("no setting named");
  const { parent, pair } = pairOf(text, path);
  const key = String(path.at(-1));
  const index = path.at(-1);
  if (isSeq(parent) && typeof index === "number") {
    const item = parent.items[index] as Node | undefined;
    if (!item?.range) throw new Error(`${path.slice(0, -1).join(".")} has no item ${index}`);
    // A block in a list's item: as far in as the item itself.
    return replaceNode(text, item, value, column(text, item.range[0]));
  }
  const range = pair?.value?.range;
  if (pair && range && range[0] !== range[1]) {
    // A block stays as far in as it was.
    return replaceNode(text, pair.value as Node, value, column(text, range[0]));
  }
  if (pair) {
    // A key with nothing after it (`key:`, `key: # a note`): the value goes after the colon,
    // before a note that follows it.
    const keyEnd = ((pair.key as Node).range as number[])[1] as number;
    const colon = text.indexOf(":", keyEnd);
    return `${text.slice(0, colon + 1)} ${flow(value)}${text.slice(colon + 1)}`;
  }
  // Not there yet: with its parent if that is not there either, as a block holding it.
  const isEmpty =
    parent === undefined || parent === null || (isScalar(parent) && parent.value === null);
  if (path.length > 1 && isEmpty) return setIn(text, path.slice(0, -1), { [key]: value });
  if (parent && !isMap(parent))
    throw new Error(`${path.slice(0, -1).join(".")} is not a map of settings`);
  if (parent && isMap(parent) && (parent.flow || !parent.items.length)) {
    const now = (parent.toJSON() ?? {}) as Record<string, unknown>;
    return setIn(text, path.slice(0, -1), { ...now, [key]: value });
  }
  const items = parent && isMap(parent) ? parent.items : [];
  const last = items.at(-1) as Pair<Node, Node> | undefined;
  const isNested =
    value !== null && typeof value === "object" && Object.keys(value as object).length > 0;
  if (!last) {
    const head = `${scalar(key)}:${isNested ? `\n  ${block(value, "  ")}` : ` ${flow(value)}`}`;
    return text.endsWith("\n") || !text ? `${text}${head}\n` : `${text}\n${head}\n`;
  }
  const indent = " ".repeat(column(text, ((last.key as Node).range as number[])[0] as number));
  // A block's range takes in the line break after its last line: from before it.
  let lastEnd = ((last.value ?? last.key) as Node).range?.[1] ?? 0;
  while (lastEnd > 0 && text[lastEnd - 1] === "\n") lastEnd--;
  const lineEnd = text.indexOf("\n", lastEnd);
  const at = lineEnd < 0 ? text.length : lineEnd;
  const line = isNested
    ? `${indent}${scalar(key)}:\n${indent}  ${block(value, `${indent}  `)}`
    : `${indent}${scalar(key)}: ${flow(value)}`;
  return `${text.slice(0, at)}\n${line}${text.slice(at)}`;
}

/**
 * The text with the key at `path` named `to`, its value as it was. The note at the end of its
 * line stays, or with `note` given becomes that, or goes with null: a note about the old one
 * would mislabel the new.
 */
export function renameIn(text: string, path: Path, to: string, note?: string | null): string {
  const { pair, parent } = pairOf(text, path);
  if (!pair?.key || !(pair.key as Node).range) throw new Error(`there is no ${path.join(".")}`);
  // Two keys of one name: one parser keeps the last, another refuses the file.
  if (isMap(parent) && parent.items.some((p) => isScalar(p.key) && p.key.value === to))
    throw new Error(`${[...path.slice(0, -1), to].join(".")} is there already`);
  const [start, end] = (pair.key as Node).range as [number, number, number];
  let out = text.slice(0, start) + scalar(to) + text.slice(end);
  if (note !== undefined) {
    // The note on the key's own line: after a value on that line, or after the colon of a block,
    // a block scalar's `|` or `>` too, whose text below is the value and keeps its own `#`.
    const shift = scalar(to).length - (end - start);
    const value = pair.value as Node | null;
    const keyLineEnd = text.indexOf("\n", end) < 0 ? text.length : text.indexOf("\n", end);
    const isBlockText =
      isScalar(value) && (value.type === "BLOCK_LITERAL" || value.type === "BLOCK_FOLDED");
    const isBlock = isBlockText || !value?.range || value.range[0] > keyLineEnd;
    let after = isBlock ? end : (value?.range?.[1] ?? end);
    while (after > 0 && text[after - 1] === "\n") after--;
    const from = after + shift;
    const lineEnd = out.indexOf("\n", from) < 0 ? out.length : out.indexOf("\n", from);
    const rest = out.slice(from, lineEnd).replace(/\s*#.*$/, "");
    out = out.slice(0, from) + rest + (note === null ? "" : ` # ${note}`) + out.slice(lineEnd);
  }
  // Read again: the same settings, with only the one name changed, or nothing is written.
  const renamed = (v: unknown, at: number): unknown => {
    if (at === path.length - 1 && v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k === String(path[at]) ? to : k, x]),
      );
    if (Array.isArray(v)) return v.map((x, i) => (i === path[at] ? renamed(x, at + 1) : x));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, k === String(path[at]) ? renamed(x, at + 1) : x]),
      );
    return v;
  };
  const after = parseDocument(out, { uniqueKeys: true });
  if (after.errors.length || !Bun.deepEquals(after.toJS(), renamed(parseDocument(text).toJS(), 0)))
    throw new Error(`${path.join(".")} could not be renamed in place: change it by hand`);
  return out;
}

/**
 * The text without the setting at `path`: its lines, and the note lines just above it that are
 * about it. Read again as `setIn` is, so nothing else goes with it.
 */
export function deleteIn(text: string, path: Path): string {
  const { pair, doc } = pairOf(text, path);
  if (!pair?.key || !(pair.key as Node).range) throw new Error(`there is no ${path.join(".")}`);
  const keyAt = ((pair.key as Node).range as number[])[0] as number;
  let end = ((pair.value ?? pair.key) as Node).range?.[1] ?? keyAt;
  while (end > 0 && text[end - 1] === "\n") end--;
  const lineEnd = text.indexOf("\n", end) < 0 ? text.length : text.indexOf("\n", end) + 1;
  // Its own note lines: those right above it, set in as far as the key.
  const indent = " ".repeat(column(text, keyAt));
  let start = keyAt - column(text, keyAt);
  while (start > 0) {
    const above = text.lastIndexOf("\n", start - 2) + 1;
    if (!text.slice(above, start - 1).startsWith(`${indent}#`)) break;
    start = above;
  }
  const out = text.slice(0, start) + text.slice(lineEnd);
  const want = doc.toJS() as Record<string | number, unknown>;
  let at = want;
  for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>;
  delete at[path.at(-1) as string | number];
  const after = parseDocument(out, { uniqueKeys: true });
  if (after.errors.length || !Bun.deepEquals(after.toJS() ?? {}, want))
    throw new Error(`${path.join(".")} could not be taken out in place: change it by hand`);
  return out;
}
