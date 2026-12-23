/**
 * Checks merged work again once it is deployed to staging (architecture
 * section 4, step 17): the test of each acceptance criterion is run once more,
 * in a new worker, on the commit that staging runs. Other work may have been
 * merged around it since, and nobody has tried the two together but CI.
 *
 * The tests start the app on their own, so staging's settings and data are not
 * part of them. When they pass and the target names a staging site, a criterion
 * whose test can run against a deployed site runs once more, against the site
 * itself, in the same worker: only then may it reach the site, through the
 * factory's recheck allowlist. A criterion whose test cannot is said to be
 * unchecked there, never held.
 *
 * Where a criterion does not hold any more, the job goes to a person and its
 * ticket is open again. No agent has a part in this, so no credential is given.
 */
import { type AsideOptions, inWorker, messageOf, prepareAt, sayOn, type Which } from "./aside";
import { inUnit } from "./checks";
import { type Past, startServices } from "./confine";
import { type NotPassed, type ShownBy, whatFails } from "./evidence";
import { commitsSince } from "./mirror";
import type { CodeForge, TicketTracker } from "./providers";
import { recheckRules } from "./proxmox/network-plan";
import { NoRoom, type Worker } from "./proxmox/workers";
import type { Review } from "./review";
import { type Job, RED_MAIN, type Rechecked, type Store, type ToDo } from "./store";
import type { StagingConfig } from "./target";
import { ToolchainDrift } from "./toolchain";

const MIN = 60_000;
/** How often one is begun before a person has to look. */
const MAX_TRIES = 4;
const WAIT = { drift: 60 * MIN, other: 10 * MIN };

/** What it takes to run tests of the target on a commit, in a worker of their own. */
export interface TryOptions extends AsideOptions {
  target: AsideOptions["target"] & {
    services: string;
    past: Past;
    browserTests: readonly string[];
  };
  /** The commit is of the past, as the benchmark's are, and gets what the target says they need. */
  ofPast?: boolean;
  /** In the place of all that is done in the worker, for a test. */
  tryIn?: () => Promise<NotPassed>;
}

export interface RecheckOptions extends TryOptions {
  store: Store;
  forge: Pick<CodeForge, "pull" | "headOf" | "fetch" | "checks">;
  tracker: Pick<TicketTracker, "comment">;
  /** Asks for new templates; asking twice builds them once. */
  rebuild: (why: string) => Promise<void>;
  target: TryOptions["target"] & { staging: StagingConfig };
  now?: () => number;
  /** In the place of `onTheSite`, for a test; what decides whether it is asked stays. */
  trySite?: (worker: Worker, criteria: readonly ShownBy[]) => Promise<OnSite>;
}

const short = (commit: string) => commit.slice(0, 10);

/** Something landed after the commit that was checked: tried again on that, as no try. */
class StagingMoved extends Error {}

/**
 * Does something with a commit, in a worker that is gone afterwards. The target
 * is set up in it and its services run. `onto` is what the protected branch is
 * at there, when that is not the commit itself.
 */
export const onWorker = <T>(
  o: TryOptions,
  at: Which & { onto?: string },
  act: (worker: Worker) => Promise<T>,
  stopping: AbortSignal,
): Promise<T> =>
  inWorker(o, at, stopping, async (vm) => {
    if (!o.tryIn) {
      await prepareAt(o, at, vm);
      const said = (what: string) => o.log(`${at.run}: ${what}`);
      const then = o.ofPast ? { ...o.target.past, said } : undefined;
      await startServices(o.workers.pve, vm.worker, o.target.services, then);
    }
    return act(vm.worker);
  });

/**
 * Runs these tests on a commit, in a worker that is gone afterwards, and says
 * which do not pass. Throws when that could not be found out.
 */
export function tryOn(
  o: TryOptions,
  of: Which & { criteria: readonly ShownBy[] },
  stopping: AbortSignal,
): Promise<NotPassed> {
  const { browserTests, work } = o.target;
  const { evidence: config } = work;
  const act = (worker: Worker) =>
    whatFails({ pve: o.workers.pve, worker, config, browserTests }, of.criteria);
  return onWorker(o, of, o.tryIn ?? act, stopping);
}

