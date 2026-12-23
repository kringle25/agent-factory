/** What is said of the benchmark's results: which are kept, how good they are, and what blocks a change. */
import { describe, expect, test } from "bun:test";
import {
  armOf,
  type BenchCase,
  chanceOf,
  keepDrop,
  keepPlay,
  keepWasted,
  mergeResults,
  type Parts,
  type Play,
  type Played,
  parseBenchConfig,
  parseCases,
  parseChecksSince,
  parseResults,
  phasesOf,
  plainKey,
  reportOf,
  scoreOf,
  spentOf,
  toPlay,
  verdictOf,
  versionOf,
} from "../benchmark";

const CONFIG = {
  dir: "/var/lib/b",
  times: 3,
  at_once: 4,
  max_usd: 50,
  play_usd: 5,
  worse_below: 0.05,
  min_percent: 50,
};
const one = (over: object = {}) => ({
  ...{ id: "dates", class: "backend", base: "a".repeat(40), fix: "b".repeat(40) },
  ...{ title: "Dates are wrong", description: "They are a day off." },
  checks: [{ path: "apps/api/a.test.ts", name: "a date is right" }],
  ...over,
});
const CASES = parseCases({ cases: [one(), one({ id: "names" })] }, ["backend"]);
const PARTS: Parts = { model: "m1", cli: "c1", settings: "s1", prompts: "p1", rules: "r1" };
const LIMITS = { times: 3, worseBelow: 0.05, minPercent: 50 };

const play = (c: BenchCase, solved: boolean, over: Partial<Play> = {}): Play => ({
  ...{ case: c.id, was: versionOf(c), solved, runs: 1, minutes: 10, usd: 1 },
  ...{ why: solved ? null : "the step check failed", at: "2026-12-13T00:00:00Z" },
  ...over,
});
/** So many solved and so many not, of each case. */
const plays = (good: number, bad: number): Play[] =>
  CASES.flatMap((c) => [
    ...Array.from({ length: good }, () => play(c, true)),
    ...Array.from({ length: bad }, () => play(c, false)),
  ]);
const played = (over: Partial<Parts>, its: Play[], profile = "p"): Played => ({
  ...{ profile, parts: { ...PARTS, ...over }, plays: its },
});

