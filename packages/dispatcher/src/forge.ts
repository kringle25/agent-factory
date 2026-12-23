/**
 * The forge client (build-spec P3.5, architecture sections 4 and 9): pushes a
 * run's branch from the dispatcher's mirror, opens its pull request, takes the
 * draft mark off, and reads what CI made of it.
 *
 * Every write looks first and does only what is left, so it can be repeated
 * after a crash.
 *
 * Forgejo's side, measured on 17.0.2 on 2026-12-12:
 *  - A commit's status list comes in pages, and its `total_count` is that of
 *    the page. So every list is read until a page is empty.
 *  - `/branches/{name}` names the required checks to an account that may not
 *    read the branch protection itself.
 *  - A run keeps the event that started it, with the pull request as it was:
 *    whether it was a draft then says whether the run skipped the tests.
 *  - A status names its run by the number in the run's address, not by its id.
 *  - A new run and a rerun say "pending" for every job at once, before any of
 *    them starts, and a rerun raises the `attempt` of every job.
 *  - A history leaves out what it may not show after it cut the page, so an
 *    empty page is not always its end.
 *  - A pull request that could not be read is a `null`, with a status of 200.
 */
import { type CodeForge, ForgeError, PullGone } from "./providers";
import { isCommit } from "./proxmox/template-plan";
import { keepSecret, redact } from "./secrets";

// What every forge throws is the providers' own, so the dispatcher reads it alike whichever forge
// this is. Named here too, for what imported it from here before there was a choice.
export { ForgeError, PullGone };

export interface ForgeOptions {
  /** `https://forge.example/api/v1` */
  api: string;
  /** `owner/name` */
  repo: string;
  cloneUrl: string;
  protectedBranch: string;
  /** The dispatcher's own bare mirror of the repo. */
  mirror: string;
  token: string;
  /** The factory's own account: what it closed, it may open again. */
  self: string;
  timeoutMs?: number;
}

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  open: boolean;
  merged: boolean;
  draft: boolean;
  branch: string;
  /** The branch's head commit as the pull request has it. */
  head: string;
  /** What its merge made of the protected branch; null when it is not merged. */
  mergeCommit: string | null;
}

/** What the checks that count say about a commit. A required one that has not reported yet is waiting. */
export interface Checks {
  state: "passed" | "failed" | "waiting";
  /** Those that did not pass, with what they said and the number of the CI run that did. */
  failed: { name: string; status: string; run: number | null }[];
  waiting: string[];
}

export interface Run {
  id: number;
  /** The one in the run's address. */
  number: number;
  /** The file of its workflow. */
  workflow: string;
  event: string;
  /** For a pull request's run: what happened to it, such as `opened`. */
  action: string | null;
  status: string;
  /** For a pull request's run: whether it was a draft when the run started. */
  draft: boolean | null;
}

/** A CI run of the protected branch. */
export interface BranchRun {
  id: number;
  commit: string;
  status: string;
  /** When it was made, in milliseconds. */
  at: number;
  /** When it last changed. It does with every attempt. */
  updated: string;
  /** Its page. */
  url: string;
}

export interface Job {
  id: number;
  name: string;
  status: string;
  /** 1, and one more with every rerun. */
  attempt: number;
  /** Whether a runner ever had it. One that needs a failed job fails without. */
  ran: boolean;
  /** Its page, with its log. */
  url: string;
}

/** A commit of a pull request. */
export interface PullCommit {
  /** The address that its author has in it. */
  by: string;
  /** How many lines it adds and deletes. */
  lines: number;
  /** It brings two branches together. */
  isMerge: boolean;
}

export interface PullReview {
  id: number;
  /** Who wrote it; "" for an account that is gone. */
  by: string;
  body: string;
  /**
   * Whether it is what somebody whose review counts here thinks by now. The
   * forge keeps that mark for the last approval or request for changes of each
   * person who may approve: by the branch's rule, or with write access when the
   * rule names nobody.
   */
  stands: boolean;
  /** Whether it asks for changes, stands and was not dismissed. */
  asks: boolean;
}

/** What was said about one place in the change, oldest first. */
export interface Thread {
  path: string;
  /** 0 when it is about the whole file. */
  line: number;
  /** The line is one of the file before the change. */
  removed: boolean;
  said: { by: string; text: string }[];
}

interface PullNode {
  number: number;
  html_url: string;
  title: string;
  state: string;
  merged: boolean;
  draft: boolean;
  closed_at: string | null;
  merge_commit_sha?: string | null;
  head: { ref: string; label?: string; sha: string; repo: { full_name: string } | null };
}
interface RunNode {
  id: number;
  index_in_repo: number;
  workflow_id: string;
  event: string;
  status: string;
  event_payload: string;
}
interface BranchRunNode {
  id: number;
  commit_sha: string;
  /** `event` says `push` also for a run that a schedule started. */
  trigger_event: string;
  status: string;
  created: string;
  updated: string;
  html_url: string;
}

