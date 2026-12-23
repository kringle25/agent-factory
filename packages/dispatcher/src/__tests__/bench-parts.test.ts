/** Which change asks for a new benchmark result, and which does not. */
import { expect, test } from "bun:test";
import { claudeCode, codex } from "@agent-factory/adapters";
import { partsOf } from "../bench-parts";
import { PARTS } from "../benchmark";
import { parseTemplateConfig } from "../proxmox/template-plan";
import { parseTarget, type Target } from "../target";
import { factory } from "./fake-cluster";

const raw = Bun.YAML.parse(
  await Bun.file(new URL("../../../../config/targets/example.yaml", import.meta.url)).text(),
);
const TARGET = parseTarget("example", raw);
const { agents, workers } = factory as unknown as {
  agents: object;
  workers: { template: unknown };
};
const { tools } = parseTemplateConfig(workers.template);
const PROFILE = { adapter: claudeCode, call: { model: "m", maxTurns: 200 }, minutes: 90 };
const NOW = partsOf(PROFILE, TARGET, agents, tools);

/** The parts that are others with this in its place. */
const changed = (
  o: {
    profile?: Partial<typeof PROFILE>;
    target?: Partial<Target>;
    agents?: object;
    tools?: Partial<typeof tools>;
  } = {},
) => {
  const is = partsOf({ ...PROFILE, ...o.profile }, { ...TARGET, ...o.target }, o.agents ?? agents, {
    ...tools,
    ...o.tools,
  });
  return PARTS.filter((k) => k !== "rules" && is[k] !== NOW[k]);
};

test("the same parts are the same each time, and the model is named in them", () => {
  expect(changed()).toEqual([]);
  expect(NOW.model).toStartWith("m ");
});

test("a change of the model or its limits, a CLI, what it is denied or is told is another part", () => {
  expect(changed({ profile: { call: { ...PROFILE.call, maxTurns: 100 } } })).toContain("model");
  expect(changed({ profile: { minutes: 60 } })).toEqual(["model"]);
  expect(changed({ tools: { claudeCode: "0.0.1" } })).toEqual(["cli"]);
  // What all of them have beside them.
  expect(changed({ tools: { graphify: "0.0.1" } })).toEqual(["cli"]);
  expect(changed({ target: { agents: { "claude-code": { deny: ["Edit(//x)"] } } } })).toContain(
    "settings",
  );
  expect(changed({ target: { decisions: { ...TARGET.decisions, docs: ["others/**"] } } })).toEqual([
    "prompts",
  ]);
});

test("another CLI's version, and who decides, change nothing for this one", () => {
  expect(changed({ tools: { codex: "0.0.1" } })).toEqual([]);
  expect(changed({ target: { decisions: { ...TARGET.decisions, decider: "someone" } } })).toEqual(
    [],
  );
  // For codex it is the other way round.
  const of = (more: object) =>
    partsOf({ adapter: codex, call: { model: "m" }, minutes: 90 }, TARGET, agents, {
      ...tools,
      ...more,
    }).cli;
  expect(of({ claudeCode: "0.0.1" })).toBe(of({}));
  expect(of({ codex: "0.0.1" })).not.toBe(of({}));
});
