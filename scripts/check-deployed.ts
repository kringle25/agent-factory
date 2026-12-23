// After main's CI Gate: waits until the dispatcher host has put this commit live
// by itself, and so shows on the commit how its deployment went (runbook
// docs/runbooks/dispatcher-host.md, "Deploy"). The host decides and does it all.
// This only asks it (GET /release) and has no login there.
import { $ as shell } from "bun";

const CONFIG = new URL("../config/factory.yaml", import.meta.url);
/** The host looks every two minutes, and setting a release up takes one or two. */
const PATIENCE = { tries: 60, everyMs: 15_000 };

interface Answer {
  release: string;
  commit: string | null;
  waiting: string | null;
  problem: string | null;
}

export async function main(o: { url?: string; cwd?: string } & Partial<typeof PATIENCE> = {}) {
  const { tries, everyMs } = { ...PATIENCE, ...o };
  const $ = new shell.Shell().cwd(o.cwd ?? process.cwd());
  const { dispatcher } = Bun.YAML.parse(await Bun.file(CONFIG).text()) as {
    dispatcher: { address: string; webhooks: { port: number } };
  };
  // By its address: a runner's own DNS may answer with the public one.
  const at = o.url ?? `http://${dispatcher.address}:${dispatcher.webhooks.port}/release`;
  const commit = (await $`git rev-parse HEAD`.text()).trim();

  /** That one has this commit: it is the same, or a later one of main. */
  const isIn = async (other: string | null | undefined): Promise<boolean> => {
    if (!other) return false;
    const has = () => $`git merge-base --is-ancestor ${commit} ${other}`.nothrow().quiet();
    const { exitCode } = await has();
    if (exitCode <= 1) return exitCode === 0;
    // One that came to main after this checkout. When that fails, what it says is in `seen`.
    await $`git fetch -q origin`.quiet();
    return (await has()).exitCode === 0;
  };

  let fault = "is not live";
  let seen = "";
  for (let i = 0; i < tries; i++) {
    if (i > 0) await Bun.sleep(everyMs);
    try {
      const res = await fetch(at, { signal: AbortSignal.timeout(10_000) });
      const text = (await res.text()).trim();
      seen = `${res.status} ${text.slice(0, 1000)}`;
      const is = JSON.parse(text) as Answer;
      const live = /-([0-9a-f]{12})$/.exec(is.release)?.[1];
      if (await isIn(live)) {
        // With an error of its own, which a person has to look at.
        if (live && is.problem?.startsWith(live)) {
          fault = "is live, and something is wrong with it";
          break;
        }
        console.log(`check-deployed: ${commit} is live in ${is.release}`);
        return 0;
      }
      // One with this commit itself. A look that failed may go well the next time.
      if (is.problem?.startsWith(commit)) break;
      if (is.waiting?.startsWith("runs:") && (await isIn(is.commit))) {
        console.log(`::notice::check-deployed: ${commit} goes live later, ${is.waiting}`);
        return 0;
      }
    } catch (e) {
      // It is started anew in the middle of a deployment.
      seen = `it could not be seen: ${(e as Error).message}; before that: ${seen.slice(0, 300)}`;
    }
  }
  console.error(`check-deployed: ${commit} ${fault}: ${seen}`);
  return 1;
}

if (import.meta.main) process.exit(await main());
