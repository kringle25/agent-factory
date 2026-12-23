/**
 * Watches the CI of the target's protected branch (build-spec P6.4,
 * architecture section 9): two pull requests that are each green can be red
 * together. While it is red by the code, no new run starts, and one ticket says
 * what broke. Runs that are going end as usual and open pull requests are
 * followed. A repair of one is a new run and waits: its CI may be red by this.
 *
 * A run of that branch may skip jobs: a push does not test what its pull
 * request did already, and a nightly run does. So each kind of job is judged by
 * the newest run that had it, and a green run ends nothing that it skipped. A
 * pull request's runs do not count, for they may test a part only.
 */
import { type BranchRun, ForgeError, type Job } from "./forge";
import type { CodeForge, TicketTracker } from "./providers";
import { type RedCi, whyRed } from "./red-ci";
import type { RedJob, RedMain, RedNow, Store } from "./store";
import type { MainCi } from "./target";
import { TrackerError } from "./tracker";

export interface MainWatchOptions {
  store: Pick<Store, "redMain" | "beginRed" | "changeRed" | "endRed" | "forgiven">;
  forge: Pick<CodeForge, "branchRuns" | "jobs" | "log" | "fetch">;
  tracker: Pick<TicketTracker, "file" | "comment">;
  target: {
    name: string;
    /** The address of its repo on the forge. */
    url: string;
    ci: MainCi;
    gateJobs: RegExp;
    /** The tracker's id of the person who gets the ticket. */
    decider: string;
  };
  protectedBranch: string;
  /** What was merged after the one commit up to the other, newest first and at most so many. */
  merges: (
    after: string | null,
    to: string,
    most: number,
  ) => Promise<{ commit: string; title: string }[]>;
  now?: () => number;
  log: (msg: string) => void;
}

/** What broke longer ago was there before anybody watched, and its job may be gone by now. */
const FRESH_MS = 2 * 24 * 3_600_000;
/** A look that fails for longer than this is no hiccup: somebody has to hear of it. */
const BLIND_MS = 3_600_000;
/** The jobs that repeat others are left out before any is judged. */
const NONE = /(?!)/;
/** How many merges a ticket lists. */
const MERGES = 50;
/** As much of a title as a ticket's list needs. */
const TITLE = 200;

/** The parts of a split job are one kind: what failed in one may be in another the next time. */
export const kindOf = (job: string) => job.replace(/(?: *\(\d+\)|-\d+)$/, "");

const keyOf = (r: BranchRun) => `${r.id} ${r.updated}`;
const short = (commit: string) => commit.slice(0, 10);
const isGreen = (jobs: readonly Job[] | undefined) =>
  jobs?.every((j) => j.status === "success") ?? false;

interface Red {
  kind: string;
  run: BranchRun;
  why: RedCi;
}
const jobOf = ({ kind, run, why }: Red): RedJob => ({
  ...{ kind, run: run.id, what: why.what, links: why.links },
});
const whatOf = (red: RedNow) => red.jobs.map((j) => j.what).join("; ");

export class MainWatch {
  private readonly now: () => number;
  /** When the first look failed since the last that did not. */
  private blindSince: number | null = null;
  /** The jobs of each run that has ended, by kind, and why one is red. */
  private seen = new Map<string, { kinds: Map<string, Job[]>; whys: Map<string, RedCi | null> }>();

