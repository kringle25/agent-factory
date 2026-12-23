/**
 * The code graph of a run (decision D14, architecture section 4, step 6a). It
 * is built in the run's own worker, at the run's base commit, by a user of its
 * own. The agent asks it through a server that writes down what was asked,
 * where the agent can neither read nor write.
 */
import { createHash } from "node:crypto";
import { type Changed, type Citation, type CodeSymbol, idOf } from "@agent-factory/code-graph";
import { type Built, GRAPH_GZ, type GraphKeep } from "./graph-cache";
import type { PveClient } from "./proxmox/api";
import { isCommit, MANIFEST_FILE, TODAYS_BUN_DIR } from "./proxmox/template-plan";
import { type Worker, workerRun, workerWrite } from "./proxmox/workers";
import { GRAPH_BYTES } from "./upload";
import { keepTree } from "./workspace";

/** What an agent's call has as `graphUrl`. */
export const GRAPH_URL = "http://127.0.0.1:8130/mcp";

const MIN = 60_000;
/**
 * graphify parses with one process per core: a repo of 15,000 files took 6.5 minutes on 4 cores
 * and 4 minutes on 10 (2026-12-19). Its `_JS_CACHE_BYPASS_SUFFIXES` keeps TypeScript and
 * JavaScript out of its cache (graphify 0.9.96, extractors/models.py), and a seeded cache saved
 * nothing when measured, so only cores shorten it. The limit is 3 times the slowest build seen.
 */
const BUILD_MS = 20 * MIN;
const ASK_MS = 5 * MIN;
/** The share of files that may be missing or cut short. With more, what it does not show says nothing. */
const MAX_UNREAD = 0.1;
const GRAPH = "/graph/graph.json";
/** The part of it that this repo adds to graphify, as one file. */
const TOOL = "/usr/local/lib/code-graph.js";
const LOG_DIR = "/var/lib/agent-factory/graph";
const LOG = `${LOG_DIR}/asked.jsonl`;

/**
 * Runs the tool as a user, with nothing of that user's or the target's in
 * reach that bun would load. What the template lacks is not downloaded.
 */
const tool = (user: string) => [
  ...["runuser", "-u", user, "--", "env", "-C", "/", "HOME=/nonexistent"],
  // Today's bun, which it was built for, also where a play has switched the target to its own
  // (prepare.ts keeps today's in TODAYS_BUN_DIR then); a ticket's worker has only today's.
  `PATH=${TODAYS_BUN_DIR}:/opt/bun/bin:/usr/local/bin:/usr/bin:/bin`,
  ...["NODE_PATH=/opt/bun/install/global/node_modules", "bun", "--no-install", TOOL],
];

/** The user the graph is built and served as, and its folder. */
const SETUP = `id graph >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin graph
install -d -o graph -g graph -m 755 /graph`;
/** What the graph's folder is once it holds the graph: root's, and only readable. */
const SEAL = `chown -R root:root /graph
chmod -R u=rwX,go=rX /graph`;

/** A graph kept from an earlier run at the same commit, fetched to GRAPH_GZ, in its place. */
const PLACE = `set -euo pipefail
${SETUP}
gunzip -c ${GRAPH_GZ} > ${GRAPH}
rm -f ${GRAPH_GZ}
${SEAL}`;
/** The graph gzipped, for the next run at the same commit. */
const PACK = `set -euo pipefail
umask 077
rm -f ${GRAPH_GZ}
gzip -c ${GRAPH} > ${GRAPH_GZ}
stat -c %s ${GRAPH_GZ}`;
/** A graph that did not serve, and its server, gone, so that one can be built and served in their place. */
const UNDO = `systemctl stop af-graph af-graph-log || true
systemctl reset-failed af-graph af-graph-log || true
# A server left running would stop the one started for the graph built next.
for unit in af-graph af-graph-log; do
  if systemctl is-active --quiet "$unit"; then echo "$unit is still running" >&2; exit 1; fi
done
rm -rf /graph ${GRAPH_GZ}`;

/** The argument: the commit. The last line it prints is what the tool says of the graph. */
const BUILD = `set -euo pipefail
${SETUP}
# In a file: what clone starts to read the other user's repo is not told of \`git -c\`.
git config --file /graph/gitconfig safe.directory /workspace/.git
chmod 644 /graph/gitconfig
as() { runuser -u graph -- env HOME=/nonexistent GIT_CONFIG_GLOBAL=/graph/gitconfig "$@"; }
as git clone --quiet --shared --no-checkout /workspace/.git /graph/src
as git -C /graph/src checkout --quiet --detach "$1"
cd /graph/src
# The guest agent keeps only so much of what is printed.
as env PYTHONHASHSEED=0 GRAPHIFY_OUT=/graph/out graphify update . --no-cluster 2>&1 | tail -c 3000
cd /
${tool("graph").join(" ")} augment /graph/src /graph/out/graph.json ${GRAPH}
rm -rf /graph/src /graph/out /graph/gitconfig
${SEAL}`;

