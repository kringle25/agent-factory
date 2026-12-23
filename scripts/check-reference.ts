// Holds the documentation to the code (CONTRIBUTING.md, "Documentation"): what
// is in the repo and not in its document fails, and so does what a document
// still has and the repo no longer does.
//  - docs/reference/: every command, config key, job state, step, table,
//    endpoint, secret and ticket field, and what pauses new work.
//  - AGENTS.md of a folder: every file in it. The root's: every folder.
//  - docs/README.md: every document. docs/runbooks/README.md: every runbook.
//  - Every link and every path in backticks leads somewhere.
// A name counts where it is the first cell of a table's row, in backticks.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { pathToFileURL } from "node:url";

type Names = ReadonlySet<string>;

/** A list in the code that this cannot find any more: look where it went. */
class Moved extends Error {}

const read = (root: string, file: string): string => {
  if (!existsSync(join(root, file))) throw new Moved(`${file} is missing`);
  return readFileSync(join(root, file), "utf8");
};

/** Made by a tool, and no part of the repo. */
const MADE = ["node_modules", ".git", "coverage", "graphify-out"];

/** Every file below `dir`, by its path from the root. */
function files(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (MADE.includes(e.name)) continue;
    if (e.isDirectory()) out.push(...files(root, path));
    else out.push(path);
  }
  return out.sort();
}

/** A code block, which ends at a fence at least as long as the one it began with. */
const BLOCK = /^ *(`{3,}(?!`)|~{3,}(?!~))(.*)\n([\s\S]*?)^ *\1[`~]* *$/gm;
/** The text without its code blocks: an example is no statement. */
const prose = (text: string): string => text.replace(BLOCK, "");

/** The part of a document under a heading, down to the next one of its level; all of it without. */
function section(text: string, heading?: string): string {
  if (!heading) return prose(text);
  const level = heading.match(/^#+/)?.[0].length ?? 0;
  const lines = prose(text).split("\n");
  const from = lines.indexOf(heading);
  if (from < 0) throw new Moved(`there is no "${heading}"`);
  const next = lines.findIndex((l, i) => i > from && new RegExp(`^#{1,${level}} `).test(l));
  return lines.slice(from + 1, next < 0 ? undefined : next).join("\n");
}

