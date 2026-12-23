#!/usr/bin/env bun
/**
 * The operator's command for setting up and running a factory: what it works with, and whether
 * it can reach each part.
 *
 *   bun run af setup [--answers <file.yaml>]   asks for the forge, the tracker, the target repo
 *                                              and who decides, and writes config/
 *   bun run af check [--offline | --secrets <dir>]
 *                                              config/ read as the dispatcher reads it at start,
 *                                              with the context layer and the benchmark's cases,
 *                                              then a sign-in to the forge and the tracker, with
 *                                              the secrets from <dir> by file name, or where the
 *                                              config names them (on the dispatcher's host)
 *   bun run af config show <file> [key.path]   a setting, as config/<file> has it
 *   bun run af config set <file> <key.path> <value> [<file> <key.path> <value> ...] [--new]
 *                                              changes settings together, kept only if all of
 *                                              config/ still reads as the dispatcher reads it
 *   bun run af memory list                     the notes agents get, and those proposed
 *   bun run af memory add <title> [--classes a,b] < text
 *                                              proposes a note (into memory/inbox/)
 *   bun run af memory accept <inbox file>      moves a proposed note to those agents get
 *
 * It writes only under config/ of this checkout; secrets stay in the files the config names.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, join, normalize } from "node:path";
import { type Document, isMap, isScalar, parseDocument } from "yaml";
import { type Layer, layerProblems, parseLayout, parseNote } from "../packages/context/src/index";
import {
  parseBenchConfig,
  parseCases,
  parseChecksSince,
} from "../packages/dispatcher/src/benchmark";
import { forgeOf, trackerOf } from "../packages/dispatcher/src/clients";
import { readConfigSet } from "../packages/dispatcher/src/main";
import { readSecret } from "../packages/dispatcher/src/secrets";
import { parseTarget } from "../packages/dispatcher/src/target";
import { scanLine } from "../scripts/check-secrets";
import { configFile, dieBriefly, log, run } from "./cli";
import { deleteIn, renameIn, setIn } from "./yaml-edit";

type Say = (line: string) => void;
/** Text this command would write, by file under config/, in place of what is on disk. */
type Texts = Readonly<Record<string, string>>;

/** A file under config/, refused when its name leads out of it. */
function within(file: string): string {
  const f = normalize(file);
  if (f.startsWith("/") || f.startsWith("..") || f.includes("/../"))
    throw new Error(`${file} is not a file under config/`);
  return f;
}

const readOther = (f: string) => {
  const path = configFile(within(f));
  if (!existsSync(path)) throw new Error(`config/${f} is not there`);
  return readFileSync(path, "utf8");
};

/** What one step of the check found. */
interface Step {
  what: string;
  problem: string | null;
  notes: string[];
}

/**
 * All of config/ as the dispatcher and `dispatcher:context` read it, with `over` in place of
 * what is on disk: the files the dispatcher reads at start (`readConfigSet`, its own code), the
 * other targets, the context layer and the benchmark's cases of the target.
 */
async function steps(over: Texts = {}): Promise<Step[]> {
  return (await stepsReading(over)).found;
}

