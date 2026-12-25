#!/usr/bin/env bun
/**
 * The dispatcher's process (infra/dispatcher/agent-factory-dispatcher.service).
 * Anything missing or wrong at start ends it with the reason, so a deploy of
 * it goes back to the release before.
 *
 *   bun packages/dispatcher/src/main.ts [config file]
 *
 * The credential profiles are in profiles.yaml beside that file, and the
 * target in targets/.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Alerter, looksOf, parseAlertsConfig, unitState } from "./alerts";
import { checkClasses, parseLoopConfig } from "./assemble";
import { parseCases } from "./benchmark";
import { checkGuard } from "./changes";
import { forgeProviderOf } from "./clients";
import { copiesProblem, parseCopiesConfig } from "./copies";
import { checkDecider } from "./decisions";
import { parseDeployConfig, releaseAnswer } from "./deploys";
import { parseTranscriptsConfig } from "./handback";
import { Numbers, parseReportConfig } from "./numbers";
import { parseOperatorConfig, serveOperator } from "./operator";
import { connectLoop, readNeeds } from "./outside";
import { parseProfiles } from "./profiles";
import { isProving, parseProofsConfig, proofsAnswer } from "./proofs";
import { parseAccessConfig } from "./proxmox/access-plan";
import { connectPool } from "./proxmox/connect";
import { parseWorkersConfig } from "./proxmox/network-plan";
import { parseTemplateConfig } from "./proxmox/template-plan";
import { mirrorProblems } from "./proxmox/tool-mirror";
import { listWorkers, parseRunConfig } from "./proxmox/workers";
import { parseSecretAges, secretProblems } from "./secret-ages";
import { dieClean, readSecret, redact } from "./secrets";
import { openDb, Store } from "./store";
import { parseTarget } from "./target";
import { checkReach, parseUploadConfig, UploadTokens } from "./upload";
import { checkWebhookTracker, parseWebhookConfig, readSenders, serveWebhooks } from "./webhooks";

const MIN = 60_000;

interface Config {
  forge_api: string;
  /** Which forge `forge_api` is (`providers.ts`); left out, the first. */
  forge_provider?: unknown;
  agents: unknown;
  dispatcher: Partial<
    Record<
      | "address"
      | "state_file"
      | "webhooks"
      | "operator"
      | "proofs"
      | "deploy"
      | "copies"
      | "alerts"
      | "report"
      | "secrets"
      | "loop"
      | "upload"
      | "transcripts",
      unknown
    >
  >;
  workers: { access: unknown; template: unknown; run: unknown };
}

/**
 * Every config file as the dispatcher reads it at start, before it reads a secret or its state:
 * the one place that decides whether config/ is usable, which `af check` and `af config set`
 * run too. `read` gives a file of the config folder, parsed. Throws naming what is wrong;
 * what is usable but worth saying goes to `note` as soon as it is found.
 */