/** What the rows of the tables in a text are about, each with its whole row. */
function rows(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const name = line.match(/^\| *`([^`]+)`/)?.[1];
    if (name) out.set(name, line);
  }
  return out;
}

/** The one match of a pattern in a file of the code. */
function found(root: string, file: string, pattern: RegExp): string {
  const text = read(root, file).match(pattern)?.[1];
  if (text === undefined) throw new Moved(`${file} has no ${pattern} any more`);
  return text;
}

const quoted = (text: string): string[] =>
  [...text.matchAll(/["']([^"']+)["']/g)].map((m) => m[1] as string);

const SRC = "packages/dispatcher/src";
const sources = (root: string) =>
  files(root, "packages").filter(
    (f) => /^packages\/[^/]+\/src\/.*\.ts$/.test(f) && !f.includes("__tests__"),
  );

/** The keys that a person names, and not the factory. */
const OWN_NAMES: [RegExp, string][] = [
  [/^(profiles|classes)\.[^.]+/, "$1.<name>"],
  [/^rules\.classes\.[^.]+/, "rules.classes.<name>"],
  [/^dispatcher\.secrets\.files\..+(\.[^.]+)$/, "dispatcher.secrets.files.<name>$1"],
  [/^workers\.run\.node_budget_mb\..+/, "workers.run.node_budget_mb.<node>"],
  [/^no_class\..+/, "no_class.<part>"],
  [/^label_paths\..+/, "label_paths.<label>"],
  [/^moved_images\..+/, "moved_images.<old>"],
  [/^past_hosts\..+/, "past_hosts.<host>"],
  [/^work\.workspace_checks\..+/, "work.workspace_checks.<workspace>"],
  [/^checks_since\..+/, "checks_since.<check>"],
];

/**
 * A file of config/ that is the operator's own, not the repo's: a target and its benchmark cases
 * other than the example's, which `af setup` writes, and a note of the factory's memory. The
 * example of each is documented; these are not, and need not be, so the operator's commit of
 * them is not refused.
 */
const isOperators = (file: string) =>
  /^config\/(?:targets|benchmark)\/(?!example\.yaml$)[^/]+\.yaml$/.test(file) ||
  /^config\/context\/memory\/(?!README\.md$|inbox\/example\.md$).+\.md$/.test(file);

/** The path of every value in a config file; the mappings in a list are one, `[]`. */
function keys(value: unknown, at = ""): string[] {
  if (Array.isArray(value) && value.some((v) => typeof v === "object"))
    return value.flatMap((v) => keys(v, `${at}[]`));
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [at];
  return Object.entries(value).flatMap(([k, v]) => keys(v, at ? `${at}.${k}` : k));
}

function configKeys(root: string, file: string): Names {
  const own = keys(Bun.YAML.parse(read(root, file)));
  return new Set(own.map((k) => OWN_NAMES.reduce((s, [from, to]) => s.replace(from, to), k)));
}

/** The tables of the state file and what each CHECK of theirs lets in. */
async function schema(root: string) {
  const store = await import(pathToFileURL(join(root, SRC, "store.ts")).href);
  const db = store.openDb(":memory:");
  try {
    const tables = db
      .query("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
      .all()
      .filter((t: { name: string }) => !t.name.startsWith("sqlite_")) as {
      name: string;
      sql: string;
    }[];
    const allowed = (table: string, column: string): Names => {
      const list = tables
        .find((t) => t.name === table)
        ?.sql.match(new RegExp(`\\(${column} IN \\(([^)]*)\\)`))?.[1];
      if (!list) throw new Moved(`the table ${table} no longer says what ${column} may be`);
      return new Set(quoted(list));
    };
    return {
      tables: new Set(tables.map((t) => t.name)),
      states: allowed("jobs", "state"),
      phases: allowed("runs", "phase"),
      statuses: allowed("events", "status"),
      steps: new Set(store.STEPS as string[]),
    };
  } finally {
    db.close();
  }
}

/** `GET /status` and the others, of every server that the dispatcher has. */
function endpoints(root: string): Names {
  const servers = sources(root).filter(
    (f) => f.startsWith(SRC) && read(root, f).includes("Bun.serve("),
  );
  const [operator, upload, webhooks] = ["operator.ts", "upload.ts", "webhooks.ts"].map(
    (f) => `${SRC}/${f}`,
  ) as [string, string, string];
  if (servers.join() !== [operator, upload, webhooks].join())
    throw new Moved(
      `the dispatcher has other servers than this check reads: ${servers.join(", ")}`,
    );
  const routes = [...read(root, operator).matchAll(/^ +"(\/[^"]+)": \[\s*"([A-Z]+)"/gm)];
  if (routes.length === 0) throw new Moved(`${operator} has no routes any more`);
  const text = read(root, webhooks);
  // What whoever watches may ask; HEAD beside GET is no other endpoint.
  const watched = [...text.matchAll(/if \(path === "(\/[^"]+)"\) return o\.watched\./g)];
  if (watched.length === 0) throw new Moved(`${webhooks} answers nothing but webhooks any more`);
  const senders = quoted(found(root, webhooks, /const SOURCES = \[([^\]]*)\]/));
  const uploads = quoted(found(root, upload, /const UPLOAD_KINDS = \[([^\]]*)\]/));
  const source = found(root, upload, /const SOURCE = "([^"]+)"/);
  const graphIn = found(root, upload, /const GRAPH_IN = "([^"]+)"/);
  return new Set([
    ...routes.map(([, path, method]) => `${method} ${path}`),
    ...watched.map(([, path]) => `GET ${path}`),
    ...senders.map((s) => `POST /webhooks/${s}`),
    ...uploads.map((k) => `PUT /runs/<run>/${k}`),
    `GET /runs/<run>/${source}`,
    `GET /runs/<run>/${graphIn}`,
  ]);
}

const isCode = (f: string) => /\.(ts|sh|service)$/.test(f) && !f.includes("__tests__");

/** Where a secret lies on the host, by its file's name. */
function secrets(root: string): Names {
  const DIR = /\/etc\/agent-factory\/secrets\/([a-z0-9][a-z0-9.-]*[a-z0-9])/g;
  const inConfig = files(root, "config")
    .filter((f) => f.endsWith(".yaml"))
    // Parsed, so that an example in a comment is none.
    .map((f) => JSON.stringify(Bun.YAML.parse(read(root, f))));
  const inCode = [...files(root, "infra"), ...sources(root)]
    .filter((f) => isCode(f) && !f.startsWith("infra/live/"))
    .map((f) => read(root, f));
  const own = [...read(root, "infra/dispatcher/setup.sh").matchAll(/^\s*own_secret (\S+)/gm)];
  return new Set([
    ...[...inConfig, ...inCode].flatMap((t) => [...t.matchAll(DIR)].map((m) => m[1] as string)),
    ...own.map((m) => m[1] as string),
  ]);
}

/** Whatever keeps new work back, by the name that `/status` shows. */
function pauses(root: string): Names {
  const follow = `${SRC}/follow.ts`;
  const out = new Set(quoted(found(root, follow, /const SOURCES = \[([^\]]*)\]/)));
  const code = [...sources(root).filter((f) => f.startsWith(SRC)), "infra/dispatcher/prove-all.ts"];
  for (const file of code) {
    const text = read(root, file);
    // The state file pauses by itself too, in one write with what it is about.
    const call =
      file === `${SRC}/store.ts`
        ? /this\.pause\(\s*([^,)]+)[,)]/g
        : /store\.pause\(\s*([^,)]+)[,)]/g;
    for (const [, name = ""] of text.matchAll(call)) {
      if (/^"[^"]*"$/.test(name)) out.add(name.slice(1, -1));
      // One of those above, or one that the runner read back out of the state.
      else if (name !== "source") {
        // Its own, or one that it imports.
        const value =
          /^\w+$/.test(name) &&
          [text, ...code.map((f) => read(root, f))]
            .map((t) => t.match(new RegExp(`const ${name} = "([^"]+)"`))?.[1])
            .find(Boolean);
        if (!value) throw new Moved(`${file} pauses for ${name}, and this cannot tell what it is`);
        out.add(value);
      }
    }
  }
  return out;
}

