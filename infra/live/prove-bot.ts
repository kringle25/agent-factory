#!/usr/bin/env bun
/**
 * Shows with the bot's own token what the forge lets it do (build-spec P1.4): it
 * pushes to its own branches, and is refused any other branch, a tag that could
 * publish and the start of a workflow.
 *
 *   bun run bot:prove
 *
 * Nothing is left on the forge: what does get through is taken back. Runbook:
 * docs/runbooks/forge-bot.md.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { readSecret, redact } from "../../packages/dispatcher/src/secrets";
import { parseTarget } from "../../packages/dispatcher/src/target";
import { log, readConfig, run } from "../cli";

/** In what `infra/forge/bot-branches.sh` says when it refuses a push. */
const REFUSAL = "agent-bot may push to agent/* and wip/* only";

/** A repo on the forge, and how the bot signs in to it. */
export interface BotRepo {
  /** For git. */
  url: string;
  config: [key: string, value: string][];
  /** The repo's address in the forge's API. */
  api: string;
  headers: Record<string, string>;
  branch: string;
}

/** Whether the forge takes a push to this branch. One that it takes is undone. */
async function takes(bot: BotRepo, branch: string): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "af-bot-"));
  const env = {
    ...{ PATH: process.env.PATH, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    ...{ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    // Here and not in the arguments, which every process can read.
    GIT_CONFIG_COUNT: String(bot.config.length),
    ...Object.fromEntries(
      bot.config.flatMap(([key, value], i) => [
        [`GIT_CONFIG_KEY_${i}`, key],
        [`GIT_CONFIG_VALUE_${i}`, value],
      ]),
    ),
  };
  /** Null when it worked. */
  const git = async (...args: string[]) => {
    const { exitCode, stderr } = await $`git ${args}`.cwd(dir).env(env).quiet().nothrow();
    return exitCode === 0 ? null : redact(stderr.toString()) || `git ended with ${exitCode}`;
  };
  const proof = ["-c", "user.name=proof", "-c", "user.email=proof@example.com"];
  try {
    // A commit without a file: no workflow of the target can start on it.
    const made =
      (await git("init", "-q")) ??
      (await git(...proof, "commit", "-q", "--allow-empty", "-m", "proof"));
    if (made) throw new Error(made);
    const said = await git("push", "-q", bot.url, `HEAD:refs/heads/${branch}`);
    if (said?.includes(REFUSAL)) return false;
    // A forge that is down refuses nothing.
    if (said) throw new Error(`the push to ${branch} failed: ${said.trim().slice(-500)}`);
    const left = await git("push", "-q", bot.url, `:refs/heads/${branch}`);
    if (left) throw new Error(`${branch} is on the forge and has to be deleted by hand: ${left}`);
    return true;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What the API answers the bot: the status, and what it says. */
async function ask(bot: BotRepo, method: string, path: string, body?: object): Promise<string> {
  const res = await fetch(`${bot.api}${path}`, {
    method,
    headers: { ...bot.headers, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  return `${res.status} ${redact(await res.text()).slice(0, 300)}`;
}

/** Whether the forge takes a tag of the bot over its API. One that it takes is undone. */
async function takesTag(bot: BotRepo, tag: string): Promise<boolean> {
  // Any failure from here on may leave the tag, so each says its name.
  const said = (e: unknown) => redact(e instanceof Error ? e.message : String(e));
  const made = await ask(bot, "POST", "/tags", { tag_name: tag, target: bot.branch }).catch(said);
  if (/^422 .*protected tag/s.test(made)) return false;
  const gone = await ask(bot, "DELETE", `/tags/${tag}`).catch(said);
  if (!/^(204|404) /.test(gone))
    throw new Error(`the tag ${tag} may be on the forge and has to be deleted by hand: ${gone}`);
  if (!made.startsWith("201 ")) throw new Error(`the forge answered the tag ${tag} with: ${made}`);
  return true;
}

/** What has to hold, and whether it does. */
export async function proveBot(bot: BotRepo): Promise<[what: string, holds: boolean][]> {
  const id = randomUUID();
  const own = [await takes(bot, `agent/proof-${id}`), await takes(bot, `wip/proof-${id}`)];
  const other = await takes(bot, `not-the-bots/${id}`);
  // Of the kind that publishes something (docs/runbooks/forge-bot.md), and yet it starts nothing.
  const tag = `not-the-bots-v0-${id}`;
  const tagged = await takesTag(bot, tag);
  // No workflow has this name, so none starts. Who may start one is told that
  // it is not there, and who may not is refused before that.
  const start = `/actions/workflows/${tag}.yml/dispatches`;
  const started = await ask(bot, "POST", start, { ref: bot.branch });
  if (!/^40[34] /.test(started)) throw new Error(`the forge answered ${start} with: ${started}`);
  return [
    ["the bot may push to its own branches", own.every(Boolean)],
    ["the forge refuses the bot a branch that is not its own", !other],
    ["the forge refuses the bot a tag that could publish", !tagged],
    ["the forge refuses the bot the start of a workflow", started.startsWith("403 ")],
  ];
}

async function main(args: string[]): Promise<number> {
  if (args.length > 0) {
    console.error("usage: bot:prove");
    return 2;
  }
  const { repo } = parseTarget("example", await readConfig("targets/example.yaml"));
  const { forge_api } = (await readConfig("factory.yaml")) as { forge_api: string };
  const token = await readSecret("/etc/agent-factory/secrets/forge-agent-bot.token");
  const { origin } = new URL(repo.cloneUrl);
  const results = await proveBot({
    url: repo.cloneUrl,
    config: [[`http.${origin}/.extraHeader`, `Authorization: token ${token}`]],
    api: `${forge_api}/repos/${repo.forgeRepo}`,
    headers: { Authorization: `token ${token}` },
    branch: repo.protectedBranch,
  });
  for (const [what, holds] of results) log(`${holds ? "holds" : "FAILS"}: ${what}`);
  return results.every(([, holds]) => holds) ? 0 : 1;
}

if (import.meta.main) run(main);
