import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Answers, checkAnswers, checkConfig, main, memory } from "../af";
import { deleteIn, setIn } from "../yaml-edit";

let dir = "";
let said: string[] = [];
const say = (line: string) => {
  said.push(line);
};
const file = (f: string) => join(dir, f);
const read = (f: string) => readFileSync(file(f), "utf8");

/** What the tests read back of the files setup and config set write. */
interface Factory {
  forge_provider: string;
  forge_api: string;
  dispatcher: {
    loop: { target: string; tracker: unknown };
    secrets: { files: Record<string, unknown> };
  };
  workers: { template: { target: string } };
}
interface Target {
  forge_repo: string;
  clone_url: string;
  protected_branch: string;
  tracker: { team: string };
  decisions: { decider: string };
  ticket_classes: { enabled: boolean }[];
  proofs?: unknown;
}
const factoryOf = () => Bun.YAML.parse(read("factory.yaml")) as Factory;
const targetOf = (f: string) => Bun.YAML.parse(read(f)) as Target;

beforeEach(() => {
  // Only under test does cli.ts take AF_CONFIG_DIR; otherwise these would write config/ itself.
  if (process.env.NODE_ENV !== "test") throw new Error("run these with NODE_ENV=test");
  dir = mkdtempSync(join(tmpdir(), "af-cli-"));
  cpSync(join(import.meta.dir, "../../config"), dir, { recursive: true });
  process.env.AF_CONFIG_DIR = dir;
  said = [];
});
afterEach(() => {
  delete process.env.AF_CONFIG_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const linear: Answers = {
  target: "shop",
  forge: {
    provider: "github",
    api: "https://api.github.com",
    repo: "acme/shop",
    clone_url: "https://github.com/acme/shop.git",
    branch: "main",
    bot: "shop-bot",
  },
  tracker: {
    provider: "linear",
    client_id: "abc123",
    secret_file: "/etc/agent-factory/secrets/linear-app-client-secret",
    team: "SHOP",
  },
  decider: "00000000-0000-4000-8000-000000000002",
};
const JIRA_PERSON = "712020:0a1b2c3d-0000-4000-8000-000000000003";
const jira: Answers = {
  ...linear,
  tracker: {
    provider: "jira",
    site: "https://acme.atlassian.net/",
    email: "factory@acme.example",
    key_file: "/etc/agent-factory/secrets/jira-token",
    project: "SHOP",
  },
  decider: JIRA_PERSON,
};
const setup = (a: Answers) => {
  writeFileSync(file("answers.yaml"), Bun.YAML.stringify(a));
  return main(["setup", "--answers", file("answers.yaml")], say);
};
const WHOLE = "config/factory.yaml, profiles.yaml and the target, as the dispatcher reads them";

describe("af check", () => {
  test("reads the shipped example as the dispatcher does, with its context and cases", async () => {
    expect(await main(["check", "--offline"], say)).toBe(0);
    expect(said).toEqual([
      `ok    ${WHOLE}`,
      "ok    config/context/, as dispatcher:context builds it",
      "      3 rule files, 0 notes",
      "ok    config/benchmark/example.yaml and factory.yaml's benchmark",
      "      5 cases",
    ]);
  });

  test("names what is wrong in the context layer, and still reads the rest", async () => {
    writeFileSync(file("context/context.yaml"), "rules:\n  all: [rules/missing.md]\n");
    expect(await checkConfig(say)).toBe(false);
    expect(said).toContain(
      "FAIL  config/context/, as dispatcher:context builds it: config/context/rules/missing.md is not there",
    );
    expect(said).toContain(`ok    ${WHOLE}`);
  });

  test("finds what only the dispatcher's start would: a template for another target", async () => {
    const t = read("factory.yaml").replace(
      /(\n {2}template:\n(?:.*\n)*? {4}target: )example/,
      "$1other",
    );
    writeFileSync(file("factory.yaml"), t);
    writeFileSync(file("targets/other.yaml"), read("targets/example.yaml"));
    expect(await main(["check", "--offline"], say)).toBe(1);
    expect(said[0]).toContain("dispatcher.loop.target is not workers.template.target");
  });

  test("refuses a ticket class that has no profiles, as the dispatcher's start would", async () => {
    const before = read("targets/example.yaml");
    expect(
      await main(["config", "set", "targets/example.yaml", "ticket_classes.0.name", "ops"], say),
    ).toBe(1);
    expect(said.join("\n")).toContain("profiles.yaml has no profiles for the class ops of example");
    expect(read("targets/example.yaml")).toBe(before);
  });

  test("refuses a decider of the other tracker", async () => {
    await setup(linear);
    writeFileSync(
      file("targets/shop.yaml"),
      read("targets/shop.yaml").replace(linear.decider, JIRA_PERSON),
    );
    said = [];
    expect(await main(["check", "--offline"], say)).toBe(1);
    expect(said[0]).toContain("decider");
  });

  test("with the factory's config not reading, says what it did not check", async () => {
    writeFileSync(
      file("factory.yaml"),
      read("factory.yaml").replace("state_file: /var/lib", "state_file: var/lib"),
    );
    expect(await main(["check"], say)).toBe(1);
    expect(said).toContain(
      "FAIL  config/context/, as dispatcher:context builds it: not checked: the factory's config above does not read",
    );
    expect(said.at(-1)).toBe(
      "skip  the sign-in to the forge and the tracker: config/ does not read",
    );
  });

  test("finds a target file with a name no target can have, and a secret in a rule", async () => {
    writeFileSync(file("targets/Other_one.yaml"), read("targets/example.yaml"));
    writeFileSync(
      file("context/rules/working.md"),
      `${read("context/rules/working.md")}Use ${"AKIA"}${"Q3EGRZ7T2WXNPL5V"} here.\n`,
    );
    expect(await checkConfig(say)).toBe(false);
    expect(said.join("\n")).toContain(
      "FAIL  config/targets/Other_one.yaml: a target's file is named",
    );
    expect(said.join("\n")).toContain("context/rules/working.md: line");
    expect(said.join("\n")).not.toContain("Q3EGRZ");
  });

  test("online, reads each secret from the folder given, by its file name", async () => {
    const secrets = mkdtempSync(join(tmpdir(), "af-secrets-"));
    try {
      expect(await main(["check", "--secrets", secrets], say)).toBe(1);
      const lines = said.filter((l) => l.startsWith("FAIL"));
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain(join(secrets, "forge-agent-bot.token"));
      expect(lines[1]).toContain(join(secrets, "forge-agent-bot.token"));
      expect(lines[2]).toContain(join(secrets, "linear-app-client-secret"));
    } finally {
      rmSync(secrets, { recursive: true, force: true });
    }
  });

  test("online, refuses a forge token that is not the bot's", async () => {
    const secrets = mkdtempSync(join(tmpdir(), "af-secrets-"));
    const TOKEN = "an-example-forge-token";
    // The forge says who the token is: someone else than the bot the config names.
    const forge = Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/user" &&
        req.headers.get("authorization") === `token ${TOKEN}`
          ? Response.json({ login: "a-person" })
          : new Response("no", { status: 404 }),
    });
    try {
      writeFileSync(join(secrets, "forge-agent-bot.token"), `${TOKEN}\n`);
      const url = `http://127.0.0.1:${forge.port}`;
      expect(await main(["config", "set", "factory.yaml", "forge_api", url], say)).toBe(0);
      said = [];
      expect(await main(["check", "--secrets", secrets], say)).toBe(1);
      expect(said.find((l) => l.includes("the token is the bot's"))).toBe(
        "FAIL  forge: the token is the bot's, agent-bot: the token signs in as a-person, but dispatcher.webhooks.forge.self is agent-bot: the factory would take its own doings for a person's",
      );
    } finally {
      forge.stop(true);
      rmSync(secrets, { recursive: true, force: true });
    }
  });

  test("--secrets needs a folder", async () => {
    await expect(main(["check", "--secrets"], say)).rejects.toThrow("--secrets needs a folder");
  });
});

