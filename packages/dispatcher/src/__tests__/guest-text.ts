/** Text to and from a guest, as Proxmox passes it on: for whatever plays it in a test. */

import { DECODE_ARGS } from "../proxmox/api";
import { KILLABLE } from "../proxmox/workers";

/** What a file has after the call that writes it. Left to encode it, Proxmox takes Latin-1 only. */
export function written({ content, encode }: Record<string, unknown> = {}): string {
  const text = String(content);
  if (encode === 0) return Buffer.from(text, "base64").toString("utf8");
  if (/[^\0-\xff]/.test(text)) throw new Error("Wide character in subroutine entry");
  return Buffer.from(text, "latin1").toString("utf8");
}

/** What a command printed, in the cluster's answer: a character for each byte. */
export const answered = (printed = ""): string => Buffer.from(printed).toString("latin1");

/**
 * A command line as the guest agent gets it. Proxmox cannot pass a character
 * past Latin-1 on to the agent, and the call hangs until it times out
 * (measured 2026-12-14 on pve2 with "語").
 */
export function sent(command: string[]): string[] {
  if (command.some((a) => /[^\0-\xff]/.test(a)))
    throw new Error("VM qga command 'guest-exec' failed - got timeout");
  return command;
}

/**
 * What a guest's shell runs, for a fake that reads a command rather than
 * running it. As strict as the shell: an argument it would refuse throws.
 */
export function decoded(command: string[]): string[] {
  return withoutKillable(decodedAll(command));
}

/** A command workerRun gave the kernel's ordinary OOM score: the fakes play what it runs. */
const withoutKillable = (c: string[]): string[] =>
  KILLABLE.every((a, i) => c[i] === a) ? c.slice(KILLABLE.length) : c;

function decodedAll(command: string[]): string[] {
  if (command[2] !== DECODE_ARGS) return command;
  if (command[0] !== "sh" || command[1] !== "-c" || command[3] !== "sh")
    throw new Error(`not how the decoding shell is started: ${command.slice(0, 4)}`);
  return command.slice(4).map((a, i) => {
    const b = a.slice(1);
    if (!/^x[A-Za-z0-9+/]*={0,2}$/.test(a) || b.length % 4 !== 0)
      throw new Error(`af-decode: argument ${i + 1} does not decode`);
    return Buffer.from(b, "base64").toString("utf8");
  });
}
