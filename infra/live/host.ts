/**
 * What every live proof and every play of the benchmark needs of the
 * dispatcher's host to work in a real worker: the cluster, the forge to read
 * from, the target as it is configured, a store of its own, and the uploads on
 * a port of their own (dispatcher.upload.proof_port). Nothing here writes to
 * the forge, the tracker or the dispatcher's state.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeOf, forgeProviderOf } from "../../packages/dispatcher/src/clients";
import type { CodeForge } from "../../packages/dispatcher/src/providers";
import { parseAccessConfig } from "../../packages/dispatcher/src/proxmox/access-plan";
import { connectPool } from "../../packages/dispatcher/src/proxmox/connect";
import {
  parseWorkersConfig,
  type WorkersConfig,
} from "../../packages/dispatcher/src/proxmox/network-plan";
import { acquireLock } from "../../packages/dispatcher/src/proxmox/template-build";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import { newStarts, parseRunConfig } from "../../packages/dispatcher/src/proxmox/workers";
import type { TryOptions } from "../../packages/dispatcher/src/recheck";
import { readSecret } from "../../packages/dispatcher/src/secrets";
import { openDb, Store } from "../../packages/dispatcher/src/store";
import { parseTarget, type Target } from "../../packages/dispatcher/src/target";
import { targetRepo } from "../../packages/dispatcher/src/toolchain";
import {
  forProofs,
  parseUploadConfig,
  serveUploads,
  UploadTokens,
} from "../../packages/dispatcher/src/upload";
import { log, readConfig, warn } from "../cli";

const TOKEN = "/etc/agent-factory/secrets/forge-agent-bot.token";

interface FactoryConfig {
  forge_api: string;
  agents: unknown;
  workers: { access: unknown; template: unknown; run: unknown };
  dispatcher: { upload: unknown; loop: unknown };
}

export interface Host extends Omit<TryOptions, "target"> {
  target: Target;
  factory: FactoryConfig;
  network: WorkersConfig;
  /** Gone afterwards. */
  dir: string;
  store: Store;
  forge: CodeForge;
  rebuild: (why: string) => Promise<void>;
}

/** Takes every step back, whatever comes of the one before: the last one is the lock. */
async function clearAway(undo: (() => unknown)[]): Promise<void> {
  const failed: unknown[] = [];
  for (let back = undo.pop(); back; back = undo.pop())
    try {
      await back();
    } catch (e) {
      warn(`something was not cleared away: ${(e as Error).message}`);
      failed.push(e);
    }
  if (failed.length > 0) throw failed[0];
}

/** Sets it all up, has `use` work with it, and clears it away. */
export async function onHost<T>(
  use: (h: Host) => Promise<T>,
  /** A mirror that stays, for who comes often: a new one is the whole target. */
  kept?: { mirror: string },
): Promise<T> {
  const factory = (await readConfig("factory.yaml")) as unknown as FactoryConfig;
  const network = parseWorkersConfig(factory.workers);
  const template = parseTemplateConfig(factory.workers.template);
  const { target: name } = template;
  const target = parseTarget(name, await readConfig(`targets/${name}.yaml`));
  const pve = await connectPool(
    parseAccessConfig(factory.workers.access, network),
    template.apiHosts,
  );
  const token = await readSecret(TOKEN);
  const undo: (() => unknown)[] = [await acquireLock(template.lockFile)];
  try {
    const dir = await mkdtemp(join(tmpdir(), "af-host-"));
    undo.push(() => rm(dir, { recursive: true, force: true }));
    const { uploads, run: cfg } = forProofs(
      parseUploadConfig(factory.dispatcher.upload),
      parseRunConfig(factory.workers.run, network.nodes, template.vmidRange),
      join(dir, "uploads"),
    );
    const db = openDb(join(dir, "state.sqlite"));
    undo.push(() => db.close());
    const tokens = new UploadTokens(db);
    const server = await serveUploads(uploads, tokens, log);
    undo.push(() => server.stop(true));
    const mirror = kept?.mirror ?? join(dir, "mirror.git");
    const { protectedBranch, forgeRepo: repo, cloneUrl } = target.repo;
    const api = factory.forge_api;
    const provider = forgeProviderOf(factory as unknown as Record<string, unknown>);
    const files = targetRepo({ api, token, target: target.repo, provider });
    const is = await use({
      ...{ target, factory, network, dir, mirror, tokens, protectedBranch, log },
      store: new Store(db),
      forge: forgeOf(forgeProviderOf(factory as unknown as Record<string, unknown>), {
        ...{ api, repo, cloneUrl, protectedBranch, mirror, token, self: "agent-bot" },
      }),
      uploads: uploads.dir,
      tokenMinutes: uploads.tokenMinutes,
      toolchain: async (commit) => ({
        ...{ repo, pins: await files.pins(commit), tools: template.tools },
      }),
      workers: {
        ...{ pve, pool: network.pool, net: network.network, starts: newStarts(), cfg },
        dispatcherCert: await Bun.file(uploads.tlsCert).text(),
      },
      rebuild: async (why) => log(`a rebuild was asked for: ${why}`),
    });
    await clearAway(undo);
    return is;
  } catch (e) {
    // What went wrong first is what counts; the rest is warned of. What is cleared is no more in it.
    await clearAway(undo).catch(() => {});
    throw e;
  }
}