/** What came of a criterion's test on the staging site itself. */
export interface OnSite {
  /** They ran against the site, and it does not do what was asked for. */
  failed: string[];
  /** They did not get as far as that: the worker, or the tests themselves, may be why. */
  unrun: string[];
  /** The tests that ran against the site, by criterion; they held there when nothing above is said. */
  checked: string[];
  /** Tests that cannot run against a deployed site, by criterion, so the site was not asked. */
  notOnSite: string[];
}

const criterionLabel = (c: ShownBy) => `criterion ${c.criterion} ("${c.name}" in \`${c.path}\`)`;

/**
 * Exits 0 once the app answers its health address `$1` from inside the worker with a 2xx, and 1
 * with the last answer when it has not after `$2` tries (20) `$3` seconds apart (3). Only the
 * app's own 2xx counts: a proxy's 404, an access list's 403, a challenge or a redirect to a
 * maintenance page is not the app. The firewall compiles a rule on its own cycle, so the way
 * may open some seconds after it is posted; a site that is down or being deployed is not this
 * work's doing either way.
 */
export const REACH = `last=""
for _ in $(seq 1 "\${2:-20}"); do
  last=$(U="$1" bun -e 'try { const r = await fetch(process.env.U, { redirect: "manual", signal: AbortSignal.timeout(5000) }); console.log(\`status \${r.status}\`); process.exit(r.ok ? 0 : 1) } catch (e) { console.log(String(e)); process.exit(1) }' 2>&1) && exit 0
  sleep "\${3:-3}"
done
echo "the last answer: \${last:-none}"
exit 1`;

/** What the site step does in the worker; the real ones, or a test's. */
export interface SiteIo {
  run: typeof inUnit;
  fails: typeof whatFails;
}
const REAL_IO: SiteIo = { run: inUnit, fails: whatFails };

/**
 * The criteria's tests again, on the staging site itself, in the worker that just passed them
 * locally. Only the tests the target says can run against a deployed site are asked; the
 * worker reaches the site only from here on, through the factory's recheck allowlist. Throws
 * when that could not be found out: whether a test can run there, or whether the site answers.
 */
export async function onTheSite(
  o: Pick<RecheckOptions, "workers" | "target" | "log">,
  worker: Worker,
  criteria: readonly ShownBy[],
  io: SiteIo = REAL_IO,
): Promise<OnSite> {
  const { site } = o.target.staging;
  if (!site) throw new Error("the target names no staging site to check");
  const { pve } = o.workers;
  const said = (what: string) => o.log(`${worker.name}: on the staging site: ${what}`);
  // Exit 0 is yes and 1 is no. Anything else, or no answer in time, is not knowing.
  const canRun = new Map<string, boolean>();
  for (const path of new Set(criteria.map((c) => c.path))) {
    const ended = await io.run({ pve, worker }, site.capable, 2, path);
    if (ended.isLate || (ended.code !== 0 && ended.code !== 1))
      throw new Error(
        `whether \`${path}\` can run against the staging site is not known: ${ended.isLate ? "no answer in time" : `it ended with ${ended.code}`}${ended.said ? `: ${ended.said}` : ""}`,
      );
    if (ended.code === 1)
      said(`\`${path}\` cannot run there${ended.said ? `: ${ended.said}` : ""}`);
    canRun.set(path, ended.code === 0);
  }
  const can = criteria.filter((c) => canRun.get(c.path));
  const notOnSite = [...new Set(criteria.filter((c) => !canRun.get(c.path)).map(criterionLabel))];
  const checked = [...new Set(can.map(criterionLabel))];
  // No way to the site is opened when no test would use it.
  if (can.length === 0) return { failed: [], unrun: [], checked, notOnSite };
  const rules = `/nodes/${worker.node}/qemu/${worker.vmid}/firewall/rules`;
  for (const rule of recheckRules(o.workers.net)) await pve.post(rules, rule);
  said(`opened the way to ${site.url} on vm ${worker.vmid}`);
  const answers = async () => {
    const ended = await io.run({ pve, worker }, REACH, 3, `${site.url}${site.health}`);
    if (ended.code !== 0 || ended.isLate)
      throw new Error(`the staging site (${site.url}) did not answer the worker: ${ended.said}`);
  };
  await answers();
  const found = await io.fails(
    { pve, worker, config: { test: site.test, minutes: site.minutes }, browserTests: [] },
    can,
  );
  // A site that went down while they ran fails tests that are not at fault.
  if (found.failed.length > 0) await answers();
  said(
    `${can.length} tests: ${found.failed.length} failed, ${found.unrun.length + found.gone.length} did not run`,
  );
  // A test no longer there is a test that did not look, here as anywhere.
  return { failed: found.failed, unrun: [...found.unrun, ...found.gone], checked, notOnSite };
}

