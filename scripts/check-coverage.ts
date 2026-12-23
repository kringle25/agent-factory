// Per-file line coverage gate over every TypeScript file that is no test: a
// new folder counts by being there. Only infra/live/ does not, because its files
// run against real workers (docs/testing.md), and knip fails on one that no
// command there uses.
// Fails closed: a source file no test loaded (absent from lcov) is 0%, a record
// with missing or invalid LF/LH is a failure, and a stale lcov is refused.
// The one exemption is mechanical: a file that transpiles to no runtime code
// (types only) cannot be loaded by any test, so it is not counted.
// --selftest exercises every failure mode against synthetic input.
import { existsSync, rmSync, statSync } from "node:fs";
import { $ } from "bun";

const FLOOR = 0.8;
const SOURCE = /\.[cm]?[jt]sx?$/;
const LIVE = "infra/live/";

type FileCoverage = { found: number; hit: number } | { invalid: string };

const isCount = (s: string | undefined): s is string => s !== undefined && /^\d+$/.test(s);

function parseLcov(text: string): Map<string, FileCoverage> {
  const out = new Map<string, FileCoverage>();
  let file: string | null = null;
  let lf: string | undefined;
  let lh: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      file = line.slice(3);
      lf = undefined;
      lh = undefined;
    } else if (line.startsWith("LF:")) lf = line.slice(3);
    else if (line.startsWith("LH:")) lh = line.slice(3);
    else if (line === "end_of_record" && file !== null) {
      if (!isCount(lf) || !isCount(lh)) {
        out.set(file, { invalid: `LF=${lf ?? "missing"} LH=${lh ?? "missing"}` });
      } else if (Number(lh) > Number(lf)) {
        out.set(file, { invalid: `LH ${lh} exceeds LF ${lf}` });
      } else {
        out.set(file, { found: Number(lf), hit: Number(lh) });
      }
      file = null;
    }
  }
  return out;
}

