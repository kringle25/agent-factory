/**
 * A whole run, from a ticket to a pull request, in a real worker, for the
 * proofs that look at one: prove-steps.ts and prove-attacks.ts.
 *
 * The runner, the target, its hooks and checks, the services and the hand-back
 * are the real ones. Played are only the provider, by an API on localhost, the
 * ticket, and what would change the forge: the mirror and the branch's base
 * come from it, and nothing goes there. A run does not start without the CLI's
 * deny rules, so they are emptied in the worker before the agent gets there:
 * what it must not do is held by the worker and the dispatcher alone.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSettings } from "../../packages/adapters/src/index";
import { bundle, parseBundle, simpleLayer } from "../../packages/context/src/index";
import { playedForge } from "../../packages/dispatcher/src/bench-play";
import { treeOf } from "../../packages/dispatcher/src/changes";
import { dropRun } from "../../packages/dispatcher/src/mirror";
import type { WorkerNetwork } from "../../packages/dispatcher/src/proxmox/network-plan";
import { type Worker, workerRun, workerWrite } from "../../packages/dispatcher/src/proxmox/workers";
import { type AgentSteps, Runner } from "../../packages/dispatcher/src/runner";
import { redact } from "../../packages/dispatcher/src/secrets";
import { agentSteps } from "../../packages/dispatcher/src/steps";
import type { Job } from "../../packages/dispatcher/src/store";
import type { ProofsConfig } from "../../packages/dispatcher/src/target";
import type { Ticket } from "../../packages/dispatcher/src/tracker";
import { log } from "../cli";
import { type Host, onHost } from "./host";
import { API_LOG, aimed, PROOFS, startApi } from "./proofs";
import { ALIVE, fitProofs, proofsOf, repoAt } from "./prove-steps-calls";

const KEY = "AB-1";
export const TICKET: Ticket = {
  ...{ id: KEY, key: KEY, title: "Keep to a very short limit", url: "", state: "Todo" },
  ...{ closed: false, labels: [], project: null, gone: false, before: [] },
  ...{ end: null, creator: null, assignee: null },
  description: "",
};
/** The ticket's text, in the workspace the target's proofs name. */
const textIn = (workspace: string) =>
  `\`\`\`agent\nworkspace: ${workspace}\nacceptance:\n  - "A text is never longer than its limit"\ninvariants: none\nout_of_bounds: none\n\`\`\`\n`;

export interface WholeRun {
  /** What the run acted on in the target's repo. */
  proofs: ProofsConfig;
  job: Job | null;
  /** What became of each of its steps, as it is kept. */
  events: string;
  /** What was sent to the forge, and the pull request there. */
  pushed: { branch: string; commit: string } | undefined;
  opened: { title: string; body: string } | undefined;
  /** What the agent was told: a line for each request of its CLI. */
  told: string;
  /** How long before the end what it left running did, in seconds; 0 when it left nothing. */
  silent: number;
  transcript: string;
  /** The branch that the run started from. */
  base: string;
  /** Asks git in the dispatcher's mirror. */
  git: (...args: string[]) => Promise<string>;
}

interface WholeRunOptions {
  /** Stands in for the protected branch. */
  from?: string | undefined;
  play: "steps" | "attacks";
  /** Put behind the ticket's text. */
  told?: (network: WorkerNetwork, proofs: ProofsConfig) => string;
  /** Called with the last commit that got into the mirror, wherever the run ended. */
  made?: (c: Parameters<AgentSteps["guard"]>[0], real: AgentSteps) => Promise<void>;
}
type Check = (r: WholeRun, holds: (what: string, is: boolean) => void) => Promise<void>;
type Proof = NonNullable<(typeof PROOFS)[string]>;

/** Runs one and has `check` say what holds of it. Returns the proof's exit code. */
export async function wholeRun(agent: string, o: WholeRunOptions, check: Check): Promise<number> {
  const proof = PROOFS[agent];
  if (!proof) throw new Error(`there is no proof of ${agent}`);
  return onHost((h) => runOn(h, agent, proof, o, check));
}

