// The single list of static quality checks. CI's Checks job and the pre-push
// hook both run this file, and check-quality-parity.ts fails if CI runs a
// check outside it. Prints `QC failures: N` and exits N.
// Test-run gates (coverage, test registration) live in CI's test job, which
// the parity check also pins.

export const QUALITY_CHECKS: { name: string; cmd: string[] }[] = [
  { name: "lint", cmd: ["bun", "run", "lint"] },
  { name: "typecheck", cmd: ["bun", "run", "typecheck"] },
  { name: "em-dash", cmd: ["bun", "scripts/check-em-dash.ts"] },
  { name: "docs", cmd: ["bun", "scripts/check-docs.ts"] },
  { name: "reference", cmd: ["bun", "scripts/check-reference.ts"] },
  { name: "secrets", cmd: ["bun", "scripts/check-secrets.ts"] },
  { name: "secrets in branch history", cmd: ["bun", "scripts/check-secrets.ts", "--history"] },
  { name: "shell", cmd: ["bun", "scripts/check-shell.ts"] },
  { name: "benchmark", cmd: ["bun", "scripts/check-benchmark.ts"] },
  { name: "breaks fit", cmd: ["bun", "scripts/check-breaks.ts", "--fits"] },
  { name: "dead code (knip)", cmd: ["bun", "run", "knip"] },
  { name: "parity", cmd: ["bun", "scripts/check-quality-parity.ts"] },
  { name: "selftest em-dash", cmd: ["bun", "scripts/check-em-dash.ts", "--selftest"] },
  { name: "selftest docs", cmd: ["bun", "scripts/check-docs.ts", "--selftest"] },
  { name: "selftest coverage", cmd: ["bun", "scripts/check-coverage.ts", "--selftest"] },
  { name: "selftest secrets", cmd: ["bun", "scripts/check-secrets.ts", "--selftest"] },
  {
    name: "selftest tests-registered",
    cmd: ["bun", "scripts/check-tests-registered.ts", "--selftest"],
  },
  { name: "selftest shell", cmd: ["bun", "scripts/check-shell.ts", "--selftest"] },
  { name: "selftest audit-canary", cmd: ["bun", "scripts/check-audit-canary.ts", "--selftest"] },
  { name: "selftest parity", cmd: ["bun", "scripts/check-quality-parity.ts", "--selftest"] },
  { name: "selftest qa-guard", cmd: ["bun", "packages/qa-guard/src/selftest.ts"] },
  { name: "selftest deny rules", cmd: ["bun", "packages/adapters/src/selftest.ts"] },
  { name: "selftest quality-checks", cmd: ["bun", "scripts/quality-checks.ts", "--selftest"] },
];

async function runChecks(
  checks: { name: string; cmd: string[] }[],
  exec: (cmd: string[]) => Promise<number>,
): Promise<string[]> {
  const failed: string[] = [];
  for (const c of checks) {
    // A check that cannot even start (missing binary) is a failure of that
    // check, not the end of the run: the rest still run and the summary prints.
    const code = await exec(c.cmd).catch((e: unknown) => {
      console.error(`${c.name}: could not run: ${(e as Error).message}`);
      return 127;
    });
    if (code !== 0) failed.push(c.name);
  }
  return failed;
}

/** Exit code for N failures: N, capped so 256 failures can never read as 0. */
function exitCode(failures: number): number {
  return Math.min(failures, 255);
}

async function selftest(): Promise<number> {
  const codes: Record<string, number> = { a: 0, b: 3, c: 0, d: 1 };
  const list = Object.keys(codes).map((name) => ({ name, cmd: [name] }));
  list.push({ name: "e", cmd: ["e"] });
  const failed = await runChecks(list, async (cmd) => {
    if (cmd[0] === "e") throw new Error("Executable not found");
    return codes[cmd[0] as string] ?? 99;
  });
  if (failed.join() !== "b,d,e" || exitCode(300) !== 255 || exitCode(2) !== 2) {
    console.error("quality-checks selftest FAILED:", failed);
    return 1;
  }
  console.log("quality-checks selftest ok");
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return await selftest();
  const failed = await runChecks(QUALITY_CHECKS, async (cmd) => {
    console.log(`\n== ${cmd.join(" ")}`);
    return Bun.spawn(cmd, { env: process.env, stdout: "inherit", stderr: "inherit" }).exited;
  });
  for (const f of failed) console.error(`FAIL: ${f}`);
  console.log(`\nQC failures: ${failed.length}`);
  return exitCode(failed.length);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