export async function readConfigSet(
  read: (name: string) => Promise<unknown>,
  file = "factory.yaml",
  // Each note as it is found: a later check that throws must not take it along.
  note: (line: string) => void = () => {},
) {
  const notes = { push: (line: string) => note(line) };
  const raw0 = await read(file);
  if (!raw0 || typeof raw0 !== "object" || Array.isArray(raw0))
    throw new Error(`${file} is empty or not a map of settings`);
  const config = raw0 as Config;
  const { dispatcher = {}, workers: raw } = config;
  if (!raw || typeof raw !== "object") throw new Error(`${file} has no workers`);
  if (typeof dispatcher.state_file !== "string" || !dispatcher.state_file.startsWith("/"))
    throw new Error("dispatcher.state_file must be an absolute path");
  // Before any ticket: a guard that cannot run safely would have each one worked, then given up.
  await checkGuard();
  const forgeProvider = forgeProviderOf(config as unknown as Record<string, unknown>);
  const webhooks = parseWebhookConfig(dispatcher.webhooks);
  const operator = parseOperatorConfig(dispatcher.operator);
  const proofs = parseProofsConfig(dispatcher.proofs);
  const deploy = parseDeployConfig(dispatcher.deploy);
  const copies = parseCopiesConfig(dispatcher.copies);
  const alerts = parseAlertsConfig(dispatcher.alerts);
  const report = parseReportConfig(dispatcher.report);
  const ages = parseSecretAges(dispatcher.secrets);
  const workers = parseWorkersConfig(raw);
  const template = parseTemplateConfig(raw.template);
  const access = parseAccessConfig(raw.access, workers);
  const run = parseRunConfig(raw.run, workers.nodes, template.vmidRange);
  const profiles = parseProfiles(await read("profiles.yaml"));
  // Read when it is off too, so that what is wrong in it shows before it is needed.
  const loops = parseLoopConfig(dispatcher.loop);
  checkWebhookTracker(webhooks, loops.tracker?.provider);
  if (loops.target !== template.target)
    throw new Error("dispatcher.loop.target is not workers.template.target, so no template fits");
  const target = parseTarget(loops.target, await read(`targets/${loops.target}.yaml`));
  if (loops.tracker) checkDecider(target.decisions.decider, loops.tracker.provider);
  // Each class of the target needs its profiles, read here and not only on the host, so that
  // `af check` refuses what the start would.
  if (loops.enabled) checkClasses(target, profiles, config.agents);
  // Each held recheck says so too, but nobody looks for a setting there.
  if (target.staging.site && workers.network.recheckAllowlist.length === 0)
    notes.push(
      `targets/${loops.target}.yaml names a staging site, but workers.network.recheck_allowlist opens no way to it, so merged work is not checked there`,
    );
  const uploads = parseUploadConfig(dispatcher.upload);
  checkReach(uploads, run.dispatcherUrl, `${dispatcher.address}`, workers.network.allowlist);
  const transcripts = parseTranscriptsConfig(dispatcher.transcripts);
  const self = webhooks.senders.forge?.self;
  if (loops.enabled && !self)
    throw new Error("dispatcher.webhooks.forge is missing: the loop needs its account's name");
  return {
    ...{ config, dispatcher, raw, forgeProvider, webhooks, operator, proofs, deploy },
    ...{ copies, alerts, report, ages, workers, template, access, run, profiles, loops, target },
    ...{ uploads, transcripts, self, stateFile: dispatcher.state_file },
  };
}

