import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  awaitProofs,
  beginProofs,
  endProofs,
  isProving,
  isQuick,
  keepProofs,
  leaveProofs,
  missProofs,
  type ProofsResult,
  parseProofsConfig,
  proofsAnswer,
  quickInto,
  wholeInto,
} from "../proofs";
import { keepSecret } from "../secrets";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-proofs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const raw = { file: "/state/last.json", max_age_hours: 30, wait_minutes: 180, limit_minutes: 45 };
const ENDED = "2026-12-12T12:00:00.000Z";
const one = (name: string, holds = true) => ({ name, holds, minutes: 4, said: [] });
const result = (is: Partial<ProofsResult> = {}): ProofsResult => ({
  ...{ release: "1-abc", ended: ENDED, why: null, proofs: [one("graph"), one("steps codex")] },
  ...is,
});

test("the config is read whole, or the bad key is named", () => {
  expect(parseProofsConfig(raw)).toEqual({
    ...{ file: "/state/last.json", maxAgeHours: 30, waitMinutes: 180, limitMinutes: 45 },
  });
  expect(() => parseProofsConfig({ ...raw, file: "last.json" })).toThrow(/proofs\.file/);
  for (const key of ["max_age_hours", "wait_minutes", "limit_minutes"])
    for (const bad of [0, 1.5, "30", undefined])
      expect(() => parseProofsConfig({ ...raw, [key]: bad })).toThrow(`dispatcher.proofs.${key}`);
  expect(() => parseProofsConfig(undefined)).toThrow(/proofs\.file/);
});

const asked = async (hours = 1, live = "1-abc") => {
  const cfg = { file: join(dir, "last.json"), maxAgeHours: 30 };
  const a = await proofsAnswer(cfg, live, Date.parse(ENDED) + hours * 3_600_000);
  return { status: a.status, ...((await a.json()) as { holds: boolean; problem: string | null }) };
};
const keep = (is?: Partial<ProofsResult>) => keepProofs(join(dir, "last.json"), result(is));

test("proofs that hold are answered with 200 until they are too old", async () => {
  expect(await keep()).toBe(true);
  expect(await asked()).toEqual({
    ...{ status: 200, holds: true, problem: null, release: "1-abc", ended: ENDED },
    ...{ going: null, waiting: null },
  } as never);
  expect((await asked(30)).status).toBe(200);
  expect(await asked(31)).toMatchObject({
    status: 503,
    holds: false,
    problem: "the last ones are 31 hours old",
  });
});

// After a deploy only the quick ones run; the agents' keep an age of their own.
test("quick ones keep the answer fresh, but not those of the agents past their age", async () => {
  const full = new Date(Date.parse(ENDED) - 20 * 3_600_000).toISOString();
  expect(await keep({ full })).toBe(true);
  expect((await asked(9)).status).toBe(200);
  expect(await asked(11)).toMatchObject({
    status: 503,
    problem: "those of the agents are 31 hours old",
  });
  const quick = quickInto(result({ full }), result({ proofs: [one("graph", false)] }));
  expect(quick.proofs.map((p) => [p.name, p.holds])).toEqual([
    ["graph", false],
    ["steps codex", true],
  ]);
  expect(quick.full).toBe(full);
  // Nothing before, or only a run that never ran: the agents' count as too old, not as fresh.
  const never = new Date(0).toISOString();
  expect(quickInto(null, result()).full).toBe(never);
  const killed = result({ why: "they were ended before they were done", proofs: [] });
  expect(quickInto(killed, result()).full).toBe(never);
  // A whole run from before `full` was kept counts as one.
  expect(quickInto(result(), result({ proofs: [one("graph")] })).full).toBe(ENDED);
  expect(["graph", "classes", "staging", "bot"].every(isQuick)).toBe(true);
  // Those that take the template lock, an agent's, and one added later are not quick.
  expect(
    ["access", "workers", "agent codex", "steps opencode", "attacks x", "new"].some(isQuick),
  ).toBe(false);
});

test("a whole set counts as the agents' last run only when it ran them", async () => {
  const full = new Date(Date.parse(ENDED) - 2 * 3_600_000).toISOString();
  const before = result({ full });
  expect(wholeInto(before, result()).full).toBe(ENDED);
  // It gave up before any proof, or ran only the quick ones before it broke off.
  expect(wholeInto(before, result({ why: "no turn", proofs: [] })).full).toBe(full);
  expect(wholeInto(before, result({ proofs: [one("graph")] })).full).toBe(full);
});

test("a set that was killed or never got its turn keeps when the agents' last ran", async () => {
  const full = new Date(Date.parse(ENDED) - 2 * 3_600_000).toISOString();
  await keep({ full });
  await missProofs(join(dir, "last.json"), "2-def", "no turn");
  const after = (await Bun.file(join(dir, "last.json")).json()) as { last: ProofsResult };
  expect(after.last.full).toBe(full);
  await beginProofs(join(dir, "last.json"), { release: "2-def", until: ENDED });
  await endProofs(join(dir, "last.json"));
  const ended = (await Bun.file(join(dir, "last.json")).json()) as { last: ProofsResult };
  expect(ended.last.full).toBe(full);
});

test("everything else is 503, with the reason", async () => {
  expect(await asked()).toMatchObject({ status: 503, problem: "there were none yet" });
  expect(await keep({ proofs: [one("graph"), one("steps codex", false)] })).toBe(false);
  expect(await asked()).toMatchObject({
    status: 503,
    problem: "these do not hold: steps codex",
  });
  expect(await keep({ why: "AB-1 is being worked on", proofs: [] })).toBe(false);
  expect(await asked()).toMatchObject({
    status: 503,
    problem: "they could not run, the journal of agent-factory-live-proofs says why",
  });
  // None is not all of them.
  expect(await keep({ proofs: [] })).toBe(false);
  expect((await asked()).status).toBe(503);
  await keep({ ended: "?" });
  expect((await asked()).status).toBe(503);
});