/** Waits until both servers answer. For less time than the call has, so that it can say why they do not. */
const ANSWERS = `for _ in {1..40}; do
  said=$(curl -s -m 5 -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \\
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' ${GRAPH_URL} || true)
  case $said in *get_neighbors*) exit 0 ;; esac
  sleep 1
done
echo "the graph's server does not answer: $said" >&2
journalctl --no-pager -n 20 -u af-graph -u af-graph-log >&2
exit 1`;

const SERVE = `set -euo pipefail
install -d -m 755 "$(dirname ${LOG_DIR})"
install -d -o graph -g graph -m 700 ${LOG_DIR}
start() { systemd-run --quiet --unit="$1" --uid=graph --gid=graph -p Restart=on-failure -p RestartSec=1 "\${@:2}"; }
start af-graph env HOME=/nonexistent graphify-mcp ${GRAPH} --transport http --host 127.0.0.1 --port 8131 --json-response --stateless
start af-graph-log ${tool("graph").slice(4).join(" ")} serve 8130 http://127.0.0.1:8131/mcp ${LOG}
${ANSWERS}`;

let bundle: Promise<string> | undefined;
async function build(): Promise<string> {
  const main = Bun.resolveSync("@agent-factory/code-graph/main", import.meta.dir);
  const { outputs } = await Bun.build({
    ...{ entrypoints: [main], target: "bun" },
    external: ["oxc-parser"],
  });
  return (outputs[0] as Blob).text();
}

/**
 * Builds the graph of this commit of /workspace, or takes the one kept from an
 * earlier run at it with the same tools, and starts its server. For a worker that
 * no agent was in yet: a graph built here is kept for the next run once it serves.
 */
export async function buildGraph(
  pve: PveClient,
  w: Worker,
  commit: string,
  given?: GraphKeep,
): Promise<Built> {
  if (!isCommit(commit)) throw new Error(`${JSON.stringify(commit)} is no commit`);
  bundle ??= build();
  const tool = await bundle;
  await workerWrite(pve, w, TOOL, tool);
  const run = (script: string, ms: number, ...args: string[]) =>
    workerRun(pve, w, ["bash", "-c", script, "-", ...args], ms);
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  // Without the version of its tools no graph is looked for or kept: it is built, and that is said.
  const version = given
    ? await versionOf(pve, w, tool).catch((e) => {
        given.log(
          `the code graph is built and not kept: its tools' version could not be read: ${why(e)}`,
        );
        return null;
      })
    : null;
  const keep = version === null ? undefined : given;
  const key = `${commit}.${version}`;
  const kept = keep ? await keep.cached(key) : null;
  if (keep && kept) {
    // Judged as a graph built here would be: the rule may be stricter than when it was kept.
    // What did not work, if anything. A file that cannot be placed, or that lacks too much, is
    // dropped; one that does not serve is not: the cause may be the worker's, and the graph built
    // next is kept in its place once it serves.
    let fault: { why: string; drop: boolean } | null = isWhole(kept)
      ? null
      : { why: "it lacks too much of the repo by today's rule", drop: true };
    if (!fault)
      fault = await run(PLACE, ASK_MS).then(
        () => null,
        (e) => ({ why: why(e), drop: true }),
      );
    if (!fault)
      fault = await run(SERVE, ASK_MS).then(
        () => null,
        (e) => ({ why: why(e), drop: false }),
      );
    if (fault === null) {
      keep.log(`the code graph ${key} is served, kept from an earlier run`);
      return kept;
    }
    const placed = fault.why;
    keep.log(
      `the kept code graph ${key} could not be served, so it is built: ${placed.slice(0, 500)}`,
    );
    if (fault.drop) await keep.forget(key);
    await run(UNDO, ASK_MS).catch((e) => {
      throw new Error(
        `the kept code graph could not be cleared away (${placed.slice(0, 200)}): ${why(e)}`,
        {
          cause: e,
        },
      );
    });
  }
  const said = (await run(BUILD, BUILD_MS, commit)).trim();
  const built = JSON.parse(said.split("\n").at(-1) as string) as Built;
  if (!isWhole(built))
    throw new Error(`the code graph lacks too much of the repo: ${said.slice(-2000)}`);
  await run(SERVE, ASK_MS);
  // Kept for the next run once it serves; that it could not be fails nothing, and is said.
  if (keep) {
    const size = await run(PACK, ASK_MS).then(
      // Digits only: an empty line is no size, not 0.
      (out) => {
        const last = out.trim().split("\n").at(-1) ?? "";
        return /^\d+$/.test(last) ? Number(last) : Number.NaN;
      },
      (e) => {
        keep.log(`the code graph ${key} could not be packed to be kept: ${why(e)}`);
        return null;
      },
    );
    if (size === null) {
      // Said above.
    } else if (!Number.isSafeInteger(size))
      keep.log(`the code graph ${key} was packed to no size it says`);
    else if (size > GRAPH_BYTES)
      keep.log(
        `the code graph ${key} is too large to keep (${size} bytes, more than ${GRAPH_BYTES})`,
      );
    else await keep.keep(key, built);
    await workerRun(pve, w, ["rm", "-f", GRAPH_GZ], ASK_MS).catch((e) =>
      keep.log(`the packed code graph is left in the worker: ${why(e)}`),
    );
  }
  return built;
}