/** `steps`, and which files of config/ they read: one they did not read is checked by nothing. */
async function stepsReading(over: Texts = {}): Promise<{ found: Step[]; read: Set<string> }> {
  const read = new Set<string>();
  const text = (f: string) => {
    read.add(f);
    return over[f] ?? readOther(f);
  };
  const out: Step[] = [];
  const step = async (
    what: string,
    act: () => Promise<string[] | undefined> | string[] | undefined,
  ) => {
    try {
      out.push({ what, problem: null, notes: (await act()) ?? [] });
      return true;
    } catch (e) {
      out.push({ what, problem: (e as Error).message, notes: [] });
      return false;
    }
  };
  let classes: string[] = [];
  let name = "";
  let target: ReturnType<typeof parseTarget> | null = null;
  let benchmark: unknown = null;
  await step(
    "config/factory.yaml, profiles.yaml and the target, as the dispatcher reads them",
    async () => {
      const notes: string[] = [];
      const set = await readConfigSet(
        async (f) => Bun.YAML.parse(text(f)) as unknown,
        "factory.yaml",
        (n) => notes.push(n),
      );
      classes = set.target.classes.map((c) => c.name);
      name = set.loops.target;
      target = set.target;
      benchmark = (set.config as { benchmark?: unknown }).benchmark;
      return notes;
    },
  );
  const targets = new Set([
    ...(existsSync(configFile("targets")) ? readdirSync(configFile("targets")) : []).map(
      (f) => `targets/${f}`,
    ),
    ...Object.keys(over).filter((f) => f.startsWith("targets/")),
  ]);
  for (const f of [...targets].sort()) {
    const t = /^targets\/([a-z0-9][a-z0-9-]*)\.yaml$/.exec(f);
    if (t?.[1] === name) continue;
    await step(`config/${f}`, () => {
      // A name the dispatcher cannot have could never be a target: say so, not skip it.
      if (!t)
        throw new Error("a target's file is named with letters, digits and dashes, and .yaml");
      parseTarget(t[1] as string, Bun.YAML.parse(text(f)));
      return undefined;
    });
  }
  if (!name) {
    // Said, so that one fix does not lead to the next failure unannounced.
    for (const what of ["config/context/, as dispatcher:context builds it", "config/benchmark/"])
      out.push({
        what,
        problem: "not checked: the factory's config above does not read",
        notes: [],
      });
    return { found: out, read };
  }
  await step("config/context/, as dispatcher:context builds it", () => {
    const layout = parseLayout(text("context/context.yaml"));
    const rules: Record<string, string> = {};
    for (const file of new Set([...layout.all, ...Object.values(layout.classes).flat()])) {
      const t = text(`context/${file}`).trim();
      if (!t) throw new Error(`context/${file} is empty`);
      rules[file] = t;
    }
    const kept = new Set([
      ...(existsSync(configFile("context/memory"))
        ? readdirSync(configFile("context/memory"))
        : []),
      ...Object.keys(over)
        .filter((f) => /^context\/memory\/[^/]+$/.test(f))
        .map((f) => basename(f)),
    ]);
    const notes = [...kept]
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .sort()
      .map((f) => parseNote(`memory/${f}`, text(`context/memory/${f}`)));
    const layer: Layer = { layout, rules, notes };
    const problems = layerProblems(layer, classes);
    if (problems.length) throw new Error(problems.join("; "));
    // dispatcher:context refuses a line that looks like a secret, and so does this.
    for (const file of [
      ...Object.keys(rules).map((f) => `context/${f}`),
      ...notes.map((n) => `context/${n.file}`),
    ])
      for (const [i, line] of text(file).split("\n").entries()) {
        const kinds = scanLine(line);
        if (kinds.length)
          throw new Error(`${file}: line ${i + 1} looks like a ${kinds.join(", ")}`);
      }
    return [`${Object.keys(rules).length} rule files, ${notes.length} notes`];
  });
  // As readBench reads them: its settings in factory.yaml, the cases and checks_since.
  await step(`config/benchmark/${name}.yaml and factory.yaml's benchmark`, () => {
    parseBenchConfig(benchmark);
    const raw = Bun.YAML.parse(text(`benchmark/${name}.yaml`));
    const work = (target as ReturnType<typeof parseTarget> | null)?.work;
    const checks = work
      ? [...work.checks, ...Object.values(work.workspaceChecks ?? {}).flat()]
      : [];
    parseChecksSince(raw, checks);
    return [`${parseCases(raw, classes).length} cases`];
  });
  return { found: out, read };
}

