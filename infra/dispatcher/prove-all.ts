#!/usr/bin/env bun
/**
 * Runs every live proof, one after the other, and leaves what they found for
 * `GET /proofs` (build-spec P5.12, runbook docs/runbooks/live-proofs.md).
 *
 *   bun run proofs:run      # every proof of the release this is part of
 *   bun run proofs:resume   # clears up after one that was killed: its pause goes, and it counts as failed
 *
 * agent-factory-live-proofs.service starts it every night and after a deploy.
 * No run starts beside a proof: it pauses the dispatcher, under a name of its
 * own, and waits for the runs and the template build that are going on, and for
 * a play of the benchmark.
 */
import { mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  awaitProofs,
  beginProofs,
  endProofs,
  isQuick as isQuickProof,
  keepProofs,
  lastProofs,
  leaveProofs,
  missProofs,
  PROVING,
  type ProofsResult,
  parseProofsConfig,
  quickInto,
  wholeInto,
} from "../../packages/dispatcher/src/proofs";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import { openDb, Store } from "../../packages/dispatcher/src/store";
import { log, ROOT, readConfig, run, warn } from "../cli";
import { PROOFS as AGENTS } from "../live/proofs";
import { buildFirst, myTurn, onlyOne, quiet } from "./quiet";

/** Where the live release is linked; setup.sh does that. */
const APP = "/opt/agent-factory";
const MIN = 60_000;
/** For how many tries of the lock it counts that proofs wait for it. */
const TRIES = 10;
/** Of one that fails, how many of its last lines are kept, beside those that say what failed. */
const KEPT = 30;
const FAILED = /^(FAILS|PROBLEM)/;

/** Each proof and its command, the quickest first. Its exit code 0 says that it holds. */
export const PROOFS: Readonly<Record<string, readonly string[]>> = {
  classes: ["infra/live/prove-classes.ts"],
  bot: ["infra/live/prove-bot.ts"],
  access: ["infra/proxmox/access.ts", "prove"],
  workers: ["infra/proxmox/workers.ts", "prove"],
  graph: ["infra/live/prove-graph.ts"],
  staging: ["infra/live/prove-staging.ts"],
  ...Object.fromEntries(
    ["agent", "steps", "attacks"].flatMap((what) =>
      Object.keys(AGENTS).map((cli) => [`${what} ${cli}`, [`infra/live/prove-${what}.ts`, cli]]),
    ),
  ),
};