describe("what is read", () => {
  test("the limits, and the name of a bad one", () => {
    expect(parseBenchConfig(CONFIG)).toEqual({
      atOnce: 4,
      ...{ dir: "/var/lib/b", times: 3, maxUsd: 50, playUsd: 5, worseBelow: 0.05, minPercent: 50 },
    });
    for (const [key, bad] of [
      ["dir", "var/lib/b"],
      ["times", 0],
      ["times", 2.5],
      ["times", 21],
      ["max_usd", 0],
      ["max_usd", "50"],
      ["play_usd", -1],
      ["at_once", 0],
      ["at_once", 1.5],
      ["worse_below", 0],
      ["worse_below", 0.5],
    ] as const)
      expect(() => parseBenchConfig({ ...CONFIG, [key]: bad })).toThrow(`benchmark.${key}`);
    expect(() => parseBenchConfig(null)).toThrow("benchmark.dir");
    // As a case's paths: none that leads out of where it says.
    for (const dir of ["/var/../etc", "/var/lib/..", "/var/./lib"])
      expect(() => parseBenchConfig({ ...CONFIG, dir })).toThrow("benchmark.dir");
  });

  test("the cases, and the name of what is wrong with one", () => {
    expect(CASES.map((c) => c.id)).toEqual(["dates", "names"]);
    const bad: [object, string][] = [
      [{ id: "Not this" }, "cases[0].id"],
      [{ class: "frontend" }, "cases[0].class"],
      [{ base: "main" }, "cases[0].base"],
      [{ fix: "abc" }, "cases[0].fix"],
      [{ title: " " }, "cases[0].title"],
      [{ description: undefined }, "cases[0].description"],
      [{ checks: [] }, "cases[0].checks"],
      [{ checks: [{ path: "../x", name: "n" }] }, "cases[0].checks[0]"],
      [{ checks: [{ path: "/x", name: "n" }] }, "cases[0].checks[0]"],
      [{ checks: [{ path: "x", name: "" }] }, "cases[0].checks[0]"],
      [{ fix: "a".repeat(40) }, "cases[0].fix is its base"],
    ];
    for (const [over, said] of bad)
      expect(() => parseCases({ cases: [one(over)] }, ["backend"])).toThrow(said);
    for (const none of [null, {}, { cases: [] }])
      expect(() => parseCases(none, ["backend"])).toThrow("cases must list at least one");
    expect(() => parseCases({ cases: [one(), one()] }, ["backend"])).toThrow("dates twice");
  });

  test("a case that tells the agent where its fix is, is refused", () => {
    for (const over of [
      { description: `as in ${"b".repeat(40)}` },
      { title: `see ${"b".repeat(7)}` },
    ])
      expect(() => parseCases({ cases: [one(over)] }, ["backend"])).toThrow("names its fix");
  });

  test("the kept results, and the name of what is wrong with one", () => {
    const good = {
      played: [played({}, [...plays(1, 1), play(CASES[0] as BenchCase, true)])],
      proven: ["v1"],
    };
    expect(parseResults(JSON.parse(JSON.stringify(good)))).toEqual(good);
    const its = (over: object) => ({ ...good, played: [{ ...good.played[0], ...over }] });
    const q = good.played[0]?.plays[0];
    const of = its({ plays: [{ ...q, commit: "ab".repeat(20) }] });
    expect(parseResults(JSON.parse(JSON.stringify(of)))).toEqual(of as never);
    const bad: [unknown, string][] = [
      [null, "no list `played`"],
      [{ played: [] }, "no list `proven`"],
      [{ ...good, proven: [1] }, "no list `proven`"],
      [its({ profile: 1 }), "played[0].profile"],
      [its({ parts: { ...PARTS, rules: undefined } }), "played[0].parts.rules"],
      [its({ plays: {} }), "played[0].plays"],
      [its({ plays: [{ ...q, runs: "1" }] }), "played[0].plays[0]"],
      [its({ plays: [{ ...q, usd: undefined }] }), "played[0].plays[0]"],
      // A play cannot be solved and have gone wrong, nor fail for no reason.
      [its({ plays: [{ ...q, solved: true, why: "no" }] }), "played[0].plays[0]"],
      [its({ plays: [{ ...q, solved: false, why: null }] }), "played[0].plays[0]"],
      [its({ plays: [{ ...q, commit: "abc" }] }), "played[0].plays[0].commit"],
      [its({ plays: [{ ...q, commit: 1 }] }), "played[0].plays[0].commit"],
    ];
    for (const [raw, said] of bad) expect(() => parseResults(raw)).toThrow(said);
  });
});

test("a play is put with those of the same parts, which become the newest", () => {
  const [a] = CASES as [BenchCase];
  const all = [played({}, [play(a, true)]), played({ model: "m2" }, [play(a, true)])];
  const kept = keepPlay(all, "p", PARTS, play(a, false));
  expect(kept.map((p) => [p.parts.model, p.plays.length])).toEqual([
    ["m2", 1],
    ["m1", 2],
  ]);
  expect(kept[1]?.plays.map((p) => p.solved)).toEqual([true, false]);
  const other = keepPlay(all, "q", PARTS, play(a, true));
  expect(other.map((p) => p.profile)).toEqual(["p", "p", "q"]);
});

test("results of two places are put together, and no play counts twice", () => {
  const [a, b] = CASES as [BenchCase, BenchCase];
  const at = (c: BenchCase, day: number) => play(c, true, { at: `2026-12-0${day}T00:00:00Z` });
  const here = { played: [played({}, [at(a, 1), at(b, 4)])], proven: ["v2"] };
  const there = {
    played: [played({ model: "m2" }, [at(a, 3)]), played({}, [at(a, 2), at(a, 1)])],
    proven: ["v1", "v2"],
  };
  const both = mergeResults(here, there);
  expect(both.proven).toEqual(["v1", "v2"]);
  // What was played last is last, whichever place it is from: CI takes its rules.
  expect(both.played).toEqual([
    played({ model: "m2" }, [at(a, 3)]),
    played({}, [at(a, 1), at(a, 2), at(b, 4)]),
  ]);
  expect(mergeResults(both, here)).toEqual(both);
  expect(mergeResults({ played: [], proven: [] }, both)).toEqual(both);
});

