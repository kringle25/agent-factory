/**
 * What a profile's agents are made of now: the parts that decide how well they
 * do, and that a benchmark result is therefore about (docs/runbooks/benchmark.md).
 * The prompts are taken as an agent gets them, for one made-up ticket. So a
 * change of the code around them asks for no new result.
 */
import { agentSettings } from "@agent-factory/adapters";
import { contextFiles } from "@agent-factory/context";
import { hashOf, type Parts } from "./benchmark";
import type { Decision } from "./decisions";
import { phasePrompts } from "./phases";
import type { Plan } from "./plan";
import type { Profile } from "./profiles";
import type { TemplateConfig } from "./proxmox/template-plan";
import { reviewPrompts } from "./review-phase";
import type { Target } from "./target";

const PLAN: Plan = {
  files: ["src/a.ts", "src/a.test.ts"],
  symbols: [{ path: "src/a.ts", name: "a" }],
  tests: [{ path: "src/a.test.ts", shows: "a is right" }],
  criteria: [{ criterion: 1, path: "src/a.test.ts", name: "a is right" }],
  ...{ invariants: ["area.rule"], risks: ["none"], decisions: [] },
};
const ASKED: Decision = {
  ...{ question: "Which?", options: ["one", "two"], docsSearched: [], blocking: false },
  ...{ kind: "product", found: "Nothing says.", sources: [], proposedReading: "one" },
};

function promptsOf(target: Pick<Target, "rules" | "decisions" | "work">): string[] {
  const { seen = [] } = target.work.evidence.recorded ?? {};
  const phases = [[], [ASKED]].flatMap((asked) =>
    phasePrompts(PLAN, {
      ticket: () => ({ workspaces: ["src"], unlockPaths: [], excludedPaths: [] }),
      ...{ target: target.rules, tracked: new Set<string>(), criteria: 1, seen },
      ...{ invariants: PLAN.invariants, outOfBounds: [] },
      decisions: { docs: target.decisions.docs, textOf: async () => null, asked },
      citations: async () => [],
    }),
  );
  const task = { key: "AB-1", title: "A title", description: "A text", workspaces: ["src"] };
  const lists = { acceptance: ["a is right"], invariants: [], outOfBounds: [], unlockPaths: [] };
  const context = {
    ...{ made: "", sha256: "" },
    layer: { layout: { all: [], classes: {}, memoryBytes: 0 }, rules: {}, notes: [] },
  };
  const given = [{}, { followUp: "CI is red" }].flatMap((more) =>
    Object.values(contextFiles(context, { ...task, ...lists, ...more, ticketClass: null })),
  );
  return [...phases, ...reviewPrompts(PLAN), ...given];
}

/** All but the rules, which are on the dispatcher's host and not in this repo. */
export function partsOf(
  { adapter, call, minutes }: Pick<Profile, "adapter" | "call" | "minutes">,
  target: Pick<Target, "rules" | "decisions" | "work" | "agents">,
  agents: unknown,
  /** The pins of what is installed beside the target, as the template has them. */
  tools: TemplateConfig["tools"],
): Omit<Parts, "rules"> {
  const { model, ...limits } = call;
  const { claudeCode, codex, opencode, ...rest } = tools;
  // Another CLI's version changes nothing for this one.
  const own = [{ "claude-code": claudeCode, codex, opencode }[adapter.id], rest];
  return {
    model: `${model} ${hashOf({ limits, minutes })}`,
    cli: hashOf([own, adapter.command({ ...call, graphUrl: "http://graph" })]),
    settings: hashOf(agentSettings(adapter.id, agents, target.agents)),
    prompts: hashOf(promptsOf(target)),
  };
}
