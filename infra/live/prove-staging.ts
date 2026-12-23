#!/usr/bin/env bun
/**
 * Proves in a real worker that merged work is checked again on the commit that
 * staging runs (build-spec P6.7, architecture section 4, step 17).
 *
 *   bun run staging:prove
 *
 * The target, its services, its staging's commit and the test are the real
 * ones. Played are the ticket and its job, which is said to have been merged a
 * few commits ago with two criteria: one that a test of the target shows, and
 * one whose test is not there. Nothing goes to the forge or the tracker.
 * Its uploads have a port of their own (dispatcher.upload.proof_port), so it
 * needs the dispatcher's host. Runbook: docs/runbooks/live-proofs.md.
 */
import type { PullRequest } from "../../packages/dispatcher/src/forge";
import { Rechecker } from "../../packages/dispatcher/src/recheck";
import { STEPS } from "../../packages/dispatcher/src/store";
import { log, run } from "../cli";
import { type Host, onHost } from "./host";
import { proofsOf } from "./prove-steps-calls";

const MIN = 60_000;
/** How many commits ago it is said to have been merged: staging has run one of these. */
const BACK = 5;

async function prove({ target, factory, network, dir, store, forge, ...host }: Host) {
  const { mirror, protectedBranch } = host;
  /** A test of the target that passes on staging's commit, as its proofs name it: best one that needs its services. */
  const SHOWN = proofsOf(target).stagingTest;
  const GONE = { path: SHOWN.path, name: "no test has this title" };
  await forge.fetch();
  const head = await forge.headOf(protectedBranch);
  const last = ["rev-list", "--first-parent", `-${BACK + 1}`, `${head}`];
  const mergeCommit = (await Bun.$`git --git-dir ${mirror} ${last}`.text())
    .trim()
    .split("\n")
    .at(-1);
  if (!mergeCommit) throw new Error(`${protectedBranch} has no commits`);
  const merged = { number: 1, merged: true, open: false, mergeCommit } as PullRequest;

  store.enqueue({ ticket: "AB-1", target: target.name, class: "played" });
  const l = store.claim({ owner: "prove", leaseMs: MIN, limit: 1 });
  if (!l) throw new Error("the played job cannot be claimed");
  store.startRun(l, "ab-1-1-1", "played");
  const criteria = [SHOWN, GONE].map((shown, i) => ({ criterion: i + 1, shown: [shown] }));
  for (const s of STEPS)
    if (s === "review") store.step(l, s, "done", { criteria });
    else store.step(l, s, "done");
  store.opened(l, merged.number);
  store.release(l, { state: "done", run: { result: "done" } });

  const rechecker = new Rechecker({
    ...{ ...host, store },
    forge: {
      pull: async () => merged,
      headOf: (branch) => forge.headOf(branch),
      fetch: () => forge.fetch(),
      checks: (commit, required) => forge.checks(commit, required),
    },
    tracker: { comment: async () => true },
    target: {
      ...{ staging: target.staging, work: target.work, services: target.services },
      past: target.past,
      browserTests: target.rules.browserTests,
    },
  });
  await rechecker.pass();
  if (store.toRecheck().length > 0)
    throw new Error("staging is not known to have run any of these");
  await rechecker.ended();
  const [{ result, what } = { result: "held or not ended", what: "" }] = store.notHeld(0);
  log(`${result}: ${what}`);
  // Both ran in the same worker, so the first has to be no part of what is wrong.
  const isRight =
    result === "unknown" &&
    what.includes("no test shows these anymore") &&
    what.includes(`The test of criterion 2, "${GONE.name}"`) &&
    !what.includes("criterion 1");
  log(
    `${isRight ? "holds" : "FAILS"}: the one that passes holds, and nothing shows the one that is gone`,
  );
  return isRight ? 0 : 1;
}

async function main(args: string[]): Promise<number> {
  if (args.length > 0) {
    console.error("usage: staging:prove");
    return 2;
  }
  return onHost(prove);
}

if (import.meta.main) run(main);
