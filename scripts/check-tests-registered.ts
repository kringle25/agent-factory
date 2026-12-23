// Fails when a test file runs zero tests. A file that throws inside a
// describe (for example `it` imported as `test`) registers nothing while the
// run still prints a green total, and a file of only test.skip / test.todo
// runs nothing either. Every file bun would discover is checked, not only
// those under packages/. Reads coverage/junit.xml from the coverage run and
// refuses it unless the run's input stamp still matches the tree.
// --selftest feeds synthetic junit and requires each failure mode.
import { changedSince, testFiles } from "./check-coverage";

/** Top-level suite per file: name -> tests that actually ran (tests - skipped). */
function suitesByFile(xml: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of xml.matchAll(/^ {2}<testsuite ([^>]*)>/gm)) {
    const attrs = Object.fromEntries(
      [...(m[1] as string).matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]),
    );
    if (!attrs.name || !/^\d+$/.test(attrs.tests ?? "")) continue;
    const skipped = /^\d+$/.test(attrs.skipped ?? "") ? Number(attrs.skipped) : 0;
    out.set(attrs.name, Number(attrs.tests) - skipped);
  }
  return out;
}

function unregistered(files: string[], suites: Map<string, number>): string[] {
  return files.filter((f) => (suites.get(f) ?? 0) <= 0);
}

function selftest(): number {
  const suite = (f: string, tests: number, skipped?: number) =>
    `  <testsuite name="${f}" file="${f}" tests="${tests}" assertions="${tests}"${skipped === undefined ? "" : ` skipped="${skipped}"`}>`;
  const xml = [
    '<testsuites name="bun test" tests="5">',
    suite("packages/a/src/__tests__/ok.test.ts", 2),
    suite("packages/a/src/__tests__/zero.test.ts", 0),
    suite("packages/a/src/__tests__/skips.test.ts", 2, 2),
    suite("scripts/__tests__/elsewhere.test.ts", 1, 0),
    '    <testsuite name="nested describe" tests="9">',
    "</testsuites>",
  ].join("\n");
  const files = [
    "packages/a/src/__tests__/ok.test.ts",
    "packages/a/src/__tests__/zero.test.ts",
    "packages/a/src/__tests__/skips.test.ts",
    "packages/a/src/__tests__/absent.test.ts",
    "scripts/__tests__/elsewhere.test.ts",
  ];
  const bad = unregistered(files, suitesByFile(xml));
  const want = [files[1], files[2], files[3]].join();
  if (bad.join() !== want) {
    console.error("check-tests-registered selftest FAILED:", { got: bad, want });
    return 1;
  }
  console.log("check-tests-registered selftest ok");
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  const junit = Bun.file("coverage/junit.xml");
  if (!(await junit.exists())) {
    console.error("coverage/junit.xml missing: run `bun run test:coverage` first");
    return 1;
  }
  const changed = await changedSince();
  if (changed.length > 0) {
    console.error(
      `coverage/junit.xml does not match the current sources and tests: ${changed.slice(0, 5).join(", ")} changed since the run. Rerun \`bun run test:coverage\``,
    );
    return 1;
  }
  const files = await testFiles();
  if (files.length === 0) {
    console.error("no test files found: refusing to report a pass");
    return 1;
  }
  const bad = unregistered(files, suitesByFile(await junit.text()));
  for (const f of bad) console.error(`runs no tests: ${f}`);
  if (bad.length > 0) return 1;
  console.log(`check-tests-registered: all ${files.length} test files run tests`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
