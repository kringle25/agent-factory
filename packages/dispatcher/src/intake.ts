/**
 * The intake gate (build-spec P3.3, architecture sections 3 and 8.2): whether
 * a ticket says enough for an agent to start on it, and if not, everything
 * that is missing at once.
 *
 * A ticket says it either in one fenced `agent` block (YAML) or under
 * headings, with the same names. Both are read with real parsers. What stands
 * in a field and is not plain text or a list is a gap, never skipped: the
 * agent would otherwise start on less than the ticket says.
 */
import { isAgentSetup, isInWorkspace } from "@agent-factory/qa-guard";
import { Marked, type Token, type Tokens } from "marked";
import { Lexer, parseDocument } from "yaml";
import type { Before } from "./tracker";

/** A named kind of ticket the factory takes on (D11). */
export interface TicketClass {
  name: string;
  enabled: boolean;
  workspaces: string[];
  /** How many of them one ticket may change, such as a route with its screen and their shared type. */
  atOnce: number;
  /**
   * What a ticket may change along with them, such as the docs that describe
   * them. It does not count for `atOnce`, and is no ticket of the class alone.
   */
  beside: string[];
  /** Areas of invariants (the part before the dot) its tickets may not touch. */
  excludedAreas: string[];
  /** Globs of files its tickets may not unlock. */
  excludedPaths: string[];
  /** Labels on its pull requests, such as one that asks Design to look before a merge. */
  prLabels: string[];
}

const AREA = "[a-z][a-z0-9-]*";
/** How the target's docs/invariants.md names one: `### tenancy.tenant-scope`. */
const INVARIANT = new RegExp(`^${AREA}\\.${AREA}$`);
/** One path inside the repo: no globs, no directory, nothing that climbs out. */
const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))(?!.*\/(?:\/|$))[\w@.()[\]$+/-]+$/;
/** Files inside the repo. One that can match no file would exclude nothing without a word. */
export const GLOB = /^(?!\.{0,2}\/)(?=.*[*.][^/]*$)(?:[\w@.$+*()/-]|\{[\w@.*,-]+\})+$/;
const CLASS_KEYS = [
  ...["name", "enabled", "workspaces", "workspaces_at_once", "beside"],
  ...["excluded_areas", "excluded_paths", "pr_labels"],
];
const ROOT_OR_PATH = new RegExp(`^\\.$|${PATH.source}`);

/** A label's name on the forge: words, with no space at either end. */
export const LABEL = /^[\w.:/-]+(?: [\w.:/-]+)*$/;

/** Whether a class leaves this file out: by its name, in its own workspaces and not beside them. */
export const leavesOut = (c: TicketClass, path: string): boolean =>
  !c.beside.some((w) => isInWorkspace(path, w)) &&
  c.excludedPaths.some((g) => new Bun.Glob(g).match(path));

/** Orders classes by how much they allow: fewer workspaces first, then more areas left out. */
export const narrowest = (a: TicketClass, b: TicketClass): number =>
  a.workspaces.length - b.workspaces.length || b.excludedAreas.length - a.excludedAreas.length;

