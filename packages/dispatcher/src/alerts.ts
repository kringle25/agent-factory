/**
 * Tells a person when something is wrong (docs/runbooks/alerts.md).
 *
 * Every minute it looks for what nobody would notice otherwise, and posts to the
 * chat channel what is new and what is over. A trouble that lasts is told once.
 * Whether this still works, and the dispatcher with it, is asked from outside
 * (`GET /health`): a process cannot say that it is dead.
 */
import { mkdir, rename, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { Numbers } from "./numbers";
import { DEPLOY, isStuck, OPERATOR } from "./operator";
import { DAY, startOfDay } from "./profiles";
import { PROVING } from "./proofs";
import { cleanJson, readSecret, redact } from "./secrets";
import type { PutBack, Store } from "./store";

const MIN = 60_000;
/** After this without a look, or a turn of the loop, something hangs. */
const SILENT_MS = 15 * MIN;
/**
 * A ticket whose every run is put back for this long gets nowhere. Each try is short, so this is
 * not how long a run may take: raising that limit must not hold this alert back (2026-12-19).
 */
const NOWHERE_MS = 190 * MIN;
/** A look that takes longer hangs. The others must not wait for it, nor a stop of the service. */
const LOOK_MS = 30_000;
/** An error can be of any length, and a chat does not take a message of any length. */
const MAX_WHAT = 500;
const MAX_LINES = 20;

export interface AlertsConfig {
  /** The file with the address of the chat channel's webhook, which is a secret. */
  urlFile: string;
  /** What has been told. */
  file: string;
  /**
   * A trouble is told when it has lasted this long, since many end by themselves,
   * and is over when it has been gone this long: one that comes and goes is one.
   */
  settleMinutes: number;
  /** Told when less than this is free on the disk of the state file. */
  minFreePercent: number;
}

/** Reads `dispatcher.alerts` from config/factory.yaml; throws naming the bad key. */
export function parseAlertsConfig(raw: unknown): AlertsConfig {
  const a = (raw ?? {}) as Record<string, unknown>;
  const path = (key: string): string => {
    const value = a[key];
    if (typeof value !== "string" || !/^\/[\w./-]+$/.test(value))
      throw new Error(`dispatcher.alerts.${key} is missing or not usable`);
    return value;
  };
  const whole = (key: string, max: number): number => {
    const value = a[key];
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max)
      throw new Error(`dispatcher.alerts.${key} must be a whole number from 1 to ${max}`);
    return value as number;
  };
  return {
    urlFile: path("url_file"),
    file: path("file"),
    settleMinutes: whole("settle_minutes", 24 * 60),
    minFreePercent: whole("min_free_percent", 90),
  };
}

interface Trouble {
  /** The same one has the same key, whatever else is said of it. */
  key: string;
  what: string;
  /** The document that settles it, from the repo's root. */
  runbook: string;
  /** Said at once, not after it has lasted: a result, which the next one may replace in minutes. */
  atOnce?: boolean;
}

/** One kind of trouble: what there is of it now. One that throws is a trouble itself. */
export type Look = () => Promise<Trouble[]>;

/** Thrown by a look that can say nothing for now, which is no trouble: what was told still counts. */
class NotNow extends Error {}

/** What a run that was put back met, as the dispatcher's log says it. */
const MET: Record<PutBack, string> = {
  no_room: "no node could take a worker",
  no_answer: "the forge or the tracker did not answer",
};

/** These pauses are part of the work, for a day. After that one has been forgotten. */
const PLANNED: readonly string[] = [OPERATOR, PROVING, DEPLOY];

export interface LooksOptions {
  store: Pick<Store, "overview" | "notHeld" | "putBack">;
  numbers: Pick<Numbers, "stopped">;
  stuckMs: number;
  minFreePercent: number;
  stateFile: string;
  /** `GET /proofs` and `GET /release` of this process: each has a `problem`. */
  proofs: () => Promise<Response>;
  release: () => Promise<Response>;
  /** What is wrong with the copies of the state file, or with the drill of the newest. */
  copies: (kind: "copy" | "drill") => Promise<string | null>;
  /** The secrets that are too old, or of which that is not known. */
  secrets: () => Promise<{ name: string; what: string }[]>;
  /** What systemd says that a unit is: `active`, `failed`, ... */
  unit: (name: string) => Promise<string>;
  /** What is wrong with the forge's copy of Bun and uv, as its writers left it (tool-mirror.ts). */
  toolMirror: () => Promise<string[]>;
  now?: () => number;
}

