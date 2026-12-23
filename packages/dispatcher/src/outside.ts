/**
 * The loop with the real outside: the cluster, the forge, the tracker and the
 * endpoint for the workers (build-spec P5.10). Whatever it reads here once, and
 * cannot, ends the dispatcher's start. What is down only for now does not.
 */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { parseBundle } from "@agent-factory/context";
import { assemble, checkClasses, type LoopConfig } from "./assemble";
import { forgeOf, trackerOf } from "./clients";
import type { TranscriptsConfig } from "./handback";
import { readInvariants, ticketTemplate } from "./intake";
import type { Loop } from "./loop";
import type { Numbers } from "./numbers";
import { credentialOf, type ProfilesConfig } from "./profiles";
import type { ForgeProvider, TicketTracker } from "./providers";
import type { AccessConfig } from "./proxmox/access-plan";
import { connectPool, lasting, readForgeToken } from "./proxmox/connect";
import type { WorkersConfig } from "./proxmox/network-plan";
import type { TemplateConfig } from "./proxmox/template-plan";
import type { RunConfig } from "./proxmox/workers";
import { readSecret } from "./secrets";
import type { Store } from "./store";
import type { Target } from "./target";
import { targetRepo } from "./toolchain";
import { serveUploads, type UploadConfig, type UploadTokens } from "./upload";

/** Longer than any answer of the cluster takes. What takes time there is a task, and is asked about. */
const REQUEST_MS = 60_000;

export interface Outside {
  config: LoopConfig;
  target: Target;
  needs: Awaited<ReturnType<typeof readNeeds>>;
  forgeApi: string;
  /** Which forge that is, as `forgeProviderOf` read it from the config. */
  forgeProvider: ForgeProvider;
  /** The factory's own account on the forge. */
  self: string;
  profiles: ProfilesConfig;
  agents: unknown;
  access: AccessConfig;
  workers: WorkersConfig;
  template: TemplateConfig;
  run: RunConfig;
  uploads: UploadConfig;
  transcripts: TranscriptsConfig;
  store: Store;
  numbers: Pick<Numbers, "stopped">;
  tokens: UploadTokens;
  /** Whether live proofs run now, whose workers no run of this state knows. */
  proving: () => Promise<boolean>;
  log: (msg: string) => void;
}

/**
 * Reads what the loop needs from this host, and throws when something is
 * missing. Before the state file is opened: that may move it to a new schema.
 */
export async function readNeeds(
  o: Pick<Outside, "config" | "target" | "uploads" | "profiles" | "agents">,
) {
  const { config, target, uploads } = o;
  const { tracker: t, mirror } = config;
  if (!t) throw new Error("dispatcher.loop.tracker is missing");
  checkClasses(target, o.profiles, o.agents);
  const access =
    "keyFile" in t
      ? { apiKey: await readSecret(t.keyFile) }
      : { clientId: t.clientId, clientSecret: await readSecret(t.secretFile) };
  const tracker = trackerOf(t.provider, {
    ...access,
    team: target.tracker.team,
    ...(t.api ? { api: t.api } : {}),
    ...(t.email ? { email: t.email } : {}),
    ...(t.formerSelf ? { formerSelf: t.formerSelf } : {}),
  });
  // serveUploads reads them again, when it is too late to say no.
  const key = await readSecret(uploads.tlsKey);
  const dispatcherCert = await Bun.file(uploads.tlsCert).text();
  const read = <T>(file: string, what: string, act: () => T): T => {
    try {
      return act();
    } catch (e) {
      throw new Error(`${file} is no ${what}: ${(e as Error).message}`);
    }
  };
  const cert = read(uploads.tlsCert, "certificate", () => new X509Certificate(dispatcherCert));
  const own = read(uploads.tlsKey, "private key", () => createPrivateKey(key));
  if (!cert.checkPrivateKey(own))
    throw new Error(`${uploads.tlsKey} is not the key of ${uploads.tlsCert}`);
  await mkdir(dirname(mirror), { recursive: true });
  return {
    ...{ tracker, dispatcherCert },
    context: parseBundle(await Bun.file(config.contextFile).text()),
    token: await readForgeToken(),
  };
}

