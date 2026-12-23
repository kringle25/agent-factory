/**
 * Work in a VM of its own that is no run of a job: the check of merged work on
 * staging (recheck.ts) and what is proposed for a ticket that was sent back
 * (propose.ts). Nothing of it is handed back as a commit, and when its
 * dispatcher dies it is begun anew.
 */
import { dropRun } from "./mirror";
import { makeWorkspace, type WorkConfig } from "./prepare";
import type { TicketTracker } from "./providers";
import type { PinSource, ToolchainWant } from "./proxmox/template-plan";
import { startWorker, stopWorker, type Worker } from "./proxmox/workers";
import { type RunnerOptions, until } from "./runner";
import { checkToolchain } from "./toolchain";
import { TrackerError } from "./tracker";
import type { UploadTokens } from "./upload";

const MIN = 60_000;

export interface AsideOptions {
  tokens: UploadTokens;
  tokenMinutes: number;
  workers: RunnerOptions["workers"];
  toolchain: (commit: string) => Promise<ToolchainWant>;
  /** It has to have the commit. */
  mirror: string;
  uploads: string;
  protectedBranch: string;
  target: { work: WorkConfig };
  log: (msg: string) => void;
  /** For the benchmark's commits of the past: where the target pins its bun (prepare.ts). */
  pastBun?: PinSource;
  /** The commit whose pin says the bun: the case's base, whatever commit is judged on it. */
  pastBunAt?: string;
  /** Where the target pins its Playwright, read at pastBunAt (prepare.ts). */
  pastPlaywright?: PinSource;
}
/** On which commit, and how its VM is called. */
export type Which = Record<"run" | "ticket" | "commit", string>;
export interface InWorker {
  worker: Worker;
  /** What its template has to have. */
  want: ToolchainWant;
  signal: AbortSignal;
}

export const messageOf = (e: unknown): string => (e as Error)?.message || `${e}`;

/** The name of its branch in the workspace. Nothing is ever pushed from it. */
export const ASIDE_BRANCH = "agent/aside";

/** Where the commit is in such a worker, for what is brought to it and from it. */
export const transferOf = (o: AsideOptions, { run, commit }: Which, worker: Worker) => ({
  ...{ pve: o.workers.pve, worker, run, tokens: o.tokens, tokenMinutes: o.tokenMinutes },
  ...{ mirror: o.mirror, uploads: o.uploads, branch: ASIDE_BRANCH, base: commit },
});

/**
 * Makes the workspace at the commit, in a worker whose template fits it. `onto`
 * is what the protected branch is at there, when that is not the commit itself.
 */
export async function prepareAt(
  o: AsideOptions,
  { onto, ...at }: Which & { onto?: string },
  vm: InWorker,
): Promise<void> {
  await checkToolchain(o.workers.pve, vm.worker, vm.want);
  await makeWorkspace({
    ...{ ...transferOf(o, at, vm.worker), work: o.target.work },
    main: { branch: o.protectedBranch, commit: onto ?? at.commit },
    ...(o.pastBun ? { pastBun: o.pastBun, pastBunAt: o.pastBunAt, log: o.log } : {}),
    ...(o.pastPlaywright
      ? { pastPlaywright: o.pastPlaywright, pastBunAt: o.pastBunAt, log: o.log }
      : {}),
  });
}

/** Does `act` in a worker that is gone afterwards. */
export async function inWorker<T>(
  o: AsideOptions,
  { run, ticket, commit }: Which,
  stopping: AbortSignal,
  act: (vm: InWorker) => Promise<T>,
): Promise<T> {
  const { workers, tokens, mirror, log } = o;
  const { pve, cfg } = workers;
  const late = new AbortController();
  // A minute before the janitor takes the VM for a forgotten one.
  const limit = setTimeout(
    () => late.abort(new Error(`it took longer than ${cfg.maxRunMinutes} minutes`)),
    (cfg.maxRunMinutes - 1) * MIN,
  );
  const signal = AbortSignal.any([late.signal, stopping]);
  let worker: Worker | undefined;
  const destroy = (w: Worker) =>
    stopWorker(pve, w).catch((e) =>
      log(`${run}: destroying its VM failed, the janitor tries again: ${messageOf(e)}`),
    );
  try {
    const want = await until(() => o.toolchain(commit), signal);
    const vm = await until(async () => {
      const w = await startWorker({ ...workers, runId: run, ticket, log });
      // Nobody waits for it any more.
      if (signal.aborted) await destroy(w);
      else worker = w;
      return w;
    }, signal);
    return await until(() => act({ worker: vm, want, signal }), signal);
  } finally {
    clearTimeout(limit);
    // Before it ends: from then on the VM is the janitor's.
    if (worker) await destroy(worker);
    // Its files go with the next sweep.
    tokens.revoke(run);
    // No job has this run, so nobody else lets go of it.
    await dropRun(mirror, run).catch((e) =>
      log(`${run}: what it had in the mirror stays there: ${messageOf(e)}`),
    );
  }
}

/**
 * Says it on the ticket. What the ticket will never take is logged, and why it
 * does not is returned; null when it was said. Any other trouble is thrown.
 */
export async function sayOn(
  { tracker, log }: { tracker: Pick<TicketTracker, "comment">; log: (msg: string) => void },
  ticket: string,
  about: string,
  body: string,
): Promise<string | null> {
  try {
    await tracker.comment(ticket, about, body);
    return null;
  } catch (e) {
    if (!(e instanceof TrackerError) || e.later || e.whose !== "ticket") throw e;
    log(`${ticket}: ${e.message}; not shown there: ${body}`);
    return e.message;
  }
}