/** Says each step; true when none has a problem. */
function said(found: Step[], say: Say): boolean {
  for (const s of found) {
    say(s.problem === null ? `ok    ${s.what}` : `FAIL  ${s.what}: ${s.problem}`);
    for (const n of s.notes) say(`      ${n}`);
  }
  return found.every((s) => s.problem === null);
}

export async function checkConfig(say: Say): Promise<boolean> {
  return said(await steps(), say);
}

/** The forge token's file on the dispatcher's host, as `readForgeToken` reads it by default. */
const FORGE_TOKEN = "/etc/agent-factory/secrets/forge-agent-bot.token";

/**
 * Signs in to the forge and the tracker the config names, and reads only. The secrets are read
 * from the files the config names, which are on the dispatcher's host; with `secrets`, each is
 * read from that folder by its file name instead, so it can run on the operator's machine.
 */
async function checkAccess(say: Say, secrets: string | null): Promise<boolean> {
  const at = (path: string) => (secrets === null ? path : join(secrets, basename(path)));
  /** A secret, or an error naming the file that is not there. */
  const secret = async (path: string) => {
    if (!(await Bun.file(at(path)).exists())) throw new Error(`${at(path)} is not there`);
    return readSecret(at(path));
  };
  const set = await readConfigSet(async (f) => Bun.YAML.parse(readOther(f)) as unknown);
  const { loops: loop, target, forgeProvider } = set;
  let ok = true;
  const step = async (what: string, act: () => Promise<string>) => {
    try {
      say(`ok    ${what}: ${await act()}`);
    } catch (e) {
      ok = false;
      say(`FAIL  ${what}: ${(e as Error).message}`);
    }
  };
  const { forgeRepo: repo, cloneUrl, protectedBranch } = target.repo;
  const self = set.self ?? "";
  await step(`forge: the token is the bot's, ${self || "(no bot named)"}`, async () => {
    // What the factory did is told apart from what a person did by this name.
    if (!self)
      throw new Error("dispatcher.webhooks.forge.self names no bot to compare the token with");
    const token = await secret(process.env.AF_FORGE_TOKEN_FILE ?? FORGE_TOKEN);
    const res = await fetch(`${set.config.forge_api}/user`, {
      headers: { authorization: `token ${token}`, accept: "application/json" },
      redirect: "error",
    });
    if (!res.ok) throw new Error(`${set.config.forge_api}/user answered ${res.status}`);
    const { login } = (await res.json()) as { login?: string };
    if (typeof login !== "string") throw new Error(`${set.config.forge_api}/user names no account`);
    if (login !== self)
      throw new Error(
        `the token signs in as ${login}, but dispatcher.webhooks.forge.self is ${self}: the factory would take its own doings for a person's`,
      );
    return login;
  });
  await step(`forge: ${repo}, the checks ${protectedBranch} requires`, async () => {
    const forge = forgeOf(forgeProvider, {
      ...{ api: set.config.forge_api, repo, cloneUrl, protectedBranch, mirror: loop.mirror },
      ...{ self, token: await secret(process.env.AF_FORGE_TOKEN_FILE ?? FORGE_TOKEN) },
    });
    // It needs the token, the repo and the branch's protection: a branch with no required check
    // is refused, since every commit would pass it.
    return (await forge.required()).join(", ");
  });
  const t = loop.tracker;
  if (!t) {
    say("FAIL  tracker: dispatcher.loop.tracker is not set, so no ticket can be read");
    return false;
  }
  await step(
    `tracker: ${t.provider}, ${target.tracker.team}'s tickets with agent:ready`,
    async () => {
      const access =
        "keyFile" in t
          ? { apiKey: await secret(t.keyFile) }
          : { clientId: t.clientId, clientSecret: await secret(t.secretFile) };
      const tracker = trackerOf(t.provider, {
        ...access,
        team: target.tracker.team,
        ...(t.api ? { api: t.api } : {}),
        ...(t.email ? { email: t.email } : {}),
      });
      return `${(await tracker.labelled("agent:ready")).length} found`;
    },
  );
  return ok;
}

