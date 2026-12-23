/**
 * What runs of the code graph inside a worker, as one file:
 *
 *   augment <repo> <graph.json> <result>   adds the calls that graphify misses
 *   serve <port> <upstream> <log>          the MCP server that agents ask
 *   cited <log> <graph.json> <symbols>     whether an agent looked each of them up
 *   users <graph.json> <repo> <from> <to>  who uses what changed between two trees
 *   changed <repo> <from> <to>             what was exported and changed between them
 *
 * Each prints its answer as JSON.
 */
import { missingCalls } from "./calls";
import { changedNames, exportsOf, usersOf } from "./changed";
import { type Changed, type CodeSymbol, type Graph, isConfig, isScript } from "./graph";
import { citations, startProxy } from "./proxy";

function git(repo: string, ...args: string[]): string {
  // An agent can have git show something else in an object's place (`git replace`).
  const r = Bun.spawnSync(["git", "--no-replace-objects", "-C", repo, ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}
const names = (z: string) => z.split("\0").filter(Boolean);
const readGraph = (path: string): Promise<Graph> => Bun.file(path).json();

async function augment(repo: string, from: string, to: string) {
  const files = new Map<string, string>();
  for (const path of names(git(repo, "ls-files", "-z"))) {
    if (!isScript(path) && !isConfig(path)) continue;
    const file = Bun.file(`${repo}/${path}`);
    // A link to a folder, or to nothing.
    if (await file.exists()) files.set(path, await file.text());
  }
  const graph = await readGraph(from);
  const { links, unread } = missingCalls(graph, files);
  const all = graph.links.concat(links);
  await Bun.write(to, JSON.stringify({ ...graph, links: all }));
  return {
    ...{ files: files.size, nodes: graph.nodes.length, links: all.length },
    ...{ added: links.length, unread },
  };
}

/** It goes into a task, which has other things to say too. */
const MAX_CHARS = 20_000;

/** The scripts that were there and are gone or different, with both texts. What is new has no users in the graph. */
function changedScripts(repo: string, from: string, to: string) {
  const show = (tree: string, path: string) => git(repo, "show", `${tree}:${path}`);
  const changed = (filter: string) =>
    names(
      git(repo, "diff", "--name-only", "-z", "--no-renames", `--diff-filter=${filter}`, from, to),
    ).filter(isScript);
  return [
    ...changed("M").map((path) => ({ path, before: show(from, path), after: show(to, path) })),
    // With what became a link in its place.
    ...changed("DT").map((path) => ({ path, before: show(from, path), after: null })),
  ];
}

async function users(graph: string, repo: string, from: string, to: string): Promise<string> {
  const symbols: CodeSymbol[] = [];
  const lines: string[] = [];
  for (const { path, before, after } of changedScripts(repo, from, to)) {
    try {
      for (const name of changedNames(path, before, after)) symbols.push({ path, name });
    } catch (e) {
      lines.push(`what is in \`${path}\` could not be compared: ${(e as Error).message}`);
    }
  }
  if (symbols.length > 0) lines.push(...usersOf(await readGraph(graph), symbols));
  let text = "";
  for (const [i, line] of lines.entries()) {
    if (text.length + line.length > MAX_CHARS) return `${text}- and ${lines.length - i} more\n`;
    text += `- ${line}\n`;
  }
  return text;
}

/** `broken`: what is no valid code any more, so that nobody can say what changed in it. */
function changed(repo: string, from: string, to: string): Changed {
  const symbols: CodeSymbol[] = [];
  const broken: string[] = [];
  for (const { path, before, after } of changedScripts(repo, from, to)) {
    let isExported: (name: string) => boolean;
    try {
      isExported = exportsOf(path, before);
    } catch {
      // It was none before either, such as a test's own data: no doing of the
      // agent's. `users` tells the reviewers that it could not be compared.
      continue;
    }
    try {
      const all = changedNames(path, before, after).filter(isExported);
      symbols.push(...all.map((name) => ({ path, name })));
    } catch (e) {
      broken.push((e as Error).message);
    }
  }
  return { symbols, broken };
}

export async function main([what, ...args]: string[]): Promise<unknown> {
  const [a = "", b = "", c = "", d = ""] = args;
  switch (what) {
    case "augment":
      return augment(a, b, c);
    case "serve":
      startProxy({ port: Number(a), upstream: b, log: c });
      return undefined;
    case "cited":
      return citations(a, await readGraph(b), JSON.parse(c));
    case "users":
      return users(a, b, c, d);
    case "changed":
      return changed(a, b, c);
    default:
      throw new Error(`there is no command ${what}`);
  }
}

if (import.meta.main) {
  const answer = await main(process.argv.slice(2));
  if (answer !== undefined) console.log(JSON.stringify(answer));
}