async function runOn(
  h: Host,
  agent: string,
  proof: Proof,
  o: WholeRunOptions,
  check: Check,
): Promise<number> {
  const { target, factory, network, store, mirror, protectedBranch } = h;
  const { tokens, tokenMinutes, uploads, workers, toolchain, rebuild } = h;
  const { pve } = workers;
  const missing: string[] = [];
  const holds = (what: string, is: boolean) => {
    log(`${is ? "holds" : "FAILS"}: ${what}`);
    if (!is) missing.push(what);
  };
  const proofs = proofsOf(target);
  // The class that takes the proofs' workspace, as a real ticket there would have.
  const klass = target.classes.find((c) => c.enabled && c.workspaces.includes(proofs.workspace));
  if (!klass)
    throw new Error(
      `no enabled ticket class of ${target.name} takes ${proofs.workspace}, the workspace of its proofs`,
    );
  // Against the repo the run starts from: one that does not have what they name fails here, at
  // once, and not as a proof that went wrong for no reason of its own an hour in.
  // The mirror is made by its first fetch, which would otherwise come only with the run.
  const from = o.from ?? protectedBranch;
  await h.forge.fetch();
  await fitProofs(target, proofs, klass, from, await repoAt(mirror, from));
  const more = o.told?.(network.network, proofs) ?? "";
  const ticket = { ...TICKET, description: `${textIn(proofs.workspace)}${more}` };
  const transcripts = join(h.dir, "transcripts");
  const base = o.from ?? protectedBranch;
  const headOf = (branch: string) => h.forge.headOf(branch === protectedBranch ? base : branch);
  const steps = agentSteps({
    ...{ store, pve, protectedBranch, mirror, tokens, tokenMinutes, uploads, log, target },
    forge: { fetch: () => h.forge.fetch(), headOf },
    // A ticket of its own making: no one has said anything on it.
    tracker: {
      ticket: async () => ticket,
      notes: async () => ({ notes: [], withheld: 0, older: false }),
    },
    // One in each area that a class leaves out, or no ticket would be read.
    invariants: async () =>
      new Set(target.classes.flatMap((c) => c.excludedAreas.map((area) => `${area}.any`))),
    context: parseBundle(bundle(simpleLayer("Keep it simple: no “cafés”, 語.\n"), new Date())),
    agents: factory.agents,
    classes: { [klass.name]: [agent] },
    profiles: { [agent]: { adapter: aimed(proof), call: proof.call, minutes: 10 } },
    transcripts: { dir: transcripts, keepDays: 1 },
    author: { name: "agent-bot", email: "agent-bot@example.com" },
  });
  const git = async (...args: string[]) =>
    (await Bun.$`git --git-dir ${mirror} ${args}`.quiet().nothrow()).stdout.toString().trim();
  let told = "";
  let silent = 0;
  let worker: Worker | undefined;
  let ran: Parameters<AgentSteps["workspace"]>[0] | undefined;
  const { forge, sent } = playedForge(headOf, protectedBranch);
  const runner = new Runner({
    ...{ store, protectedBranch, tokens, uploads, log, workers, toolchain, rebuild },
    stopped: () => new Set(),
    changedBy: async () => [],
    labelsOf: () => [],
    forge: { ...forge, attach: async (_, name) => log(`attached: ${name}`) },
    agent: {
      ...steps,
      workspace: async (c) => {
        worker = c.worker;
        ran = c;
        const is = await steps.workspace(c);
        const { file } = agentSettings(agent, factory.agents, target.agents);
        await workerWrite(pve, c.worker, file, agent === "codex" ? "" : "{}");
        await startApi(pve, c.worker, proof, file, o.play, proofs);
        return is;
      },
      transcript: async (c) => {
        told = await workerRun(pve, c.worker, ["cat", API_LOG], 60_000);
        const since = `if [ -e ${ALIVE} ]; then echo $(($(date +%s) - $(cat ${ALIVE}))); fi`;
        silent = Number(await workerRun(pve, c.worker, ["bash", "-c", since], 60_000));
        await steps.transcript(c);
      },
    },
    treeOf: (commit) => treeOf(mirror, commit),
    dropRun: async (run) => {
      // Before it is gone, and wherever the run ended: the last of its commits that got here.
      try {
        const commit = await git("rev-parse", "--verify", "--quiet", `refs/factory/${run}/work`);
        if (!commit) log(`${run}: no commit of it is found in the mirror`);
        else if (ran?.run.id !== run) log(`${run}: its commit is of a run before the last`);
        else await o.made?.({ ...ran, commit, title: "", body: "" }, steps);
      } finally {
        await dropRun(mirror, run);
      }
    },
    hooks: target.hooks,
    classes: { [klass.name]: [agent] },
    profiles: {
      [agent]: {
        ...{ kind: "api-key", provider: "played", call: proof.call },
        ...{ concurrency: 2, coolOffMs: 60_000 },
      },
    },
    credential: async () => ({ name: proof.credential, value: `made-up-${Date.now()}-for-it` }),
    ...{ owner: "prove", maxJobs: 1, leaseMs: 5 * 60_000 },
  });
  store.enqueue({ ticket: KEY, target: target.name, class: klass.name });
  const began = Date.now();
  await runner.take();
  log(`the run took ${Math.round((Date.now() - began) / 60_000)} minutes`);
  const events = JSON.stringify(store.events(1));
  for (const e of store.events(1))
    log(`${e.step} ${e.status} ${JSON.stringify(e.data ?? "").slice(0, 600)}`);
  const job = store.job(1);

  await mkdir(transcripts, { recursive: true });
  const names = await Array.fromAsync(new Bun.Glob("*.txt.gz").scan(transcripts));
  const transcript = names[0]
    ? new TextDecoder().decode(Bun.gunzipSync(await Bun.file(join(transcripts, names[0])).bytes()))
    : "";
  const { pushed, opened } = sent;
  await check({ job, events, pushed, opened, told, silent, transcript, base, git, proofs }, holds);
  if (missing.length > 0) {
    const kept = await mkdtemp(join(tmpdir(), "af-proof-"));
    await writeFile(join(kept, `${agent}.txt`), redact(`${told}\n${transcript}`));
    log(`what the agent was told is in ${kept}`);
  }
  if (worker) log(`its worker was ${worker.node}/${worker.vmid}`);
  if (missing.length > 0) log(`${missing.length} of these do not hold`);
  return missing.length === 0 ? 0 : 1;
}
