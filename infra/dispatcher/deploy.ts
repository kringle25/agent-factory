#!/usr/bin/env bun
/**
 * Puts one commit of this repo on the dispatcher host and sets the host up
 * from it (runbook docs/runbooks/dispatcher-host.md).
 *
 *   bun infra/dispatcher/deploy.ts [--unmerged] [ref]
 *
 * Runs on the operator's machine, as root over SSH to the node. The default
 * ref is origin/main; a commit that is not on it needs --unmerged, for trying
 * a branch before its merge. The commit is unpacked beside the live release,
 * and its setup.sh checks everything the release needs, switches the host to
 * it, and switches back if it does not come up.
 */
import { $ as shell } from "bun";
import { ROOT, run as runAs, warn } from "../cli";
import { ssh } from "../proxmox/ssh";
import { hostOf, nameOf, RELEASES } from "./release";

const USAGE = "usage: deploy.ts [--unmerged] [ref]";
/** A commit without it has a setup.sh that knows no releases: it would change the host, not go live, and say it worked. */
const NEEDS = "infra/dispatcher/agent-factory-template-rebuild.timer";

export async function main(argv: string[], repo = ROOT.pathname): Promise<number> {
  // A shell of its own: `$.cwd` would move every other use of it in this process.
  const $ = new shell.Shell().cwd(repo);
  const unmerged = argv.includes("--unmerged");
  const refs = argv.filter((a) => a !== "--unmerged");
  if (refs.length > 1 || refs.some((r) => r.startsWith("-"))) {
    console.error(USAGE);
    return 2;
  }
  await $`git fetch --quiet origin`;
  const ref = `${refs[0] ?? "origin/main"}^{commit}`;
  const commit = (await $`git rev-parse --verify ${ref}`.text()).trim();
  if ((await $`git cat-file -e ${commit}:${NEEDS}`.nothrow().quiet()).exitCode !== 0) {
    console.error(`${commit} is from before releases (it has no ${NEEDS}) and cannot be deployed`);
    return 1;
  }
  const merged = await $`git merge-base --is-ancestor ${commit} origin/main`.nothrow().quiet();
  if (merged.exitCode !== 0 && !unmerged) {
    console.error(`${commit} is not on origin/main; pass --unmerged to deploy it anyway`);
    return 1;
  }

  const { host: dispatcher, bun } = await hostOf($, commit);
  const pct = ["pct", "exec", String(dispatcher.ctid), "--"];
  const run = async (args: string[], stdin?: Uint8Array<ArrayBuffer>) => {
    const r = await ssh(dispatcher.node, [...pct, ...args], stdin);
    process.stderr.write(r.err);
    process.stdout.write(r.out);
    return r.code;
  };

  const release = `${RELEASES}/${nameOf(commit)}`;
  const archive = new Uint8Array(await $`git archive --format=tar ${commit}`.arrayBuffer());
  const unpack = 'mkdir -p "$1" && tar -xf - -C "$1" --no-same-owner';
  const subject = (await $`git log -1 --format=%cs\ %s ${commit}`.text()).trim();
  console.log(`deploying ${commit} (${subject}) to ${dispatcher.node}/${dispatcher.ctid}`);
  if ((await run(["bash", "-c", unpack, "bash", release], archive)) !== 0) return 1;
  return run(["bash", `${release}/infra/dispatcher/setup.sh`, bun, dispatcher.hostname]);
}

if (import.meta.main)
  runAs(
    (argv) => main(argv),
    (e) => {
      // Bun's shell keeps a failed command's stderr out of the error's message.
      if (e instanceof shell.ShellError) warn(e.stderr.toString().trim());
      warn((e as Error).stack ?? String(e));
      process.exit(1);
    },
  );
