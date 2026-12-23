/**
 * What the factory did and how well, for each ticket class (build-spec P6.5,
 * docs/runbooks/daily-report.md): counted from what the store recorded, sent
 * once a day by the alerter, and shown in `/status`. A class whose work people
 * rewrite too often takes no new runs until a person opens it again.
 *
 * What is not known is said to be. Nothing here quotes a ticket or an agent: a
 * ticket is named by its key, and a cause by where the work stopped.
 */
import { ForgeError } from "./forge";
import { isStuck } from "./operator";
import { DAY } from "./profiles";
import type { CodeForge } from "./providers";
import {
  type Past,
  type PastEvent,
  PULL_CLOSED,
  PULL_GONE,
  type Pulled,
  type Store,
  type Used,
} from "./store";

const MIN = 60_000;
/** A chat message that nobody reads to its end tells nobody. */
const MAX_NAMED = 10;

export interface ReportConfig {
  /** The hour of the day, in UTC, at which the report of the day before it goes out. */
  hour: number;
  /** How many of a class's last tickets or pull requests its two rates are about. */
  last: number;
  /** A pull request counts as rewritten when people wrote more of its changed lines than this. */
  peoplePercent: number;
  /** A class of which more of the last ones were rewritten than this takes no new runs. */
  maxRewrittenPercent: number;
}

/** Reads `dispatcher.report` from config/factory.yaml; throws naming the bad key. */
export function parseReportConfig(raw: unknown): ReportConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  const whole = (key: string, min: number, max: number): number => {
    const v = r[key];
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max)
      throw new Error(`dispatcher.report.${key} must be a whole number from ${min} to ${max}`);
    return v as number;
  };
  return {
    hour: whole("hour", 0, 23),
    last: whole("last", 1, 100),
    peoplePercent: whole("people_percent", 1, 99),
    maxRewrittenPercent: whole("max_rewritten_percent", 1, 99),
  };
}

/** So many of so many, as a whole percentage; null of none, for that is not 0 %. */
const percent = (n: number, of: number): number | null =>
  of === 0 ? null : Math.round((n / of) * 100);

interface Share {
  n: number;
  of: number;
  percent: number | null;
}
const share = (n: number, of: number): Share => ({ n, of, percent: percent(n, of) });

/** What came of one class in a stretch of time. Tickets are named by their keys. */
export interface Did {
  /** A person has marked it ready, and nothing was missing. */
  taken: string[];
  /** Sent back, for something was missing. */
  sentBack: string[];
  /** Their pull request passed every check for the first time. */
  green: string[];
  /** Of those and the ones that did not, how many needed no second try. */
  firstTry: Share;
  /** From the ticket to green, on average over `green`. */
  minutesToGreen: number | null;
  merged: string[];
  closed: string[];
  blocked: { ticket: string; cause: string }[];
  /** A person took the ticket back. */
  takenBack: string[];
  /** How many runs each ticket took that ended in this time, on average. */
  runsPerTicket: number | null;
}

const isPullClosed = (reason: string | null) => reason === PULL_CLOSED || reason === PULL_GONE;

/**
 * Whether the ticket's first pull request was green without a second try, and
 * when that was settled. Null while it is not: a ticket that a person took back
 * before says nothing. Blocked before there is a pull request is no green either.
 */
function firstTry(jobs: readonly Past[]): { passed: boolean; at: number } | null {
  for (const { state, reason, commit, at } of jobs.flatMap((j) => j.events)) {
    // Merged before anybody looked: the forge lets nothing be merged that is not green.
    if (state === "in_review" || state === "done") return { passed: true, at };
    // What a person asks for before CI has ended says nothing of CI.
    if (state === "blocked" || (state === "follow_up" && commit !== null))
      return { passed: false, at };
    if (state === "closed" && isPullClosed(reason)) return { passed: false, at };
  }
  return null;
}