test("what is left to play goes in rounds, and counts only plays of the same thing", () => {
  const [a, b] = CASES as [BenchCase, BenchCase];
  const ids = (all: Played[], wanted = [a, b]) =>
    toPlay(all, "p", PARTS, wanted, 3).map((c) => c.id);
  expect(ids([])).toEqual(["dates", "names", "dates", "names", "dates", "names"]);
  const some = played({}, [play(a, true), play(a, false), play(b, true, { was: "old" })]);
  expect(ids([some])).toEqual(["names", "names", "dates", "names"]);
  expect(ids([some], [a])).toEqual(["dates"]);
  expect(ids([played({ rules: "r2" }, plays(3, 0)), played({}, plays(3, 0), "q")])).toHaveLength(6);
  expect(ids([played({}, plays(2, 1))])).toEqual([]);
});

test("where a case is from makes it no other one, and what it asks does", () => {
  const [c] = parseCases({ cases: [one({ from: "AB-12" })] }, ["backend"]) as [BenchCase];
  expect(c.from).toBe("AB-12");
  expect(versionOf(c)).toBe(versionOf(CASES[0] as BenchCase));
  expect(versionOf({ ...c, title: "Dates" })).not.toBe(versionOf(c));
  expect(() => parseCases({ cases: [one({ from: 12 })] }, ["backend"])).toThrow("cases[0].from");
});

describe("how good they are", () => {
  test("each case counts the same, however often it was played", () => {
    const [a, b] = CASES as [BenchCase, BenchCase];
    const its = [
      ...[play(a, true, { runs: 2 }), play(a, true), play(a, true), play(a, true)],
      play(b, false, { usd: null, why: "x" }),
    ];
    expect(scoreOf(its)).toMatchObject({
      ...{ plays: 5, solved: 4, firstTry: 3, percent: 50, usd: 4, minutes: 50, why: [["x", 1]] },
    });
    expect(scoreOf([])).toBeNull();
    expect(scoreOf([play(a, true, { usd: null })])?.usd).toBeNull();
  });

  test("more plays leave less to chance, and a full score is no certainty", () => {
    const [few, many] = [scoreOf(plays(3, 0)), scoreOf(plays(12, 0))];
    expect(few?.percent).toBe(100);
    expect(few?.chance).toBeGreaterThan(many?.chance as number);
    expect(many?.chance).toBeGreaterThan(0);
  });

  test("the chance of doing so badly is that of drawing lots", () => {
    const [a, b] = CASES as [BenchCase, BenchCase];
    const of = (c: BenchCase, good: number, bad: number) => [
      ...Array.from({ length: good }, () => play(c, true)),
      ...Array.from({ length: bad }, () => play(c, false)),
    ];
    // Three solved of six, none of them among these three: one way of twenty.
    expect(chanceOf(of(a, 3, 0), of(a, 0, 3))).toBeCloseTo(1 / 20, 10);
    // Both cases like that.
    const both = chanceOf([...of(a, 3, 0), ...of(b, 3, 0)], [...of(a, 0, 3), ...of(b, 0, 3)]);
    expect(both).toBeCloseTo(1 / 400, 10);
    // As good as before, or better: no less than even.
    expect(chanceOf(of(a, 3, 0), of(a, 3, 0))).toBeCloseTo(1, 10);
    expect(chanceOf(of(a, 0, 3), of(a, 3, 0))).toBeCloseTo(1, 10);
    expect(chanceOf(of(a, 3, 0), of(b, 0, 3))).toBeNull();
  });
});