describe("af setup", () => {
  test("writes the factory's settings, a target and its cases from the example, for Linear and GitHub", async () => {
    const files = read("factory.yaml");
    expect(await setup(linear)).toBe(0);
    const factory = factoryOf();
    expect(factory.forge_provider).toBe("github");
    expect(factory.forge_api).toBe("https://api.github.com");
    expect(factory.dispatcher.loop.target).toBe("shop");
    expect(factory.workers.template.target).toBe("shop");
    expect(factory.dispatcher.loop.tracker).toEqual({
      provider: "linear",
      client_id: "abc123",
      secret_file: "/etc/agent-factory/secrets/linear-app-client-secret",
    });
    const target = targetOf("targets/shop.yaml");
    expect([target.forge_repo, target.clone_url, target.protected_branch]).toEqual([
      "acme/shop",
      "https://github.com/acme/shop.git",
      "main",
    ]);
    expect(target.tracker.team).toBe("SHOP");
    expect(target.decisions.decider).toBe(linear.decider);
    // The example's comments are kept, to be read when it is made the repo's own.
    expect(read("targets/shop.yaml")).toContain("# Which tickets agents take on.");
    expect(read("benchmark/shop.yaml")).toBe(read("benchmark/example.yaml"));
    // The tracker's secret has the name it had: the list whose age is watched stays as it was.
    expect(factory.dispatcher.secrets.files).toEqual(
      (Bun.YAML.parse(files) as Factory).dispatcher.secrets.files,
    );
    said = [];
    expect(await main(["check", "--offline"], say)).toBe(0);
    expect(said).toContain("ok    config/benchmark/shop.yaml and factory.yaml's benchmark");
  });

  test("changes only the lines of what it was told, and every other line stays as written", async () => {
    const [factoryWas, targetWas] = [read("factory.yaml"), read("targets/example.yaml")];
    expect(await setup(linear)).toBe(0);
    const changed = (before: string, after: string) => {
      const [a, b] = [before.split("\n"), after.split("\n")];
      expect(b.length).toBe(a.length);
      return b.filter((line, i) => line !== a[i]).map((line) => line.trim());
    };
    expect(changed(factoryWas, read("factory.yaml"))).toEqual([
      "forge_api: https://api.github.com",
      expect.stringMatching(/^forge_provider: github(\s|$)/),
      "forge: { secret_file: /etc/agent-factory/secrets/forge-webhook.secret, self: shop-bot }",
      expect.stringMatching(/^target: shop(\s|$)/),
      "client_id: abc123",
      "mirror: /var/lib/agent-factory/mirrors/shop.git",
      "author: { name: shop-bot, email: shop-bot@users.noreply.github.com }",
      expect.stringMatching(/^target: shop(\s|$)/),
    ]);
    // Less the example's proofs, which name the example repo's files.
    expect(changed(deleteIn(targetWas, ["proofs"]), read("targets/shop.yaml"))).toEqual([
      expect.stringMatching(/^forge_repo: acme\/shop(\s|$)/),
      expect.stringMatching(/^clone_url: https:\/\/github\.com\/acme\/shop\.git(\s|$)/),
      expect.stringMatching(/^team: SHOP(\s|$)/),
      expect.stringMatching(/^decider: 00000000-0000-4000-8000-000000000002(\s|$)/),
    ]);
  });

  test("for Jira writes its site without a slash at the end, and puts its token in the watched list", async () => {
    const was = factoryOf().dispatcher.secrets.files["linear-app-client-secret"];
    expect(await setup(jira)).toBe(0);
    const factory = factoryOf();
    expect(factory.dispatcher.loop.tracker).toEqual({
      provider: "jira",
      key_file: "/etc/agent-factory/secrets/jira-token",
      api: "https://acme.atlassian.net",
      email: "factory@acme.example",
    });
    const files = factory.dispatcher.secrets.files;
    expect(files["jira-token"]).toEqual(was);
    expect(files["linear-app-client-secret"]).toBeUndefined();
    said = [];
    expect(await main(["check", "--offline"], say)).toBe(0);
  });

  test("leaves the example's live proofs out of a new target, and says what they need", async () => {
    expect(targetOf("targets/example.yaml").proofs).toBeDefined();
    expect(await setup(linear)).toBe(0);
    expect(targetOf("targets/shop.yaml").proofs).toBeUndefined();
    expect(said.join("\n")).toContain("The live proofs need a proofs: section");
  });

  test("for Jira, with its token listed already, only takes the other tracker's entry out", async () => {
    const files = ["dispatcher", "secrets", "files"];
    const was = factoryOf().dispatcher.secrets.files["linear-app-client-secret"];
    writeFileSync(
      file("factory.yaml"),
      setIn(read("factory.yaml"), [...files, "jira-token"], { owner: "alice", max_days: 90 }),
    );
    expect(await setup(jira)).toBe(0);
    const listed = factoryOf().dispatcher.secrets.files;
    expect(listed["jira-token"]).toEqual({ owner: "alice", max_days: 90 });
    expect(listed["linear-app-client-secret"]).toBeUndefined();
    expect(was).toBeDefined();
  });

  test("names each answer that is missing or not one it knows, and writes nothing", async () => {
    const before = read("factory.yaml");
    const { bot: _, ...forge } = linear.forge;
    writeFileSync(
      file("answers.yaml"),
      Bun.YAML.stringify({ ...linear, forge: { ...forge, provider: "gitlab" }, decider: "" }),
    );
    await expect(main(["setup", "--answers", file("answers.yaml")], say)).rejects.toThrow(
      "the answers are not complete:\ndecider is missing\nforge.provider must be one of forgejo, github\nforge.bot is missing",
    );
    expect(read("factory.yaml")).toBe(before);
    expect(() => checkAnswers("x")).toThrow("the answers must be a map");
  });

  test("writes nothing when an answer is wrong", async () => {
    const before = read("factory.yaml");
    await expect(setup({ ...linear, decider: "someone" })).rejects.toThrow("decider");
    expect(read("factory.yaml")).toBe(before);
    expect(existsSync(file("targets/shop.yaml"))).toBe(false);
    expect(existsSync(file("benchmark/shop.yaml"))).toBe(false);
  });

  test("never writes over a target, nor names one example", async () => {
    await setup(linear);
    await expect(setup(linear)).rejects.toThrow("config/targets/shop.yaml is there already");
    await expect(setup({ ...linear, target: "example" })).rejects.toThrow("name the target");
    await expect(setup({ ...linear, target: "Shop" })).rejects.toThrow(
      "letters, digits and dashes",
    );
  });
});