/**
 * Asks for new templates: the unit that builds them waits for this file, and
 * takes it away (infra/dispatcher/agent-factory-template-rebuild.path).
 */
export async function askForTemplates(
  file: string,
  why: string,
  log: (msg: string) => void,
): Promise<void> {
  await Bun.write(file, `${why}\n`);
  log(`asked for new templates: ${why}`);
}

const TEMPLATE_AGAIN_MS = 15 * 60_000;
const TEMPLATE_MOST_MS = 6 * 60 * 60_000;

/**
 * Keeps the template for new tickets as the intake gate reads them. No work
 * depends on it, so nothing waits for it, but one that the tracker refused is
 * tried again until it is there: tickets written from an old one are turned away.
 */
export async function keepTemplate(
  tracker: Pick<TicketTracker, "template">,
  log: (msg: string) => void,
  againMs = TEMPLATE_AGAIN_MS,
): Promise<void> {
  for (let wait = againMs; ; wait = Math.min(wait * 2, TEMPLATE_MOST_MS)) {
    try {
      if ((await tracker.template("Ticket for an agent", ticketTemplate())) === "written")
        log("the tracker's template for tickets was brought up to date");
      return;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      log(`the tracker's template for tickets is not up to date, and is tried again: ${why}`);
    }
    // A timer that keeps no stopping dispatcher alive. Ever longer, so that a refusal that
    // lasts is not said every quarter of an hour.
    await new Promise((done) => setTimeout(done, wait).unref());
  }
}

/** Puts it together and serves the uploads. The loop does not turn yet. */
export async function connectLoop(
  o: Outside,
): Promise<{ loop: Loop; uploads: Awaited<ReturnType<typeof serveUploads>> }> {
  const { config, target, template, workers, store, tokens, log } = o;
  const { profiles, classes } = o.profiles;
  const { tracker, context, token, dispatcherCert } = o.needs;
  // Signed in as the app: from its first sign-in on, nothing writes under the former person's name.
  if (config.tracker && !("keyFile" in config.tracker))
    tracker.appSince(store.first("tracker app sign-in", Date.now()));
  const { forgeRepo: repo, cloneUrl, protectedBranch } = target.repo;
  const { mirror, author, limits } = config;
  const forge = forgeOf(o.forgeProvider, {
    ...{ api: o.forgeApi, repo, cloneUrl, protectedBranch, mirror, token, self: o.self },
  });
  const files = targetRepo({
    ...{ api: o.forgeApi, token, target: target.repo },
    provider: o.forgeProvider,
  });
  const loop = assemble({
    ...{ store, tokens, forge, tracker, target, context, agents: o.agents, classes, profiles },
    pve: lasting(() =>
      connectPool(o.access, template.apiHosts, {
        requestMs: REQUEST_MS,
        signal: new AbortController().signal,
      }),
    ),
    invariants: async () => readInvariants(await files.file(target.invariants)),
    toolchain: async (commit) => ({
      ...{ repo, pins: await files.pins(commit), tools: template.tools },
    }),
    rebuild: (why) => askForTemplates(template.rebuildFile, why, log),
    credential: (name) => {
      const profile = profiles[name];
      if (!profile) throw new Error(`there is no profile ${name}`);
      return credentialOf(profile);
    },
    workers: {
      ...{ pool: workers.pool, network: workers.network, run: o.run },
      dispatcherCert,
    },
    ...{ mirror, author, limits, transcripts: o.transcripts, numbers: o.numbers, log },
    proving: o.proving,
    ...{ uploads: o.uploads.dir, tokenMinutes: o.uploads.tokenMinutes },
    owner: `${hostname()}:${process.pid}`,
  });
  const serving = await serveUploads(o.uploads, tokens, log);
  // Nothing waits for it: the start does not hang on a tracker that is slow.
  void keepTemplate(tracker, log);
  return { loop, uploads: serving };
}