describe("whether a profile may run", () => {
  const verdict = (all: Played[], over: Partial<Record<keyof Parts, string | null>> = {}) =>
    verdictOf("p", { ...PARTS, ...over } as Parts, all, CASES, LIMITS);

  test("only with enough plays of every case, with the parts it has now", () => {
    expect(verdict([])).toMatchObject({ ok: false, said: expect.stringContaining("never played") });
    const all = [played({}, plays(3, 0))];
    expect(verdict(all)).toEqual({
      ok: true,
      said: expect.stringContaining("nothing to compare with"),
    });
    const names = {
      ...{ model: "the model", cli: "the CLI's version", settings: "is denied" },
      ...{ prompts: "are told", rules: "engineering rules" },
    };
    for (const [part, said] of Object.entries(names))
      expect(verdict(all, { [part]: "new" })).toEqual({
        ok: false,
        missing: true,
        said: expect.stringContaining(said),
      });
    const short = [played({}, plays(3, 0).slice(1))];
    expect(verdict(short)).toEqual({
      ok: false,
      missing: true,
      said: expect.stringContaining("fewer than 3 plays of dates;"),
    });
  });

  test("where the rules are not known, new ones that are being tried block nothing", () => {
    const good = played({ rules: "r0" }, plays(3, 0));
    const tried = [played({}, plays(2, 0)), played({}, plays(0, 3))];
    for (const its of tried) {
      expect(verdict([good, its], { rules: null })).toMatchObject({ ok: true });
      expect(verdict([good, its]).ok).toBe(false);
    }
    // None that does well: what is said is about the newest.
    expect(
      verdict([played({ rules: "r0" }, plays(1, 0)), played({}, plays(2, 0))], { rules: null }),
    ).toMatchObject({ ok: false, said: expect.stringContaining("fewer than 3 plays") });
    expect(verdict([good], { rules: null, model: "new" }).said).toContain("with the new the model");
  });

  test("the more results there are, the less one good one among them says", () => {
    // Three of three before and one of three now: two such cases are so in 4 % by chance.
    const now = played({}, plays(1, 2));
    const before = (n: number) => played({ model: `old ${n}` }, plays(3, 0));
    expect(verdict([before(0), now]).ok).toBe(false);
    expect(verdict([before(0), before(1), now]).ok).toBe(true);
    // But many old ones do not make it blind: only the newest five count.
    const old = Array.from({ length: 30 }, (_, n) => before(n));
    expect(verdict([...old, played({}, plays(0, 3))]).ok).toBe(false);
  });

  test("a newer result that is short does not hide an older full one that failed", () => {
    // The older one failed whatever it is compared with: most of its plays could not be judged.
    const [dates] = CASES as [BenchCase];
    const drop = { case: dates.id, was: versionOf(dates), why: "could not be judged: x", usd: 1 };
    const old = {
      ...played({}, plays(3, 0)),
      dropped: [0, 1, 2].map((i) => ({ ...drop, at: `2026-12-12T0${i}:00:00Z` })),
    };
    const cut = played({}, plays(3, 0).slice(1));
    const v = verdict([old, cut]);
    expect(v.ok).toBe(false);
    expect(v.missing).toBeUndefined();
    expect(v.said).toContain("could not be judged");
  });

  test("a case that was changed has to be played again", () => {
    const old = plays(3, 0).map((p) => (p.case === "names" ? { ...p, was: "before" } : p));
    expect(verdict([played({}, old)])).toEqual({
      ok: false,
      missing: true,
      said: expect.stringContaining("fewer than 3 plays of names;"),
    });
  });

  test("one that is worse than the best before, by more than chance, does not", () => {
    const before = [played({ model: "m0" }, plays(3, 0)), played({ cli: "c0" }, plays(0, 3))];
    expect(verdict([...before, played({}, plays(0, 3))])).toEqual({
      ok: false,
      said: expect.stringMatching(
        /0 % solved.* worse than 100 % before on 2 cases: by chance alone .* 0\.3 %/,
      ),
    });
    // A little worse may be chance.
    expect(verdict([...before, played({}, plays(2, 1))]).ok).toBe(true);
    expect(verdict([...before, played({}, plays(3, 0))]).ok).toBe(true);
  });

  test("a first result has to solve its share, and a person takes it otherwise", () => {
    expect(verdict([played({}, plays(2, 1))])).toEqual({
      ok: true,
      said: expect.stringContaining("nothing to compare with, and at least 50 %"),
    });
    expect(verdict([played({}, plays(1, 2))])).toEqual({
      ok: false,
      said: expect.stringContaining("below 50 %: a person has to take it as the first result"),
    });
  });

  test("a result about too few of the same cases is not compared with", () => {
    // The old one played only one of the two cases: it cannot show the new one worse.
    const narrow = played(
      { model: "m0" },
      plays(3, 0).filter((p) => p.case === "dates"),
    );
    expect(verdict([narrow, played({}, plays(2, 1))])).toEqual({
      ok: true,
      said: expect.stringContaining("nothing to compare with"),
    });
  });

  test("too many plays that could not be judged make no result", () => {
    const drop = (c: BenchCase, at = "2026-12-13T00:00:00Z") => ({
      ...{ case: c.id, was: versionOf(c), why: "what came of it could not be judged: x" },
      ...{ usd: 2, at },
    });
    const [dates] = CASES as [BenchCase];
    const some = { ...played({}, plays(3, 0)), dropped: [drop(dates)] };
    expect(verdict([some]).ok).toBe(true);
    const many = {
      ...played({}, plays(3, 0)),
      dropped: [drop(dates), drop(dates, "2026-12-13T01:00:00Z")],
    };
    expect(verdict([many])).toEqual({
      ok: false,
      said: expect.stringContaining("2 of its plays ran an agent and could not be judged"),
    });
    // A case that is short only because its plays could not be judged is not merely unplayed.
    const lost = {
      ...played(
        {},
        plays(3, 0).filter((p) => p.case !== dates.id),
      ),
      dropped: [0, 1, 2].map((i) => drop(dates, `2026-12-13T0${i}:00:00Z`)),
    };
    const short = verdict([lost]);
    expect(short.ok).toBe(false);
    expect(short.missing).toBeUndefined();
    expect(short.said).toContain("could not be judged");
    // Too few dropped for the share, and still the case they left short is not merely unplayed.
    const one = {
      ...played(
        {},
        plays(3, 0).filter((p, i) => p.case !== dates.id || i > 0),
      ),
      dropped: [drop(dates)],
    };
    const thin = verdict([one]);
    expect(thin.ok).toBe(false);
    expect(thin.missing).toBeUndefined();
    expect(thin.said).toContain(
      `fewer than 3 plays of ${dates.id}, since some could not be judged`,
    );
    // What they cost counts, and the file keeps them.
    expect(spentOf([many], 5)).toBe(6 + 4);
    const round = parseResults(JSON.parse(JSON.stringify({ played: [many], proven: [] })));
    expect(round.played[0]?.dropped).toEqual(many.dropped);
    const merged = mergeResults({ played: [], proven: [] }, round);
    expect(merged.played[0]?.dropped).toEqual(many.dropped);
    expect(mergeResults(merged, round).played[0]?.dropped).toEqual(many.dropped);
  });

  test("where the rules are not known, the verdict says any counted", () => {
    const all = [played({}, plays(3, 0))];
    expect(verdict(all, { rules: null })).toEqual({
      ok: true,
      said: expect.stringContaining("the rules are not known here"),
    });
  });

  test("a new profile is compared with the best of the others", () => {
    const other = played({ model: "o" }, plays(3, 0), "q");
    const bad = verdict([other, played({}, plays(0, 3))]);
    expect(bad).toEqual({ ok: false, said: expect.stringContaining("worse than 100 % with q") });
    // Its own earlier results count more than another's.
    const own = [other, played({ cli: "c0" }, plays(0, 3)), played({}, plays(0, 3))];
    expect(verdict(own).ok).toBe(true);
  });
});