describe("af config", () => {
  test("shows a setting, or the whole file, and says when there is none", async () => {
    expect(await main(["config", "show", "targets/example.yaml", "tracker.team"], say)).toBe(0);
    expect(said).toEqual(["ENG"]);
    said = [];
    expect(
      await main(["config", "show", "targets/example.yaml", "ticket_classes.0.name"], say),
    ).toBe(0);
    expect(said).toEqual(["small-backend-fix"]);
    said = [];
    expect(await main(["config", "show", "targets/example.yaml", "no.such"], say)).toBe(1);
    expect(said).toEqual(["config/targets/example.yaml has no no.such"]);
  });

  test("changes a setting and keeps the comments, only when all of config/ still reads", async () => {
    expect(
      await main(
        ["config", "set", "targets/example.yaml", "ticket_classes.1.enabled", "false"],
        say,
      ),
    ).toBe(0);
    expect(targetOf("targets/example.yaml").ticket_classes[1]?.enabled).toBe(false);
    expect(read("targets/example.yaml")).toContain("# Which tickets agents take on.");
    const before = read("context/context.yaml");
    said = [];
    expect(
      await main(["config", "set", "context/context.yaml", "memory.most_bytes", "-5"], say),
    ).toBe(1);
    expect(said[0]).toBe("not changed: with that, config/ does not read:");
    expect(said.join("\n")).toContain("memory.most_bytes must be");
    expect(read("context/context.yaml")).toBe(before);
  });

  test("refuses what the dispatcher's start would: another target than the template's", async () => {
    writeFileSync(file("targets/other.yaml"), read("targets/example.yaml"));
    const before = read("factory.yaml");
    expect(
      await main(["config", "set", "factory.yaml", "dispatcher.loop.target", "other"], say),
    ).toBe(1);
    expect(said.join("\n")).toContain("dispatcher.loop.target is not workers.template.target");
    expect(read("factory.yaml")).toBe(before);
  });

  test("refuses a decider in the target that the factory's tracker cannot have", async () => {
    const before = read("targets/example.yaml");
    expect(
      await main(["config", "set", "targets/example.yaml", "decisions.decider", JIRA_PERSON], say),
    ).toBe(1);
    expect(said.join("\n")).toContain("decider");
    expect(read("targets/example.yaml")).toBe(before);
  });

  test("settings that must agree are changed together, and each alone is refused", async () => {
    writeFileSync(file("targets/other.yaml"), read("targets/example.yaml"));
    writeFileSync(file("benchmark/other.yaml"), read("benchmark/example.yaml"));
    const set = ["factory.yaml", "dispatcher.loop.target", "other"];
    expect(await main(["config", "set", ...set], say)).toBe(1);
    said = [];
    expect(
      await main(
        ["config", "set", ...set, "factory.yaml", "workers.template.target", "other"],
        say,
      ),
    ).toBe(0);
    expect(factoryOf().dispatcher.loop.target).toBe("other");
    expect(factoryOf().workers.template.target).toBe("other");
  });

  test("refuses benchmark settings that the benchmark would refuse", async () => {
    const before = read("factory.yaml");
    expect(await main(["config", "set", "factory.yaml", "benchmark.worse_below", "0.7"], say)).toBe(
      1,
    );
    expect(said.join("\n")).toContain("benchmark.worse_below");
    expect(read("factory.yaml")).toBe(before);
  });

  test("refuses a file nothing checks, and the benchmark's results", async () => {
    writeFileSync(file("benchmark/other.yaml"), read("benchmark/example.yaml"));
    await expect(
      main(["config", "set", "benchmark/other.yaml", "cases.0.title", "x"], say),
    ).rejects.toThrow("config/benchmark/other.yaml: nothing the dispatcher reads");
    writeFileSync(file("benchmark/results.json"), JSON.stringify({ played: [], proven: [] }));
    await expect(
      main(["config", "set", "benchmark/results.json", "played", "[]"], say),
    ).rejects.toThrow("written by the benchmark's commands");
  });

  test("a value takes the kind of the one it replaces, and a new key needs --new", async () => {
    expect(await main(["config", "set", "targets/example.yaml", "test_jobs", "0123"], say)).toBe(0);
    expect(read("targets/example.yaml")).toContain('test_jobs: "0123"');
    await expect(
      main(["config", "set", "factory.yaml", "dispatcher.loop.max_job", "3"], say),
    ).rejects.toThrow(
      "config/factory.yaml has no dispatcher.loop.max_job: check its name, or add --new",
    );
  });

  test("stays inside config/", async () => {
    await expect(main(["config", "show", "../package.json"], say)).rejects.toThrow(
      "is not a file under config/",
    );
    await expect(main(["config", "set", "/etc/x.yaml", "a", "1"], say)).rejects.toThrow(
      "is not a file under config/",
    );
  });
});