/** Runs until SIGTERM or SIGINT: then it answers the requests it has and closes the state file. */
export async function start(configFile: string, print: (msg: string) => void): Promise<void> {
  const log = (msg: string) => print(redact(msg));
  const read = async (name: string) =>
    Bun.YAML.parse(await Bun.file(join(dirname(configFile), name)).text()) as unknown;
  const set = await readConfigSet(read, basename(configFile), log);
  const { config, forgeProvider, webhooks, operator, proofs, deploy } = set;
  const { copies, alerts, report, ages, workers, template, access, run, profiles } = set;
  const { loops, target, uploads, transcripts, self } = set;
  // Only the daily report reads it: a file the benchmark cannot use does not stop the tickets,
  // and the report then counts every rewritten pull request as one without a case.
  const cases = await read(`benchmark/${loops.target}.yaml`)
    .then((raw) =>
      parseCases(
        raw,
        target.classes.map((c) => c.name),
      ).flatMap((c) => c.from ?? []),
    )
    .catch((e: unknown) => {
      // A fault of this code is no file that cannot be used.
      if (e instanceof TypeError || e instanceof ReferenceError) throw e;
      log(
        `the benchmark's cases could not be read, so the report knows of none: ${(e as Error).message}`,
      );
      return [] as string[];
    });
  const senders = await readSenders(webhooks, log, forgeProvider);
  const token = await readSecret(operator.tokenFile);
  const needs = loops.enabled
    ? await readNeeds({ config: loops, target, uploads, profiles, agents: config.agents })
    : null;
  const state = set.stateFile;
  // An empty start is right once. After that the path or a restore is wrong.
  // Said first: an open that fails can leave an empty file behind.
  if (!existsSync(state) || statSync(state).size === 0)
    log(`WARNING: ${state} is missing or empty, so this starts with an empty queue`);
  // After the config and the secrets: this may move the state file to a new
  // schema, which the release before would then refuse.
  const db = openDb(state);
  const store = new Store(db);
  // Now, while it is the live one: the link goes to the next one before this ends.
  const release = basename(realpathSync(new URL("../../../", import.meta.url).pathname));
  // No step may go on for longer than a whole run.
  const stuckMs = (run.maxRunMinutes + 10) * MIN;
  const lastTurn = () => works?.loop.lastTurn ?? null;
  const classes = Object.keys(profiles.classes);
  const numbers = new Numbers({ store, config: report, classes, cases, stuckMs, lastTurn });
  const works =
    needs && self
      ? await connectLoop({
          ...{ config: loops, target, needs, forgeApi: config.forge_api, forgeProvider },
          ...{ self, profiles },
          ...{ agents: config.agents, access, workers, template, run, uploads, transcripts },
          ...{ store, numbers, tokens: new UploadTokens(db), log },
          proving: () => isProving(proofs.file, Date.now(), log),
        })
      : null;
  if (!works) log("the loop is off (dispatcher.loop.enabled), so no ticket is worked on");
  const watched = {
    proofs: () => proofsAnswer(proofs, release),
    release: () => releaseAnswer(deploy.dir, release),
  };
  const alerter = new Alerter({
    looks: looksOf({
      ...{ store, numbers, stuckMs, stateFile: state, ...watched, unit: unitState },
      copies: (kind) => copiesProblem(copies, kind),
      secrets: () => secretProblems(ages),
      toolMirror: () => mirrorProblems(),
      minFreePercent: alerts.minFreePercent,
    }),
    ...{ config: alerts, docs: `${deploy.repo}/src/branch/${deploy.branch}`, lastTurn, log },
    report: { hour: report.hour, of: (from, to) => numbers.report(from, to) },
  });
  const inbox: Pick<Store, "receive"> = {
    receive: (...hint) => {
      const fresh = store.receive(...hint);
      if (fresh) works?.loop.wake();
      return fresh;
    },
  };
  const servers = [
    serveWebhooks(
      webhooks.port,
      senders,
      inbox,
      { ...watched, health: async () => alerter.health() },
      log,
    ),
    serveOperator(operator.port, {
      store,
      token,
      ...profiles,
      numbers,
      lastTurn,
      // Connected anew each time, and with time left for the next host when the first one hangs.
      vms: async (signal) => {
        const limits = { requestMs: 3000, signal };
        return listWorkers(await connectPool(access, template.apiHosts, limits), workers.pool);
      },
      stuckMs,
      log,
    }),
  ];
  const [hooks, operators] = servers.map((s) => s.port);
  log(
    `dispatcher started, webhooks on port ${hooks}, operator on port ${operators} of this host only, state in ${state}`,
  );
  const quiet = alerter.start();
  // It ends by itself only when the forge asks for no checks before a merge.
  // Nothing catches that here, so the process ends with it.
  const turning = works?.loop.run();
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: ending the runs, then the rest`);
    try {
      // The runs first: one may be handing its work back, and its worker has to be destroyed.
      await works?.loop.stop();
      await turning;
      await Promise.all([...servers.map((s) => s.stop()), works?.uploads.stop(), quiet()]);
    } finally {
      db.close();
    }
    log(`dispatcher stopped by ${signal}`);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (import.meta.main) {
  const die = dieClean();
  await start(
    process.argv[2] ?? new URL("../../../config/factory.yaml", import.meta.url).pathname,
    console.log,
  ).catch(die);
}
