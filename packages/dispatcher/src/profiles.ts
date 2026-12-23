/**
 * The credential profiles (decisions D1b and D10, architecture section 6):
 * what an agent signs in with, what it may use up, and which ticket class
 * runs on which. Read from config/profiles.yaml, which names each secret by
 * its path.
 */
import {
  type AgentAdapter,
  type AgentCall,
  claudeCode,
  codex,
  opencode,
} from "@agent-factory/adapters";
import type { Credential } from "./credential";
import { readSecret } from "./secrets";
import type { Used } from "./store";

/** For a CLI that asks several providers: by the first part of a model's name, `provider/model`. */
type ByProvider = Readonly<Record<string, string>>;

interface Cli {
  adapter: AgentAdapter;
  /** Whom it asks; without one the model's name says it. */
  provider?: string;
  /** The variable it reads each kind of secret from; a kind that is not here it cannot use. */
  env: Readonly<Partial<Record<Profile["kind"], string | ByProvider>>>;
  /** Whether it ends a call itself that has had its turns or its dollars. */
  hasLimits: boolean;
}

const ADAPTERS: Readonly<Record<string, Cli>> = {
  "claude-code": {
    adapter: claudeCode,
    provider: "anthropic",
    env: { "subscription-oauth": "CLAUDE_CODE_OAUTH_TOKEN", "api-key": "ANTHROPIC_API_KEY" },
    hasLimits: true,
  },
  // Its sign-in with a subscription is a file that it changes, not a variable.
  codex: {
    adapter: codex,
    provider: "openai",
    env: { "api-key": "CODEX_API_KEY" },
    hasLimits: false,
  },
  // It knows many more. These are the ones whose errors its adapter was tried with.
  opencode: {
    adapter: opencode,
    env: {
      "api-key": {
        anthropic: "ANTHROPIC_API_KEY",
        openai: "OPENAI_API_KEY",
        openrouter: "OPENROUTER_API_KEY",
      },
    },
    hasLimits: false,
  },
};
const MIN = 60_000;
export const DAY = 24 * 60 * MIN;

export interface Profile {
  kind: "subscription-oauth" | "api-key";
  adapter: AgentAdapter;
  /** Whom its CLI asks. A run is best reviewed by another one's model. */
  provider: string;
  secretFile: string;
  /** The environment variable that the agent's CLI reads the secret from. */
  env: string;
  /** How many runs may use it at once. */
  concurrency: number;
  /** What each call of the agent gets. */
  call: AgentCall;
  /** What a reviewer's call asks instead of `call.model`: a review needs less than the work. */
  reviewModel?: string;
  minutes: number;
  /** How long it is left alone after its provider failed. */
  coolOffMs: number;
  /** From then on it gets no new run that day (UTC). An API key always has one, a subscription never. */
  dailyUsd?: number;
  /** What a call counts for that did not say what it cost. Every profile with a cap has it. */
  callUsd?: number;
}

export interface ProfilesConfig {
  profiles: Readonly<Record<string, Profile>>;
  /** Each ticket class with its profiles, the one to use first at the front. */
  classes: Readonly<Record<string, readonly string[]>>;
}

type Raw = Record<string, unknown>;

