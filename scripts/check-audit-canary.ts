#!/usr/bin/env bun
// check-audit-canary: `bun audit` prints "No vulnerabilities found" when the
// registry's advisory endpoint answers 200 with an empty body, so a mirror or
// proxy that does not serve advisories turns the audit into a silent pass.
//
// The canary runs the real `bun audit` on a fixture lockfile that pins a
// release with known advisories (lodash 4.17.20; nothing is installed) and
// fails unless bun reports them. bun itself resolves the registry, auth and
// request encoding: the fixture runs in a temp dir holding copies of the
// repo's own .npmrc and bunfig.toml, with this process's env and HOME, so the
// canary asks exactly the endpoint the real audit asks. (Re-implementing
// bun's lookup by hand missed .npmrc, global bunfig, auth and gzip.)
//
// Usage: bun scripts/check-audit-canary.ts [--selftest]
import { copyFileSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "__fixtures__", "audit-canary");
const CONFIG_FILES = [".npmrc", "bunfig.toml"];

type Audit = { code: number; output: string };

/** Problems with an audit of the fixture; empty means advisories came back. */
function canaryProblems(a: Audit): string[] {
  if (a.code === 0)
    return [
      `bun audit found nothing in lodash 4.17.20 (exit 0); the registry serves no advisories, so the audit would pass on anything:\n${a.output}`,
    ];
  if (
    !/^lodash@4\.17\.20\b/m.test(a.output) ||
    !/^\s+(low|moderate|high|critical):/m.test(a.output)
  )
    return [`bun audit failed without reporting lodash advisories (exit ${a.code}):\n${a.output}`];
  return [];
}

async function auditFixture(repo: string): Promise<Audit> {
  const dir = mkdtempSync(join(tmpdir(), "audit-canary-"));
  try {
    cpSync(FIXTURE, dir, { recursive: true });
    for (const f of CONFIG_FILES)
      if (existsSync(join(repo, f))) copyFileSync(join(repo, f), join(dir, f));
    const proc = Bun.spawn(["bun", "audit", "--audit-level=moderate"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, output: `${out}${err}`.trim() };
  } catch (e) {
    return { code: 127, output: `could not run bun audit: ${(e as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function selftest(): number {
  const real =
    "lodash@4.17.20\n  (direct dependency)\n  high: Command Injection in lodash (<4.17.21)\n";
  const cases: [string, Audit, boolean][] = [
    [
      "empty advisory answer",
      { code: 0, output: "No vulnerabilities found (checked 1 packages)" },
      false,
    ],
    ["audit error, no advisories", { code: 1, output: "error: non-JSON audit response" }, false],
    ["spawn failure", { code: 127, output: "could not run bun audit: ENOENT" }, false],
    [
      "package named but no severity",
      { code: 1, output: "lodash@4.17.20\n  (direct dependency)\n" },
      false,
    ],
    ["real advisories", { code: 1, output: real }, true],
  ];
  const bad = cases
    .filter(([, a, pass]) => (canaryProblems(a).length === 0) !== pass)
    .map(([n]) => n);
  if (bad.length) {
    console.error("check-audit-canary selftest FAILED:", bad);
    return 1;
  }
  console.log(`check-audit-canary selftest ok (${cases.length} cases)`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  const problems = canaryProblems(await auditFixture(process.cwd()));
  for (const p of problems) console.error(`audit-canary: ${p}`);
  if (problems.length) return 1;
  console.log(
    "check-audit-canary: bun audit reports the canary's advisories, so the registry serves them",
  );
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
