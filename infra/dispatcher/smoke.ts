#!/usr/bin/env bun
/**
 * Asks the dispatcher that was just started whether it works: that it is this
 * release, that it knows where everything stands, and that it can write to its
 * state file.
 *
 *   bun infra/dispatcher/smoke.ts <release>
 *
 * setup.sh runs it on the host right after the switch, and goes back to the
 * release before when it fails.
 */
import { DEPLOY, parseOperatorConfig } from "../../packages/dispatcher/src/operator";
import { readSecret } from "../../packages/dispatcher/src/secrets";
import { parseWebhookConfig } from "../../packages/dispatcher/src/webhooks";
import { dieBriefly, readConfig, run } from "../cli";

export async function main([release, ...more]: string[]): Promise<number> {
  if (!release || more.length > 0) {
    console.error("usage: bun infra/dispatcher/smoke.ts <release>");
    return 2;
  }
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { webhooks: unknown; operator: unknown };
  };
  const operator = parseOperatorConfig(dispatcher.operator);
  const headers = { Authorization: `Bearer ${await readSecret(operator.tokenFile)}` };
  const ask = async (port: number, method: string, path: string) => {
    const signal = AbortSignal.timeout(30_000);
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, signal });
    return { ok: res.ok, code: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  // Its code may well say 503: what it says of the deployments is not asked here.
  const { body: live } = await ask(parseWebhookConfig(dispatcher.webhooks).port, "GET", "/release");
  if (live.release !== release)
    throw new Error(`the dispatcher that answers is ${live.release}, and not ${release}`);
  const status = await ask(operator.port, "GET", "/status");
  if (!status.ok || !Array.isArray(status.body.jobs))
    throw new Error(`/status answered ${status.code}`);
  // A pause goes through its state file, and back out of it.
  const pause = async (path: string, isPaused: boolean) => {
    const { code, body } = await ask(operator.port, "POST", path);
    const paused = body.paused as { source: string }[] | undefined;
    if (paused?.some((p) => p.source === DEPLOY) !== isPaused)
      throw new Error(`${path} answered ${code}, and the pause is not as it should be`);
  };
  try {
    await pause("/deploy/begin", true);
  } finally {
    await pause("/deploy/end", false);
  }
  console.log(`smoke test: ${release} answers, and its state file can be written`);
  return 0;
}

if (import.meta.main) run(main, dieBriefly);
