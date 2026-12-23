/** What the host wrote about its deployments, and what it answers for it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitOf,
  type DeployState,
  keepState,
  parseDeployConfig,
  readRecords,
  recordFile,
  releaseAnswer,
  stateFile,
} from "../deploys";
import { keepSecret } from "../secrets";

const T0 = Date.parse("2026-12-12T10:00:00Z");
const MIN = 60_000;
const RELEASE = "1797126690-d320a2c8cc13";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-deploys-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const state = (is: Partial<DeployState> = {}): DeployState => ({
  at: new Date(T0).toISOString(),
  ...{ commit: null, waiting: null, since: null, problem: null },
  ...is,
});
const answer = async (now = T0) => {
  const res = await releaseAnswer(dir, RELEASE, now);
  return [res.status, await res.json()];
};

describe("the config", () => {
  const ok = {
    repo: "https://forge.example/Org/app",
    branch: "main",
    check: "CI / CI Gate (push)",
    token_file: "/etc/x/token",
    dir: "/var/lib/x",
  };

  test("the one in the repo is usable", async () => {
    const file = new URL("../../../../config/factory.yaml", import.meta.url);
    const { dispatcher } = Bun.YAML.parse(await Bun.file(file).text()) as {
      dispatcher: { deploy: unknown };
    };
    expect(parseDeployConfig(dispatcher.deploy).branch).toBe("main");
    expect(parseDeployConfig(ok)).toEqual({
      ...{ repo: ok.repo, branch: "main", check: ok.check },
      ...{ tokenFile: ok.token_file, dir: ok.dir },
    });
  });

  test("a key that is missing or wrong is named", () => {
    expect(() => parseDeployConfig(undefined)).toThrow("dispatcher.deploy.repo");
    for (const [key, value] of [
      // A token has no place in an address.
      ["repo", "https://me:t0ken@forge.example/Org/app"],
      ["repo", "https://forge.example/Org/app/more"],
      ["branch", "main; x"],
      ["check", " "],
      ["token_file", "token"],
      ["dir", "x y"],
      ["dir", 7],
    ] as const)
      expect(() => parseDeployConfig({ ...ok, [key]: value })).toThrow(`dispatcher.deploy.${key} `);
  });
});

describe("GET /release", () => {
  test("is fine while nothing is wrong, also when something is waited for", async () => {
    await keepState(dir, state());
    const is = { release: RELEASE, problem: null, waiting: null, commit: null };
    expect(await answer()).toEqual([200, is]);
    await keepState(dir, state({ commit: "c1", waiting: "c1 is in CI" }));
    expect(await answer()).toEqual([200, { ...is, commit: "c1", waiting: "c1 is in CI" }]);
  });

  test("a problem is a 503", async () => {
    await keepState(dir, state({ commit: "c1", problem: "c1 did not hold" }));
    const [code, body] = await answer();
    expect([code, body]).toEqual([503, expect.objectContaining({ problem: "c1 did not hold" })]);
  });

  test("so is a host on which nothing looks any more", async () => {
    expect(await answer()).toEqual([
      503,
      expect.objectContaining({ problem: "nothing has looked for a newer commit yet" }),
    ]);
    await keepState(dir, state());
    expect((await answer(T0 + 45 * MIN))[0]).toBe(200);
    const problem = "nothing has looked for a newer commit since 2026-12-12T10:00:00.000Z";
    expect(await answer(T0 + 45 * MIN + 1)).toEqual([503, expect.objectContaining({ problem })]);
    await keepState(dir, state({ at: "soon" }));
    expect((await answer())[0]).toBe(503);
  });
});

test("the state is written whole, and without a secret", async () => {
  const secret = keepSecret("deploys-secret-0123");
  await keepState(dir, state({ problem: `no ${secret}` }));
  expect(await Bun.file(stateFile(dir)).json()).toEqual(state({ problem: "no [REDACTED]" }));
  expect(readdirSync(dir)).toEqual(["now.json"]);
});

test("the records are read as they were written, and none are none", async () => {
  expect(await readRecords(dir)).toEqual([]);
  const line = (result: string) =>
    `${JSON.stringify({ at: "x", release: RELEASE, was: "", result })}\n`;
  writeFileSync(recordFile(dir), line("began"));
  appendFileSync(recordFile(dir), line("live"));
  expect((await readRecords(dir)).map((r) => r.result)).toEqual(["began", "live"]);
});

test("a release says which commit it is of", () => {
  expect(commitOf(RELEASE)).toBe("d320a2c8cc13");
  for (const other of ["", "agent-factory", "1-d320a2c", "1-gggggggggggg"])
    expect(commitOf(other)).toBe("");
});
