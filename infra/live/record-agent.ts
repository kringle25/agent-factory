#!/usr/bin/env bun
/**
 * Records how an agent's CLI ends, for the adapters' tests (build-spec P5.1).
 *
 *   bun run agent:record <agent> <new directory>
 *
 * Starts a worker from the current template, plays every scenario in it with
 * the CLI of that template and an API on localhost, writes the recordings to
 * the directory and destroys the worker. Needed again when the CLI's pin in
 * config/factory.yaml moves. Runbook: docs/runbooks/agent-recordings.md.
 */
import { existsSync, mkdirSync } from "node:fs";
import { workerRun, workerWrite } from "../../packages/dispatcher/src/proxmox/workers";
import { log, run } from "../cli";
import { scriptFor, withWorker } from "./one-worker";

const PLAYERS: Readonly<Record<string, URL>> = {
  "claude-code": new URL("./record-claude-code.ts", import.meta.url),
  codex: new URL("./record-codex.ts", import.meta.url),
  opencode: new URL("./record-opencode.ts", import.meta.url),
};
const PLAYER = "/tmp/record.js";
const OUT = "/tmp/recorded";

async function main([agent = "", dir = "", ...rest]: string[]): Promise<number> {
  const player = PLAYERS[agent];
  if (!player || !dir || rest.length > 0 || existsSync(dir)) {
    console.error(`usage: agent:record <${Object.keys(PLAYERS).join("|")}> <new directory>`);
    return 2;
  }
  const script = await scriptFor(player);
  const isGone = await withWorker("record", log, async (pve, w) => {
    await workerWrite(pve, w, PLAYER, script);
    const play = ["runuser", "-u", "worker", "--", "bash", "-lc", `bun ${PLAYER} ${OUT}`];
    log(await workerRun(pve, w, play, 15 * 60_000));
    const packed = await workerRun(
      pve,
      w,
      ["bash", "-o", "pipefail", "-c", `tar -C ${OUT} -cz . | base64 -w0`],
      60_000,
    );
    const files = await new Bun.Archive(Buffer.from(packed, "base64")).files();
    // The player writes it last, when every scenario has been played.
    if (![...files.keys()].some((n) => n.endsWith("index.json")))
      throw new Error("the worker sent no complete set of recordings");
    mkdirSync(dir);
    for (const [name, file] of files) await Bun.write(`${dir}/${name}`, file);
    log(`${files.size} files in ${dir}`);
  });
  return isGone ? 0 : 1;
}

if (import.meta.main) run(main);