/** Where the work stopped that the event `at` blocked, in the factory's own words. */
function causeOf({ events }: Past, at: number): string {
  const before = events.slice(0, at);
  if (before.at(-1)?.step === "staging") return "does not hold on staging";
  if (before.at(-1)?.step === "recover" || before.at(-2)?.step === "recover")
    return "its dispatcher died on it";
  const was = before.findLast((e) => e.step === "state")?.state;
  if (was === "full_ci") return "CI";
  const run = before.findLast((e) => e.run !== null)?.run;
  if (run === undefined) return "before a run";
  // A run that is lost has failed as a whole, which is no step.
  const failed = before.findLast((e) => e.run === run && e.status === "failed" && e.step !== "run");
  return failed ? `the step ${failed.step}` : "its run";
}

const average = (all: readonly number[]): number | null =>
  all.length === 0 ? null : all.reduce((a, b) => a + b, 0) / all.length;

const unique = (tickets: string[]) => [...new Set(tickets)];

/** The jobs of each ticket, oldest first. */
function byTicket(past: readonly Past[]): Map<string, Past[]> {
  const all = new Map<string, Past[]>();
  for (const p of past) all.set(p.ticket, [...(all.get(p.ticket) ?? []), p]);
  return all;
}

/** What came of these jobs, all of one class, from then until before then. */
export function didIn(past: readonly Past[], from: number, to: number): Did {
  const isIn = (at: number) => at >= from && at < to;
  const states = past.flatMap((p) =>
    p.events.flatMap((e, i) => (e.step === "state" && isIn(e.at) ? [{ ...e, i, p }] : [])),
  );
  const came = (state: string, also: (e: (typeof states)[number]) => boolean = () => true) =>
    unique(states.filter((e) => e.state === state && also(e)).map((e) => e.p.ticket));
  const tickets = [...byTicket(past)].map(([ticket, jobs]) => {
    const isGreen = (e: PastEvent) => e.state === "in_review" || e.state === "done";
    const green = jobs.flatMap((j) => j.events).find(isGreen)?.at;
    // One that was sent back first has waited for its author and not for the factory.
    const ready = jobs.find((j) => j.events[0]?.state === "queued")?.created;
    return { ticket, green, ready, first: firstTry(jobs) };
  });
  const green = tickets.filter((t) => t.green !== undefined && isIn(t.green));
  const tried = tickets.flatMap((t) => (t.first && isIn(t.first.at) ? [t.first] : []));
  const ended = new Map<string, number>();
  for (const { state, p } of states)
    if (state === "done" || state === "blocked" || state === "closed")
      ended.set(
        p.ticket,
        past.reduce((n, j) => n + (j.ticket === p.ticket ? j.runs : 0), 0),
      );
  const waits = green.map((t) => (t.green as number) - (t.ready ?? (t.green as number)));
  const minutes = average(waits.map((ms) => ms / MIN));
  const perTicket = average([...ended.values()]);
  return {
    // The first state of a job is how it came in; a later "queued" is another try.
    taken: came("queued", (e) => e.i === 0),
    sentBack: came("needs_spec"),
    green: green.map((t) => t.ticket),
    firstTry: share(tried.filter((t) => t.passed).length, tried.length),
    minutesToGreen: minutes === null ? null : Math.round(minutes),
    merged: came("done"),
    closed: came("closed", (e) => isPullClosed(e.reason)),
    blocked: states.flatMap((e) =>
      e.state === "blocked" ? [{ ticket: e.p.ticket, cause: causeOf(e.p, e.i) }] : [],
    ),
    takenBack: came("closed", (e) => !isPullClosed(e.reason)),
    runsPerTicket: perTicket === null ? null : Math.round(perTicket * 10) / 10,
  };
}

/** How a class does, over its last few. */
export interface Rates {
  /** Of the last tickets: green at the first try. */
  firstTry: Share;
  /** Of the last pull requests that ended: closed without a merge, or changed much by people. */
  rewritten: Share & { pulls: string[] };
  /** Of how many of those it is not known what people changed. */
  unread: number;
  /** Those that were merged with much changed by people, and are no case of the benchmark yet. */
  noCase: string[];
}

/** How the tickets did that the factory proposed, of one class, the last few. */
export interface Proposed {
  proposed: number;
  /** Work began on them just as they were proposed, or after a person had changed them. */
  asTheyWere: number;
  changed: number;
  /** Proposed, and no work begun on them yet. */
  notBegun: number;
  /** Of the pull requests of both: merged much as they were, against rewritten or closed. */
  good: Share;
  /** Begun, and what became of their work is not known yet: not in `good`. */
  unknown: number;
}

