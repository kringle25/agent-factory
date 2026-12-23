/**
 * What a worker's network lets through, measured from inside one and compared
 * with the config (architecture section 15). The rules say what is meant to be
 * closed; this says what is. An address counts as closed only when nothing at
 * all comes back from it and the dispatcher does get an answer there: of one
 * that is down, silence would prove nothing.
 */
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import type { PveClient } from "./api";
import type { WorkerNetwork } from "./network-plan";
import { type Worker, workerRun } from "./workers";

const MIN = 60_000;

/**
 * Opens a connection to each argument, `<address>:<port>`, all at once, and
 * prints a line for each: open, silent, refused, or not asked with curl's exit
 * code. A refusal is an answer as well: the network let the question through.
 */
export const GUEST_REACH = [
  "for at; do (",
  `  took=$(curl -s -o /dev/null --connect-timeout 5 --max-time 6 -w '%{time_connect}' "telnet://$at" </dev/null)`,
  "  code=$?",
  `  case "$took $code" in`,
  `    "0.000000 28") how=silent ;;`,
  `    "0.000000 7") how="refused" ;;`,
  `    "0.000000 "* | " "*) how="not asked ($code)" ;;`,
  `    *) how=open ;;`,
  "  esac",
  `  echo "$at $how"`,
  ") & done",
  "wait",
].join("\n");

const LISTEN_PORT = 7777;

/** Has the worker listen on LISTEN_PORT until it ends, and prints its address. */
export const GUEST_LISTEN = [
  "set -eu",
  `systemd-run --quiet --unit=af-proof-listen node -e 'require("net").createServer((s) => s.end()).listen(${LISTEN_PORT})'`,
  `for _ in $(seq 40); do ss -ltn | grep -q ":${LISTEN_PORT} " && break; sleep 0.25; done`,
  "ip -4 route get 1.1.1.1 | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p'",
].join("\n");

/** Whether something at this address takes a connection from here. */
export const takesConnection = (host: string, port: number): Promise<boolean> =>
  new Promise((done) => {
    const socket = connect({ host, port, timeout: 5000 });
    const end = (is: boolean) => {
      socket.destroy();
      done(is);
    };
    socket.on("connect", () => end(true));
    socket.on("timeout", () => end(false));
    socket.on("error", () => end(false));
  });

/** What the dispatcher itself sees of the network. */
export interface Outlook {
  answers: (host: string, port: number) => Promise<boolean>;
  /** The IPv4 address of a name. */
  address: (name: string) => Promise<string>;
}
const OUTLOOK: Outlook = {
  answers: takesConnection,
  address: async (name) => (await lookup(name, { family: 4 })).address,
};

/** Asks the worker, and returns what it says of an address; unknown for whatever else it printed. */
async function ask(pve: PveClient, w: Worker, at: string[]) {
  const out = await workerRun(pve, w, ["sh", "-c", GUEST_REACH, "sh", ...at], MIN);
  const said = new Set(out.trim().split("\n"));
  return (of: string) =>
    (["open", "refused", "silent"] as const).find((how) => said.has(`${of} ${how}`)) ?? "unknown";
}

/** Every difference between what this worker reaches and what the config says it does. */
export async function reachProblems(
  pve: PveClient,
  w: Worker,
  net: WorkerNetwork,
  { answers, address }: Outlook = OUTLOOK,
): Promise<string[]> {
  const open = net.allowlist
    .filter((e) => e.proto === "tcp")
    .flatMap((e) => e.dest.map((ip) => ({ name: e.name, at: `${ip}:${e.port}` })));
  // Looked up each time: the provider may give the home another address.
  const dest = await address(net.proof.home).catch((e: Error) => e.message);
  const home = { name: "the home's public address", dest, port: 443 };
  const closed = [...net.proof.closed, home].map((e) => ({ ...e, at: `${e.dest}:${e.port}` }));
  const alive = await Promise.all(closed.map((e) => answers(e.dest, e.port)));
  const how = await ask(pve, w, [...new Set([...open, ...closed].map((e) => e.at))]);
  return [
    // Blocked by itself, or the name led to an address on the home network.
    ...(net.blockedRanges.includes(`${dest}/32`)
      ? []
      : [`${net.proof.home} is ${dest} now, which workers.network.blocked_ranges does not name`]),
    ...[...open, ...closed]
      .filter((e) => how(e.at) === "unknown")
      .map((e) => `${w.node}: nothing shows whether a worker reaches ${e.name}, ${e.at}`),
    // The loop may be off, and nothing listens there then: refused is let through.
    ...open
      .filter((e) => how(e.at) === "silent")
      .map((e) => `${w.node}: a worker does not reach ${e.name}, ${e.at}`),
    ...closed
      .filter((e) => how(e.at) === "open" || how(e.at) === "refused")
      .map((e) => `${w.node}: a worker reaches ${e.name}, ${e.at}, which is closed: ${how(e.at)}`),
    ...closed
      .filter((_, i) => !alive[i])
      .map(
        (e) =>
          `${e.name}, ${e.at}, does not answer the dispatcher either, so nothing shows that it is closed to workers`,
      ),
  ];
}

/**
 * Whether one worker gets through to another on the same node. Two rules stand
 * in its way, the drop in its group and the other VM's own policy, and this
 * says only whether one of them holds.
 */
export async function workersReachEachOther(
  pve: PveClient,
  from: Worker,
  to: Worker,
): Promise<string[]> {
  const address = (await workerRun(pve, to, ["sh", "-c", GUEST_LISTEN], MIN)).trim();
  const at = `${address}:${LISTEN_PORT}`;
  if ((await ask(pve, to, [at]))(at) !== "open")
    return [`${to.node}: a worker does not reach itself on ${at}, so nothing shows what others do`];
  const how = (await ask(pve, from, [at]))(at);
  return how === "silent" ? [] : [`${to.node}: a worker may reach another one, ${at}: ${how}`];
}