/** Runs one, says what it says, and ends it when its time is over. */
async function prove(
  name: string,
  cmd: readonly string[],
  { cwd, tmp, limitMs }: { cwd: string; tmp: string; limitMs: number },
) {
  log(`== ${name}`);
  const began = Date.now();
  const p = Bun.spawn([process.execPath, ...cmd], {
    ...{ cwd, env: { ...process.env, TMPDIR: tmp } },
    ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    // A group of its own, so that what it has started ends with it.
    detached: true,
  });
  let isLate = false;
  const late = setTimeout(() => {
    isLate = true;
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch (e) {
      // It ended by itself just before.
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  }, limitMs);
  const said: string[] = [];
  const hear = async (from: ReadableStream<Uint8Array<ArrayBuffer>>, say: (m: string) => void) => {
    let rest = "";
    const text = new TextDecoder();
    for await (const part of from) {
      const lines = (rest + text.decode(part, { stream: true })).split("\n");
      rest = lines.pop() as string;
      for (const l of lines) {
        say(l);
        said.push(l);
      }
    }
    if (rest) {
      say(rest);
      said.push(rest);
    }
  };
  await Promise.all([hear(p.stdout, log), hear(p.stderr, warn), p.exited]);
  clearTimeout(late);
  const minutes = Math.round((Date.now() - began) / MIN);
  if (isLate) said.push("its time was over; its worker may still be there (worker:list)");
  const holds = p.exitCode === 0 && !isLate;
  log(`== ${name} ${holds ? "holds" : "DOES NOT HOLD"}, ${minutes} minutes`);
  const from = said.length - KEPT;
  const kept = said.filter((l, i) => i >= from || FAILED.test(l));
  return { name, holds, minutes, said: holds ? [] : kept };
}

export async function main(
  argv: string[],
  { proofs = PROOFS, app = APP, own = ROOT.pathname, everyMs = 30_000, minuteMs = MIN } = {},
): Promise<number> {
  if (argv.length > 1 || !["resume", "quick"].includes(argv[0] ?? "resume")) {
    console.error("usage: bun infra/dispatcher/prove-all.ts [resume|quick]");
    return 2;
  }
  // After a deploy: those that need no agent, beside the work that goes on. The agents' proofs
  // take hours, and live tickets try the same steps; they run every night instead.
  const isQuick = argv[0] === "quick";
  if (isQuick) proofs = Object.fromEntries(Object.entries(proofs).filter(([n]) => isQuickProof(n)));
  const { dispatcher, workers } = (await readConfig("factory.yaml")) as {
    dispatcher: { state_file: string; proofs: unknown };
    workers: { template: unknown };
  };
  const cfg = parseProofsConfig(dispatcher.proofs);
  const { lockFile, rebuildFile } = parseTemplateConfig(workers.template);
  const template = { lockFile, rebuildFile };
  const dir = dirname(cfg.file);
  await mkdir(dir, { recursive: true });
  const isResume = argv[0] === "resume";
  // A deploy moves the link while they wait or run. They stay with what they began with.
  const here = await realpath(own);
  const release = basename(here);
  const areComing = (of: string) => {
    const until = new Date(Date.now() + TRIES * everyMs).toISOString();
    return awaitProofs(cfg.file, { release: of, until });
  };
  /** The release that went live since, when this host has another one now. */
  const next = async () => {
    const live = await realpath(app).catch(() => here);
    return live !== here && dirname(live) === dirname(here) ? live : null;
  };
  /** The service cannot be started again while it is this one, so these start the next ones. */
  const handOver = async (live: string): Promise<number> => {
    const name = basename(live);
    const { scripts } = await Bun.file(join(live, "package.json")).json();
    const script = isQuick && scripts["proofs:quick"] ? "proofs:quick" : "proofs:run";
    if (!scripts[script]) {
      log(`${name} went live meanwhile, and ${name} has no live proofs`);
      return 1;
    }
    log(`${name} went live meanwhile, so its proofs run now`);
    await areComing(name);
    return Bun.spawn(["bun", "run", script], {
      cwd: live,
      stdio: ["ignore", "inherit", "inherit"],
    }).exited;
  };
  let waitMs = cfg.waitMinutes * minuteMs;
  let free: () => void;
  try {
    const began = Date.now();
    free = isResume
      ? await onlyOne(dir)
      : await myTurn(dir, waitMs, everyMs, undefined, () => areComing(release));
    waitMs -= Date.now() - began;
  } catch (e) {
    const why = (e as Error).message;
    if (isResume) {
      // The pause is theirs, and they take it back.
      log(`nothing to clear up: ${why}`);
      return 0;
    }
    const live = await next();
    if (live) {
      warn(`gave up: ${why}`);
      return handOver(live);
    }
    await missProofs(cfg.file, release, why);
    throw e;
  }
  // Before the state file is opened: it may have the schema of that release by now.
  const meanwhile = isResume ? null : await next();
  if (meanwhile) {
    free();
    return handOver(meanwhile);
  }
  let holds = false;
  const db = openDb(dispatcher.state_file);
  const store = new Store(db);
  try {
    if (isResume) {
      if (store.resume(PROVING)) log("took back the pause of the live proofs");
      await endProofs(cfg.file);
      return 0;
    }
    const names = Object.entries(proofs);
    // Their time bounds how long the janitor spares workers. The quick ones wait for no run,
    // but they do wait for a template build that is wanted, so the wait counts for them too.
    const all = (cfg.waitMinutes + names.length * cfg.limitMinutes) * minuteMs;
    await beginProofs(cfg.file, { release, until: new Date(Date.now() + all).toISOString() });
    const result: ProofsResult = { release, ended: "", why: null, proofs: [] };
    try {
      // What the last ones kept to look at. It is on the disk of the queue.
      const tmp = join(dir, "tmp");
      await rm(tmp, { recursive: true, force: true });
      await mkdir(tmp);
      // The quick ones use no agent, so no work waits for them; the janitor leaves the workers
      // they clone while their file says they are going (isProving).
      if (!isQuick) store.pause(PROVING, "the live proofs are running");
      for (const [name, cmd] of names) {
        // Each time: a build may have begun since the last one.
        const began = Date.now();
        // The quick ones go beside the work, but not beside a template build that is wanted.
        result.why = isQuick
          ? await buildFirst(template, waitMs, everyMs)
          : await quiet(store, template, waitMs, everyMs);
        waitMs -= Date.now() - began;
        if (result.why !== null || (await next())) break;
        const limitMs = cfg.limitMinutes * minuteMs;
        result.proofs.push(await prove(name, cmd, { cwd: here, tmp, limitMs }));
      }
    } catch (e) {
      // The state file may be the next release's by now, and these cannot read it.
      if (await next()) warn(`ended: ${(e as Error).message}`);
      else {
        result.why = (e as Error).message;
        throw e;
      }
    } finally {
      // When there is a next release, its own say how it went.
      if (!(await next())) {
        result.ended = new Date().toISOString();
        // The quick ones keep what the agents' said the last time; a whole run is one itself.
        // A last result that cannot be read makes the agents' count as too old, which is told.
        const before = () =>
          lastProofs(cfg.file).catch((e) => {
            warn(`the last result could not be read: ${(e as Error).message}`);
            return null;
          });
        const kept = isQuick
          ? quickInto(await before(), result)
          : wholeInto(await before(), result);
        holds = await keepProofs(cfg.file, kept);
        log(
          holds
            ? `all ${result.proofs.length} live proofs hold`
            : `LIVE PROOFS FAILED${result.why ? `: ${result.why}` : ""}`,
        );
      } else await leaveProofs(cfg.file);
    }
  } finally {
    store.resume(PROVING);
    free();
    db.close();
  }
  const live = await next();
  if (live) return handOver(live);
  return holds ? 0 : 1;
}

if (import.meta.main) run((argv) => main(argv));