export interface NumbersOptions {
  store: Pick<Store, "past" | "pulled" | "openAgain" | "overview" | "used" | "proposed">;
  config: ReportConfig;
  /** The ticket classes that a run is set up for. */
  classes: readonly string[];
  /** The tickets that the benchmark has a case from. */
  cases: readonly string[];
  stuckMs: number;
  /** When the loop last went round; null while it is off. */
  lastTurn: () => number | null;
  now?: () => number;
}

export class Numbers {
  constructor(private readonly o: NumbersOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private isRewritten({ closed, lines }: Pulled): boolean {
    if (closed || !lines) return closed;
    const { factory, people } = lines;
    // Cut to whole percent, 30.4 would not be more than 30.
    return people * 100 > this.o.config.peoplePercent * (factory + people);
  }

  /** Those of one class whose outcome is known, the last few. */
  private rewrittenOf(pulled: readonly Pulled[], name: string): Omit<Rates, "firstTry"> {
    const last = pulled.filter((p) => p.class === name).slice(-this.o.config.last);
    const known = last.filter((p) => p.closed || p.lines);
    const bad = known.filter((p) => this.isRewritten(p));
    return {
      rewritten: { ...share(bad.length, known.length), pulls: bad.map((p) => p.ticket) },
      unread: last.length - known.length,
      // One that was closed has no fix to judge by.
      noCase: bad
        .filter((p) => !p.closed && !this.o.cases.includes(p.ticket))
        .map((p) => `${p.ticket} (${p.pull})`),
    };
  }

  /**
   * The classes that take no new runs, with the tickets that are why. Counted
   * against a full number of pull requests from the start: once there are too
   * many rewritten ones, good ones that follow cannot make up for them.
   */
  stopped(): Map<string, string[]> {
    const pulled = this.o.store.pulled();
    const { last, maxRewrittenPercent: max } = this.o.config;
    const all = new Map<string, string[]>();
    for (const name of new Set(pulled.map((p) => p.class))) {
      const { pulls } = this.rewrittenOf(pulled, name).rewritten;
      if (pulls.length * 100 > max * last) all.set(name, pulls);
    }
    return all;
  }

  /** A person takes that back: what ended before now does not count any more. False when it was open. */
  openAgain(name: string): boolean {
    const was = this.stopped().has(name);
    if (was) this.o.store.openAgain(name);
    return was;
  }

  private all(): { past: Past[]; names: string[] } {
    const past = this.o.store.past();
    // One that is not set up any more has a history all the same.
    return { past, names: unique([...this.o.classes, ...past.map((p) => p.class)]) };
  }

  private rates(past: readonly Past[], pulled: readonly Pulled[], name: string): Rates {
    const tried = [...byTicket(past).values()]
      .flatMap((jobs) => firstTry(jobs) ?? [])
      .sort((a, b) => a.at - b.at)
      .slice(-this.o.config.last);
    return {
      firstTry: share(tried.filter((t) => t.passed).length, tried.length),
      ...this.rewrittenOf(pulled, name),
    };
  }

  private proposedOf(pulled: readonly Pulled[], name: string): Proposed {
    const its = this.o.store
      .proposed()
      .filter((p) => p.class === name)
      .slice(-this.o.config.last);
    const begun = its.filter((p) => p.taken !== null).map((p) => p.ticket);
    const known = pulled.filter((p) => begun.includes(p.ticket) && (p.closed || p.lines));
    const asTheyWere = its.filter((p) => p.taken === "as_it_was").length;
    return {
      ...{ proposed: its.length, asTheyWere, changed: begun.length - asTheyWere },
      notBegun: its.length - begun.length,
      good: share(known.filter((p) => !this.isRewritten(p)).length, known.length),
      unknown: begun.length - known.length,
    };
  }

  /** For `/status`: each class over the last 30 days, and how its last few went. */
  status() {
    const { past, names } = this.all();
    const pulled = this.o.store.pulled();
    const stopped = this.stopped();
    const now = this.now();
    return names.map((name) => {
      const its = past.filter((p) => p.class === name);
      const { firstTry: first, rewritten, unread } = this.rates(its, pulled, name);
      const did = didIn(its, now - 30 * DAY, now + 1);
      const p = this.proposedOf(pulled, name);
      return {
        class: name,
        /** Why it takes no new runs. */
        stopped: stopped.has(name) ? { rewritten: stopped.get(name) } : null,
        /** Ever. */
        tickets: byTicket(its).size,
        last_30_days: {
          taken: did.taken.length,
          sent_back: did.sentBack.length,
          green: did.green.length,
          green_first_try: did.firstTry,
          minutes_to_green: did.minutesToGreen,
          merged: did.merged.length,
          closed_unmerged: did.closed.length,
          blocked: did.blocked,
          taken_back: did.takenBack.length,
          runs_per_ticket: did.runsPerTicket,
        },
        last: { green_first_try: first, rewritten, people_unknown: unread },
        /** The last tickets that the factory proposed. */
        proposed: {
          ...{ tickets: p.proposed, begun_as_they_were: p.asTheyWere, begun_changed: p.changed },
          not_begun: p.notBegun,
          merged_as_they_were: p.good,
          outcome_unknown: p.unknown,
        },
      };
    });
  }

  /** The report of that time, for the chat. */
  report(from: number, to: number): string {
    const { past, names } = this.all();
    const pulled = this.o.store.pulled();
    const stopped = this.stopped();
    return [
      `:bar_chart: *The factory from ${minute(from)} to ${minute(to)} UTC*`,
      ...names.flatMap((name) => {
        const its = past.filter((p) => p.class === name);
        const rates = this.rates(its, pulled, name);
        return [
          ...this.classLines(name, its, didIn(its, from, to), rates, stopped.get(name)),
          ...proposedLine(this.proposedOf(pulled, name)),
        ];
      }),
      ...usageLines(this.o.store.used(from, to)),
      this.nowLine(),
    ].join("\n");
  }

  private classLines(name: string, its: Past[], did: Did, rates: Rates, stop?: string[]): string[] {
    const head = `*${name}*`;
    if (its.length === 0) return [`${head}: no ticket yet`];
    const { taken, sentBack, green, merged, closed, blocked, takenBack } = did;
    const isQuiet = [taken, sentBack, green, merged, closed, blocked, takenBack].every(
      (l) => l.length === 0,
    );
    const { firstTry: first, rewritten, unread, noCase } = rates;
    const lines = [
      isQuiet ? `${head}: nothing happened` : `${head}: ${count(taken.length, "ticket")} taken on`,
      sentBack.length > 0 && `• sent back, for something was missing: ${named(sentBack)}`,
      green.length > 0 &&
        `• green: ${named(green)}, ${hours(did.minutesToGreen ?? 0)} after the ticket on average`,
      merged.length > 0 && `• merged: ${named(merged)}`,
      closed.length > 0 && `• closed without a merge: ${named(closed)}`,
      blocked.length > 0 && `• blocked: ${named(blocked.map((b) => `${b.ticket} (${b.cause})`))}`,
      takenBack.length > 0 && `• taken back by a person: ${named(takenBack)}`,
      did.runsPerTicket !== null && `• runs for each ticket that ended: ${did.runsPerTicket}`,
      `• green at the first try: ${ofLast(first, "ticket")}`,
      `• rewritten or closed by people: ${ofLast(rewritten, "pull request")}${
        unread > 0 ? `, and of ${unread} more that is not known` : ""
      }`,
      noCase.length > 0 &&
        `• rewritten, and no case of the benchmark yet: ${named(noCase)}; \`bun run benchmark:draft <the number>\` begins one`,
      stop && `• :no_entry: it takes no new runs, because too much was rewritten: ${named(stop)}`,
    ];
    return lines.filter((l) => typeof l === "string");
  }

  private nowLine(): string {
    const now = this.now();
    const { jobs, pauses, profiles } = this.o.store.overview(now);
    if (this.o.lastTurn() === null) return "Now: the loop is off, so no ticket is worked on";
    const queued = jobs.filter((j) => j.state === "queued").length;
    const reviewed = jobs.filter((j) => j.state === "in_review").length;
    const stuck = jobs.filter((j) => isStuck(j, now, this.o.stuckMs)).map((j) => j.ticket);
    const paused = [...pauses.map((p) => p.source), ...profiles.paused.map((p) => p.profile)];
    return [
      `Now: ${queued} waiting, ${reviewed} in review, ${jobs.length - queued - reviewed} being worked on`,
      ...(stuck.length > 0 ? [`stuck: ${named(stuck)}`] : []),
      ...(paused.length > 0 ? [`paused by ${named(paused)}`] : []),
    ].join("; ");
  }
}

const minute = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const hours = (minutes: number) =>
  minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
const named = (all: readonly string[]) =>
  all.length > MAX_NAMED
    ? `${all.slice(0, MAX_NAMED).join(", ")} and ${all.length - MAX_NAMED} more`
    : all.join(", ");
const ofLast = ({ n, of, percent: p }: Share, what: string) =>
  p === null ? `no ${what} to count yet` : `${n} of the last ${count(of, what)} (${p} %)`;

function proposedLine(p: Proposed): string[] {
  const { proposed, asTheyWere, changed, notBegun, good, unknown } = p;
  if (proposed === 0) return [];
  // Not accepted yet, or not at all: a person wrote the ticket another way.
  const waiting = notBegun > 0 ? `, ${notBegun} not taken` : "";
  const how = `${asTheyWere} begun as proposed, ${changed} changed first${waiting}`;
  // What is not known is said, so that the share does not read as all of them.
  const notKnown = unknown > 0 ? `, and of ${unknown} it is not known yet` : "";
  const merged =
    good.percent === null ? "" : `; merged much as they were: ${good.n} of ${good.of}${notKnown}`;
  const onlyUnknown =
    good.percent === null && unknown > 0
      ? `; of ${unknown} it is not known yet what became of the work`
      : "";
  return [`• of the last ${count(proposed, "ticket")} proposed: ${how}${merged}${onlyUnknown}`];
}

function usageLines(used: readonly Used[]): string[] {
  if (used.length === 0) return ["*Agents*: no calls"];
  const some = (n: number) => n.toLocaleString("en-US");
  return used.map((u) => {
    const cost = u.costUsd === null ? "no cost named" : `${u.costUsd.toFixed(2)} USD`;
    const blanks = [
      ...(u.unknown > 0 ? [`${u.unknown} did not say what they used`] : []),
      ...(u.costUsd !== null && u.uncosted > 0 ? [`${u.uncosted} named no cost`] : []),
    ];
    const all = [count(u.calls, "call"), `${some(u.inputTokens)} tokens in`];
    return `*${u.profile}*: ${[...all, `${some(u.outputTokens)} out`, cost, ...blanks].join(", ")}`;
  });
}

export interface ReadPeopleOptions {
  store: Pick<Store, "toRead" | "readPull">;
  forge: Pick<CodeForge, "commits">;
  /** The address that the factory's own commits are by. */
  self: string;
  log: (msg: string) => void;
}

/**
 * Reads of each merged pull request how many of its changed lines were written
 * by the factory and how many by people, and keeps it. A commit is by whom its
 * author is: what people put into one of the factory's own is not seen.
 */
export async function readPeople({ store, forge, self, log }: ReadPeopleOptions): Promise<void> {
  let failed: { e: unknown } | null = null;
  for (const { id, ticket, pull } of store.toRead()) {
    const never = (why: string) => {
      log(`${ticket}: what people changed in its pull request ${pull} is not known: ${why}`);
      store.readPull(id, why);
    };
    try {
      // What a merge of the protected branch brings along is nobody's work on this.
      const made = (await forge.commits(pull)).filter((c) => !c.isMerge);
      // Something was merged, so that is no answer, and nobody's work would look good.
      if (made.length === 0) {
        never("the forge names no commit of it");
        continue;
      }
      const lines = { factory: 0, people: 0 };
      for (const c of made)
        lines[c.by.toLowerCase() === self.toLowerCase() ? "factory" : "people"] += c.lines;
      store.readPull(id, lines);
    } catch (e) {
      // A forge that does not answer, or refuses the factory, is asked again, and for the others now.
      if (e instanceof ForgeError && !e.later && !e.refused) never(e.message);
      else {
        // Only the first is thrown, and another may be of another kind.
        log(`${ticket}: its pull request ${pull} could not be read: ${(e as Error).message}`);
        failed ??= { e };
      }
    }
  }
  if (failed) throw failed.e;
}
