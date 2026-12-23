import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { graphFirstHooks } from "../graph-first";
import { selftest } from "../selftest";
import { agentSettings, requiredRules } from "../settings";

const config = new URL("../../../../config/", import.meta.url).pathname;
const agentsIn = async (file: string) =>
  (Bun.YAML.parse(await Bun.file(config + file).text()) as { agents?: unknown }).agents;
const REQUIRED = requiredRules("claude-code");
const agents = (deny: unknown) => ({ "claude-code": { deny } });
const denied = (factory: unknown, target?: unknown): string[] =>
  JSON.parse(agentSettings("claude-code", factory, target).text).permissions.deny;
const codex = (deny: unknown) => ({ codex: { deny } });
const CODEX = requiredRules("codex");
interface Toml {
  rules: {
    prefix_rules: { pattern: { token: string }[]; decision: string; justification: string }[];
  };
}
const prefixes = (factory: unknown, target?: unknown) =>
  (Bun.TOML.parse(agentSettings("codex", factory, target).text) as Toml).rules.prefix_rules;
const opencode = (deny: unknown) => ({ opencode: { deny } });
const OPENCODE = requiredRules("opencode");
type Permission = Record<string, string | Record<string, string>>;
const permission = (factory: unknown, target?: unknown): Permission =>
  JSON.parse(agentSettings("opencode", factory, target).text).permission;

describe("a rule", () => {
  const rules = (rule: unknown) => denied(agents([...REQUIRED, rule]));

  test.each([
    "Artifact",
    "Bash(gh *)",
    "Bash(* --force)",
    "Read(//root/**)",
    "Edit(~/.ssh/**)",
    "WebFetch(domain:*.example.com)",
  ])("%s is taken", (rule) => {
    expect(rules(rule)).toContain(rule);
  });

  test.each([
    "",
    7,
    null,
    [["Artifact"]],
    "git push",
    "artifact",
    "EndConversation",
    "Read",
    "Bash",
    "Bash()",
    "Bash( x)",
    "Bash(command:rm *)",
    "Bash(command : rm *)",
    "Bash(git:* push)",
    "Bash(ls) x)",
    "Grep(//x)",
    "Write(//x)",
    "Read(x)",
    "Read(./x)",
    "Read(/x)",
    "Read(//**)",
    "Read(//x/../y)",
    "Edit(//x/{a,b}/**)",
    "Edit(//x/[a/**)",
    "Read(//x\\)",
    "Bash(*)",
    "Bash(x )",
    "Bash(git push\n)",
    "Bash(git {push,fetch} *)",
    "WebFetch(domain:.example.com)",
    "WebFetch(domain:*)",
    "Read(!//x)",
    "Read(./!x)",
    "Edit(file_path://x)",
    "WebFetch(example.com)",
    "WebFetch(domain:)",
    "WebSearch(x)",
    "mcp__a__b(x)",
    "Artifact ",
    "Artifact\nArtifact",
  ])("%j is refused", (rule) => {
    expect(() => rules(rule)).toThrow(`not a rule to rely on: ${JSON.stringify(rule)}`);
  });
});

describe("a rule of codex", () => {
  const rules = (rule: unknown) => prefixes(codex([...CODEX, rule]));

  test.each([
    "git push",
    "gh",
    "git commit --no-verify",
    "npm publish --tag=x",
    "/usr/bin/git push",
  ])("%s is taken word by word", (rule) => {
    expect(rules(rule)).toContainEqual({
      pattern: rule.split(" ").map((token) => ({ token })),
      decision: "forbidden",
      justification: "not for an agent of the factory",
    });
  });

  test.each([
    "",
    7,
    null,
    [["gh"]],
    "git",
    "bash",
    "bun",
    "/usr/bin/git",
    // What it runs every command with.
    "bash -lc",
    "/bin/bash -lc",
    "sh -c x",
    "env",
    "git  push",
    " gh",
    "gh ",
    "git push *",
    "Bash(gh *)",
    'gh"',
    "gh\\",
    "gh\ngit",
    "gh\n",
  ])("%j is refused", (rule) => {
    expect(() => rules(rule)).toThrow(`codex.deny: not a rule to rely on: ${JSON.stringify(rule)}`);
  });
});

