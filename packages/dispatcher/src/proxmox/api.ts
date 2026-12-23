/**
 * A small Proxmox VE API client: token auth in the Authorization header,
 * TLS checked against the cluster CA, JSON bodies, and the waits the
 * template build and the clone path both need (tasks, the guest agent,
 * guest-agent exec). Every failure throws. `get`/`post`/`put`/`del` return
 * the answer's `data` as sent, which may be null; the helpers below check the
 * shape they need, and callers reading a value must check it too.
 */
import { redact } from "../secrets";

export class PveError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The guest agent ran a command, and it did not end well. */
export class CommandFailed extends Error {
  constructor(
    command: string,
    /** What went wrong, without the command. */
    readonly why: string,
  ) {
    super(`${command} ${why}`);
  }
}

type Fetch = (url: string, init: RequestInit & { tls?: { ca?: string } }) => Promise<Response>;

/** For a caller that cannot wait for a cluster that hangs. */
export interface PveLimits {
  /** How long one request may take. */
  requestMs: number;
  /** Ends every request. */
  signal: AbortSignal;
}

export interface PveOptions {
  /** Node host name the API is reached through; any node proxies to the others. */
  host: string;
  /** `user@realm!tokenid=secret`, with or without a `PVEAPIToken=` prefix. */
  token: string;
  /** The cluster CA (PEM). Without it the system trust store is used. */
  ca?: string;
  limits?: PveLimits;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface PveClient {
  get<T>(path: string, params?: Record<string, string | number>): Promise<T>;
  post<T>(path: string, body?: Record<string, unknown>): Promise<T>;
  put<T>(path: string, body?: Record<string, unknown>): Promise<T>;
  del<T>(path: string, params?: Record<string, string | number>): Promise<T>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export function createPve(opts: PveOptions): PveClient {
  const token = opts.token.trim().replace(/^PVEAPIToken=/, "");
  if (!/^[^\s!=]+@[^\s!=]+![^\s!=]+=\S+$/.test(token)) {
    throw new Error("Proxmox token must look like user@realm!tokenid=secret");
  }
  const doFetch: Fetch = opts.fetch ?? (fetch as unknown as Fetch);
  const base = `https://${opts.host}:8006/api2/json`;

  async function call<T>(
    method: string,
    path: string,
    query?: Record<string, string | number>,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const qs =
      query && Object.keys(query).length > 0
        ? `?${new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)]))}`
        : "";
    const init: RequestInit & { tls?: { ca?: string } } = {
      method,
      headers: {
        Authorization: `PVEAPIToken=${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(opts.ca ? { tls: { ca: opts.ca } } : {}),
      ...(opts.limits
        ? {
            signal: AbortSignal.any([
              opts.limits.signal,
              AbortSignal.timeout(opts.limits.requestMs),
            ]),
          }
        : {}),
    };
    const res = await doFetch(`${base}${path}${qs}`, init);
    const text = await res.text();
    if (!res.ok) {
      // Proxmox puts the reason in the status text and field errors in the body.
      let detail = "";
      try {
        const errors = (JSON.parse(text) as { errors?: unknown }).errors;
        if (errors) detail = ` ${JSON.stringify(errors)}`;
      } catch {
        detail = text ? ` ${redact(text).slice(0, 200)}` : "";
      }
      throw new PveError(res.status, `${method} ${path}: ${res.status} ${res.statusText}${detail}`);
    }
    try {
      return (JSON.parse(text) as { data: T }).data;
    } catch {
      throw new PveError(res.status, `${method} ${path}: response is not JSON`);
    }
  }

  return {
    get: (path, params) => call("GET", path, params),
    post: (path, body) => call("POST", path, undefined, body ?? {}),
    put: (path, body) => call("PUT", path, undefined, body ?? {}),
    del: (path, params) => call("DELETE", path, params),
    sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    now: opts.now ?? (() => Date.now()),
  };
}

/**
 * Node name of a UPID (`UPID:<node>:...`). Takes `unknown`: an API answer of
 * null or `{}` where a task id was expected must fail here, by name.
 */
function upidNode(upid: unknown): string {
  if (typeof upid !== "string" || !upid.startsWith("UPID:"))
    throw new Error(`not a task id: ${JSON.stringify(upid)}`);
  const node = upid.split(":")[1];
  if (!node) throw new Error(`not a task id: ${upid}`);
  return node;
}

/**
 * A client on the first host whose API answers; any node proxies to the
 * others. Throws with every host's error when none answers.
 */
export async function connectFirst(
  hosts: string[],
  token: string,
  ca: string,
  make: (opts: PveOptions) => PveClient = createPve,
): Promise<PveClient> {
  const errors: string[] = [];
  for (const host of hosts) {
    const pve = make({ host, token, ca });
    try {
      await pve.get("/version");
      return pve;
    } catch (e) {
      errors.push(`${host}: ${(e as Error).message}`);
    }
  }
  throw new Error(`no Proxmox API host answered: ${errors.join("; ") || "no hosts configured"}`);
}

/**
 * Whether a VMID is in use anywhere in the cluster, for freeVmid. nextid
 * answers 400 "guest ID N is already in use" for a taken id (measured on PVE
 * 9.3.1). Any other error, another 400 included, says neither.
 */
export function vmidTaken(pve: PveClient): (id: number) => Promise<boolean> {
  return async (id) => {
    try {
      await pve.get("/cluster/nextid", { vmid: id });
      return false;
    } catch (e) {
      if (e instanceof PveError && e.status === 400 && / already /.test(e.message)) return true;
      throw e;
    }
  };
}

/**
 * Waits for a task to stop; throws unless it ended OK. A WARNINGS exit is a
 * failure too: the build cannot tell a harmless warning from a half-done step.
 */
export async function waitTask(
  pve: PveClient,
  upid: unknown,
  timeoutMs: number,
  pollMs = 2000,
): Promise<void> {
  const node = upidNode(upid);
  const deadline = pve.now() + timeoutMs;
  for (;;) {
    const s = await pve.get<{ status: string; exitstatus?: string } | null>(
      `/nodes/${node}/tasks/${encodeURIComponent(upid as string)}/status`,
    );
    if (!s || typeof s.status !== "string")
      throw new Error(`task ${upid}: status answer has no status: ${JSON.stringify(s)}`);
    if (s.status === "stopped") {
      if (s.exitstatus !== "OK")
        throw new Error(`task ${upid} ended: ${s.exitstatus ?? "no exit status"}`);
      return;
    }
    if (pve.now() >= deadline) throw new Error(`task ${upid} still running after ${timeoutMs} ms`);
    await pve.sleep(pollMs);
  }
}

/** Waits until the guest agent answers a ping. */
export async function waitAgent(
  pve: PveClient,
  node: string,
  vmid: number,
  timeoutMs: number,
  pollMs = 3000,
): Promise<void> {
  const deadline = pve.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      await pve.post(`/nodes/${node}/qemu/${vmid}/agent/ping`);
      return;
    } catch (e) {
      // Only "not running yet" is worth waiting for; anything else is a real fault.
      if (!(e instanceof PveError) || e.status !== 500) throw e;
      last = e.message;
    }
    if (pve.now() >= deadline)
      throw new Error(`guest agent on ${node}/${vmid} not up after ${timeoutMs} ms: ${last}`);
    await pve.sleep(pollMs);
  }
}

export interface ExecResult {
  exitcode: number;
  out: string;
  err: string;
  /** Whether `out` is only the beginning. */
  isCut: boolean;
}

/** Proxmox answers with each byte that a command printed as a character of its own. */
const printed = (bytes = "") => Buffer.from(bytes, "latin1").toString("utf8");

/**
 * Runs its arguments after decoding each from base64. Proxmox cannot pass a
 * character past Latin-1 on to the guest agent: the call hangs until it times
 * out (measured 2026-12-14 on pve2 with "語").
 *
 * Each argument is "x" and then base64, so none is empty. The shell checks each
 * one itself, as some base64 programs take a broken one and print less; one
 * that does not decode is named on stderr and the command exits 125, which
 * nothing that reads an exit code here gives another meaning. A command that
 * cannot start exits 127 from this shell, where the agent would refuse it.
 */
export const DECODE_ARGS = `i=0; n=$#; for b in "$@"; do i=$((i + 1)); case $b in x*[!A-Za-z0-9+/=]*) ;; x*) b=\${b#x}; if [ $((\${#b} % 4)) -eq 0 ] && a=$(printf %s "$b" | base64 -d && printf x); then set -- "$@" "\${a%x}"; continue; fi ;; esac; echo "af-decode: argument $i does not decode" >&2; exit 125; done; shift "$n"; exec "$@"`;

/** The command as it can go to the guest agent: ASCII as it is, anything else in base64. */
export function forAgent(command: string[]): string[] {
  if (command.every((a) => /^[\0-\x7f]*$/.test(a))) return command;
  const sent = command.map((a) => `x${Buffer.from(a).toString("base64")}`);
  return ["sh", "-c", DECODE_ARGS, "sh", ...sent];
}

/**
 * The guest agent lost the command it ran, or stopped answering: the work in the
 * guest may be whole, but what it ended with is not known. Not the command's own
 * failure, so it is tried again apart from those (runner). A 5xx PveError still.
 */
export class GuestAgentFault extends PveError {}

/**
 * The worker ran out of memory while a command ran, and the kernel killed it or
 * something beside it (a test database's container): the command's end says
 * nothing of the change or the agent's work. Tried again as a guest agent fault is.
 */
export class WorkerOutOfMemory extends Error {}

/** What a guest agent says of a command it holds no record of, in either of its wordings. */
const NO_RECORD = /Invalid parameter 'pid'|PID \S+ does not exist/;

/** What Proxmox says when the guest agent did not answer one command in time. */
const QGA_BUSY = /qga command '[a-z-]+' failed - got timeout/;
const isQgaBusy = (e: unknown): e is PveError =>
  e instanceof PveError && e.status === 500 && QGA_BUSY.test(e.message);
/**
 * How long a guest agent may go on not answering before the guest is taken for
 * hung. Apart from a command's own time limit: a 60 s command on a node busy for
 * two minutes is not the command's fault. On 2026-12-20 (UTC) one unanswered poll
 * ended a run on a loaded pve1 just after its agent had finished 36 minutes of work.
 */
const BUSY_MS = 5 * 60_000;

/**
 * Runs a command through the guest agent and waits for it to exit. Only the
 * status is ever asked again: a start (`/exec`) that got no answer may have
 * started the command, so it is never repeated, and its error ends the call.
 */
export async function agentExec(
  pve: PveClient,
  node: string,
  vmid: number,
  command: string[],
  timeoutMs: number,
  pollMs = 2000,
): Promise<ExecResult> {
  const path = `/nodes/${node}/qemu/${vmid}/agent`;
  const started = await pve.post<{ pid?: unknown } | null>(`${path}/exec`, {
    command: forAgent(command),
  });
  const pid = started?.pid;
  if (typeof pid !== "number")
    throw new Error(`${command.join(" ")} on ${node}/${vmid}: exec returned no pid`);
  const deadline = pve.now() + timeoutMs;
  const what = `${command.join(" ")} on ${node}/${vmid}`;
  // Polls the agent did not answer, and since when it has not answered.
  let unanswered = 0;
  let spell = 0; // of them since the last answer
  let silentSince: number | null = null;
  for (;;) {
    let s: {
      exited: number | boolean;
      exitcode?: number;
      signal?: number;
      "out-data"?: string;
      "err-data"?: string;
      "out-truncated"?: number | boolean;
    } | null;
    try {
      s = await pve.get(`${path}/exec-status`, { pid });
    } catch (e) {
      // The agent frees a finished command's record when it reports the exit, so a poll
      // it answered too late may have taken the exit with it: say so. Only while it is
      // silent: once it has answered "running", no earlier poll can have taken the exit.
      // Still a 5xx PveError, so a caller that rides out agent faults (waitProvision,
      // whose agent may restart under an upgrade) treats it as one.
      // A 5xx only: the agent's own answer, which those that ride agent faults out take as one.
      if (e instanceof PveError && e.status >= 500 && NO_RECORD.test(e.message))
        throw new GuestAgentFault(
          e.status,
          silentSince !== null
            ? `${what}: its result was lost, as one of ${spell} polls the guest agent did not answer in time may have taken its exit (${e.message})`
            : // It answered "running" last: it was restarted since, and forgot the command.
              `${what}: the guest agent no longer knows the command, so it was restarted while the command ran, and what that ended with is lost (${e.message})`,
          { cause: e },
        );
      // A guest agent too busy to answer in time says only this, and the command goes
      // on in the guest. Anything else still ends the call at once.
      if (!isQgaBusy(e)) throw e;
      unanswered += 1;
      spell += 1;
      silentSince ??= pve.now();
      if (pve.now() - silentSince >= BUSY_MS)
        throw new GuestAgentFault(
          e.status,
          `${what}: the guest agent has not answered for ${BUSY_MS / 1000} s (${spell} polls), so the guest may be hung (${e.message})`,
          { cause: e },
        );
      await pve.sleep(pollMs);
      continue;
    }
    silentSince = null;
    spell = 0;
    if (!s)
      throw new Error(`${command.join(" ")} on ${node}/${vmid}: exec-status returned nothing`);
    if (s.exited) {
      // A signal-killed process has no exit code; that is a failure, not 0.
      const exitcode = typeof s.exitcode === "number" ? s.exitcode : 128 + (s.signal ?? 0);
      const isCut = Boolean(s["out-truncated"]);
      return { exitcode, out: printed(s["out-data"]), err: printed(s["err-data"]), isCut };
    }
    if (pve.now() >= deadline)
      throw new Error(
        `${what} still running after ${timeoutMs} ms${unanswered > 0 ? ` (${unanswered} polls the guest agent did not answer in time)` : ""}`,
      );
    await pve.sleep(pollMs);
  }
}

/** agentExec that must exit 0. */
export async function agentRun(
  pve: PveClient,
  node: string,
  vmid: number,
  command: string[],
  timeoutMs: number,
): Promise<string> {
  const r = await agentExec(pve, node, vmid, command, timeoutMs);
  const what = `${command.join(" ")} on ${node}/${vmid}`;
  if (r.exitcode !== 0)
    throw new CommandFailed(what, `exited ${r.exitcode}: ${r.err.trim() || r.out.trim()}`);
  if (r.isCut) throw new CommandFailed(what, "printed more than is kept");
  return r.out;
}

/** Proxmox's limit on one guest-agent file write is 60 KiB of base64. */
const FILE_WRITE_MAX = 45 * 1024;

/**
 * Writes a file through the guest agent, as UTF-8. Proxmox would encode it by
 * itself, but not a text with a character that is no Latin-1, and the others wrong.
 */
export async function agentWriteFile(
  pve: PveClient,
  node: string,
  vmid: number,
  file: string,
  content: string,
): Promise<void> {
  if (Buffer.byteLength(content) > FILE_WRITE_MAX) {
    throw new Error(
      `${file}: ${Buffer.byteLength(content)} bytes is over the guest-agent write limit of ${FILE_WRITE_MAX}`,
    );
  }
  const encoded = { content: Buffer.from(content).toString("base64"), encode: 0 };
  // Writing the whole file again gives the same file, so a busy agent is asked again.
  const since = pve.now();
  for (;;) {
    try {
      await pve.post(`/nodes/${node}/qemu/${vmid}/agent/file-write`, { file, ...encoded });
      return;
    } catch (e) {
      if (!isQgaBusy(e)) throw e;
      if (pve.now() - since >= BUSY_MS)
        throw new GuestAgentFault(
          e.status,
          `${file} on ${node}/${vmid}: the guest agent has not answered a write for ${BUSY_MS / 1000} s, so the guest may be hung, and the file may be left empty or half-written (${e.message})`,
          { cause: e },
        );
      await pve.sleep(2000);
    }
  }
}
