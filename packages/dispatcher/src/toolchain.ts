/**
 * The target's toolchain pins, read from its repo at one commit, and the
 * check that a worker's template still matches them (build-spec P2.4,
 * architecture section 4 step 5). The template build reads the same pins the
 * same way, so a template and a run can only disagree because a pin moved.
 */
import { ForgeError } from "./forge";
import type { PveClient } from "./proxmox/api";
import {
  driftProblems,
  isCommit,
  LIVE_MEMORY,
  liveMemoryProblems,
  MANIFEST_FILE,
  parseManifest,
  readImages,
  readPin,
  type TargetConfig,
  type TargetPins,
  type ToolchainWant,
} from "./proxmox/template-plan";
import { type Worker, workerRun } from "./proxmox/workers";

/**
 * Reads one target repo through the forge API, with the bot's token in a
 * header. A ForgeError says whether asking again may help; any other error is
 * about what the files hold.
 */
export interface TargetRepo {
  /** The protected branch's head commit. */
  head(): Promise<string>;
  pins(commit: string): Promise<Omit<TargetPins, "bunSha256">>;
  /** The text of a file as the protected branch has it now. */
  file(path: string): Promise<string>;
}

const SOON = { afterMs: 60_000 };

export function targetRepo(o: {
  api: string;
  token: string;
  target: TargetConfig;
  /** Forgejo's API, or GitHub's: they name a branch's commit and a file's text apart. */
  provider?: "forgejo" | "github";
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): TargetRepo {
  const { target } = o;
  const isGitHub = o.provider === "github";
  const get = async (path: string, isFile = false): Promise<string> => {
    const what = `forge GET ${path}`;
    let res: Response;
    let text: string;
    try {
      res = await (o.fetch ?? fetch)(`${o.api}/repos/${target.forgeRepo}${path}`, {
        headers: {
          Authorization: `token ${o.token}`,
          // GitHub gives a file's own bytes for this media type, not JSON around them.
          ...(isGitHub && isFile ? { Accept: "application/vnd.github.raw+json" } : {}),
        },
        // Not followed, so the token goes nowhere else: a moved repo is said, and stays so.
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      text = await res.text();
    } catch (e) {
      throw new ForgeError(`${what}: no answer: ${(e as Error).message}`, SOON);
    }
    const { ok, status, statusText } = res;
    if (status >= 300 && status < 400)
      throw new ForgeError(
        `${what}: ${status}, sent to ${res.headers.get("location") ?? "nowhere"}: the repo moved, so name where it is now`,
        null,
        status,
      );
    const passes = status === 408 || status === 429 || status >= 500;
    if (!ok) throw new ForgeError(`${what}: ${status} ${statusText}`, passes ? SOON : null, status);
    return text;
  };
  /** A file at a ref: Forgejo's raw route, GitHub's contents route. */
  const raw = (file: string, ref: string) => {
    const path = file.split("/").map(encodeURIComponent).join("/");
    return get(`/${isGitHub ? "contents" : "raw"}/${path}?ref=${encodeURIComponent(ref)}`, true);
  };
  return {
    async head() {
      const branch = await get(`/branches/${encodeURIComponent(target.protectedBranch)}`);
      const { commit: c } = JSON.parse(branch) as { commit?: { id?: string; sha?: string } };
      const commit = (isGitHub ? c?.sha : c?.id) ?? "";
      if (!isCommit(commit))
        throw new Error(
          `forge: branch ${target.protectedBranch} has no full commit id (${JSON.stringify(commit)})`,
        );
      return commit;
    },
    async pins(commit) {
      if (!isCommit(commit)) throw new Error(`${JSON.stringify(commit)} is not a full commit id`);
      const { bun, playwright, images } = target.toolchain;
      return {
        bun: readPin(await raw(bun.file, commit), bun, "bun"),
        playwright: readPin(await raw(playwright.file, commit), playwright, "playwright"),
        images: readImages(await raw(images.file, commit), images),
      };
    },
    file: (path) => raw(path, target.protectedBranch),
  };
}

/**
 * The template does not hold what the run needs, or its manifest is one this
 * code cannot read: rebuild the template, the ticket is not at fault. A guest
 * that did not answer is a plain Error.
 */
export class ToolchainDrift extends Error {}
/** A worker that booted without its swap or with /tmp in memory: a rebuild, whatever the branch pins. */
export class WorkerBootDrift extends ToolchainDrift {}

/**
 * Compares the worker's manifest with what the run needs; throws
 * ToolchainDrift with both versions of everything that differs. Runs before
 * the agent does, so nothing in the VM has had a chance to change the file.
 */
export async function checkToolchain(
  pve: PveClient,
  w: Worker,
  want: ToolchainWant,
): Promise<void> {
  const text = await workerRun(pve, w, ["cat", MANIFEST_FILE], 60_000);
  let manifest: ReturnType<typeof parseManifest>;
  try {
    manifest = parseManifest(text);
  } catch (e) {
    throw new ToolchainDrift(
      `the template on ${w.node} has a manifest this version cannot read; rebuild it: ${(e as Error).message}`,
    );
  }
  // First, and its own: merging the protected branch into a work branch cannot mend it.
  const booted = liveMemoryProblems(await workerRun(pve, w, ["bash", "-c", LIVE_MEMORY], 60_000));
  if (booted.length)
    throw new WorkerBootDrift(
      `the template on ${w.node} gives workers too little room; rebuild it: ${booted.join("; ")}`,
    );
  const problems = driftProblems(manifest, want);
  if (problems.length)
    throw new ToolchainDrift(
      `the template on ${w.node} (built at ${manifest.target.commit}) does not match the target's toolchain; rebuild it: ${problems.join("; ")}`,
    );
}