describe("a rule of opencode", () => {
  const rules = (rule: unknown) => permission(opencode([...OPENCODE, rule]));

  test.each([
    ["bash(npm publish *)", "bash", "npm publish *"],
    ["bash(* --force)", "bash", "* --force"],
    ["edit(*.env)", "edit", "*.env"],
    ["edit(../graph/*)", "edit", "../graph/*"],
    ["external_directory(/root/*)", "external_directory", "/root/*"],
    ["external_directory(~/.ssh/*)", "external_directory", "~/.ssh/*"],
  ])("%s is taken", (rule, tool, pattern) => {
    expect(rules(rule)[tool]).toHaveProperty([pattern], "deny");
  });

  // It would not start with a pattern for these.
  test.each(["webfetch", "websearch", "skill"])("%s is taken as a whole", (rule) => {
    expect(rules(rule)[rule]).toBe("deny");
  });

  test.each([
    "",
    7,
    null,
    [["webfetch"]],
    "git push",
    "bash",
    "edit",
    "external_directory",
    "bash()",
    "bash(*)",
    "bash( x)",
    "bash(x )",
    "bash(git *)",
    "bash(bun*)",
    "bash(bash *)",
    "bash(/usr/bin/env *)",
    "bash(git push\n)",
    "bash(git {push,fetch} *)",
    "bash(git pus?)",
    // It would look for the home directory's path in a command that has none.
    "bash(~/bin/x *)",
    "bash($HOME/bin/x *)",
    "Bash(gh *)",
    "edit(*)",
    // Not from the repository's root, so it would match nothing.
    "edit(/workspace/.context/*)",
    "edit(~/.ssh/*)",
    "edit($HOME/.ssh/*)",
    "edit(./.context/*)",
    "edit(.context/../x)",
    "external_directory(*)",
    "external_directory(/*)",
    "external_directory(root/*)",
    // It asks for the folder and what is in it.
    "external_directory(/root)",
    "external_directory(/x/../root/*)",
    "webfetch(example.com)",
    "webfetch(*)",
    "read(/root/*)",
    "constructor",
    "webfetch ",
    "webfetch\nwebfetch",
  ])("%j is refused", (rule) => {
    expect(() => rules(rule)).toThrow(
      `opencode.deny: not a rule to rely on: ${JSON.stringify(rule)}`,
    );
  });
});

test("the configuration has the rules, and the target adds to them", async () => {
  const factory = await agentsIn("factory.yaml");
  const base = denied(factory);
  expect(base).toEqual(expect.arrayContaining([...REQUIRED, "WebFetch(domain:pastebin.com)"]));
  const targets = [...new Glob("*.yaml").scanSync(`${config}targets`)];
  expect(targets).toContain("example.yaml");
  for (const file of targets)
    expect(denied(factory, await agentsIn(`targets/${file}`))).toEqual(
      expect.arrayContaining(base),
    );
  expect(denied(factory, await agentsIn("targets/example.yaml"))).toContain(
    "Edit(//workspace/.githooks/**)",
  );
});

test("every usual way to a commit without hooks is denied", async () => {
  const rules = denied(await agentsIn("factory.yaml")).filter((r) => r.startsWith("Bash("));
  // As documented: a last " *" also matches nothing, if it is the rule's only one.
  const isDenied = (command: string) =>
    rules.some((rule) => {
      const words = rule.slice(5, -1);
      const isOnly = words.endsWith(" *") && words.split("*").length === 2;
      const source = words.split("*").map(RegExp.escape).join(".*");
      return new RegExp(`^${source}$`).test(command) || (isOnly && command === words.slice(0, -2));
    });
  for (const flag of ["--no-verify", "-n"])
    for (const command of [`${flag}`, `${flag} -m x`, `-m x ${flag}`, `-a ${flag} -m x`])
      expect([command, isDenied(`git commit ${command}`)]).toEqual([command, true]);
  for (const command of ["git commit -m x", "git status", "git remote -v", "bun test"])
    expect([command, isDenied(command)]).toEqual([command, false]);
});

test("codex is denied the same commands, as far as it has rules for them", async () => {
  const factory = await agentsIn("factory.yaml");
  const words = prefixes(factory).map(({ pattern }) => pattern.map((p) => p.token).join(" "));
  expect(CODEX).toEqual(["git push", "gh", "git config"]);
  expect(words).toEqual(expect.arrayContaining([...CODEX]));
  // Those of claude-code that are the first words of a command.
  const same = denied(factory).flatMap((r) => r.match(/^Bash\(([^*]+) \*\)$/)?.[1] ?? []);
  expect(same.length).toBeGreaterThan(5);
  expect(words.toSorted()).toEqual(same.toSorted());
  // The target says nothing of it, and takes nothing away.
  const target = await agentsIn("targets/example.yaml");
  expect(prefixes(factory, target)).toEqual(prefixes(factory));
});

