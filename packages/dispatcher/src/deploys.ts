/**
 * How this host keeps itself at the newest green commit of main
 * (docs/runbooks/dispatcher-host.md, "Deploy").
 *
 * `infra/dispatcher/deploy-self.ts` looks every few minutes and leaves a file
 * here with what it found. The dispatcher answers `GET /release` from it: 200
 * while the host has what it should have. Whoever watches needs no secret for
 * that, and gets none: only commits, times and tickets.
 */
import { rename } from "node:fs/promises";
import { cleanJson } from "./secrets";

export interface DeployConfig {
  /** `https://forge.example/owner/name` */
  repo: string;
  branch: string;
  /** The check of the forge that a commit has to have passed. */
  check: string;
  tokenFile: string;
  /** Root's own folder: the mirror, what was last found, what was deployed. */
  dir: string;
}

const PATH = /^\/[\w./-]+$/;

/** Reads `dispatcher.deploy` from config/factory.yaml; throws naming the bad key. */
export function parseDeployConfig(raw: unknown): DeployConfig {
  const d = (raw ?? {}) as Record<string, unknown>;
  const text = (key: string, form: RegExp): string => {
    const value = d[key];
    if (typeof value !== "string" || !form.test(value))
      throw new Error(`dispatcher.deploy.${key} is missing or not usable`);
    return value;
  };
  return {
    repo: text("repo", /^https?:\/\/[^@\s/]+\/[\w.-]+\/[\w.-]+$/),
    branch: text("branch", /^[\w./-]+$/),
    check: text("check", /\S/),
    tokenFile: text("token_file", PATH),
    dir: text("dir", PATH),
  };
}

/** What the last look found. */
export interface DeployState {
  at: string;
  /** The commit it is about; null when there is nothing newer than the live one. */
  commit: string | null;
  /** What it waits for; it goes on by itself. */
  waiting: string | null;
  /** Since when it waits for that. */
  since: string | null;
  /** What keeps it from going on until somebody does something. */
  problem: string | null;
}

/** How a release went. setup.sh writes one line for each end, deploy-self.ts for each begin. */
export interface DeployRecord {
  at: string;
  release: string;
  /** The one that was live before. */
  was: string;
  result:
    | "began"
    /** Somebody else's setup was running, so this one was not tried. */
    | "busy"
    | "live"
    | "live_with_error"
    | "taken_back"
    | "between"
    | "refused";
}

export const stateFile = (dir: string) => `${dir}/now.json`;
export const recordFile = (dir: string) => `${dir}/deploys.jsonl`;

/** In one step, so that nobody reads half of it. */
export async function keepState(dir: string, is: DeployState): Promise<void> {
  const file = stateFile(dir);
  await Bun.write(`${file}.new`, `${cleanJson(is, 2)}\n`);
  await rename(`${file}.new`, file);
}

/** Throws on a broken line. Bun.JSONL.parse ends there and says nothing, so what came after is lost. */
export async function readRecords(dir: string): Promise<DeployRecord[]> {
  const file = Bun.file(recordFile(dir));
  if (!(await file.exists())) return [];
  const lines = (await file.text()).split("\n");
  return lines.flatMap((line, i) => {
    if (!line) return [];
    try {
      return [JSON.parse(line) as DeployRecord];
    } catch {
      throw new Error(`line ${i + 1} of ${file.name} cannot be read`);
    }
  });
}

/** The commit that a release was made from, as much of it as its name has. */
export const commitOf = (release: string): string => /-([0-9a-f]{12})$/.exec(release)?.[1] ?? "";

/** It looks every two minutes, and one deployment may take half an hour. */
const SILENT_MS = 45 * 60_000;

/** The answer to `GET /release` from the release that is live. */
export async function releaseAnswer(
  dir: string,
  release: string,
  now = Date.now(),
): Promise<Response> {
  const file = Bun.file(stateFile(dir));
  const is = (await file.exists()) ? ((await file.json()) as DeployState) : null;
  let problem = is ? is.problem : "nothing has looked for a newer commit yet";
  // Also when its time cannot be read.
  if (is && !(now - Date.parse(is.at) <= SILENT_MS))
    problem = `nothing has looked for a newer commit since ${is.at}`;
  return Response.json(
    { release, problem, waiting: is?.waiting ?? null, commit: is?.commit ?? null },
    { status: problem ? 503 : 200 },
  );
}
