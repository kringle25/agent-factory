#!/usr/bin/env bun
/**
 * Writes a case of the benchmark from a pull request of the factory that was
 * merged after a person had to rewrite it (docs/runbooks/benchmark.md). It
 * needs the dispatcher's host, for its state, the tracker and the forge, and
 * changes none of them: benchmark.ts starts it there, from the live release.
 *
 *   draft.ts <number of the pull request>
 *
 * A person finishes it. The ticket's text may tell more than a ticket should,
 * and which tests decide is a choice: `benchmark:cases` then shows whether they
 * fail without the fix.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseLoopConfig } from "../../packages/dispatcher/src/assemble";
import { git } from "../../packages/dispatcher/src/changes";
import { forgeOf, forgeProviderOf, trackerOf } from "../../packages/dispatcher/src/clients";
import type { PullRequest } from "../../packages/dispatcher/src/forge";
import { readForgeToken } from "../../packages/dispatcher/src/proxmox/connect";
import { readSecret } from "../../packages/dispatcher/src/secrets";
import { Store } from "../../packages/dispatcher/src/store";
import type { Ticket } from "../../packages/dispatcher/src/tracker";
import { dieBriefly, readConfig, run } from "../cli";
import { readBench } from "./bench-config";
import { openLive } from "./quiet";

/** What it reads from outside of this host. */
export interface Outside {
  pull: (number: number) => Promise<PullRequest>;
  ticket: (key: string) => Promise<Ticket>;
  /** A mirror that has the merge, up to date. */
  mirror: () => Promise<string>;
}

async function connect(): Promise<Outside> {
  const config = (await readConfig("factory.yaml")) as {
    forge_api: string;
    dispatcher: { loop: unknown };
  };
  const { forge_api: api, dispatcher } = config;
  // The forge and tracker the dispatcher itself uses, by the same config.
  const forgeProvider = forgeProviderOf(config as unknown as Record<string, unknown>);
  // Signed in as the dispatcher is: its app, or a person's key where the config still names one.
  const t = parseLoopConfig(dispatcher.loop).tracker;
  if (!t) throw new Error("dispatcher.loop.tracker is missing: no ticket can be read");
  const { target, limits } = await readBench();
  const { forgeRepo: repo, cloneUrl, protectedBranch } = target.repo;
  const mirror = join(limits.dir, "mirror.git");
  const token = await readForgeToken();
  const forge = forgeOf(forgeProvider, {
    ...{ api, repo, cloneUrl, protectedBranch, mirror, token, self: "agent-bot" },
  });
  const access =
    "keyFile" in t
      ? { apiKey: await readSecret(t.keyFile) }
      : { clientId: t.clientId, clientSecret: await readSecret(t.secretFile) };
  const tracker = trackerOf(t.provider, {
    ...access,
    team: target.tracker.team,
    ...(t.api ? { api: t.api } : {}),
    ...(t.email ? { email: t.email } : {}),
  });
  return {
    pull: (n) => forge.pull(n),
    ticket: (key) => tracker.ticket(key),
    mirror: async () => {
      await mkdir(limits.dir, { recursive: true });
      await forge.fetch();
      return mirror;
    },
  };
}

/**
 * The names of the tests that a change adds to a file, as a check names them: the describe
 * blocks around each (by how far they are indented, as the formatter writes them) and its
 * own title, unescaped. One whose title is made while it runs (`test.each`, `${...}`) is
 * named for a person to write out.
 */
export function addedTests(diff: string): string[] {
  const added = diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1));
  // Named, so that the quote it ends with is the one it began with wherever it is put.
  const title = String.raw`\s*\(\s*(?:\+\s*)?(?<q>["'\`])(?<t>(?:\\.|(?!\k<q>)[^\\\n])+)\k<q>`;
  const describe = new RegExp(`^(\\s*)describe(?:\\.\\w+)*${title}`);
  const call = new RegExp(`\\b(test|it)((?:\\.\\w+)*)(?:\\([^)]*\\))?${title}`, "g");
  const unquoted = (t: string) => t.replace(/\\(.)/g, "$1");
  const around: { indent: number; name: string }[] = [];
  const names: string[] = [];
  // A call whose title is on the next line is read with it.
  const text = added.join("\n").replace(/\(\s*\n\s*(["'`])/g, "($1");
  for (const line of text.split("\n")) {
    // A blank line between two tests closes no describe block.
    if (line.trim() === "") continue;
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    while (around.length > 0 && (around.at(-1) as { indent: number }).indent >= indent)
      around.pop();
    const d = describe.exec(line);
    if (d) {
      around.push({ indent, name: unquoted(d.groups?.t ?? "") });
      continue;
    }
    for (const m of line.matchAll(call)) {
      const mods = m[2] ?? "";
      const { q: quote, t: raw = "" } = m.groups ?? {};
      const own = unquoted(raw);
      const made = mods.includes(".each") || (quote === "`" && raw.includes("${"));
      const name = [...around.map((x) => x.name), own].join(" ");
      names.push(made ? `${name} (its title is made while it runs: write it out)` : name);
    }
  }
  return names;
}

export async function main(argv: string[], outside = connect): Promise<number> {
  const number = Number(argv[0]);
  if (argv.length !== 1 || !Number.isInteger(number) || number < 1) {
    console.error("usage: draft.ts <number of the pull request>");
    return 2;
  }
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { state_file: string };
  };
  const db = openLive(dispatcher.state_file);
  const known = new Store(db).pulled().find((p) => p.pull === number);
  db.close();
  if (!known) throw new Error(`no pull request ${number} of the factory has ended`);
  if (known.closed)
    throw new Error(`${number} was closed without a merge: there is no fix to judge by`);
  const { target } = await readBench();
  const out = await outside();
  const { mergeCommit: fix } = await out.pull(number);
  if (!fix) throw new Error(`the forge names no merge commit of ${number}`);
  const { title, description } = await out.ticket(known.ticket);
  const mirror = await out.mirror();
  const ask = async (...args: string[]) => new TextDecoder().decode(await git(mirror, args));
  const base = (await ask("rev-parse", "--verify", `${fix}^1`)).trim();
  const tests = target.rules.testFiles.map((g) => new Bun.Glob(g));
  const files = (await ask("diff", "--name-only", "-z", base, fix))
    .split("\0")
    .filter((f) => tests.some((t) => t.match(f)));
  const checks: { path: string; name: string }[] = [];
  for (const path of files)
    for (const name of addedTests(await ask("diff", base, fix, "--", path)))
      checks.push({ path, name });
  const draft = {
    ...{ id: known.ticket.toLowerCase(), class: known.class, base, fix, title, description },
    ...{ checks, from: known.ticket },
  };
  console.log(`# A draft. Before it goes into config/benchmark/${target.name}.yaml:
# - take out of the description what tells where or how it was fixed;
# - keep the tests that decide, each with the titles of its describes before its own;
# - give it an id that says what it is about.${checks.length === 0 ? "\n# The merge adds no test that could be read: name some." : ""}`);
  console.log(Bun.YAML.stringify([draft], null, 2));
  return 0;
}

if (import.meta.main) run((argv) => main(argv), dieBriefly);
