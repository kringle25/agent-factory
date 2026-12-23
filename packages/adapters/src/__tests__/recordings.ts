/** The recordings of each CLI, and what its own tests and the suite's both need to know of them. */
import { join } from "node:path";
import type { Cli } from "./contract-suite";

export const recordingsOf = (agent: string): string => join(import.meta.dir, "__fixtures__", agent);

type Pins = Record<"claude_code" | "codex" | "opencode", string>;
/** The versions that the workers run. */
export async function toolPins(): Promise<Pins> {
  const file = join(import.meta.dir, "../../../../config/factory.yaml");
  const { workers } = Bun.YAML.parse(await Bun.file(file).text()) as {
    workers: { template: { tools: Pins } };
  };
  return workers.template.tools;
}

export const CLAUDE_CODE: Cli = {
  httpStatus: {
    "time-while-retrying": 529,
    "rate-limit": 429,
    "rate-limit-later": 429,
    "server-error": 500,
    overloaded: 529,
    "used-up-5-hours": 429,
    "used-up-week": 429,
    "sign-in": 401,
    revoked: 403,
    "no-credit": 400,
    "no-model": 404,
  },
  // With an answer before the end.
  used: ["ok", "turns", "budget", "time", "rate-limit-later", "refusal", "answer-too-long"],
  // It asks the API with any model, and its own sign-in comes before that.
  lacks: ["unknown-model", "no-credential"],
};

export const CODEX: Cli = {
  httpStatus: { "rate-limit": 429, "rate-limit-later": 429, "sign-in": 401, revoked: 403 },
  // Only at an end of its own making.
  used: ["ok", "refusal"],
  // It has no such limits, and one text for a subscription that is used up.
  lacks: ["turns", "budget", "used-up-week", "unknown-model", "no-credential"],
};

export const OPENCODE: Cli = {
  httpStatus: {
    "rate-limit": 429,
    "rate-limit-later": 429,
    "server-error": 500,
    overloaded: 529,
    "sign-in": 401,
    revoked: 403,
    "no-credit": 400,
    "no-model": 404,
  },
  // With every step whole.
  used: ["ok", "rate-limit-later", "refusal", "answer-too-long"],
  // It has no such limits, and no sign-in with a subscription.
  lacks: ["turns", "budget", "used-up-5-hours", "used-up-week"],
  silent: ["time-while-retrying"],
};