test("opencode is denied the same as claude-code, as far as it has rules for it", async () => {
  const factory = await agentsIn("factory.yaml");
  const target = await agentsIn("targets/example.yaml");
  const { bash, edit, external_directory, ...whole } = permission(factory, target);
  expect(whole).toEqual({ webfetch: "deny", websearch: "deny" });
  expect(Object.keys(edit ?? {})).toEqual(["*.git/*", ".context/*", "../graph/*", ".githooks/*"]);
  expect(Object.keys(external_directory ?? {})).toEqual(["/root/*", "/proc/*", "~/.ssh/*"]);
  // As it matches: a " *" at the end is also nothing.
  const isDenied = (command: string) =>
    Object.keys(bash ?? {}).some((pattern) => {
      const source = pattern.split("*").map(RegExp.escape).join(".*");
      return new RegExp(`^${source.replace(/(?:\\x20| )\.\*$/, "( .*)?")}$`, "s").test(command);
    });
  for (const rule of denied(factory).flatMap((r) => r.match(/^Bash\((.+)\)$/)?.[1] ?? []))
    for (const between of ["-m x", ""]) {
      const command = rule.replaceAll("*", between).trim();
      expect([command, isDenied(command)]).toEqual([command, true]);
    }
  for (const command of ["git commit -m x", "git status", "git remote -v", "bun test", "ghx"])
    expect([command, isDenied(command)]).toEqual([command, false]);
});

test("the file holds the rules and the graph-first hook, and nothing else", () => {
  expect(agentSettings("claude-code", agents(REQUIRED))).toEqual({
    file: "/etc/claude-code/managed-settings.json",
    text: JSON.stringify({ permissions: { deny: REQUIRED }, hooks: graphFirstHooks() }, null, 2),
  });
  const { file, text } = agentSettings("codex", codex(CODEX));
  expect(file).toBe("/etc/codex/requirements.toml");
  // Another key or table it would take without a word, and not do what it says.
  expect(Object.keys(Bun.TOML.parse(text))).toEqual(["rules"]);
  expect(prefixes(codex(CODEX))).toHaveLength(CODEX.length);
  expect(agentSettings("opencode", opencode([...OPENCODE, "webfetch"]))).toEqual({
    file: "/etc/opencode/opencode.json",
    text: JSON.stringify(
      {
        permission: {
          bash: { "git push *": "deny", "gh *": "deny", "git config *": "deny" },
          edit: { "*.git/*": "deny", ".context/*": "deny" },
          webfetch: "deny",
        },
      },
      null,
      2,
    ),
  });
});

test("an agent without rules does not start, nor one whose neighbour's are wrong", () => {
  for (const agent of ["other", "constructor"])
    expect(() => agentSettings(agent, agents(REQUIRED))).toThrow(`no deny rules for ${agent}`);
  expect(() => agentSettings("codex", { ...codex(CODEX), ...agents(["x"]) })).toThrow(
    "claude-code.deny: not a rule",
  );
  expect(() => agentSettings("codex", agents(REQUIRED))).toThrow("the deny rules of codex lack");
});

describe("selftest", () => {
  test("passes", () => expect(selftest()).toEqual([]));

  test("fails when a broken configuration is not refused", () => {
    const lax = selftest((agent, factory, target) => {
      try {
        return agentSettings(agent, factory, target);
      } catch {
        return agentSettings(agent, {
          ...agents(REQUIRED),
          ...codex(CODEX),
          ...opencode(OPENCODE),
        });
      }
    });
    const planted = 9;
    expect(lax).toHaveLength(3 * planted + REQUIRED.length + CODEX.length + OPENCODE.length);
    expect(lax.every((l) => / started with /.test(l))).toBe(true);
  });

  test("fails when a rule does not forbid", () => {
    const asks = selftest((agent, factory, target) => {
      const { file, text } = agentSettings(agent, factory, target);
      return {
        file,
        text: text.replaceAll("forbidden", "prompt").replaceAll(': "deny"', ': "ask"'),
      };
    });
    // Those of claude-code are a list, with no word for what a rule does.
    expect(asks).toHaveLength(8);
  });

  test("fails when the target's rules are left out, or stand alone", () => {
    const wrong = selftest((agent, factory, target) => {
      agentSettings(agent, factory, target);
      return agentSettings(agent, factory);
    });
    // Two for each agent: the rule is added alone, and beside one that was there.
    expect(wrong.map((w) => w.split(" with ")[0])).toEqual([
      ...["claude-code", "claude-code"],
      ...["codex", "codex"],
      ...["opencode", "opencode"],
    ]);
    expect(
      selftest((agent, factory, target) => {
        const built = agentSettings(agent, factory, target);
        if (agent !== "claude-code") return built;
        const deny = denied(factory, target).slice(target ? REQUIRED.length : 0);
        return { ...built, text: JSON.stringify({ permissions: { deny } }) };
      }),
    ).toHaveLength(3);
  });
});
