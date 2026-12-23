/**
 * The benchmark's commands: on the host with plays that are made up, and from
 * the operator's machine with a host that is played. What a play is:
 * packages/dispatcher/src/__tests__/bench-play.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { bundle, parseBundle, simpleLayer } from "../../packages/context/src/index";
import type { NotPlayed } from "../../packages/dispatcher/src/bench-play";
import {
  type BenchCase,
  type Parts,
  type Play,
  type Results,
  versionOf,
} from "../../packages/dispatcher/src/benchmark";
import { PROVING } from "../../packages/dispatcher/src/proofs";
import {
  type Lease,
  MIGRATIONS,
  openDb,
  PULL_CLOSED,
  Store,
} from "../../packages/dispatcher/src/store";
import { main as check, parseWaiver } from "../../scripts/check-benchmark";
import {
  caseProblems,
  casesOf,
  proofIn,
  readBench,
  unproven,
  verdictsOf,
} from "../dispatcher/bench-config";
import { main as bench, START } from "../dispatcher/benchmark";
import { triedContext } from "../dispatcher/context";
import { addedTests, main as draft, type Outside } from "../dispatcher/draft";
import { type Acts, main as play } from "../dispatcher/play";
import { openLive } from "../dispatcher/quiet";
import { type Answer, type Call, type FakeNode, failed, fakeNode, printed } from "./fake-node";

const NAME = "subscription-1";
const SLICE = bundle(simpleLayer("- Test it.\n"), new Date());
const RULES = parseBundle(SLICE).sha256;

let node: FakeNode;
let answer: (call: Call) => Answer;
let limits: Record<string, unknown>;
const state = () => `${node.dir}/state.sqlite`;
const results = () => `${node.dir}/bench/results.json`;

const configure = async () => {
  await node.config((factory) => {
    const f = factory as unknown as {
      benchmark: Record<string, unknown>;
      dispatcher: Record<string, unknown> & { loop: Record<string, unknown> };
      workers: { template: Record<string, unknown> };
    };
    // The repo's own waiver, if one is in, is no part of these tests: each sets its own.
    delete f.benchmark.waived;
    Object.assign(
      f.benchmark,
      { dir: `${node.dir}/bench`, times: 2, at_once: 1, play_usd: 5 },
      limits,
    );
    f.dispatcher.state_file = state();
    f.dispatcher.loop.context_file = `${node.dir}/slice.md`;
    f.dispatcher.proofs = {
      ...{ file: `${node.dir}/proofs/last.json`, max_age_hours: 30 },
      ...{ wait_minutes: 1, limit_minutes: 1 },
    };
    f.workers.template.lock_file = `${node.dir}/template.lock`;
  });
  // The profile works on one class here, so that there are cases of classes that are off.
  const file = `${node.dir}/config/profiles.yaml`;
  const profiles = Bun.YAML.parse(await Bun.file(file).text()) as object;
  writeFileSync(file, JSON.stringify({ ...profiles, classes: { "small-backend-fix": [NAME] } }));
};
/** The results as they are in the repo. */
const inRepo = (kept: Results) =>
  writeFileSync(`${node.dir}/config/benchmark/results.json`, JSON.stringify(kept));
let now: Awaited<ReturnType<typeof readBench>>;
const proven = (cases: readonly BenchCase[]) => cases.map((c) => proofIn(now, c));

let cases: BenchCase[];
beforeEach(async () => {
  answer = () => ({});
  node = fakeNode((c) => answer(c));
  limits = {};
  await configure();
  writeFileSync(`${node.dir}/slice.md`, SLICE);
  openDb(state()).close();
  now = await readBench();
  ({ cases } = now);
  inRepo({ played: [], proven: proven(cases) });
});
afterEach(() => node[Symbol.dispose]());

const aPlay = (c: BenchCase, more: Partial<Play> = {}): Play => ({
  ...{ case: c.id, was: versionOf(c), at: "2026-12-13T00:00:00.000Z" },
  ...{ solved: true, runs: 1, usd: 1, minutes: 10, why: null },
  ...more,
});
const partsNow = async (rules = RULES): Promise<Parts> => ({
  ...(await readBench()).parts(NAME),
  rules,
});

