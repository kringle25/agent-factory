#!/usr/bin/env bun
/**
 * Plays the benchmark's cases on the dispatcher's host, or proves them (docs/
 * runbooks/benchmark.md). benchmark.ts starts it there, from the commit that is
 * to be tried, beside the live release and without changing it:
 *
 *   play.ts play <profile> [--plain] [--commit <id>] [--rules <file>] [--max <plays>] [case...]
 *   play.ts prove [case...]
 *
 * Only what has no result yet is played, and each result is kept at once, so it
 * can be ended and started again. `benchmark.at_once` of them go together, while
 * no run and no live proof is going; after them the others get their turn.
 */
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Context, parseBundle } from "../../packages/context/src/index";
import type { NotPlayed } from "../../packages/dispatcher/src/bench-play";
import {
  type BenchCase,
  COMMIT,
  keepDrop,
  keepPlay,
  keepWasted,
  mergeResults,
  type Play,
  type Played,
  parseResults,
  type Results,
  spentOf,
  toPlay,
  versionOf,
} from "../../packages/dispatcher/src/benchmark";
import { PROVING, parseProofsConfig } from "../../packages/dispatcher/src/proofs";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import { cleanJson } from "../../packages/dispatcher/src/secrets";
import { Store } from "../../packages/dispatcher/src/store";
import { log, readConfig, run, warn } from "../cli";
import { onWorkers } from "../live/bench";
import { casesOf, proofIn, readBench } from "./bench-config";
import { myTurn, openLive, quiet } from "./quiet";

const USAGE =
  "usage: play.ts play <profile> [--plain] [--commit <id>] [--rules <file>] [--max <plays>] [case...] | prove [case...]";
const MIN = 60_000;
/** One that could not be played may be the cluster's bad moment. More in a row are not. */
const MAX_NOT_PLAYED = 3;

/** Writes what there is then, one after the other: those that go together end when they like. */
function writer(file: string, now: () => unknown): () => Promise<unknown> {
  let written: Promise<unknown> = Promise.resolve();
  return () => {
    // One that failed says so itself, and does not keep the next from being written.
    written = written
      .catch(() => {})
      .then(async () => {
        await Bun.write(`${file}.new`, `${cleanJson(now(), 2)}\n`);
        await rename(`${file}.new`, file);
      });
    return written;
  };
}

/** What works in a worker. `nth` tells the plays of one start apart. */
export interface Acts {
  play: (
    c: BenchCase,
    nth: number,
    o: { name: string; context: Context; plain: boolean },
    stopping: AbortSignal,
  ) => Promise<Play | NotPlayed>;
  /** Says why a case is no use; null when it is. */
  prove: (c: BenchCase, nth: number, stopping: AbortSignal) => Promise<string | null>;
}
/** Sets the host up once for all that go together, and clears it away after them. */
export type OnHost = <T>(dir: string, use: (acts: Acts) => Promise<T>) => Promise<T>;

type Args =
  | { what: "prove"; ids: string[] }
  | {
      what: "play";
      name: string;
      plain: boolean;
      rules: string | null;
      /** Of the code that plays, as the launcher sent it; none when it is started by hand. */
      commit: string | null;
      max: number | null;
      ids: string[];
    };

/** Reads the command line; null when it is no use of it. */
function parseArgs([what, ...rest]: string[]): Args | null {
  const take = (flag: string): string | null => {
    const at = rest.indexOf(flag);
    const value = at < 0 ? null : (rest.splice(at, 2)[1] ?? "");
    // Another flag is no value: `--rules --plain` would read the flag as the file.
    return value?.startsWith("-") ? "" : value;
  };
  if (what === "prove") return rest.some((a) => a.startsWith("-")) ? null : { what, ids: rest };
  const rules = take("--rules");
  const max = take("--max");
  const commit = take("--commit");
  const at = rest.indexOf("--plain");
  const plain = at >= 0;
  if (plain) rest.splice(at, 1);
  if (what !== "play" || rules === "" || (max !== null && !/^[1-9]\d*$/.test(max))) return null;
  if (commit !== null && !COMMIT.test(commit)) return null;
  const [name, ...ids] = rest;
  if (!name || rest.some((a) => a.startsWith("-"))) return null;
  return { what, name, plain, rules, commit, max: max === null ? null : Number(max), ids };
}