/** Reads `ticket_classes` from config/targets/<name>.yaml; throws naming the bad key. */
export function parseTicketClasses(raw: unknown): TicketClass[] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new Error("ticket_classes must list at least one class");
  const classes = raw.map((r, i): TicketClass => {
    const at = `ticket_classes[${i}]`;
    const c = (r ?? {}) as Record<string, unknown>;
    const list = (key: string, ok: RegExp): string[] => {
      const v = c[key];
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && ok.test(x)))
        throw new Error(`${at}.${key} is missing or not usable`);
      return v;
    };
    const labels = (named: string[]) => {
      if (new Set(named).size < named.length) throw new Error(`${at}.pr_labels names one twice`);
      return named;
    };
    if (typeof c.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(c.name))
      throw new Error(`${at}.name is missing or not usable`);
    const unknown = Object.keys(c).find((k) => !CLASS_KEYS.includes(k));
    if (unknown) throw new Error(`${at}.${unknown} is not a key of a ticket class`);
    // Not a default: a typo must not open a class.
    if (typeof c.enabled !== "boolean") throw new Error(`${at}.enabled must be true or false`);
    const workspaces = list("workspaces", PATH);
    if (workspaces.length === 0) throw new Error(`${at}.workspaces is empty`);
    // `.` beside a class: the files at the top of the repo, such as its lockfile.
    const beside = c.beside === undefined ? [] : list("beside", ROOT_OR_PATH);
    if (new Set([...workspaces, ...beside]).size < workspaces.length + beside.length)
      throw new Error(`${at}.beside names one twice, or one of its workspaces`);
    const atOnce = c.workspaces_at_once ?? 1;
    if (
      !Number.isInteger(atOnce) ||
      (atOnce as number) < 1 ||
      (atOnce as number) > workspaces.length
    )
      throw new Error(
        `${at}.workspaces_at_once must be a whole number from 1 to the ${workspaces.length} workspaces it has`,
      );
    return {
      name: c.name,
      enabled: c.enabled,
      workspaces,
      atOnce: atOnce as number,
      beside,
      excludedAreas: list("excluded_areas", new RegExp(`^${AREA}$`)),
      excludedPaths: list("excluded_paths", GLOB),
      prLabels: c.pr_labels === undefined ? [] : labels(list("pr_labels", LABEL)),
    };
  });
  const names = classes.map((c) => c.name);
  const name = names.find((x, i) => names.indexOf(x) !== i);
  if (name) throw new Error(`ticket_classes: ${name} is there twice`);
  const enabled = classes.filter((c) => c.enabled);
  // One in another would be open under the wrong class's exclusions. The same one in two classes
  // is not: a ticket is of the narrowest class that accepts it.
  const all = [...new Set(enabled.flatMap((c) => [...c.workspaces, ...c.beside]))];
  const inner = all.find((a) => all.some((b) => a !== b && `${a}/`.startsWith(`${b}/`)));
  if (inner) throw new Error(`ticket_classes: ${inner} is open twice, as itself or in another`);
  const key = (c: TicketClass) => [...c.workspaces].sort().join("\n");
  const same = enabled.find((c, i) => enabled.some((d, j) => j < i && key(d) === key(c)));
  if (same) {
    const first = enabled.find((d) => key(d) === key(same)) as TicketClass;
    throw new Error(`ticket_classes: ${same.name} has the same workspaces as ${first.name}`);
  }
  // The narrowest class that accepts a ticket is its class: of two as narrow, no rule could tell
  // which, unless a narrower one that leaves nothing out takes every ticket of what they share.
  for (const [i, c] of enabled.entries())
    for (const d of enabled.slice(0, i)) {
      const both = c.workspaces.filter((w) => d.workspaces.includes(w));
      const most = Math.min(both.length, c.atOnce, d.atOnce);
      const smaller = enabled.some(
        (e) =>
          narrowest(e, c) < 0 &&
          both.every((w) => e.workspaces.includes(w)) &&
          e.atOnce >= most &&
          e.excludedAreas.length + e.excludedPaths.length === 0,
      );
      if (both.length > 0 && narrowest(c, d) === 0 && !smaller)
        throw new Error(
          `ticket_classes: ${c.name} and ${d.name} have as many workspaces, and both have ${both.join(", ")}`,
        );
    }
  return classes;
}

/** Where the apps and packages of a repo are, each of its folders being one. */
const PART_FOLDERS = ["apps", "packages"];

/**
 * The parts of the repo that no class has, switched on or not: each app and
 * package, and each other folder at the top. A file at the top, or one that
 * lies in apps or packages itself, is no part. A part is had by a class whose
 * workspace is it, is in it, or holds it. `whyNone` lists the parts that the
 * target says no agent works in, and those are not counted.
 */
export function unclassed(
  paths: readonly string[],
  classes: readonly TicketClass[],
  whyNone: readonly string[],
): string[] {
  const partOf = (path: string): string | null => {
    const [top, next, ...rest] = path.split("/");
    if (next === undefined) return null;
    if (!PART_FOLDERS.includes(top as string)) return top as string;
    return rest.length > 0 ? `${top}/${next}` : null;
  };
  const near = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const had = classes.flatMap((c) => c.workspaces);
  const parts = [...new Set(paths.map(partOf).filter((p): p is string => p !== null))];
  return parts.filter((p) => !whyNone.includes(p) && !had.some((w) => near(w, p)));
}

/** Linear's collapsible section: `>>> Title` opens one, a bare `>>>` closes it. */
interface Fold {
  type: "fold";
  raw: string;
  title: string;
}
const markdown = new Marked({
  gfm: true,
  extensions: [
    {
      name: "fold",
      level: "block",
      start: (src: string) => /^(?:>>>|\+\+\+)/m.exec(src)?.index,
      tokenizer(src: string): Fold | undefined {
        const m = /^(?:>>>|\+\+\+)[ \t]*([^\n]*)(?:\n|$)/.exec(src);
        return m ? { type: "fold", raw: m[0], title: m[1] as string } : undefined;
      },
    },
  ],
});