/** What may be set and is not today, with the code that would read it. */
const OPTIONAL: Record<string, [file: string, word: string]> = {
  "dispatcher.webhooks.tracker.secret_file": [`${SRC}/webhooks.ts`, "tracker"],
  "dispatcher.webhooks.tracker.self": [`${SRC}/webhooks.ts`, "tracker"],
  "dispatcher.webhooks.tracker.provider": [
    `${SRC}/webhooks.ts`,
    "dispatcher\\.webhooks\\.tracker\\.provider",
  ],
  "tracker-webhook.secret": [`${SRC}/webhooks.ts`, "tracker"],
  // A key's sign-in, and a Jira tracker's: the factory's own tracker is Linear's app, with none.
  "dispatcher.loop.tracker.key_file": [`${SRC}/assemble.ts`, "tracker\\.key_file"],
  "dispatcher.loop.tracker.api": [`${SRC}/assemble.ts`, "tracker\\.api"],
  "dispatcher.loop.tracker.email": [`${SRC}/assemble.ts`, "tracker\\.email"],
  "profiles.<name>.limits.max_budget_usd": [`${SRC}/profiles.ts`, "max_budget_usd"],
  "profiles.<name>.limits.call_usd": [`${SRC}/profiles.ts`, "call_usd"],
  "profiles.<name>.limits.daily_usd": [`${SRC}/profiles.ts`, "daily_usd"],
  "agents.codex.deny": ["packages/adapters/src/settings.ts", "codex"],
  "ticket_classes[].workspaces_at_once": [`${SRC}/intake.ts`, "workspaces_at_once"],
  // Only while a waiver is in; the rows stay true after it is removed.
  "benchmark.waived.by": ["scripts/check-benchmark.ts", "waived"],
  "benchmark.waived.on": ["scripts/check-benchmark.ts", "waived"],
  "benchmark.waived.until": ["scripts/check-benchmark.ts", "waived"],
  "benchmark.waived.why": ["scripts/check-benchmark.ts", "waived"],
};
const isOptional = (root: string, name: string): boolean => {
  const [file, word] = OPTIONAL[name] ?? [];
  return file !== undefined && new RegExp(`\\b${word}\\b`).test(read(root, file));
};

/** What is in one and not in the other. */
function apart(
  what: string,
  have: Names,
  said: Map<string, string>,
  where: string,
  root: string,
): string[] {
  if (have.size === 0) return [`found no ${what} in the code: this check looks in the wrong place`];
  return [
    ...[...have].filter((n) => !said.has(n)).map((n) => `${where} lacks the ${what} \`${n}\``),
    ...[...said]
      .filter(([n]) => !have.has(n) && !isOptional(root, n))
      .map(([n]) => `${where} has the ${what} \`${n}\`, which is not in the code`),
  ];
}

const REFERENCE = "docs/reference";