/**
 * The criteria's tests on the commit staging runs, then, when they all pass and the target has
 * a staging site the factory may reach, on the site itself, in the same worker.
 */
function recheckOn(
  o: RecheckOptions,
  of: Which & { criteria: readonly ShownBy[] },
  stopping: AbortSignal,
): Promise<{ local: NotPassed; site: OnSite | null }> {
  const { browserTests, work } = o.target;
  const wantsSite =
    o.target.staging.site !== undefined && o.workers.net.recheckAllowlist.length > 0;
  const onSite = o.trySite ?? ((worker, criteria) => onTheSite(o, worker, criteria));
  const act = async (worker: Worker) => {
    const local = o.tryIn
      ? await o.tryIn()
      : await whatFails(
          { pve: o.workers.pve, worker, config: work.evidence, browserTests },
          of.criteria,
        );
    const clean = local.failed.length + local.unrun.length + local.gone.length === 0;
    return { local, site: clean && wantsSite ? await onSite(worker, of.criteria) : null };
  };
  return onWorker(o, of, act, stopping);
}

/** What the held result says of the site: what held there, and what was never asked. */
function siteNote(site: OnSite | null, url: string | undefined): string {
  if (!url) return "";
  if (!site) return `\n\nNot checked on the staging site (${url}): the factory opens no way to it.`;
  const lines = [];
  if (site.checked.length > 0)
    lines.push(`On the staging site (${url}) these held too: ${site.checked.join(", ")}.`);
  if (site.notOnSite.length > 0)
    lines.push(
      `Not checked on the staging site (${url}), for their tests cannot run against a deployed site: ${site.notOnSite.join(", ")}.`,
    );
  return lines.map((l) => `\n\n${l}`).join("");
}

export class Rechecker {
  private readonly now: () => number;
  private readonly stopping = new AbortController();
  private going: Promise<void> | null = null;

  constructor(private readonly o: RecheckOptions) {
    this.now = o.now ?? Date.now;
  }

  /**
   * Tells what came of the last ones, and begins the next that is due. One at
   * a time: new work has the first claim on the cluster.
   */
  async pass(): Promise<void> {
    try {
      await this.tell();
    } finally {
      // It needs no tracker.
      await this.beginNext();
    }
  }

  private async beginNext(): Promise<void> {
    const { store } = this.o;
    if (this.going || this.stopping.signal.aborted) return;
    // Whatever else holds back new work is in the way of this too. A red branch
    // is not: this work is merged, and may be what broke it.
    if (store.pauses().some((p) => p.source !== RED_MAIN)) return;
    for (const it of store.toRecheck()) {
      const { job } = it;
      // Also where each try ended the dispatcher itself.
      if (it.tries >= MAX_TRIES) {
        this.end(job, "unknown", `It was started ${it.tries} times and never finished.`);
        continue;
      }
      let why = "Staging is not known to have run the merge";
      const commit = await this.deployed(job).catch((e) => {
        why = messageOf(e);
        this.o.log(`${job.ticket}: cannot tell whether staging runs it: ${why}`);
        return null;
      });
      if (this.stopping.signal.aborted) return;
      if (commit) {
        this.going = this.check(it, commit)
          // Only a state file that takes nothing: the claim runs out, and it is begun anew.
          .catch((e) => this.o.log(`${job.ticket}: checking it on staging: ${messageOf(e)}`))
          .finally(() => {
            this.going = null;
          });
        return;
      }
      if (this.isLate(job)) this.end(job, "unknown", `${why}.`);
    }
  }

