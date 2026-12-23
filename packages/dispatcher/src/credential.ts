/**
 * Gives a worker the credential its agent runs with (architecture section 6).
 * It is written through the guest agent into memory, so it is in no VM config,
 * in no command line and on no disk, and it dies with the VM.
 *
 * In the VM it is the agent's to read: what the agent runs can read it too.
 */
import { dirname } from "node:path/posix";
import type { PveClient } from "./proxmox/api";
import { type Worker, workerRun, workerWrite } from "./proxmox/workers";
import { keepSecret } from "./secrets";

export interface Credential {
  /** The environment variable that the agent's CLI reads it from. */
  name: string;
  value: string;
}

/** One line, `NAME='value'`, for a shell to read. */
export const CREDENTIAL_FILE = "/run/agent-factory/credential.env";
/** The same for a reviewer that has another profile than the run. */
export const REVIEWER_FILE = "/run/agent-factory-reviewer/credential.env";
/** Root's alone until the file in it is the worker's: the guest agent writes it readable for all. */
const MAKE = `set -euo pipefail
mkdir -m 0700 "$1"
[ "$(stat -f -c %T "$1")" = tmpfs ] || { echo "$1 is not in memory" >&2; exit 1; }`;
const GIVE = `set -euo pipefail
chmod 0400 "$2"
chown worker:worker "$2"
chmod 0711 "$1"`;
const RUN_MS = 60_000;

/** Keeps the credential out of every text from now on; throws when a worker could not use it. */
export function checkCredential(c: Credential): Credential {
  keepSecret(c.value);
  if (!/^[A-Z][A-Z0-9_]*$/.test(c.name)) throw new Error(`${c.name} names no environment variable`);
  if (!/^[\x21-\x26\x28-\x7e]+$/.test(c.value))
    throw new Error(`${c.name} holds a space, a quote or a character that is not ASCII`);
  return c;
}

export async function giveCredential(
  pve: PveClient,
  w: Worker,
  c: Credential,
  file = CREDENTIAL_FILE,
): Promise<void> {
  checkCredential(c);
  await workerRun(pve, w, ["bash", "-c", MAKE, "-", dirname(file)], RUN_MS);
  await workerWrite(pve, w, file, `${c.name}='${c.value}'\n`);
  await workerRun(pve, w, ["bash", "-c", GIVE, "-", dirname(file), file], RUN_MS);
}

/** Takes a reviewer's out of the VM again, which goes on without it. */
export async function takeReviewers(pve: PveClient, w: Worker): Promise<void> {
  await workerRun(pve, w, ["rm", "-rf", "--", dirname(REVIEWER_FILE)], RUN_MS);
}
