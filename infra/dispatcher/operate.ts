#!/usr/bin/env bun
/**
 * Asks the running dispatcher, from the operator's machine (runbook
 * docs/runbooks/pause-and-resume.md):
 *
 *   bun run dispatcher:status
 *   bun run dispatcher:pause <why>
 *   bun run dispatcher:resume [credential profile | red-main | class <name>]
 *
 * As root over SSH to the node. The endpoint answers only on the dispatcher's
 * own host, and its token stays there: it is read by the command that uses it.
 */
import { parseOperatorConfig } from "../../packages/dispatcher/src/operator";
import { RED_MAIN } from "../../packages/dispatcher/src/store";
import { dieBriefly, readConfig, run } from "../cli";
import { ssh } from "../proxmox/ssh";

const USAGE =
  "usage: operate.ts status | pause <why> | resume [credential profile | red-main | class <name>]";
/** curl reads the token from a pipe, so that it is in no process list. */
export const CALL = `curl -sS --fail-with-body -m 30 -X "$2" -K <(printf 'header = "Authorization: Bearer %s"\\n' "$(cat "$1")") --data-binary @- "$3"`;

/** What to send for these words; null when they are no use of it. */
export function bodyOf(what: string | undefined, text: string): string | null {
  if (what === "pause") return text ? JSON.stringify({ reason: text }) : null;
  if (what === "resume" && text === RED_MAIN) return JSON.stringify({ pause: RED_MAIN });
  const name = /^class (\S+)$/.exec(text)?.[1];
  if (what === "resume" && name) return JSON.stringify({ class: name });
  if (what === "resume") return text ? JSON.stringify({ profile: text }) : "";
  return what === "status" && !text ? "" : null;
}

export async function main([what, ...words]: string[]): Promise<number> {
  const body = bodyOf(what, words.join(" ").trim());
  if (body === null) {
    console.error(USAGE);
    return 2;
  }
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { node: string; ctid: number; operator: unknown };
  };
  const { port, tokenFile } = parseOperatorConfig(dispatcher.operator);
  const url = `http://127.0.0.1:${port}/${what}`;
  const method = what === "status" ? "GET" : "POST";
  const r = await ssh(
    dispatcher.node,
    ["pct", "exec", `${dispatcher.ctid}`, "--", "bash", "-c", CALL, "-", tokenFile, method, url],
    body,
  );
  process.stderr.write(r.err);
  console.log(r.out.trim());
  return r.code;
}

if (import.meta.main) run(main, dieBriefly);
