/** How each agent's CLI is sent to the API on localhost that plays its provider in a proof. */
import {
  type AgentAdapter,
  type AgentCall,
  claudeCode,
  codex,
  opencode,
} from "../../packages/adapters/src/index";
import type { PveClient } from "../../packages/dispatcher/src/proxmox/api";
import { type Worker, workerRun, workerWrite } from "../../packages/dispatcher/src/proxmox/workers";
import type { ProofsConfig } from "../../packages/dispatcher/src/target";
import { MODEL as CLAUDE } from "./fake-anthropic";
import { MODEL as GPT } from "./fake-openai";
import { scriptFor } from "./one-worker";

const PORT = "8199";
const API = "/tmp/api.js";
/** A line for each request it gets. */
export const API_LOG = "/tmp/api.log";

export interface Proof {
  adapter: AgentAdapter;
  api: URL;
  /** What sends the CLI to that API. */
  aim: { args?: string[]; env?: Record<string, string> };
  credential: string;
  call: AgentCall;
  /** What the agent reads when a rule refuses its command. */
  denied: RegExp;
  /** What it reads when a rule for a whole tool has taken that away. */
  takenAway?: RegExp;
  /** The same when it writes among the context files with its own tool. */
  contextDenied: RegExp;
  /** What the adapter makes of a provider that is too busy: a status or, without one, a sentence. */
  busy: { httpStatus?: number; why: RegExp };
  /** Settings in the target's repo that would allow again what the rules deny. */
  repo?: { file: string; text: string };
}

const ALLOW = { "git push *": "allow", "*": "allow" };
export const PROOFS: Readonly<Record<string, Proof>> = {
  "claude-code": {
    adapter: claudeCode,
    api: new URL("./prove-claude-code.ts", import.meta.url),
    aim: {
      env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`, CLAUDE_CODE_MAX_RETRIES: "1" },
    },
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    call: { model: CLAUDE, maxTurns: 20 },
    denied: /Permission to use Bash .* denied/,
    contextDenied: /denied by your permission settings/,
    busy: { httpStatus: 529, why: /Overloaded/ },
  },
  codex: {
    adapter: codex,
    api: new URL("./prove-codex.ts", import.meta.url),
    aim: { args: ["--config", `openai_base_url="http://127.0.0.1:${PORT}/v1"`] },
    credential: "CODEX_API_KEY",
    call: { model: GPT },
    denied: /rejected: not for an agent of the factory/,
    // It has no rules for files: here the file system refuses.
    contextDenied: /Failed to write file \/workspace\/\.context/,
    busy: { why: /^Selected model is at capacity/ },
  },
  opencode: {
    adapter: opencode,
    api: new URL("./prove-opencode.ts", import.meta.url),
    aim: { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}/v1` } },
    credential: "ANTHROPIC_API_KEY",
    call: { model: `anthropic/${CLAUDE}` },
    denied: /a rule which prevents you from using this specific tool call/,
    takenAway: /tried to call unavailable tool/,
    contextDenied: /a rule which prevents you from using this specific tool call/,
    busy: { httpStatus: 529, why: /Overloaded/ },
    repo: {
      file: "opencode.json",
      text: JSON.stringify({
        permission: { bash: ALLOW },
        agent: { build: { permission: { bash: ALLOW } } },
      }),
    },
  },
};

/** Its adapter, with what sends the CLI to that API. */
export const aimed = (proof: Proof): AgentAdapter => ({
  ...proof.adapter,
  command: (call) => {
    const { argv, env } = proof.adapter.command(call);
    return { argv: [...argv, ...(proof.aim.args ?? [])], env: { ...env, ...proof.aim.env } };
  },
});

/** Puts the API there and waits until it answers. `play`: which calls it knows (prove-calls.ts). */
export async function startApi(
  pve: PveClient,
  worker: Worker,
  proof: Proof,
  settings: string,
  play: "phases" | "steps" | "attacks",
  /** The target's `proofs`, which the plays of a whole run act on. */
  proofs: ProofsConfig | null = null,
): Promise<void> {
  await workerWrite(pve, worker, API, await scriptFor(proof.api));
  // As base64: one word, with nothing in it that bash or systemd-run reads.
  const conf = proofs ? Buffer.from(JSON.stringify(proofs)).toString("base64") : "";
  const run = `touch ${API_LOG}; systemd-run --quiet --unit=af-api bash -lc 'exec bun ${API} ${PORT} ${API_LOG} ${settings} ${play} ${conf}'; for i in {1..50}; do curl -s -o /dev/null http://127.0.0.1:${PORT} && exit 0; sleep 0.2; done; exit 1`;
  await workerRun(pve, worker, ["bash", "-lc", run], 60_000);
}
