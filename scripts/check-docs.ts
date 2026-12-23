// Fails when the repo root, a package or another folder with rules of its own
// lacks AGENTS.md, or a CLAUDE.md that imports it (`@AGENTS.md`), so the rules
// always load for both agent families.
// Also enforces the ADR index (docs/adr/README.md): rule list in that file and
// in adrProblems below.
// --selftest builds temp trees for each failure mode and requires a violation.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function docProblems(root: string): string[] {
  const dirs = [
    root,
    ...["infra", "config", "scripts"].map((d) => join(root, d)).filter(existsSync),
  ];
  const pkgs = join(root, "packages");
  if (existsSync(pkgs)) {
    for (const d of readdirSync(pkgs, { withFileTypes: true })) {
      if (d.isDirectory()) dirs.push(join(pkgs, d.name));
    }
  }
  const problems: string[] = [];
  for (const dir of dirs) {
    const agents = join(dir, "AGENTS.md");
    const claude = join(dir, "CLAUDE.md");
    if (!existsSync(agents)) problems.push(`missing: ${agents}`);
    if (!existsSync(claude)) problems.push(`missing: ${claude}`);
    else if (!/^@AGENTS\.md\s*$/m.test(readFileSync(claude, "utf8"))) {
      problems.push(`does not import @AGENTS.md: ${claude}`);
    }
  }
  return problems;
}

const HEADINGS = ["## Question", "## Context", "## Decision", "## Consequences"];
const STATUSES = ["Locked", "Superseded"];
const ADR_FILE = /^d\d{2}b?-[a-z0-9-]+\.md$/;

/** D1 -> d01, D1b -> d01b, D10 -> d10: the prefix the ID's file must carry. */
function filePrefix(id: string): string {
  const [, n, b] = id.match(/^D(\d+)(b?)$/) as RegExpMatchArray;
  return `d${(n as string).padStart(2, "0")}${b}-`;
}

/** Lines outside ``` and ~~~ fences, so a heading quoted in a code block does not count. */
function proseLines(text: string): string[] {
  let fence = "";
  return text.split("\n").filter((l) => {
    const m = l.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      const mark = (m[1] as string)[0] as string;
      if (!fence) fence = mark;
      else if (fence === mark) fence = "";
      return false;
    }
    return !fence;
  });
}

function adrProblems(root: string): string[] {
  const dir = join(root, "docs", "adr");
  const index = join(dir, "README.md");
  if (!existsSync(index)) return [`missing ADR index: ${index}`];
  const problems: string[] = [];
  const ids = new Set<string>();
  const rowFor = new Map<string, { id: string; status: string }>();
  for (const line of proseLines(readFileSync(index, "utf8"))) {
    if (!/^\s*\|/.test(line)) {
      if (/\]\(d\d/.test(line)) problems.push(`ADR link outside a table row: ${line.trim()}`);
      continue;
    }
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
    if (cells[0] === "#" || /^[\s|:-]+$/.test(line)) continue; // header and separator
    const id = cells[0] ?? "";
    if (!/^D[1-9]\d*b?$/.test(id)) {
      problems.push(`ADR index row has a malformed ID: ${line.trim()}`);
      continue;
    }
    if (ids.has(id)) problems.push(`ADR index lists ${id} twice`);
    ids.add(id);
    const links = [...line.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1] as string);
    if (links.length === 0) {
      problems.push(`ADR index row ${id} links no ADR file`);
      continue;
    }
    for (const link of links) {
      if (!ADR_FILE.test(link))
        problems.push(`ADR index row ${id} links ${link}, not an ADR file in docs/adr`);
      else if (!existsSync(join(dir, link)))
        problems.push(`ADR index row ${id} links a missing file: ${link}`);
    }
    const own = links[0] as string;
    if (!own.startsWith(filePrefix(id)))
      problems.push(`ADR index row ${id} links ${own}; expected ${filePrefix(id)}*.md`);
    else rowFor.set(own, { id, status: (cells[2] ?? "").split(/\s/)[0] ?? "" });
  }
  if (ids.size === 0) problems.push("ADR index lists no decisions");
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "README.md") continue;
    if (!entry.isFile() || !ADR_FILE.test(entry.name)) {
      problems.push(`docs/adr/${entry.name} is not an ADR file (expected dNN[b]-slug.md)`);
      continue;
    }
    const row = rowFor.get(entry.name);
    if (!row) problems.push(`ADR file has no index row: docs/adr/${entry.name}`);
    const lines = proseLines(readFileSync(join(dir, entry.name), "utf8")).map((l) => l.trimEnd());
    if (row && !lines[0]?.startsWith(`# ${row.id}: `))
      problems.push(`docs/adr/${entry.name} must open with "# ${row.id}: <title>"`);
    for (const h of HEADINGS)
      if (!lines.includes(h)) problems.push(`docs/adr/${entry.name} lacks "${h}"`);
    const statusLines = lines.filter((l) => l.startsWith("- Status:"));
    if (statusLines.length > 1)
      problems.push(`docs/adr/${entry.name} has ${statusLines.length} Status lines`);
    const status = statusLines[0]?.match(/^- Status: (\S+)$/)?.[1];
    if (!status || !STATUSES.includes(status))
      problems.push(`docs/adr/${entry.name} needs "- Status: " ${STATUSES.join(" or ")}`);
    else if (row && row.status.toUpperCase() !== status.toUpperCase())
      problems.push(`docs/adr/${entry.name} says ${status} but its index row says ${row.status}`);
  }
  return problems;
}