const SOON = 60_000;
/** How long after a push the forge may take to start CI for it before `promote` closes the PR. */
export const PUSH_SEEN_MS = 10 * 60_000;
/** The first one gets the whole repo. */
const FETCH_MS = 20 * 60_000;
/** For a file of some megabytes to arrive there. */
const FILE_MS = 10 * 60_000;
const PAGE = 50;
/** More than any list here can be; a forge that ignores `page` would never end. */
const MAX_PAGES = 100;
/** Days of merges, with the nightly runs among them. */
const BRANCH_RUNS = 2 * PAGE;
/** Where every branch of the factory's own is: `agent/<ticket>`, and nothing else is. */
export const AGENT_BRANCH = "agent/";
/** How the factory's word on a pull request it took back begins. */
const WITHDRAWN = "Closed by the factory:";
/** What Forge.withdraw did. */
export interface Withdrawn {
  pr: "merged" | "closed" | "was-closed";
  branch: "deleted" | "gone";
  /** Whether the comment that says why is on it; its branch goes all the same. */
  said: boolean;
}
/** What the factory says on one a person had closed: only its branch is the factory's doing. */
const BRANCH_REMOVED = "Branch removed by the factory:";
const WIP = "WIP: ";
/** One draft mark or more. */
const MARKS = /^\s*(?:(?:\[wip\]|wip:)\s*)+/i;
/** What starts the target's CI. A new title or label starts other workflows at most. */
const STARTS_CI = new Set(["opened", "reopened", "synchronized"]);
/** What git and curl say when the same call cannot work later either. Anything else may pass. */
const FOR_GOOD =
  /\berror: (?!408|429)[34]\d\d\b|\[(?:remote )?rejected\]|authentication failed|could not read username|certificate|not found|not a valid (?:object|commit) name|not a git repository/i;

/** Of those, what says that the factory gets nowhere with this forge or repo. */
const REFUSED =
  /\berror: (?:3\d\d|40[134])\b|authentication failed|could not read username|certificate|not found|not a git repository/i;
/** A 404 may be about the one thing that was asked for: see isHidden(). */
const isRefusal = (status: number) => status < 400 || status === 401 || status === 403;

/** What the forge's side says when it could not take a push. Git reports that as rejected too. */
const ITS_FAULT =
  /internal server|cannot lock ref|failed to update ref|unpack(?:er)? (?:failed|error)/i;

const sameName = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/** Forgejo, the first forge. */
export class Forge implements CodeForge {
  private readonly timeoutMs: number;
  private fetching: Promise<void> = Promise.resolve();

  constructor(private readonly o: ForgeOptions) {
    // The message names the option only: the wrong value may well hold the token.
    for (const key of ["api", "cloneUrl"] as const)
      if (!/^https?:\/\/[^@\s]+$/.test(o[key]) || !URL.canParse(o[key]))
        throw new Error(`${key} is not a plain web address`);
    if (!/^[\x21-\x7e]+$/.test(o.token)) throw new Error("token is empty or not usable");
    keepSecret(o.token);
    this.timeoutMs = o.timeoutMs ?? 120_000;
  }

  /**
   * Puts the commit on the agent's branch, which has to be at `was` (null: not
   * there yet) and may only grow. Says whether the branch is at the commit
   * now: if not, somebody else has changed it, and that stays.
   */
  async push(branch: string, commit: string, was: string | null): Promise<boolean> {
    if (!/^agent\/[a-z0-9][a-z0-9-]*$/.test(branch))
      throw new Error(`${branch} is not an agent's branch`);
    for (const c of [commit, was ?? commit])
      if (!isCommit(c)) throw new Error(`${JSON.stringify(c)} is not a full commit id`);
    const there = await this.headOf(branch);
    if (there === commit) return true;
    if (there !== was) return false;
    const mine = await this.git(["cat-file", "-e", `${commit}^{commit}`]);
    if (mine.code !== 0) throw this.gitError("cat-file", mine.said);
    if (was) {
      const { code, said } = await this.git(["merge-base", "--is-ancestor", was, commit]);
      if (code === 1) throw new ForgeError(`${commit} would drop commits of ${branch}`, null);
      if (code !== 0) throw this.gitError("merge-base", said);
    }
    const ref = `refs/heads/${branch}`;
    // The lease makes the forge compare: what changed since the look above is kept too.
    const { code, said } = await this.git([
      "push",
      "--porcelain",
      `--force-with-lease=${ref}:${was ?? ""}`,
      this.o.cloneUrl,
      `${commit}:${ref}`,
    ]);
    if (code === 0) return true;
    // The answer can get lost after the branch was moved.
    const now = await this.headOf(branch);
    if (now === commit) return true;
    if (now !== was) return false;
    throw this.gitError("push", said);
  }

  /** The branch's open pull request, or null. */
  async find(branch: string): Promise<PullRequest | null> {
    const query = new URLSearchParams({
      state: "open",
      head: branch,
      base: this.o.protectedBranch,
    });
    const path = `/pulls?${query}`;
    const all = await this.pages(path, (body: (PullNode | null)[]) => body);
    const own = all.find(
      (p) => p?.head?.ref === branch && sameName(p.head.repo?.full_name, this.o.repo),
    );
    if (own) return this.asPull(own, path);
    // It may be the one, so "there is none" would be a guess.
    if (all.includes(null)) throw this.error(`forge GET ${path}: one could not be read`, SOON);
    return null;
  }

  /**
   * The newest pull request of this branch, or of one named after it with a
   * number (`agent/eng-1-7`), whatever became of it; null when there never was
   * one. Of the numbered ones only those that are still there are known.
   */
  async newestOf(branch: string): Promise<PullRequest | null> {
    const all = await this.allOf(branch);
    return all.reduce<PullRequest | null>(
      (n, p) => (n === null || p.number > n.number ? p : n),
      null,
    );
  }

  /** Every open pull request of this branch and of those named after it with a number. */
  async openOf(branch: string): Promise<PullRequest[]> {
    return (await this.allOf(branch)).filter((p) => p.open);
  }