async function referenceProblems(root: string): Promise<string[]> {
  const db = await schema(root);
  const { scripts } = JSON.parse(read(root, "package.json")) as { scripts: object };
  const code = [...sources(root), ...files(root, "infra"), ...files(root, "scripts")]
    .filter(isCode)
    .map((f) => read(root, f));
  const yaml = files(root, "config").filter((f) => f.endsWith(".yaml") && !isOperators(f));
  const variables = code
    .flatMap((t) => [...t.matchAll(/\benv(?:\.|\[")(AF_[A-Z0-9_]+)/g)])
    .map((m) => m[1] as string);
  const all: [what: string, have: Names, doc: string, heading?: string][] = [
    [
      "command",
      new Set(Object.keys(scripts).map((s) => `bun run ${s}`)),
      "commands.md",
      "## Commands",
    ],
    ["variable", new Set(variables), "commands.md", "## Variables"],
    ...yaml.map((f): [string, Names, string, string] => [
      "key",
      configKeys(root, f),
      "configuration.md",
      // One target's file stands for all of them.
      `## ${f.startsWith("config/targets/") ? "config/targets/NAME.yaml" : f}`,
    ]),
    ["job state", db.states, "state-machine.md", "## Job states"],
    ["kind of run", db.phases, "state-machine.md", "## Kinds of run"],
    ["step", db.steps, "state-machine.md", "## Steps of a run"],
    ["event status", db.statuses, "state-machine.md", "## Events"],
    ["table", db.tables, "state-machine.md", "## The state file"],
    ["endpoint", endpoints(root), "endpoints.md"],
    ["secret", secrets(root), "secrets.md", "## On the dispatcher's host"],
    ["pause", pauses(root), "../troubleshooting.md", "## What pauses new work"],
    [
      "ticket field",
      new Set(quoted(found(root, `${SRC}/intake.ts`, /const FIELDS = \[([^\]]*)\]/))),
      "../tickets.md",
      "## Fields",
    ],
  ];
  return all.flatMap(([what, have, doc, heading]) => {
    const path = normalize(join(REFERENCE, doc));
    const where = heading ? `${path}, "${heading}",` : path;
    try {
      return apart(what, have, rows(section(read(root, path), heading)), where, root);
    } catch (e) {
      if (e instanceof Moved) return [`${path}: ${e.message}`];
      throw e;
    }
  });
}

/** Every folder with rules of its own has an AGENTS.md that names each of its files. */
function folderProblems(root: string): string[] {
  const problems: string[] = [];
  const folders = (dir: string) =>
    readdirSync(join(root, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !MADE.includes(e.name))
      .map((e) => e.name);
  const packages = folders("packages").map((p) => `packages/${p}`);
  for (const dir of [...packages, "infra", "scripts", "config"]) {
    const agents = `${dir}/AGENTS.md`;
    if (!existsSync(join(root, agents))) {
      problems.push(`${agents} is missing`);
      continue;
    }
    const text = read(root, agents);
    const there = new Set(files(root, dir).map((f) => relative(dir, f).replace(/^src\//, "")));
    for (const line of text.split("\n"))
      for (const [, name = ""] of (line.match(/^\|([^|]*)\|/)?.[1] ?? "").matchAll(/`([^`]+)`/g))
        if (/^[\w./-]+\.(ts|sh|service|timer|txt|ya?ml|json|md)$/.test(name) && !there.has(name))
          problems.push(`${agents} has \`${name}\`, which is not there`);
    for (const file of files(root, dir)) {
      if (/__tests__|__fixtures__|\/(AGENTS|CLAUDE)\.md$/.test(file) || isOperators(file)) continue;
      // Of a package, its source. An index only passes on what the others have.
      const name = relative(dir, file).replace(/^src\//, "");
      if (packages.includes(dir) && (!file.startsWith(`${dir}/src/`) || name === "index.ts"))
        continue;
      if (!text.includes(`\`${name}\``)) problems.push(`${agents} does not name \`${name}\``);
    }
  }
  const top = read(root, "AGENTS.md");
  for (const dir of [...packages, ...folders(".").filter((d) => d !== "packages")])
    if (!new RegExp(`\`${dir.replace(".", "\\.")}/?\``).test(top))
      problems.push(`AGENTS.md does not name \`${dir}\``);
  return problems;
}

/** What a heading's link is called: the forge's rule, which is GitHub's. */
const anchorOf = (heading: string): string =>
  heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");

/** The links of a text to something in the repo, also with a title or as a list at its end. */
const links = (text: string): string[] =>
  [
    ...prose(text)
      .replace(/`[^`\n]*`/g, "")
      .matchAll(/\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)|^\[[^^\]][^\]]*\]:\s*<?([^\s>]+)/gm),
  ]
    .map((m) => (m[1] ?? m[2]) as string)
    .filter((l) => !/^[a-z]+:/.test(l));

/** Records of what was planned or decided: they may name what is not there. */
const RECORDS = /^docs\/(adr\/d|build-spec\.md|audit-and-roadmap\.md)/;
/** The target's file, not one of this repo. */
const OF_THE_TARGET = "docs/invariants.md";
const PATH = /^(docs|packages|infra|scripts|config|\.forgejo|\.githooks)\/[\w./-]+$/;

/** The paths that a text names in backticks, alone or in a command, and in the commands it shows. */
function paths(text: string): Set<string> {
  const spans = [...prose(text).matchAll(/`([^`\n]+)`/g)].map((m) => m[1] as string);
  const commands = [...text.matchAll(BLOCK)]
    .filter((m) => /^(ba|z)?sh\b|^shell\b/.test(m[2] ?? ""))
    .map((m) => m[3] as string);
  const words = [...spans, ...commands].flatMap((s) => s.split(/[\s"'=]+/));
  return new Set(
    words.map((w) => w.replace(/^[(<]+|[:#].*$|[;,.)>\\]+$/g, "")).filter((w) => PATH.test(w)),
  );
}

function linkProblems(root: string): string[] {
  const problems: string[] = [];
  for (const doc of files(root, ".").filter((f) => f.endsWith(".md"))) {
    const text = read(root, doc);
    for (const link of links(text)) {
      const [path = "", anchor] = link.split("#");
      const target = path ? normalize(join(dirname(doc), path)) : doc;
      if (!existsSync(join(root, target)))
        problems.push(`${doc} links to ${link}, which is not there`);
      else if (anchor && target.endsWith(".md")) {
        const headings = [...prose(read(root, target)).matchAll(/^#+ +(.+)$/gm)];
        if (!headings.some((h) => anchorOf(h[1] as string) === anchor))
          problems.push(`${doc} links to ${link}, and there is no such heading`);
      }
    }
    if (RECORDS.test(doc)) continue;
    for (const path of paths(text))
      if (path !== OF_THE_TARGET && !existsSync(join(root, path)))
        problems.push(`${doc} names \`${path}\`, which is not there`);
  }
  return problems;
}

/**
 * Every `bun run <name>` that a document tells someone to type is a script of package.json: a
 * renamed command left in a runbook is the one that fails when it is needed.
 */
function scriptProblems(root: string): string[] {
  const scripts = new Set(Object.keys(JSON.parse(read(root, "package.json")).scripts ?? {}));
  const problems: string[] = [];
  for (const doc of files(root, ".").filter((f) => f.endsWith(".md") && !RECORDS.test(f)))
    for (const m of read(root, doc).matchAll(/\bbun run ([a-z][\w:.-]*[\w])(?![\w/])/g))
      if (!scripts.has(m[1] as string))
        problems.push(`${doc} has \`bun run ${m[1]}\`, which is no script of package.json`);
  return [...new Set(problems)];
}

function indexProblems(root: string): string[] {
  const problems: string[] = [];
  const index = "docs/README.md";
  const linked = new Set(
    links(read(root, index)).map((l) => normalize(join("docs", l.split("#")[0] ?? ""))),
  );
  // A decision is in the decisions' own index (check-docs).
  for (const doc of files(root, "docs"))
    if (doc !== index && !/^docs\/adr\/d/.test(doc) && !linked.has(doc))
      problems.push(`${index} does not link to ${doc}`);
  const runbooks = "docs/runbooks";
  const said = rows(read(root, `${runbooks}/README.md`));
  const there = new Set(files(root, runbooks).map((f) => relative(runbooks, f)));
  for (const file of there)
    if (file !== "README.md" && !said.has(file))
      problems.push(`${runbooks}/README.md lacks \`${file}\``);
  for (const [file, row] of said)
    if (!there.has(file) && !/\bnot written yet\b/i.test(row))
      problems.push(`${runbooks}/README.md has \`${file}\`, which is not there`);
  return problems;
}

export async function main(root = process.cwd()): Promise<number> {
  const problems: string[] = [];
  for (const part of [
    referenceProblems,
    folderProblems,
    linkProblems,
    scriptProblems,
    indexProblems,
  ]) {
    try {
      problems.push(...(await part(root)));
    } catch (e) {
      if (!(e instanceof Moved)) throw e;
      problems.push(e.message);
    }
  }
  for (const p of problems) console.error(p);
  if (problems.length > 0) return 1;
  console.log(
    "check-reference: the documentation has what the repo has, and every link leads somewhere",
  );
  return 0;
}

if (import.meta.main) process.exit(await main());