  constructor(private readonly o: MainWatchOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Looks once. While the forge or the tracker is away, the next look does it, up to BLIND_MS. */
  async pass(): Promise<void> {
    try {
      await this.look();
      this.blindSince = null;
    } catch (e) {
      this.blindSince ??= this.now();
      const passes = (e instanceof ForgeError || e instanceof TrackerError) && e.later;
      if (!passes || this.now() - this.blindSince >= BLIND_MS) throw e;
      this.o.log(`${this.o.protectedBranch}: its CI could not be followed: ${e.message}`);
    }
  }

  private async look(): Promise<void> {
    const { store, forge, target, log, protectedBranch } = this.o;
    const all = await forge.branchRuns(target.ci.workflow);
    // One that was cancelled says nothing: a newer merge took its place.
    const runs = all.filter((r) => r.status === "success" || r.status === "failure");
    const keys = new Set(runs.map(keyOf));
    for (const key of this.seen.keys()) if (!keys.has(key)) this.seen.delete(key);

    const was = store.redMain();
    const fresh = runs.filter((r) => r.at >= this.now() - FRESH_MS);
    const left: RedJob[] = [];
    // What was told of stays until it is green, however long that takes. A run
    // from before it failed cannot say so, also while the failed one runs again.
    for (const job of was?.jobs ?? []) {
      const since = runs.filter((r) => r.id >= job.run);
      const is = await this.stateOf(job.kind, since);
      if (is !== "green") left.push(is ? jobOf(is) : job);
    }
    const told = new Set(was?.jobs.map((j) => j.kind));
    const kinds = new Set<string>();
    for (const run of fresh) for (const kind of (await this.its(run)).kinds.keys()) kinds.add(kind);
    const reds: Red[] = [];
    for (const kind of kinds) {
      if (told.has(kind)) continue;
      const is = await this.stateOf(kind, runs);
      if (is !== null && is !== "green" && fresh.includes(is.run)) reds.push(is);
    }

    const now: RedNow = {
      jobs: [...left, ...reds.map(jobOf)],
      newest: Math.max(0, ...runs.map((r) => r.id)),
    };
    if (was && now.jobs.length === 0) return this.end(was);
    if (!was && reds.length > 0) await this.begin(now, reds, runs);
    if (was) {
      if (reds.length > 0) {
        log(`${protectedBranch} is red in more: ${reds.map((r) => r.kind).join(", ")}`);
        const links = reds.map((r) => r.why.links).join("\n");
        const about = reds.map((r) => `${r.run.id} ${r.kind}`).join("/");
        if (was.ticket) await this.say(was, about, `More has failed:\n\n${links}`);
      }
      this.keep({ ...was, ...now });
    }
    // Last, for new work has to stop also while the tracker is away.
    const red = store.redMain();
    if (red && !red.ticket) this.keep({ ...red, ticket: await this.file(red) });
  }

  private async its(run: BranchRun) {
    const { forge, target } = this.o;
    const key = keyOf(run);
    const known = this.seen.get(key);
    if (known) return known;
    const its = { kinds: new Map<string, Job[]>(), whys: new Map<string, RedCi | null>() };
    for (const job of await forge.jobs(run.id)) {
      if (job.status === "skipped") continue;
      if (target.gateJobs.test(job.name) || target.ci.ignoreJobs.test(job.name)) continue;
      const kind = kindOf(job.name);
      its.kinds.set(kind, [...(its.kinds.get(kind) ?? []), job]);
    }
    this.seen.set(key, its);
    return its;
  }

  /**
   * What the newest run that can tell says of a kind of job; null when none
   * can. A fault of the machines tells nothing. What only looks like one by
   * what a command printed is the code's when it comes twice in a row.
   */
  private async stateOf(kind: string, runs: readonly BranchRun[]): Promise<"green" | Red | null> {
    const forgiven = this.o.store.forgiven();
    let printed: Red | null = null;
    for (const run of runs) {
      const jobs = (await this.its(run)).kinds.get(kind);
      if (!jobs) continue;
      if (isGreen(jobs)) return "green";
      if (run.id <= forgiven) continue;
      const why = await this.why(kind, run, jobs);
      if (!why || (why.by === "machines" && !why.printed)) continue;
      const red = { kind, run, why };
      if (why.by === "code") return red;
      if (printed) return printed;
      printed = red;
    }
    return null;
  }

  private async why(kind: string, run: BranchRun, jobs: Job[]): Promise<RedCi | null> {
    const { whys } = await this.its(run);
    const known = whys.get(kind);
    if (known !== undefined) return known;
    const why = await whyRed(this.o.forge, jobs, NONE);
    whys.set(kind, why);
    if (why?.by === "machines")
      this.o.log(`${this.o.protectedBranch}: run ${run.id} failed by its machines: ${why.what}`);
    return why;
  }

  private async begin(now: RedNow, reds: Red[], runs: readonly BranchRun[]): Promise<void> {
    const first = reds.reduce((a, b) => (b.run.id < a.run.id ? b : a)).run;
    // What broke it came after the last run in which all of these were well.
    let after: string | null = null;
    for (const run of runs) {
      if (run.id >= first.id) continue;
      const { kinds } = await this.its(run);
      if (!now.jobs.every((j) => isGreen(kinds.get(j.kind)))) continue;
      after = run.commit;
      break;
    }
    const red = { ...now, run: first.id, commit: first.commit, after };
    const reason = this.reason({ ...red, ticket: null });
    this.o.store.beginRed(red, reason);
    this.o.log(`${reason}. No new work starts until it is green`);
  }

  private async end(was: RedMain): Promise<void> {
    const { store, log, protectedBranch } = this.o;
    const words = `\`${protectedBranch}\` is green again, and the factory takes on new work.`;
    // A tracker that is away holds back new work itself, so this can wait for it.
    if (was.ticket)
      await this.say(was, "green", words).catch((e) => {
        if (!(e instanceof TrackerError) || e.later) throw e;
        log(`${was.ticket} was not told that it is green again: ${e.message}`);
      });
    store.endRed("green");
    log(`${protectedBranch} is green again, new work goes on`);
  }

  private keep(red: RedMain): void {
    this.o.store.changeRed(red.id, red, this.reason(red));
  }

  private reason(red: Omit<RedMain, "id">): string {
    const told = red.ticket ? ` (${red.ticket})` : "";
    return `${this.o.protectedBranch} is red at ${short(red.commit)}${told}: ${whatOf(red)}`;
  }

  private async say(red: RedMain, about: string, body: string): Promise<void> {
    await this.o.tracker.comment(red.ticket as string, `red-main-${red.id}/${about}`, body);
  }

  /** The ticket that tells of it. The tracker makes one for it, however often it is asked. */
  private async file(red: RedMain): Promise<string> {
    const { tracker, target, protectedBranch, log } = this.o;
    const since = red.after
      ? `since \`${short(red.after)}\`, where these jobs were last green`
      : "up to it; no earlier run in which these jobs were green is known";
    // By its id too: a run that is run again can be green and red anew.
    const filed = await tracker.file(`red-main ${target.name} ${red.run}/${red.id}`, {
      title: `${target.name}: ${protectedBranch} is red: ${whatOf(red)}`.slice(0, TITLE),
      body: [
        `CI on \`${protectedBranch}\` is red at \`${short(red.commit)}\`, and it isn't a problem with the CI machines. The factory won't start any new runs until it's green again. Runs already in progress finish as usual.`,
        `## What failed\n\n${red.jobs.map((j) => j.links).join("\n")}`,
        `## What was merged\n\nNewest first, ${since}:\n\n${await this.merged(red)}`,
        "## What to do\n\nStart with the failed job's log. The cause isn't necessarily one of these merges: a job can also go red because of something outside the repo, such as a security advisory published after the last green run. Then fix it, or revert the merge that broke it. The pause ends on its own once the branch has a green run of the same jobs. The factory's runbook `red-main.md` explains how to find what broke it and how to end the pause by hand.",
      ].join("\n\n"),
      assignee: target.decider,
    });
    log(`${protectedBranch} is red: ${filed.key} says so`);
    return filed.key;
  }

  /** Each with its pull request by its full address: a bare number is another one elsewhere. */
  private async merged(red: RedMain): Promise<string> {
    const { forge, merges, target, log } = this.o;
    const which = `${red.after ? `${short(red.after)}..` : ""}${short(red.commit)}`;
    const how = `\`git log --first-parent ${which}\``;
    try {
      await forge.fetch();
      const all = await merges(red.after, red.commit, MERGES + 1);
      const linked = (title: string) =>
        title
          .slice(0, TITLE)
          .replace(/#(\d+)\b/g, (_, n) => `[${target.name} PR ${n}](${target.url}/pulls/${n})`);
      const list = all.slice(0, MERGES).map((m) => `- \`${m.commit}\` ${linked(m.title)}`);
      if (all.length > MERGES) list.push(`- And older ones, which are not listed here: ${how}`);
      return list.join("\n") || "- Nothing";
    } catch (e) {
      // It is tried again with the next look, and the ticket is better with the list.
      if (e instanceof ForgeError && e.later) throw e;
      log(`what was merged up to ${red.commit} could not be read: ${(e as Error).message}`);
      return `- It could not be read. In a clone: ${how}`;
    }
  }
}