  /** The pull requests of this branch and of the numbered ones that are still there, whatever became of them. */
  private async allOf(branch: string): Promise<PullRequest[]> {
    const heads = await this.heads(branch, `${branch}-*`);
    const numbered = new RegExp(`^refs/heads/${branch}-\\d+$`);
    const names = [...heads.keys()].filter((r) => numbered.test(r)).map((r) => r.slice(11));
    const all = new Map<number, PullRequest>();
    for (const name of [branch, ...names]) {
      const query = new URLSearchParams({
        ...{ state: "all", head: name, base: this.o.protectedBranch },
      });
      const path = `/pulls?${query}`;
      for (const p of await this.pages(path, (body: (PullNode | null)[]) => body)) {
        if (!p?.head) throw this.error(`forge GET ${path}: one could not be read`, SOON);
        // Once its branch is deleted, only the label still has the name.
        const isIts = p.head.ref === name || p.head.label === name;
        if (!isIts || !sameName(p.head.repo?.full_name, this.o.repo)) continue;
        all.set(p.number, this.asPull(p, path));
      }
    }
    return [...all.values()];
  }

  /**
   * Opens the branch's pull request as a draft, or gives the open one as it
   * is. One that is closed does not count, so this is for a branch that never
   * had one.
   */
  async open(branch: string, title: string, body: string): Promise<PullRequest> {
    const there = await this.find(branch);
    if (there) return there;
    try {
      const made = await this.json("POST", "/pulls", {
        base: this.o.protectedBranch,
        head: branch,
        title: WIP + title.replace(MARKS, ""),
        body,
      });
      return this.asPull(made, "/pulls");
    } catch (e) {
      // Opened in the meantime, or by an earlier try whose answer got lost.
      const now = e instanceof ForgeError && e.status === 409 ? await this.find(branch) : null;
      if (!now) throw e;
      return now;
    }
  }

  /**
   * Puts labels on a pull request by name, and gives back those it does not
   * have then. Forgejo 17.0.2 (routers/api/v1/repo/issue_label.go) looks names
   * up in the repo's and its org's labels with SQL's IN, leaves out one it has
   * not without a word, and answers with all the labels the pull request has:
   * that answer is what counts. Whether case matters is the database's, so it
   * is not held against a name.
   */
  async label(number: number, names: readonly string[]): Promise<string[]> {
    const now: unknown = await this.json("POST", `/issues/${number}/labels`, { labels: names });
    if (!Array.isArray(now)) throw this.error(`forge POST /issues/${number}/labels: no list`, SOON);
    const has = new Set(
      now.map((l) => (l as { name?: unknown } | null)?.name).map((n) => `${n}`.toLowerCase()),
    );
    return names.filter((n) => !has.has(n.toLowerCase()));
  }

  /** Attaches a file to a pull request, unless it has one of that name. */
  async attach(number: number, name: string, file: string): Promise<void> {
    const path = `/issues/${number}/assets`;
    const there = await this.json<{ name: string }[] | null>("GET", path);
    if (!Array.isArray(there)) throw this.error(`forge GET ${path}: not a list`, SOON);
    if (there.some((a) => a.name === name)) return;
    if (!(await Bun.file(file).exists()))
      throw new ForgeError(`${name} for PR ${number} is not on this host any more`, null);
    const form = new FormData();
    form.set("attachment", Bun.file(file), name);
    const query = new URLSearchParams({ name });
    const made = await this.json<{ name?: string } | null>("POST", `${path}?${query}`, form);
    if (made?.name !== name)
      throw this.error(`forge POST ${path}: ${name} was not attached under its name`, null);
  }

  /** Throws PullGone when there is none of that number. */
  async pull(number: number): Promise<PullRequest> {
    const path = `/pulls/${number}`;
    try {
      return this.asPull(await this.json("GET", path), path);
    } catch (e) {
      if (!(e instanceof ForgeError) || e.status !== 404 || e.refused) throw e;
      // Switched off for the repo, or closed to the factory, every pull request answers the same.
      await this.json("GET", "/pulls?limit=1").catch((all) => {
        if (!(all instanceof ForgeError) || all.later) throw all;
        throw this.error(all.message, null, all.status, true);
      });
      throw new PullGone(e.message, null, 404);
    }
  }