/** A dotted path as YAML's keys: a number is a place in a list. */
const keysOf = (path: string): (string | number)[] =>
  path.split(".").map((k) => (/^\d+$/.test(k) ? Number(k) : k));

/** The value at a dotted path of a YAML document, or undefined. */
function at(doc: Document, path: string): unknown {
  const node = doc.getIn(keysOf(path), true);
  return node && typeof node === "object" && "toJSON" in node
    ? (node as { toJSON(): unknown }).toJSON()
    : node;
}

/**
 * Changes one setting, keeping the file's comments, and keeps it only if all of config/ still
 * reads. A value takes the kind of the one it replaces: in place of text it is that text as
 * given, otherwise YAML reads it (`true`, `3`, `[a, b]`). A key the file does not have yet is
 * refused unless `isNew`, so that a misspelled one is not written as a dead setting.
 */
async function setConfig(
  changes: readonly [file: string, path: string, raw: string][],
  isNew: boolean,
  say: Say,
): Promise<boolean> {
  const texts: Record<string, string> = {};
  const done: string[] = [];
  for (const [given, path, raw] of changes) {
    const file = within(given);
    // What the benchmark command writes, from what was played: never by hand.
    if (file === "benchmark/results.json")
      throw new Error(
        "config/benchmark/results.json is written by the benchmark's commands, not by hand",
      );
    const text = texts[file] ?? readOther(file);
    const doc = parseDocument(text);
    if (!isMap(doc.contents)) throw new Error(`config/${file} is not a map of settings`);
    const keys = keysOf(path);
    const was = doc.getIn(keys, true);
    if (was === undefined && !isNew)
      throw new Error(`config/${file} has no ${path}: check its name, or add --new to add it`);
    const value =
      isScalar(was) && typeof was.value === "string" ? raw : (Bun.YAML.parse(raw) as unknown);
    // Only that setting's text changes: the rest of the file stays as the person wrote it.
    texts[file] = setIn(text, keys, value);
    done.push(`config/${file}: ${path} is now ${JSON.stringify(value)}`);
  }
  // All at once: some settings have to agree, and one alone would always be refused.
  const { found, read } = await stepsReading(texts);
  const unread = Object.keys(texts).filter((f) => !read.has(f));
  if (unread.length)
    throw new Error(
      `${unread.map((f) => `config/${f}`).join(", ")}: nothing the dispatcher reads, so nothing could check it`,
    );
  if (found.some((s) => s.problem !== null)) {
    say("not changed: with that, config/ does not read:");
    said(
      found.filter((s) => s.problem !== null),
      say,
    );
    return false;
  }
  for (const [f, t] of Object.entries(texts)) await Bun.write(configFile(f), t);
  for (const line of done) say(line);
  return true;
}

/** The answers setup asks for. */
export interface Answers {
  target: string;
  forge: {
    provider: "forgejo" | "github";
    api: string;
    repo: string;
    clone_url: string;
    branch: string;
    /** The forge account the factory pushes, comments and closes as: its bot. */
    bot: string;
  };
  tracker:
    | { provider: "linear"; client_id: string; secret_file: string; team: string }
    | { provider: "jira"; site: string; email: string; key_file: string; project: string };
  decider: string;
}

