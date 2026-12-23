/** The forge and the tracker as their clients show them, for the tests of what is built on those. */
import type { FollowOptions } from "../follow";
import {
  type BranchRun,
  type Checks,
  ForgeError,
  type Job,
  PullGone,
  type PullRequest,
  type PullReview,
  type Run,
  type Thread,
  type Withdrawn,
} from "../forge";
import { parseTicketClasses } from "../intake";
import type { MainWatchOptions } from "../red-main";
import { REVIEWERS, type Review } from "../review";
import type { RunnerOptions } from "../runner";
import {
  AGENT_LABELS,
  type AgentLabel,
  type Filed,
  type Part,
  type Question,
  type Ticket,
  TrackerError,
  type Trouble,
} from "../tracker";

export const MAIN = "a".repeat(40);
export const WORK = "b".repeat(40);
/** Git's id of the files of every commit here. */
export const TREE = "c".repeat(40);
/** The record of a review that found nothing. */
export const REVIEWED: Review = {
  tree: TREE,
  criteria: [
    {
      ...{ criterion: 1, met: true, why: "its test checks that" },
      shown: [{ path: "a.test.ts", name: "it works", before: "failed" }],
    },
  ],
  passes: ([1, 2] as const).flatMap((pass) =>
    REVIEWERS.map((reviewer) => ({ pass, reviewer, profile: "p1", findings: [] })),
  ),
};
export const later = (message = "not now") => new ForgeError(message, { afterMs: 60_000 });

const at = (line: string) => `2026-12-12T19:52:02.0172112Z ${line}`;
/** The log of a job whose command said `lines` and ended badly, as the runner writes it. */
export const exited = (...lines: string[]) =>
  `${[
    ...lines,
    "⚙️ [runner]: exitcode '1': failure",
    "⭐ Run Post actions/checkout@v7",
    "  ✅  Success - Post actions/checkout@v7",
    "🏁  Job failed",
    "Job 'x' failed",
  ]
    .map(at)
    .join("\n")}\n`;
const EXITED = exited("a job it needs failed");

/** Throws what `fail` holds for a method, before the method does anything. */
class Failing {
  fail: Record<string, Error> = {};
  calls: string[] = [];
  protected say(name: string, ...args: unknown[]): void {
    this.calls.push([name, ...args].join(" "));
    const e = this.fail[name];
    if (e) throw e;
  }
}

type ForgeSide = FollowOptions["forge"] & RunnerOptions["forge"] & MainWatchOptions["forge"];

