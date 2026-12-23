/**
 * The settings an agent's CLI starts with in a worker (architecture 7.3). The
 * factory's and the target's configuration give deny rules and nothing else:
 * claude-code can drop a whole settings file over one value of the wrong type,
 * and a plugin may allow what a rule denies.
 */
import { graphFirstHooks } from "./graph-first";

interface Rules {
  /** Where the CLI reads them on Linux; nothing that the agent can write outranks that file. */
  file: string;
  /** Rules that the configuration must hold. The agent does not start without them. */
  required: readonly string[];
  isUsable(rule: string): boolean;
  text(deny: readonly string[]): string;
}

/** Tools that a rule may name as a whole: those of claude-code 2.1.346 a run could use, less what it needs. */
const TOOLS = new Set(
  `Agent Artifact AskUserQuestion CronCreate EnterPlanMode EnterWorktree Monitor PushNotification
   RemoteTrigger ReportFindings ScheduleWakeup SendFeedback SendMessage SendUserFile
   ShareOnboardingGuide Skill Task WebFetch WebSearch Workflow`.split(/\s+/),
);
/**
 * The forms of a pattern this takes. claude-code has more, but it starts all
 * the same with a rule it cannot apply, so nothing doubtful gets through: a
 * path from the root or the home only (`/x` is beside the settings file), no
 * `:`, which makes a parameter or a prefix of what stands before it, no
 * braces, brackets or `..`, which match only themselves or nothing, and none
 * that takes a whole tool the agent needs.
 */
const PATTERN = new RegExp(
  `^(?:${[
    /Bash\((?=.*\w)(?! )[^:(){}[\]\\\n]+(?<! )\)/,
    /(?:Read|Edit)\((?:\/\/|~\/)(?=.*\w)(?!.*\.\.)[^\s:(){}[\]\\]+\)/,
    /WebFetch\(domain:(?:\*\.)?\w[\w.-]*\)/,
  ]
    .map((r) => r.source)
    .join("|")})$`,
);
/** The first words of a command, as plain as codex compares them: one by one, and no patterns. */
const PREFIX = /^[\w./-]+(?: [\w./=-]+)*$/;
/**
 * Whether a rule would leave an agent unable to work: one for what runs its
 * commands, whatever follows, or for the whole of git or bun. A slip only, so
 * it does not know every command that an agent may need.
 */
function isTooWide(rule: string): boolean {
  const [command = "", ...rest] = rule.split(" ");
  const name = command.split("/").at(-1) ?? "";
  return (
    ["bash", "sh", "env"].includes(name) || (rest.length === 0 && ["git", "bun"].includes(name))
  );
}

/**
 * What opencode can apply: a tool as a whole, or a tool and a pattern in which
 * `*` is any text. It matches a command as it is written, the path of an edit
 * from the repository's root, and any other folder by its full path and `/*`.
 * It puts the home directory in the place of a `~` or `$HOME` that a pattern
 * begins with, so in the first two such a pattern would match nothing.
 */
const OPENCODE = new RegExp(
  `^(?:${[
    /(webfetch|websearch|skill)/,
    /(bash)\(((?=.*\w)(?![ ~$])[^(){}[\]\\\n?]+(?<! ))\)/,
    /(edit)\(((?:\.\.\/)*(?=.*\w)(?![/~$]|\.\/)(?!.*\.\.)[^\s(){}[\]\\?]+)\)/,
    /(external_directory)\((~?\/(?=.*\w)(?!.*\.\.)[^\s(){}[\]\\?]+\/\*)\)/,
  ]
    .map((r) => r.source)
    .join("|")})$`,
);
/** The tool of a rule and its pattern; undefined for one that it would not keep to. */
function opencodeRule(rule: string): [tool: string, pattern: string] | undefined {
  const [tool, pattern = "*"] = OPENCODE.exec(rule)?.slice(1).filter(Boolean) ?? [];
  if (!tool) return undefined;
  const command = pattern.replaceAll("*", " ").trim().replace(/\s+/g, " ");
  return tool === "bash" && isTooWide(command) ? undefined : [tool, pattern];
}

