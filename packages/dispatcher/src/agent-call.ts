/**
 * One call of an agent's CLI in a worker (architecture section 5): the command
 * of its adapter as the worker's user, with the task on its standard input and
 * the credential from memory, and how that ended.
 *
 * It runs as a unit of the VM's own systemd. That keeps the time and interrupts
 * the agent before it kills it, ends what the agent left running, and goes on
 * while the cluster does not answer for a moment: a call can take an hour.
 */
import {
  type AgentAdapter,
  type AgentCall,
  type AgentResult,
  resultOf,
} from "@agent-factory/adapters";
import { CREDENTIAL_FILE } from "./credential";
import { CommandFailed, type PveClient, WorkerOutOfMemory } from "./proxmox/api";
import {
  KILLS_UNREAD,
  killedSince,
  type Worker,
  WorkerGone,
  workerRun,
  workerWrite,
} from "./proxmox/workers";
import { redact } from "./secrets";

/** Each call's task and all that it printed, root's: the agent cannot change its transcript. */
export const CALLS_DIR = "/var/lib/agent-factory/calls";

const MIN = 60_000;
const POLL_MS = 5000;
/** How much of the end of the output is read; an adapter needs no more. */
const TAIL_BYTES = 1024 * 1024;
/** The same for a look while it runs, to see whether it is stuck. */
const LOOK_BYTES = 128 * 1024;
/** After the interrupt, until what still runs is killed. */
const GRACE_S = 60;
const OUT_OF_MEMORY = "the worker ran out of memory, and the kernel ended the call";
/** More than a unit takes to stop. */
const COMMAND_MS = 2 * MIN;
/** How long the cluster may go without an answer while a call is underway. */
const SILENCE_MS = 10 * MIN;

/** Arguments: unit, seconds, directory, then the command. Its login shell gives it the PATH. */
const start = (credentialFile: string) => `set -euo pipefail
unit=$1 seconds=$2 dir=$3
shift 3
systemd-run --quiet --no-block --unit="$unit" --uid=worker --gid=worker --working-directory=/workspace \\
  -p RemainAfterExit=yes -p KillMode=mixed -p KillSignal=SIGINT -p TimeoutStopSec=${GRACE_S} -p RuntimeMaxSec="$seconds" \\
  -p OOMPolicy=continue \\
  -p EnvironmentFile=${credentialFile} \\
  -p StandardInput="file:$dir/task" -p StandardOutput="file:$dir/out" -p StandardError="file:$dir/err" \\
  bash -lc 'exec env "$@"' - "$@"`;
/** As base64, since the cut can be in the middle of a character. One byte more shows that there is a cut. */
const TAIL = `tail -c "$2" "$1" | base64 -w0`;
/** The same of the lines only that begin with a text. There may be none. */
const TAIL_OF = `{ grep -a "^$3" "$1" || [ $? = 1 ]; } | tail -c "$2" | base64 -w0`;
/** A unit that ended well is gone once it is stopped, and stopping it again fails. */
const STOP = `systemctl stop "$1" || [ "$(systemctl show "$1" -p LoadState --value)" = not-found ]`;
const PROPERTIES = "LoadState,SubState,Result,ExecMainCode,ExecMainStatus";

export interface CallOptions {
  pve: PveClient;
  worker: Worker;
  adapter: AgentAdapter;
  call: AgentCall;
  /** What it signs in with, when that is not the run's own. */
  credentialFile?: string;
  /** What the agent is told, in all. */
  task: string;
  /** Names the call in its VM; one that was used there before is refused. */
  name: string;
  minutes: number;
  signal: AbortSignal;
  /**
   * Told once how each call ended in which an agent may have worked, also when
   * callAgent throws. One that is stopped was cut off, even in its last moment.
   * Must not throw: nothing could catch that while the run is being stopped.
   */
  called: (name: string, r: AgentResult) => void;
}

/** The provider's doing, so the ticket is tried again later and nothing counts against it. */
export class UpstreamFailed extends Error {
  constructor(readonly result: AgentResult & { status: "upstream_error" }) {
    super(result.why);
  }
}

