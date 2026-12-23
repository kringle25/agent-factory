/**
 * What the operator asks of a running dispatcher (build-spec P3.8,
 * architecture sections 13 and 14):
 *
 *   GET  /status
 *   POST /pause    {"reason": "..."}
 *   POST /resume   with {"profile": "..."}: that credential profile's pause;
 *                  with {"pause": "red-main"}: that of a red protected branch;
 *                  with {"class": "..."}: that ticket class takes new runs again
 *   POST /deploy/begin   no new run from now on; says which are still going
 *   POST /deploy/end     takes that back
 *
 * The last two are for what deploys on this host (infra/dispatcher/deploy-self.ts).
 * On a port of its own that only this host can reach: the webhooks' is open to
 * the internet and the uploads' to the workers. Everything needs the
 * operator's token all the same, since more than the operator runs here.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Numbers } from "./numbers";
import { DAY, dayOf, isAlike, type Likeness, type Profile, startOfDay } from "./profiles";
import { type listWorkers, WORKER_NAME_PREFIX } from "./proxmox/workers";
import { cleanJson, redact } from "./secrets";
import { type Overview, RED_MAIN, STEPS, type Store, type Used } from "./store";

export interface OperatorConfig {
  port: number;
  tokenFile: string;
}

/** Reads `dispatcher.operator` from config/factory.yaml; throws naming the bad key. */
export function parseOperatorConfig(raw: unknown): OperatorConfig {
  const { port, token_file: file } = (raw ?? {}) as Record<string, unknown>;
  // The service has no right to open a port below 1024.
  if (!Number.isInteger(port) || (port as number) < 1024 || (port as number) > 65_535)
    throw new Error("dispatcher.operator.port must be a whole number from 1024 to 65535");
  if (typeof file !== "string" || !/^\/[\w./-]+$/.test(file))
    throw new Error("dispatcher.operator.token_file is missing or not usable");
  return { port: port as number, tokenFile: file };
}

/** The pause that is the operator's own. A breaker's is not theirs to lift. */
export const OPERATOR = "operator";
/** That of a deployment which waits for the runs to end, or is under way. */
export const DEPLOY = "deploy";
const MAX_REASON = 500;

type Vms = (signal: AbortSignal) => ReturnType<typeof listWorkers>;

export interface OperatorOptions {
  store: Pick<
    Store,
    "overview" | "pause" | "resume" | "pauses" | "resumeProfile" | "used" | "endRed"
  >;
  token: string;
  /** The credential profiles there are. */
  profiles: Readonly<Record<string, Likeness & Pick<Profile, "callUsd" | "dailyUsd">>>;
  /** The profiles of each ticket class. */
  classes: Readonly<Record<string, readonly string[]>>;
  numbers: Pick<Numbers, "status" | "openAgain">;
  /** When the loop that takes and follows tickets last went round; null while none runs. */
  lastTurn: () => number | null;
  /** The worker VMs there are. Aborted once nobody waits for them any more. */
  vms: Vms;
  /** How long to wait for that list. */
  vmsMs?: number;
  /** A run that records nothing for longer than this is stuck. */
  stuckMs: number;
  now?: () => number;
  log: (msg: string) => void;
}

const iso = (at: number) => new Date(at).toISOString();
const minutes = (ms: number) => Math.floor(ms / 60_000);

const pausedBy = (pauses: Overview["pauses"]) =>
  pauses.map(({ source, reason, since }) => ({ source, reason, since: iso(since) }));

type Run = NonNullable<Overview["jobs"][number]["run"]>;

/** Whether it has yet to come to the step that destroys its VM. */
const isInVm = ({ step }: Run) => !step || STEPS.indexOf(step) < STEPS.indexOf("destroy");

/** Whether nobody works on it any more, though somebody should. */
export function isStuck(j: Overview["jobs"][number], now: number, stuckMs: number): boolean {
  // Its worker died, and nobody has taken the job from it.
  if (j.lease_until !== null && j.lease_until <= now) return true;
  const isWorked = j.lease_until !== null || j.run !== null;
  return isWorked && now - Math.max(j.since, j.run?.at ?? 0, j.not_before) > stuckMs;
}

function statusJob(j: Overview["jobs"][number], now: number, stuckMs: number) {
  const { run } = j;
  // The last run's, or what it waited for, until a worker took it up again. A
  // follow-up's says what to fix, until its work is out of the VM.
  const isFix = j.state === "follow_up" && (!run || isInVm(run));
  const isOld = j.lease_until !== null && !isFix;
  return {
    ticket: j.ticket,
    class: j.class,
    state: j.state,
    reason: isOld ? null : j.reason,
    since: iso(j.since),
    pull: j.pull,
    runs: j.runs,
    /** Nobody takes it before then. */
    waits_until: j.not_before > now ? iso(j.not_before) : null,
    run: run && {
      id: run.id,
      phase: run.phase,
      profile: run.profile,
      vm: run.vmid === null ? null : `${run.node}/${run.vmid}`,
      started: iso(run.started_at),
      /** None before its first one. */
      step: run.step,
      step_status: run.status,
      step_since: iso(run.at),
      step_minutes: minutes(now - run.at),
    },
    stuck: isStuck(j, now, stuckMs),
  };
}

