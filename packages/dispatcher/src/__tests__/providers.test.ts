import { describe, expect, test } from "bun:test";
import { parseLoopConfig } from "../assemble";
import { forgeOf, forgeProviderOf, trackerOf } from "../clients";
import { Forge } from "../forge";
import { JiraTracker } from "../jira";
import { FORGE_PROVIDERS, providerOf, TRACKER_PROVIDERS } from "../providers";
import { Tracker } from "../tracker";

describe("choosing a provider", () => {
  test("a config that names none means the first, as before there was a choice", () => {
    expect(providerOf(undefined, TRACKER_PROVIDERS, "x")).toBe("linear");
    expect(providerOf(undefined, FORGE_PROVIDERS, "x")).toBe("forgejo");
  });

  test("one there is a provider for is taken as it is", () => {
    expect(providerOf("linear", TRACKER_PROVIDERS, "x")).toBe("linear");
    expect(providerOf("forgejo", FORGE_PROVIDERS, "x")).toBe("forgejo");
  });

  test.each([["youtrack"], ["Linear"], ["Jira"], [""], [7]])(
    "%p is refused, naming those there are",
    (raw) => {
      expect(() => providerOf(raw, TRACKER_PROVIDERS, "dispatcher.loop.tracker.provider")).toThrow(
        "dispatcher.loop.tracker.provider must be one of linear, jira",
      );
    },
  );

  test("the loop's tracker carries the provider it names", () => {
    const loop = {
      enabled: true,
      target: "example",
      mirror: "/var/lib/m.git",
      context_file: "/etc/s.md",
      author: { name: "a", email: "a@b.c" },
      ...{ max_jobs: 1, max_follow_ups: 1, max_deaths: 1, proposals_per_day: 0 },
      ...{ lease_minutes: 5, ci_start_minutes: 10, ci_max_minutes: 20, tick_seconds: 10 },
      ...{ poll_minutes: 5, sweep_minutes: 5 },
    };
    const tracker = { key_file: "/etc/k" };
    expect(parseLoopConfig({ ...loop, tracker }).tracker?.provider).toBe("linear");
    expect(() =>
      parseLoopConfig({ ...loop, tracker: { ...tracker, provider: "youtrack" } }),
    ).toThrow("dispatcher.loop.tracker.provider must be one of linear, jira");
  });
});

describe("the clients of the providers the config names", () => {
  test("a forge the config leaves out is the first, and one it names is taken", () => {
    expect(forgeProviderOf({ forge_api: "https://f/api/v1" })).toBe("forgejo");
    expect(forgeProviderOf({ forge_api: "https://f/api/v1", forge_provider: "forgejo" })).toBe(
      "forgejo",
    );
  });

  test.each([["forge_providor"], ["forge_provder"], ["forgeProvider"]])(
    "a misspelled %s is refused, not taken for one left out",
    (key) => {
      expect(() => forgeProviderOf({ forge_api: "https://f/api/v1", [key]: "forgejo" })).toThrow(
        `${key} is not a key of factory.yaml: the forge's are forge_api, forge_provider`,
      );
    },
  );

  test("a forge there is no client for is refused", () => {
    expect(() => forgeProviderOf({ forge_api: "x", forge_provider: "gitlab" })).toThrow(
      "forge_provider must be one of forgejo, github",
    );
  });

  test("each provider's client is the one for it", () => {
    const tracker = trackerOf("linear", { apiKey: "lin_api_0123456789abcdef", team: "ENG" });
    expect(tracker).toBeInstanceOf(Tracker);
    const jira = trackerOf("jira", {
      ...{ apiKey: "jira-token-0123456789", team: "ACME" },
      ...{ api: "https://example.atlassian.net", email: "bot@example.com" },
    });
    expect(jira).toBeInstanceOf(JiraTracker);
    expect(() =>
      trackerOf("jira", { apiKey: "jira-token-0123456789", team: "ACME", api: "https://x.net" }),
    ).toThrow("a Jira tracker needs its site (api), email and token (key_file)");
    const forge = forgeOf("forgejo", {
      ...{ api: "https://f/api/v1", repo: "o/r", cloneUrl: "https://f/o/r.git" },
      ...{
        protectedBranch: "main",
        mirror: "/tmp/none.git",
        token: "forge-token-0123456789",
        self: "bot",
      },
    });
    expect(forge).toBeInstanceOf(Forge);
  });

  test("a name no case knows, slipped past the type, is refused loudly", () => {
    const opts = { apiKey: "lin_api_0123456789abcdef", team: "ENG" };
    expect(() => trackerOf("youtrack" as "linear", opts)).toThrow(
      "there is no tracker client for youtrack",
    );
  });
});

describe("the tracker's keys", () => {
  const loop = {
    enabled: true,
    target: "example",
    mirror: "/var/lib/m.git",
    context_file: "/etc/s.md",
    author: { name: "a", email: "a@b.c" },
    ...{ max_jobs: 1, max_follow_ups: 1, max_deaths: 1, proposals_per_day: 0 },
    ...{ lease_minutes: 5, ci_start_minutes: 10, ci_max_minutes: 20, tick_seconds: 10 },
    ...{ poll_minutes: 5, sweep_minutes: 5 },
  };

  test("an app's sign-in carries the provider too", () => {
    const tracker = { provider: "linear", client_id: "c1", secret_file: "/etc/s" };
    expect(parseLoopConfig({ ...loop, tracker }).tracker).toEqual({
      provider: "linear",
      clientId: "c1",
      secretFile: "/etc/s",
    });
  });

  test("Jira takes its site, email and token file", () => {
    const tracker = {
      ...{ provider: "jira", key_file: "/etc/jira-token" },
      ...{ api: "https://example.atlassian.net", email: "bot@example.com" },
    };
    expect(parseLoopConfig({ ...loop, tracker }).tracker).toEqual({
      provider: "jira",
      keyFile: "/etc/jira-token",
      api: "https://example.atlassian.net",
      email: "bot@example.com",
    });
  });

  test.each([
    [{ api: undefined }, "dispatcher.loop.tracker.api must be the Jira site's https address"],
    [{ api: "http://example.atlassian.net" }, "must be the Jira site's https address"],
    [{ email: undefined }, "dispatcher.loop.tracker.email is missing or not usable"],
    [{ key_file: undefined }, "for jira takes key_file, api and email"],
    [{ client_id: "c1" }, "has a key_file and what an app signs in with"],
    [{ key_file: undefined, client_id: "c1", secret_file: "/etc/s" }, "for jira takes key_file"],
    [{ former_self: { user: "u1" } }, "for jira takes key_file, api and email"],
  ])("a Jira tracker without what it signs in with is refused: %o", (change, said) => {
    const tracker = {
      ...{ provider: "jira", key_file: "/etc/jira-token" },
      ...{ api: "https://example.atlassian.net", email: "bot@example.com" },
      ...change,
    };
    expect(() => parseLoopConfig({ ...loop, tracker })).toThrow(said);
  });

  test("an email is Jira's alone", () => {
    const tracker = { provider: "linear", key_file: "/etc/k", email: "a@b.c" };
    expect(() => parseLoopConfig({ ...loop, tracker })).toThrow(
      "dispatcher.loop.tracker.email is Jira's: linear takes none",
    );
  });

  test("a misspelled key is refused and named, not taken for one left out", () => {
    expect(() =>
      parseLoopConfig({ ...loop, tracker: { providr: "linear", key_file: "/etc/k" } }),
    ).toThrow("dispatcher.loop.tracker.providr is not a key of the tracker");
  });
});