  /** Ends the one that is going. It is begun anew after the next start. */
  async stop(): Promise<void> {
    this.stopping.abort(new Error("the dispatcher was stopped"));
    await this.ended();
  }

  /** Until the one that is going has ended, if there is one. */
  async ended(): Promise<void> {
    await this.going;
  }

  private isLate(job: Job): boolean {
    return this.now() - job.since >= this.o.target.staging.waitMs;
  }

  private end(job: Job, result: Rechecked, what: string): void {
    this.o.store.endRecheck(job.id, result, what);
    this.o.log(`${job.ticket}: checked again on staging: ${result}, ${what.split("\n")[0]}`);
  }

  /**
   * The newest commit that staging is known to have run with the job's merge
   * in it; null while there is none. The merge's own may never be checked: the
   * next merge ends its CI run.
   */
  private async deployed(job: Job): Promise<string | null> {
    const { forge, mirror, protectedBranch, target } = this.o;
    const { mergeCommit } = await forge.pull(job.pull as number);
    if (!mergeCommit) throw new Error(`the forge does not name the merge of PR ${job.pull}`);
    const head = await forge.headOf(protectedBranch);
    if (!head) throw new Error(`there is no branch ${protectedBranch}`);
    await forge.fetch();
    for (const commit of await commitsSince(mirror, mergeCommit, head))
      if ((await forge.checks(commit, [target.staging.check])).state === "passed") return commit;
    return null;
  }

  /**
   * Throws StagingMoved when anything landed on the branch after `commit`. Staging is known to
   * run a commit only once its check has passed, which comes after the deploy begins, so while
   * a later one is there the site may have served it, or half of it, while the tests ran.
   */
  private async nothingLanded(commit: string): Promise<void> {
    const { forge, mirror, protectedBranch } = this.o;
    const head = await forge.headOf(protectedBranch);
    if (!head) throw new Error(`there is no branch ${protectedBranch}`);
    await forge.fetch();
    const later = (await commitsSince(mirror, commit, head)).filter((c) => c !== commit);
    if (later.length > 0)
      throw new StagingMoved(
        `${short(later[0] as string)} landed after ${short(commit)}, so which of them the staging site served while its tests failed is not known`,
      );
  }

  /** The tests that showed the job's criteria before it was merged. */
  private criteriaOf(job: Job): ShownBy[] {
    const { store } = this.o;
    // The newest review of what is in its pull request: a job that only carried on an earlier
    // job's (another go that CI judged again, on 2026-12-19) reviewed nothing itself.
    const jobs = [
      job,
      ...store
        .jobsOf(job.ticket)
        .filter((j) => j.id < job.id)
        .reverse(),
    ];
    // Only a review whose work went to the forge: one that was stopped before its push holds
    // tests of a change that was never merged.
    // The last review before the last push, or before a run that took over a pull request a lost
    // run had pushed (its push was recorded in a state that was not restored).
    const reviewOf = (j: Job) => {
      const events = store.events(j.id);
      const pushed = events.findLastIndex(
        (e) =>
          (e.step === "push" && e.status === "done") ||
          (e.step === "run" && e.data?.result === "took_over"),
      );
      if (pushed < 0) return undefined;
      return events.slice(0, pushed).findLast((e) => e.step === "review" && e.status === "done")
        ?.data;
    };
    const review = jobs
      .filter((j) => j.id === job.id || (job.pull !== null && j.pull === job.pull))
      .map(reviewOf)
      .find((r) => r !== undefined) as Review | undefined;
    return (review?.criteria ?? []).flatMap(({ criterion, shown }) =>
      shown.map(({ path, name }) => ({ criterion, path, name })),
    );
  }