const REBUILD = "agent-factory-template-rebuild";

/** Everybody may ask systemd this. One that it does not know is `inactive`. */
export async function unitState(name: string, timeout = 10_000): Promise<string> {
  const p = Bun.spawn(["systemctl", "show", "-p", "ActiveState", "--value", name], {
    ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout },
    env: { PATH: process.env.PATH },
  });
  const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
  await p.exited;
  if (p.signalCode) throw new Error(`systemctl was ended (${p.signalCode}), it did not answer`);
  if (p.exitCode !== 0) throw new Error(`systemctl ended with ${p.exitCode}: ${err.trim()}`);
  return out.trim();
}

export function looksOf(o: LooksOptions): Record<string, Look> {
  const now = o.now ?? Date.now;
  const since = (at: number) => new Date(at).toISOString();
  const runbook = (name: string) => `docs/runbooks/${name}.md`;
  const problemIn = async (
    res: Response,
    key: string,
    says: string,
    book: string,
  ): Promise<Trouble[]> => {
    const { problem } = (await res.json()) as { problem?: unknown };
    if (problem !== null && typeof problem !== "string")
      throw new Error(`the answer ${res.status} does not say whether there is a problem`);
    return problem ? [{ key, what: `${says}: ${problem}`, runbook: runbook(book) }] : [];
  };
  return {
    jobs: async () =>
      o.store
        .overview(now() - DAY)
        .jobs.filter((j) => isStuck(j, now(), o.stuckMs))
        .map((j) => ({
          key: `stuck ${j.ticket}`,
          what: j.run
            ? `${j.ticket} is stuck: run ${j.run.id} has recorded nothing since ${since(j.run.at)} (${j.run.step ?? "before its first step"})`
            : `${j.ticket} is stuck: nothing has happened since ${since(j.since)}`,
          runbook: runbook("stuck-vm"),
        })),
    // Each try ends well before a run would count as stuck, so that look never sees these.
    waiting: async () =>
      o.store
        .putBack()
        .filter((j) => now() - j.since > NOWHERE_MS)
        .map((j) => ({
          key: `waiting ${j.ticket}`,
          what: `${j.ticket} gets nowhere: each of its runs since ${since(j.since)} was put back before an agent started, the last one because ${MET[j.result]}`,
          runbook: `${runbook("alerts")}#a-ticket-gets-nowhere`,
        })),
    // Until its ticket is given back to an agent, or for a week: a person may mend it without one.
    staging: async () =>
      o.store.notHeld(now() - 7 * DAY).map(({ ticket, result, what }) => ({
        key: `staging ${ticket}`,
        what:
          result === "failed"
            ? `${ticket} was merged, but on staging it doesn't do what was asked for, so its ticket is open again (shown for a week)`
            : `${ticket} was merged, but it couldn't be confirmed on staging that it does what was asked for (shown for a week): ${what}`,
        runbook: `${runbook("alerts")}#merged-work-does-not-hold-on-staging`,
      })),
    pauses: async () => {
      const { pauses, profiles } = o.store.overview(now() - DAY);
      return [
        ...pauses
          .filter((p) => !PLANNED.includes(p.source) || now() - p.since >= DAY)
          .map((p) => ({
            key: `pause ${p.source}`,
            what: `no new work since ${since(p.since)}, paused by ${p.source}: ${p.reason}`,
            runbook: "docs/troubleshooting.md#what-pauses-new-work",
          })),
        // Also one whose budget or allowance is used up, or that has to sign in again.
        // Each kind of pause is a trouble of its own: after a limit that ends by itself, one that
        // waits for somebody has to be told.
        ...profiles.paused.map((p) => ({
          key: `${p.credential ? "credential" : p.until === null ? "stopped profile" : "profile"} ${p.profile}`,
          what: `credential profile ${p.profile} is paused until ${p.credential ? "its credential is right" : p.until === null ? "somebody resumes it" : since(p.until)}: ${p.reason}`,
          runbook: runbook("credential-profiles"),
        })),
      ];
    },
    classes: async () =>
      [...o.numbers.stopped()].map(([name, tickets]) => ({
        key: `class ${name}`,
        what: `the ticket class ${name} takes no new runs: people rewrote or closed too many of its last pull requests (${tickets.join(", ")})`,
        runbook: `${runbook("daily-report")}#a-class-has-stopped`,
      })),
    rebuild: async () => {
      const book = runbook("vm-template");
      const state = await o.unit(`${REBUILD}.service`);
      // One that failed and is tried again has not been mended yet.
      if (state === "activating") throw new NotNow();
      const timer = await o.unit(`${REBUILD}.timer`);
      const watch = await o.unit(`${REBUILD}.path`);
      return [
        ...(state === "failed"
          ? [
              {
                key: "rebuild",
                what: "the last rebuild of the worker templates failed",
                runbook: book,
              },
            ]
          : []),
        ...(timer !== "active"
          ? [
              {
                key: "rebuild timer",
                what: `the timer of the template rebuild is ${timer || "unknown"}`,
                runbook: book,
              },
            ]
          : []),
        // What a run asks for would be built with the next weekly one, if at all.
        ...(watch !== "active"
          ? [
              {
                key: "rebuild watch",
                what: `nothing waits for the runs that ask for a new template: the path unit is ${watch || "unknown"}`,
                runbook: book,
              },
            ]
          : []),
      ];
    },
    // A broken copy is otherwise only a WARN in a journal, while every build and deploy
    // quietly downloads from GitHub again.
    mirror: async () =>
      (await o.toolMirror()).map((what) => ({
        key: `tool mirror ${what}`,
        what: `the forge's copy of Bun and uv: ${what}`,
        runbook: `${runbook("vm-template")}#the-forges-copy-of-bun-and-uv`,
      })),
    deployment: async () =>
      problemIn(await o.release(), "deployment", "main does not go live", "dispatcher-host"),
    proofs: async () => {
      // One for each that does not hold: under one key a proof that fails while another still
      // does is never told (graph, 2026-12-19, behind the agents' steps).
      const says = "the live proofs do not hold";
      const all = await problemIn(await o.proofs(), "proofs", says, "live-proofs");
      const failed = /: these do not hold: (.+)$/.exec(all[0]?.what ?? "")?.[1];
      // A proof that failed is a result, which the next set may replace in minutes: said at once.
      return failed
        ? failed.split(", ").map((name) => ({
            key: `proofs ${name}`,
            what: `${says}: ${name} does not hold`,
            runbook: runbook("live-proofs"),
            atOnce: true,
          }))
        : all;
    },
    copies: async () => {
      const book = runbook("state-copies");
      const [copy, drill] = await Promise.all([o.copies("copy"), o.copies("drill")]);
      return [
        ...(copy ? [{ key: "copy", what: `the state is not copied: ${copy}`, runbook: book }] : []),
        ...(drill
          ? [
              {
                key: "drill",
                what: `a copy of the state may be of no use: ${drill}`,
                runbook: book,
              },
            ]
          : []),
      ];
    },
    secrets: async () =>
      (await o.secrets()).map(({ name, what }) => ({
        key: `secret ${name}`,
        what: `the secret ${name} ${what}`,
        runbook: "docs/reference/secrets.md",
      })),
    disk: async () => {
      const { bavail, blocks } = await statfs(dirname(o.stateFile));
      const free = Math.floor((bavail / blocks) * 100);
      return free >= o.minFreePercent
        ? []
        : [
            {
              key: "disk",
              what: `only ${free} % is free on the disk with the state file`,
              runbook: `${runbook("alerts")}#the-disk-runs-low`,
            },
          ];
    },
  };
}