  /**
   * Takes the draft mark off and starts the full CI run: that takes a close
   * and a reopen, because a new title starts none (architecture section 9).
   * Does what is left of it. Says whether the pull request is ready now: if
   * not, it is merged or somebody else has closed it. Whether the new run does
   * test the commit is for the caller to see, from `runs` and `jobs`.
   * `pushedMsAgo`: since its commit was pushed, for while the forge may not
   * have taken it in yet, nothing is closed.
   */
  async promote(number: number, { pushedMsAgo = Number.POSITIVE_INFINITY } = {}): Promise<boolean> {
    const path = `/pulls/${number}`;
    let pr = await this.pull(number);
    const edit = async (change: { title: string } | { state: "open" | "closed" }) => {
      try {
        pr = this.asPull(await this.json("PATCH", path, change), path);
      } catch (e) {
        // A merged one cannot be changed any more.
        if (!(e instanceof ForgeError) || e.status !== 412) throw e;
        pr = await this.pull(number);
        if (!pr.merged) throw e;
      }
    };
    /** Merged, or closed by somebody else: asked again after every step, for they may come in between. */
    const isOver = async () => {
      if (pr.open || pr.merged) return pr.merged;
      const now = await this.json<PullNode | null>("GET", path);
      pr = this.asPull(now, path);
      // Somebody may have opened it again by now.
      if (pr.open || pr.merged) return pr.merged;
      return !sameName(await this.closedBy(number, now?.closed_at), this.o.self);
    };
    if (await isOver()) return false;
    if (pr.draft) {
      await edit({ title: pr.title.replace(MARKS, "") });
      if (await isOver()) return false;
      if (pr.draft)
        throw this.error(`PR ${number} is still a draft with the title "${pr.title}"`, null);
    }
    if (pr.open) {
      const runs = await this.runs(pr.head);
      // A push the forge has not seen to yet has no run. A close now would come before the forge
      // takes the push to the pull request, which it leaves out once that is closed: the reopen
      // then runs CI on the commit before (2026-12-19). It starts one by
      // itself, a draft's too, so that is waited for; long after the push, closing is all left.
      // Only a run of the pull request says the forge has taken the push to it: a run a push
      // to the branch starts may come before.
      const newest = runs.find((r) => r.action !== null && STARTS_CI.has(r.action));
      if (!newest && pushedMsAgo < PUSH_SEEN_MS)
        throw this.error(`the forge has started no CI for ${pr.head} yet`, SOON);
      if (newest?.draft === false) return true;
      await edit({ state: "closed" });
    }
    if (await isOver()) return false;
    await edit({ state: "open" });
    if (!pr.open && !pr.merged) throw this.error(`PR ${number} did not open again`, SOON);
    return pr.open;
  }

  /**
   * Merges the protected branch into the pull request's, which is a push the
   * forge takes to the pull request: for one whose CI ran on an older commit
   * than its branch has, which a close and a reopen does not mend (seen on
   * 2026-12-19). What came of it, by Forgejo's answers
   * (routers/api/v1/repo/pull.go UpdatePullRequest): 200 also when the branch
   * has all of it already, and did nothing, so the head is read again; 409 a
   * conflict; 403 the account may not; 422 merged or closed.
   */
  async updateBranch(
    number: number,
  ): Promise<"merged" | "current" | "conflict" | "refused" | "over"> {
    const before = (await this.pull(number)).head;
    try {
      await this.send("POST", `/pulls/${number}/update?style=merge`);
    } catch (e) {
      if (!(e instanceof ForgeError)) throw e;
      // One pull request's matter, not the factory's access: no pause of all work for it.
      if (e.status === 403) return "refused";
      if (e.status === 409) return "conflict";
      if (e.status === 422) return "over";
      throw e;
    }
    return (await this.pull(number)).head === before ? "current" : "merged";
  }

  /**
   * Starts the full CI run anew the way the factory's account may: a close and
   * a reopen, which starts one like any reopen does. For when the forge refuses
   * it a rerun, which takes the right to start workflows, deployments too, that
   * the account is kept from (runbook forge-bot.md). False when the pull
   * request is not open, so there is nothing to start.
   */
  async reopen(number: number, { isBack = false } = {}): Promise<boolean> {
    const path = `/pulls/${number}`;
    const pr = await this.pull(number);
    if (pr.merged) return false;
    // `isBack`: the factory closed it a moment ago and did not get to open it again.
    if (!pr.open && !isBack) return false;
    if (pr.open && !isBack) await this.json("PATCH", path, { state: "closed" });
    if (pr.open && isBack) return true;
    const back = this.asPull(await this.json("PATCH", path, { state: "open" }), path);
    if (!back.open) throw this.error(`PR ${number} did not open again`, SOON);
    return true;
  }

  /**
   * Takes back a pull request of the factory's that will not be merged: its ticket was
   * closed or is gone. Closes it, says why on it once, and deletes its branch, which is
   * only ever one of the factory's own. Says what it did: `pr` is "merged" when it was
   * merged meanwhile (then nothing is done), "closed" when it closed it now, "was-closed"
   * when somebody had; `branch` is "deleted" or "gone" when there was none to delete.
   */
  async withdraw(number: number, why: string): Promise<Withdrawn> {
    const path = `/pulls/${number}`;
    let pr = await this.pull(number);
    if (pr.merged) return { pr: "merged", branch: "gone", said: false };
    if (!pr.branch.startsWith(AGENT_BRANCH))
      throw this.error(`PR ${number} is on ${pr.branch}, which is not the factory's`, null);
    const wasOpen = pr.open;
    if (pr.open) {
      try {
        pr = this.asPull(await this.json("PATCH", path, { state: "closed" }), path);
      } catch (e) {
        // Forgejo answers a merged one's change with 412: merged between the read and the close.
        if (!(e instanceof ForgeError) || e.status !== 412) throw e;
        pr = await this.pull(number);
        if (pr.merged) return { pr: "merged", branch: "gone", said: false };
        throw e;
      }
      if (pr.merged) return { pr: "merged", branch: "gone", said: false };
      if (pr.open) throw this.error(`PR ${number} did not close`, SOON);
    }
    // Closed already: by the factory, on a try whose comment did not get there, or by a person,
    // of whose close the factory says nothing but that it removed the branch.
    const closedAt = wasOpen ? null : (await this.json<PullNode | null>("GET", path))?.closed_at;
    const byUs = wasOpen || sameName(await this.closedBy(number, closedAt), this.o.self);
    const said = await this.sayOnce(
      number,
      byUs
        ? `${WITHDRAWN} ${why}, so this pull request will not be merged.`
        : `${BRANCH_REMOVED} ${why}, so its branch was deleted.`,
    );
    return {
      pr: byUs ? "closed" : "was-closed",
      branch: await this.dropBranch(pr.branch),
      said,
    };
  }