export class FakeForge extends Failing implements ForgeSide {
  branches = new Map<string, string>([["main", MAIN]]);
  pulls: PullRequest[] = [];
  /** What the required checks say about every commit. */
  said: Checks = { state: "waiting", failed: [], waiting: ["Gate"] };
  ci: (Run & { jobs: string[]; attempt: number })[] = [];
  /** The CI runs of the protected branch, newest first. Their ids are above 500. */
  onMain: (BranchRun & { jobs: string[]; attempt: number })[] = [];
  /** The end of each job's log, by the job's name. */
  logs: Record<string, string> = {};
  /** The runs that were started anew, each time. */
  reruns: number[] = [];
  /** What people said about every pull request, and the threads of each. */
  reviewed: (PullReview & { threads: Thread[] })[] = [];
  /** Somebody whose review counts asks for changes. */
  ask(by: string, body: string, ...threads: Thread[]): void {
    const id = this.reviewed.length + 1;
    this.reviewed.push({ id, by, body, stands: true, asks: true, threads });
  }
  async reviews(pull: number) {
    this.say("reviews", pull);
    return this.reviewed.map(({ threads: _, ...r }) => r);
  }
  async threads(pull: number, review: number) {
    this.say("threads", pull, review);
    return this.reviewed.find((r) => r.id === review)?.threads ?? [];
  }
  /** Pull requests show what is pushed only after showHead(). */
  lags = false;
  showHead(branch: string): void {
    for (const p of this.pulls)
      if (p.open && p.branch === branch) p.head = this.branches.get(branch) as string;
  }
  addPull(over: Partial<PullRequest> = {}): PullRequest {
    const number = this.pulls.length + 1;
    const pr = {
      ...{ number, url: `https://forge.example/pulls/${number}`, title: "WIP: x" },
      ...{ open: true, merged: false, draft: true, branch: "agent/eng-1", head: WORK },
      mergeCommit: null,
      ...over,
    };
    this.pulls.push(pr);
    return pr;
  }
  /** A CI run whose test shards all say `status`. */
  addRun(status: string | null, draft = false): void {
    const id = this.ci.length + 1;
    const jobs = status ? [`Test shard (1)|${status}`, `Test shard (2)|${status}`] : [];
    const of = { event: "pull_request", action: "reopened", workflow: "ci.yml" };
    const run = { id, number: id, ...of, status: "x", draft };
    this.ci.unshift({ ...run, attempt: 1, jobs: ["Lint|success", ...jobs] });
  }
  /** The next run of the protected branch, with jobs as in redRun(). It is on a commit of its own. */
  mainRun(at: number, ...jobs: string[]): BranchRun & { jobs: string[]; attempt: number } {
    const id = 501 + this.onMain.length;
    const status = jobs.some((j) => j.includes("|failure")) ? "failure" : "success";
    const its = { commit: `${id}`.padStart(40, "0"), url: `https://forge.example/runs/${id}` };
    const run = { id, status, at, updated: "1", attempt: 1, jobs, ...its };
    this.onMain.unshift(run);
    return run;
  }
  async branchRuns(workflow: string) {
    this.say("branchRuns", workflow);
    return this.onMain;
  }
  async fetch() {
    this.say("fetch");
  }
  green(): void {
    this.addRun("success");
    this.said = { state: "passed", failed: [], waiting: [] };
  }
  /** `run`: the number of the one that says so, if it is known. */
  red(waiting: string[] = [], run: number | null = null): void {
    this.said = { state: "failed", failed: [{ name: "Gate", status: "failure", run }], waiting };
  }
  /** A full run that failed. A job is `name|status`, and `name|failure|never` when no runner had it. */
  redRun(...jobs: string[]): void {
    this.addRun(null);
    Object.assign(this.ci[0] as object, { jobs: [...jobs, "CI Gate|failure"] });
    this.logs["CI Gate"] = EXITED;
    this.red([], this.ci[0]?.number);
  }
  async required() {
    this.say("required");
    return ["Gate"];
  }
  /** Which checks that are not required were to count, when last asked. */
  others: ((name: string) => boolean) | undefined;
  async checks(commit: string, required: readonly string[], others?: (name: string) => boolean) {
    this.others = others;
    this.say("checks", commit, required, ...(others ? ["and others"] : []));
    return this.said;
  }
  async runs(commit: string) {
    this.say("runs", commit);
    return this.ci;
  }
  async jobs(run: number) {
    this.say("jobs", run);
    const its = [...this.ci, ...this.onMain].find((r) => r.id === run);
    return (its?.jobs ?? []).map((j, n): Job => {
      const [name, status, never] = j.split("|") as [string, string, string?];
      const id = run * 100 + n;
      const url = `https://forge.example/jobs/${id}`;
      return { id, name, status, attempt: its?.attempt ?? 1, ran: never === undefined, url };
    });
  }
  async log(job: number) {
    this.say("log", job);
    const its = (await this.jobs(Math.floor(job / 100))).find((j) => j.id === job);
    const log = this.logs[its?.name ?? ""];
    if (log === undefined) throw new ForgeError("no log", null, 404);
    return log;
  }
  async rerun(run: number, attempt: number) {
    this.say("rerun", run, attempt);
    const its = this.ci.find((r) => r.id === run);
    if (!its || its.attempt > attempt) return;
    its.attempt++;
    its.jobs = its.jobs.map((j) => `${j.split("|")[0]}|waiting`);
    this.reruns.push(run);
  }
  /** The pull requests that were closed and opened again, to start CI anew. */
  /** What merging main into a pull request's branch comes to; and those it was merged into. */
  update: "merged" | "current" | "conflict" | "refused" | "over" = "merged";
  updated: number[] = [];
  async updateBranch(number: number) {
    this.say("updateBranch", number);
    if (this.update === "merged") {
      this.updated.push(number);
      // The merge's own commit, when a test names one.
      const pr = this.pulls.find((p) => p.number === number);
      if (this.mergeHead && pr) pr.head = this.mergeHead;
    }
    return this.update;
  }
  /** The head a pull request has after main is merged into it, when a test names one. */
  mergeHead: string | null = null;
  reopened: number[] = [];
  /** Thrown once after the close and before the open: half of a reopen is done. */
  failOpen: Error | null = null;
  async reopen(number: number, { isBack = false } = {}) {
    this.say("reopen", number, isBack ? "back" : "");
    const pr = this.pulls.find((p) => p.number === number);
    if (!pr || pr.merged) return false;
    if (!pr.open && !isBack) return false;
    if (pr.open && isBack) return true;
    if (!isBack) {
      pr.open = false;
      this.reopened.push(number);
    }
    const half = this.failOpen;
    this.failOpen = null;
    if (half) throw half;
    pr.open = true;
    return true;
  }
  /** What the factory took back: the pull request, and why it said. */
  withdrawn: { number: number; why: string }[] = [];
  /** The forge takes no comment that says why (a locked conversation). */
  unsaid = false;
  async withdraw(number: number, why: string): Promise<Withdrawn> {
    this.say("withdraw", number);
    // As the real one: it reads the pull request first, and fails as that does.
    await this.pull(number);
    const pr = this.pulls.find((p) => p.number === number) as PullRequest;
    if (pr.merged) return { pr: "merged", branch: "gone", said: false };
    if (!pr.branch.startsWith("agent/"))
      throw new ForgeError(`PR ${number} is not the factory's`, null);
    const wasOpen = pr.open;
    pr.open = false;
    this.withdrawn.push({ number, why });
    return {
      pr: wasOpen ? "closed" : "was-closed",
      branch: await this.dropBranch(pr.branch),
      said: !this.unsaid,
    };
  }
  /** Branches the factory deleted, in order. */
  dropped: string[] = [];
  async dropBranch(branch: string): Promise<"deleted" | "gone"> {
    this.say("dropBranch", branch);
    if (!branch.startsWith("agent/")) throw new ForgeError(`${branch} is not the factory's`, null);
    const had = this.branches.delete(branch);
    if (had) this.dropped.push(branch);
    return had ? "deleted" : "gone";
  }
  async pull(number: number) {
    this.say("pull", number);
    const pr = this.pulls.find((p) => p.number === number);
    if (!pr) throw new PullGone(`no PR ${number}`, null, 404);
    return { ...pr };
  }
  async headOf(branch: string) {
    this.say("headOf", branch);
    return this.branches.get(branch) ?? null;
  }
  async newestOf(branch: string) {
    this.say("newestOf", branch);
    const its = new RegExp(`^${branch}(-\\d+)?$`);
    const pr = this.pulls.findLast((p) => its.test(p.branch));
    return pr ? { ...pr } : null;
  }
  async openOf(branch: string) {
    this.say("openOf", branch);
    const its = new RegExp(`^${branch}(-\\d+)?$`);
    return this.pulls.filter((p) => p.open && its.test(p.branch)).map((p) => ({ ...p }));
  }
  async push(branch: string, commit: string, was: string | null) {
    this.say("push", branch, commit, was);
    const there = this.branches.get(branch) ?? null;
    if (there !== commit && there !== was) return false;
    this.branches.set(branch, commit);
    if (!this.lags) this.showHead(branch);
    return true;
  }
  async open(branch: string, title: string, body: string) {
    this.say("open", branch, title, body);
    const there = this.pulls.find((p) => p.branch === branch && p.open);
    const head = this.branches.get(branch) ?? WORK;
    return there ?? this.addPull({ branch, title: `WIP: ${title}`, head });
  }
  async attach(number: number, name: string, file: string) {
    this.say("attach", number, name, file);
  }
  /** The repo's labels: the others are left out, as the forge may. */
  repoLabels: string[] = [];
  async label(number: number, names: readonly string[]) {
    this.say("label", number, ...names);
    return names.filter((n) => !this.repoLabels.includes(n));
  }
  /** How long after its push each promote was asked for. */
  promotedAfter: number[] = [];
  async promote(number: number, { pushedMsAgo = Number.POSITIVE_INFINITY } = {}) {
    this.promotedAfter.push(pushedMsAgo);
    this.say("promote", number);
    const pr = this.pulls.find((p) => p.number === number) as PullRequest;
    if (pr.open) pr.draft = false;
    return pr.open;
  }
}

