// The forge's copy of the tools a template build downloads (Bun, uv), so a
// build does not depend on GitHub's release downloads, which have failed host
// setup and builds (the operator approved the mirror and its token, 2026-12-19). Each
// file is checked against its pinned sha256 wherever it comes from; GitHub is
// the fallback, never trusted more than the forge.

import { type BuildParams, pastBunFile } from "./template-plan";

/** One file of a pinned tool: where the forge keeps it and where GitHub does. */
export interface ToolFile {
  name: string;
  version: string;
  file: string;
  sha256: string;
  github: string;
}

/**
 * The forge's generic package registry of the target's owner, from its clone URL; null for a
 * target on GitHub, which keeps no such registry, so its tools come from their releases there.
 */
export function mirrorBase(params: Pick<BuildParams, "target">): string | null {
  const { origin, hostname } = new URL(params.target.cloneUrl);
  if (hostname === "github.com") return null;
  const owner = params.target.forgeRepo.split("/")[0];
  return `${origin}/api/packages/${owner}/generic`;
}

export const mirrorUrl = (base: string, f: ToolFile): string =>
  `${base}/${f.name}/${f.version}/${f.file}`;

/**
 * What the forge is stocked with before a build: the files it downloads, the buns of the past
 * among them (all but today's, which toolFiles has).
 */
export function mirrorFiles(params: Pick<BuildParams, "pins" | "tools" | "pastBuns">): ToolFile[] {
  const past = (params.pastBuns ?? [])
    .filter((b) => b.version !== params.pins.bun)
    .map((b) => pastBunFile(b.version, b.sha256));
  return [...toolFiles(params), ...past];
}

/** The files a template build downloads, at the versions it pins. */
export function toolFiles(
  params: Pick<BuildParams, "pins" | "tools">,
): [bun: ToolFile, uv: ToolFile] {
  const { pins, tools } = params;
  return [
    {
      name: "bun",
      version: pins.bun,
      file: "bun-linux-x64.zip",
      sha256: pins.bunSha256,
      github: `https://github.com/oven-sh/bun/releases/download/bun-v${pins.bun}/bun-linux-x64.zip`,
    },
    {
      name: "uv",
      version: tools.uv.version,
      file: "uv-x86_64-unknown-linux-gnu.tar.gz",
      sha256: tools.uv.sha256,
      github: `https://github.com/astral-sh/uv/releases/download/${tools.uv.version}/uv-x86_64-unknown-linux-gnu.tar.gz`,
    },
  ];
}

const sha256 = (bytes: ArrayBuffer): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** How long one request may take, the Bun zip of tens of MB included: then it is a problem, not a hang. */
const MOVE_MS = 5 * 60_000;

/** What the forge said, in words that point at the cause. */
function forgeRefused(status: number, what: string): string {
  if (status === 401 || status === 403)
    return `the forge refused the package token (${status}) for ${what}: forge-packages.token is revoked, expired or lacks write:package`;
  return `the forge answered ${status} for ${what}`;
}

/**
 * Puts each file the forge lacks there, from GitHub, once its sha256 matches the
 * pin, and reads it back. Each file on its own, so one that fails leaves the
 * others stocked. A forge copy with another hash is a problem: Forgejo keeps a
 * stored file (a second PUT answers 409), so it stays until that version is
 * deleted on the forge, and builds take the file from GitHub meanwhile.
 * `said` is what it did, `problems` what a person has to look at.
 */
export async function stockMirror(
  base: string,
  token: string,
  files: ToolFile[],
  get: typeof fetch = fetch,
): Promise<{ said: string[]; problems: string[] }> {
  const auth = { Authorization: `token ${token}` };
  const said: string[] = [];
  const problems: string[] = [];
  const ask = (url: string, ms: number, init: RequestInit = {}) =>
    get(url, { ...init, signal: AbortSignal.timeout(ms) });
  for (const f of files) {
    const what = `${f.name} ${f.version} ${f.file}`;
    try {
      const url = mirrorUrl(base, f);
      const held = await ask(url, MOVE_MS, { headers: auth });
      if (held.ok) {
        const got = sha256(await held.arrayBuffer());
        if (got !== f.sha256)
          throw new Error(
            `the forge's ${what} has sha256 ${got}, not the pinned ${f.sha256}: delete package ${f.name} ${f.version} on the forge, and the next build stores the right one`,
          );
        said.push(`${f.name} ${f.version}: on the forge`);
        continue;
      }
      await held.body?.cancel();
      if (held.status !== 404) throw new Error(forgeRefused(held.status, what));
      const down = await ask(f.github, MOVE_MS);
      if (!down.ok) throw new Error(`GitHub answered ${down.status} for ${f.github}`);
      const bytes = await down.arrayBuffer();
      const got = sha256(bytes);
      if (got !== f.sha256)
        throw new Error(`${f.github} has sha256 ${got}, not the pinned ${f.sha256}`);
      const put = await ask(url, MOVE_MS, { method: "PUT", headers: auth, body: bytes });
      await put.body?.cancel();
      if (!put.ok && put.status !== 409)
        throw new Error(`storing it: ${forgeRefused(put.status, what)}`);
      const back = await ask(url, MOVE_MS, { headers: auth });
      if (!back.ok || sha256(await back.arrayBuffer()) !== f.sha256)
        throw new Error(`the forge's ${what} does not read back as stored`);
      said.push(`${f.name} ${f.version}: put on the forge`);
    } catch (e) {
      problems.push(`${what}: ${(e as Error).message}`);
    }
  }
  return { said, problems };
}