test("the report says when, and what changed since the result before: the trend", () => {
  expect(reportOf(played({}, plays(2, 1)), CASES)).toContain(
    "  played 2026-12-13, its first result",
  );
  const later = plays(3, 0).map((p) => ({ ...p, at: "2026-12-20T00:00:00Z" }));
  const drop = { case: "dates", was: "x", why: "y", usd: 1, at: "2026-12-20T00:00:00Z" };
  const now = {
    ...played({ model: "m2", rules: "r2" }, [...plays(2, 1), ...later]),
    dropped: [drop],
  };
  expect(reportOf(now, CASES, played({}, plays(2, 1)))).toContain(
    "  played 2026-12-13 to 2026-12-20, changed since the one before: the model or its limits, the engineering rules; 1 dropped, not counted",
  );
  expect(reportOf(played({}, plays(2, 1)), CASES, played({}, plays(1, 2)))).toContain(
    "with the same parts",
  );
});

describe("the control arm's results", () => {
  test("are its profile's, played plain", () => {
    expect(armOf("p")).toEqual({ profile: "p", plain: false });
    expect(armOf(plainKey("p"))).toEqual({ profile: "p", plain: true });
    expect(plainKey("p")).toBe("p+plain");
  });

  test("are never what another profile is compared with", () => {
    // p+plain did best of all, so it would be what q is held against if it counted: only p does.
    const mine = played({ model: "new" }, plays(1, 2), "q");
    const ps = played({}, plays(2, 1), "p");
    const plain = played({}, plays(3, 0), plainKey("p"));
    const v = verdictOf("q", { ...PARTS, model: "new" } as Parts, [ps, plain, mine], CASES, LIMITS);
    expect(v.said).toContain("with p on");
    expect(v.said).not.toContain("p+plain");
  });
});

