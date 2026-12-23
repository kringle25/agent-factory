#!/usr/bin/env bun
/**
 * Builds the context layer (`config/context/`: the rules agents follow and the factory's memory
 * notes, `packages/context`) into the bundle the dispatcher reads, and puts it on the host.
 *
 *   bun infra/dispatcher/context.ts                  prints the bundle's rules and notes, sends nothing
 *   bun infra/dispatcher/context.ts --try <hash>     puts it beside the live one, for the benchmark
 *   bun infra/dispatcher/context.ts --send <hash>    puts it in place of the live one
 *
 * Both only if it is still the bundle with that hash: what goes out is what a person has read.
 * A sent bundle is used once the dispatcher restarts, which reads it when it starts. New rules
 * go out once the benchmark has seen that agents do no worse with them (docs/runbooks/benchmark.md);
 * the one exception is a factory that has proven and played nothing yet, whose first bundle goes
 * out without. One line that looks like a secret stops it, and so does a class that the target
 * does not have or a note bigger than an agent's memory.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bundle,
  layerProblems,
  parseBundle,
  readLayer,
  sha256,
} from "../../packages/context/src/index";
import { parseTemplateConfig } from "../../packages/dispatcher/src/proxmox/template-plan";
import { parseTarget } from "../../packages/dispatcher/src/target";
import { scanLine } from "../../scripts/check-secrets";
import { configFile, dieBriefly, readConfig, run } from "../cli";
import { ssh } from "../proxmox/ssh";
import { RESULTS, readBench, verdictsOf } from "./bench-config";

/** How a bundle begins (`bundle.ts`). */
const LIVE_HEAD = "<!-- agent-factory context ";
/** On the host: the live context's first line, if any, and whether plays left results. */
const ON_HOST = `set -euo pipefail
head -n 1 "$1" 2>/dev/null || true
if [ -s "$2/results.json" ]; then echo has-results; fi`;
/** Where the bundle with this hash is while it is tried. */
export const triedContext = (hash: string) => `/etc/agent-factory/context.${hash}.md`;
/** Written beside the old one and moved over it, so a run reads one or the other. */
const WRITE = `set -euo pipefail
die() { echo "$1" >&2; exit 1; }
[ ! -d "$1" ] || die "$1 is a folder"
new=$(mktemp "$1.XXXXXX")
trap 'rm -f "$new"' EXIT
cat > "$new"
[ "$(sha256sum < "$new")" = "$2  -" ] || die "it did not arrive whole"
chown root:dispatcher "$new"
chmod 0640 "$new"
mv "$new" "$1"
[ "$(runuser -u dispatcher -- cat "$1" | sha256sum)" = "$2  -" ] || die "it is there, but the dispatcher cannot read it"`;

/**
 * The bundle of the layer under config/context, for a target of these ticket classes. Refused
 * when a line looks like a secret (each file is scanned whole, as it is on disk, so the line
 * number is the file's) or when `layerProblems` finds something wrong.
 */
function build(
  classes: readonly string[],
  dir = configFile("context"),
  now = new Date(),
): { text: string; hash: string } {
  const layer = readLayer(dir);
  const problems = layerProblems(layer, classes);
  if (problems.length) throw new Error(problems.join("\n"));
  const files = [...Object.keys(layer.rules), ...layer.notes.map((n) => n.file)];
  for (const file of files)
    for (const [i, line] of readFileSync(join(dir, file), "utf8").split("\n").entries()) {
      const kinds = scanLine(line);
      // The line is not printed: it may be the secret.
      if (kinds.length) throw new Error(`${file}: line ${i + 1} looks like a ${kinds.join(", ")}`);
    }
  const text = bundle(layer, now);
  return { text, hash: parseBundle(text).sha256 };
}

/** The ticket classes of the target the template is built for. */
async function targetClasses(): Promise<string[]> {
  const factory = (await readConfig("factory.yaml")) as { workers: { template: unknown } };
  const { target: name } = parseTemplateConfig(factory.workers.template);
  return parseTarget(name, await readConfig(`targets/${name}.yaml`)).classes.map((c) => c.name);
}

