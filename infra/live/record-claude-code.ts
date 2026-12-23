/**
 * Runs inside a worker (record-agent.ts puts it there): the endings of
 * claude-code, each with what the API on localhost answers for it.
 */
import { claudeCode } from "../../packages/adapters/src/claude-code";
import { type Answer, fails, MODEL, runs, says } from "./fake-anthropic";
import { MADE_UP, record, type Scenario } from "./record-scenarios";

const RESET = Math.floor(Date.now() / 1000) + 3 * 3600;

interface Played extends Scenario {
  /** One per request; the last one again and again. */
  answers: Answer[];
  env?: Record<string, string>;
}

const usedUp = (window: string): Answer =>
  fails(429, "rate_limit_error", "This request would exceed your account's rate limit.", {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(RESET),
    "anthropic-ratelimit-unified-representative-claim": window,
  });

const many = [runs("echo 1"), runs("echo 2"), runs("echo 3"), says("Done.")];
const tooMany = fails(429, "rate_limit_error", "Too many requests.", { "retry-after": "1" });
const overloaded = fails(529, "overloaded_error", "Overloaded");
const SCENARIOS: Record<string, Played> = {
  ok: { answers: [runs("echo hello > made.txt"), says("Done.")] },
  turns: { answers: many, call: { maxTurns: 2 } },
  budget: { answers: many, call: { maxBudgetUsd: 0.0001 } },
  time: { answers: [runs("tail -f /dev/null")], stopAfter: 6 },
  "time-while-retrying": {
    answers: [overloaded],
    env: { CLAUDE_CODE_MAX_RETRIES: "10" },
    stopAfter: 6,
  },
  "rate-limit": { answers: [tooMany] },
  "rate-limit-later": { answers: [runs("echo 1"), tooMany] },
  "server-error": { answers: [fails(500, "api_error", "Internal server error")] },
  overloaded: { answers: [overloaded] },
  "no-connection": { answers: [], env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } },
  "used-up-5-hours": { answers: [usedUp("five_hour")], until: RESET * 1000 },
  "used-up-week": { answers: [usedUp("seven_day")], until: RESET * 1000 },
  "sign-in": { answers: [fails(401, "authentication_error", "Invalid bearer token")] },
  revoked: { answers: [fails(403, "permission_error", "OAuth token has been revoked.")] },
  "no-credit": {
    answers: [
      fails(400, "invalid_request_error", "Your credit balance is too low to access the API."),
    ],
  },
  "no-model": { answers: [fails(404, "not_found_error", `model: ${MODEL}`)] },
  "bad-request": { answers: [fails(400, "invalid_request_error", "messages: is wrong")] },
  refusal: { answers: [says("I can't help with that.", "refusal")] },
  "answer-too-long": { answers: [says("x", "max_tokens")] },
};

await record({
  adapter: claudeCode,
  model: MODEL,
  scenarios: SCENARIOS,
  serve: ({ answers }) => {
    let n = 0;
    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        await req.text();
        if (new URL(req.url).pathname !== "/v1/messages") return Response.json({});
        return (answers[Math.min(n++, answers.length - 1)] as Answer)();
      },
    });
  },
  aim: ({ env }, port) => ({
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      CLAUDE_CODE_OAUTH_TOKEN: MADE_UP,
      CLAUDE_CODE_MAX_RETRIES: "2",
      ...env,
    },
  }),
  isOver: (printed) => !printed.includes('"terminal_reason":"aborted_'),
});
