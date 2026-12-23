#!/usr/bin/env bun
/**
 * Copies of the state file on another machine (docs/runbooks/state-copies.md).
 * On the dispatcher host, as its user:
 *
 *   bun infra/dispatcher/state-copies.ts copy            # agent-factory-state-copy.timer does it every few minutes
 *   bun infra/dispatcher/state-copies.ts copy over       # leaves behind what another host had, and starts anew
 *   bun infra/dispatcher/state-copies.ts drill           # agent-factory-state-drill.timer does it every day
 *   bun infra/dispatcher/state-copies.ts list
 *   bun infra/dispatcher/state-copies.ts restore [name]  # only while the dispatcher is stopped
 */
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { unitState } from "../../packages/dispatcher/src/alerts";
import {
  backupClient,
  copyState,
  drill,
  JOBS_SKIPPED,
  listCopies,
  parseCopiesConfig,
  restoreState,
} from "../../packages/dispatcher/src/copies";
import { log, readConfig, run } from "../cli";

const COMMANDS = ["copy", "drill", "list", "restore"];
/** Each may have the state file open, and would go on with the one that is taken away, or starts one that does. */
export const USERS = [
  ...["agent-factory-deploy.timer", "agent-factory-live-proofs.timer"],
  ...["agent-factory-state-copy.timer", "agent-factory-state-drill.timer"],
  ...["agent-factory-deploy.service", "agent-factory-live-proofs.service"],
  "agent-factory-quick-proofs.service",
  ...["agent-factory-state-copy.service", "agent-factory-state-drill.service"],
  "agent-factory-dispatcher.service",
];

export async function main(
  argv: string[],
  { program = "proxmox-backup-client", unit = unitState, uid = process.getuid?.() } = {},
): Promise<number> {
  const [command = "", name] = argv;
  const takes = command === "restore" || (command === "copy" && name === "over");
  if (!COMMANDS.includes(command) || argv.length > (takes ? 2 : 1)) {
    console.error(
      "usage: bun infra/dispatcher/state-copies.ts copy [over] | drill | list | restore [name]",
    );
    return 2;
  }
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { state_file: string; copies: unknown };
  };
  const cfg = parseCopiesConfig(dispatcher.copies);
  const state = dispatcher.state_file;
  // Files of somebody else here would be in the way of the dispatcher and the next copy.
  const home = dirname(state);
  if (statSync(home).uid !== uid) throw new Error(`run it as the user that has ${home}`);
  const client = await backupClient(cfg, { program });
  if (command === "copy") {
    await copyState(cfg, state, client, Date.now(), name === "over");
    log(`copied ${state}`);
  } else if (command === "drill") {
    const is = await drill(cfg, state, client);
    const had = `the ${is.events} events and ${is.jobs} jobs that ${state} had`;
    log(`${is.name} would do: it opens, is whole and has ${had}`);
  } else if (command === "list") {
    for (const s of await listCopies(client)) log(s.name);
  } else {
    const mustBeFree = async () => {
      for (const u of USERS) {
        const is = await unit(u);
        if (is !== "inactive" && is !== "failed") throw new Error(`stop ${u} first, it is ${is}`);
      }
    };
    await mustBeFree();
    const r = await restoreState(cfg, state, client, mustBeFree, name);
    log(`${state} is ${r.name} now; job numbers go on ${JOBS_SKIPPED} after its last one`);
    if (r.aside) log(`what was there is in ${r.aside}`);
  }
  return 0;
}

if (import.meta.main) run(main);
