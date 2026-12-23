#!/usr/bin/env bun
/**
 * Brings this host to the newest commit of main that passed CI (build-spec
 * P5.14, runbook docs/runbooks/dispatcher-host.md, "Deploy").
 *
 *   bun infra/dispatcher/deploy-self.ts
 *
 * agent-factory-deploy.timer starts it every two minutes, as root, from the
 * live release. It asks the forge and deploys nothing that is not on main and
 * green there. While a run is going on it keeps new ones back and looks again
 * the next time. setup.sh does the rest: the switch, the smoke test and, when
 * that fails, the way back. A commit that did not hold is not tried again by itself.
 */
import { appendFile, mkdir, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { $ as shell } from "bun";
import { forgeOf } from "../../packages/dispatcher/src/clients";
import {
  commitOf,
  type DeployRecord,
  type DeployState,
  keepState,
  parseDeployConfig,
  readRecords,
  recordFile,
  stateFile,
} from "../../packages/dispatcher/src/deploys";
import { parseOperatorConfig } from "../../packages/dispatcher/src/operator";
import type { ForgeProvider } from "../../packages/dispatcher/src/providers";
import { readSecret } from "../../packages/dispatcher/src/secrets";
import { log, readConfig, run, warn } from "../cli";
import { hostOf, nameOf, RELEASES } from "./release";

/**
 * Which forge serves the factory's own repo, and how it is asked: github.com through GitHub's
 * API, any other host as a Forgejo.
 */
export function deploySource(
  repo: string,
): [ForgeProvider, { api: string; repo: string; cloneUrl: string }] {
  const { origin, hostname, pathname } = new URL(repo);
  const path = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const at = { repo: path, cloneUrl: `${origin}/${path}.git` };
  return hostname === "github.com"
    ? ["github", { api: "https://api.github.com", ...at }]
    : ["forgejo", { api: `${origin}/api/v1`, ...at }];
}

/** Where the live release is linked; setup.sh does that. */
const APP = "/opt/agent-factory";
const LOCK = "/run/lock/agent-factory-setup.lock";
/** One that could not be set up may have met a registry that was down. */
const TRIES = 3;
/** Until the second try; twice as long until the third. */
const AGAIN_MS = 15 * 60_000;
const HOUR = 3_600_000;
/** What flock and setup.sh end with when somebody else's setup is running. */
const BUSY = 75;

/**
 * Asks the dispatcher to keep new runs back, or to let them in again. Returns the
 * tickets that are still being worked on: none when no dispatcher answers, since
 * then nobody works on them, and the next one takes up what was left. Its pause it
 * takes up too, so to end that one has to answer.
 */
async function ask(operator: unknown, what: "begin" | "end"): Promise<string[]> {
  const { port, tokenFile } = parseOperatorConfig(operator);
  const headers = { Authorization: `Bearer ${await readSecret(tokenFile)}` };
  let res: Response;
  try {
    const signal = AbortSignal.timeout(30_000);
    const url = `http://127.0.0.1:${port}/deploy/${what}`;
    res = await fetch(url, { method: "POST", headers, signal });
  } catch (e) {
    if ((e as { code?: string }).code === "ECONNREFUSED" && what === "begin") return [];
    throw e;
  }
  if (!res.ok) throw new Error(`the dispatcher answered ${res.status} to deploy/${what}`);
  const { going } = (await res.json()) as { going?: string[] };
  if (what === "begin" && !Array.isArray(going))
    throw new Error("the dispatcher does not say what is being worked on");
  return going ?? [];
}

/** Whether this release is of that commit, of which the first 12 digits are enough. */
const isOf = (release: string, commit: string) => commitOf(release) === commit.slice(0, 12);

/** Whether it has been live. One from before there were records is only named as the one before. */
const wasLive = (all: DeployRecord[], commit: string) =>
  all.some((r) => (r.result.startsWith("live") && isOf(r.release, commit)) || isOf(r.was, commit));

/** Why this commit is not to be tried, or not yet; null when it may be. */
function spent(
  all: DeployRecord[],
  commit: string,
  now: number,
): { waiting: string } | { problem: string } | null {
  const its = all.filter((r) => isOf(r.release, commit));
  const ended = its.find((r) => r.result === "taken_back" || r.result === "between");
  if (ended?.result === "between")
    return {
      problem: `${commit}: it did not hold, and neither did the way back: the host is between releases`,
    };
  if (ended) return { problem: `${commit}: it did not hold, so the release before is live again` };
  const tries = its.filter((r, i) => r.result === "began" && its[i + 1]?.result !== "busy");
  // Its end, if that is on record: one try may take longer than the wait.
  const last = its.at(-1);
  if (tries.length === 0 || !last) return null;
  if (tries.length >= TRIES)
    return { problem: `${commit}: it could not be set up in ${tries.length} tries` };
  const at = Date.parse(last.at) + tries.length * AGAIN_MS;
  if (now >= at) return null;
  const when = new Date(at).toISOString();
  return { waiting: `${commit} could not be set up, and is tried again at ${when}` };
}

/** What is wrong with the live release although it is live. */
function ails(all: DeployRecord[], live: string): string | null {
  const last = all.findLast((r) => isOf(r.release, live))?.result;
  if (last === "live_with_error") return `${live} is live, but its setup ended with an error`;
  // Between its switch and its smoke test: the host went down, or somebody killed it.
  if (last === "began") return `${live} is live, but its setup was cut off`;
  return null;
}

/** What it waits for, without the commits and tickets, which may change meanwhile. */
const kindOf = (waiting: string | null | undefined) =>
  waiting
    ?.replace(/^runs: .*/, "runs")
    .replace(/^[0-9a-f]{12,40} /, "")
    // A newer merge moves the red one below; that is still the same wait.
    .replace(/, after [0-9a-f]{12,40} did not pass$/, "");

export async function main(
  argv: string[],
  { app = APP, releases = RELEASES, lock = LOCK, now = Date.now } = {},
): Promise<number> {
  if (argv.length > 0) {
    console.error("usage: bun infra/dispatcher/deploy-self.ts");
    return 2;
  }
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { deploy: unknown; operator: unknown; webhooks: { forge: { self: string } } };
  };
  const cfg = parseDeployConfig(dispatcher.deploy);
  await mkdir(cfg.dir, { recursive: true });
  const none = { commit: null, waiting: null, since: null, problem: null };
  const time = (ms = now()) => new Date(ms).toISOString();
  const left = Bun.file(stateFile(cfg.dir));
  const before: Partial<DeployState> = (await left.exists())
    ? await left.json().catch(() => ({}))
    : {};

  /**
   * Ends the look. New runs are let in again, unless this is what they are kept back
   * for. Asked every time, since a setup that was killed may have left the pause.
   */
  const found = async (is: Partial<DeployState>, { keepsHold = false } = {}): Promise<number> => {
    const all: DeployState = { ...none, ...is, at: time() };
    if (!keepsHold)
      try {
        await ask(dispatcher.operator, "end");
      } catch (e) {
        const why = `new runs may still be kept back: ${(e as Error).message}`;
        all.problem = all.problem ? `${all.problem}; ${why}` : why;
      }
    await keepState(cfg.dir, all);
    const said = all.problem ?? all.waiting;
    if (said && said !== (before.problem ?? before.waiting)) (all.problem ? warn : log)(said);
    return all.problem ? 1 : 0;
  };
  /** The same for what ends by itself, and is a problem when it has not after that long. */
  const wait = (
    waiting: string,
    hours: number,
    commit: string | null,
    o?: { keepsHold: boolean },
  ) => {
    const isSame = kindOf(before.waiting) === kindOf(waiting);
    const since = (isSame && before.since) || time();
    const isLong = now() - Date.parse(since) > hours * HOUR;
    return found(
      { commit, waiting, since, problem: isLong ? `${waiting}, and that since ${since}` : null },
      o,
    );
  };

  let commit: string | null = null;
  try {
    const mirror = `${cfg.dir}/repo.git`;
    // The factory's own repo, where its releases come from, by `dispatcher.deploy`: on GitHub
    // or on a Forgejo, which need not be the target's forge that `forge_provider` names.
    const [provider, source] = deploySource(cfg.repo);
    const forge = forgeOf(provider, {
      ...source,
      ...{ protectedBranch: cfg.branch, mirror, token: await readSecret(cfg.tokenFile) },
      self: dispatcher.webhooks.forge.self,
    });
    await forge.fetch();
    const $ = new shell.Shell().cwd(mirror);
    const was = basename(await realpath(app));
    const live = commitOf(was);
    if (!live) throw new Error(`the name of the live release has no commit: ${was}`);
    const head = `refs/heads/${cfg.branch}`;
    // Git knows nothing of one that was never pushed, and then says 128.
    const isKnown = await $`git cat-file -e ${live}^{commit}`.nothrow().quiet();
    const isOnIt = await $`git merge-base --is-ancestor ${live} ${head}`.nothrow().quiet();
    if (isKnown.exitCode === 0 && isOnIt.exitCode > 1)
      throw new Error(`git merge-base failed: ${isOnIt.stderr}`);
    if (isOnIt.exitCode !== 0) {
      const waiting = `${live} is live, which somebody deployed and ${cfg.branch} does not have`;
      return await wait(waiting, 24, null);
    }

    const records = await readRecords(cfg.dir);
    const newer = (await $`git rev-list --first-parent ${head} ^${live}`.text()).trim();
    let red: string | null = null;
    let pending: string | null = null;
    let masked: string | null = null;
    for (const c of newer.split("\n").filter(Boolean)) {
      const { state } = await forge.checks(c, [cfg.check]);
      if (state === "passed") {
        commit = c;
        break;
      }
      // Below a newer one that is still in CI, a red one may be one the forge cancelled for it:
      // the newer one says what main is, and is waited for. The red one stays in what is said,
      // so that a newer one whose CI never comes cannot hide it.
      if (state === "failed" && pending) masked ??= c;
      else if (state === "failed") red ??= c;
      else pending ??= c;
    }
    if (!commit) {
      const problem = ails(records, live);
      if (problem) return await found({ problem });
      if (red) return await found({ commit: red, problem: `${red} did not pass CI` });
      // None may ever come: the check has another name now, or CI skipped the commit.
      const inCi = masked
        ? `${pending} is in CI, after ${masked} did not pass`
        : `${pending} is in CI`;
      return await (pending ? wait(inCi, 3, pending) : found({}));
    }
    // Whoever did that had a reason, and it would be undone within two minutes.
    if (wasLive(records, commit)) {
      const waiting = `${live} is live, since somebody went back to it from ${commit}`;
      return await found({ commit, waiting });
    }
    const not = spent(records, commit, now());
    if (not) return await found({ commit, ...not });
    // A person is deploying right now, and their smoke test uses the same pause.
    const busy = () => wait("somebody is deploying", 1, commit, { keepsHold: true });
    const taken = await $`flock -n -E ${BUSY} ${lock} true`.nothrow().quiet();
    if (taken.exitCode === BUSY) return await busy();
    if (taken.exitCode !== 0) throw new Error(`flock failed: ${taken.exitCode} ${taken.stderr}`);

    const going = await ask(dispatcher.operator, "begin");
    if (going.length > 0)
      // No run takes six hours.
      return await wait(`runs: ${going.join(", ")} is being worked on`, 6, commit, {
        keepsHold: true,
      });
    const name = nameOf(commit);
    const note = (result: DeployRecord["result"]) =>
      appendFile(
        recordFile(cfg.dir),
        `${JSON.stringify({ at: time(), release: name, was, result })}\n`,
      );
    await note("began");
    const code = await deploy($, commit, { release: `${releases}/${name}`, dir: cfg.dir });
    if (code === 0) return await found({});
    if (code === BUSY) {
      await note("busy");
      return await wait("somebody is deploying", 1, commit);
    }
    const after = await readRecords(cfg.dir);
    if (wasLive(after, commit)) return await found({ problem: ails(after, commit.slice(0, 12)) });
    return await found({ commit, ...spent(after, commit, now()) });
  } catch (e) {
    warn((e as Error).stack ?? String(e));
    const why = String((e as Error).message)
      .split("\n")[0]
      ?.slice(0, 300);
    return await found({ commit, problem: `the look for a newer commit failed: ${why}` });
  }
}

/** Unpacks the commit beside the live release, and has it set itself up. */
async function deploy(
  $: InstanceType<typeof shell.Shell>,
  commit: string,
  { release, dir }: { release: string; dir: string },
): Promise<number> {
  const { bun, host } = await hostOf($, commit);
  log(`deploying ${commit} as ${basename(release)}`);
  await mkdir(release, { recursive: true });
  // Not through a pipe, which hides it when git fails.
  const tar = `${dir}/release.tar`;
  await $`git archive --format=tar -o ${tar} ${commit}`.quiet();
  await $`tar -xf ${tar} -C ${release} --no-same-owner`.quiet();
  const p = Bun.spawn(["bash", `${release}/infra/dispatcher/setup.sh`, bun, host.hostname], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  return p.exited;
}

if (import.meta.main) run((argv) => main(argv));