/** The VM could not start the command, so no agent ran and no ticket can help it. */
export class NotStarted extends Error {}

/** What systemd says of the unit; null while it runs. */
function endOf(
  shown: string,
  unit: string,
): { exitCode: number; stopped: boolean; oom: boolean } | null {
  const at = Object.fromEntries(
    shown
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
  if (at.LoadState !== "loaded") throw new Error(`${unit} is no longer in the VM`);
  if (at.SubState !== "exited" && at.SubState !== "failed") return null;
  const status = Number(at.ExecMainStatus);
  // 0: there was no process. 1: it exited. Otherwise a signal ended it.
  const isExit = at.ExecMainCode === "1";
  // 200 to 245 are systemd's own, for what it could not set up (systemd.exec).
  if (at.ExecMainCode === "0" || (isExit && status >= 200 && status <= 245))
    throw new NotStarted(`${unit} did not start: ${at.Result} ${status}`);
  const exitCode = isExit ? status : 128 + status;
  // A unit can fail though its command ended well, as when the VM ran out of memory.
  const isBad = at.SubState === "failed" && exitCode === 0;
  // Killed for the worker's memory: neither the agent's failure nor the ticket's. Its output is
  // read all the same, so what the call used is told.
  const oom = at.Result === "oom-kill";
  return { exitCode: isBad ? 1 : exitCode, stopped: at.Result === "timeout", oom };
}

/** The end of what a file holds, from the start of a line and without any secret. */
function endOfText(base64: string, max: number): { output: string; isCut: boolean } {
  const bytes = Buffer.from(base64, "base64");
  // The line that was cut could begin with half a secret, which nothing would find.
  const isCut = bytes.length > max;
  const from = isCut ? bytes.indexOf("\n") + 1 || bytes.length : 0;
  return { output: redact(bytes.subarray(from).toString()), isCut };
}

/**
 * Ends what still runs of a run that was stopped: it costs money, and what it prints while the
 * transcript is put together could be cut inside a secret. That there is none is no fault.
 * Never throws: what the calls printed until now is worth having, whether or not they ended.
 */
export async function endCalls(
  pve: PveClient,
  worker: Worker,
  log: (msg: string) => void,
): Promise<void> {
  try {
    await workerRun(pve, worker, ["systemctl", "stop", "af-*.service"], COMMAND_MS);
  } catch (e) {
    // With its VM, the call is gone too.
    if (!(e instanceof WorkerGone))
      log(`${worker.name}: a call of its agent may still run: ${(e as Error).message}`);
  }
}

/** When it throws, the agent may still run: that worker can only be ended with endCalls, or destroyed. */
export async function callAgent(o: CallOptions): Promise<AgentResult> {
  const { pve, worker, signal } = o;
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(o.name)) throw new Error(`${o.name} cannot name a call`);
  const seconds = Math.round(o.minutes * 60);
  // To systemd, 0 means for ever.
  if (!Number.isSafeInteger(seconds) || seconds < 1)
    throw new Error(`${o.minutes} minutes are no time limit`);
  const unit = `af-${o.name}`;
  const dir = `${CALLS_DIR}/${o.name}`;
  const run = (...command: string[]) => workerRun(pve, worker, command, COMMAND_MS);

  const { argv, env } = o.adapter.command(o.call);
  // With the file for what it prints: a look may come before the unit has begun.
  const make = 'mkdir -p "$1" && mkdir "$2" && touch "$2/out"';
  await run("bash", "-c", make, "-", CALLS_DIR, dir);
  await workerWrite(pve, worker, `${dir}/task`, o.task);
  signal.throwIfAborted();
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  let isTold = false;
  const tell = (r: AgentResult) => {
    if (isTold) return;
    isTold = true;
    o.called(o.name, r);
  };
  // The agent may have worked until then, and nothing says what that used.
  const cut = () => tell({ status: "failed", why: "the call was cut off" });

  let answered = pve.now();
  const wait = async () => {
    await pve.sleep(POLL_MS);
    // Whoever stopped the run ends the call, or destroys the VM and the call with it.
    signal.throwIfAborted();
  };
  /** For what can be done twice: the agent's work is not given up for one answer that did not come. */
  const ask = async (...command: string[]): Promise<string> => {
    for (;;) {
      try {
        const said = await run(...command);
        answered = pve.now();
        return said;
      } catch (e) {
        const isFinal = e instanceof CommandFailed || e instanceof WorkerGone;
        if (isFinal || pve.now() - answered >= SILENCE_MS) throw e;
      }
      await wait();
    }
  };
  const read = async (file: string, max = TAIL_BYTES, prefix?: string) => {
    const script = prefix ? TAIL_OF : TAIL;
    const args = [`${dir}/${file}`, String(max + 1), ...(prefix ? [prefix] : [])];
    return endOfText(await ask("bash", "-o", "pipefail", "-c", script, "-", ...args), max);
  };
  const { isStuck, steps } = o.adapter;
  const looksStuck = async () => {
    if (!isStuck) return false;
    try {
      return isStuck((await read("out", LOOK_BYTES)).output);
    } catch (e) {
      // Nothing to end a working call for. If it stays like that, the last read says so.
      if (e instanceof CommandFailed) return false;
      throw e;
    }
  };
  /** Whether the kernel killed for memory since it was last asked; null when that is not known. */
  const killedForMemory = () => killedSince(pve, o.worker);
  const follow = async (): Promise<AgentResult> => {
    answered = pve.now();
    const latest = pve.now() + o.minutes * MIN + GRACE_S * 1000 + SILENCE_MS;
    let ended: ReturnType<typeof endOf> = null;
    while (!ended) {
      await wait();
      ended = endOf(await ask("systemctl", "show", unit, "-p", PROPERTIES), unit);
      if (!ended && pve.now() >= latest) throw new Error(`${unit} did not end in its time`);
      // Interrupted below. It was not its time that ended it.
      if (!ended && (await looksStuck())) ended = { exitCode: 130, stopped: false, oom: false };
    }
    // Ends what the agent started and left behind.
    await ask("bash", "-c", STOP, "-", unit);
    const { output } = await read("out");
    const added = steps && { steps: await read("out", TAIL_BYTES, steps.prefix) };
    const { oom: unitOom, ...how } = ended;
    // Asked after every call, so a test it outlived is not taken for what ends the next one.
    const rose = await killedForMemory();
    // OOMPolicy=continue keeps it going when a command it runs is killed. When the agent itself
    // ends by SIGKILL, it was the kernel's doing only if it killed for memory during this call
    // and the call's time had not run out (systemd also kills one that outlasts its stop).
    const isOom = unitOom || (how.exitCode === 137 && !how.stopped && rose !== false);
    const result = resultOf(o.adapter, { ...how, output, ...added });
    oom = isOom;
    const why = !unitOom && rose === null ? `${OUT_OF_MEMORY} (${KILLS_UNREAD})` : OUT_OF_MEMORY;
    return isOom ? { ...result, status: "failed", why } : result;
  };
  let oom = false;

  // At once, since a dispatcher that goes down does not wait for the next look.
  signal.addEventListener("abort", cut, { once: true });
  let isStarted = false;
  let end: AgentResult;
  try {
    const script = start(o.credentialFile ?? CREDENTIAL_FILE);
    // What the kernel killed before this call is not this call's.
    await killedForMemory();
    await run("bash", "-c", script, "-", unit, String(seconds), dir, ...vars, ...argv);
    isStarted = true;
    end = await follow();
  } catch (e) {
    const isNothing = e instanceof NotStarted || (!isStarted && e instanceof CommandFailed);
    if (!isNothing) cut();
    throw e;
  } finally {
    signal.removeEventListener("abort", cut);
  }
  tell(end);
  if (oom) throw new WorkerOutOfMemory(`${unit}: ${"why" in end ? end.why : OUT_OF_MEMORY}`);
  // A CLI that does not start, or breaks off, says why on the other stream only.
  // The flag stays: a benchmark does not count a CLI that never got going against its agent.
  if (end.status !== "failed" || !end.isUnexplained) return end;
  const err = (await read("err")).output.trim();
  return err ? { ...end, why: `${end.why}: ${err.slice(-500)}` } : end;
}