/** One trouble that was seen. */
interface Told {
  /** The look that found it. */
  of: string;
  /** What has been told of it; empty while it may still end by itself. */
  what: string;
  since: string;
  /** When it was first not there any more; null while it is. */
  gone: string | null;
}

/** What outlives a restart. */
interface Kept {
  troubles: Record<string, Told>;
  /** What has not got through yet, the oldest first. */
  outbox: string[];
  /** Which address has been shown to work, as a hash: the address is a secret. */
  channel: string;
  /** Up to when the daily reports reach; null before the first one. */
  reported: string | null;
}

/** Throws when the file is not one of ours: a time that is none would never be over. */
function readKept(raw: unknown): Kept {
  // One from before there were reports does not have the last.
  const { troubles, outbox, channel, reported = null } = (raw ?? {}) as Partial<Kept>;
  const isTime = (at: unknown) => typeof at === "string" && !Number.isNaN(Date.parse(at));
  if (
    !troubles ||
    (reported !== null && !isTime(reported)) ||
    !Array.isArray(outbox) ||
    typeof channel !== "string" ||
    !Object.values(troubles).every((t) => isTime(t.since) && (t.gone === null || isTime(t.gone)))
  )
    throw new Error("it does not have what it should");
  return { troubles, outbox, channel, reported };
}

