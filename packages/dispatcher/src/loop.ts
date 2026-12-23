/**
 * The dispatcher's loop (build-spec P3.6, architecture sections 4, 10 and
 * 12): deals with jobs whose dispatcher died, brings the rest in step with the
 * outside, starts what there is room for, and sweeps up after runs.
 *
 * The parts stand alone: one that fails is logged and the next turn tries it
 * again, so a tracker that is down does not keep a VM alive.
 */
import { readdir } from "node:fs/promises";
import type { Follower } from "./follow";
import type { Proposer } from "./propose";
import type { Rechecker } from "./recheck";
import type { MainWatch } from "./red-main";
import type { Runner } from "./runner";
import type { Store } from "./store";

export interface LoopOptions {
  store: Store;
  follower: Pick<Follower, "start" | "pass">;
  runner: Pick<Runner, "check" | "take" | "stop" | "tidy">;
  /** Watches the CI of the protected branch. */
  watch: Pick<MainWatch, "pass">;
  /** Checks merged work again on staging. */
  rechecker: Pick<Rechecker, "pass" | "stop">;
  /** Proposes what the tickets lack that were sent back. */
  proposer: Pick<Proposer, "pass" | "stop">;
  /** Reads of merged pull requests how much of them people wrote (readPeople). */
  people: () => Promise<void>;
  /** Destroys the workers no run needs (janitorSweep). */
  sweep: () => Promise<unknown>;
  /** The folder with a folder of uploads per run. */
  uploads: string;
  /** A job is blocked when its dispatcher has died on it this many times in a row. */
  maxDeaths: number;
  /** How long a turn waits for the next when nothing wakes it. */
  tickMs: number;
  /** How often everything is read anew, webhook or not. */
  pollMs: number;
  sweepMs: number;
  now?: () => number;
  log: (msg: string) => void;
}

export class Loop {
  private readonly now: () => number;
  private polled = Number.NEGATIVE_INFINITY;
  private swept = Number.NEGATIVE_INFINITY;
  private sweeping: Promise<unknown> | null = null;
  private followed = true;
  private checked = true;
  private watched = true;
  private rechecked = true;
  private proposed = true;
  private read = true;
  private stopped = false;
  private woken = false;
  private wakeUp: (() => void) | null = null;
  private turned: number | null = null;

  constructor(private readonly o: LoopOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Goes round until stop(). Throws at once when the forge wants no checks before a merge. */
  async run(): Promise<void> {
    // So that a first turn that never ends is noticed too.
    this.turned = this.now();
    await this.o.follower.start();
    while (!this.stopped) {
      if (await this.turn()) this.turned = this.now();
      await this.sleep();
    }
    await this.sweeping;
  }

  /**
   * When it last went round with every part of it done; null until it runs. One
   * that fails in every turn is no better than a loop that stands still.
   */
  get lastTurn(): number | null {
    return this.turned;
  }

  /** Something has changed: look now. */
  wake(): void {
    this.woken = true;
    this.wakeUp?.();
  }

  /** Ends the runs where they can be carried on, and the loop after its turn. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.wake();
    const { runner, rechecker, proposer } = this.o;
    await Promise.all([runner.stop(), rechecker.stop(), proposer.stop()]);
  }

  /**
   * One time round. False when a part of it failed. What a run left behind does
   * not count: the sweep tries that again, and has alerts of its own.
   */
  async turn(): Promise<boolean> {
    const { store, follower, runner, watch, rechecker, proposer, log } = this.o;
    const { maxDeaths, pollMs, sweepMs } = this.o;
    // What wakes it from here on may come too late for this turn.
    this.woken = false;
    const recovered = await this.part("recovering", async () => {
      for (const { job, run, why } of store.recover(maxDeaths)) {
        log(`${job.ticket}: job ${job.id} is ${job.state}, ${why}`);
        if (run) await this.tidy(run);
      }
    });
    const poll = this.now() - this.polled >= pollMs;
    if (poll) this.polled = this.now();
    let whole = false;
    await this.part("following", async () => {
      whole = await follower.pass(poll);
    });
    // Only a poll looks at everything, so one that fails has to fail the turns up to the next poll too.
    if (poll) this.followed = whole;
    if (poll) this.checked = await this.part("checking what runs need", () => runner.check());
    // Before the runs, for a red one holds them back.
    if (poll) this.watched = await this.part("watching the protected branch", () => watch.pass());
    // So may what people had to change in the work of a class.
    if (poll) this.read = await this.part("reading what people changed", () => this.o.people());
    const started = await this.part("starting runs", async () => {
      for (let run = runner.take(); run; run = runner.take()) run.then(() => this.wake());
    });
    // After the runs: what there is room for goes to new work first.
    if (poll) this.rechecked = await this.part("checking staging", () => rechecker.pass());
    if (poll) this.proposed = await this.part("proposing", () => proposer.pass());
    if (!this.sweeping && this.now() - this.swept >= sweepMs) {
      this.swept = this.now();
      // Destroying takes minutes, and nothing here waits for it.
      this.sweeping = this.part("sweeping", () => this.sweep()).finally(() => {
        this.sweeping = null;
      });
    }
    const aside = this.rechecked && this.proposed;
    const polled = this.followed && this.checked && this.watched && this.read && aside;
    return recovered && whole && started && polled;
  }

  /** One run's leftovers must not keep the others'. */
  private tidy(runId: string): Promise<boolean> {
    return this.part(`tidying up after ${runId}`, () => this.o.runner.tidy(runId));
  }

  /** Destroys VMs and deletes uploads that no run needs, whatever became of the runs. */
  private async sweep(): Promise<void> {
    const { store, uploads, sweep, log } = this.o;
    await this.part("deleting uploads", async () => {
      for (const runId of await readdir(uploads)) await this.tidy(runId);
    });
    const began = this.now();
    try {
      await sweep();
      // What a run has met since then, this sweep does not speak for. If only
      // cloning fails, the next run finds that out again: it is the trial.
      if (store.resume("proxmox", began)) log("proxmox: back, new work goes on");
    } catch (e) {
      const { message } = e as Error;
      log(`sweeping failed: ${message}`);
      store.pause("proxmox", message);
    }
  }

  private async part(what: string, act: () => Promise<void>): Promise<boolean> {
    try {
      await act();
      return true;
    } catch (e) {
      this.o.log(`${what} failed: ${(e as Error).stack ?? e}`);
      return false;
    }
  }

  private async sleep(): Promise<void> {
    if (this.woken || this.stopped) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.o.tickMs);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wakeUp = null;
  }
}
