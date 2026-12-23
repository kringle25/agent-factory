/** Starts one worker from the current template for a tool of the operator's, and destroys it after. */
import { parseAccessConfig } from "../../packages/dispatcher/src/proxmox/access-plan";
import type { PveClient } from "../../packages/dispatcher/src/proxmox/api";
import { connectPool } from "../../packages/dispatcher/src/proxmox/connect";
import { parseWorkersConfig } from "../../packages/dispatcher/src/proxmox/network-plan";
import { acquireLock } from "../../packages/dispatcher/src/proxmox/template-build";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import {
  newStarts,
  parseRunConfig,
  startWorker,
  stopWorker,
  type Worker,
} from "../../packages/dispatcher/src/proxmox/workers";
import { parseUploadConfig } from "../../packages/dispatcher/src/upload";
import { readConfig } from "../cli";

/** A tool's script for the worker, in one file. */
export async function scriptFor(file: URL): Promise<string> {
  const built = await Bun.build({
    entrypoints: [file.pathname],
    target: "bun",
  });
  return (built.outputs[0] as Blob).text();
}

/** Returns whether the worker is gone; throws what `act` throws. */
export async function withWorker(
  name: string,
  log: (msg: string) => void,
  act: (pve: PveClient, w: Worker) => Promise<void>,
  connect = connectPool,
): Promise<boolean> {
  const config = (await readConfig("factory.yaml")) as {
    workers: { access: unknown; template: unknown; run: unknown };
    dispatcher: { upload: unknown };
  };
  const workers = parseWorkersConfig(config.workers);
  const template = parseTemplateConfig(config.workers.template);
  const access = parseAccessConfig(config.workers.access, workers);
  const pve = await connect(access, template.apiHosts);
  const { tlsCert } = parseUploadConfig(config.dispatcher.upload);
  // The template build's lock: a build retires the template a clone reads.
  const release = await acquireLock(template.lockFile);
  let w: Worker | undefined;
  let left = false;
  try {
    w = await startWorker({
      pve,
      pool: workers.pool,
      net: workers.network,
      cfg: parseRunConfig(config.workers.run, workers.nodes, template.vmidRange),
      dispatcherCert: await Bun.file(tlsCert).text(),
      runId: `${name}-${Date.now().toString(36)}`,
      ticket: `${name.toUpperCase()}-1`,
      starts: newStarts(),
      now: Date.now,
      log,
    });
    await act(pve, w);
  } finally {
    try {
      if (w) await stopWorker(pve, w);
    } catch (e) {
      // Not thrown, or it would take the place of what went wrong before it.
      log(`destroying the worker failed, see stuck-vm.md: ${e}`);
      left = true;
    } finally {
      release();
    }
  }
  return !left;
}