/** The answers as given in a file, each checked: a missing or misspelled one is named. */
export function checkAnswers(given: unknown): Answers {
  const problems: string[] = [];
  const of = (v: unknown, at: string): Record<string, unknown> => {
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
    problems.push(`${at} must be a map`);
    return {};
  };
  const text = (o: Record<string, unknown>, key: string, at: string, one?: readonly string[]) => {
    const v = o[key];
    if (typeof v !== "string" || !v.trim()) problems.push(`${at}${key} is missing`);
    else if (one && !one.includes(v)) problems.push(`${at}${key} must be one of ${one.join(", ")}`);
  };
  const a = of(given, "the answers");
  text(a, "target", "");
  text(a, "decider", "");
  const forge = of(a.forge, "forge");
  text(forge, "provider", "forge.", ["forgejo", "github"]);
  for (const k of ["api", "repo", "clone_url", "branch", "bot"]) text(forge, k, "forge.");
  for (const k of ["api", "clone_url"])
    if (typeof forge[k] === "string" && !URL.canParse(forge[k] as string))
      problems.push(`forge.${k} must be a URL`);
  // As the dispatcher reads the bot's name (webhooks.ts).
  if (typeof forge.bot === "string" && forge.bot && !/^[\w-]+$/.test(forge.bot))
    problems.push("forge.bot must be letters, digits, _ and -");
  const tracker = of(a.tracker, "tracker");
  text(tracker, "provider", "tracker.", ["linear", "jira"]);
  const keys =
    tracker.provider === "jira"
      ? ["site", "email", "key_file", "project"]
      : ["client_id", "secret_file", "team"];
  for (const k of keys) text(tracker, k, "tracker.");
  if (problems.length) throw new Error(`the answers are not complete:\n${problems.join("\n")}`);
  return given as Answers;
}

/** The file of a tracker's secret, as the config names it. */
const trackerSecret = (t: Record<string, unknown> | undefined) =>
  typeof t?.secret_file === "string"
    ? t.secret_file
    : typeof t?.key_file === "string"
      ? t.key_file
      : null;

/**
 * Writes config/ from the answers: the factory's settings, a target and its benchmark cases made
 * from the example's, and the tracker's secret in the list whose age is watched. Nothing is
 * written unless all of config/ then reads as the dispatcher reads it.
 */