/** The VMs, or why they are not known: an empty list would read as none. */
async function listed(
  vms: Vms,
  timeoutMs: number,
  now: number,
  jobs: Overview["jobs"],
): Promise<object> {
  const late = Promise.withResolvers<never>();
  const over = new AbortController();
  const timer = setTimeout(
    () => late.reject(new Error(`no answer in ${timeoutMs / 1000} s`)),
    timeoutMs,
  );
  try {
    const { workers, unreadable } = await Promise.race([vms(over.signal), late.promise]);
    // A later run's VM may have got the same VMID.
    const isSeen = (r: Run) =>
      workers.some((w) => w.vmid === r.vmid && w.name === `${WORKER_NAME_PREFIX}${r.id}`) ||
      // Each begins with its VMID.
      unreadable.some((u) => Number.parseInt(u, 10) === r.vmid);
    // A step that failed takes its VM with it.
    const inVm = jobs.flatMap(({ run }) =>
      run?.vmid && isInVm(run) && run.status !== "failed" ? [run] : [],
    );
    return {
      listed: workers.map((w) => ({
        vm: `${w.node}/${w.vmid}`,
        name: w.name,
        status: w.status,
        minutes: w.clonedAt === null ? null : minutes(now - w.clonedAt),
      })),
      // The cluster leaves out what the token may not see, and says nothing of it.
      missing: inVm.filter((r) => !isSeen(r)).map((r) => `${r.node}/${r.vmid}`),
      unreadable,
    };
  } catch (e) {
    return { unknown: (e as Error).message };
  } finally {
    clearTimeout(timer);
    over.abort();
  }
}

/** Each profile that is set up, and any other that was used or is still paused. */
function statusProfiles(
  { paused, used }: Overview["profiles"],
  today: readonly Used[],
  { profiles, classes }: Pick<OperatorOptions, "profiles" | "classes">,
) {
  const areTogether = (a: string, b: string) =>
    Object.values(classes).some((of) => of.includes(a) && of.includes(b));
  const names = new Set([...Object.keys(profiles), ...[...paused, ...used].map((p) => p.profile)]);
  return [...names].map((name) => {
    const pause = paused.find((p) => p.profile === name);
    const u = used.find((x) => x.profile === name);
    const own = profiles[name];
    const alike = Object.entries(profiles).filter(
      ([n, p]) => n !== name && own && isAlike(own, p) && areTogether(n, name),
    );
    return {
      profile: name,
      kind: own?.kind ?? null,
      /** The accounts that are alike and in a class with it: they share the work of that class. */
      shares_with: alike.map(([n]) => n),
      paused: pause
        ? { until: pause.until === null ? null : iso(pause.until), reason: pause.reason }
        : null,
      last_24h: {
        calls: u?.calls ?? 0,
        calls_without_usage: u?.unknown ?? 0,
        input_tokens: u?.inputTokens ?? 0,
        output_tokens: u?.outputTokens ?? 0,
        /** What the calls that named a cost came to. */
        cost_usd: u?.costUsd ?? null,
        calls_without_cost: u?.uncosted ?? 0,
      },
      /** Since midnight UTC, for one that has a cap. */
      today: profiles[name]?.dailyUsd ? dayOf(profiles[name], today, name) : null,
    };
  });
}

async function status(o: OperatorOptions) {
  const now = (o.now ?? Date.now)();
  const { pauses, jobs, came, profiles } = o.store.overview(now - DAY);
  const queued: Record<string, number> = {};
  for (const j of jobs) if (j.state === "queued") queued[j.class] = (queued[j.class] ?? 0) + 1;
  const lastTurn = o.lastTurn();
  return {
    at: iso(now),
    /** New work is taken on while the loop goes round and nothing is paused. */
    loop: { on: lastTurn !== null, last_turn: lastTurn === null ? null : iso(lastTurn) },
    paused: pausedBy(pauses),
    queued,
    jobs: jobs.map((j) => statusJob(j, now, o.stuckMs)),
    vms: await listed(o.vms, o.vmsMs ?? 10_000, now, jobs),
    last_24h: came,
    classes: o.numbers.status(),
    profiles: statusProfiles(profiles, o.store.used(startOfDay(now)), o),
  };
}

const answer = (body: unknown, code = 200, headers: Record<string, string> = {}) =>
  new Response(`${cleanJson(body, 2)}\n`, {
    status: code,
    headers: { "Content-Type": "application/json", ...headers },
  });
const refuse = (code: number, error: string, headers?: Record<string, string>) =>
  answer({ error }, code, headers);

/** Why the operator pauses; null when the body does not say. */
async function reasonIn(req: Request): Promise<string | null> {
  try {
    const { reason } = (await req.json()) as { reason?: unknown };
    const text = typeof reason === "string" ? reason.trim() : "";
    return text && text.length <= MAX_REASON ? text : null;
  } catch {
    return null;
  }
}

