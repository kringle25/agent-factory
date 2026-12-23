import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode, codex, opencode } from "@agent-factory/adapters";
import { credentialOf, dayOf, isAlike, type Likeness, parseProfiles } from "../profiles";

const CONFIG = new URL("../../../../config/", import.meta.url);
const yaml = async (file: string) =>
  Bun.YAML.parse(await Bun.file(new URL(file, CONFIG)).text()) as Record<string, unknown>;

const seat = {
  kind: "subscription-oauth",
  adapter: "claude-code",
  secret_file: "/etc/secrets/seat",
  env: "CLAUDE_CODE_OAUTH_TOKEN",
  model: "m-1",
  concurrency: 1,
  limits: { max_turns: 200, minutes: 90 },
  cool_off_minutes: 10,
};
const key = {
  ...seat,
  kind: "api-key",
  env: "ANTHROPIC_API_KEY",
  limits: { ...seat.limits, max_budget_usd: 2.5, daily_usd: 20 },
};
/** Its CLI has no limits of its own, and names no cost. */
const other = {
  ...seat,
  kind: "api-key",
  adapter: "codex",
  env: "CODEX_API_KEY",
  limits: { minutes: 90, call_usd: 2.5, daily_usd: 20 },
};
/** Its CLI asks several providers. */
const open = {
  ...other,
  adapter: "opencode",
  env: "ANTHROPIC_API_KEY",
  model: "anthropic/m-1",
};
const parse = (over: object = {}, classes: unknown = { small: ["p1"] }) =>
  parseProfiles({ profiles: { p1: { ...seat, ...over } }, classes });