async function writeSetup(a: Answers, say: Say): Promise<void> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(a.target))
    throw new Error("the target's name is letters, digits and dashes");
  if (a.target === "example")
    throw new Error("name the target after your repo: example is the example's");
  const targetFile = `targets/${a.target}.yaml`;
  const benchFile = `benchmark/${a.target}.yaml`;
  if (existsSync(configFile(targetFile)))
    throw new Error(
      `config/${targetFile} is there already: change it with af config set, or move it away first`,
    );
  // Only the text of each setting changes: the rest of each file stays as it was written.
  let factory = readOther("factory.yaml");
  const was = parseDocument(factory);
  const loopTracker = (
    was.getIn(["dispatcher", "loop", "tracker"], true) as
      | { toJSON(): Record<string, unknown> }
      | undefined
  )?.toJSON();
  const wasSecret = trackerSecret(loopTracker);
  factory = setIn(factory, ["forge_api"], a.forge.api);
  factory = setIn(factory, ["forge_provider"], a.forge.provider);
  factory = setIn(factory, ["dispatcher", "loop", "target"], a.target);
  factory = setIn(factory, ["workers", "template", "target"], a.target);
  factory = setIn(
    factory,
    ["dispatcher", "loop", "mirror"],
    `/var/lib/agent-factory/mirrors/${a.target}.git`,
  );
  // The bot: what the factory did is told apart from what a person did by this name, so a
  // wrong one has it take its own closing of a pull request for a person's.
  factory = setIn(factory, ["dispatcher", "webhooks", "forge", "self"], a.forge.bot);
  const host = new URL(a.forge.api).hostname;
  const email =
    a.forge.provider === "github"
      ? `${a.forge.bot}@users.noreply.github.com`
      : `${a.forge.bot}@noreply.${host}`;
  factory = setIn(factory, ["dispatcher", "loop", "author"], { name: a.forge.bot, email });
  const tracker =
    a.tracker.provider === "linear"
      ? { provider: "linear", client_id: a.tracker.client_id, secret_file: a.tracker.secret_file }
      : {
          provider: "jira",
          key_file: a.tracker.key_file,
          api: a.tracker.site.replace(/\/+$/, ""),
          email: a.tracker.email,
        };
  factory = setIn(factory, ["dispatcher", "loop", "tracker"], tracker);
  if (was.hasIn(["dispatcher", "webhooks", "tracker"]))
    factory = setIn(factory, ["dispatcher", "webhooks", "tracker", "provider"], a.tracker.provider);
  // The tracker's secret takes the place of the one before in the list whose age is watched,
  // with that one's owner and age, so neither is alerted on as missing or unlisted.
  const nowSecret = trackerSecret(tracker);
  if (wasSecret && nowSecret && basename(wasSecret) !== basename(nowSecret)) {
    const files = ["dispatcher", "secrets", "files"];
    const old = [...files, basename(wasSecret)];
    // Listed already: the other tracker's entry only goes. Else it is renamed, and its note,
    // which was the other tracker's, goes with it.
    if (was.hasIn(old) && was.hasIn([...files, basename(nowSecret)]))
      factory = deleteIn(factory, old);
    else if (was.hasIn(old)) factory = renameIn(factory, old, basename(nowSecret), null);
  }
  let target = readOther("targets/example.yaml");
  target = setIn(target, ["forge_repo"], a.forge.repo);
  target = setIn(target, ["clone_url"], a.forge.clone_url);
  target = setIn(target, ["protected_branch"], a.forge.branch);
  target = setIn(
    target,
    ["tracker", "team"],
    a.tracker.provider === "linear" ? a.tracker.team : a.tracker.project,
  );
  target = setIn(target, ["decisions", "decider"], a.decider);
  // The live proofs' files and symbols are the example repo's: a repo of its own names its own.
  if (parseDocument(target).hasIn(["proofs"])) target = deleteIn(target, ["proofs"]);
  const texts: Record<string, string> = { "factory.yaml": factory, [targetFile]: target };
  // Cases of the example, to be made the repo's own: the benchmark has none of its own yet.
  if (!existsSync(configFile(benchFile))) texts[benchFile] = readOther("benchmark/example.yaml");
  const found = await steps(texts);
  if (found.some((s) => s.problem !== null)) {
    const lines: string[] = [];
    said(
      found.filter((s) => s.problem !== null),
      (l) => lines.push(l),
    );
    throw new Error(`nothing was written: config/ would not read:\n${lines.join("\n")}`);
  }
  for (const [f, t] of Object.entries(texts)) await Bun.write(configFile(f), t);
  say(`wrote config/${Object.keys(texts).join(", config/")}`);
  say("Next: put the secrets in the files they name, then `bun run af check`.");
  say(
    `config/${targetFile} has the example's ticket classes and paths, and config/${benchFile} the example's cases: make both your repo's.`,
  );
  say(
    `The live proofs need a proofs: section in config/${targetFile}, naming files of your repo: see docs/runbooks/live-proofs.md and the proofs rows of docs/reference/configuration.md.`,
  );
}

/** Asks on the terminal, with a default; refuses when there is no terminal to ask on. */
function ask(question: string, fallback?: string): string {
  const answer = prompt(`${question}${fallback ? ` [${fallback}]` : ""}:`);
  // No terminal: every question would quietly take its default.
  if (answer === null)
    throw new Error("no terminal to ask on: give the answers with --answers <file>");
  const value = answer.trim() || fallback;
  if (!value) throw new Error(`${question}: needs an answer`);
  return value;
}

/** One of `choices`, in any case, or an error naming them. */
const choose = <T extends string>(question: string, choices: readonly T[], fallback: T): T => {
  const said = ask(`${question}: ${choices.join(" or ")}`, fallback).toLowerCase();
  if (!(choices as readonly string[]).includes(said))
    throw new Error(`${question} is ${choices.join(" or ")}`);
  return said as T;
};