/** What to resume: the operator's own pause when the body is empty. Null when it is wrong. */
async function resumedIn(
  req: Request,
): Promise<{ profile?: string; pause?: typeof RED_MAIN; class?: string } | null> {
  const text = await req.text();
  if (text.trim() === "") return {};
  try {
    const [first, ...more] = Object.entries(JSON.parse(text) as Record<string, unknown>);
    if (!first || more.length > 0) return null;
    const [key, value] = first;
    if (key === "pause") return value === RED_MAIN ? { pause: value } : null;
    if (typeof value !== "string" || (key !== "profile" && key !== "class")) return null;
    return { [key]: value };
  } catch {
    return null;
  }
}

function operatorHandler(o: OperatorOptions): (req: Request) => Promise<Response> {
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const want = digest(`Bearer ${o.token}`);
  const ROUTES: Record<string, [method: string, act: (req: Request) => Promise<Response>]> = {
    "/status": ["GET", async () => answer(await status(o))],
    "/pause": [
      "POST",
      async (req) => {
        const reason = await reasonIn(req);
        if (!reason)
          return refuse(400, `the body must be {"reason": "..."}, up to ${MAX_REASON} characters`);
        o.store.pause(OPERATOR, reason);
        o.log(`paused by the operator: ${JSON.stringify(reason)}`);
        return answer({ paused: pausedBy(o.store.pauses()) });
      },
    ],
    "/resume": [
      "POST",
      async (req) => {
        const which = await resumedIn(req);
        if (which === null)
          return refuse(
            400,
            `the body must be empty, {"profile": "..."}, {"class": "..."} or {"pause": "${RED_MAIN}"}`,
          );
        if (which.class !== undefined) {
          const was = o.numbers.openAgain(which.class);
          const names = o.numbers.status().map((c) => c.class);
          if (!was && !names.includes(which.class))
            return refuse(404, `no such ticket class; there are: ${names.join(", ")}`);
          o.log(`class ${which.class} ${was ? "opened again by the operator" : "had not stopped"}`);
          return answer({ resumed: was, class: which.class });
        }
        if (which.pause) {
          const was = o.store.endRed("person");
          o.log(`the pause of a red branch ${was ? "ended by the operator" : "was not there"}`);
          return answer({ resumed: was, paused: pausedBy(o.store.pauses()) });
        }
        const { profile } = which;
        if (profile !== undefined) {
          const was = o.store.resumeProfile(profile);
          if (!was && !Object.hasOwn(o.profiles, profile))
            return refuse(404, `no such profile; there are: ${Object.keys(o.profiles).join(", ")}`);
          o.log(`profile ${profile} ${was ? "resumed by the operator" : "was not paused"}`);
          return answer({ resumed: was, profile });
        }
        const was = o.store.resume(OPERATOR);
        // That of a deployment too, which is left over when its timer was
        // stopped. One that still waits pauses again within minutes.
        if (o.store.resume(DEPLOY)) o.log("the pause of a deployment is taken back too");
        o.log(was ? "resumed by the operator" : "resume: the operator had not paused");
        // Whatever is still here keeps new work back.
        return answer({ resumed: was, paused: pausedBy(o.store.pauses()) });
      },
    ],
    "/deploy/begin": [
      "POST",
      async () => {
        o.store.pause(DEPLOY, "a new release is about to go live");
        const now = (o.now ?? Date.now)();
        // After the pause, so that no run can begin behind this look.
        const { jobs } = o.store.overview(now);
        const going = jobs.filter((j) => j.run !== null || (j.lease_until ?? 0) > now);
        return answer({
          going: going.map((j) => j.ticket),
          paused: pausedBy(o.store.pauses()),
        });
      },
    ],
    "/deploy/end": [
      "POST",
      async () => answer({ resumed: o.store.resume(DEPLOY), paused: pausedBy(o.store.pauses()) }),
    ],
  };
  return async (req) => {
    // Bun passes a malformed Host header through into the URL.
    const path = URL.parse(req.url)?.pathname ?? "";
    const what = `operator: ${req.method} ${JSON.stringify(redact(path).slice(0, 200))}`;
    if (!timingSafeEqual(digest(req.headers.get("authorization") ?? ""), want)) {
      o.log(`${what}: refused, the token is missing or wrong`);
      return refuse(401, "unauthorized", { "WWW-Authenticate": "Bearer" });
    }
    const route = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
    if (!route) return refuse(404, "not found");
    const [method, act] = route;
    if (req.method !== method) return refuse(405, "method not allowed", { Allow: method });
    try {
      return await act(req);
    } catch (e) {
      o.log(`${what}: failed: ${(e as Error).stack ?? e}`);
      return refuse(500, (e as Error).message);
    }
  };
}

/** Plain HTTP, for it never leaves this host. */
export function serveOperator(port: number, o: OperatorOptions) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 64 * 1024,
    // Longer than the list of VMs may take.
    idleTimeout: 30,
    fetch: operatorHandler(o),
    error(e) {
      o.log(`operator server error: ${e.message}`);
      return new Response("failed\n", { status: 500 });
    },
  });
}