export interface AlerterOptions {
  looks: Readonly<Record<string, Look>>;
  config: Pick<AlertsConfig, "urlFile" | "file" | "settleMinutes">;
  /** The daily report: at which hour of the day, in UTC, and what it says of a stretch of time. */
  report: { hour: number; of: (from: number, to: number) => string };
  /** Where the runbooks can be read. */
  docs: string;
  lastTurn: () => number | null;
  /** How long a look may take. */
  lookMs?: number;
  now?: () => number;
  log: (msg: string) => void;
}

/** In the chat's own markup, so that no text from outside can call everybody. */
const plain = (text: string) =>
  redact(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export class Alerter {
  private readonly began: number;
  private looked: number | null = null;
  /** Why the last message did not get through. */
  private unsent: string | null = null;
  private unkept = false;
  /** As in the file, which a full disk does not take: without this it would be told every minute. */
  private kept: Kept | null = null;

  constructor(private readonly o: AlerterOptions) {
    this.began = this.now();
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private async load(): Promise<Kept> {
    const none: Kept = { troubles: {}, outbox: [], channel: "", reported: null };
    const file = Bun.file(this.o.config.file);
    if (!(await file.exists())) return none;
    try {
      return readKept(await file.json());
    } catch (e) {
      // Then each is told once more, which is better than not at all.
      this.o.log(`alerts: ${this.o.config.file} cannot be read: ${(e as Error).message}`);
      return none;
    }
  }

  private async keep(kept: Kept): Promise<void> {
    const { file } = this.o.config;
    try {
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(`${file}.new`, `${cleanJson(kept, 2)}\n`);
      await rename(`${file}.new`, file);
      this.unkept = false;
    } catch (e) {
      this.unkept = true;
      throw e;
    }
  }

  /** What there is now, and which looks could not tell. */
  private async look() {
    const blind = new Set<string>();
    const { lookMs = LOOK_MS } = this.o;
    const late = async (): Promise<never> => {
      await setTimeout(lookMs, undefined, { ref: false });
      throw new Error(`no answer in ${lookMs / 1000} s`);
    };
    const all = await Promise.all(
      Object.entries(this.o.looks).map(async ([of, look]) => {
        try {
          return (await Promise.race([look(), late()])).map((t) => ({ ...t, of }));
        } catch (e) {
          blind.add(of);
          if (e instanceof NotNow) return [];
          const what = `cannot tell whether something is wrong with ${of}: ${(e as Error).message}`;
          return [{ key: `look ${of}`, what, runbook: "docs/runbooks/alerts.md", of: "look" }];
        }
      }),
    );
    return { troubles: all.flat(), blind };
  }

  /**
   * Puts the daily report with what waits, when its hour has come. It begins where
   * the last one ended, so one speaks for all the days on which nobody could make
   * any. The first is about a day.
   */
  private report(kept: Kept, at: number): Trouble[] {
    const { hour, of } = this.o.report;
    const today = startOfDay(at) + hour * 60 * MIN;
    const to = today <= at ? today : today - DAY;
    // Of a clock that was ahead once: until then there would be no report, and nobody would know.
    if (kept.reported !== null && Date.parse(kept.reported) > at) {
      this.o.log(`alerts: the last daily report is from ${kept.reported}, which has not come yet`);
      kept.reported = null;
    }
    const from = kept.reported === null ? to - DAY : Date.parse(kept.reported);
    if (from >= to) return [];
    try {
      kept.outbox.push(plain(of(from, to)));
      kept.reported = new Date(to).toISOString();
      this.o.log("alerts: the daily report is made");
      return [];
    } catch (e) {
      const what = `the daily report cannot be made: ${(e as Error).message}`;
      return [{ key: "report", what, runbook: "docs/runbooks/daily-report.md" }];
    }
  }

  /** Looks once, and tells what is new and what is over. */
  async turn(): Promise<void> {
    const { troubles, blind } = await this.look();
    this.kept ??= await this.load();
    const { troubles: told, outbox } = this.kept;
    const at = this.now();
    this.looked = at;
    troubles.push(...this.report(this.kept, at).map((t) => ({ ...t, of: "report" })));
    const tell = (line: string) => {
      this.o.log(`alerts: ${line}`);
      outbox.push(line);
    };
    const lasts = (since: string) => at - Date.parse(since) >= this.o.config.settleMinutes * MIN;
    for (const { key, what, runbook, of, atOnce } of troubles) {
      told[key] ??= { of, what: "", since: new Date(at).toISOString(), gone: null };
      const is = told[key];
      is.gone = null;
      if (is.what || (!atOnce && !lasts(is.since))) continue;
      // Half a sign at the cut would make a message that the chat never takes.
      is.what = redact(what)
        .slice(0, MAX_WHAT)
        .replace(/[\uD800-\uDBFF]$/, "");
      tell(`:red_circle: ${plain(is.what)} (<${this.o.docs}/${runbook}|what to do>)`);
    }
    for (const [key, is] of Object.entries(told)) {
      // Not seen is not over when nobody could look.
      if (blind.has(is.of) || troubles.some((t) => t.key === key)) continue;
      is.gone ??= new Date(at).toISOString();
      if (!lasts(is.gone)) continue;
      delete told[key];
      if (is.what) tell(`:large_green_circle: over since ${is.gone}: ${plain(is.what)}`);
    }
    await this.send(this.kept);
    // After it was sent: cut off in between, it is told twice and not never.
    await this.keep(this.kept);
  }

  /**
   * Posts what waits. An address that is new gets a message of its own first:
   * that it works has to be known before there is something to tell.
   */
  private async send(kept: Kept): Promise<void> {
    const before = this.unsent;
    try {
      const url = await readSecret(this.o.config.urlFile);
      const { protocol, hostname } = new URL(url);
      if (protocol !== "https:" && hostname !== "127.0.0.1")
        throw new Error("the webhook's address is not https");
      const channel = new Bun.CryptoHasher("sha256").update(url).digest("hex");
      if (channel !== kept.channel) {
        await this.post(url, "The factory's alerts come here from now on.");
        kept.channel = channel;
      }
      while (kept.outbox.length > 0) {
        await this.post(url, kept.outbox.slice(0, MAX_LINES).join("\n"));
        kept.outbox.splice(0, MAX_LINES);
      }
      this.unsent = null;
    } catch (e) {
      this.unsent = (e as Error).message;
      if (this.unsent !== before)
        this.o.log(`alerts: not told yet, and tried again every minute: ${this.unsent}`);
    }
  }

  private async post(url: string, text: string): Promise<void> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`the chat answered ${res.status}`);
  }

  /** The answer to `GET /health`: what nobody on this host could tell by itself. */
  health(): Response {
    const at = this.now();
    const turn = this.o.lastTurn();
    const problem =
      (this.unsent !== null && "alerts do not get through, the dispatcher's log says why") ||
      (this.unkept && "what was told cannot be saved, the dispatcher's log says why") ||
      (at - (this.looked ?? this.began) > SILENT_MS && "nothing looks for troubles any more") ||
      (turn !== null &&
        at - turn > SILENT_MS &&
        "the loop that works on tickets has stopped, or fails in every turn: the dispatcher's log says why") ||
      null;
    return Response.json({ problem }, { status: problem ? 503 : 200 });
  }

  /** Looks now and then every minute, until it is told to stop. */
  start(everyMs = MIN): () => Promise<void> {
    const over = new AbortController();
    const going = (async () => {
      while (!over.signal.aborted) {
        await this.turn().catch((e: Error) => this.o.log(`alerts: the look failed: ${e.message}`));
        // Rejects only when it is told to stop, and then leaves no timer that keeps the process.
        await setTimeout(everyMs, undefined, { signal: over.signal }).catch(() => {});
      }
    })();
    return async () => {
      over.abort();
      await going;
    };
  }
}
