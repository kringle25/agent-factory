#!/usr/bin/env bun
/**
 * Proves the code graph of the target in a real worker (build-spec P5.8).
 *
 *   bun run graph:prove
 *
 * Builds it of the commit that the template was made of, as a run does, then
 * says how long that took, what its server needs, and how many of the calls
 * that the repo's text shows are in it. Needed again when the graphify pin or
 * packages/code-graph changes. Runbook: docs/runbooks/code-graph.md.
 */
import { buildGraph, GRAPH_URL } from "../../packages/dispatcher/src/graph";
import { MANIFEST_FILE } from "../../packages/dispatcher/src/proxmox/template-plan";
import { workerRun, workerWrite } from "../../packages/dispatcher/src/proxmox/workers";
import { log, run } from "../cli";
import { scriptFor, withWorker } from "./one-worker";

const MIN = 60_000;
/** Of the calls that the text shows. The rest are mostly in texts that only look like code. */
const LEAST = 0.95;
const RECALL = "/tmp/recall.js";
interface Recall {
  shown: number;
  missed: number;
  some: string[];
  one?: { label: string; caller: string };
  most?: { label: string; callers: number };
}

async function main(args: string[]): Promise<number> {
  if (args.length > 0) {
    console.error("usage: graph:prove");
    return 2;
  }
  const recall = await scriptFor(new URL("./recall.ts", import.meta.url));
  let isGood = false;
  const isGone = await withWorker("graph", log, async (pve, worker) => {
    const sh = (script: string) => workerRun(pve, worker, ["bash", "-lc", script], 5 * MIN);
    const { target } = JSON.parse(await sh(`cat ${MANIFEST_FILE}`)) as {
      target: { mirror: string; commit: string };
    };
    await sh(
      `install -d -o worker -g worker /workspace && runuser -u worker -- git clone -q --no-checkout '${target.mirror}' /workspace && cd /workspace && runuser -u worker -- git checkout -q --detach ${target.commit}`,
    );
    const began = Date.now();
    const built = await buildGraph(pve, worker, target.commit);
    log(
      `built and served in ${Math.round((Date.now() - began) / 1000)} s: ${JSON.stringify(built)}`,
    );
    log(
      await sh(
        "systemctl show af-graph af-graph-log -p Id -p MemoryCurrent -p MemoryPeak; free -m",
      ),
    );
    await workerWrite(pve, worker, RECALL, recall);
    const { shown, missed, some, one, most } = JSON.parse(
      await sh(`runuser -u worker -- bun ${RECALL} /workspace /graph/graph.json`),
    ) as Recall;
    const share = 1 - missed / shown;
    log(
      `${shown - missed} of ${shown} calls are in it, ${(100 * share).toFixed(2)} %. Missed, among others:`,
    );
    log(some.join("\n"));
    if (!one || !most) throw new Error("no call was added to what graphify found");
    const ask = (label: string) => {
      const params = { name: "get_neighbors", arguments: { label, relation_filter: "calls" } };
      const asked = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
      return sh(
        `curl -s -w ' %{time_total} s' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '${asked}' ${GRAPH_URL}`,
      );
    };
    const said = await ask(one.label);
    log(said);
    // An answer that is cut begins otherwise, and has to count as a lookup too.
    const cut = await ask(most.label);
    const noted = await sh("tail -n 1 /var/lib/agent-factory/graph/asked.jsonl");
    log(`${most.label}, with ${most.callers} callers: ${cut.slice(0, 300)}\n${noted}`);
    const isCutCounted = cut.includes("[!] TRUNCATED: ") && JSON.parse(noted).isFound === true;
    if (!isCutCounted) log("an answer that is cut short does not count as a lookup");
    isGood = shown > 1000 && share >= LEAST && said.includes(one.caller) && isCutCounted;
  });
  if (!isGood) log("that is not good enough");
  return isGone && isGood ? 0 : 1;
}

if (import.meta.main) run(main);
