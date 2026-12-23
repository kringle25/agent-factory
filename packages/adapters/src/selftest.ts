/** Plants broken deny rules and fails when an agent would start with them, or without a target's. */
import { agentSettings, requiredRules } from "./settings";

/** Each agent with two more of its rules, and two that are none. */
const AGENTS = {
  "claude-code": { more: ["WebSearch", "Skill"], bad: ["Artefact", "Read(!x)"] },
  codex: { more: ["git remote add", "npm publish"], bad: ["git", "git *"] },
  opencode: { more: ["external_directory(/root/*)", "webfetch"], bad: ["edit", "webfetch(x)"] },
} as const;

type Build = typeof agentSettings;
/** Each has to be refused, for this reason. */
type Refused = [string, RegExp, unknown, unknown?];

/** The rules in a settings file, in the form that the configuration has. */
function rulesIn(agent: string, text: string): string[] {
  if (agent === "claude-code") return JSON.parse(text).permissions.deny;
  if (agent === "opencode") {
    const { permission } = JSON.parse(text) as {
      permission: Record<string, string | Record<string, string>>;
    };
    return Object.entries(permission).flatMap(([tool, is]) =>
      typeof is === "string"
        ? [is === "deny" ? tool : `${is}?`]
        : Object.entries(is).map(([on, does]) => (does === "deny" ? `${tool}(${on})` : `${does}?`)),
    );
  }
  const { rules } = Bun.TOML.parse(text) as {
    rules: { prefix_rules: { pattern: { token: string }[]; decision: string }[] };
  };
  return rules.prefix_rules.map(({ pattern, decision }) =>
    decision === "forbidden" ? pattern.map((p) => p.token).join(" ") : `${decision}?`,
  );
}

function selftestOf(agent: keyof typeof AGENTS, build: Build): string[] {
  const required = requiredRules(agent);
  const agents = (deny: unknown) => ({ [agent]: { deny } });
  const [first, second] = AGENTS[agent].more;
  const was = [...required, first];
  const base = agents(was);
  const refused: Refused[] = [
    ["no configuration", /must have the key/, undefined],
    ["no rules for it", /lack/, {}],
    ["no list", /must be a list/, { [agent]: {} }],
    ["an empty list", /lack/, agents([])],
    ...required.map(
      (rule): Refused => [
        `a list without ${rule}`,
        /lack/,
        agents([...required.filter((r) => r !== rule), first]),
      ],
    ),
    ["null in place of a target's list", /must be a list/, base, agents(null)],
    ["an agent that does not exist", /unknown key claude_code/, base, { claude_code: {} }],
    ["a setting beside the rules", /unknown key/, base, { [agent]: { deny: [], model: 7 } }],
    ...AGENTS[agent].bad.map(
      (rule): Refused => [`the rule ${rule}`, /not a rule/, base, agents([rule])],
    ),
  ];
  const wrong = refused.flatMap(([name, reason, factory, target]) => {
    try {
      build(agent, factory, target);
      return [`${agent} started with ${name}`];
    } catch (e) {
      const said = (e as Error).message;
      return reason.test(said) ? [] : [`${agent}, ${name}: ${said}`];
    }
  });
  for (const added of [undefined, [], [second], [first, second]]) {
    const found = rulesIn(agent, build(agent, base, added && agents(added)).text);
    const want = added?.includes(second) ? [...was, second] : was;
    if (String(found) !== String(want))
      wrong.push(`${agent} with ${JSON.stringify(added)} has the rules ${JSON.stringify(found)}`);
  }
  return wrong;
}

export const selftest = (build: Build = agentSettings): string[] =>
  (Object.keys(AGENTS) as (keyof typeof AGENTS)[]).flatMap((agent) => selftestOf(agent, build));

if (import.meta.main) {
  const wrong = selftest();
  for (const w of wrong) console.error(`deny rules selftest FAILED: ${w}`);
  if (wrong.length === 0) console.log("deny rules selftest OK");
  process.exit(wrong.length > 0 ? 1 : 0);
}