/**
 * What a node's build VM said of where each tool came from (`bun forge`,
 * `uv github: <why>`), as problems: with a token, every GitHub download means the
 * copy failed somewhere, and a tool it says nothing of is not known to be from
 * the copy. Without a token, that is already told once.
 */
export function sourceProblems(
  node: string,
  lines: string[],
  withToken: boolean,
  tools: string[],
): string[] {
  if (!withToken) return [];
  const told = lines
    .filter((l) => / github: /.test(l))
    .map((l) => `${node}: ${l.replace(" github: ", " came from GitHub: ")}`);
  const said = new Set(lines.map((l) => l.split(" ")[0]));
  const silent = tools
    .filter((t) => !said.has(t))
    .map((t) => `${node}: the build said nothing of where ${t} came from`);
  return [...told, ...silent];
}

/**
 * Where each writer says what is wrong with the copy, one JSON file each:
 * `{ "at": <ms>, "problems": [...] }`. The template build writes one for its
 * stocking and one per node it built, so building one node leaves the others'
 * standing; the host's setup.sh writes HOST_STATUS (in its own folder, where it
 * can write before the dispatcher's account exists). The alerts read them all, so
 * a broken copy is told, not left to a journal no one reads while every build
 * quietly takes the tools from GitHub. AF_TOOL_MIRROR_DIR moves the build's.
 */
const mirrorStatusDir = (): string =>
  process.env.AF_TOOL_MIRROR_DIR ?? "/var/lib/agent-factory/tool-mirror";
const HOST_STATUS = "/var/lib/agent-factory-deploy/tool-mirror.json";
/** Two weekly rebuilds: a file older than that has stopped being written, which is a problem too. */
const MAX_AGE_MS = 15 * 24 * 3_600_000;

export async function writeMirrorStatus(
  name: string,
  problems: string[],
  dir = mirrorStatusDir(),
  now = Date.now,
): Promise<void> {
  await Bun.$`mkdir -p ${dir}`.quiet();
  const file = `${dir}/${name}.json`;
  await Bun.write(`${file}.tmp`, `${JSON.stringify({ at: now(), problems })}\n`);
  await Bun.$`mv ${`${file}.tmp`} ${file}`.quiet();
}

const isDir = (p: string) =>
  Bun.file(p)
    .stat()
    .then(
      (s) => s.isDirectory(),
      () => false,
    );

/**
 * Every problem any writer left, named by the writer. A file that cannot be read
 * is one too, and so is one not written for MAX_AGE_MS: its writer has stopped,
 * and what it last said may no longer be so.
 */
export async function mirrorProblems(
  dir = mirrorStatusDir(),
  host = HOST_STATUS,
  now = Date.now,
): Promise<string[]> {
  const files: [string, string][] = [];
  // A writer that has not run yet has nothing to tell.
  if (await isDir(dir))
    for (const n of [...new Bun.Glob("*.json").scanSync(dir)].sort())
      files.push([n.replace(/\.json$/, ""), `${dir}/${n}`]);
  if (await Bun.file(host).exists()) files.push(["host", host]);
  const out: string[] = [];
  for (const [writer, path] of files) {
    try {
      const s = JSON.parse(await Bun.file(path).text()) as { at?: unknown; problems?: unknown };
      if (!Array.isArray(s.problems)) throw new Error("it has no list of problems");
      for (const p of s.problems) out.push(`${writer}: ${String(p)}`);
      if (typeof s.at !== "number") throw new Error("it does not say when it was written");
      const days = Math.floor((now() - s.at) / 86_400_000);
      if (now() - s.at > MAX_AGE_MS)
        out.push(
          `${writer}: its status was last written ${days} days ago, so it may no longer be so`,
        );
    } catch (e) {
      out.push(`${writer}: its status file cannot be read (${(e as Error).message})`);
    }
  }
  return out;
}