function isTypeOnly(source: string, path = "x.ts"): boolean {
  // The transpiler drops /* @__PURE__ */ call statements, so such a file can
  // transpile to nothing while holding real code: never exempt it.
  if (/[@#]__PURE__/.test(source)) return false;
  const loader = path.endsWith(".tsx") ? "tsx" : "ts";
  return new Bun.Transpiler({ loader }).transformSync(source).trim() === "";
}

function evaluate(
  sources: { path: string; typeOnly: boolean }[],
  lcov: Map<string, FileCoverage>,
  floor = FLOOR,
): string[] {
  const failures: string[] = [];
  for (const { path, typeOnly } of sources) {
    const cov = lcov.get(path);
    if (!cov) {
      if (!typeOnly) failures.push(`${path}: no test loads this file (0%)`);
      continue;
    }
    if ("invalid" in cov) {
      failures.push(`${path}: unparseable coverage record (${cov.invalid})`);
      continue;
    }
    const ratio = cov.found === 0 ? 1 : cov.hit / cov.found;
    if (ratio < floor) {
      failures.push(`${path}: ${(ratio * 100).toFixed(1)}% lines (floor ${floor * 100}%)`);
    }
  }
  return failures;
}

/** Names bun test discovers as test files (bun docs: test, _test, spec, _spec). */
const BUN_TEST_FILE = /(?:\.test|_test|\.spec|_spec)\.[cm]?[jt]sx?$/;
const isTestPath = (p: string): boolean =>
  /(^|\/)__(tests|fixtures)__\//.test(p) || BUN_TEST_FILE.test(p);

/** Every file git lists here: tracked or untracked, not ignored, and not deleted. */
async function listed(root: string): Promise<string[]> {
  const out = await $`git ls-files -z --cached --others --exclude-standard`.cwd(root).text();
  return [...new Set(out.split("\0"))].filter((f) => f && existsSync(`${root}/${f}`)).sort();
}

const sourceFiles = async (root = ".") =>
  (await listed(root)).filter((f) => SOURCE.test(f) && !isTestPath(f) && !f.startsWith(LIVE));

const STAMP = "coverage/inputs.json";
/** The reports a test:coverage run writes, deleted when the run is stamped. */
const REPORTS = ["coverage/lcov.info", "coverage/junit.xml"];

/** Every test file bun would discover. */
export const testFiles = async (root = "."): Promise<string[]> =>
  (await listed(root)).filter((f) => BUN_TEST_FILE.test(f));

/** Every file a test could load or read, with size and mtime. Taken before the
 * test run; any add, delete, rename or edit since then changes it. */
async function inputFingerprint(root = "."): Promise<string> {
  const rows: string[] = [];
  for (const f of await listed(root)) {
    if (f.startsWith("docs/")) continue;
    const st = statSync(`${root}/${f}`);
    rows.push(`${f}\t${st.size}\t${st.mtimeMs}`);
  }
  return rows.sort().join("\n");
}

/** What was added, deleted or edited since the run that wrote the reports: none, when they are right. */
export async function changedSince(root = "."): Promise<string[]> {
  const stamp = Bun.file(`${root}/${STAMP}`);
  if (!(await stamp.exists())) return [STAMP];
  const was = (await stamp.text()).split("\n");
  const is = (await inputFingerprint(root)).split("\n");
  const rows = [...was.filter((r) => !is.includes(r)), ...is.filter((r) => !was.includes(r))];
  return [...new Set(rows.map((row) => row.split("\t")[0] ?? ""))];
}

function selftest(): number {
  const lcov = parseLcov(
    [
      "SF:packages/a/src/ok.ts",
      "LF:10",
      "LH:9",
      "end_of_record",
      "SF:packages/a/src/low.ts",
      "LF:10",
      "LH:5",
      "end_of_record",
      "SF:packages/a/src/nan.ts",
      "LF:abc",
      "LH:1",
      "end_of_record",
      "SF:packages/a/src/nolf.ts",
      "LH:3",
      "end_of_record",
      "SF:packages/a/src/over.ts",
      "LF:2",
      "LH:5",
      "end_of_record",
    ].join("\n"),
  );
  const src = (path: string, typeOnly = false) => ({ path, typeOnly });
  const failures = evaluate(
    [
      src("packages/a/src/ok.ts"),
      src("packages/a/src/low.ts"),
      src("packages/a/src/nan.ts"),
      src("packages/a/src/nolf.ts"),
      src("packages/a/src/over.ts"),
      src("packages/a/src/untested.ts"),
      src("packages/a/src/types.ts", true),
    ],
    lcov,
  );
  const expectFail = ["low", "nan", "nolf", "over", "untested"];
  const caught = expectFail.every((n) =>
    failures.some((f) => f.startsWith(`packages/a/src/${n}.ts`)),
  );
  const typeOnlyOk =
    isTypeOnly("export type T = { a: string };\nexport interface I { b: number }\n") &&
    !isTypeOnly("export type T = string;\nexport const x = 1;\n") &&
    !isTypeOnly("export const A = () => <div />;\n", "c.tsx") &&
    isTypeOnly("export type P = { a: string };\n", "c.tsx") &&
    !isTypeOnly('/* @__PURE__ */ console.log("boot");\n');
  const testPathsOk =
    isTestPath("packages/a/src/__tests__/x.ts") &&
    isTestPath("packages/a/src/x.test.tsx") &&
    isTestPath("infra/__tests__/x.ts") &&
    isTestPath("scripts/__fixtures__/x.ts") &&
    !isTestPath("packages/a/src/x.ts");
  if (failures.length !== expectFail.length || !caught || !typeOnlyOk || !testPathsOk) {
    console.error("check-coverage selftest FAILED:", { failures, typeOnlyOk, testPathsOk });
    return 1;
  }
  console.log("check-coverage selftest ok");
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  if (argv.includes("--stamp")) {
    // Old reports go first: a run that crashes after stamping must not leave
    // a fresh stamp beside the previous run's lcov or junit.
    for (const r of REPORTS) rmSync(r, { force: true });
    await Bun.write(STAMP, await inputFingerprint());
    return 0;
  }
  const lcovFile = Bun.file("coverage/lcov.info");
  if (!(await lcovFile.exists())) {
    console.error("coverage/lcov.info missing: run `bun run test:coverage` first");
    return 1;
  }
  const changed = await changedSince();
  if (changed.length > 0) {
    console.error(
      `coverage/lcov.info does not match the current sources and tests: ${changed.slice(0, 5).join(", ")} changed since the run. Rerun \`bun run test:coverage\``,
    );
    return 1;
  }
  const paths = await sourceFiles();
  if (paths.length === 0) {
    console.error("no source files found: refusing to report a pass");
    return 1;
  }
  const sources = await Promise.all(
    paths.map(async (path) => ({ path, typeOnly: isTypeOnly(await Bun.file(path).text(), path) })),
  );
  const failures = evaluate(sources, parseLcov(await lcovFile.text()));
  for (const f of failures) console.error(f);
  if (failures.length > 0) return 1;
  const exempt = sources.filter((s) => s.typeOnly).length;
  console.log(
    `check-coverage: ${paths.length - exempt} files at or above ${FLOOR * 100}% lines (${exempt} type-only)`,
  );
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
