import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTarget } from "../target";

/** The example target's own command, as its file has it. */
const capable = (() => {
  const file = join(import.meta.dir, "../../../../config/targets/example.yaml");
  const site = parseTarget("example", Bun.YAML.parse(readFileSync(file, "utf8"))).staging.site;
  if (!site) throw new Error("example names no staging site");
  return site.capable;
})();

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A checkout with one e2e suite and one unit test. */
const checkout = () => {
  const d = mkdtempSync(join(tmpdir(), "af-capable-"));
  dirs.push(d);
  mkdirSync(join(d, "e2e"));
  writeFileSync(join(d, "e2e/a.e2e.test.ts"), "");
  mkdirSync(join(d, "apps/api/src/__tests__"), { recursive: true });
  writeFileSync(join(d, "apps/api/src/__tests__/a.test.ts"), "");
  return d;
};
const ask = (path: string) =>
  Bun.spawnSync(["bash", "-c", capable, "-", path], { cwd: checkout() }).exitCode;

describe("the example's answer to whether a test can run against the site", () => {
  test("yes for an e2e suite", () => {
    expect(ask("e2e/a.e2e.test.ts")).toBe(0);
  });

  test("no for a test outside e2e/", () => {
    expect(ask("apps/api/src/__tests__/a.test.ts")).toBe(1);
  });

  test("not known for a suite the checkout does not have", () => {
    expect(ask("e2e/missing.e2e.test.ts")).toBe(2);
  });
});