  /**
   * Says it on the pull request once, after its close, so a retry says it no second time.
   * False when the forge does not take it: what is said is no reason to keep the branch.
   */
  private async sayOnce(number: number, body: string): Promise<boolean> {
    try {
      const comments = await this.json<
        { body?: string; user?: { login?: string } | null }[] | null
      >("GET", `/issues/${number}/comments`);
      const head = body.slice(0, body.indexOf(":") + 1);
      const isSaid = (comments ?? []).some(
        (c) => c.body?.startsWith(head) && sameName(c.user?.login, this.o.self),
      );
      if (!isSaid) await this.json("POST", `/issues/${number}/comments`, { body });
      return true;
    } catch (e) {
      // The factory's own access refused is no matter of this one comment.
      if (!(e instanceof ForgeError) || e.refused || e.later !== null) throw e;
      return false;
    }
  }

  /**
   * Deletes a branch of the factory's own; "gone" when there was none. The branch is read
   * before and after: a 404 is trusted only from the read, never from the delete, and a
   * forge that hides the repo is no "gone".
   */
  async dropBranch(branch: string): Promise<"deleted" | "gone"> {
    if (!branch.startsWith(AGENT_BRANCH))
      throw this.error(`${branch} is not the factory's to delete`, null);
    const path = `/branches/${encodeURIComponent(branch)}`;
    const there = async () => {
      try {
        await this.send("GET", path);
        return true;
      } catch (e) {
        if (e instanceof ForgeError && e.status === 404 && !e.refused) return false;
        throw e;
      }
    };
    if (!(await there())) return "gone";
    try {
      await this.send("DELETE", path);
    } catch (e) {
      // A person deleted it between the read and the delete: the read again says so.
      if (!(e instanceof ForgeError) || e.status !== 404 || e.refused || (await there())) throw e;
      return "gone";
    }
    if (await there()) throw this.error(`${branch} is still there after its delete`, SOON);
    return "deleted";
  }