export async function main(argv: string[]): Promise<number> {
  const [flag, wanted] = argv;
  const isTry = flag === "--try" && argv.length === 2;
  const isSend = flag === "--send" && argv.length === 2;
  if (argv.length > 0 && !isTry && !isSend) {
    console.error("usage: context.ts [--try <hash> | --send <hash>]");
    return 2;
  }
  const { text, hash } = build(await targetClasses());
  const { layer } = parseBundle(text);
  for (const [file, rules] of Object.entries(layer.rules)) console.log(`# ${file}\n\n${rules}\n`);
  for (const n of layer.notes)
    console.log(
      `# ${n.file}: ${n.title}${n.classes.length ? ` (${n.classes.join(", ")})` : ""}\n\n${n.body}\n`,
    );
  console.error(`${Object.keys(layer.rules).length} rule files and ${layer.notes.length} notes`);
  if (wanted === undefined) {
    console.error(
      `Nothing was sent. Once you have read it: bun run dispatcher:context --send ${hash}`,
    );
    return 0;
  }
  if (wanted !== hash) {
    console.error(`Nothing was sent: this bundle has the hash ${hash}. Read it again.`);
    return 1;
  }
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { node: string; ctid: number; loop?: { context_file?: unknown } };
  };
  // Where the dispatcher reads it: sent anywhere else, it would never be read.
  const TARGET = dispatcher.loop?.context_file;
  if (typeof TARGET !== "string" || !TARGET.startsWith("/")) {
    console.error(
      "Nothing was sent: factory.yaml has no dispatcher.loop.context_file to send it to",
    );
    return 1;
  }
  if (isSend) {
    const bench = await readBench();
    const verdicts = verdictsOf(bench, hash);
    // With no profile for any class, no agent would run with it, and nothing could judge it.
    if (verdicts.length === 0) {
      console.error(
        "Nothing was sent: no profile works on any ticket class (`classes` in config/profiles.yaml)",
      );
      return 1;
    }
    if (bench.fresh) {
      // Nothing was ever proven or played here, so there is nothing to compare with yet, and the
      // dispatcher cannot start without a context. Only for the first one: a context already
      // live, or plays on the host not fetched, mean the benchmark has begun and its gate holds.
      // What is wrong with the cases themselves, and not only unplayed, still stops it.
      const bad = verdicts.filter((v) => !v.ok && !v.missing);
      for (const { said } of bad) console.error(`NOT OK: ${said}`);
      if (bad.length) {
        console.error("Nothing was sent.");
        return 1;
      }
      const host = await ssh(dispatcher.node, [
        "pct",
        "exec",
        String(dispatcher.ctid),
        "--",
        "bash",
        "-c",
        ON_HOST,
        "bash",
        TARGET,
        bench.limits.dir,
      ]).catch((e: unknown) => ({ code: -1, out: "", err: (e as Error).message }));
      if (host.code !== 0) {
        console.error(
          `Nothing was sent: whether a context is live there could not be told (${host.err.trim() || `exit ${host.code}`})`,
        );
        return 1;
      }
      if (host.out.includes(LIVE_HEAD)) {
        console.error(
          `Nothing was sent: a context is live on the host, so the benchmark has begun and its gate holds, but config/${RESULTS} is missing. Restore it (git), or bun run benchmark:fetch.`,
        );
        return 1;
      }
      if (host.out.includes("has-results")) {
        console.error(
          `Nothing was sent: the host has results of plays that config/${RESULTS} does not: bun run benchmark:fetch first.`,
        );
        return 1;
      }
      console.error(
        `first context: no case has been proven or played yet (there is no config/${RESULTS}, and the host has no context), so it goes out without a benchmark. From the first play on, a change is played before it is sent.`,
      );
    } else {
      for (const { ok, said } of verdicts) console.error(`${ok ? "ok" : "NOT OK"}: ${said}`);
      if (verdicts.some((v) => !v.ok)) {
        console.error(
          `Nothing was sent. To try this context: bun run dispatcher:context --try ${hash}, then bun run benchmark:play <profile> --rules ${hash}`,
        );
        return 1;
      }
    }
  }
  const to = isTry ? triedContext(hash) : TARGET;
  const cmd = ["pct", "exec", String(dispatcher.ctid), "--", "bash", "-c", WRITE, "bash"];
  const r = await ssh(dispatcher.node, [...cmd, to, sha256(text)], text).catch((e) => {
    // It quotes the script, and with it every error that did not happen.
    throw new Error(`${(e as Error).message.replace(WRITE, "...")}\nIt may be there or not.`);
  });
  if (r.code !== 0) {
    console.error(`the context was not put in place: ${r.err.trim() || `exit ${r.code}`}`);
    return 1;
  }
  console.error(`sent to ${dispatcher.node}/${dispatcher.ctid}:${to}`);
  // The dispatcher reads the bundle once, when it starts.
  if (isSend)
    console.error(
      `The dispatcher reads it when it starts: restart it to use it now, as a deploy does (pct exec ${dispatcher.ctid} -- systemctl restart agent-factory-dispatcher.service).`,
    );
  return 0;
}

if (import.meta.main) run((argv) => main(argv), dieBriefly);