/** The keys of a mapping; throws on one that nothing reads. */
function keysOf(raw: unknown, at: string, known?: readonly string[]): Raw {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${at} must be a mapping`);
  const unknown = known && Object.keys(raw).find((k) => !known.includes(k));
  if (unknown) throw new Error(`${at}.${unknown} is no key of it`);
  return raw as Raw;
}

const KEYS = ["kind", "adapter", "secret_file", "env", "model", "concurrency", "limits"];
/** Not in the first line of the example above. Only `review_model` may be left out. */
const MORE_KEYS = ["cool_off_minutes", "review_model"];
const LIMITS = ["max_turns", "minutes", "max_budget_usd", "call_usd", "daily_usd"];

function parseProfile(raw: unknown, at: string): Profile {
  const p = keysOf(raw, at, [...KEYS, ...MORE_KEYS]);
  const limits = keysOf(p.limits, `${at}.limits`, LIMITS);
  const no = (keys: string[], why: string) => {
    const key = keys.find((k) => k in limits);
    if (key) throw new Error(`${at}.limits.${key}: ${why}`);
  };
  const text = (key: string, form: RegExp): string => {
    const v = p[key];
    if (typeof v !== "string" || !form.test(v))
      throw new Error(`${at}.${key} is missing or not usable`);
    return v;
  };
  const above0 = (from: Raw, key: string, isWhole = true): number => {
    const v = from[key];
    if (typeof v !== "number" || !(v > 0) || v > 1e6 || (isWhole && !Number.isInteger(v)))
      throw new Error(
        `${at}: ${key} must be a ${isWhole ? "whole " : ""}number above 0, a million at most`,
      );
    return v;
  };
  const kind = text("kind", /^(subscription-oauth|api-key)$/) as Profile["kind"];
  const name = text("adapter", /./);
  const cli = Object.hasOwn(ADAPTERS, name) && ADAPTERS[name];
  if (!cli) throw new Error(`${at}.adapter must be one of: ${Object.keys(ADAPTERS).join(", ")}`);
  const envs = cli.env[kind];
  if (!envs) throw new Error(`${at}.kind: ${name} cannot run with a ${kind}`);
  const model = text("model", /^\S+$/);
  const [provider = "", ofIt] = model.split(/\/(.*)/s);
  const env =
    typeof envs === "string" ? envs : ofIt && Object.hasOwn(envs, provider) && envs[provider];
  if (!env)
    throw new Error(
      `${at}.model must begin with one of: ${Object.keys(envs)
        .map((id) => `${id}/`)
        .join(", ")}`,
    );
  // An API key taken for a subscription would spend with no cap.
  if (p.env !== env) throw new Error(`${at}.env must be ${env}, what ${name} reads a ${kind} from`);
  const call: AgentCall = { model };
  if (cli.hasLimits) call.maxTurns = above0(limits, "max_turns");
  else no(["max_turns", "max_budget_usd"], `${name} would not keep to it`);
  const profile: Profile = {
    kind,
    adapter: cli.adapter,
    provider: cli.provider ?? provider,
    call,
    secretFile: text("secret_file", /^\/[\w./-]+$/),
    env,
    concurrency: above0(p, "concurrency"),
    minutes: above0(limits, "minutes"),
    coolOffMs: above0(p, "cool_off_minutes") * MIN,
  };
  if (p.review_model !== undefined) {
    const reviewModel = text("review_model", /^\S+$/);
    // The same key has to reach it, so the same provider, and then a name.
    const [ownProvider, name] = reviewModel.split(/\/(.*)/s);
    if (ofIt && (ownProvider !== provider || !name))
      throw new Error(`${at}.review_model must begin with ${provider}/, as the model does`);
    if (!ofIt && name !== undefined)
      throw new Error(`${at}.review_model has no provider, as the model has none`);
    profile.reviewModel = reviewModel;
  }
  if (kind === "subscription-oauth") {
    no(["max_budget_usd", "call_usd", "daily_usd"], "a subscription has no limit in dollars");
    return profile;
  }
  if (cli.hasLimits) no(["call_usd"], `${name} keeps to max_budget_usd`);
  const callUsd = above0(limits, cli.hasLimits ? "max_budget_usd" : "call_usd", false);
  if (cli.hasLimits) call.maxBudgetUsd = callUsd;
  const dailyUsd = above0(limits, "daily_usd", false);
  if (dailyUsd < callUsd)
    throw new Error(`${at}.limits: daily_usd must be at least what one call may cost`);
  return { ...profile, dailyUsd, callUsd };
}

/** Reads config/profiles.yaml; throws naming the bad key. */
export function parseProfiles(raw: unknown): ProfilesConfig {
  const top = keysOf(raw, "profiles.yaml", ["profiles", "classes"]);
  const profiles = Object.fromEntries(
    Object.entries(keysOf(top.profiles, "profiles")).map(([id, p]) => {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`profiles.${id} is no usable name`);
      return [id, parseProfile(p, `profiles.${id}`)];
    }),
  );
  const classes = keysOf(top.classes, "classes");
  for (const [name, ids] of Object.entries(classes)) {
    if (!Array.isArray(ids) || ids.length === 0)
      throw new Error(`classes.${name} must list at least one profile`);
    const missing = ids.find((id) => typeof id !== "string" || !Object.hasOwn(profiles, id));
    if (missing !== undefined) throw new Error(`classes.${name}: there is no profile ${missing}`);
  }
  // Counted as two accounts, one would get twice the runs it may have.
  const all = Object.entries(profiles);
  for (const [i, [id, p]] of all.entries()) {
    const twin = all.slice(0, i).find(([, q]) => q.secretFile === p.secretFile && isAlike(p, q));
    if (twin) throw new Error(`profiles.${id}.secret_file is that of ${twin[0]}: one account`);
  }
  return { profiles, classes: classes as Record<string, string[]> };
}

/** What tells two accounts of one kind from two ways to do the work. */
export type Likeness = Pick<Profile, "kind" | "provider" | "call" | "reviewModel">;

/** Whether two profiles differ in nothing but their account and how much it may do. */
export const isAlike = (a: Likeness, b: Likeness): boolean =>
  a.kind === b.kind &&
  a.provider === b.provider &&
  a.call.model === b.call.model &&
  a.reviewModel === b.reviewModel;

/** The day of a cap is UTC's. */
export const startOfDay = (at: number): number => Math.floor(at / DAY) * DAY;

/**
 * How a profile with a cap stands, from what its calls of the day used. One
 * that named no cost may have cost all it was allowed, so it counts as that. Of
 * a CLI that has no such limit it is what the operator takes a call to cost.
 */
export function dayOf(
  { callUsd, dailyUsd: cap = 0 }: Pick<Profile, "callUsd" | "dailyUsd">,
  used: readonly Used[],
  name: string,
) {
  const u = used.find((x) => x.profile === name);
  const uncosted = u?.uncosted ?? 0;
  const counted = (u?.costUsd ?? 0) + uncosted * (callUsd ?? cap);
  // Sums of cents are not exact.
  const usd = Math.round(counted * 1e4) / 1e4;
  return { cap_usd: cap, counted_usd: usd, calls_without_cost: uncosted };
}

/** What the agent of a run with this profile signs in with. */
export const credentialOf = async (
  p: Pick<Profile, "env" | "secretFile">,
): Promise<Credential> => ({ name: p.env, value: await readSecret(p.secretFile) });