/** Enough of the repo in it to say what it does not show. */
const isWhole = (b: Built) => b.links > 0 && b.unread.length <= b.files * MAX_UNREAD;

/**
 * What makes a graph besides its commit: the augment step the dispatcher sends
 * and the graphify the template holds, as 16 hex digits. Another of either is
 * another key, so a graph of older tools is not served.
 */
async function versionOf(pve: PveClient, w: Worker, tool: string): Promise<string> {
  const manifest = JSON.parse(await workerRun(pve, w, ["cat", MANIFEST_FILE], ASK_MS)) as {
    tools?: Record<string, string>;
  };
  // Each one that makes or serves the graph: graphify, its server, the parser the augment step
  // loads from the template, and the bun that runs it.
  const versions = GRAPH_TOOLS.map((name) => {
    const v = manifest.tools?.[name];
    if (typeof v !== "string" || v === "") throw new Error(`the manifest names no ${name}`);
    return `${name}=${v}`;
  });
  // And how they are called: the build script and how it is packed and placed.
  const made = [...versions, BUILD, PACK, PLACE, tool].join("\n");
  return createHash("sha256").update(made).digest("hex").slice(0, 16);
}

/** The template's tools a graph depends on, as the manifest names them. */
const GRAPH_TOOLS = ["graphify", "graphify-mcp", "oxc-parser", "bun"] as const;

/**
 * Of each symbol, whether an agent in this worker looked up who uses it. Fails
 * when the graph does not answer: then it is not the agent's doing.
 */
export async function citationsIn(
  pve: PveClient,
  w: Worker,
  symbols: readonly CodeSymbol[],
): Promise<Citation[]> {
  if (symbols.length === 0) return [];
  await workerRun(pve, w, ["bash", "-c", ANSWERS], ASK_MS);
  const cited = [...tool("graph"), "cited", LOG, GRAPH, JSON.stringify(symbols)];
  return JSON.parse(await workerRun(pve, w, cited, ASK_MS));
}

/**
 * What an agent has to make up for (decision D15): everything exported at the
 * base commit that the workspace changes, removes or stops exporting, without
 * an agent having looked up who uses it. What the graph does not have could
 * not be looked up, and is for the reviewers.
 */
export async function notLookedUp(pve: PveClient, w: Worker, base: string): Promise<string[]> {
  const tree = await keepTree({ pve, worker: w }, base);
  const compare = [...tool("worker"), "changed", "/workspace", base, tree];
  const { symbols, broken }: Changed = JSON.parse(await workerRun(pve, w, compare, ASK_MS));
  const cited = await citationsIn(pve, w, symbols);
  return [
    ...broken.map((why) => `This is no valid code: ${why}.`),
    ...symbols
      .filter((_, i) => cited[i] !== "asked" && cited[i] !== "unknown")
      .map(
        (s) =>
          `The change touches \`${idOf(s)}\`, and nobody looked up who uses it. Ask \`get_neighbors\` with exactly that as its \`label\`, or with each of the ids that it lists if several have that name, and see to everything that uses it.`,
      ),
  ];
}

/**
 * Who used at the base commit what changed between two trees of /workspace: a
 * line for each symbol. As the agent's user, whose repo git reads for it.
 */
export async function usersOfChange(
  pve: PveClient,
  w: Worker,
  from: string,
  to: string,
): Promise<string> {
  const users = [...tool("worker"), "users", GRAPH, "/workspace", from, to];
  return JSON.parse(await workerRun(pve, w, users, ASK_MS));
}
