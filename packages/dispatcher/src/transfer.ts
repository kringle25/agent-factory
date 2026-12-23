/**
 * Files between the dispatcher and a worker that are too large for the guest
 * agent (architecture section 4, steps 6 and 12). The worker asks, over HTTPS,
 * with a token for that one file of its run.
 */
import { CommandFailed, type PveClient } from "./proxmox/api";
import {
  DISPATCHER_CURL,
  DISPATCHER_URL_FILE,
  type Worker,
  workerRun,
  workerWrite,
} from "./proxmox/workers";
import { saying } from "./say";
import { DOWNLOADS, type Download, SOURCE, type UploadKind, type UploadTokens } from "./upload";

const MIN = 60_000;
/** In memory, and root's: the agent could not use it, and a token never goes on a command line. */
const AUTH_FILE = "/run/agent-factory-transfer";
const MAX_S = 20 * 60;
/** Arguments: the path on the dispatcher, curl's option for the direction, and the file. */
const CURL = `set -euo pipefail
trap 'rm -f ${AUTH_FILE}' EXIT
${DISPATCHER_CURL} --fail --max-time ${MAX_S} -H @${AUTH_FILE} -o "$4" "$2" "$3" "$(cat ${DISPATCHER_URL_FILE})$1"`;

export interface TransferOptions {
  pve: PveClient;
  worker: Worker;
  run: string;
  tokens: Pick<UploadTokens, "mint">;
  tokenMinutes: number;
}

/** A token is spent by the first request that shows it, so each try has its own. */
async function transfer(
  o: TransferOptions,
  kind: UploadKind | Download,
  how: [option: string, value: string, output: string],
): Promise<void> {
  const failed: string[] = [];
  for (;;) {
    const token = o.tokens.mint(o.run, kind, o.tokenMinutes * MIN);
    // It has to be closed to others before the token is in it.
    const make = ["install", "-m", "600", "/dev/null", AUTH_FILE];
    await workerRun(o.pve, o.worker, make, MIN);
    await workerWrite(o.pve, o.worker, AUTH_FILE, `Authorization: Bearer ${token}\n`);
    const command = ["bash", "-c", CURL, "-", `/runs/${o.run}/${kind}`, ...how];
    try {
      await workerRun(o.pve, o.worker, command, MAX_S * 1000 + MIN);
      return;
    } catch (e) {
      const why = e instanceof CommandFailed ? e.why : (e as Error).message;
      const isDown = (DOWNLOADS as readonly string[]).includes(kind);
      const stored = !isDown && /error: 409\b/.test(why);
      // The first try did arrive, and only the answer to it did not.
      if (stored && failed.length > 0) return;
      failed.push(why);
      const what = `the worker could not ${isDown ? "fetch" : "hand over"} its ${kind}`;
      // Its class kept: a guest agent that lost the upload is the guest's fault, not the work's.
      if (stored || failed.length === 2 || !(e instanceof CommandFailed))
        throw saying(e, `${what}: ${failed.join("\nThen: ")}`);
    }
  }
}

/** Has the worker fetch what the dispatcher put there for its run. */
export const fetchSource = (o: TransferOptions, to: string): Promise<void> =>
  fetchFile(o, SOURCE, to);

/** Has the worker fetch a file of a kind the dispatcher put there for its run. */
export const fetchFile = (o: TransferOptions, kind: Download, to: string): Promise<void> =>
  transfer(o, kind, ["-X", "GET", to]);

/** Has the worker hand a file over. The first that arrives whole stays. */
export const handOver = (o: TransferOptions, kind: UploadKind, file: string): Promise<void> =>
  transfer(o, kind, ["-T", file, "/dev/null"]);