const AGENTS: Readonly<Record<string, Rules>> = {
  "claude-code": {
    file: "/etc/claude-code/managed-settings.json",
    required: [
      "Bash(git push *)",
      "Bash(gh *)",
      "Bash(git config *)",
      "Edit(//workspace/**/.git/**)",
      "Edit(//workspace/.context/**)",
      "Artifact",
      "RemoteTrigger",
    ],
    isUsable: (rule) => TOOLS.has(rule) || PATTERN.test(rule),
    // No blockReadsOutsideWorkingDirectories: in a run without a person it also
    // refuses a shell command it cannot trace, such as any with a subshell.
    // The graph comes first (graph-first.ts): a search of the source for a name waits for it.
    text: (deny) => JSON.stringify({ permissions: { deny }, hooks: graphFirstHooks() }, null, 2),
  },
  // It has rules for commands only, and looks for the words at the start of one.
  codex: {
    file: "/etc/codex/requirements.toml",
    required: ["git push", "gh", "git config"],
    isUsable: (rule) => PREFIX.test(rule) && !isTooWide(rule),
    text: (deny) => {
      const rules = deny.map((rule) => {
        const words = rule.split(" ").map((word) => `{ token = "${word}" }`);
        return `  { pattern = [${words.join(", ")}], decision = "forbidden", justification = "not for an agent of the factory" },\n`;
      });
      return `[rules]\nprefix_rules = [\n${rules.join("")}]\n`;
    },
  },
  // The adapter has it read no other settings: theirs could allow again what these deny.
  opencode: {
    file: "/etc/opencode/opencode.json",
    required: [
      "bash(git push *)",
      "bash(gh *)",
      "bash(git config *)",
      "edit(*.git/*)",
      "edit(.context/*)",
    ],
    isUsable: (rule) => opencodeRule(rule) !== undefined,
    text: (deny) => {
      const permission: Record<string, "deny" | Record<string, "deny">> = {};
      for (const [tool, pattern] of deny.flatMap((rule) => [opencodeRule(rule) ?? []])) {
        if (!tool || !pattern) continue;
        const patterns = permission[tool];
        // Some tools take no patterns, so a whole one is written without.
        if (pattern === "*") permission[tool] = "deny";
        else if (typeof patterns === "object") patterns[pattern] = "deny";
        else permission[tool] = { [pattern]: "deny" };
      }
      return JSON.stringify({ permission }, null, 2);
    },
  },
};

/** An object of the configuration; another key in it is a mistake that would go unseen. */
function only(value: unknown, keys: readonly string[], at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${at} must have the key ${keys.join(" or ")}`);
  const other = Object.keys(value).find((k) => !keys.includes(k));
  if (other !== undefined) throw new Error(`${at} has the unknown key ${other}`);
  return value as Record<string, unknown>;
}

/** The deny rules of every agent in the `agents` of one configuration file. */
function denyOf(agents: unknown, file: string): Record<string, string[]> {
  const at = `${file}: agents`;
  const all = Object.entries(only(agents, Object.keys(AGENTS), at)).map(([id, settings]) => {
    const { deny } = only(settings, ["deny"], `${at}.${id}`);
    if (!Array.isArray(deny)) throw new Error(`${at}.${id}.deny must be a list`);
    for (const rule of deny)
      if (typeof rule !== "string" || !AGENTS[id]?.isUsable(rule))
        throw new Error(`${at}.${id}.deny: not a rule to rely on: ${JSON.stringify(rule)}`);
    return [id, deny];
  });
  return Object.fromEntries(all);
}

/**
 * The settings file of an agent's CLI, from the `agents` of config/factory.yaml
 * and, if it has any, of the target's file. The target's rules are added to the
 * factory's. There is no other way to a settings file, so an agent whose rules
 * are wrong does not start.
 */
export function agentSettings(
  agent: string,
  factory: unknown,
  target?: unknown,
): { file: string; text: string } {
  const rules = Object.hasOwn(AGENTS, agent) && AGENTS[agent];
  if (!rules) throw new Error(`there are no deny rules for ${agent}`);
  const base = denyOf(factory, "factory.yaml")[agent] ?? [];
  const added = target === undefined ? [] : (denyOf(target, "the target's file")[agent] ?? []);
  const deny = [...new Set([...base, ...added])];
  const missing = rules.required.filter((rule) => !deny.includes(rule));
  if (missing.length > 0)
    throw new Error(
      `the deny rules of ${agent} lack ${missing.map((r) => JSON.stringify(r)).join(", ")}`,
    );
  return { file: rules.file, text: rules.text(deny) };
}

/** For the selftest: what each agent's configuration must hold. */
export const requiredRules = (agent: string): readonly string[] => AGENTS[agent]?.required ?? [];