  /** The checks the forge wants before a merge into the protected branch. */
  async required(): Promise<string[]> {
    const name = this.o.protectedBranch;
    const branch = await this.json<{
      enable_status_check?: boolean;
      status_check_contexts?: string[] | null;
    } | null>("GET", `/branches/${encodeURIComponent(name)}`);
    if (typeof branch?.enable_status_check !== "boolean")
      throw this.error(`forge GET /branches/${name}: not a branch`, SOON);
    const names = branch.enable_status_check ? (branch.status_check_contexts ?? []) : [];
    // With none, every commit would count as passed.
    if (names.length === 0) throw new ForgeError(`${name} has no required checks`, null);
    const pattern = names.find((n) => /[*?[{\\]/.test(n));
    if (pattern)
      throw new ForgeError(`the required check ${pattern} is a pattern, name each one`, null);
    return names;
  }

  /**
   * What a draft's run said does not count: it fails its gate by design, and
   * that would be the last word until the full run says its first.
   *
   * `others`: which of those that are not required count too, once they have
   * spoken. A workflow that starts only for some files cannot be required, for
   * it would keep every other pull request waiting; red, it says as much about
   * the change. Only its newest run does: an older one may have had a job, such
   * as one test shard more, that no later run speaks for again.
   */
  async checks(
    commit: string,
    required: readonly string[],
    others: (name: string) => boolean = () => false,
  ): Promise<Checks> {
    if (required.length === 0) throw new Error("without a required check every commit would pass");
    this.needCommit(commit);
    type Status = { id: number; context: string; status: string; target_url: string };
    // All that was ever said. `/status` has only the last of each check, and where a
    // draft's run ends after the full one, that is the draft's.
    const all = await this.pages(`/commits/${commit}/statuses`, (body: Status[] | null) => body);
    const runs = await this.runs(commit);
    const drafts = new Set(runs.filter((r) => r.draft).map((r) => r.number));
    // Newest first, so the first of each workflow is the one that counts.
    const seen = new Set<string>();
    const outdated = new Set<number>();
    for (const { event, workflow, number, draft } of runs) {
      if (draft) continue;
      const which = `${event} ${workflow}`;
      if (seen.has(which)) outdated.add(number);
      seen.add(which);
    }
    const newest = new Map<string, Status & { run: number | null }>();
    for (const s of all) {
      const its = /\/actions\/runs\/(\d+)\//.exec(s.target_url ?? "")?.[1];
      const run = its === undefined ? null : Number(its);
      if (run !== null && drafts.has(run)) continue;
      if (s.id > (newest.get(s.context)?.id ?? -1)) newest.set(s.context, { ...s, run });
    }
    const failed: Checks["failed"] = [];
    const waiting: string[] = [];
    for (const name of required) {
      const { status, run } = newest.get(name) ?? { status: "pending", run: null };
      if (status === "pending") waiting.push(name);
      else if (status !== "success") failed.push({ name, status, run });
    }
    for (const [name, { status, run }] of newest) {
      if (required.includes(name) || !others(name)) continue;
      if (run !== null && outdated.has(run)) continue;
      if (status === "pending") waiting.push(name);
      // A warning, or one that was skipped, keeps nobody from merging.
      else if (status === "failure" || status === "error") failed.push({ name, status, run });
    }
    return {
      state: failed.length > 0 ? "failed" : waiting.length > 0 ? "waiting" : "passed",
      failed,
      waiting,
    };
  }

  /** The CI runs for a commit, newest first. */
  async runs(commit: string): Promise<Run[]> {
    this.needCommit(commit);
    const path = `/actions/runs?head_sha=${commit}`;
    const all = await this.pages(
      path,
      (body: { workflow_runs: RunNode[] } | null) => body?.workflow_runs,
    );
    return all
      .map(({ id, index_in_repo, workflow_id, event, status, event_payload }) => {
        let of: { action?: string; pull_request?: { draft?: boolean } } | null = null;
        try {
          if (event === "pull_request") of = JSON.parse(event_payload);
        } catch {}
        // Taken for a run of any other kind, its red would count as the commit's.
        if (event === "pull_request" && typeof of?.pull_request?.draft !== "boolean")
          throw this.error(`forge GET ${path}: run ${id} does not say what started it`, SOON);
        return {
          id,
          number: index_in_repo,
          workflow: workflow_id,
          event,
          action: of?.action ?? null,
          status,
          draft: of?.pull_request?.draft ?? null,
        };
      })
      .sort((a, b) => b.id - a.id);
  }

  /**
   * The newest runs of a workflow on the protected branch, newest first: what a
   * push, a schedule or a person started there. At most BRANCH_RUNS.
   */
  async branchRuns(workflow: string): Promise<BranchRun[]> {
    const ref = encodeURIComponent(`refs/heads/${this.o.protectedBranch}`);
    const path = `/actions/runs?ref=${ref}&workflow_id=${encodeURIComponent(workflow)}`;
    const all = await this.pages(
      path,
      (body: { workflow_runs: BranchRunNode[] } | null) => body?.workflow_runs,
      BRANCH_RUNS / PAGE,
    );
    // A run that starts between two pages moves the last of one to the next.
    const each = [...new Map(all.map((r) => [r.id, r])).values()];
    return (
      each
        // Some of a pull request's run on the branch that it is for.
        .filter((r) => !r.trigger_event?.startsWith("pull_request"))
        .map((r) => {
          const at = Date.parse(r.created);
          const { trigger_event: by, updated: changed } = r;
          // Passed over, a red one would hold back nothing.
          if (!Number.isInteger(r.id) || !isCommit(r.commit_sha) || Number.isNaN(at))
            throw this.error(`forge GET ${path}: run ${r.id} could not be read`, SOON);
          if (![r.status, by, changed].every((s) => s && typeof s === "string"))
            throw this.error(`forge GET ${path}: run ${r.id} does not say how it is`, SOON);
          const { id, status, updated, html_url: url } = r;
          return { id, commit: r.commit_sha, status, at, updated, url };
        })
        .sort((a, b) => b.id - a.id)
    );
  }

  /** The commits of a pull request, which are kept after its merge, without the merge itself. */
  async commits(pull: number): Promise<PullCommit[]> {
    const path = `/pulls/${pull}/commits?verification=false&files=false`;
    type Node = {
      parents: object[] | null;
      stats: { total: number } | null;
      commit: { author: { email: string } | null } | null;
    };
    const all = await this.pages(path, (body: Node[] | null) => body);
    return all.map((c) => {
      const [by, lines] = [c?.commit?.author?.email, c?.stats?.total];
      // Counted as nothing, it would hide what somebody wrote. Asked again it says the same.
      if (typeof by !== "string" || !Number.isInteger(lines) || !Array.isArray(c.parents))
        throw this.error(`forge GET ${path}: one could not be read`, null);
      return { by, lines: lines as number, isMerge: c.parents.length > 1 };
    });
  }

  /** The reviews of a pull request, oldest first. One that is only asked for is none. */
  async reviews(pull: number): Promise<PullReview[]> {
    const path = `/pulls/${pull}/reviews`;
    type Node = {
      id: number;
      user: { login: string } | null;
      state: string;
      body: string | null;
      official: boolean;
      dismissed: boolean;
    };
    const all = await this.pages(path, (body: Node[] | null) => body);
    const isRead = (r: Node) =>
      typeof r?.id === "number" &&
      typeof r.state === "string" &&
      [r.official, r.dismissed].every((b) => typeof b === "boolean");
    // Passed over, a person would wait for changes that nobody makes.
    if (!all.every(isRead)) throw this.error(`forge GET ${path}: one could not be read`, SOON);
    return all
      .filter((r) => r.state !== "REQUEST_REVIEW" && r.state !== "PENDING")
      .map(({ id, user, state, body, official, dismissed }) => {
        const by = user?.login ?? "";
        const stands = official && !dismissed && by !== "" && !sameName(by, this.o.self);
        return { id, by, body: body ?? "", stands, asks: stands && state === "REQUEST_CHANGES" };
      })
      .sort((a, b) => a.id - b.id);
  }

  /**
   * What a review says about places in the change, without what was resolved.
   * An answer belongs to the review it answers, whoever gave it.
   */
  async threads(pull: number, review: number): Promise<Thread[]> {
    const path = `/pulls/${pull}/reviews/${review}/comments`;
    type Node = {
      id: number;
      user: { login: string } | null;
      resolver: object | null;
      body: string;
      path: string;
      position: number;
      original_position: number;
    };
    const all = await this.json<Node[] | null>("GET", path);
    if (all === null) return [];
    if (!Array.isArray(all)) throw this.error(`forge GET ${path}: not a list`, SOON);
    const places = new Map<string, Thread & { open: boolean }>();
    for (const c of all.toSorted((a, b) => a.id - b.id)) {
      const line = c.position || c.original_position || 0;
      const removed = !c.position && line > 0;
      const at = `${c.path}\n${c.position}\n${c.original_position}`;
      const its = places.get(at) ?? { path: c.path, line, removed, said: [], open: true };
      // The mark is on one of its comments only.
      if (c.resolver) its.open = false;
      its.said.push({ by: c.user?.login ?? "", text: c.body ?? "" });
      places.set(at, its);
    }
    return [...places.values()].filter((t) => t.open).map(({ open: _, ...t }) => t);
  }

  async jobs(run: number): Promise<Job[]> {
    const path = `/actions/runs/${run}/jobs`;
    type Node = Omit<Job, "ran" | "url"> & { task_id: number; html_url: string };
    const all = await this.json<Node[]>("GET", path);
    if (!Array.isArray(all)) throw this.error(`forge GET ${path}: not a list`, SOON);
    // Without these every failed job would look as if no runner ever had it.
    const isRead = (j: Node) => typeof j?.task_id === "number" && typeof j.attempt === "number";
    if (!all.every(isRead)) throw this.error(`forge GET ${path}: one could not be read`, SOON);
    return all.map(({ id, name, status, attempt, task_id, html_url }) => ({
      ...{ id, name, status, attempt },
      ...{ ran: task_id > 0, url: html_url },
    }));
  }

  /** The end of a job's log, where it says what went wrong. */
  async log(job: number, maxBytes = 65_536): Promise<string> {
    const path = `/actions/jobs/${job}/logs`;
    const { status, bytes } = await this.send("GET", path, undefined, {
      Range: `bytes=-${maxBytes}`,
    });
    // Nothing was written, so there is no such range.
    if (status === 416) return "";
    return new TextDecoder().decode(bytes.subarray(-maxBytes));
  }

  /**
   * Runs the whole CI run again, after the given attempt: later jobs read what
   * earlier ones left behind. Does nothing if it already ran again.
   */
  async rerun(run: number, attempt: number): Promise<void> {
    if ((await this.jobs(run)).some((j) => j.attempt > attempt)) return;
    const path = `/actions/runs/${run}`;
    const now = await this.json<{ status?: string } | null>("GET", path);
    if (!/^(?:success|failure|cancelled|skipped)$/.test(now?.status ?? ""))
      throw this.error(`forge GET ${path}: not finished, but ${now?.status}`, SOON);
    await this.send("POST", `${path}/rerun`);
  }

  /**
   * Who closed a closed one last, from its history since then; "" for an
   * account that is gone. Not to find it is an error: taken for somebody
   * else's close, the one `promote` made itself would stay for good.
   */
  private async closedBy(number: number, at: string | null | undefined): Promise<string> {
    const closed = Date.parse(at ?? "");
    if (Number.isNaN(closed)) throw this.error(`PR ${number} is closed, but not since when`, SOON);
    // A second earlier, for its own clock has no fractions.
    const since = new Date(closed - 1_000).toISOString().replace(/\.\d+/, "");
    const events = await this.pages(
      `/issues/${number}/timeline?since=${since}`,
      (body: { id: number; type: string; user: { login: string } | null }[] | null) =>
        body === null ? [] : body,
    );
    const last = events.filter((e) => e.type === "close").sort((a, b) => b.id - a.id)[0];
    if (!last) throw this.error(`PR ${number} is closed, but its history does not say so`, SOON);
    return last.user?.login ?? "";
  }

  /** The commit a branch is at, or null when there is no such branch. */
  async headOf(branch: string): Promise<string | null> {
    return (await this.heads(branch)).get(`refs/heads/${branch}`) ?? null;
  }

  /** The refs that fit one of these names, with the commit each is at; the protected branch is always there. */
  private async heads(...names: string[]): Promise<Map<string, string>> {
    const main = `refs/heads/${this.o.protectedBranch}`;
    const refs = names.map((n) => `refs/heads/${n}`);
    const { code, said, out } = await this.git(["ls-remote", this.o.cloneUrl, main, ...refs]);
    if (code !== 0) throw this.gitError("ls-remote", said);
    // Git gives any ref that ends in this name, and nothing at all for a page that is no git.
    const at = new Map(out.split("\n").map((l) => l.split("\t").reverse() as [string, string]));
    if (!at.has(main)) throw this.error(`git ls-remote: no ${main} in the answer`, SOON);
    return at;
  }

  private needCommit(commit: string): void {
    // The forge takes a branch's name as well, and leaves an empty one out of the question.
    if (!isCommit(commit)) throw new Error(`${JSON.stringify(commit)} is not a full commit id`);
  }

  private asPull(body: unknown, path: string): PullRequest {
    const p = body as PullNode | null;
    if (!p?.number || !p.title || !p.state || !isCommit(p.head?.sha ?? ""))
      throw this.error(`forge ${path}: the pull request could not be read`, SOON);
    const { number, html_url: url, title, merged, draft } = p;
    const { ref: branch, sha: head } = p.head;
    const made = p.merge_commit_sha ?? "";
    const mergeCommit = merged && isCommit(made) ? made : null;
    const open = p.state === "open";
    return { number, url, title, open, merged, draft, branch, head, mergeCommit };
  }

  /**
   * Brings the mirror up to date with the forge's branches, and makes it the
   * first time. One at a time: two would be in each other's way.
   */
  fetch(): Promise<void> {
    const mine = this.fetching.then(() => this.fetchNow());
    this.fetching = mine.catch(() => {});
    return mine;
  }

  private async fetchNow(): Promise<void> {
    // Of one that is there, this changes nothing.
    const made = await this.git(["init", "--bare", "--quiet"]);
    if (made.code !== 0) throw this.gitError("init", made.said);
    const how = ["--prune", "--no-tags", "--quiet"];
    const branches = "+refs/heads/*:refs/heads/*";
    // Git's own cleaning up would go on behind this, with locks in the way of what comes next.
    const wait = ["-c", "gc.autoDetach=false", "-c", "maintenance.autoDetach=false"];
    const fetch = [...wait, "fetch", ...how, this.o.cloneUrl, branches];
    const { code, said } = await this.git(fetch, FETCH_MS);
    if (code !== 0) throw this.gitError("fetch", said);
  }

  /** The token goes to this forge only, through the environment, so no process list shows it. */
  private async git(
    args: string[],
    timeoutMs = this.timeoutMs,
  ): Promise<{ code: number; out: string; said: string }> {
    const { origin } = new URL(this.o.cloneUrl);
    const config = [
      [`http.${origin}/.extraHeader`, `Authorization: token ${this.o.token}`],
      ["http.followRedirects", "false"],
      ["core.hooksPath", "/dev/null"],
    ];
    const p = Bun.spawn(["git", "--git-dir", this.o.mirror, ...args], {
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: String(config.length),
        ...Object.fromEntries(
          config.flatMap(([key, value], i) => [
            [`GIT_CONFIG_KEY_${i}`, key],
            [`GIT_CONFIG_VALUE_${i}`, value],
          ]),
        ),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // In a group of its own: git leaves the talking to a helper, which has to stop with it.
      detached: true,
    });
    let late = false;
    const timer = setTimeout(() => {
      try {
        process.kill(-p.pid, "SIGKILL");
        late = true;
      } catch {
        // It ended just now, so its own answer counts. Thrown here, nobody could catch it.
      }
    }, timeoutMs);
    try {
      const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
      const code = await p.exited;
      return { code, out, said: late ? `timed out\n${err}` : `${err}\n${out}`.trim() };
    } finally {
      clearTimeout(timer);
    }
  }

  private gitError(what: string, said: string): ForgeError {
    // The address may hold any word.
    const own = said.replaceAll(this.o.cloneUrl, "");
    const isFinal = FOR_GOOD.test(own) && !ITS_FAULT.test(own);
    // What turns down a push may say anything, and means this branch.
    const refused = isFinal && REFUSED.test(own) && !/\[(?:remote )?rejected\]/.test(own);
    return this.error(`git ${what}: ${said}`, isFinal ? null : SOON, undefined, refused);
  }

  /** Every entry of a list that comes in pages, or those of its first few. */
  private async pages<T>(
    path: string,
    rows: (body: never) => T[] | null | undefined,
    first?: number,
  ): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (first !== undefined && page > first) return all;
      const at = `${path}${path.includes("?") ? "&" : "?"}limit=${PAGE}&page=${page}`;
      const got = rows(await this.json<never>("GET", at));
      if (!Array.isArray(got)) throw this.error(`forge GET ${at}: not a list`, SOON);
      if (got.length === 0) return all;
      all.push(...got);
    }
    throw new ForgeError(`forge GET ${path}: no end after ${MAX_PAGES} pages`, null);
  }