describe("profiles.yaml", () => {
  test("a subscription has turns and time, an API key dollars as well", () => {
    const { profiles, classes } = parseProfiles({
      profiles: { seat, key, other },
      classes: { small: ["seat", "key", "other"] },
    });
    const both = {
      adapter: claudeCode,
      secretFile: "/etc/secrets/seat",
      concurrency: 1,
      minutes: 90,
      coolOffMs: 600_000,
      provider: "anthropic",
    };
    expect(profiles).toEqual({
      seat: {
        ...both,
        kind: "subscription-oauth",
        env: seat.env,
        call: { model: "m-1", maxTurns: 200 },
      },
      key: {
        ...both,
        kind: "api-key",
        env: "ANTHROPIC_API_KEY",
        call: { model: "m-1", maxTurns: 200, maxBudgetUsd: 2.5 },
        dailyUsd: 20,
        callUsd: 2.5,
      },
      other: {
        ...both,
        provider: "openai",
        adapter: codex,
        kind: "api-key",
        env: "CODEX_API_KEY",
        call: { model: "m-1" },
        dailyUsd: 20,
        callUsd: 2.5,
      },
    });
    expect(classes).toEqual({ small: ["seat", "key", "other"] });
  });

  test("a review model is the reviewers', and asks the same provider as the model", () => {
    expect(parse({ review_model: "s-1" }).profiles.p1).toMatchObject({
      call: { model: "m-1" },
      reviewModel: "s-1",
    });
    expect(parse().profiles.p1).not.toHaveProperty("reviewModel");
    const p1 = parse({ ...open, review_model: "anthropic/s-1" }).profiles.p1;
    expect(p1).toMatchObject({ call: { model: "anthropic/m-1" }, reviewModel: "anthropic/s-1" });
    for (const [over, says] of [
      [{ review_model: "" }, "profiles.p1.review_model is missing or not usable"],
      [{ review_model: "s 1" }, "profiles.p1.review_model is missing or not usable"],
      // Another provider would need another key, which the profile does not have.
      [{ ...open, review_model: "openai/s-1" }, "review_model must begin with anthropic/"],
      [{ ...open, review_model: "s-1" }, "review_model must begin with anthropic/"],
      [{ ...open, review_model: "anthropic/" }, "review_model must begin with anthropic/"],
      [{ review_model: "openai/s-1" }, "review_model has no provider, as the model has none"],
      [{ review_model: 5 }, "profiles.p1.review_model is missing or not usable"],
      [{ review_model: null }, "profiles.p1.review_model is missing or not usable"],
    ] as const)
      expect(() => parse(over)).toThrow(says);
    const routed = { ...open, env: "OPENROUTER_API_KEY", model: "openrouter/anthropic/m-1" };
    expect(
      parse({ ...routed, review_model: "openrouter/anthropic/s-1" }).profiles.p1,
    ).toMatchObject({ reviewModel: "openrouter/anthropic/s-1" });
    expect(() => parse({ ...routed, review_model: "anthropic/s-1" })).toThrow(
      "review_model must begin with openrouter/",
    );
  });

  test("opencode reads the key from the variable of the model's provider", () => {
    for (const [model, env] of [
      ["anthropic/m-1", "ANTHROPIC_API_KEY"],
      ["openai/m-1", "OPENAI_API_KEY"],
      ["openrouter/openai/m-1", "OPENROUTER_API_KEY"],
    ] as const) {
      const p1 = parse({ ...open, model, env }).profiles.p1;
      const provider = model.split("/")[0];
      expect(p1).toMatchObject({ adapter: opencode, env, provider, call: { model }, callUsd: 2.5 });
    }
  });

  test("what cannot be right is refused by name", () => {
    for (const [over, says] of [
      [{ kind: "seat" }, "profiles.p1.kind"],
      [
        { adapter: "constructor" },
        "profiles.p1.adapter must be one of: claude-code, codex, opencode",
      ],
      [{ secret_file: "secrets/seat" }, "profiles.p1.secret_file"],
      [{ secret: "sk-123" }, "profiles.p1.secret is no key"],
      [{ env: "ANTHROPIC_API_KEY" }, "profiles.p1.env must be CLAUDE_CODE_OAUTH_TOKEN"],
      [{ ...key, env: seat.env }, "profiles.p1.env must be ANTHROPIC_API_KEY"],
      [{ model: "" }, "profiles.p1.model"],
      [{ concurrency: 0 }, "concurrency must be a whole number above 0"],
      [{ concurrency: 1.5 }, "concurrency"],
      [{ cool_off_minutes: 1e7 }, "a million at most"],
      [{ cool_off_minutes: "10" }, "cool_off_minutes"],
      [{ limits: undefined }, "profiles.p1.limits must be a mapping"],
      [{ limits: { max_turns: 200 } }, "minutes must be"],
      [{ limits: { minutes: 90 } }, "max_turns must be"],
      [{ limits: key.limits }, "a subscription has no limit in dollars"],
      [{ ...key, limits: seat.limits }, "max_budget_usd must be a number above 0"],
      [{ ...key, limits: { ...key.limits, daily_usd: Infinity } }, "daily_usd"],
      [{ ...key, limits: { ...key.limits, daily_usd: 2 } }, "at least what one call may cost"],
      [{ ...key, limits: { ...key.limits, daily: 1 } }, "profiles.p1.limits.daily is no key"],
      [{ limits: { ...seat.limits, daily_usd: 1 } }, "daily_usd: a subscription has no limit"],
      [{ limits: { ...seat.limits, call_usd: 1 } }, "call_usd: a subscription has no limit"],
      [{ ...key, limits: { ...key.limits, call_usd: 1 } }, "call_usd: claude-code keeps to max"],
      [{ ...other, kind: "subscription-oauth" }, "codex cannot run with a subscription-oauth"],
      [{ ...other, env: "OPENAI_API_KEY" }, "profiles.p1.env must be CODEX_API_KEY"],
      [{ ...other, limits: { ...other.limits, max_turns: 9 } }, "max_turns: codex would not keep"],
      [{ ...other, limits: key.limits }, "max_turns: codex would not keep to it"],
      [{ ...other, limits: { ...other.limits, max_budget_usd: 9 } }, "max_budget_usd: codex would"],
      [{ ...other, limits: { minutes: 90, daily_usd: 20 } }, "call_usd must be a number above 0"],
      [{ ...other, limits: { ...other.limits, daily_usd: 2 } }, "at least what one call may cost"],
      [{ ...open, model: "m-1" }, "model must begin with one of: anthropic/, openai/, openrouter/"],
      [{ ...open, model: "openai/" }, "profiles.p1.model must begin with"],
      [{ ...open, model: "/m-1" }, "profiles.p1.model must begin with"],
      [{ ...open, model: "google/m-1" }, "profiles.p1.model must begin with"],
      [{ ...open, model: "constructor/m-1" }, "profiles.p1.model must begin with"],
      [{ ...open, model: "openai/m-1" }, "profiles.p1.env must be OPENAI_API_KEY"],
      [{ ...open, kind: "subscription-oauth" }, "opencode cannot run with a subscription-oauth"],
      [{ ...open, limits: key.limits }, "max_turns: opencode would not keep to it"],
    ] as const)
      expect(() => parse(over)).toThrow(says);
    for (const [classes, says] of [
      [{ small: [] }, "classes.small must list at least one profile"],
      [{ small: "p1" }, "classes.small must list"],
      [{ small: ["p1", "p2"] }, "classes.small: there is no profile p2"],
      [{ small: ["constructor"] }, "there is no profile constructor"],
      [null, "classes must be a mapping"],
    ] as const)
      expect(() => parse({}, classes)).toThrow(says);
    expect(() => parseProfiles({ profiles: { "a b": seat }, classes: {} })).toThrow("profiles.a b");
    expect(() => parseProfiles({ profiles: {}, classes: {}, extra: 1 })).toThrow("extra");
    expect(() => parseProfiles(null)).toThrow("profiles.yaml must be a mapping");
  });

  test("the examples in the factory's own are right", async () => {
    const said = await Bun.file(new URL("profiles.yaml", CONFIG)).text();
    const examples = said.match(/^# {3}[\w-]+:\n(?:# {5}.*\n)+/gm) ?? [];
    expect(examples).toHaveLength(3);
    const there = Bun.YAML.parse(examples.join("").replaceAll(/^# {3}/gm, "")) as object;
    const { profiles } = parseProfiles({ profiles: there, classes: {} });
    expect(Object.values(profiles).map((p) => p.adapter)).toEqual([claudeCode, codex, opencode]);
  });

  test("the factory's own is right, and has profiles for every enabled ticket class", async () => {
    const { classes } = parseProfiles(await yaml("profiles.yaml"));
    const { ticket_classes: there } = (await yaml("targets/example.yaml")) as {
      ticket_classes: { name: string; enabled: boolean }[];
    };
    expect(there.filter((c) => c.enabled && !classes[c.name])).toEqual([]);
    expect(Object.keys(classes).filter((c) => !there.some((t) => t.name === c))).toEqual([]);
  });
});

describe("several accounts", () => {
  const two = (over: object) => {
    const { profiles } = parseProfiles({
      profiles: { a: seat, b: { ...seat, secret_file: "/etc/secrets/b", ...over } },
      classes: { small: ["a", "b"] },
    });
    return isAlike(profiles.a as Likeness, profiles.b as Likeness);
  };

  test("are alike whatever each may do, and not when they pay or work in another way", () => {
    expect(two({ concurrency: 5, cool_off_minutes: 1 })).toBe(true);
    expect(two({ model: "m-2" })).toBe(false);
    expect(two({ review_model: "m-2" })).toBe(false);
    expect(two(key)).toBe(false);
    expect(two(other)).toBe(false);
  });

  test("cannot be one and the same", () => {
    const both = (over: object) => () =>
      parseProfiles({ profiles: { a: seat, b: { ...seat, ...over } }, classes: {} });
    expect(both({ concurrency: 2 })).toThrow("profiles.b.secret_file is that of a: one account");
    expect(both({ model: "m-2" })).not.toThrow();
  });
});

test("a call that named no cost counts as what its profile says one may cost", () => {
  const used = {
    ...{ profile: "p1", calls: 3, unknown: 0, inputTokens: 1, outputTokens: 1 },
    ...{ costUsd: 1.5, uncosted: 2 },
  };
  const counted = (p: { callUsd?: number }) =>
    dayOf({ dailyUsd: 20, ...p }, [used], "p1").counted_usd;
  expect(counted({ callUsd: 2.5 })).toBe(6.5);
  // With nothing to go by, each may have been the whole day.
  expect(counted({})).toBe(41.5);
});

/** The first key that a mapping in block style has twice; the parser keeps the last and says nothing. */
function twice(text: string): string | null {
  const open: { indent: number; keys: Set<string> }[] = [];
  for (const line of text.split("\n")) {
    const [, space = "", dash = "", key] = line.match(/^( *)((?:- +)?)([\w.-]+):(?: |$)/) ?? [];
    if (key === undefined) continue;
    const indent = space.length + dash.length;
    // A dash begins a new mapping at the same place.
    while (open.length && (open.at(-1)?.indent ?? 0) >= indent + (dash ? 0 : 1)) open.pop();
    if (open.at(-1)?.indent !== indent) open.push({ indent, keys: new Set() });
    const { keys } = open.at(-1) as { keys: Set<string> };
    if (keys.has(key)) return key;
    keys.add(key);
  }
  return null;
}

test("no key is twice in the config, where the last would silently win", async () => {
  expect(twice("a:\n  x: 1\nb:\n  x: 1\n  a: 2\nc:\n  - x: 1\n    y: 1\n  - x: 2\n")).toBeNull();
  expect(twice("a:\n  x: 1\nb: 1\na: 2\n")).toBe("a");
  expect(twice("a:\n  x:\n    z: 1\n  x: 2\n")).toBe("x");
  expect(twice("c:\n  - x: 1\n    x: 1\n")).toBe("x");
  for (const file of ["profiles.yaml", "factory.yaml", "targets/example.yaml"])
    expect([file, twice(await Bun.file(new URL(file, CONFIG)).text())]).toEqual([file, null]);
});

test("the credential is what its file holds, read anew each time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-profiles-"));
  try {
    const p = { env: "SEAT_TOKEN", secretFile: join(dir, "seat") };
    for (const value of ["profile-seat-0123", "profile-seat-4567"]) {
      writeFileSync(p.secretFile, `${value}\n`);
      expect(await credentialOf(p)).toEqual({ name: "SEAT_TOKEN", value });
    }
    rmSync(p.secretFile);
    await expect(credentialOf(p)).rejects.toThrow(p.secretFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