describe("on the host", () => {
  let seen: string[];
  let acts: Acts;
  beforeEach(() => {
    seen = [];
    acts = {
      play: async (c, nth) => {
        const db = openDb(state());
        const paused = new Store(db).pauses().some((p) => p.source === PROVING);
        db.close();
        seen.push(`${nth} ${c.id}${paused ? "" : " WITHOUT A PAUSE"}`);
        // Two plays of one moment would be the same one.
        return aPlay(c, {
          at: new Date(Date.UTC(2026, 11, 13) + (nth % 1_000_000) * 1000).toISOString(),
        });
      },
      prove: async (c) => {
        seen.push(c.id);
        return null;
      },
    };
  });
  const runs = (argv: string[], o: { minuteMs?: number; stopping?: AbortController } = {}) =>
    printed(() => play(argv, { on: (_, use) => use(acts), everyMs: 5, ...o }));
  const kept = async () => (await Bun.file(results()).json()) as Results;
  const pauses = () => {
    const db = openDb(state());
    try {
      return new Store(db).pauses();
    } finally {
      db.close();
    }
  };

  test("each case is played in rounds, and nothing twice", async () => {
    // Not those of classes that are switched off: they are played when they are named.
    const ids = casesOf(await readBench(), NAME).map((c) => c.id);
    expect(ids.length).toBeLessThan(cases.length);
    expect((await runs(["play", NAME])).code).toBe(0);
    const numbers = () => seen.map((s) => Number(s.split(" ")[0]));
    // All after the number: one played without the pause says so there.
    const named = () => seen.map((s) => s.split(" ").slice(1).join(" "));
    expect(named()).toEqual([...ids, ...ids]);
    // One after the other, and named after when it began: no start shares a name with another.
    const first = numbers();
    expect(first).toEqual(first.map((_, i) => (first[0] as number) + i));
    expect(first[0]).toBeGreaterThan(Date.now() * 1000 - 60_000_000);
    const [its, ...others] = (await kept()).played;
    expect(others).toEqual([]);
    expect(its).toMatchObject({ profile: NAME, parts: await partsNow() });
    expect(its?.plays).toHaveLength(2 * ids.length);
    expect(pauses()).toEqual([]);

    seen = [];
    expect((await runs(["play", NAME])).code).toBe(0);
    expect(seen).toEqual([]);
    // Other rules make it another agent.
    writeFileSync(`${node.dir}/new.md`, bundle(simpleLayer("- Test it twice.\n"), new Date()));
    expect((await runs(["play", NAME, "--rules", `${node.dir}/new.md`, "--max", "1"])).code).toBe(
      0,
    );
    expect(named()).toEqual(ids.slice(0, 1));
    expect(numbers()[0]).toBeGreaterThan(first.at(-1) as number);
    expect((await kept()).played).toHaveLength(2);
  });

  test("what the repo has is not played again", async () => {
    const [first] = cases as [BenchCase];
    const plays = [aPlay(first), aPlay(first, { at: "2026-12-13T01:00:00.000Z" })];
    inRepo({ played: [{ profile: NAME, parts: await partsNow(), plays }], proven: proven(cases) });
    expect((await runs(["play", NAME, first.id])).code).toBe(0);
    expect(seen).toEqual([]);
  });

  test("it ends before a play could cost more than is left, also by plays that name no price", async () => {
    limits = { max_usd: 11 };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    let calls = 0;
    acts.play = async (c) => {
      seen.push(c.id);
      // Its agent ran, and the judging broke: it is dropped, and what it cost counts.
      return ++calls === 1
        ? { notPlayed: "what came of it could not be judged: x", usd: null, dropped: true as const }
        : aPlay(c, { usd: null });
    };
    const { code, out, err } = await runs(["play", NAME]);
    expect(code).toBe(1);
    // Each may cost 5 before it is stopped: with 1 left, none begins.
    expect(`${out}${err}`).toContain("10.00 USD are spent of 11");
    expect(seen).toHaveLength(2);
    const [result] = (await kept()).played;
    expect(result?.plays).toHaveLength(1);
    expect(result?.dropped).toEqual([
      expect.objectContaining({ case: seen[0], usd: null, why: expect.stringContaining("judged") }),
    ]);
    // Another start of the same result has nothing left: the spending is kept.
    seen = [];
    const again = await runs(["play", NAME]);
    expect(again.code).toBe(1);
    expect(`${again.out}${again.err}`).toContain("10.00 USD were spent before");
    expect(seen).toEqual([]);
  });

  test.each([
    ["another result, which other words made", { rules: "others" }, NAME],
    ["the control arm", {}, `${NAME}+plain`],
    ["a case that is gone", {}, NAME],
  ])("what was spent before counts for all: by %s", async (by, parts, profile) => {
    const b = await readBench();
    const own = casesOf(b, NAME)[0] as BenchCase;
    const of = by === "a case that is gone" ? { ...own, id: "gone" } : own;
    const most = b.limits.maxUsd - 1;
    const plays = [aPlay(of, { usd: most })];
    const result = { profile, parts: { ...(await partsNow()), ...parts }, plays };
    inRepo({ played: [result], proven: proven(cases) });
    const said = await runs(["play", NAME, "--max", "1"]);
    expect(said).toMatchObject({ code: 1 });
    expect(`${said.out}${said.err}`).toContain(`${most.toFixed(2)} USD are spent of`);
    expect(seen).toEqual([]);
  });

  test("a play whose result cannot be written ends the start, with all of it in the log", async () => {
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    // Its place is taken by a folder, so each write fails.
    mkdirSync(`${results()}.new`, { recursive: true });
    const sha = "ab".repeat(20);
    const { code, out, err } = await runs(["play", NAME, "--max", "1", "--commit", sha]);
    expect(code).toBe(1);
    expect(`${out}${err}`).toContain("could not be written, and is kept for the next write");
    expect(`${out}${err}`).toContain('"played":{"case":');
    // The log stands in for the file, so it says of which code the play is, too.
    expect(`${out}${err}`).toContain(`"commit":"${sha}"`);
    expect(`${out}${err}`).toContain("the results could not be written");
  });

  test("the control arm plays without phases and keeps its result apart, beside its profile's", async () => {
    inRepo({ played: [], proven: proven(cases) });
    const asked: boolean[] = [];
    acts.play = async (c, _nth, o) => {
      seen.push(c.id);
      asked.push(o.plain);
      return aPlay(c);
    };
    expect((await runs(["play", NAME, "--plain", "--max", "1"])).code).toBe(0);
    expect(asked).toEqual([true]);
    expect((await kept()).played.map((p) => p.profile)).toEqual([`${NAME}+plain`]);
    expect((await runs(["play", NAME, "--max", "1"])).code).toBe(0);
    expect(asked).toEqual([true, false]);
    expect((await kept()).played.map((p) => p.profile).sort()).toEqual([NAME, `${NAME}+plain`]);
  });

  test("a fault or a stop is no dropped play, whatever it cost", async () => {
    inRepo({ played: [], proven: proven(cases) });
    let calls = 0;
    acts.play = async (c) => {
      seen.push(c.id);
      if (++calls === 1) throw new Error("the store is shut");
      if (calls === 2) return { notPlayed: "it was stopped", usd: 3 };
      return aPlay(c);
    };
    expect((await runs(["play", NAME, "--max", "3"])).code).toBe(0);
    expect((await kept()).played[0]?.dropped).toBeUndefined();
    // What the stopped one cost is kept all the same, for the limit of every later start.
    // One whose cost is not known counts at a play's price, as it did for this start.
    expect((await kept()).played[0]?.wasted).toEqual([
      expect.objectContaining({ why: "the store is shut", usd: null }),
      expect.objectContaining({ why: "it was stopped", usd: 3 }),
    ]);
  });

  test("a play that went down with its process counts at a play's price, once", async () => {
    limits = { max_usd: 11 };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    const begun = () => Bun.file(`${node.dir}/bench/begun.json`).json();
    let during: unknown;
    acts.play = async (c) => {
      seen.push(c.id);
      during = await begun();
      return aPlay(c, { usd: 1 });
    };
    expect((await runs(["play", NAME, "--max", "1"])).code).toBe(0);
    expect(during).toEqual([expect.objectContaining({ case: seen[0], profile: NAME })]);
    expect(await begun()).toEqual([]);
    // As it would be there when the host went down during both.
    const [one] = during as [object];
    const two = [one, { ...one, at: "2026-12-13T02:00:00.000Z" }];
    writeFileSync(`${node.dir}/bench/begun.json`, JSON.stringify(two));
    for (const n of [1, 2]) {
      const { code, out, err } = await runs(["play", NAME]);
      expect([n, code]).toEqual([n, 1]);
      expect(`${out}${err}`).toContain("11.00 USD are spent of 11");
    }
    expect(seen).toHaveLength(1);
    expect((await kept()).played[0]?.wasted).toHaveLength(2);
    expect(await begun()).toEqual([]);
  });

  test("a play keeps the commit of the code that played it, and a commit is a whole one", async () => {
    inRepo({ played: [], proven: proven(cases) });
    const sha = "ab".repeat(20);
    expect((await runs(["play", NAME, "--max", "1", "--commit", sha])).code).toBe(0);
    expect((await kept()).played[0]?.plays[0]?.commit).toBe(sha);
    expect((await runs(["play", NAME, "--commit", "abc"])).code).toBe(2);
    expect((await runs(["play", NAME, "--commit"])).code).toBe(2);
    // Started by hand it has none, and says so.
    const byHand = await runs(["play", NAME, "--max", "1"]);
    expect(`${byHand.out}${byHand.err}`).toContain("no --commit");
  });

  test("a flag is no value of another", async () => {
    inRepo({ played: [], proven: proven(cases) });
    expect((await runs(["play", NAME, "--rules", "--plain"])).code).toBe(2);
  });

  test("one that never got as far as an agent costs nothing and is not kept", async () => {
    inRepo({ played: [], proven: proven(cases) });
    let calls = 0;
    acts.play = async (c) => {
      seen.push(c.id);
      return ++calls === 1 ? { notPlayed: "no worker came up", usd: 0 } : aPlay(c);
    };
    expect((await runs(["play", NAME, "--max", "2"])).code).toBe(0);
    expect((await kept()).played[0]?.dropped).toBeUndefined();
  });

  test("one that cannot be played is tried again, and three in a row end it", async () => {
    let bad = 2;
    const broken = async (c: BenchCase): Promise<Play | NotPlayed> => {
      seen.push(c.id);
      if (bad-- > 0) throw new Error("no worker came up");
      return aPlay(c);
    };
    acts.play = broken;
    expect((await runs(["play", NAME, "--max", "3"])).code).toBe(0);
    expect(new Set(seen).size).toBe(1);
    bad = 9;
    const { code, out, err } = await runs(["play", NAME]);
    expect([code, seen.length]).toEqual([1, 6]);
    expect(`${out}${err}`).toContain("3 in a row could not be played");
    expect(pauses()).toEqual([]);
  });

  test("a stop ends it after the play that is going on, and keeps what there is", async () => {
    const stopping = new AbortController();
    acts.play = async (c, _nth, _o, signal) => {
      stopping.abort();
      seen.push(`${signal.aborted}`);
      return aPlay(c);
    };
    const { code, out, err } = await runs(["play", NAME], { stopping });
    expect([code, seen]).toEqual([1, ["true"]]);
    expect(`${out}${err}`).toContain("it was stopped");
    expect((await kept()).played[0]?.plays).toHaveLength(1);
  });

  test("as many go together as the config says, and each result is kept", async () => {
    limits = { at_once: 3 };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    let going = 0;
    const most: number[] = [];
    const together = async <T>(is: T): Promise<T> => {
      most.push(++going);
      await Bun.sleep(20);
      going--;
      return is;
    };
    const { play: played, prove } = acts;
    acts.play = async (...a) => together(await played(...a));
    acts.prove = async (...a) => together(await prove(...a));
    // Plays no more than the profile may do at once, proofs as many as there is room for.
    expect((await readBench()).profile(NAME).concurrency).toBe(2);
    expect((await runs(["play", NAME, "--max", "3"])).code).toBe(0);
    expect(most).toEqual([1, 2, 1]);
    expect((await kept()).played[0]?.plays).toHaveLength(3);
    expect(pauses()).toEqual([]);
    most.length = 0;
    rmSync(results());
    inRepo({ played: [], proven: [] });
    expect((await runs(["prove"])).code).toBe(0);
    expect(Math.max(...most)).toBe(3);
    expect((await kept()).proven).toEqual(proven(cases).sort());
  });

  test("no more go together than the money that is left is thought to pay for", async () => {
    limits = { at_once: 3, max_usd: 9 };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    const said = await runs(["play", NAME]);
    const [a] = cases as [BenchCase];
    expect(`${said.out}${said.err}`).toContain(`plays ${a.id}; `);
  });

  test("of two that go together, one that is not played is no row of them", async () => {
    limits = { at_once: 2, max_usd: 100 };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    // The one that is not played is over first.
    acts.play = async (c, nth) => {
      seen.push(c.id);
      if (nth % 2 === 1) return { notPlayed: "no room", usd: 0 };
      await Bun.sleep(5);
      return aPlay(c, {
        at: new Date(Date.UTC(2026, 11, 13) + (nth % 1_000_000) * 1000).toISOString(),
      });
    };
    expect((await runs(["play", NAME, "--max", "8"])).code).toBe(0);
    expect(seen).toHaveLength(8);
    acts.play = async () => ({ notPlayed: "no room", usd: 0 });
    const none = await runs(["play", NAME]);
    expect(none.code).toBe(1);
    expect(`${none.out}${none.err}`).toContain("4 in a row could not be played");
  });

  test("a stop reaches all that go together, and is not said to be the cluster's", async () => {
    limits = { at_once: 2 };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    const stopping = new AbortController();
    acts.play = async (_c, _nth, _o, signal) => {
      setTimeout(() => stopping.abort(), 5);
      await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      seen.push("stopped");
      return { notPlayed: "it was stopped", usd: 0 };
    };
    const { code, out, err } = await runs(["play", NAME], { stopping });
    expect([code, seen]).toEqual([1, ["stopped", "stopped"]]);
    expect(`${out}${err}`).toContain("it was stopped; ");
    expect(`${out}${err}`).not.toContain("in a row");
  });

  test("a result that could not be written is said, and the next one is written", async () => {
    limits = { at_once: 2 };
    await configure();
    inRepo({ played: [], proven: [] });
    const blocked = `${results()}.new`;
    const [a, b] = cases as [BenchCase, BenchCase];
    acts.prove = async (c) => {
      if (c === a || c.id === a.id) mkdirSync(blocked, { recursive: true });
      else {
        await Bun.sleep(50);
        rmSync(blocked, { recursive: true });
      }
      return null;
    };
    await expect(runs(["prove", a.id, b.id])).rejects.toThrow(/EISDIR|directory/i);
    expect((await kept()).proven).toContain(proofIn(now, b));
  });

  test("it waits for the live proofs, and a stop ends that too", async () => {
    mkdirSync(`${node.dir}/proofs`);
    const { onlyOne } = await import("../dispatcher/quiet");
    const free = await onlyOne(`${node.dir}/proofs`);
    const stopping = new AbortController();
    setTimeout(() => stopping.abort(), 50);
    await expect(runs(["play", NAME], { stopping })).rejects.toThrow("live proofs");
    expect(seen).toEqual([]);
    setTimeout(free, 50);
    expect((await runs(["play", NAME, "--max", "1"])).code).toBe(0);
    expect(seen).toHaveLength(1);
  });

  test("a state file of another schema is left as it is", async () => {
    const db = openDb(state());
    db.run(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
    db.close();
    const before = await Bun.file(state()).bytes();
    await expect(runs(["play", NAME])).rejects.toThrow(
      `has schema ${MIGRATIONS.length - 1}, and this commit ${MIGRATIONS.length}`,
    );
    expect(await Bun.file(state()).bytes()).toEqual(before);
    expect(seen).toEqual([]);
    expect(() => openLive(`${node.dir}/none.sqlite`)).toThrow();
    expect(existsSync(`${node.dir}/none.sqlite`)).toBe(false);
  });

  test("only proven cases are played, and proving keeps those that are", async () => {
    inRepo({ played: [], proven: [] });
    const [first, second] = cases as [BenchCase, BenchCase];
    await expect(runs(["play", NAME])).rejects.toThrow(`not proven: ${first.id}`);
    const [, , third] = cases as [BenchCase, BenchCase, BenchCase];
    acts.prove = async (c) => {
      seen.push(c.id);
      if (c.id === first.id) throw new Error("no worker came up");
      return c.id === second.id ? "its tests pass without the fix" : null;
    };
    const { code, out, err } = await runs(["prove", first.id, second.id, third.id]);
    expect(code).toBe(1);
    // What goes wrong with one does not keep the next from being tried.
    expect(`${out}${err}`).toContain(`${first.id} could not be tried: no worker came up`);
    expect(`${out}${err}`).toContain("1 of 3 proven");
    expect(`${out}${err}`).toContain(`${second.id} IS NO USE: its tests pass without the fix`);
    expect(await kept()).toEqual({ played: [], proven: proven([third]) });
    seen = [];
    await runs(["prove"]);
    expect(seen).toEqual(cases.filter((c) => c !== third).map((c) => c.id));
  });

  test.each([
    [],
    ["play"],
    ["play", NAME, "--max", "0"],
    ["play", NAME, "--rules"],
    ["play", "--max", "1"],
    ["prove", "--max", "1"],
    ["other"],
  ])("%j %j is no use of it", async (...argv) => {
    expect(await runs(argv.filter((a) => a !== undefined))).toMatchObject({
      ...{ code: 2, err: expect.stringContaining("usage") },
    });
    expect(seen).toEqual([]);
  });

  test("what is not there is said", async () => {
    await expect(runs(["play", "nobody"])).rejects.toThrow("there is no profile nobody");
    await expect(runs(["play", NAME, "x"])).rejects.toThrow("there is no case x");
    await expect(runs(["prove", "x"])).rejects.toThrow("there is no case x");
  });
});

describe("from the operator's machine", () => {
  let repo: string;
  let commit: string;
  beforeEach(async () => {
    repo = `${node.dir}/repo`;
    const env = {
      ...process.env,
      ...{ GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com" },
      ...{ GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" },
    } as Record<string, string>;
    await $`git init -q -b main ${repo}`.quiet();
    writeFileSync(`${repo}/mine.txt`, "what is played");
    const sh = new $.Shell().cwd(repo).env(env);
    await sh`git add -A && git commit -q -m one`;
    commit = (await sh`git rev-parse HEAD`.text()).trim();
  });
  const asks = (...argv: string[]) => printed(() => bench(argv, repo));

  test("a play runs from the commit that is checked out, beside the live release", async () => {
    const [first] = cases as [BenchCase];
    const is = await asks("play", NAME, "--max", "1", "--rules", RULES, first.id);
    expect(is).toMatchObject({ code: 0 });
    expect(`${is.out}${is.err}`).toContain(commit.slice(0, 12));
    const [call] = node.calls;
    expect(call?.stdin).toContain("what is played");
    const args = call?.argv.slice(call.argv.indexOf("agent-factory-benchmark")) ?? [];
    expect(args).toEqual([
      ...["agent-factory-benchmark", "/opt/agent-factory-benchmark", "/opt/agent-factory"],
      ...["play", NAME, "--rules", triedContext(RULES), "--max", "1", first.id],
      ...["--commit", commit],
    ]);
    expect(await asks("cases", first.id)).toMatchObject({ code: 0 });
    expect(node.calls.at(-1)?.argv.slice(-2)).toEqual(["prove", first.id]);
  });

  test("the control arm is asked for as the profile is, and goes to the host with it", async () => {
    const [first] = cases as [BenchCase];
    expect(await asks("play", NAME, "--plain", "--max", "1", first.id)).toMatchObject({ code: 0 });
    const [call] = node.calls;
    const args = call?.argv.slice(call.argv.indexOf("agent-factory-benchmark")) ?? [];
    expect(args.slice(3)).toEqual([
      ...["play", NAME, "--plain", "--max", "1", first.id],
      ...["--commit", commit],
    ]);
  });

  test("what is not committed is not played", async () => {
    writeFileSync(`${repo}/more.txt`, "");
    expect(await asks("play", NAME)).toMatchObject({
      ...{ code: 1, err: expect.stringContaining("more.txt") },
    });
    expect(node.calls).toEqual([]);
  });

  test.each([
    [[]],
    [["play"]],
    [["play", NAME, "--rules", "new.md"]],
    [["play", NAME, "--max", "many"]],
    [["play", NAME, "--force"]],
    [["cases", "--all"]],
    [["fetch", "x"]],
    [["stop", "x"]],
    [["draft"]],
    [["draft", "ENG-1"]],
  ])("%j is no use of it, and asks nobody", async (argv) => {
    expect(await asks(...argv)).toMatchObject({ code: 2, err: expect.stringContaining("usage") });
    expect(node.calls).toEqual([]);
  });

  test("what is not there is said before anything is sent", async () => {
    await expect(asks("play", "nobody")).rejects.toThrow("there is no profile nobody");
    await expect(asks("play", NAME, "x")).rejects.toThrow("there is no case x");
    await expect(asks("cases", "x")).rejects.toThrow("there is no case x");
    expect(node.calls).toEqual([]);
  });

  test("the host's results come into the repo beside its own, with how good they are", async () => {
    const [first, second] = cases as [BenchCase, BenchCase];
    const parts = await partsNow();
    const mine = { profile: NAME, parts, plays: [aPlay(first)] };
    inRepo({ played: [mine], proven: proven([first]) });
    const there: Results = {
      played: [{ ...mine, plays: [aPlay(second, { solved: false, why: "its tests fail" })] }],
      proven: proven([second]),
    };
    answer = () => ({ out: JSON.stringify(there), err: "on the host the benchmark is active\n" });
    const { code, out, err } = await asks("fetch");
    expect(code).toBe(0);
    const said = `${out}${err}`;
    expect(said).toContain("the benchmark is active");
    expect(said).toContain("1 of 2, 1 at the first try");
    expect(said).toContain("went wrong 1 times: its tests fail");
    expect(said).toContain("NOT OK");
    const now = (await Bun.file(`${node.dir}/config/benchmark/results.json`).json()) as Results;
    expect(now.played[0]?.plays.map((p) => p.case).sort()).toEqual([first.id, second.id].sort());
    expect(now.proven).toHaveLength(2);
    // The same again changes nothing, and neither does a host that has none.
    const again = await asks("fetch");
    expect(`${again.out}${again.err}`).not.toContain("commit them");
    answer = () => ({});
    expect((await asks("fetch")).code).toBe(0);
    expect(await Bun.file(`${node.dir}/config/benchmark/results.json`).json()).toEqual(now);
  });

  test("the control arm's results are reported, by its profile's cases", async () => {
    const [first] = cases as [BenchCase];
    const parts = await partsNow();
    const plain = { profile: `${NAME}+plain`, parts, plays: [aPlay(first)] };
    inRepo({ played: [plain], proven: proven([first]) });
    answer = () => ({});
    const said = await asks("fetch");
    expect(`${said.out}${said.err}`).toContain(`${NAME}+plain: 100 % solved`);
  });

  test("a host that fails is said, without the script that it was sent", async () => {
    answer = () => failed("systemctl: no", 5);
    await expect(asks("stop")).rejects.toThrow("exit 5");
    node.goDown();
    const e = await asks("play", NAME).catch((e) => e as Error);
    expect((e as Error).message).toContain("No route to host");
    expect((e as Error).message).not.toContain("set -euo");
  });

  test("it is stopped, and drafts come from there", async () => {
    expect((await asks("stop")).code).toBe(0);
    expect(node.lines().at(-1)).toEndWith('systemctl stop "$1" bash agent-factory-benchmark');
    answer = () => ({ out: "- id: eng-1\n" });
    expect(await asks("draft", "12")).toMatchObject({ code: 0, out: "- id: eng-1" });
    expect(node.lines().at(-1)).toEndWith("bash /opt/agent-factory 12");
  });
});

describe("the gate", () => {
  const asked = () => printed(check);

  test("every result that is needed has to be there", async () => {
    const never = await asked();
    expect(never).toMatchObject({ code: 1, err: expect.stringContaining("was never played") });
    const plays = cases.flatMap((c) => [aPlay(c), aPlay(c, { at: "2026-12-13T01:00:00.000Z" })]);
    const parts = await partsNow();
    inRepo({ played: [{ profile: NAME, parts, plays }], proven: proven(cases) });
    expect(await asked()).toMatchObject({ code: 0, out: expect.stringContaining("100 % solved") });

    inRepo({ played: [{ profile: NAME, parts, plays: plays.slice(1) }], proven: proven(cases) });
    expect(await asked()).toMatchObject({ code: 1, err: expect.stringContaining("fewer than 2") });
    const was = { ...parts, model: "another" };
    inRepo({ played: [{ profile: NAME, parts: was, plays }], proven: proven(cases) });
    expect(await asked()).toMatchObject({ code: 1, err: expect.stringContaining("the model") });
    inRepo({ played: [{ profile: NAME, parts, plays }], proven: proven(cases).slice(1) });
    expect(await asked()).toMatchObject({
      ...{ code: 1, err: expect.stringContaining(`${cases[0]?.id}: nobody saw its checks fail`) },
    });
  });

  test("a factory with no results file passes, and says what to do; an empty file does not", async () => {
    const results = `${node.dir}/config/benchmark/results.json`;
    rmSync(results);
    const fresh = await printed(() => check("2026-12-20"));
    expect([fresh.code, fresh.err]).toEqual([0, ""]);
    expect(fresh.out).toContain("no case has been proven or played yet");
    expect(fresh.out).toContain("bun run benchmark:cases");
    // An empty file, as a merge could leave it, is held to all of it.
    inRepo({ played: [], proven: [] });
    const empty = await printed(() => check("2026-12-20"));
    expect(empty.code).toBe(1);
    expect(empty.err).toContain(`${cases[0]?.id}: nobody saw its checks fail`);
    // From its first proven case on, the others are asked for.
    inRepo({ played: [], proven: proven(cases).slice(1) });
    const one = await printed(() => check("2026-12-20"));
    expect(one.code).toBe(1);
    expect(one.err).toContain(`${cases[0]?.id}: nobody saw its checks fail`);
  });

  test("a results file that git had and that is gone is not a fresh factory", async () => {
    const at = `${node.dir}/config`;
    const git = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    await $`git init -q && git ${git} add -A && git ${git} commit -qm x`.cwd(at).quiet();
    rmSync(`${at}/benchmark/results.json`);
    const gone = await printed(() => check("2026-12-20"));
    expect(gone.code).toBe(1);
    expect(gone.err).toMatch(
      /config\/benchmark\/results\.json was committed in [0-9a-f]+ and is gone: restore it/,
    );
  });

  test("a fresh factory still fails a profile whose class has no case", async () => {
    rmSync(`${node.dir}/config/benchmark/results.json`);
    const file = `${node.dir}/config/profiles.yaml`;
    const profiles = Bun.YAML.parse(await Bun.file(file).text()) as object;
    writeFileSync(file, JSON.stringify({ ...profiles, classes: { "tests-and-docs": [NAME] } }));
    const none = await printed(() => check("2026-12-20"));
    expect(none.code).toBe(1);
    expect(none.err).toContain("no case is of a class");
  });

  test("a fresh factory still has its cases and a waiver checked", async () => {
    rmSync(`${node.dir}/config/benchmark/results.json`);
    limits = { waived: { by: "a reviewer", on: "2026-12-01", until: "2026-12-05", why: "x" } };
    await configure();
    rmSync(`${node.dir}/config/benchmark/results.json`, { force: true });
    const late = await printed(() => check("2026-12-20"));
    expect(late.code).toBe(1);
    expect(late.err).toContain("the waiver of 2026-12-01 ran out on 2026-12-05");
  });

  test("a person's word lets missing results through until its day, and not after", async () => {
    const word = {
      by: "alice",
      on: "2026-12-18",
      until: "2026-12-25",
      why: "live tickets first",
    };
    limits = { waived: word };
    await configure();
    inRepo({ played: [], proven: proven(cases) });
    const on = await printed(() => check("2026-12-25"));
    expect([on.code, on.err]).toEqual([0, ""]);
    expect(on.out).toContain("waived by alice on 2026-12-18 until 2026-12-25 (live tickets first)");
    expect(on.out).toContain("play it: bun run benchmark:play subscription-1");
    const after = await printed(() => check("2026-12-26"));
    expect(after.code).toBe(1);
    expect(after.err).toContain("play it: bun run benchmark:play");
    expect(after.err).toContain("the waiver of 2026-12-18 ran out on 2026-12-25; remove it");
    const plays = cases.flatMap((c) => [aPlay(c), aPlay(c, { at: "2026-12-13T01:00:00.000Z" })]);
    inRepo({ played: [{ profile: NAME, parts: await partsNow(), plays }], proven: proven(cases) });
    const done = await printed(() => check("2026-12-20"));
    expect(done.code).toBe(0);
    expect(done.out).toContain("nothing is missing; remove the waiver");
    const late = await printed(() => check("2026-12-26"));
    expect(late.code).toBe(1);
    expect(late.err).toContain("ran out on 2026-12-25");
  });

  test("a waiver lets through only what was not played, and never starts later than today", async () => {
    limits = { waived: { by: "alice", on: "2026-12-18", until: "2026-12-25", why: "live" } };
    await configure();
    // Played with the parts of today and never solved: a result, and below min_percent.
    const failed = cases.flatMap((c) => [
      aPlay(c, { solved: false, why: "no" }),
      aPlay(c, { solved: false, why: "no", at: "2026-12-13T01:00:00.000Z" }),
    ]);
    inRepo({
      played: [{ profile: NAME, parts: await partsNow(), plays: failed }],
      proven: proven(cases),
    });
    const low = await printed(() => check("2026-12-20"));
    expect(low.code).toBe(1);
    expect(low.err).toContain("below");
    expect(low.out).not.toContain("waived by");
    // A case nobody saw fail is no use, waiver or not.
    const plays = cases.flatMap((c) => [aPlay(c), aPlay(c, { at: "2026-12-13T01:00:00.000Z" })]);
    inRepo({
      played: [{ profile: NAME, parts: await partsNow(), plays }],
      proven: proven(cases).slice(1),
    });
    const unseen = await printed(() => check("2026-12-20"));
    expect(unseen.code).toBe(1);
    expect(unseen.err).toContain("nobody saw its checks fail");
    await expect(check("2026-12-17")).rejects.toThrow(
      "benchmark.waived.on is 2026-12-18, later than today (2026-12-17, UTC)",
    );
  });

  test("a waiver says who, when, until when and why, for two weeks at most", () => {
    const word = { by: "alice", on: "2026-12-18", until: "2026-12-25", why: "live" };
    expect(parseWaiver(undefined)).toBeNull();
    expect(parseWaiver(null)).toBeNull();
    expect(parseWaiver(word)).toEqual(word);
    expect(parseWaiver({ ...word, until: "2027-01-01" })).toEqual({ ...word, until: "2027-01-01" });
    expect(() => parseWaiver([])).toThrow("benchmark.waived must be a map");
    expect(() => parseWaiver("yes")).toThrow("benchmark.waived must be a map");
    expect(() => parseWaiver({ ...word, by: " " })).toThrow("waived.by must be who gave the word");
    expect(() => parseWaiver({ ...word, why: undefined })).toThrow("waived.why must be the reason");
    expect(() => parseWaiver({ ...word, on: "12/18" })).toThrow("waived.on must be a day");
    expect(() => parseWaiver({ ...word, until: "2026-13-40" })).toThrow(
      "waived.until must be a day",
    );
    for (const day of ["2026-02-30", "2026-04-31", "2026-12-32"])
      expect(() => parseWaiver({ ...word, on: day })).toThrow("waived.on must be a day");
    expect(() => parseWaiver({ ...word, until: "2027-01-02" })).toThrow(
      "0 to 14 days after its on",
    );
    expect(() => parseWaiver({ ...word, until: "2026-12-17" })).toThrow(
      "0 to 14 days after its on",
    );
  });

  test("a case that a ticket could not be, or whose check is no test, is no use", async () => {
    const [first] = cases as [BenchCase];
    const bad = { ...first, description: "Make it better." };
    const checks = [{ path: "apps/api/src/index.ts", name: "x" }];
    const list = { cases: [bad, { ...first, id: "other", checks }] };
    writeFileSync(`${node.dir}/config/benchmark/example.yaml`, JSON.stringify(list));
    const { code, err } = await asked();
    expect(code).toBe(1);
    expect(err).toContain("other: apps/api/src/index.ts is no test file of the target");
    expect(err).toMatch(new RegExp(`${first.id}: (?!nobody)`));
  });

  test("a profile that no class uses, and one without a case, are told apart", async () => {
    const b = await readBench();
    const mine = cases.filter((c) => (b.profiles.classes[c.class] ?? []).includes(NAME));
    expect(casesOf(b, NAME)).toEqual(mine);
    expect(mine.length).toBeGreaterThan(0);
    expect(casesOf({ ...b, profiles: { ...b.profiles, classes: {} } }, NAME)).toEqual([]);
  });

  test("one more account of the same kind needs no plays of its own, and another agent does", async () => {
    const b = await readBench();
    const one = b.profile(NAME);
    const asked = (second: typeof one) => {
      const classes = Object.entries(b.profiles.classes).map(([c, of]) => [c, [...of, "second"]]);
      const all: Record<string, typeof one> = { ...b.profiles.profiles, second };
      const profile = (id: string) => all[id] as typeof one;
      const limits = (id: string) => JSON.stringify([profile(id).call, profile(id).minutes]);
      const parts = (id: string) => ({ ...b.parts(NAME), model: limits(id) });
      const plays = casesOf(b, NAME).flatMap((c) =>
        Array.from({ length: b.limits.times }, () => aPlay(c)),
      );
      const played = [{ profile: NAME, parts: { ...parts(NAME), rules: RULES }, plays }];
      const profiles = { profiles: all, classes: Object.fromEntries(classes) };
      const both = verdictsOf(
        { ...b, profiles, profile, parts, kept: { ...b.kept, played } },
        null,
      );
      expect(both).toHaveLength(2);
      return both;
    };
    const [first, second] = asked({ ...one, secretFile: "/etc/x/second", concurrency: 5 });
    expect(first?.ok).toBe(true);
    expect(second).toEqual({
      ok: true,
      said: `second is another account of ${first?.said}`,
    });
    for (const other of [
      { ...one, call: { ...one.call, model: "another" } },
      { ...one, reviewModel: "another" },
      { ...one, minutes: one.minutes + 1 },
    ])
      expect(asked(other)[1]).toMatchObject({
        ok: false,
        said: expect.stringContaining("second: was never played"),
      });
  });

  test("a case of a class that is switched off is played when it is named, and only then", async () => {
    const b = await readBench();
    // So that its class can be switched on once the result is accepted.
    expect(b.target.classes.every((c) => c.enabled)).toBe(true);
    const closed = { ...(cases[0] as BenchCase), id: "closed", class: "screens" };
    const more = { ...b, cases: [...b.cases, closed] };
    expect(casesOf(more, NAME).map((c) => c.id)).not.toContain("closed");
    expect(casesOf(more, NAME, ["closed"]).map((c) => c.id)).toEqual(["closed"]);
    expect(() => casesOf(more, NAME, ["none"])).toThrow("there is no case none");
  });

  test("a proof is of the target's checks too, and of what they run with: with others it is asked for again", async () => {
    const b = await readBench();
    expect(unproven(b)).toEqual([]);
    const { work } = b.target;
    const with_ = (more: Partial<typeof work>) => ({
      ...b,
      target: { ...b.target, work: { ...work, ...more } },
    });
    const others = [
      with_({ checks: [...work.checks, "bun new.ts"] }),
      with_({ workspaceChecks: { ...work.workspaceChecks, docs: ["bun new.ts"] } }),
      with_({ setup: "bun install" }),
      with_({ evidence: { ...work.evidence, minutes: work.evidence.minutes + 1 } }),
      // Another host given, and another check's commit: either changes what a case is held to.
      {
        ...b,
        target: { ...b.target, past: { ...b.target.past, hosts: { "x.example": "192.0.2.1" } } },
      },
      { ...b, checksSince: { ...b.checksSince, "bun new.ts": "a".repeat(40) } },
      // The hooks run with the fix, and the classes say which workspaces' checks it got past.
      {
        ...b,
        target: { ...b.target, hooks: { ...b.target.hooks, more: 1 } as typeof b.target.hooks },
      },
      {
        ...b,
        target: {
          ...b.target,
          classes: b.target.classes.map((c, i) => (i === 0 ? { ...c, beside: [] } : c)),
        },
      },
    ];
    for (const other of others) expect(unproven(other)).toEqual(b.cases);
  });

  test("a case says the class that its ticket really gets", async () => {
    const b = await readBench();
    const wrong = { ...(cases[0] as BenchCase), class: "screens" };
    const said = caseProblems({
      ...b,
      cases: [wrong],
      kept: { played: [], proven: proven([wrong]) },
    });
    expect(said).toEqual([
      `${wrong.id}: its ticket is one of the class small-backend-fix, and it says screens`,
    ]);
  });
});

describe("a draft", () => {
  let mirror: string;
  let fix: string;
  let base: string;
  beforeEach(async () => {
    mirror = `${node.dir}/mirror`;
    const env = {
      ...process.env,
      ...{ GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com" },
      ...{ GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" },
    } as Record<string, string>;
    const sh = new $.Shell();
    await sh`git init -q -b main ${mirror}`.quiet();
    sh.cwd(mirror).env(env);
    const commit = async (tests: string) => {
      mkdirSync(`${mirror}/apps/api/src/__tests__`, { recursive: true });
      writeFileSync(`${mirror}/apps/api/src/__tests__/a.test.ts`, tests);
      writeFileSync(`${mirror}/apps/api/src/a.ts`, `// ${tests.length}\n`);
      await sh`git add -A && git commit -q -m c`;
      return (await sh`git rev-parse HEAD`.text()).trim();
    };
    base = await commit('test("was there", () => {});\n');
    fix = await commit('test("was there", () => {});\ntest("a is right", () => {});\n');
  });
  const outside = (more: Partial<Outside> = {}) => ({
    ...{
      pull: async () => ({ mergeCommit: fix }) as never,
      ticket: async () => ({ title: "A is wrong", description: "It has to be right." }) as never,
      mirror: async () => `${mirror}/.git`,
    },
    ...more,
  });
  /** A ticket of the factory whose pull request 12 has ended. */
  const ended = (how: "done" | "closed") => {
    const db = openDb(state());
    const store = new Store(db);
    store.enqueue({ ticket: "ENG-1", target: "example", class: "small-backend-fix" });
    const lease = store.claim({ owner: "t", leaseMs: 60_000, limit: 1 }) as Lease;
    store.startRun(lease, "r-1", "p1");
    store.opened(lease, 12);
    store.release(lease, { state: "full_ci", run: { result: "done" } });
    if (how === "closed") store.move(lease.job.id, "full_ci", "closed", PULL_CLOSED);
    else {
      store.move(lease.job.id, "full_ci", "in_review");
      store.move(lease.job.id, "in_review", "done");
    }
    db.close();
  };
  const drafts = (n: string, more: Partial<Outside> = {}) =>
    printed(() => draft([n], async () => outside(more)));

  test("has the ticket, the commit before the fix and the tests that came with it", async () => {
    ended("done");
    const { code, out } = await drafts("12");
    expect(code).toBe(0);
    expect(Bun.YAML.parse(out)).toEqual([
      {
        ...{ id: "eng-1", class: "small-backend-fix", base, fix, from: "ENG-1" },
        ...{ title: "A is wrong", description: "It has to be right." },
        checks: [{ path: "apps/api/src/__tests__/a.test.ts", name: "a is right" }],
      },
    ]);
  });

  test("needs a pull request of the factory that was merged", async () => {
    await expect(drafts("12")).rejects.toThrow("no pull request 12 of the factory has ended");
    ended("closed");
    await expect(drafts("12")).rejects.toThrow("closed without a merge");
    expect((await drafts("ENG-1")).code).toBe(2);
  });

  test("asks the forge that the config names, with the factory's own key", async () => {
    ended("done");
    const asked: string[] = [];
    const forge = Bun.serve({
      ...{ port: 0, hostname: "127.0.0.1" },
      fetch: (r) => {
        asked.push(`${r.headers.get("authorization")} ${new URL(r.url).pathname}`);
        return new Response("no", { status: 500 });
      },
    });
    for (const key of ["forge", "tracker"])
      writeFileSync(`${node.dir}/${key}.key`, `key-of-${key}`);
    process.env.AF_FORGE_TOKEN_FILE = `${node.dir}/forge.key`;
    try {
      const file = `${node.dir}/config/factory.yaml`;
      const factory = JSON.parse(await Bun.file(file).text());
      factory.forge_api = `${forge.url.origin}/api/v1`;
      // Signed in as the dispatcher is: its app, with its secret here.
      factory.dispatcher.loop.tracker.secret_file = `${node.dir}/tracker.key`;
      writeFileSync(file, JSON.stringify(factory));
      await expect(printed(() => draft(["12"]))).rejects.toThrow("500");
      expect(asked).toEqual(["token key-of-forge /api/v1/repos/acme/app/pulls/12"]);
    } finally {
      delete process.env.AF_FORGE_TOKEN_FILE;
      forge.stop(true);
    }
  });

  test("the titles of added tests are read as they are written", () => {
    const diff = [
      ...["+++ b/a.test.ts", '+  test("one", () => {', "+  it.skip('two \\'x\\'', f);"],
      ...['+  test.each([1])("three %d", f);', "+  test(", '+    "four",', '-  test("gone", f);'],
      ...['   test("stays", f);', '+  expect(latest("no"))'],
    ].join("\n");
    expect(addedTests(diff)).toEqual([
      "one",
      "two 'x'",
      "three %d (its title is made while it runs: write it out)",
      "four",
    ]);
    // A check is named with the describe blocks around it, as the report names it.
    const nested = [
      ...["+++ b/b.test.ts", '+describe("dates", () => {', '+  describe("in may", () => {'],
      ...['+    test("are right", f);', "+  });", "+", '+  test("are kept", f);', "+});"],
      '+test("alone", f);',
    ].join("\n");
    expect(addedTests(nested)).toEqual(["dates in may are right", "dates are kept", "alone"]);
  });
});

test.if(Bun.which("flock") !== null)("two starts of the benchmark do not overlap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-start-"));
  try {
    const app = join(dir, "app");
    // The first holds the lock while it starts.
    const first = Bun.spawn(["flock", `${app}.lock`, "sleep", "5"]);
    await Bun.sleep(300);
    const second = Bun.spawnSync(["bash", "-c", START, "-", "unit", app, "/live"], {
      env: { PATH: "/usr/bin:/bin" },
      stdin: "ignore",
    });
    first.kill();
    expect([second.exitCode, second.stderr.toString()]).toEqual([
      1,
      "another start of the benchmark is under way\n",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