function askSetup(): Answers {
  const target = ask("A name for the target repo, used for its config file", "app");
  const provider = choose("Forge", ["forgejo", "github"] as const, "forgejo");
  const api = ask("The forge's API", provider === "github" ? "https://api.github.com" : undefined);
  const repo = ask("The repo, as owner/name");
  const clone = ask(
    "Its clone URL (https)",
    provider === "github" ? `https://github.com/${repo}.git` : undefined,
  );
  const branch = ask("Its protected branch", "main");
  const bot = ask("The forge account the factory pushes and comments as (its bot)", "agent-bot");
  const tp = choose("Tracker", ["linear", "jira"] as const, "linear");
  const tracker: Answers["tracker"] =
    tp === "jira"
      ? {
          provider: "jira",
          site: ask("The Jira site (https://<name>.atlassian.net)"),
          email: ask("The email of the account the factory signs in as"),
          key_file: ask(
            "The file on the dispatcher's host with that account's API token",
            "/etc/agent-factory/secrets/jira-token",
          ),
          project: ask("The project key (its tickets begin with it)"),
        }
      : {
          provider: "linear",
          client_id: ask("The client id of the factory's Linear OAuth app"),
          secret_file: ask(
            "The file on the dispatcher's host with its client secret",
            "/etc/agent-factory/secrets/linear-app-client-secret",
          ),
          team: ask("The Linear team key (its tickets begin with it)"),
        };
  const decider = ask(
    tp === "jira"
      ? "The Jira account id of whoever decides (712020:...)"
      : "The Linear user id of whoever decides",
  );
  return {
    ...{ target, tracker, decider },
    forge: { provider, api, repo, clone_url: clone, branch, bot },
  };
}

/** The ticket classes of the target the dispatcher works on. */
async function classesNow(): Promise<string[]> {
  const set = await readConfigSet(async (f) => Bun.YAML.parse(readOther(f)) as unknown);
  return set.target.classes.map((c) => c.name);
}

/** A slug for a note's file name. */
const slugOf = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50) || "note";

/** Now, as the start of an accepted note's file name: notes are ordered by it, newest last. */
const stamp = (now: Date) =>
  now
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replaceAll(":", "-");

export async function memory(
  argv: string[],
  say: Say,
  stdin: () => Promise<string>,
  now = () => new Date(),
): Promise<number> {
  const [cmd, ...rest] = argv;
  const dir = configFile("context/memory");
  const inbox = join(dir, "inbox");
  const notes = (d: string) =>
    existsSync(d)
      ? readdirSync(d)
          .filter((f) => f.endsWith(".md") && f !== "README.md")
          .sort()
      : [];
  const shown = (file: string, at: string) => {
    const n = parseNote(file, readOther(at));
    return `${n.title}${n.classes.length ? ` (${n.classes.join(", ")})` : " (every class)"}`;
  };
  if (cmd === "list") {
    for (const f of notes(dir)) say(`kept      ${f}: ${shown(f, `context/memory/${f}`)}`);
    for (const f of notes(inbox))
      say(`proposed  inbox/${f}: ${shown(f, `context/memory/inbox/${f}`)}`);
    return 0;
  }
  if (cmd === "add") {
    const words = [...rest];
    const i = words.indexOf("--classes");
    const classes = i >= 0 ? (words.splice(i, 2)[1] ?? "") : "";
    const title = words.join(" ").trim();
    if (!title || (i >= 0 && !classes))
      throw new Error("usage: af memory add <title> [--classes a,b] < text");
    // A line break would start a line of the header.
    if (/[\r\n]/.test(title + classes))
      throw new Error("a title and its classes are one line each");
    const known = await classesNow();
    const unknown = classes
      .split(",")
      .map((c) => c.trim())
      .filter((c) => c && !known.includes(c));
    if (unknown.length)
      throw new Error(`${unknown.join(", ")}: no ticket class of the target (${known.join(", ")})`);
    const body = (await stdin()).trim();
    if (!body) throw new Error("a note says something: give its text on stdin");
    const text = `---\ntitle: ${title}\n${classes ? `classes: ${classes}\n` : ""}---\n${body}\n`;
    const name = `${slugOf(title)}.md`;
    if (existsSync(join(inbox, name)))
      throw new Error(`a proposed note ${name} is there already: give this one another title`);
    parseNote(name, text);
    mkdirSync(inbox, { recursive: true });
    await Bun.write(join(inbox, name), text);
    say(`proposed: config/context/memory/inbox/${name}`);
    return 0;
  }
  if (cmd === "accept") {
    const name = basename(rest[0] ?? "");
    const from = join(inbox, name);
    // A note is a .md file: any other would be kept and reach no agent.
    if (!name.endsWith(".md") || name === "README.md" || !existsSync(from))
      throw new Error(`no proposed note ${rest[0] ?? ""} in config/context/memory/inbox`);
    const note = parseNote(name, readOther(`context/memory/inbox/${name}`));
    const known = await classesNow();
    const unknown = note.classes.filter((c) => !known.includes(c));
    if (unknown.length)
      throw new Error(`${unknown.join(", ")}: no ticket class of the target (${known.join(", ")})`);
    // Named by when it was accepted, so the newest note is the last one by name.
    const kept = `${stamp(now())}-${name}`;
    if (existsSync(join(dir, kept)))
      throw new Error(`config/context/memory/${kept} is there already`);
    renameSync(from, join(dir, kept));
    say(
      `kept: config/context/memory/${kept}. Agents get it once the context is sent (bun run dispatcher:context) and the dispatcher has restarted.`,
    );
    return 0;
  }
  throw new Error("usage: af memory list | add <title> [--classes a,b] | accept <file>");
}