/** Comments and nothing else: text between two of them is there to be read. */
const isComment = (t: Token): boolean =>
  t.type === "html" && t.raw.replace(/<!--[\s\S]*?-->/g, "").trim() === "";

/** What a line says once the marks around all of it are off: backticks, bold, the editor's links. */
function plain(text: string): string {
  const tokens = markdown.Lexer.lexInline(text.trim());
  const visible = tokens.filter((t) => !isComment(t));
  if (visible.length < tokens.length) return plain(visible.map((t) => t.raw).join(""));
  const [only] = tokens;
  if (tokens.length === 1) {
    if (only?.type === "codespan") return only.text.trim();
    if (only?.type === "strong" || only?.type === "em") return plain(only.text);
    // The editor links `a/b.sh` to http://a/b.sh. Any other link says more than its text.
    if (only?.type === "link" && !only.title && only.href.endsWith(`//${only.text}`))
      return only.text;
  }
  return tokens
    .map((t) => (t.type === "escape" ? t.text : t.raw))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** The invariants the target's docs/invariants.md defines: each is all of a heading, up to a colon. */
export function readInvariants(document: string): Set<string> {
  const ids = new Set<string>();
  const tokens = markdown.lexer(document);
  markdown.walkTokens(tokens, (token) => {
    if (isUnclosed(token))
      throw new Error(
        "the invariants document has a code block, comment or tag that is not closed",
      );
    // `###a.b` without a space is text to Markdown and a heading to its author.
    if (token.type === "paragraph" && /^#/m.test(token.text))
      throw new Error(`the invariants document has a # that makes no heading: ${token.text}`);
    if (token.type !== "heading") return;
    const id = plain((token.text as string).split(/:(?:\s|$)/)[0] as string);
    if (INVARIANT.test(id)) {
      if (ids.has(id)) throw new Error(`the invariants document defines ${id} twice`);
      ids.add(id);
    } else if (token.depth > 1 && /\w\s*\.\s*\w/.test(id))
      throw new Error(`the invariants document has a heading that is not an id: ${token.text}`);
  });
  if (ids.size === 0) throw new Error("the invariants document defines none");
  return ids;
}

/** What an accepted ticket asks for. */
export interface TicketSpec {
  ticketClass: string;
  /** Those it may change, one or more of its class's, as the ticket names them. */
  workspaces: string[];
  acceptance: string[];
  invariants: string[];
  outOfBounds: string[];
  /** Guarded paths this ticket may change (architecture section 8). */
  unlockPaths: string[];
}

/**
 * A spec as it was kept: runs and proposals from before several workspaces had
 * one, `workspace`, and are read the same way. Intake gives every spec at least
 * one, so one with none was spoilt, and would be a change that nothing limits
 * or checks: it is refused.
 */
export function withWorkspaces<T extends object>(
  spec: T,
): Omit<T, "workspace" | "workspaces"> & { workspaces: string[] } {
  const s = spec as T & { workspaces?: unknown; workspace?: unknown };
  const { workspace, workspaces: _, ...rest } = s;
  const workspaces = s.workspaces ?? (workspace === undefined ? [] : [workspace]);
  if (
    !Array.isArray(workspaces) ||
    workspaces.length === 0 ||
    !workspaces.every((w) => typeof w === "string" && w !== "")
  )
    throw new Error(`the ticket's spec names no workspace: ${JSON.stringify(workspaces)}`);
  return { ...(rest as Omit<T, "workspace" | "workspaces">), workspaces };
}

const FIELDS = ["workspace", "acceptance", "invariants", "out_of_bounds", "unlock_paths"] as const;
type Field = (typeof FIELDS)[number];
/** What the workspace gap says when no class is open: nothing can be worked out then. */
const NO_CHOICES = "none at the moment";
/** What a missing field is, said to a person who has nothing to do about it. */
const PLAINLY: Partial<Record<Field, string>> = {
  workspace: "which part of the repo it changes",
  acceptance: "how to tell when it's done",
  invariants: "which of the repo's rules it touches",
  out_of_bounds: "what it should leave alone",
};

/** What a ticket says per field, and what is wrong with how it says it. */
class Reading {
  readonly items = new Map<Field, string[]>();
  readonly gaps: string[] = [];
  /** Fields with a gap already: calling one missing as well would be untrue. */
  readonly bad = new Set<Field>();

  wrong(field: Field, gap: string): void {
    this.bad.add(field);
    this.gaps.push(gap);
  }

  open(field: Field): string[] {
    const items = this.items.get(field) ?? [];
    this.items.set(field, items);
    return items;
  }
}

const keyOf = (name: string): string =>
  name
    .slice(0, 100) // no field's name is longer, and a ticket can have a very long line
    .toLowerCase()
    .replace(/^[^a-z]+|[^a-z]+$/g, "")
    .replace(/[\s_-]+/g, "_");

/** The field a heading or key names: "Out of bounds" and "Acceptance criteria" count. */
function fieldOf(name: string): Field | undefined {
  const key = keyOf(name);
  return key === "acceptance_criteria" ? "acceptance" : FIELDS.find((f) => key === f);
}

/** How other names for a field begin: "Out of scope", "Unlock path", "Workspace: apps/api". */
const NEAR: Record<Field, RegExp> = {
  workspace: /^workspace/,
  acceptance: /^accept(?:ance|ed)/,
  invariants: /^invariant/,
  out_of_bounds: /^out_of_(?:bound|scope|limit)/,
  unlock_paths: /^unlock(?:ed)?_(?:path|file)/,
};
const nearField = (name: string): Field | undefined =>
  FIELDS.find((f) => NEAR[f].test(keyOf(name)));

function fromBlock(text: string): Reading {
  const got = new Reading();
  // Every plain value stays the text it is: no numbers, dates or booleans.
  const doc = parseDocument(text, { schema: "failsafe" });
  const error = doc.errors[0];
  if (error) {
    got.gaps.push(`The \`agent\` block is not valid YAML: ${error.message.split("\n")[0]}`);
    return got;
  }
  // To YAML, `- as in #12, never 500` ends at the # and `- !never 500` says 500.
  // Text in quotes or a block starts with a quote or a space, never with a mark.
  const hidden = [...new Lexer().lex(text)].find((t) => /^[#!&*%]/.test(t));
  if (hidden) {
    got.gaps.push(
      `The \`agent\` block has \`${hidden}\`, which YAML does not read as text: put quotes around an item with \`#\`, \`!\`, \`&\`, \`*\` or \`%\`, and leave out comments.`,
    );
    return got;
  }
  const raw: unknown = doc.toJS();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    got.gaps.push("The `agent` block has no fields.");
    return got;
  }
  for (const [key, value] of Object.entries(raw)) {
    const field = fieldOf(key);
    if (!field)
      got.gaps.push(`The \`agent\` block has \`${key}\`, which is not one of its fields.`);
    else if (got.items.has(field))
      got.wrong(field, `The \`agent\` block has \`${field}\` twice: leave the one that counts.`);
    else {
      const items: unknown[] = Array.isArray(value) ? value : [value];
      // `- GET /x: answers 200` is a map in YAML, not the sentence it looks like.
      if (items.some((v) => typeof v === "object"))
        got.wrong(
          field,
          `\`${field}\` has an item YAML does not read as text: put quotes around it.`,
        );
      got.open(field).push(...items.filter((v) => typeof v === "string"));
    }
  }
  return got;
}

/** What a gap calls the parts of a description that are not read in a field. */
const PARTS: Record<string, string> = {
  code: "a code block",
  table: "a table",
  blockquote: "a quote",
  html: "HTML",
  fold: "a collapsible section",
};

function fromHeadings(tokens: Token[]): Reading {
  const got = new Reading();
  /** A field goes on until a heading that is not below its own, whatever stands between. */
  let field: Field | undefined;
  let level = 0;
  /** A rule or the end of a collapsible section: the field is over, only a heading may follow. */
  let ended = false;
  /** In a collapsible section, and whether the field began in it or it is another one's. */
  let inside = false;
  let folded = false;
  let aside = false;

  const begin = (title: string, depth: number): void => {
    // A field that is struck out is withdrawn, not read.
    const found = title.startsWith("~") ? undefined : fieldOf(title);
    const near = nearField(title);
    if (found) {
      field = found;
      level = depth;
      ended = false;
      aside = false;
      folded = inside;
      got.open(found);
    } else if (near) {
      field = undefined;
      got.wrong(
        near,
        `The heading \`${title}\` is not one that is read: if it means \`${near}\`, call it just that and put the rest below it.`,
      );
    } else if (aside) return;
    else if (field && depth > level)
      got.wrong(
        field,
        `\`${field}\` has a heading inside it (\`${title}\`): write it as one list without headings.`,
      );
    else field = undefined;
  };
  /** A field named where no heading is: `**Workspace**`, `Out of scope: x`, a table's cell. */
  const labels = (text: string): void => {
    for (const line of text.split("\n")) {
      const said = line.slice(0, 200).replace(/<[^<>]*>/g, " ");
      const name = said.split(/[:|]/).find((part) => part.trim()) ?? "";
      const other = /^(?:acceptance_tests?|out_of_scope|unlock_path)$/.test(keyOf(name));
      const named = other ? nearField(name) : fieldOf(name);
      if (named)
        got.wrong(
          named,
          `\`${line.trim()}\` is not a heading: write \`## ${named}\` with the text below it.`,
        );
    }
  };
  const unread = (of: Field, token: Token): void =>
    got.wrong(
      of,
      `\`${of}\` has ${PARTS[token.type] ?? `a ${token.type}`}, which is not read: write it as list items.`,
    );
  const list = (of: Field, items: Tokens.ListItem[]): void => {
    for (const item of items) {
      let text: string[] = [];
      const say = (): void => {
        got.open(of).push(text.join(" "));
        text = [];
      };
      for (const t of item.tokens) {
        if (t.type === "text" || t.type === "paragraph")
          // With an empty line between items, the checkbox is still in the text.
          text.push(item.task ? t.raw.trim().replace(/^\[[ x]\]\s/i, "") : t.raw.trim());
        else if (t.type === "list") {
          if (text.length > 0) say();
          list(of, (t as Tokens.List).items);
        } else if (t.type !== "space" && t.type !== "checkbox" && !isComment(t)) unread(of, t);
      }
      say();
    }
  };

  for (const token of tokens) {
    if (token.type === "space" || isComment(token)) continue;
    if (token.type === "heading") {
      const title = plain(token.text);
      // Text right above a --- or === is a heading to Markdown, not to its author.
      if (field && !aside && !/^\s*#/.test(token.raw) && !nearField(title))
        got.wrong(
          field,
          `\`${field}\` has a line right below \`${title}\` that makes a heading of it: put an empty line between them.`,
        );
      else begin(title, token.depth);
    } else if (token.type === "fold" && token.title) {
      inside = true;
      aside = field !== undefined;
      begin(plain(token.title.replace(/^#+/, "")), 0);
    } else if (token.type === "fold") {
      inside = false;
      aside = false;
      ended = true;
      // The whole section is over, so any heading is another one's.
      if (folded) level = Number.POSITIVE_INFINITY;
    } else if (token.type === "hr") ended = true;
    else if (!field || aside) {
      const items = token.type === "list" ? (token as Tokens.List).items : [token];
      if (token.type !== "code") for (const { raw } of items) labels(raw);
    } else if (ended) {
      got.wrong(
        field,
        `There is text after the end of \`${field}\`: put it in that list, or under a heading of its own.`,
      );
      field = undefined;
    } else if (token.type === "paragraph") {
      labels(token.text);
      got.open(field).push(token.text);
    } else if (token.type === "list") list(field, (token as Tokens.List).items);
    else unread(field, token);
  }
  return got;
}

/** HTML that Markdown reads on until its own end, also over empty lines and headings. */
const ENDS: [RegExp, RegExp][] = [
  [/^\s*<!--/, /-->/],
  [/^\s*<(?:script|pre|style|textarea)\b/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^\s*<\?/, /\?>/],
  [/^\s*<!\[CDATA\[/, /\]\]>/],
  [/^\s*<![a-z]/i, />/],
];

/** Whether a code block, comment or tag runs on to the end because nothing closes it. */
function isUnclosed(token: Token): boolean {
  if (token.type === "html")
    return token.block && ENDS.some(([from, to]) => from.test(token.raw) && !to.test(token.raw));
  if (token.type !== "code" || token.codeBlockStyle === "indented") return false;
  const mark = /^\s*(`{3,}|~{3,})/.exec(token.raw)?.[1] as string;
  const lines = token.raw.trimEnd().split("\n");
  return lines.length < 2 || !(lines.at(-1) as string).trim().startsWith(mark);
}

function readDescription(description: string): Reading {
  const tokens = markdown.lexer(description);
  const agent: string[] = [];
  let unclosed = false;
  markdown.walkTokens(tokens, (t) => {
    if (isUnclosed(t)) unclosed = true;
    if (t.type === "code" && /^agent(?:\s|$)/i.test(t.lang ?? "")) agent.push(t.text);
  });
  const only = (gap: string): Reading => {
    const got = new Reading();
    got.gaps.push(gap);
    return got;
  };
  if (unclosed)
    return only("A code block, comment or HTML tag is not closed, so the rest is not read.");
  const headed = fromHeadings(tokens);
  if (agent[0] === undefined) return headed;
  if (agent.length > 1) return only("There is more than one `agent` block: leave one.");
  const [also] = [...headed.items.keys(), ...headed.bad];
  if (also)
    return only(
      `There is an \`agent\` block and \`${also}\` outside it too: leave one of the two.`,
    );
  return fromBlock(agent[0]);
}

const NONE = /^(?:none|n\/a)\.?$/i;
/** Nothing to read in it, only a picture, put off until later, or struck out. */
const UNWRITTEN = [
  /^[^\p{L}\p{N}]*$/u,
  /^!\[[^\]]*\]\([^)]*\)$/,
  /^[^\p{L}\p{N}]*(?:tbd|to be (?:decided|defined|determined|done))(?![\p{L}\p{N}])/iu,
  /^[^\p{L}\p{N}]*(?:TODO(?![\p{L}\p{N}])|todo[^\p{L}\p{N}]*$|todo\s*(?:[:.,(]|-\s))/u,
  /^(~~?)(?:(?!\1).)+\1$/,
];

/** Each once: what several classes have is one choice. */
const quoted = (names: string[]): string => [...new Set(names)].map((n) => `\`${n}\``).join(", ");

/**
 * Judges a ticket's description: what it asks for, or every gap in it.
 * Throws when an open class excludes an area the invariants do not have: the
 * exclusion would silently not count.
 */
export function readTicket(
  description: string,
  classes: TicketClass[],
  invariants: ReadonlySet<string>,
): { spec: TicketSpec } | { gaps: string[] } {
  const open = classes.filter((c) => c.enabled);
  const areas = new Set([...invariants].map((id) => id.split(".")[0] as string));
  for (const c of open)
    for (const area of c.excludedAreas)
      if (!areas.has(area))
        throw new Error(`ticket class ${c.name} excludes ${area}, which no invariant is in`);

  let got: Reading;
  try {
    got = readDescription(description);
  } catch (e) {
    // A parser gave up, say on ten thousand quotes in each other.
    return { gaps: [`The description cannot be read: ${(e as Error).message}`] };
  }
  const { gaps } = got;
  // Nothing could be read, so no single field is missing.
  if (gaps.length > 0 && got.items.size === 0 && got.bad.size === 0) return { gaps };

  /** A field's items without `none`; with `missing`, saying nothing is a gap. */
  const take = (field: Field, missing?: string): string[] => {
    const said = (got.items.get(field) ?? []).map(plain).filter(Boolean);
    const unwritten = said.filter((x) => UNWRITTEN.some((u) => u.test(x)));
    for (const x of unwritten)
      got.wrong(
        field,
        `\`${field}\` has an item that says nothing yet (${x}): write it or remove it.`,
      );
    const some = said.filter((x) => !NONE.test(x) && !unwritten.includes(x));
    const none = said.some((x) => NONE.test(x));
    if (some.length > 0 && none)
      got.wrong(field, `\`${field}\` says both \`none\` and something else.`);
    // Only "It is done when:" announces items that are not there.
    const empty = some.every((x) => x.endsWith(":"));
    const noneCounts = none && field !== "workspace" && field !== "acceptance";
    if (missing && empty && !noneCounts && !got.bad.has(field))
      gaps.push(`\`${field}\` is missing: ${missing}.`);
    return some;
  };

  const choices = quoted(open.flatMap((c) => c.workspaces)) || NO_CHOICES;
  const workspaces = take("workspace", `name what it changes (${choices})`).map((w) =>
    w.replace(/^\.\//, "").replace(/\/$/, ""),
  );
  const has = (c: TicketClass, w: string) => c.workspaces.includes(w) || c.beside.includes(w);
  /** Those that count: what goes along beside them does not, and is no ticket alone. */
  const ownOf = (c: TicketClass) => workspaces.filter((w) => c.workspaces.includes(w)).length;
  const wordy = workspaces.find((w) => !PATH.test(w));
  const twice = workspaces.find((w, i) => workspaces.indexOf(w) !== i);
  const closed = workspaces.find((w) => !open.some((c) => has(c, w)));
  const knowing = open.filter((c) => workspaces.length > 0 && workspaces.every((w) => has(c, w)));
  const isBeside = knowing.length > 0 && knowing.every((c) => ownOf(c) === 0);
  // Of those that have them all, the narrowest that accepts the ticket: so many workspaces, the
  // areas of the rules it names and the files it unlocks. With none, the narrowest says why.
  const said = (field: Field) => (got.items.get(field) ?? []).map(plain).filter(Boolean);
  const ruled = said("invariants")
    .filter((id) => INVARIANT.test(id))
    .map((id) => id.split(".")[0] as string);
  const unlocks = said("unlock_paths").map((p) => p.replace(/^\.\//, ""));
  const holding = knowing.filter((c) => ownOf(c) > 0).toSorted(narrowest);
  const takesAll = holding.filter((c) => ownOf(c) <= c.atOnce);
  let cls =
    workspaces.length === 0
      ? undefined
      : (takesAll.find(
          (c) =>
            !ruled.some((a) => c.excludedAreas.includes(a)) &&
            !unlocks.some((p) => leavesOut(c, p)),
        ) ??
        takesAll[0] ??
        holding[0]);
  if (wordy !== undefined)
    gaps.push(`\`workspace\`: write only the name of one (${choices}), not \`${wordy}\`.`);
  else if (twice !== undefined) gaps.push(`\`workspace\`: \`${twice}\` is named twice.`);
  else if (closed !== undefined)
    gaps.push(`\`workspace\`: agents do not work in \`${closed}\` yet, only in: ${choices}.`);
  else if (isBeside)
    gaps.push(
      `\`workspace\`: ${quoted(workspaces)} goes along with one of ${quoted(knowing.flatMap((c) => c.workspaces))} and can't be a ticket on its own: also name the part it goes with.`,
    );
  else if (workspaces.length > 0 && holding.length === 0) {
    const named = workspaces.map((w) => `\`${w}\``);
    const list = `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
    gaps.push(
      `\`workspace\`: no single kind of ticket covers ${list} together, so split this ticket into one per kind.`,
    );
  } else if (cls && ownOf(cls) > cls.atOnce)
    gaps.push(
      cls.atOnce === 1
        ? `\`workspace\`: ${cls.name} tickets cover one workspace at a time, and this one names ${ownOf(cls)}, so split it.`
        : `\`workspace\`: ${cls.name} tickets cover at most ${cls.atOnce} workspaces at a time, and this one names ${ownOf(cls)}, so split it.`,
    );
  // Only a ticket whose workspaces all hold has a class.
  if (gaps.some((g) => g.startsWith("`workspace`"))) cls = undefined;

  const acceptance = take(
    "acceptance",
    "say how to tell it is done, as at least one testable line",
  );
  const touched = take(
    "invariants",
    "name each rule from `docs/invariants.md` whose code this changes, or write `none`",
  );
  // Without a usable workspace, what every open class excludes still holds.
  const excluded = (area: string) =>
    (cls ? [cls] : open).every((c) => c.excludedAreas.includes(area));
  for (const id of touched) {
    const area = id.split(".")[0] as string;
    if (!INVARIANT.test(id))
      gaps.push(`\`invariants\`: write only the ids, one per item, not \`${id}\`.`);
    else if (!invariants.has(id))
      gaps.push(`\`invariants\`: \`${id}\` is not in the repo's \`docs/invariants.md\`.`);
    else if (excluded(area))
      gaps.push(`\`invariants\`: agents do not change ${area} code yet (\`${id}\`).`);
  }
  const outOfBounds = take(
    "out_of_bounds",
    "name the files or areas it must not touch, or write `none`",
  );
  const unlockPaths = take("unlock_paths").map((p) => p.replace(/^\.\//, ""));
  for (const path of unlockPaths)
    if (!PATH.test(path))
      gaps.push(`\`unlock_paths\`: \`${path}\` is not the path of one file in the repo.`);
    // Refused at the end whatever the ticket says: better said before an agent works on it.
    else if (isAgentSetup(path))
      gaps.push(
        `\`unlock_paths\`: \`${path}\` is the agents' own setup or git's hooks, which no ticket opens.`,
      );
    else if (cls && !workspaces.some((w) => isInWorkspace(path, w)))
      gaps.push(`\`unlock_paths\`: \`${path}\` is not in ${quoted(workspaces)}.`);
    else if (cls && leavesOut(cls, path))
      gaps.push(`\`unlock_paths\`: agents do not change \`${path}\` yet.`);

  // No class and nothing to say why would be taken as a ticket that lacks nothing.
  if (!cls && gaps.length === 0) throw new Error("a ticket has no class, and no gap says why");
  if (gaps.length > 0 || !cls) return { gaps };
  const ticketClass = cls.name;
  return {
    spec: { ticketClass, workspaces, acceptance, invariants: touched, outOfBounds, unlockPaths },
  };
}

/** What the tracker's template has under each field. With a TODO left in it, a ticket is sent back. */
const TO_FILL: Record<Field, string> = {
  workspace:
    "TODO: the part of the repo that changes, such as `apps/api`, or several that one class takes together",
  acceptance:
    "- TODO: what is true when it is done and is not true now, one item each, so that a test can tell",
  invariants:
    "- TODO: the ids from the repo's `docs/invariants.md` whose code this changes, or `none`",
  out_of_bounds: "- TODO: what is near and has to stay as it is, or `none`",
  unlock_paths: "none",
};

/** The text of a new ticket in the tracker: every field that this gate reads, to be filled in. */
export const ticketTemplate = (): string => {
  const fields = FIELDS.map((f) => {
    const name = f.replaceAll("_", " ");
    return `## ${name.charAt(0).toUpperCase()}${name.slice(1)}\n\n${TO_FILL[f]}`;
  });
  return [
    "What is wrong or missing, and how you know it. If you only guess at the cause, say so.",
    ...fields,
  ].join("\n\n");
};

/** The tickets this one still waits for, always in the same order. */
export const openBefore = (before: readonly Before[]): string[] =>
  before
    .filter((b) => b.is === "open")
    .map((b) => b.key)
    .sort();

/** What lacks when a ticket comes after work that will not come. */
export const droppedBefore = (before: readonly Before[]): string[] =>
  before
    .filter((b) => b.is === "dropped")
    .map(
      ({ key }) =>
        `${key} blocks this ticket but was closed without being finished. If this ticket can be done without it, remove that link.`,
    );

/** The class of a job whose ticket does not say enough to be of one. */
export const NO_CLASS = "none";

const listed = (keys: string[]): string =>
  keys.length === 1 ? (keys[0] ?? "") : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;

/**
 * The comment beside `agent:needs-spec` on a ticket whose work was split into `parts` before, of
 * which `open` are still worked on: the work is on those, and this one is only worked as a whole
 * if a person fills in `gaps`.
 */
export function splitComment(parts: string[], open: string[], gaps: string[]): string {
  const into = `${parts.length === 1 ? "a smaller ticket" : "smaller tickets"}: ${listed(parts)}`;
  const where = open.length === parts.length ? "there" : `in ${listed(open)}`;
  return `This ticket's work was already split into ${into}. The work goes on ${where}, and the factory says here when all of it is finished. There's nothing you need to do on this ticket.

No agent works on this ticket as a whole, because it's still missing some details:

${gaps.map((g) => `- ${g}`).join("\n")}

To have it worked as one ticket anyway, fill those in and add the \`agent:ready\` label again.`;
}

/**
 * The one comment a ticket that is not ready gets beside `agent:needs-spec`.
 * `byItself`: the factory works out what lacks, and nobody has to do a thing.
 */
export function gapsComment(gaps: string[], byItself: boolean): string {
  const all = gaps.map((g) => `- ${g}`).join("\n");
  if (byItself) {
    // Nobody has to act, so what is missing is said in plain words, not as fields to fill in;
    // but only when that is all it is. Anything else, or no workspace open to work in, is a
    // person's to see as it stands.
    const plain = gaps.map((g) =>
      g.includes(NO_CHOICES) ? undefined : PLAINLY[/^`(\w+)` is missing:/.exec(g)?.[1] as Field],
    );
    const said = plain.every((p) => p !== undefined) ? `: ${plain.join("; ")}.` : `:\n\n${all}`;
    return `There's nothing you need to do. The factory has picked up this ticket. Before any work starts, an agent reads the repo to fill in what the ticket doesn't say yet${said}

After that, the work starts on its own. If something can only be decided by a person, the question will be asked here.`;
  }
  return `No agent has started on this ticket yet, because it's missing some details:

${all}

Once those are filled in, add the \`agent:ready\` label again. Put each field under a heading with the same name, or all of them in one block like the example below, but not both:

\`\`\`agent
workspace: apps/api
acceptance:
  - "GET /api/health answers 503 when the queue is down"
invariants: none
out_of_bounds: none
\`\`\``;
}
