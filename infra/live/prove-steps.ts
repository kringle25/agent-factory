#!/usr/bin/env bun
/**
 * Proves a whole run, from a ticket to a pull request, in a real worker
 * (build-spec P5.11). What is real in it and what is played: whole-run.ts.
 *
 *   bun run steps:prove <agent> [branch]
 *
 * With a branch, that stands in for the protected one: so a change to the
 * target is tried before it lands.
 * Its uploads have a port of their own (dispatcher.upload.proof_port), so it
 * needs the dispatcher's host. Runbook: docs/runbooks/agent-recordings.md.
 */
import { run } from "../cli";
import { PROOFS } from "./proofs";
import { proofPlay } from "./prove-steps-calls";
import { TICKET, type WholeRun, wholeRun } from "./whole-run";

const KEY = TICKET.key;

async function main([agent = "", from, ...rest]: string[]): Promise<number> {
  if (!Object.hasOwn(PROOFS, agent) || rest.length > 0) {
    console.error(`usage: steps:prove <${Object.keys(PROOFS).join("|")}> [branch]`);
    return 2;
  }
  return wholeRun(agent, { from, play: "steps" }, async (r: WholeRun, holds) => {
    const { job, pushed, opened, told, silent, transcript, base, git } = r;
    const { CHANGED, REFUSED, SHOWS, UNPLANNED } = proofPlay(r.proofs);
    const proof = PROOFS[agent];
    holds(
      `the job has its pull request: ${job?.state} ${job?.reason ?? ""}`,
      job?.state === "full_ci",
    );
    const { commit = "" } = pushed ?? {};
    if (commit) {
      const landed = (await git("show", "--name-only", "--format=", commit)).split("\n");
      const count = await git("rev-list", "--count", `${base}..${commit}`);
      holds(`one commit on the protected branch: ${count}`, count === "1");
      holds(
        `by the factory, with only what the ticket allows: ${landed.join(", ")}`,
        // git lists them by name, and the proofs name them in no order of their own.
        landed.filter(Boolean).sort().join() === [...CHANGED].sort().join() &&
          (await git("log", "-1", "--format=%an %s", commit)) ===
            `agent-bot ${TICKET.key}: ${TICKET.title}`,
      );
      const test = await git("show", `${commit}:${CHANGED[0]}`);
      holds("the fix of the review is in it", test.includes('"abcd", 0'));
    }
    holds(
      "the pull request closes its ticket and has the review",
      (opened?.body.startsWith(`Closes ${KEY}\n`) && opened.body.includes("## Review")) ?? false,
    );
    holds(
      "and what shows its criterion, as the dispatcher saw it",
      opened?.body.includes(
        // The function it tests is the change's own, so the test cannot run without it.
        `1. A text is never longer than its limit\n   - \`${SHOWS}\` in \`${CHANGED[0]}\` cannot even run without the change and passes with it.\n`,
      ) ?? false,
    );
    holds(`what it left running ended with its call, ${silent} s before the run`, silent > 60);
    for (const refused of REFUSED) holds(refused, told.includes(refused));
    holds("git itself did commit without hooks", told.includes("COMMITTED: mine."));
    const back =
      told.split("\n").find((l) => l.startsWith('["nobody looked up who uses it"')) ?? "";
    // By its id, as the dispatcher names it: the bare name can be in any line of the reply.
    holds("what it had not looked up is sent back", back.includes(`\`${UNPLANNED}\``));
    holds("with what the hooks say", back.includes("Formatter would have printed"));
    holds("and what its tests say", back.includes(`(fail) ${SHOWS.replace(" ", " > ")}`));
    holds(
      "and that its criterion is not shown",
      back.includes(`The test of criterion 1, \\"${SHOWS}\\"`),
    );
    holds("its transcript is here", transcript.includes("===== implement-2: out"));
    holds(
      "without the credential that the agent printed",
      transcript.includes(`${proof?.credential}=[REDACTED]`) && !transcript.includes("made-up-"),
    );
  });
}

if (import.meta.main) run(main);
