// Fails when any tracked text file contains an em-dash (U+2014).
// --staged checks the index content (what will be committed), not the disk.
// --selftest proves the check can fail.
import { $ } from "bun";

const EM_DASH = String.fromCharCode(0x2014);

type Finding = { path: string; line: number };
type TextFile = { path: string; content: string };

function findEmDashes(files: TextFile[]): Finding[] {
  const out: Finding[] = [];
  for (const f of files) {
    f.content.split("\n").forEach((text, i) => {
      if (text.includes(EM_DASH)) out.push({ path: f.path, line: i + 1 });
    });
  }
  return out;
}

/** Parses `git ls-files --eol -z` records; git's own detector decides text vs binary. */
function textPathsFromEol(raw: string): { text: string[]; binary: string[] } {
  const text: string[] = [];
  const binary: string[] = [];
  for (const rec of raw.split("\0").filter(Boolean)) {
    const tab = rec.indexOf("\t");
    if (tab < 0) throw new Error(`unparseable git ls-files --eol record: ${rec}`);
    const info = rec.slice(0, tab);
    const path = rec.slice(tab + 1);
    (info.startsWith("i/-text") ? binary : text).push(path);
  }
  return { text, binary };
}

async function collect(staged: boolean): Promise<{ files: TextFile[]; binary: string[] }> {
  const eol = textPathsFromEol(await $`git ls-files --eol -z`.text());
  // git calls a file -text for a lone CR or control bytes, not only NUL, so its
  // binary list is a hint: those files are read too and skipped only on a NUL.
  const text = [...eol.text, ...eol.binary];
  const binary: string[] = [];
  const wanted = staged
    ? new Set(
        (await $`git diff --cached --name-only --diff-filter=ACMRT -z`.text())
          .split("\0")
          .filter(Boolean),
      )
    : null;
  const files: TextFile[] = [];
  for (const path of text) {
    if (wanted && !wanted.has(path)) continue;
    if (staged) {
      const bytes = new Uint8Array(await $`git show :${path}`.arrayBuffer());
      if (bytes.includes(0)) binary.push(path);
      else files.push({ path, content: new TextDecoder().decode(bytes) });
      continue;
    }
    const file = Bun.file(path);
    if (!(await file.exists())) {
      console.log(`check-em-dash: skipped ${path} (deleted in working tree, not staged)`);
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0)) binary.push(path);
    else files.push({ path, content: new TextDecoder().decode(bytes) });
  }
  return { files, binary };
}

function selftest(): number {
  const planted = findEmDashes([{ path: "planted.md", content: `ok\nbad ${EM_DASH} line\n` }]);
  const clean = findEmDashes([{ path: "clean.md", content: "a - b\n" }]);
  const eol = textPathsFromEol(
    "i/lf    w/lf    attr/                 \ta.md\0i/-text w/-text attr/                 \tb.png\0",
  );
  const ok =
    planted.length === 1 &&
    planted[0]?.line === 2 &&
    clean.length === 0 &&
    eol.text.join() === "a.md" &&
    eol.binary.join() === "b.png";
  if (!ok) {
    console.error("check-em-dash selftest FAILED");
    return 1;
  }
  console.log("check-em-dash selftest ok");
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  const staged = argv.includes("--staged");
  const { files, binary } = await collect(staged);
  if (!staged && files.length === 0) {
    console.error("check-em-dash: no tracked text files found; refusing to report a pass");
    return 1;
  }
  for (const b of binary) console.log(`check-em-dash: skipped binary ${b}`);
  const findings = findEmDashes(files);
  for (const f of findings) console.error(`em-dash: ${f.path}:${f.line}`);
  if (findings.length > 0) {
    console.error(`${findings.length} em-dash(es) found. Use a hyphen, comma or colon.`);
    return 1;
  }
  console.log(`check-em-dash: 0 found in ${files.length} ${staged ? "staged" : "tracked"} files`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