describe("af memory", () => {
  const stdin = (text: string) => async () => text;
  const at = new Date(Date.UTC(2027, 0, 2, 3, 4, 5));

  test("a note is proposed, listed, and kept only when accepted, named by when", async () => {
    expect(
      await memory(
        ["add", "--classes", "small-backend-fix", "Run", "migrations", "from", "main"],
        say,
        stdin("Number them from main's highest."),
      ),
    ).toBe(0);
    expect(said).toEqual(["proposed: config/context/memory/inbox/run-migrations-from-main.md"]);
    said = [];
    await memory(["list"], say, stdin(""));
    expect(said).toContain(
      "proposed  inbox/run-migrations-from-main.md: Run migrations from main (small-backend-fix)",
    );
    said = [];
    expect(await memory(["accept", "run-migrations-from-main.md"], say, stdin(""), () => at)).toBe(
      0,
    );
    const kept = "2027-01-02T03-04-05-run-migrations-from-main.md";
    expect(existsSync(file(`context/memory/${kept}`))).toBe(true);
    expect(existsSync(file("context/memory/inbox/run-migrations-from-main.md"))).toBe(false);
    said = [];
    await memory(["list"], say, stdin(""));
    expect(said).toContain(`kept      ${kept}: Run migrations from main (small-backend-fix)`);
  });

  test("a note says something, has a one-line title, and is not written over", async () => {
    await expect(memory(["add"], say, stdin("x"))).rejects.toThrow("usage");
    await expect(memory(["add", "T", "--classes"], say, stdin("x"))).rejects.toThrow("usage");
    await expect(memory(["add", "T"], say, stdin("  "))).rejects.toThrow("a note says something");
    await expect(memory(["add", "T\nclasses: web"], say, stdin("x"))).rejects.toThrow(
      "one line each",
    );
    await memory(["add", "Same"], say, stdin("one"));
    await expect(memory(["add", "Same"], say, stdin("two"))).rejects.toThrow("there already");
    // A title of no ASCII letters still names a file.
    await memory(["add", "日本"], say, stdin("one"));
    expect(said.at(-1)).toMatch(/inbox\/note\.md$/);
  });

  test("a class the target does not have is refused, when proposed and when accepted", async () => {
    await expect(
      memory(["add", "T", "--classes", "smal-backend-fix"], say, stdin("x")),
    ).rejects.toThrow("smal-backend-fix: no ticket class of the target");
    writeFileSync(
      file("context/memory/inbox/hand.md"),
      "---\ntitle: By hand\nclasses: nope\n---\nSays this.\n",
    );
    await expect(memory(["accept", "hand.md"], say, stdin(""))).rejects.toThrow(
      "nope: no ticket class",
    );
  });

  test("only a proposed note is accepted", async () => {
    await expect(memory(["accept", "nothing.md"], say, stdin(""))).rejects.toThrow(
      "no proposed note",
    );
    await expect(memory(["accept", "../context.yaml"], say, stdin(""))).rejects.toThrow(
      "no proposed note",
    );
    await expect(memory(["accept", "README.md"], say, stdin(""))).rejects.toThrow(
      "no proposed note",
    );
    // Any other file would be kept and never reach an agent.
    writeFileSync(file("context/memory/inbox/plain.txt"), "---\ntitle: T\n---\nSays this.\n");
    await expect(memory(["accept", "plain.txt"], say, stdin(""))).rejects.toThrow(
      "no proposed note",
    );
  });
});

test("an unknown command shows how to use it", async () => {
  expect(await main(["what"], say)).toBe(2);
  expect(said[0]).toContain("usage: af setup");
});
