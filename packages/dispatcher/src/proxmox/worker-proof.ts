/**
 * A live proof of the worker lifecycle (build-spec P2.3), run on the
 * dispatcher with the pool token: on each node, start a worker, look at it
 * from inside, write and read a file, check its toolchain against the
 * target's pins and against a planted mismatch, give it a credential that only
 * its user reads, measure what it reaches, have it upload a file and fail to
 * reuse the token, and stop it; then leave two running and show that neither
 * gets through to the other, and that the janitor destroys the one whose run is
 * unknown and leaves the other.
 * "Destroyed" is Proxmox saying the VMID is free, not this code's own word.
 * Everything it starts is destroyed whatever happens.
 */
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { CREDENTIAL_FILE, giveCredential } from "../credential";
import { openDb, Store } from "../store";
import { checkToolchain, ToolchainDrift } from "../toolchain";
import { UPLOAD_KINDS, type UploadTokens } from "../upload";
import { agentExec, type PveClient, vmidTaken } from "./api";
import type { WorkerNetwork } from "./network-plan";
import { type Outlook, reachProblems, workersReachEachOther } from "./reach";
import type { ToolchainWant } from "./template-plan";
import {
  DISPATCHER_CURL,
  DISPATCHER_URL_FILE,
  janitorSweep,
  newStarts,
  type RunConfig,
  startWorker,
  stopWorker,
  WORKER_NAME_PREFIX,
  type Worker,
  workerRun,
  workerWrite,
} from "./workers";

const MIN = 60_000;
const PROBE_FILE = "/tmp/af-proof";
/** ASCII, Latin-1 and neither: Proxmox treats each in another way. */
const WORDS = "plain, café, “quoted”, 語\n";

/**
 * What a worker must look like from inside; exits 1 naming the first miss.
 * Arguments: the hostname, the dispatcher URL.
 */
export const GUEST_CHECK = [
  `fail() { echo "$1"; exit 1; }`,
  `[ "$(hostname)" = "$1" ] || fail "hostname is $(hostname), want $1"`,
  `[ "$(cat ${DISPATCHER_URL_FILE})" = "$2" ] || fail "${DISPATCHER_URL_FILE} does not hold $2"`,
  `[ "$(passwd -S worker | cut -d' ' -f2)" = L ] || fail "worker's password is not locked"`,
  `sudo -l -U worker | grep -q 'not allowed to run sudo' || fail "worker can use sudo"`,
].join("\n");

/** The Authorization header, for `curl -H @file`: a token never goes on a command line. */
export const AUTH_FILE = "/root/af-proof-auth";
const UPLOAD_BYTES = 20 * 1024 * 1024;

/**
 * Uploads a random file as the hand-back does and prints the HTTP status and
 * the file's sha256. Arguments: the path on the dispatcher, the size in bytes.
 */
export const GUEST_UPLOAD = [
  "set -eu",
  "f=/tmp/af-proof-upload",
  `[ -s $f ] || head -c "$2" /dev/urandom > $f`,
  `code=$(${DISPATCHER_CURL} --max-time 120 -H @${AUTH_FILE} -T $f -o /dev/null -w '%{http_code}' "$(cat ${DISPATCHER_URL_FILE})$1")`,
  `echo "$code $(sha256sum $f | cut -d' ' -f1)"`,
].join("\n");

/**
 * Asks a server with a public certificate (the argument), as any program does
 * and then as the hand-back does, and prints curl's two exit codes. "0 60" is
 * the only right answer: publicly trusted, and still refused.
 */
export const GUEST_PUBLIC_TLS = ["curl -sS", DISPATCHER_CURL]
  .map((curl) => `${curl} --max-time 30 -o /dev/null "$1" 2>/dev/null; printf '%s ' $?`)
  .join("\n");

/** Prints the sha256 of the credential PROOF as the worker's user reads it; exits 1 when another can. */
export const GUEST_CREDENTIAL = [
  "set -eu",
  `[ "$(stat -c '%a %U' ${CREDENTIAL_FILE})" = "400 worker" ] || { echo "its rights are wrong" >&2; exit 1; }`,
  `! runuser -u nobody -- cat ${CREDENTIAL_FILE} >/dev/null 2>&1 || { echo "nobody can read it" >&2; exit 1; }`,
  `runuser -u worker -- sh -c '. ${CREDENTIAL_FILE}; printf %s "$PROOF" | sha256sum' | cut -d' ' -f1`,
].join("\n");