  private async check({ job, begun, tries }: ToDo, commit: string): Promise<void> {
    const { store, workers, log } = this.o;
    const criteria = this.criteriaOf(job);
    // As for one that was taken over after a restore.
    if (criteria.length === 0)
      return this.end(job, "unknown", "Nothing here says which tests show its criteria.");
    const { maxRunMinutes } = workers.cfg;
    const run = `${job.ticket.toLowerCase()}-${job.id}-staging-${begun + 1}`;
    store.beginAside("rechecks", job.id, run, this.now() + maxRunMinutes * MIN);
    log(`${run}: checks ${job.ticket} again, on ${commit}`);
    let found: NotPassed;
    let site: OnSite | null;
    try {
      const { ticket } = job;
      ({ local: found, site } = await recheckOn(
        this.o,
        { run, ticket, commit, criteria },
        this.stopping.signal,
      ));
      // A new worker may get further. When one has failed, that is enough to know.
      if (found.failed.length === 0 && found.unrun.length > 0)
        throw new Error([...found.unrun, ...found.gone].join("\n"));
      // Not looked at on the site is never taken for held there.
      if (site && site.failed.length === 0 && site.unrun.length > 0)
        throw new Error(`on the staging site: ${site.unrun.join("\n")}`);
      // A later merge staging took up while they ran is not this one's to answer for: the
      // next try checks that commit, here and on the site.
      if (site && site.failed.length > 0) await this.nothingLanded(commit);
    } catch (e) {
      return this.again(job, tries + 1, run, e);
    }
    const { failed, gone, unrun } = found;
    const on = `\`${short(commit)}\``;
    const url = this.o.target.staging.site?.url;
    if (site && site.failed.length > 0)
      return this.end(
        job,
        "failed",
        `This was merged, and its tests pass on ${on}, but on the staging site (${url}) it doesn't do what was asked for:\n\n${[...site.failed, ...site.unrun].join("\n")}`,
      );
    if (failed.length > 0)
      this.end(
        job,
        "failed",
        `This was merged, but on ${on}, the commit staging runs, it doesn't do what was asked for:\n\n${[...failed, ...gone, ...unrun].join("\n")}`,
      );
    else if (gone.length > 0)
      this.end(job, "unknown", `On ${on}, no test shows these anymore:\n\n${gone.join("\n")}`);
    else
      this.end(
        job,
        "held",
        `Every acceptance criterion still holds on ${on}.${siteNote(site, url)}`,
      );
  }

  /** It could not be found out. That is never taken for a criterion that fails. */
  private async again(job: Job, nth: number, run: string, e: unknown): Promise<void> {
    const { store, rebuild, log } = this.o;
    const why = messageOf(e);
    log(`${run}: ${why}`);
    if (this.stopping.signal.aborted) return store.putBackAside("rechecks", job.id, 0, false);
    // A worker with no room, or a branch that moved, says nothing about the work.
    const counts = !(e instanceof NoRoom || e instanceof StagingMoved);
    if ((counts && nth >= MAX_TRIES) || (!counts && this.isLate(job)))
      return this.end(job, "unknown", `It couldn't be checked: ${why}`);
    const isDrift = e instanceof ToolchainDrift;
    if (isDrift) await rebuild(why).catch((r) => log(`${run}: asking for new templates: ${r}`));
    const at = this.now() + (isDrift ? WAIT.drift : WAIT.other);
    store.putBackAside("rechecks", job.id, at, counts);
  }

  /** On the ticket. One that failed is told with its job, which is blocked by that. */
  private async tell(): Promise<void> {
    const { store } = this.o;
    for (const { job, result, what } of store.untoldRechecks()) {
      const body =
        result === "unknown"
          ? `It isn't known yet whether this still does what was asked for on staging: ${what}`
          : `Checked again after the merge by running its tests on the commit staging runs. ${what}`;
      await sayOn(this.o, job.ticket, `job-${job.id}/staging`, body);
      store.toldAside("rechecks", job.id);
    }
  }
}
