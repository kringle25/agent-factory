/**
 * The plays of the benchmark in a real worker, with the real agent and its
 * provider (docs/runbooks/benchmark.md). What they are is in bench-play.ts;
 * this gives them the host.
 */
import { join } from "node:path";
import { $ } from "bun";
import { bundle, type Context, parseBundle, simpleLayer } from "../../packages/context/src/index";
import { type BenchOptions, playCase, proveCase } from "../../packages/dispatcher/src/bench-play";
import { credentialOf } from "../../packages/dispatcher/src/profiles";
import { allOpen, readBench } from "../dispatcher/bench-config";
import type { OnHost } from "../dispatcher/play";
import { type Host, onHost } from "./host";

/** Of a play's transcripts, to find out what went wrong. */
const KEEP_DAYS = 14;

const optionsOf = (
  h: Host,
  dir: string,
  context: Context,
  profile: BenchOptions["profile"],
  credential: BenchOptions["credential"],
  { capUsd, checksSince }: Pick<BenchOptions, "capUsd" | "checksSince">,
  plain = false,
): BenchOptions => ({
  ...{ ...h, context, profile, credential, capUsd, checksSince },
  target: allOpen(h.target),
  // Today's tools, which the template has, and not those of a case's base: with each bump of one
  // on main no case could be played any more. Its images are under their older names (ofPast).
  toolchain: async () => {
    // Before any play of this start the mirror may be empty.
    await h.forge.fetch();
    const main = `refs/heads/${h.protectedBranch}`;
    const is = await $`git --git-dir ${h.mirror} rev-parse --verify --end-of-options ${main}`
      .quiet()
      .nothrow();
    if (is.exitCode !== 0)
      throw new Error(`${h.mirror} has no ${main}: ${is.stderr.toString().trim()}`);
    return h.toolchain(is.stdout.toString().trim());
  },
  fetch: () => h.forge.fetch(),
  steps: {
    plain,
    context,
    agents: h.factory.agents,
    transcripts: { dir: join(dir, "transcripts"), keepDays: KEEP_DAYS },
    author: { name: "agent-bot", email: "agent-bot@example.com" },
  },
  leaseMs: 5 * 60_000,
});

/** All that go together share the mirror, the uploads' port and the count of the workers. */
export const onWorkers: OnHost = async (dir, use) => {
  const { profiles, profile, limits, checksSince } = await readBench();
  const held = { capUsd: limits.playUsd, checksSince };
  return onHost(
    (h) =>
      use({
        play: async (c, nth, { name, context, plain }, stopping) => {
          const its = profile(name);
          const credential = () => credentialOf(its);
          return playCase(
            optionsOf(h, dir, context, its, credential, held, plain),
            ...[name, c, nth, stopping],
          );
        },
        prove: async (c, nth, stopping) => {
          const [name] = Object.keys(profiles.profiles) as [string];
          const none = parseBundle(bundle(simpleLayer("No agent reads this.\n"), new Date()));
          const refuse = () => Promise.reject(new Error("no agent has a part in this"));
          return proveCase(
            optionsOf(h, dir, none, profile(name), refuse, held),
            ...[c, nth, stopping],
          );
        },
      }),
    { mirror: join(dir, "mirror.git") },
  );
};