  private async json<T>(method: string, path: string, body?: object): Promise<T> {
    const { status, bytes } = await this.send(method, path, body);
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch {
      throw this.error(`forge ${method} ${path}: ${status} without JSON`, SOON, status);
    }
  }

  private async send(
    method: string,
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; bytes: Uint8Array }> {
    const what = `forge ${method} ${path}`;
    const isForm = body instanceof FormData;
    let res: Response;
    let bytes: Uint8Array;
    try {
      res = await fetch(`${this.o.api}/repos/${this.o.repo}${path}`, {
        method,
        headers: {
          Authorization: `token ${this.o.token}`,
          // A form's has its boundary in it, which only fetch knows.
          ...(body && !isForm ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(isForm ? FILE_MS : this.timeoutMs),
      });
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      const { message } = e as Error;
      const isFinal = FOR_GOOD.test(message);
      throw this.error(`${what}: no answer: ${message}`, isFinal ? null : SOON, undefined, isFinal);
    }
    const { status } = res;
    if (res.ok && /^text\/html/i.test(res.headers.get("Content-Type") ?? ""))
      throw this.error(`${what}: ${status} with a web page`, SOON, status);
    if (res.ok || (status === 416 && headers.Range)) return { status, bytes };
    const seconds = Number(res.headers.get("Retry-After") ?? Number.NaN);
    const passes = status === 408 || status === 429 || status >= 500;
    const refused = status === 404 ? await this.isHidden(path) : isRefusal(status);
    throw this.error(
      `${what}: ${status} ${new TextDecoder().decode(bytes)}`,
      passes ? (seconds > 0 ? seconds * 1000 : SOON) : null,
      status,
      refused,
    );
  }

  /** After a 404 for `path`: whether the forge hides the whole repo from the factory. */
  private async isHidden(path: string): Promise<boolean> {
    if (path === "") return true;
    try {
      await this.send("GET", "");
      return false;
    } catch (e) {
      // Without an answer to this one, the first says nothing either.
      if (!(e instanceof ForgeError) || e.later) throw e;
      return e.refused;
    }
  }

  /** No message repeats a secret, or goes on for pages. */
  private error(
    message: string,
    afterMs: number | null,
    status?: number,
    refused?: boolean,
  ): ForgeError {
    const clean = redact(message).slice(0, 500);
    return new ForgeError(clean, afterMs === null ? null : { afterMs }, status, refused);
  }
}