test("what plays that came to nothing cost is kept, and counts against the limit", () => {
  const nothing = { case: "names", why: "no worker came up", usd: 2, at: "2026-12-13T02:00:00Z" };
  const all = keepWasted([], "p", PARTS as Parts, nothing);
  expect(all[0]?.wasted).toEqual([nothing]);
  expect(spentOf(all, 5)).toBe(2);
  const round = parseResults(JSON.parse(JSON.stringify({ played: all, proven: [] })));
  expect(round.played[0]?.wasted).toEqual([nothing]);
  // Both sides' are kept when results come together, and a drop or a play after them keeps them.
  const later = { ...nothing, at: "2026-12-13T03:00:00Z" };
  const there = keepWasted(all, "p", PARTS as Parts, later);
  const merged = mergeResults({ played: all, proven: [] }, { played: there, proven: [] });
  expect(merged.played[0]?.wasted).toEqual([nothing, later]);
  const dropped = { case: "names", was: "x", why: "y", usd: 1, at: "2026-12-13T04:00:00Z" };
  const withDrop = keepDrop(merged.played, "p", PARTS as Parts, dropped);
  const [names] = CASES.slice(1) as [BenchCase];
  expect(keepPlay(withDrop, "p", PARTS as Parts, play(names, true))[0]?.wasted).toEqual([
    nothing,
    later,
  ]);
  expect(() =>
    parseResults({ played: [{ ...all[0], wasted: [{ usd: "2" }] }], proven: [] }),
  ).toThrow("played[0].wasted[0] is missing or not usable");
});

test("a play's calls are put together by phase, with where their tokens went", () => {
  const call = (name: string, costUsd: number | undefined, ms = 60_000) => ({
    ...{ profile: "p", call: name, status: "ok", inputTokens: 1_000_000, outputTokens: 5_000 },
    ...{ cacheReadTokens: 900_000, cacheWriteTokens: 90_000, durationMs: ms },
    ...(costUsd === undefined ? {} : { costUsd }),
  });
  expect(
    phasesOf([call("plan-1", 0.5), call("review-1", 0.25), call("review-2", 0.25, 30_000)]),
  ).toEqual({
    plan: {
      ...{ calls: 1, usd: 0.5, minutes: 1, output: 5_000 },
      ...{ cacheRead: 900_000, cacheWrite: 90_000, input: 10_000 },
    },
    review: {
      ...{ calls: 2, usd: 0.5, minutes: 1.5, output: 10_000 },
      ...{ cacheRead: 1_800_000, cacheWrite: 180_000, input: 20_000 },
    },
  });
  // A call that named no cost leaves its phase's cost unknown, not low.
  expect(phasesOf([call("fix-4", 1), call("fix-8", undefined)]).fix?.usd).toBeNull();
  // What each call began with, added up; unknown if one call did not say.
  const begun = (name: string, startTokens?: number) => ({
    ...call(name, 1),
    ...(startTokens === undefined ? {} : { startTokens }),
  });
  expect(phasesOf([begun("review-1", 40_000), begun("review-2", 44_000)]).review?.start).toBe(
    84_000,
  );
  expect(phasesOf([begun("review-1", 40_000), begun("review-2")]).review?.start).toBeUndefined();
  expect(phasesOf([begun("review-1"), begun("review-2", 44_000)]).review?.start).toBeUndefined();
  // A call that said nothing of its use is counted as such, not as one that used nothing.
  const silent = { profile: "p", call: "fix-4", status: "failed" };
  expect(phasesOf([call("fix-3", 1), silent]).fix).toMatchObject({ calls: 2, unmeasured: 1 });
  expect(phasesOf([call("fix-3", 1)]).fix?.unmeasured).toBeUndefined();
});

