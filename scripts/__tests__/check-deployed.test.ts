/** CI asks the host whether the commit went live: here the host is a server that says what it is told. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { printed } from "../../infra/__tests__/fake-node";
import { git } from "../../packages/dispatcher/src/__tests__/forgejo";
import { main } from "../check-deployed";

let dir: string;
let host: ReturnType<typeof Bun.serve>;
/** One answer after the other; the last one stays. */
let says: (object | string)[];
let asked: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-deployed-"));
  mkdirSync(`${dir}/ci`);
  git(`${dir}/ci`, "init", "-q", "-b", "main");
  [says, asked] = [[], 0];
  host = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      const is = says[Math.min(asked++, says.length - 1)] as object | string;
      if (typeof is === "string") return new Response(is, { status: 502 });
      const status = (is as { problem?: string }).problem ? 503 : 200;
      return Response.json({ commit: null, waiting: null, problem: null, ...is }, { status });
    },
  });
});
afterEach(async () => {
  await host.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const commit = (at = `${dir}/ci`) => {
  git(at, "commit", "-q", "--allow-empty", "-m", "x");
  return git(at, "rev-parse", "HEAD");
};
const release = (sha: string) => `1-${sha.slice(0, 12)}`;
const check = (tries = 3) =>
  printed(() =>
    main({ url: `http://127.0.0.1:${host.port}/release`, cwd: `${dir}/ci`, tries, everyMs: 1 }),
  );

test("it waits until the commit is live, also while the host starts anew", async () => {
  const before = commit();
  const mine = commit();
  says = [
    { release: release(before) },
    "Bad gateway",
    { release: release(before), commit: mine, waiting: `${mine} is in CI` },
    { release: release(mine) },
  ];
  const { code, out } = await check(4);
  expect([code, out]).toEqual([0, `check-deployed: ${mine} is live in ${release(mine)}`]);
  says = [{ release: release(before) }];
  const never = await check();
  expect([never.code, never.err]).toEqual([1, expect.stringContaining(`${mine} is not live: 200`)]);
});

test("a later commit that is live has this one, also when this checkout does not know it", async () => {
  git(dir, "clone", "-q", "ci", "later");
  const mine = commit();
  git(`${dir}/later`, "pull", "-q", "origin", "main");
  const later = commit(`${dir}/later`);
  git(`${dir}/ci`, "remote", "add", "origin", `${dir}/later`);
  says = [{ release: release(later) }];
  expect(await check(1)).toMatchObject({ code: 0 });
  // And one that nobody knows does not.
  says = [{ release: "1-0123456789ab" }];
  expect(await check(1)).toMatchObject({ code: 1, err: expect.stringContaining(mine) });
});

test("a commit that did not hold fails at once, with what the host says", async () => {
  const before = commit();
  const mine = commit();
  says = [{ release: release(before), commit: mine, problem: `${mine}: it did not hold` }];
  const { code, err } = await check();
  expect([code, err, asked]).toEqual([1, expect.stringContaining("it did not hold"), 1]);
});

test("a problem with another commit does not end the wait", async () => {
  const before = commit();
  const mine = commit();
  says = [
    { release: release(before), commit: before, problem: "it did not hold" },
    { release: release(mine) },
  ];
  expect((await check()).code).toBe(0);
});

test("one that is live and whose setup failed is red", async () => {
  const mine = commit();
  const problem = `${mine.slice(0, 12)} is live, but its setup ended with an error`;
  says = [{ release: release(mine), problem }];
  const { code, err } = await check();
  expect([code, err]).toEqual([1, expect.stringContaining(`${mine} is live, and something is`)]);
});

test("a look that failed once does not end it either", async () => {
  const before = commit();
  const mine = commit();
  const problem = "the look for a newer commit failed: 502";
  says = [{ release: release(before), commit: mine, problem }, { release: release(mine) }];
  expect((await check()).code).toBe(0);
});

test("a commit that waits for a run is fine, and is said, also when a later one has it", async () => {
  const before = commit();
  const mine = commit();
  const waiting = "runs: ENG-1 is being worked on";
  says = [{ release: release(before), commit: mine, waiting }];
  const { code, out } = await check();
  expect([code, out]).toEqual([0, expect.stringContaining(`::notice::check-deployed: ${mine}`)]);
  const later = commit();
  git(`${dir}/ci`, "checkout", "-q", mine);
  says = [{ release: release(before), commit: later, waiting }];
  expect((await check()).code).toBe(0);
  // One that does not have it says nothing about it.
  says = [{ release: release(before), commit: before, waiting }];
  expect((await check()).code).toBe(1);
});

test("a host that says nothing fails", async () => {
  commit();
  await host.stop(true);
  expect(await check(2)).toMatchObject({
    code: 1,
    err: expect.stringContaining("could not be seen"),
  });
});