export async function main(
  argv: string[],
  {
    on = onWorkers as OnHost,
    everyMs = 30_000,
    minuteMs = MIN,
    stopping = new AbortController(),
  } = {},
): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  const { dispatcher, workers } = (await readConfig("factory.yaml")) as {
    dispatcher: { state_file: string; proofs: unknown; loop: { context_file: string } };
    workers: { template: unknown };
  };
  const proofs = parseProofsConfig(dispatcher.proofs);
  const { lockFile, rebuildFile } = parseTemplateConfig(workers.template);
  const bench = await readBench();
  const { dir, maxUsd, playUsd, times, atOnce } = bench.limits;
  await mkdir(dir, { recursive: true });
  await mkdir(dirname(proofs.file), { recursive: true });

  const file = join(dir, "results.json");
  let kept: Results = bench.kept;
  if (await Bun.file(file).exists())
    kept = mergeResults(kept, parseResults(await Bun.file(file).json()));
  const write = writer(file, () => kept);
  const keep = (now: Results): Promise<unknown> => {
    kept = now;
    return write();
  };

  /**
   * The plays that were begun and have no result yet. Beside the results, since those are fetched
   * and merged while plays run. One that is here at a start went down with the process or the host,
   * and what it cost is in no result: it counts as one that named no price.
   */
  const begunFile = join(dir, "begun.json");
  type Begun = Pick<Played, "profile" | "parts"> & { case: string; at: string };
  let begun: Begun[] = [];
  const writeBegun = writer(begunFile, () => begun);
  const setBegun = (now: Begun[]): Promise<unknown> => {
    begun = now;
    return writeBegun();
  };
  /** No two are the same, by which results are told apart when they are merged. */
  let lastAt = 0;
  const atNow = () => {
    lastAt = Math.max(Date.now(), lastAt + 1);
    return new Date(lastAt).toISOString();
  };

  const { signal } = stopping;
  /** While nothing else works in a worker, and nothing begins to. */
  const alone = async <T>(what: string, act: () => Promise<T>): Promise<T> => {
    const waitMs = proofs.waitMinutes * minuteMs;
    const free = await myTurn(dirname(proofs.file), waitMs, everyMs, signal);
    try {
      const db = openLive(dispatcher.state_file);
      const store = new Store(db);
      try {
        store.pause(PROVING, what);
        const busy = await quiet(store, { lockFile, rebuildFile }, waitMs, everyMs, signal);
        if (busy !== null) throw new Error(busy);
        return await act();
      } finally {
        store.resume(PROVING);
        db.close();
      }
    } finally {
      free();
    }
  };
  const over = new Promise<void>((r) =>
    stopping.signal.addEventListener("abort", () => r(), { once: true }),
  );
  /** Longer than who waits for the lock looks for it. */
  const letOthers = () => Promise.race([Bun.sleep(2 * everyMs), over]);
  let nth = 0;
  // Runs, workers and transcripts are named after it, so each start has names of its own.
  const start = Date.now() * 1000;
  /** Does it for all of them at once. Whatever one throws, the others end first. */
  const together = (what: string, cs: BenchCase[], act: (a: Acts, c: BenchCase) => Promise<void>) =>
    alone(`the benchmark ${what} ${cs.map((c) => c.id).join(", ")}`, () =>
      on(dir, async (acts) => {
        const ends = await Promise.allSettled(cs.map((c) => act(acts, c)));
        const broke = ends.flatMap((e) => (e.status === "rejected" ? [e.reason as Error] : []));
        for (const e of broke.slice(1)) warn(e.message);
        if (broke[0]) throw broke[0];
      }),
    );

  if (args.what === "prove") {
    const unknown = args.ids.find((id) => !bench.cases.some((c) => c.id === id));
    if (unknown) throw new Error(`there is no case ${unknown}`);
    const bad: string[] = [];
    const todo = bench.cases.filter(
      (c) =>
        (args.ids.length === 0 || args.ids.includes(c.id)) &&
        !kept.proven.includes(proofIn(bench, c)),
    );
    for (let at = 0; at < todo.length; at += atOnce) {
      if (at > 0) await letOthers();
      if (signal.aborted) break;
      await together("proves", todo.slice(at, at + atOnce), async (acts, c) => {
        // What goes wrong with one says nothing of the next.
        const not = await acts.prove(c, start + ++nth, signal).then(
          (why) => why && `IS NO USE: ${why}`,
          (e) => `could not be tried: ${(e as Error).message}`,
        );
        if (not !== null) bad.push(c.id);
        else
          await keep({ ...kept, proven: [...new Set([...kept.proven, proofIn(bench, c)])].sort() });
        log(`== ${c.id} ${not ?? "is proven"}`);
      });
    }
    log(signal.aborted ? "it was stopped" : `${todo.length - bad.length} of ${todo.length} proven`);
    return bad.length > 0 || signal.aborted ? 1 : 0;
  }

  const { name, plain, commit } = args;
  if (!commit) warn("no --commit: these plays will not say which code played them");
  // The control arm keeps its results apart, beside the profile they are compared with.
  const key = plain ? `${name}+plain` : name;
  const context = parseBundle(await Bun.file(args.rules ?? dispatcher.loop.context_file).text());
  const parts = { ...bench.parts(name), rules: context.sha256 };
  const wanted = casesOf(bench, name, args.ids);
  if (wanted.length === 0) throw new Error(`no case is of a class that ${name} works on`);
  const unproven = wanted.filter((c) => !kept.proven.includes(proofIn(bench, c))).map((c) => c.id);
  if (unproven.length > 0)
    throw new Error(`these are not proven: ${unproven.join(", ")}; play.ts prove does that`);
  // The plays have a store each, so nothing else holds them to what the profile may do at once.
  const most = Math.min(atOnce, bench.profile(name).concurrency);
  // For all results together, through every start: the control arm's, and those of other words
  // for the agents, are paid from the same money.
  if (await Bun.file(begunFile).exists()) {
    const lost = ((await Bun.file(begunFile).json()) as Begun[]).map((b) => ({
      ...{ profile: b.profile, parts: b.parts, plays: [] },
      wasted: [
        { case: b.case, why: "it was begun, and nothing says how it ended", usd: null, at: b.at },
      ],
    }));
    if (lost.length > 0) {
      await keep(mergeResults(kept, { played: lost, proven: [] }));
      log(`${lost.length} plays were begun before and never ended: each counts ${playUsd} USD`);
      await setBegun([]);
    }
  }
  let spent = spentOf(kept.played, playUsd);
  if (spent > 0) log(`${spent.toFixed(2)} USD were spent before, by all results together`);
  let notPlayed = 0;
  /** A result that could not be written stays in memory, and the next write takes it along. */
  let unwritten = false;
  const ended = new Set<Begun>();
  const save = (now: Results, what: string) =>
    keep(now).then(
      () => {
        unwritten = false;
      },
      (e) => {
        unwritten = true;
        warn(
          `${what} could not be written, and is kept for the next write: ${(e as Error).message}`,
        );
      },
    );
  while (true) {
    const todo = toPlay(kept.played, key, parts, wanted, times);
    if (todo.length === 0) {
      log(`${key}: each case has ${times} plays`);
      return 0;
    }
    const left = `${todo.length} plays are left`;
    // Each play may cost play_usd before it is stopped, so none begins that the money left cannot pay.
    const paid = Math.floor((maxUsd - spent) / playUsd);
    if (paid < 1) {
      log(`${key}: ${spent.toFixed(2)} USD are spent of ${maxUsd}; ${left}`);
      return 1;
    }
    if (args.max !== null && nth >= args.max) {
      log(`${key}: no more than ${args.max} were asked for; ${left}`);
      return 0;
    }
    if (nth > 0) await letOthers();
    if (signal.aborted) {
      log(`${key}: it was stopped; ${left}`);
      return 1;
    }
    const now = todo.slice(0, Math.min(most, paid, args.max === null ? most : args.max - nth));
    log(`== ${key} plays ${now.map((c) => c.id).join(", ")}; ${left}`);
    const before = nth;
    let played = 0;
    const one = async (acts: Acts, c: BenchCase) => {
      const is = await acts
        .play(c, start + ++nth, { name, context, plain }, signal)
        .catch((e): NotPlayed => {
          // A fault of this code shows by where it is from.
          console.error(e);
          return { notPlayed: (e as Error).message, usd: null };
        });
      // One that names no cost may have had some.
      spent += is.usd ?? playUsd;
      if ("notPlayed" in is) {
        log(`== ${c.id} was not played: ${is.notPlayed}`);
        // Its agent ran and the judging broke: kept with what it cost, and too many make no
        // result. A fault or a stop says nothing of the agent and is not kept as a play.
        if (is.dropped) {
          const drop = { case: c.id, was: versionOf(c), why: is.notPlayed, usd: is.usd };
          const at = atNow();
          const what = JSON.stringify({ dropped: { ...drop, at } });
          await save({ ...kept, played: keepDrop(kept.played, key, parts, { ...drop, at }) }, what);
          return;
        }
        // Nothing to keep of the agent, but what it cost counts against the limit of every start.
        // One whose cost is not known is kept too: spentOf counts it at play_usd, as this start did.
        if (is.usd !== 0) {
          const wasted = {
            case: c.id,
            why: is.notPlayed,
            usd: is.usd,
            at: atNow(),
          };
          const what = JSON.stringify({ wasted });
          await save({ ...kept, played: keepWasted(kept.played, key, parts, wasted) }, what);
        }
        return;
      }
      played++;
      const play = commit ? { ...is, commit } : is;
      await save(
        { ...kept, played: keepPlay(kept.played, key, parts, play) },
        // All of it, so that the log can make up for a file that could not be written.
        JSON.stringify({ played: play }),
      );
      const how = is.solved ? `solved with ${is.runs} runs` : `NOT SOLVED: ${is.why}`;
      const usd = is.usd?.toFixed(2) ?? "no cost named in";
      log(`== ${c.id} ${how}, ${is.minutes} minutes, ${usd} USD`);
    };
    await together("plays", now, async (acts, c) => {
      const mine = { profile: key, parts, case: c.id, at: atNow() };
      // Before it costs something: one that cannot be booked does not begin.
      await setBegun([...begun, mine]);
      await one(acts, c);
      ended.add(mine);
      // What could not be written is in no result yet, so the next start has to count it.
      if (!unwritten) await setBegun(begun.filter((b) => !ended.has(b)));
    });
    if (unwritten) {
      warn(`${key}: the results could not be written; what was played is in this log`);
      return 1;
    }
    // A stop is no bad moment of the cluster: it is said above.
    if (signal.aborted) continue;
    // Not in the order they end: one that is played takes an hour, and one that is not a minute.
    notPlayed = played > 0 ? 0 : notPlayed + nth - before;
    if (notPlayed >= MAX_NOT_PLAYED) {
      log(`${key}: ${notPlayed} in a row could not be played`);
      return 1;
    }
  }
}

if (import.meta.main) {
  const stopping = new AbortController();
  // The run goes back to the queue of its own store, and its worker is destroyed.
  for (const s of ["SIGTERM", "SIGINT"] as const) process.once(s, () => stopping.abort());
  run((argv) => main(argv, { stopping }));
}
