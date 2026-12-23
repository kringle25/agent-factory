/**
 * The context layer: what makes agents act the same from one run to the next. It has two parts,
 * both plain files the operator owns and keeps in git, under `config/context/`:
 *
 *  - rules: Markdown files of what agents follow. `context.yaml` names those every agent gets
 *    and those a ticket class adds.
 *  - memory: notes of what the factory learned from its runs, one Markdown file each, with a
 *    short header saying what it is about and which classes it is for. People propose
 *    notes into `memory/inbox/` (`af memory add`), and `af memory accept` moves the ones that
 *    hold into `memory/`, named by when they were accepted. Only notes in `memory/` reach an agent.
 *
 * `bun run dispatcher:context` reads them into one bundle, checked for secrets, that the dispatcher reads when it starts
 * (`bundle.ts`); a worker gets the rules and the notes for its ticket's class.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";

/** One memory note, as its file says. */
export interface Note {
  /** Its file under `memory/`. */
  file: string;
  title: string;
  /** The classes it is for; every class when none. */
  classes: string[];
  body: string;
}

/** What `context.yaml` says. */
export interface Layout {
  /** Rule files every agent gets, relative to `config/context/`. */
  all: string[];
  /** Rule files each ticket class adds. */
  classes: Record<string, string[]>;
  /** The most bytes of notes one agent gets; the newest first beyond that. */
  memoryBytes: number;
}