export const READY_TEXT = `\`\`\`agent
workspace: apps/api
acceptance:
  - "it works"
invariants: none
out_of_bounds: none
\`\`\``;

export class FakeTracker extends Failing {
  readonly settleMs = 60_000;
  tickets = new Map<string, Ticket>();
  comments = new Map<string, string>();
  /** The tickets of its own that it was given, by what each is about. */
  troubles = new Map<string, Filed & Trouble>();
  /** The questions it was given, by question, each as a ticket of its own. */
  filed = new Map<string, Filed & { body: string; decider: string }>();
  /** What people wrote on each ticket, oldest first, and when: what `answers` gives. */
  said = new Map<string, string[]>();
  private saidAt = new Map<string, number[]>();
  /** The tracker's clock. */
  now: () => number = () => 0;
  /** The comment that each `about` keeps changing, as it is now. */
  progresses = new Map<string, string>();
  /** The factory's own id in the tracker. */
  me = "factory-user";
  add(key: string, over: Partial<Ticket> = {}): Ticket {
    const t: Ticket = {
      ...{ id: key, key, title: key, url: "", description: READY_TEXT, state: "Todo" },
      ...{ closed: false, labels: ["agent:ready"], project: null, gone: false, before: [] },
      ...{ end: null, creator: null, assignee: null },
      ...over,
    };
    this.tickets.set(key, t);
    return t;
  }
  private get(key: string): Ticket {
    const t = this.tickets.get(key);
    if (!t) throw new TrackerError(`no ticket ${key}`, null, "ticket");
    return t;
  }
  async ticket(key: string) {
    this.say("ticket", key);
    return structuredClone(this.get(key));
  }
  async labelled(label: AgentLabel) {
    this.say("labelled", label);
    return [...this.tickets.values()].filter((t) => t.labels.includes(label)).map((t) => t.key);
  }
  async label(key: string, want: AgentLabel | null, over: readonly AgentLabel[]) {
    this.say("label", key, want);
    const t = this.get(key);
    if (t.gone) return false;
    const isOther = (l: string) => l !== want && !(over as readonly string[]).includes(l);
    const its = AGENT_LABELS as readonly string[];
    if (t.labels.some((l) => its.includes(l) && isOther(l))) return false;
    t.labels = t.labels.filter((l) => !(over as readonly string[]).includes(l));
    if (want && !t.labels.includes(want)) t.labels.push(want);
    return true;
  }
  async unstop(key: string) {
    this.say("unstop", key);
    const t = this.get(key);
    if (t.gone) return false;
    t.labels = t.labels.filter((l) => l !== "agent:stop");
    return true;
  }
  async describe(key: string, text: string, was: string) {
    this.say("describe", key);
    const t = this.get(key);
    if (t.description !== was) throw new TrackerError("just changed", { afterMs: 1 }, "ticket");
    t.description = text;
  }
  /** What each ticket was split for, in that order. */
  private splits = new Set<string>();
  /** Files the parts as `<key>1`, `<key>2` and so on, and what is something else as `<key>91`. */
  async split(
    key: string,
    about: string,
    parts: readonly Part[],
    isFiled: (key: string, nth: number) => void,
  ) {
    this.say("split", key, about);
    if (this.get(key).gone) return null;
    this.splits.add(`${key} ${about}`);
    const nth = [...this.splits].filter((s) => s.startsWith(`${key} `)).indexOf(`${key} ${about}`);
    const keys = parts.map((_, i) => `${key}${"9".repeat(nth)}${i + 1}`);
    for (const [i, p] of parts.entries()) {
      const before = p.after.map((n) => ({ key: keys[n - 1] as string, is: "open" as const }));
      if (!this.tickets.has(keys[i] as string))
        this.add(keys[i] as string, {
          ...{ title: p.title, description: p.body, labels: [], before },
        });
      isFiled(keys[i] as string, i + 1);
    }
    return keys;
  }
  async move(key: string, to: string, from: readonly string[]) {
    this.say("move", key, to);
    const t = this.get(key);
    if (from.includes(t.state)) {
      // As in Linear: a ticket that leaves Done is open again.
      if (t.state === "Done" && to !== "Done") Object.assign(t, { closed: false, end: null });
      t.state = to;
    }
    return t.state === to;
  }
  async comment(key: string, about: string, body: string) {
    this.say("comment", key, about);
    this.get(key);
    if (!this.comments.has(about)) this.comments.set(about, body);
    return true;
  }
  async file(about: string, t: Trouble): Promise<Filed> {
    this.say("file", about);
    const key = `ENG-${this.troubles.size + 801}`;
    const is = this.troubles.get(about) ?? {
      ...{ key, url: `https://linear.example/${key}`, closed: false },
      ...t,
    };
    this.troubles.set(about, is);
    if (!this.tickets.has(is.key)) this.add(is.key, { labels: [] });
    return is;
  }
  /** Each DECISION ticket by what makes it one: what asks it, or else its question. */
  private decisions = new Map<string, Filed & { body: string; decider: string }>();
  async decision(key: string, { question, about, ...rest }: Question): Promise<Filed> {
    this.say("decision", key, question);
    this.get(key);
    const n = `ENG-${this.decisions.size + 901}`;
    const id = `${key} ${about ?? question}`;
    // One that a test put there itself, by its question, stands for one filed before.
    const seeded = this.filed.get(question);
    const isSeed = seeded !== undefined && ![...this.decisions.values()].includes(seeded);
    const is = this.decisions.get(id) ??
      (isSeed ? seeded : undefined) ?? {
        ...{ key: n, url: `https://linear.example/${n}`, closed: false },
        ...rest,
      };
    this.decisions.set(id, is);
    this.filed.set(question, is);
    // A ticket of its own, which a person answers and closes.
    if (!this.tickets.has(is.key))
      this.add(is.key, { title: `DECISION: ${question}`, description: is.body, labels: [] });
    // As Linear says it: one that a person has answered and closed is closed.
    return { ...is, closed: is.closed || this.tickets.get(is.key)?.closed === true };
  }
  async progress(key: string, about: string, body: string) {
    this.say("progress", key, about);
    this.get(key);
    this.progresses.set(about, body);
    return true;
  }
  /** The comments marked resolved, by what they are about. */
  resolved = new Set<string>();
  async resolve(key: string, about: string) {
    this.say("resolve", key, about);
    this.get(key);
    if (!this.comments.has(about)) return false;
    this.resolved.add(about);
    return true;
  }
  async answers(key: string, _abouts: readonly string[], since = 0) {
    this.say("answers", key);
    this.get(key);
    const at = this.saidAt.get(key) ?? [];
    // One set by a test without a time counts as said at once.
    return (this.said.get(key) ?? []).filter(
      (_, i) => (at[i] ?? Number.POSITIVE_INFINITY) >= since,
    );
  }
  /** What people wrote on each ticket, set by a test. */
  notesOn = new Map<string, { by: string; at: string; body: string }[]>();
  /** How many were left out, and whether older ones were, set by a test. */
  notesLeft = { withheld: 0, older: false };
  async notes(key: string) {
    this.say("notes", key);
    this.get(key);
    return { notes: this.notesOn.get(key) ?? [], ...this.notesLeft };
  }
  async self() {
    this.say("self");
    return this.me;
  }
  /** A person answers a DECISION ticket and closes it, or cancels it. */
  answer(key: string, words: string | null, end: "done" | "dropped" = "done"): void {
    const t = this.get(key);
    if (words !== null) {
      this.said.set(key, [...(this.said.get(key) ?? []), words]);
      this.saidAt.set(key, [...(this.saidAt.get(key) ?? []), this.now()]);
    }
    Object.assign(t, { end, closed: true, state: end === "done" ? "Done" : "Canceled" });
  }
}

export const CLASSES = parseTicketClasses([
  {
    name: "backend",
    enabled: true,
    workspaces: ["apps/api"],
    excluded_areas: ["billing"],
    excluded_paths: ["**/billing/**"],
  },
]);
export const INVARIANTS = new Set(["billing.prices", "tenancy.tenant-scope"]);
export const STATES = {
  waiting: ["Backlog", "Todo"],
  working: "In Progress",
  review: "In Review",
  done: "Done",
};