const ADR_BODY = (status = "Locked", id = "D1") =>
  `# ${id}: X\n\n- Status: ${status}\n\n## Question\n\n> yes\n\n## Context\n\nc\n\n## Decision\n\nd\n\n## Consequences\n\n- e\n`;
const INDEX =
  "| # | Decision | Status |\n| --- | --- | --- |\n| D1 | [A](d01-a.md) | LOCKED 2026-12-11 |\n| D1b | [B](d01b-b.md) | LOCKED 2026-12-11 |\n";

function tree(setup: (root: string) => void): string[] {
  const root = mkdtempSync(join(tmpdir(), "check-docs-"));
  try {
    for (const d of [root, join(root, "packages", "p")]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "AGENTS.md"), "x");
      writeFileSync(join(d, "CLAUDE.md"), "@AGENTS.md\n");
    }
    const adr = join(root, "docs", "adr");
    mkdirSync(adr, { recursive: true });
    writeFileSync(join(adr, "README.md"), INDEX);
    writeFileSync(join(adr, "d01-a.md"), ADR_BODY());
    writeFileSync(join(adr, "d01b-b.md"), ADR_BODY("Locked", "D1b"));
    setup(root);
    return [...docProblems(root), ...adrProblems(root)];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function selftest(): number {
  const adr = (r: string, f: string) => join(r, "docs", "adr", f);
  const index = (r: string, text: string) => writeFileSync(adr(r, "README.md"), text);
  const body = (r: string, f: string, text: string) => writeFileSync(adr(r, f), text);
  const without = (h: string) => ADR_BODY().replace(`${h}\n`, "");
  // Each case must raise the problem its pattern names, so one guard cannot
  // stand in for another.
  const cases: [string, (r: string) => void, RegExp][] = [
    [
      "package AGENTS.md",
      (r) => rmSync(join(r, "packages", "p", "AGENTS.md")),
      /missing: .*AGENTS\.md/,
    ],
    ["root CLAUDE.md", (r) => rmSync(join(r, "CLAUDE.md")), /missing: .*CLAUDE\.md/],
    ["folder CLAUDE.md", (r) => mkdirSync(join(r, "infra")), /missing: .*infra\/CLAUDE\.md/],
    [
      "empty CLAUDE.md",
      (r) => writeFileSync(join(r, "packages", "p", "CLAUDE.md"), ""),
      /does not import/,
    ],
    [
      "backticked mention",
      (r) => writeFileSync(join(r, "CLAUDE.md"), "see `@AGENTS.md` for rules\n"),
      /does not import/,
    ],
    ["ADR index missing", (r) => rmSync(adr(r, "README.md")), /missing ADR index/],
    ["ADR index empty", (r) => index(r, "# ADRs\n"), /lists no decisions/],
    [
      "row links a missing file",
      (r) => rmSync(adr(r, "d01b-b.md")),
      /links a missing file: d01b-b\.md/,
    ],
    [
      "row with no link",
      (r) => index(r, INDEX.replace("[B](d01b-b.md)", "B")),
      /row D1b links no ADR file/,
    ],
    [
      "file with no row",
      (r) => body(r, "d02-c.md", ADR_BODY()),
      /no index row: docs\/adr\/d02-c\.md/,
    ],
    [
      "malformed row ID",
      (r) => index(r, `${INDEX}| D2a | [C](d02-c.md) | LOCKED |\n`),
      /malformed ID/,
    ],
    [
      "indented row",
      (r) => index(r, `${INDEX}  | D2a | [C](d02-c.md) | LOCKED |\n`),
      /malformed ID/,
    ],
    [
      "duplicate row",
      (r) => index(r, `${INDEX}| D1 | [A](d01-a.md) | LOCKED |\n`),
      /lists D1 twice/,
    ],
    [
      "row links another ID's file",
      (r) => index(r, INDEX.replace("[A](d01-a.md)", "[A](d01b-b.md)")),
      /expected d01-\*\.md/,
    ],
    [
      "second link missing",
      (r) => index(r, INDEX.replace("[A](d01-a.md)", "[A](d01-a.md), superseded by [Z](d99-z.md)")),
      /missing file: d99-z\.md/,
    ],
    [
      "link outside docs/adr",
      (r) => index(r, INDEX.replace("[A](d01-a.md)", "[A](d01-a.md) [y](../x.md)")),
      /not an ADR file in docs\/adr/,
    ],
    ["badly named file", (r) => body(r, "D02-c.md", ADR_BODY()), /D02-c\.md is not an ADR file/],
    ["directory in docs/adr", (r) => mkdirSync(adr(r, "d02-c.md")), /d02-c\.md is not an ADR file/],
    ...HEADINGS.map((h): [string, (r: string) => void, RegExp] => [
      `missing ${h}`,
      (r) => body(r, "d01-a.md", without(h)),
      new RegExp(`lacks "${h}"`),
    ]),
    [
      "heading only in a code block",
      (r) => body(r, "d01-a.md", `- Status: Locked\n\`\`\`\n${HEADINGS.join("\n")}\n\`\`\`\n`),
      /lacks "## Question"/,
    ],
    [
      "heading with a suffix",
      (r) => body(r, "d01-a.md", ADR_BODY().replace("## Context\n", "## Contextless\n")),
      /lacks "## Context"/,
    ],
    [
      "status with no value",
      (r) => body(r, "d01-a.md", ADR_BODY().replace("- Status: Locked", "- Status: ")),
      /needs "- Status: "/,
    ],
    [
      "leading-zero ID",
      (r) => index(r, `${INDEX}| D01 | [Z](d01-z.md) | LOCKED |\n`),
      /malformed ID/,
    ],
    [
      "heading only in a ~~~ block",
      (r) => body(r, "d01-a.md", `# D1: X\n- Status: Locked\n~~~\n${HEADINGS.join("\n")}\n~~~\n`),
      /lacks "## Question"/,
    ],
    [
      "row without a leading pipe",
      (r) => index(r, `${INDEX}D2 | [C](d02-c.md) | LOCKED\n`),
      /ADR link outside a table row/,
    ],
    [
      "two Status lines",
      (r) => body(r, "d01-a.md", `${ADR_BODY()}\n- Status: Superseded\n`),
      /has 2 Status lines/,
    ],
    [
      "status outside the list",
      (r) => {
        index(r, INDEX.replace("| D1 | [A](d01-a.md) | LOCKED", "| D1 | [A](d01-a.md) | DRAFT"));
        body(r, "d01-a.md", ADR_BODY("Draft"));
      },
      /needs "- Status: "/,
    ],
    [
      "row only inside a fence",
      (r) => {
        index(r, `${INDEX}\`\`\`\n| D2 | [C](d02-c.md) | LOCKED |\n\`\`\`\n`);
        body(r, "d02-c.md", ADR_BODY("Locked", "D2"));
      },
      /no index row: docs\/adr\/d02-c\.md/,
    ],
    [
      "heading names another ID",
      (r) => body(r, "d01-a.md", ADR_BODY().replace("# D1: X", "# D2: X")),
      /must open with "# D1: <title>"/,
    ],
    [
      "status disagrees with index",
      (r) => body(r, "d01-a.md", ADR_BODY("Superseded")),
      /says Superseded but its index row says LOCKED/,
    ],
  ];
  const clean = tree(() => {});
  const missed = cases
    .filter(([, setup, want]) => !tree(setup).some((p) => want.test(p)))
    .map(([n]) => n);
  if (clean.length !== 0 || missed.length > 0) {
    console.error("check-docs selftest FAILED:", { clean, missed });
    return 1;
  }
  console.log(`check-docs selftest ok (${cases.length} cases)`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  const problems = [...docProblems(process.cwd()), ...adrProblems(process.cwd())];
  for (const p of problems) console.error(p);
  if (problems.length > 0) return 1;
  console.log(
    "check-docs: root and every package carry AGENTS.md and a CLAUDE.md importing it; ADR index and files agree",
  );
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