export async function main(argv: string[], say: Say = log): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "setup") {
    const i = rest.indexOf("--answers");
    const answers =
      i >= 0 ? checkAnswers(Bun.YAML.parse(await Bun.file(rest[i + 1] ?? "").text())) : askSetup();
    await writeSetup(answers, say);
    return 0;
  }
  if (cmd === "check") {
    const configOk = await checkConfig(say);
    if (rest.includes("--offline")) return configOk ? 0 : 1;
    if (!configOk) {
      say("skip  the sign-in to the forge and the tracker: config/ does not read");
      return 1;
    }
    const i = rest.indexOf("--secrets");
    if (i >= 0 && !rest[i + 1]) throw new Error("--secrets needs a folder");
    return (await checkAccess(say, i >= 0 ? (rest[i + 1] as string) : null)) ? 0 : 1;
  }
  if (cmd === "config" && rest[0] === "show" && rest[1]) {
    const doc = parseDocument(readOther(rest[1]));
    const value = rest[2] ? at(doc, rest[2]) : doc.toJSON();
    if (value === undefined) {
      say(`config/${rest[1]} has no ${rest[2]}`);
      return 1;
    }
    say(typeof value === "string" ? value : (Bun.YAML.stringify(value) ?? "").trimEnd());
    return 0;
  }
  if (cmd === "config" && rest[0] === "set") {
    const args = rest.slice(1).filter((a) => a !== "--new");
    if (args.length > 0 && args.length % 3 === 0) {
      const changes = Array.from(
        { length: args.length / 3 },
        (_, i) => args.slice(i * 3, i * 3 + 3) as [string, string, string],
      );
      return (await setConfig(changes, rest.includes("--new"), say)) ? 0 : 1;
    }
  }
  if (cmd === "memory") return memory(rest, say, () => new Response(Bun.stdin.stream()).text());
  say(
    "usage: af setup [--answers <file>] | check [--offline | --secrets <dir>] | config show <file> [key] | config set <file> <key> <value> [...] [--new] | memory list|add|accept",
  );
  return 2;
}

if (import.meta.main) run((argv) => main(argv), dieBriefly);
