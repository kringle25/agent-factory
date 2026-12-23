// Asks the dispatcher what its last live proofs found (GET /proofs, runbook
// docs/runbooks/live-proofs.md). Only CI's daily run fails for it: a pull
// request cannot mend them before it is merged, so there it is said and no more.
// A dispatcher that does not answer counts as one whose proofs do not hold.
const CONFIG = new URL("../config/factory.yaml", import.meta.url);

export async function main(
  isDaily = process.env.GITHUB_EVENT_NAME === "schedule",
  url?: string,
): Promise<number> {
  const { dispatcher } = Bun.YAML.parse(await Bun.file(CONFIG).text()) as {
    dispatcher: { address: string; webhooks: { port: number } };
  };
  // By its address: a runner's own DNS may answer with the public one.
  const at = url ?? `http://${dispatcher.address}:${dispatcher.webhooks.port}/proofs`;
  let problem: string | null;
  try {
    const answer = await fetch(at, { signal: AbortSignal.timeout(10_000) });
    const said = (await answer.text()).trim();
    // Something in between could answer 200 as well.
    problem = answer.ok && /"holds": ?true/.test(said) ? null : `${answer.status} ${said}`;
    if (problem === null) console.log(`check-live-proofs: they hold: ${said}`);
  } catch (e) {
    problem = `no answer from ${at}: ${(e as Error).message}`;
  }
  if (problem === null) return 0;
  console.error(`${isDaily ? "" : "::warning::"}check-live-proofs: ${problem}`);
  return isDaily ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
