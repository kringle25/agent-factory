/**
 * Runs inside a worker (record-agent.ts puts it there): the endings of codex,
 * each with what the API on localhost answers for it.
 */
import { codex } from "../../packages/adapters/src/codex";
import {
  type Answer,
  breaks,
  fails,
  isCut,
  MODEL,
  refuses,
  runs,
  says,
  serve,
} from "./fake-openai";
import { MADE_UP, record, type Scenario } from "./record-scenarios";

interface Played extends Scenario {
  /** One per request; the last one again and again. */
  answers?: Answer[];
  /** Every request is refused like this, before there is a connection. */
  refused?: { status: number; error: object };
  /** The API it asks, where that is not the scenario's. */
  url?: string;
}

const error = (code: string, message: string, type = "invalid_request_error") => ({
  ...{ type, code, message },
});
const tooMany = fails(429, error("rate_limit_exceeded", "Too many requests.", "requests"));
const broken = { status: 500, error: error("server_error", "Internal server error") };
const usedUp = fails(429, {
  ...{ type: "usage_limit_reached", message: "The usage limit has been reached" },
  ...{ plan_type: "pro", resets_at: Math.floor(Date.now() / 1000) + 3 * 3600 },
});

const SCENARIOS: Record<string, Played> = {
  ok: { answers: [runs("echo hello > made.txt"), says("Done.")] },
  time: { answers: [runs("tail -f /dev/null")], stopAfter: 6 },
  "time-while-retrying": { refused: broken, stopAfter: 6 },
  "rate-limit": { answers: [tooMany] },
  "rate-limit-later": { answers: [runs("echo 1"), tooMany] },
  "server-error": { refused: broken },
  overloaded: { answers: [breaks("server_is_overloaded", "Overloaded")] },
  "no-connection": { url: "http://127.0.0.1:9/v1" },
  "used-up-5-hours": { answers: [usedUp] },
  "sign-in": { refused: { status: 401, error: error("invalid_api_key", "Incorrect API key.") } },
  revoked: { refused: { status: 403, error: error("forbidden", "The project is archived.") } },
  "no-credit": { answers: [breaks("insufficient_quota", "You exceeded your current quota.")] },
  "no-model": { answers: [fails(400, error("model_not_found", `${MODEL} does not exist.`))] },
  "bad-request": { answers: [fails(400, error("invalid_value", "input is wrong"))] },
  refusal: { answers: [refuses("I can't help with that.")] },
  "answer-too-long": { answers: [isCut("x")] },
};

await record({
  adapter: codex,
  model: MODEL,
  scenarios: SCENARIOS,
  serve: ({ answers = [], refused }) => {
    let n = 0;
    return serve({
      refused,
      answer: () => answers[Math.min(n++, answers.length - 1)] as Answer,
    });
  },
  aim: ({ url }, port) => ({
    args: ["--config", `openai_base_url="${url ?? `http://127.0.0.1:${port}/v1`}"`],
    env: { CODEX_API_KEY: MADE_UP },
  }),
  isOver: (printed) => /"type":"turn\.(completed|failed)"/.test(printed),
});