/** The layer as read: rule text by file, and the notes. */
export interface Layer {
  layout: Layout;
  rules: Record<string, string>;
  notes: Note[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const RULE_FILE = /^rules\/[\w./-]+\.md$/;

/** Reads `context.yaml`; throws naming the key that is wrong. */
export function parseLayout(text: string): Layout {
  const raw: unknown = parse(text);
  if (!isObject(raw)) throw new Error("context.yaml: needs rules and memory");
  const odd = Object.keys(raw).find((k) => !["rules", "memory"].includes(k));
  if (odd) throw new Error(`context.yaml: ${odd} is not a key: they are rules, memory`);
  const rules = raw.rules;
  if (!isObject(rules)) throw new Error("context.yaml: rules needs all, and may have classes");
  const list = (v: unknown, at: string): string[] => {
    if (
      !Array.isArray(v) ||
      !v.every((f) => typeof f === "string" && RULE_FILE.test(f) && !f.includes(".."))
    )
      throw new Error(`context.yaml: ${at} must list files under rules/, ending .md`);
    return v as string[];
  };
  const all = list(rules.all, "rules.all");
  const classes: Record<string, string[]> = {};
  if (rules.classes !== undefined) {
    if (!isObject(rules.classes))
      throw new Error("context.yaml: rules.classes maps a class to files");
    for (const [name, files] of Object.entries(rules.classes))
      classes[name] = list(files, `rules.classes.${name}`);
  }
  const memory = raw.memory ?? {};
  if (!isObject(memory)) throw new Error("context.yaml: memory needs most_bytes");
  const most = memory.most_bytes ?? 20_000;
  if (!Number.isInteger(most) || (most as number) < 0 || (most as number) > 200_000)
    throw new Error("context.yaml: memory.most_bytes must be a whole number from 0 to 200000");
  return { all, classes, memoryBytes: most as number };
}

const NOTE_KEYS = ["title", "classes"];

/**
 * A note's header: lines `title: ...` and `classes: a, b` between `---` lines, then the note.
 * Throws naming the file when it has none, or no title.
 */
export function parseNote(file: string, text: string): Note {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n?/g, "\n"));
  if (!m) throw new Error(`${file}: a note starts with a header between --- lines`);
  const head: Record<string, string> = {};
  for (const line of (m[1] as string).split("\n")) {
    if (!line.trim()) continue;
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    // A misspelled `classes` would make a note for one class a note for every class.
    if (!kv || !NOTE_KEYS.includes(kv[1] as string))
      throw new Error(
        `${file}: its header has "${line.trim()}": a header has ${NOTE_KEYS.join(" and ")} only`,
      );
    head[kv[1] as string] = (kv[2] as string).trim();
  }
  if (!head.title) throw new Error(`${file}: its header has no title`);
  const body = (m[2] as string).trim();
  if (!body) throw new Error(`${file}: says nothing`);
  const classes = (head.classes ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  return { file, title: head.title, classes, body };
}

/** Reads the layer under `dir` (`config/context`); throws naming a file that is missing or wrong. */
export function readLayer(dir: string): Layer {
  const layout = parseLayout(readFileSync(join(dir, "context.yaml"), "utf8"));
  const rules: Record<string, string> = {};
  for (const file of new Set([...layout.all, ...Object.values(layout.classes).flat()])) {
    const path = join(dir, file);
    if (!existsSync(path)) throw new Error(`context.yaml names ${file}, which is not there`);
    const text = readFileSync(path, "utf8").trim();
    if (!text) throw new Error(`${file} is empty`);
    rules[file] = text;
  }
  const notes: Note[] = [];
  const memory = join(dir, "memory");
  if (existsSync(memory))
    for (const name of readdirSync(memory).sort())
      if (name.endsWith(".md") && name !== "README.md")
        notes.push(
          parseNote(relative(dir, join(memory, name)), readFileSync(join(memory, name), "utf8")),
        );
  return { layout, rules, notes };
}

/**
 * What is wrong with the layer for a target of these ticket classes: a class it names that the
 * target does not have, whose rules and notes would reach nobody, and a note bigger than an
 * agent's memory, which would keep every older note out too.
 */
export function layerProblems(layer: Layer, classes: readonly string[]): string[] {
  const out: string[] = [];
  const known = new Set(classes);
  for (const name of Object.keys(layer.layout.classes))
    if (!known.has(name))
      out.push(
        `context.yaml: rules.classes.${name} is no ticket class of the target (${classes.join(", ")})`,
      );
  for (const n of layer.notes) {
    for (const c of n.classes)
      if (!known.has(c))
        out.push(`${n.file}: ${c} is no ticket class of the target (${classes.join(", ")})`);
    // Notes are newest last by name: one whose name does not begin with its day would sort as
    // the newest for good, and take the memory first.
    if (!/^memory\/\d{4}-\d\d-\d\d/.test(n.file))
      out.push(
        `${n.file}: a kept note's name begins with the day it was accepted (af memory accept names it so)`,
      );
    const size = Buffer.byteLength(`## ${n.title}\n\n${n.body}`, "utf8");
    if (size > layer.layout.memoryBytes)
      out.push(
        `${n.file}: ${size} bytes, more than memory.most_bytes (${layer.layout.memoryBytes}) lets an agent have`,
      );
  }
  return out;
}

/** A layer of one rule file and no notes: what a test or a proof gives an agent. */
export function simpleLayer(rules: string): Layer {
  return {
    layout: { all: ["rules/all.md"], classes: {}, memoryBytes: 20_000 },
    rules: { "rules/all.md": rules.trim() },
    notes: [],
  };
}

/** The rules for a ticket of this class: those every agent gets, then the class's own. */
export function rulesFor(
  layer: Pick<Layer, "layout" | "rules">,
  ticketClass: string | null,
): string {
  const files = [
    ...layer.layout.all,
    ...(ticketClass ? (layer.layout.classes[ticketClass] ?? []) : []),
  ];
  return [...new Set(files)].map((f) => layer.rules[f] as string).join("\n\n");
}

/**
 * The notes for a ticket of this class, as one text: those for every class and those for this
 * one, last accepted first (by file name, which `af memory accept` begins with the time), as many as `memoryBytes` holds
 * in UTF-8. It stops at the first that does not fit, so an agent never gets a newer note left out
 * for older ones.
 */
export function memoryFor(
  layer: Pick<Layer, "layout" | "notes">,
  ticketClass: string | null,
): string {
  const mine = layer.notes
    .filter(
      (n) => n.classes.length === 0 || (ticketClass !== null && n.classes.includes(ticketClass)),
    )
    .reverse();
  const out: string[] = [];
  let used = 0;
  for (const n of mine) {
    const text = `## ${n.title}\n\n${n.body}`;
    const size = Buffer.byteLength(text, "utf8");
    if (used + size > layer.layout.memoryBytes) break;
    out.push(text);
    // The blank line that joins it to the next.
    used += size + 2;
  }
  return out.join("\n\n");
}