export async function proveWorkers(o: {
  pve: PveClient;
  pool: string;
  net: WorkerNetwork;
  cfg: RunConfig;
  dispatcherCert: string;
  /** The endpoint being served while this runs: its tokens and where it stores files. */
  uploads: { tokens: UploadTokens; dir: string; tokenMinutes: number };
  /** The target's pins now; a template older than a moved pin fails the proof. */
  toolchain: ToolchainWant;
  now: () => number;
  log: (msg: string) => void;
  outlook?: Outlook;
}): Promise<string[]> {
  const { pve, cfg, log } = o;
  const { internet } = o.net.proof;
  const problems: string[] = [];
  const started: Worker[] = [];
  const starts = newStarts();
  // Unique per proof, so a rerun never meets an earlier one's name.
  const stamp = Math.floor(o.now() / 1000).toString(36);
  const start = async (node: string, what: string) => {
    const budget = cfg.nodeBudgetMb[node] as number;
    const w = await startWorker({
      ...o,
      // One node at a time: the proof needs both, placement would pick one.
      cfg: { ...cfg, nodeBudgetMb: { [node]: budget } },
      runId: `proof-${stamp}-${what}`,
      ticket: "PROOF-1",
      starts,
    });
    started.push(w);
    return w;
  };
  const upload = async (w: Worker, runId: string) => {
    const { tokens, dir, tokenMinutes } = o.uploads;
    try {
      for (const kind of UPLOAD_KINDS) {
        const token = tokens.mint(runId, kind, tokenMinutes * MIN);
        await workerWrite(pve, w, AUTH_FILE, `Authorization: Bearer ${token}\n`);
        const path = `/runs/${runId}/${kind}`;
        const put = async () => {
          const args = [path, String(UPLOAD_BYTES)];
          const out = await workerRun(pve, w, ["sh", "-c", GUEST_UPLOAD, "sh", ...args], 3 * MIN);
          return out.trim().split(" ") as [string, string];
        };
        const [code, sent] = await put();
        if (code !== "201") throw new Error(`${w.node}: uploading the ${kind} got ${code}`);
        const [again] = await put();
        if (again !== "401")
          throw new Error(`${w.node}: the ${kind}'s used token got ${again}, want 401`);
        // Read after the refusal, which must not have touched it.
        const stored = createHash("sha256")
          .update(await Bun.file(join(dir, runId, kind)).bytes())
          .digest("hex");
        if (stored !== sent) throw new Error(`${w.node}: the stored ${kind} is not what was sent`);
      }
    } finally {
      await rm(join(dir, runId), { recursive: true, force: true }).catch((e: unknown) =>
        problems.push(`could not delete ${runId}'s uploads: ${(e as Error).message}`),
      );
    }
    const tls = ["sh", "-c", GUEST_PUBLIC_TLS, "sh", internet];
    const exits = (await workerRun(pve, w, tls, 2 * MIN)).trim();
    if (exits !== "0 60")
      throw new Error(
        `${w.node}: curl exited "${exits}" on ${internet}, want "0 60": publicly trusted, and refused by the hand-back`,
      );
    log(
      `${w.node}: uploaded ${UPLOAD_KINDS.join(" and ")}; a used token and a public certificate are refused`,
    );
  };
  const toolchain = async (w: Worker) => {
    const { pins } = o.toolchain;
    /** What the check says about a worker, null when it finds nothing. */
    const drift = (want: ToolchainWant): Promise<string | null> =>
      checkToolchain(pve, w, want).then(
        () => null,
        (e: unknown) => {
          if (e instanceof ToolchainDrift) return e.message;
          throw e;
        },
      );
    const real = await drift(o.toolchain);
    if (real !== null) {
      // The rest of the proof, the other node included, still has something to say.
      problems.push(real);
      return;
    }
    const planted = `${pins.bun}-planted`;
    const said = (await drift({ ...o.toolchain, pins: { ...pins, bun: planted } })) ?? "nothing";
    if (!said.includes(`bun is "${pins.bun}", want ${planted}`))
      throw new Error(`${w.node}: the drift check said ${said} about a planted bun mismatch`);
    log(`${w.node}: the toolchain matches the target's pins; a planted mismatch is refused`);
  };
  const credential = async (w: Worker) => {
    const value = crypto.randomUUID();
    await giveCredential(pve, w, { name: "PROOF", value });
    const read = await workerRun(pve, w, ["sh", "-c", GUEST_CREDENTIAL], MIN);
    if (read.trim() !== createHash("sha256").update(value).digest("hex"))
      throw new Error(`${w.node}: the worker's user does not read the credential it was given`);
    log(`${w.node}: the credential is in memory and only the worker's user reads it`);
  };
  const reach = async (w: Worker) => {
    const found = await reachProblems(pve, w, o.net, o.outlook);
    problems.push(...found);
    if (found.length === 0)
      log(`${w.node}: reaches what it is allowed, and nothing that is closed`);
  };
  const nodes = Object.keys(cfg.nodeBudgetMb);
  try {
    for (const node of nodes) {
      const t0 = o.now();
      const w = await start(node, node);
      log(`${node}: worker ${w.vmid} ready in ${Math.round((o.now() - t0) / 1000)} s`);
      await workerRun(pve, w, ["sh", "-c", GUEST_CHECK, "sh", w.name, cfg.dispatcherUrl], MIN);
      log(`${node}: hostname, dispatcher URL and the locked worker user are right`);
      await workerWrite(pve, w, PROBE_FILE, WORDS);
      const same = `[ "$(sha256sum < ${PROBE_FILE} | cut -d' ' -f1)" = "$1" ] && printf %s "$2" && cat ${PROBE_FILE}`;
      const sum = createHash("sha256").update(WORDS).digest("hex");
      const command = ["sh", "-c", same, "-", sum, WORDS];
      const { exitcode, out, err } = await agentExec(pve, w.node, w.vmid, command, MIN);
      if (out !== WORDS + WORDS)
        problems.push(`${node}: read back ${JSON.stringify(out)}, exited ${exitcode}: ${err}`);
      else log(`${node}: wrote and read a file through the agent, in any script`);
      await toolchain(w);
      await credential(w);
      await reach(w);
      await upload(w, w.name.slice(WORKER_NAME_PREFIX.length));
      await stopWorker(pve, w);
      if (await vmidTaken(pve)(w.vmid)) problems.push(`${node}: ${w.vmid} is still there`);
      else log(`${node}: destroyed ${w.vmid}`);
    }
    const node = nodes[0] as string;
    const lost = await start(node, "lost");
    const live = await start(node, "live");
    const met = await workersReachEachOther(pve, live, lost);
    problems.push(...met);
    if (met.length === 0) log(`${node}: one worker gets no answer from another`);
    // The job store answers, as it does for real runs; only one is in it.
    const store = new Store(openDb(":memory:"), o.now);
    store.enqueue({ ticket: "PROOF-1", target: "proof", class: "proof" });
    const lease = store.claim({ owner: "proof", leaseMs: 60 * MIN, limit: 1 });
    if (!lease) throw new Error("the job store gave no job to claim");
    store.startRun(lease, live.name.slice(WORKER_NAME_PREFIX.length), "proof");
    await janitorSweep({
      ...o,
      // Another run's worker, whatever its age or name, is not this proof's to destroy.
      only: (w) => started.some((s) => s.name === w.name),
      runState: async (id) => store.runState(id),
    });
    if (await vmidTaken(pve)(lost.vmid))
      problems.push(`the janitor left ${lost.vmid}, whose run is unknown`);
    if (!(await vmidTaken(pve)(live.vmid)))
      problems.push(`the janitor destroyed ${live.vmid}, whose run is live`);
  } catch (e) {
    problems.push((e as Error).message);
  } finally {
    // Safe to repeat: a worker already gone is left alone, whatever holds its VMID now.
    for (const w of started)
      try {
        await stopWorker(pve, w);
      } catch (e) {
        problems.push(`could not destroy ${w.node}/${w.vmid}: ${(e as Error).message}`);
      }
  }
  return problems;
}