test("the report says where the cost of the plays went, phase by phase", () => {
  expect(phasesOf([])).toEqual({});
  const withPhases = plays(1, 0).map((p) => ({
    ...p,
    phases: {
      review: {
        ...{ calls: 3, usd: 0.75, minutes: 3, output: 15_000 },
        ...{ cacheRead: 2_700_000, cacheWrite: 270_000, input: 30_000 },
      },
    },
  }));
  expect(reportOf(played({}, withPhases), CASES)).toContain(
    "  review: 6 calls, 1.50 USD, 6 minutes; read from the cache 5.4M, written to it 540k, new input 60k, output 30k",
  );
  // Plays from before phases were kept say nothing of them.
  expect(reportOf(played({}, plays(1, 0)), CASES)).not.toContain("read from the cache");
  const begun = withPhases.map((p) => ({
    ...p,
    phases: { review: { ...p.phases.review, start: 129_000 } },
  }));
  expect(reportOf(played({}, begun), CASES)).toContain("output 30k; a call begins with 43k");
  // One play that did not say leaves it unsaid rather than averaged too low.
  const mixed = [...begun.slice(0, 1), ...withPhases.slice(1)];
  expect(reportOf(played({}, mixed), CASES)).not.toContain("a call begins with");
  // Which plays the phases are of: those kept before them have none.
  const some = [...withPhases.slice(0, 1), ...plays(1, 0).slice(1)];
  expect(reportOf(played({}, some), CASES)).toContain("  by phase, over 1 of 2 plays:");
  const quiet = withPhases.map((p) => ({
    ...p,
    phases: { review: { ...p.phases.review, unmeasured: 1 } },
  }));
  expect(reportOf(played({}, quiet), CASES)).toContain("; 2 calls said nothing of what they used");
});

test("the report names each case, what it cost and what went wrong", () => {
  const is = reportOf(played({}, plays(2, 1)), CASES);
  expect(is).toContain("p: 67 % solved, give or take ");
  expect(is).toContain("4 of 6, 4 at the first try, 6.00 USD, 60 minutes");
  expect(is).toContain("  names: 2 of 3 solved, 2 at the first try, 3.00 USD, 30 minutes");
  expect(is).toContain("went wrong 2 times: the step check failed");
  const old = plays(1, 0).map((p) => ({ ...p, was: "before", usd: null }));
  expect(reportOf(played({}, old), CASES)).toBe("p: no play of the cases as they are now");
  const free = plays(1, 0).map((p) => ({ ...p, usd: null }));
  expect(reportOf(played({}, free), CASES)).toContain("no cost named");
  expect(reportOf(played({}, [...free, ...plays(1, 0)]), CASES)).toContain(
    "2.00 USD and 2 without a cost",
  );
});

test("a check that came later is named with its commit, and is one of the target's", () => {
  const read = (checks_since: unknown) => parseChecksSince({ checks_since }, ["bun a.ts"]);
  const commit = "a".repeat(40);
  expect(read({ "bun a.ts": commit })).toEqual({ "bun a.ts": commit });
  expect(read(undefined)).toEqual({});
  expect(() => read({ "bun b.ts": commit })).toThrow("the target has no check bun b.ts");
  for (const bad of ["abc", 7]) expect(() => read({ "bun a.ts": bad })).toThrow("full id");
});