test("while some are running the last ones count, until these have had their time", async () => {
  const file = join(dir, "last.json");
  const until = "2026-12-12T15:00:00.000Z";
  await beginProofs(file, { release: "2-def", until });
  expect(await asked()).toMatchObject({ status: 503, problem: "there were none yet" });
  await keep();
  // After a deploy what is live has none of its own yet.
  await beginProofs(file, { release: "2-def", until });
  expect(await asked(3, "2-def")).toMatchObject({
    ...{ status: 200, release: "1-abc", going: { release: "2-def", until } },
  } as never);
  const problem = "those that began have not ended";
  expect(await asked(3.1, "2-def")).toMatchObject({ status: 503, problem });
  await beginProofs(file, { release: "2-def", until: "?" });
  expect(await asked(1, "2-def")).toMatchObject({ status: 503, problem });

  // Ended without a result: that is one.
  await endProofs(file);
  expect(await asked(1, "2-def")).toMatchObject({
    ...{ status: 503, release: "2-def", going: null },
  } as never);
  expect((await asked()).problem).toContain("could not run");
  // And with one there is nothing to say.
  await keep();
  await endProofs(file);
  expect((await asked()).status).toBe(200);
  // Those of another release say nothing about what is live.
  expect(await asked(1, "2-def")).toMatchObject({
    ...{ status: 503, problem: "they are of 1-abc, and 2-def is live" },
  });
});

test("those of a new release that wait for their turn are no problem until it is too late", async () => {
  const file = join(dir, "last.json");
  const waiting = { release: "2-def", until: "2026-12-12T15:00:00.000Z" };
  await keep();
  await awaitProofs(file, waiting);
  expect(await asked(3, "2-def")).toMatchObject({
    ...{ status: 200, release: "1-abc", going: null, waiting },
  } as never);
  const problem = "they are of 1-abc, and 2-def is live";
  expect(await asked(3.1, "2-def")).toMatchObject({ status: 503, problem });
  await awaitProofs(file, { release: "2-def", until: "?" });
  expect(await asked(1, "2-def")).toMatchObject({ status: 503, problem });
  writeFileSync(`${file}.waiting`, "{");
  expect(await asked(1, "2-def")).toMatchObject({ status: 503, problem, waiting: null } as never);
  // They hide nothing that the last ones found, nor how old those are.
  await awaitProofs(file, { ...waiting, until: "2026-12-20T00:00:00.000Z" });
  expect((await asked(31, "2-def")).problem).toBe("the last ones are 31 hours old");
  await keep({ proofs: [one("graph", false)] });
  expect((await asked(1, "2-def")).problem).toBe("these do not hold: graph");
  // Once they are going they wait no more, and the next release takes over from there.
  await keep();
  await beginProofs(file, waiting);
  expect(await asked(1, "2-def")).toMatchObject({ going: waiting, waiting: null } as never);
  await leaveProofs(file);
  expect(await asked(1, "2-def")).toMatchObject({
    status: 200,
    release: "1-abc",
    going: null,
  } as never);
});

test("what a proof said is kept without a secret, and is not in the answer", async () => {
  const secret = keepSecret('a-proof\'s "own" one');
  await keep({ proofs: [{ ...one("graph", false), said: [`it is ${secret}`, "why"] }] });
  const kept = await Bun.file(join(dir, "last.json")).text();
  expect(kept).toContain("why");
  expect(JSON.parse(kept).last.proofs[0].said).toEqual(["it is [REDACTED]", "why"]);
  expect(JSON.stringify(await asked())).not.toContain("why");
  writeFileSync(join(dir, "last.json"), "{");
  await expect(asked()).rejects.toThrow();
  // The next ones run all the same.
  await beginProofs(join(dir, "last.json"), { release: "2-def", until: ENDED });
  expect((await asked(-1)).problem).toBe("there were none yet");
});

test("why a turn did not come is kept, also when the last result cannot be read", async () => {
  const file = join(dir, "last.json");
  writeFileSync(file, "{");
  await missProofs(file, "2-def", "their turn did not come");
  const { last } = (await Bun.file(file).json()) as { last: ProofsResult };
  expect(last.why).toStartWith("their turn did not come; and the last result could not be read: ");
});

test("is proving only while a set that began has not ended or run out of time", async () => {
  const file = join(dir, "last.json");
  const said: string[] = [];
  const log = (m: string) => said.push(m);
  const now = Date.parse(ENDED);
  expect(await isProving(file, now, log)).toBe(false);
  await beginProofs(file, { release: "2-def", until: new Date(now + 60_000).toISOString() });
  expect(await isProving(file, now, log)).toBe(true);
  expect(await isProving(file, now + 120_000, log)).toBe(false);
  // Ended: what the set found is kept, and nothing is going any more.
  await keep();
  expect(await isProving(file, now, log)).toBe(false);
  expect(said).toEqual([]);
  // Not one that can be read as such: no, and why is said; a sweep is never stopped by it.
  for (const text of ["not json", "{}", "null", '{"going":"x"}']) {
    writeFileSync(file, text);
    expect(await isProving(file, now, log)).toBe(false);
  }
  expect(said).toEqual([expect.stringContaining("cannot read")]);
});
