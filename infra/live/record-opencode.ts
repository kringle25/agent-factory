/**
 * Runs inside a worker (record-agent.ts puts it there): the endings of
 * opencode, each with what the API on localhost answers for it, in the form
 * of claude-code's.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { opencode } from "../../packages/adapters/src/opencode";
import { type Answer, fails, MODEL, says, uses } from "./fake-anthropic";
import { MADE_UP, record, type Scenario } from "./record-scenarios";

interface Played extends Scenario {
  /** One per request; the last one again and again. */
  answers: Answer[];
  env?: Record<string, string>;
}

const runs = (command: string) => uses("bash", { command, description: "a step" });
const tooMany = (after: string) =>
  fails(429, "rate_limit_error", "Too many requests.", { "retry-after": after });

const SCENARIOS: Record<string, Played> = {
  ok: { answers: [runs("echo hello > made.txt"), says("Done.")], makes: "made.txt" },
  time: { answers: [runs("tail -f /dev/null")], stopAfter: 10 },
  // It waits as long as it is told, and says nothing of it.
  "time-while-retrying": { answers: [tooMany("3600")], stopAfter: 10 },
  "rate-limit": { answers: [tooMany("1")] },
  "rate-limit-later": { answers: [runs("echo 1"), tooMany("1")] },
  "server-error": { answers: [fails(500, "api_error", "Internal server error")] },
  overloaded: { answers: [fails(529, "overloaded_error", "Overloaded")] },
  "no-connection": { answers: [], env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/v1" } },
  "sign-in": { answers: [fails(401, "authentication_error", "invalid x-api-key")] },
  revoked: { answers: [fails(403, "permission_error", "This API key has been disabled.")] },
  "no-credit": {
    answers: [
      fails(400, "invalid_request_error", "Your credit balance is too low to access the API."),
    ],
  },
  "no-model": { answers: [fails(404, "not_found_error", `model: ${MODEL}`)] },
  // These two it does not even ask for.
  "unknown-model": { answers: [], call: { model: "anthropic/no-such-model" } },
  "no-credential": { answers: [], env: { ANTHROPIC_API_KEY: "" } },
  "bad-request": { answers: [fails(400, "invalid_request_error", "messages: is wrong")] },
  refusal: { answers: [says("I can't help with that.", "refusal")] },
  "answer-too-long": { answers: [says("x", "max_tokens")] },
};

// In the place of /etc, where a run has its settings. It could not write there either.
const SETTINGS = "/tmp/recording-settings";
mkdirSync(`${SETTINGS}/opencode`, { recursive: true });
chmodSync(`${SETTINGS}/opencode`, 0o555);

await record({
  adapter: opencode,
  model: `anthropic/${MODEL}`,
  scenarios: SCENARIOS,
  serve: ({ answers }) => {
    let n = 0;
    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        await req.text();
        return (answers[Math.min(n++, answers.length - 1)] as Answer)();
      },
    });
  },
  aim: ({ env }, port) => ({
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/v1`,
      ANTHROPIC_API_KEY: MADE_UP,
      XDG_CONFIG_HOME: SETTINGS,
      OPENCODE_TEST_HOME: `${SETTINGS}/opencode`,
      ...env,
    },
  }),
  isOver: (printed) => /"reason":"stop"|"type":"error"/.test(printed),
});
