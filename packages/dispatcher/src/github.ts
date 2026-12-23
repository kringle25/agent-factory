/**
 * GitHub, the second forge: the same contract as Forgejo (`forge.ts`), over GitHub's
 * REST and GraphQL APIs and git over https.
 *
 * GitHub's side, measured on github.com on 2026-12-23 against a private repo of the factory's own:
 *  - Git over https takes the token as Basic `x-access-token:<token>`; `Authorization: token` is
 *    refused ("could not read Username").
 *  - A pull request has a real draft flag. Marking it ready (GraphQL markPullRequestReadyForReview;
 *    REST has no such call) starts a `pull_request` run by itself, so no close and reopen is needed.
 *  - A run does not say what started it, nor whether its pull request was a draft then. A job its
 *    workflow keeps from drafts (`if: ...draft == false`) makes the whole run end `skipped`, which
 *    is how a draft's run is told apart once it has ended.
 *  - Actions report as check runs named after the job, with the run's id in `details_url`
 *    (`/actions/runs/<id>/job/<id>`), and leave the commit statuses empty. The run's address
 *    holds its id, so a run's number here is its id.
 *  - Adding a label by name makes it when the repo has none of that name. The labels are read
 *    first, and only those there are added.
 *  - A job's log is a 302 to blob storage, which ignores Range: the whole log comes, and its end
 *    is cut here. The token goes to GitHub only, never to that address.
 *  - Updating a pull request's branch answers 202 when it merges, and 422 both for a conflict
 *    ("merge conflict between base and head") and when there is nothing new ("There are no new
 *    commits on the base branch"). A closed one answers as a conflict, so its state is read first.
 *  - A review has no mark for whose counts, nor for being dismissed but its state: who may write
 *    to the repo is asked of the collaborator permission.
 *  - Whether a review thread is resolved, and its lines, come from GraphQL only.
 *  - There is no upload for a pull request. A file goes on the factory's `agent/recordings` branch
 *    through the contents API (3 MB measured), and a comment links it.
 *  - Branch protection and rulesets are refused on a private repo of a free account ("Upgrade to
 *    GitHub Pro or make this repository public"). `required` reads both: on an organization's repo
 *    whose main a ruleset protects, it gave that ruleset's six required checks (read only).
 */
import {
  AGENT_BRANCH,
  type BranchRun,
  type Checks,
  type ForgeOptions,
  type Job,
  PUSH_SEEN_MS,
  type PullCommit,
  type PullRequest,
  type PullReview,
  type Run,
  type Thread,
  type Withdrawn,
} from "./forge";
import { type CodeForge, ForgeError, PullGone } from "./providers";
import { isCommit } from "./proxmox/template-plan";
import { keepSecret, redact } from "./secrets";

interface PullNode {
  number: number;
  node_id: string;
  html_url: string;
  title: string;
  state: string;
  merged?: boolean;
  merged_at: string | null;
  draft: boolean;
  merge_commit_sha?: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}
interface RunNode {
  id: number;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  created_at: string;
  updated_at: string;
  html_url: string;
  /** The pull requests of the repo whose head it ran on; empty for a fork's. */
  pull_requests?: { number: number }[];
}

/** A review thread as GraphQL gives it. */
interface ThreadNode {
  isResolved: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  diffSide: string;
  comments: {
    pageInfo?: { hasNextPage: boolean };
    nodes: {
      author: { login: string } | null;
      body: string;
      pullRequestReview: { databaseId: number } | null;
    }[];
  };
}

const SOON = 60_000;
/**
 * The largest file put through the contents API, which sends it as base64 in JSON: well under
 * GitHub's 100 MB for a file in a repo. 3 MB measured; more than that is not.
 */
const MAX_FILE = 40 * 1024 * 1024;
/** How many of a pull request's commits GitHub lists at most. */
const COMMITS_LISTED = 250;
/** How long after a ready mark a run may still be one GitHub made for a push from before it. */
const READY_LAG_MS = 60_000;
/** How long the threads of a pull request read for one look serve the next reviews asked. */
const THREADS_MS = 10_000;
/** The first one gets the whole repo. */
const FETCH_MS = 20 * 60_000;
/** For a file of some megabytes to arrive there. */
const FILE_MS = 10 * 60_000;
const PAGE = 100;
/** More than any list here can be. */
const MAX_PAGES = 50;
/** Days of merges, with the nightly runs among them. */
const BRANCH_RUNS = PAGE;
/** Where the factory keeps what it attaches to a pull request: one of its own branches. */
export const RECORDINGS = `${AGENT_BRANCH}recordings`;
const WITHDRAWN = "Closed by the factory:";
const BRANCH_REMOVED = "Branch removed by the factory:";
const ATTACHED = "Attached by the factory:";
/** One draft mark or more, which a person may have written into a title. */
const MARKS = /^\s*(?:(?:\[wip\]|wip:)\s*)+/i;
/** What git and curl say when the same call cannot work later either. */
const FOR_GOOD =
  /\berror: (?!408|429)[34]\d\d\b|\[(?:remote )?rejected\]|authentication failed|could not read username|certificate|not found|not a valid (?:object|commit) name|not a git repository/i;
const REFUSED =
  /\berror: (?:3\d\d|40[134])\b|authentication failed|could not read username|certificate|not found|not a git repository/i;
const ITS_FAULT =
  /internal server|cannot lock ref|failed to update ref|unpack(?:er)? (?:failed|error)/i;
/** Who may approve: what the branch's rules count as a review that stands. */
const WRITES = new Set(["admin", "maintain", "write"]);

const sameName = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/** A run's or a job's state in the words the dispatcher reads, which are Forgejo's. */
export function statusOf(status: string, conclusion: string | null): string {
  if (status !== "completed") return status === "in_progress" ? "running" : "waiting";
  switch (conclusion) {
    case "success":
    case "skipped":
    case "cancelled":
      return conclusion;
    // Nothing that ended so says the change is fine.
    default:
      return "failure";
  }
}

/** GitHub, the second forge. */
export class GitHubForge implements CodeForge {
  private readonly timeoutMs: number;
  private readonly owner: string;
  private fetching: Promise<void> = Promise.resolve();

  constructor(private readonly o: ForgeOptions) {
    for (const key of ["api", "cloneUrl"] as const)
      if (!/^https?:\/\/[^@\s]+$/.test(o[key]) || !URL.canParse(o[key]))
        throw new Error(`${key} is not a plain web address`);
    if (!/^[\x21-\x7e]+$/.test(o.token)) throw new Error("token is empty or not usable");
    if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error("repo is not owner/name");
    keepSecret(o.token);
    keepSecret(Buffer.from(`x-access-token:${o.token}`).toString("base64"));
    this.owner = o.repo.split("/")[0] as string;
    this.timeoutMs = o.timeoutMs ?? 120_000;
  }

  async push(branch: string, commit: string, was: string | null): Promise<boolean> {
    // The recordings branch is the factory's too, but no run's work goes on it.
    if (!/^agent\/[a-z0-9][a-z0-9-]*$/.test(branch) || branch === RECORDINGS)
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
    const { code, said } = await this.git([
      "push",
      "--porcelain",
      `--force-with-lease=${ref}:${was ?? ""}`,
      this.o.cloneUrl,
      `${commit}:${ref}`,
    ]);
    if (code === 0) return true;
    const now = await this.headOf(branch);
    if (now === commit) return true;
    if (now !== was) return false;
    throw this.gitError("push", said);
  }

  async find(branch: string): Promise<PullRequest | null> {
    const query = new URLSearchParams({
      state: "open",
      head: `${this.owner}:${branch}`,
      base: this.o.protectedBranch,
    });
    const path = `/pulls?${query}`;
    const all = await this.pages(path, (body: PullNode[] | null) => body);
    const own = all.find(
      (p) => p?.head?.ref === branch && sameName(p.head.repo?.full_name, this.o.repo),
    );
    return own ? this.asPull(own, path) : null;
  }

  async newestOf(branch: string): Promise<PullRequest | null> {
    const all = await this.allOf(branch);
    return all.reduce<PullRequest | null>(
      (n, p) => (n === null || p.number > n.number ? p : n),
      null,
    );
  }

  async openOf(branch: string): Promise<PullRequest[]> {
    return (await this.allOf(branch)).filter((p) => p.open);
  }

  private async allOf(branch: string): Promise<PullRequest[]> {
    const heads = await this.heads(branch, `${branch}-*`);
    const numbered = new RegExp(`^refs/heads/${branch}-\\d+$`);
    const names = [...heads.keys()].filter((r) => numbered.test(r)).map((r) => r.slice(11));
    const all = new Map<number, PullRequest>();
    for (const name of [branch, ...names]) {
      const query = new URLSearchParams({
        ...{ state: "all", head: `${this.owner}:${name}`, base: this.o.protectedBranch },
      });
      const path = `/pulls?${query}`;
      for (const p of await this.pages(path, (body: PullNode[] | null) => body)) {
        if (!p?.head) throw this.error(`forge GET ${path}: one could not be read`, SOON);
        if (p.head.ref !== name) continue;
        // A deleted fork has no repo; one of the factory's own is in this repo.
        if (p.head.repo && !sameName(p.head.repo.full_name, this.o.repo)) continue;
        all.set(p.number, this.asPull(p, path));
      }
    }
    return [...all.values()];
  }

  /** Opens the branch's pull request as a draft, which GitHub marks as one. */
  async open(branch: string, title: string, body: string): Promise<PullRequest> {
    const there = await this.find(branch);
    if (there) return there;
    try {
      const made = await this.json("POST", "/pulls", {
        base: this.o.protectedBranch,
        head: branch,
        title: title.replace(MARKS, ""),
        body,
        draft: true,
      });
      return this.asPull(made, "/pulls");
    } catch (e) {
      // "A pull request already exists": opened meanwhile, or by a try whose answer got lost.
      const now = e instanceof ForgeError && e.status === 422 ? await this.find(branch) : null;
      if (!now) throw e;
      return now;
    }
  }

  /** Puts on those of the labels the repo has, and gives back those the pull request lacks then. */
  async label(number: number, names: readonly string[]): Promise<string[]> {
    const repo = await this.pages("/labels", (body: { name?: string }[] | null) => body);
    const known = new Map(repo.map((l) => [`${l.name}`.toLowerCase(), `${l.name}`]));
    const put = names.map((n) => known.get(n.toLowerCase())).filter((n) => n !== undefined);
    const now: unknown =
      put.length === 0
        ? await this.json("GET", `/issues/${number}/labels`)
        : await this.json("POST", `/issues/${number}/labels`, { labels: put });
    if (!Array.isArray(now)) throw this.error(`forge /issues/${number}/labels: no list`, SOON);
    const has = new Set(
      now.map((l) => (l as { name?: unknown } | null)?.name).map((n) => `${n}`.toLowerCase()),
    );
    return names.filter((n) => !has.has(n.toLowerCase()));
  }

  /**
   * Puts the file on the factory's recordings branch under the pull request's number, unless one
   * of that name is there, and links it on the pull request once.
   */
  async attach(number: number, name: string, file: string): Promise<void> {
    if (!/^[\w.-]+$/.test(name)) throw new ForgeError(`${name} is not a plain file name`, null);
    const at = `pr-${number}/${name}`;
    const path = `/contents/${at}?ref=${encodeURIComponent(RECORDINGS)}`;
    let url: string | null = null;
    try {
      url = (await this.json<{ html_url?: string }>("GET", path)).html_url ?? null;
    } catch (e) {
      if (!(e instanceof ForgeError) || e.status !== 404 || e.refused) throw e;
    }
    if (url === null) {
      const it = Bun.file(file);
      if (!(await it.exists()))
        throw new ForgeError(`${name} for PR ${number} is not on this host any more`, null);
      // GitHub refuses a file of 100 MB or more in a repo.
      if (it.size >= MAX_FILE)
        throw new ForgeError(
          `${name} for PR ${number} is ${it.size} bytes, too big to keep on GitHub`,
          null,
        );
      await this.recordingsBranch();
      const content = Buffer.from(await it.arrayBuffer()).toString("base64");
      try {
        const made = await this.json<{ content?: { html_url?: string } }>(
          "PUT",
          `/contents/${at}`,
          {
            message: `${name} for pull request ${number}`,
            branch: RECORDINGS,
            content,
          },
        );
        url = made.content?.html_url ?? null;
      } catch (e) {
        // "sha wasn't supplied": an earlier try put it there and its answer was lost. Any other
        // 422 is told as it is.
        if (!(e instanceof ForgeError) || e.status !== 422 || !/\bsha\b/i.test(e.message)) throw e;
        url = await this.json<{ html_url?: string }>("GET", path).then(
          (there) => there.html_url ?? null,
          () => {
            throw e;
          },
        );
      }
      if (!url) throw this.error(`forge PUT /contents/${at}: no address for ${name}`, null);
    }
    await this.sayOnce(number, `${ATTACHED} [${name}](${url})`, `${ATTACHED} [${name}]`);
  }

  /** Makes the recordings branch from the protected one when it is not there yet. */
  private async recordingsBranch(): Promise<void> {
    if (await this.headOf(RECORDINGS)) return;
    const from = await this.headOf(this.o.protectedBranch);
    if (!from) throw this.error(`there is no branch ${this.o.protectedBranch}`, SOON);
    try {
      await this.json("POST", "/git/refs", { ref: `refs/heads/${RECORDINGS}`, sha: from });
    } catch (e) {
      // Made meanwhile: "Reference already exists".
      if (!(e instanceof ForgeError) || e.status !== 422 || !(await this.headOf(RECORDINGS)))
        throw e;
    }
  }

  async pull(number: number): Promise<PullRequest> {
    const path = `/pulls/${number}`;
    try {
      return this.asPull(await this.json("GET", path), path);
    } catch (e) {
      if (!(e instanceof ForgeError) || e.status !== 404 || e.refused) throw e;
      throw new PullGone(e.message, null, 404);
    }
  }

  /**
   * Takes the draft mark off, which starts the full run by itself, and a mark a person wrote into
   * the title. Says whether the pull request is ready now: if not, it is merged or somebody else
   * closed it.
   */
  async promote(number: number, { pushedMsAgo = Number.POSITIVE_INFINITY } = {}): Promise<boolean> {
    const path = `/pulls/${number}`;
    let pr = await this.pull(number);
    if (pr.merged) return false;
    let isReopened = false;
    if (!pr.open) {
      // Closed by the factory on a try that did not get to open it again; anyone else's stays.
      if (!sameName(await this.closedBy(number), this.o.self)) return false;
      pr = await this.edit(number, { state: "open" });
      if (pr.merged) return false;
      if (!pr.open) throw this.error(`PR ${number} did not open again`, SOON);
      isReopened = true;
    }
    if (MARKS.test(pr.title)) pr = await this.edit(number, { title: pr.title.replace(MARKS, "") });
    if (pr.merged) return false;
    if (pr.draft) {
      const id = (await this.json<PullNode>("GET", path)).node_id;
      await this.graphql(
        "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }",
        { id },
      );
      pr = await this.pull(number);
      if (pr.merged) return false;
      if (pr.draft) throw this.error(`PR ${number} is still a draft`, SOON);
    }
    if (!pr.open) return false;
    // Marking it ready starts a run only for a workflow that asks for `ready_for_review`, which
    // GitHub's default does not: a full run of its head is looked for, as Forgejo's promote does.
    const runs = await this.runs(pr.head);
    if (runs.some((r) => r.event.startsWith("pull_request") && r.draft === false)) return true;
    const ready = isReopened ? Date.now() : await this.readySince(number);
    const since = Math.min(
      pushedMsAgo,
      ready === null ? Number.POSITIVE_INFINITY : Date.now() - ready,
    );
    // The reopen of this call, or one before it, starts a run that may not show yet.
    if (since < PUSH_SEEN_MS)
      throw this.error(`GitHub has started no full CI run for ${pr.head} yet`, SOON);
    // None came: a close and a reopen starts one, `reopened` being one of the default types.
    pr = await this.edit(number, { state: "closed" });
    if (pr.merged) return false;
    pr = await this.edit(number, { state: "open" });
    if (!pr.open && !pr.merged) throw this.error(`PR ${number} did not open again`, SOON);
    return pr.open;
  }

  /** When the pull request was last marked ready, or null when it never was a draft. */
  private async readySince(number: number): Promise<number | null> {
    const events = await this.pages(
      `/issues/${number}/events`,
      (body: { event?: string; created_at?: string }[] | null) => body,
    );
    // Each of these starts a full run of a workflow that asks for it.
    const at = events
      .filter((e) => e.event === "ready_for_review" || e.event === "reopened")
      .map((e) => Date.parse(e.created_at ?? ""))
      .filter((t) => !Number.isNaN(t));
    return at.length === 0 ? null : Math.max(...at);
  }

  /** Changes a pull request; one merged meanwhile is read again rather than taken for a failure. */
  private async edit(
    number: number,
    change: { title: string } | { state: "open" | "closed" },
  ): Promise<PullRequest> {
    const path = `/pulls/${number}`;
    try {
      return this.asPull(await this.json("PATCH", path, change), path);
    } catch (e) {
      if (!(e instanceof ForgeError) || e.status !== 422) throw e;
      const now = await this.pull(number);
      if (!now.merged) throw e;
      return now;
    }
  }

  async updateBranch(
    number: number,
  ): Promise<"merged" | "current" | "conflict" | "refused" | "over"> {
    const before = await this.pull(number);
    // GitHub answers a closed one as a conflict.
    if (!before.open) return "over";
    try {
      await this.send("PUT", `/pulls/${number}/update-branch`, { expected_head_sha: before.head });
    } catch (e) {
      // A rate limit says nothing about this pull request.
      if (!(e instanceof ForgeError) || e.later) throw e;
      if (e.status === 403) return "refused";
      if (e.status === 422 && /no new commits/i.test(e.message)) return "current";
      if (e.status === 422 && /conflict/i.test(e.message)) return "conflict";
      // "expected head sha didn't match": somebody pushed meanwhile, and nothing was merged.
      if (e.status === 422 && /expected head/i.test(e.message))
        throw this.error(`PR ${number} moved while its branch was to be updated`, SOON, 422);
      throw e;
    }
    // 202: GitHub merges on its own time, and the caller reads the head that it made.
    for (let i = 0; i < this.updateWait.tries; i++) {
      await Bun.sleep(this.updateWait.everyMs);
      const now = await this.pull(number);
      if (now.head === before.head) continue;
      // GitHub's merge has the head it started from as a parent; a person's push need not.
      const made = await this.json<{ parents?: { sha?: string }[] } | null>(
        "GET",
        `/commits/${now.head}`,
      );
      const parents = (made?.parents ?? []).map((p) => p.sha);
      if (parents.length > 1 && parents.includes(before.head)) return "merged";
      throw this.error(
        `PR ${number} moved, by somebody else, while its branch was to be updated`,
        SOON,
      );
    }
    throw this.error(`PR ${number}: the protected branch is being merged in, not yet done`, SOON);
  }

  /** How long `updateBranch` waits for GitHub's merge to show on the pull request. */
  protected updateWait = { tries: 10, everyMs: 3_000 };

  async reopen(number: number, { isBack = false } = {}): Promise<boolean> {
    const path = `/pulls/${number}`;
    const pr = await this.pull(number);
    if (pr.merged) return false;
    if (!pr.open && !isBack) return false;
    if (pr.open && !isBack) await this.json("PATCH", path, { state: "closed" });
    if (pr.open && isBack) return true;
    const back = this.asPull(await this.json("PATCH", path, { state: "open" }), path);
    if (!back.open) throw this.error(`PR ${number} did not open again`, SOON);
    return true;
  }

  async withdraw(number: number, why: string): Promise<Withdrawn> {
    let pr = await this.pull(number);
    if (pr.merged) return { pr: "merged", branch: "gone", said: false };
    if (!pr.branch.startsWith(AGENT_BRANCH) || pr.branch === RECORDINGS)
      throw this.error(`PR ${number} is on ${pr.branch}, which is not the factory's`, null);
    const wasOpen = pr.open;
    if (pr.open) {
      pr = await this.edit(number, { state: "closed" });
      if (pr.merged) return { pr: "merged", branch: "gone", said: false };
      if (pr.open) throw this.error(`PR ${number} did not close`, SOON);
    }
    const byUs = wasOpen || sameName(await this.closedBy(number), this.o.self);
    const body = byUs
      ? `${WITHDRAWN} ${why}, so this pull request will not be merged.`
      : `${BRANCH_REMOVED} ${why}, so its branch was deleted.`;
    const said = await this.sayOnce(number, body, body.slice(0, body.indexOf(":") + 1)).then(
      () => true,
      (e) => {
        if (!(e instanceof ForgeError) || e.refused || e.later !== null) throw e;
        return false;
      },
    );
    return { pr: byUs ? "closed" : "was-closed", branch: await this.dropBranch(pr.branch), said };
  }

  /** Comments on the pull request once: not when the factory's comment begins with `head`. */
  private async sayOnce(number: number, body: string, head: string): Promise<true> {
    const comments = await this.pages(
      `/issues/${number}/comments`,
      (b: { body?: string; user?: { login?: string } | null }[] | null) => b,
    );
    const isSaid = comments.some(
      (c) => c.body?.startsWith(head) && sameName(c.user?.login, this.o.self),
    );
    if (!isSaid) await this.json("POST", `/issues/${number}/comments`, { body });
    return true;
  }

  async dropBranch(branch: string): Promise<"deleted" | "gone"> {
    if (!branch.startsWith(AGENT_BRANCH) || branch === RECORDINGS)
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
      await this.send("DELETE", `/git/refs/heads/${branch}`);
    } catch (e) {
      // "Reference does not exist": a person deleted it meanwhile, as the read again says.
      if (!(e instanceof ForgeError) || ![404, 422].includes(e.status ?? 0) || (await there()))
        throw e;
      return "gone";
    }
    if (await there()) throw this.error(`${branch} is still there after its delete`, SOON);
    return "deleted";
  }

  /** The checks GitHub wants before a merge: of the branch's protection and of its rulesets. */
  async required(): Promise<string[]> {
    const name = encodeURIComponent(this.o.protectedBranch);
    const branch = await this.json<{
      protection?: { required_status_checks?: { contexts?: string[] } | null } | null;
    } | null>("GET", `/branches/${name}`);
    if (!branch || typeof branch !== "object")
      throw this.error(`forge GET /branches/${name}: not a branch`, SOON);
    type Rule = {
      type?: string;
      parameters?: { required_status_checks?: { context?: string }[] };
    };
    // A plan without rulesets answers "Upgrade to GitHub Pro" with a 403, which is no lost
    // access: the branch's protection alone says then, and with none of it either, nothing does.
    let rules: Rule[] = [];
    try {
      rules = await this.pages(`/rules/branches/${name}`, (body: Rule[] | null) => body);
    } catch (e) {
      const isPlan = e instanceof ForgeError && e.status === 403 && /upgrade/i.test(e.message);
      if (!isPlan) throw e;
    }
    const names = new Set(branch.protection?.required_status_checks?.contexts ?? []);
    for (const r of rules)
      if (r.type === "required_status_checks")
        for (const c of r.parameters?.required_status_checks ?? [])
          if (typeof c.context === "string") names.add(c.context);
    if (names.size === 0)
      throw new ForgeError(
        `${this.o.protectedBranch} has no required checks: name them in its protection or a ruleset (a private repo needs a plan that has these)`,
        null,
      );
    return [...names];
  }

  async checks(
    commit: string,
    required: readonly string[],
    others: (name: string) => boolean = () => false,
  ): Promise<Checks> {
    if (required.length === 0) throw new Error("without a required check every commit would pass");
    this.needCommit(commit);
    type CheckRun = {
      id: number;
      name: string;
      status: string;
      conclusion: string | null;
      details_url: string | null;
    };
    type Status = { id: number; context: string; state: string; target_url: string | null };
    // All that was ever said: the default view keeps one per name, which may be a draft's.
    const checkRuns = await this.pages(
      `/commits/${commit}/check-runs?filter=all`,
      (body: { check_runs?: CheckRun[] } | null) => body?.check_runs,
      undefined,
      (body: { total_count?: number } | null) => body?.total_count,
    );
    const statuses = await this.pages(
      `/commits/${commit}/statuses`,
      (body: Status[] | null) => body,
    );
    const runs = await this.runs(commit);
    const byId = new Map(runs.map((r) => [r.number, r]));
    // A draft's run speaks for nothing, nor does an older run of a workflow a newer one replaced.
    const seen = new Set<string>();
    const outdated = new Set<number>();
    for (const { event, workflow, number, draft } of runs) {
      if (draft) continue;
      const which = `${event} ${workflow}`;
      if (seen.has(which)) outdated.add(number);
      seen.add(which);
    }
    /** A check run's state; one that ended neutral or skipped outside a draft's run passes, as GitHub merges. */
    const stateOf = (c: CheckRun) => {
      if (c.status !== "completed") return "pending";
      return c.conclusion === "neutral" || c.conclusion === "skipped"
        ? "success"
        : statusOf("completed", c.conclusion);
    };
    // Each name's newest check run, a pull request's run before any other kind: a job of the
    // same name in a push's run is not this pull request's test.
    const fromRuns = new Map<
      string,
      { key: number; status: string; run: number | null; isPull: boolean }
    >();
    for (const c of checkRuns) {
      const its = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(c.details_url ?? "")?.[1];
      const run = its === undefined ? null : Number(its);
      const of = run === null ? undefined : byId.get(run);
      if (of?.draft) continue;
      // A run this commit's list does not hold may be a draft's, or of another commit: not known.
      if (run !== null && !of) continue;
      const isPull = of?.event.startsWith("pull_request") ?? false;
      const was = fromRuns.get(c.name);
      const isBetter = !was || (isPull && !was.isPull) || (isPull === was.isPull && c.id > was.key);
      if (isBetter) fromRuns.set(c.name, { key: c.id, status: stateOf(c), run, isPull });
    }
    const fromStatuses = new Map<string, { key: number; status: string }>();
    for (const s of statuses) {
      const status = s.state === "error" ? "failure" : s.state;
      if (s.id > (fromStatuses.get(s.context)?.key ?? -1))
        fromStatuses.set(s.context, { key: s.id, status });
    }
    // The two have ids of their own sequences, so neither is newer: of one name in both, the worse counts.
    const rank = (s: string) => (s === "success" ? 0 : s === "pending" ? 1 : 2);
    const newest = new Map<string, { status: string; run: number | null }>();
    for (const name of new Set([...fromRuns.keys(), ...fromStatuses.keys()])) {
      const a = fromRuns.get(name);
      const b = fromStatuses.get(name);
      const worse = a && b ? (rank(b.status) > rank(a.status) ? b : a) : (a ?? b);
      newest.set(name, {
        status: (worse as { status: string }).status,
        run: worse === a ? (a?.run ?? null) : null,
      });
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
      else if (status === "failure") failed.push({ name, status, run });
    }
    return {
      state: failed.length > 0 ? "failed" : waiting.length > 0 ? "waiting" : "passed",
      failed,
      waiting,
    };
  }

  async runs(commit: string): Promise<Run[]> {
    this.needCommit(commit);
    const path = `/actions/runs?head_sha=${commit}`;
    const all = await this.pages(
      path,
      (body: { workflow_runs?: RunNode[] } | null) => body?.workflow_runs,
      undefined,
      (body: { total_count?: number } | null) => body?.total_count,
    );
    const draftAt = this.draftAt();
    const out: Run[] = [];
    for (const r of all) {
      if (
        !Number.isInteger(r?.id) ||
        typeof r.event !== "string" ||
        typeof r.path !== "string" ||
        typeof r.status !== "string" ||
        Number.isNaN(Date.parse(r.created_at))
      )
        throw this.error(`forge GET ${path}: a run could not be read`, SOON);
      const isPull = r.event.startsWith("pull_request");
      // A run does not say whether its pull request was a draft when it started: its pull
      // request's history does. One with no pull request named is taken for a draft's, which
      // can only keep a commit waiting, never pass it.
      const pr = r.pull_requests?.[0]?.number;
      let draft: boolean | null = null;
      if (isPull) {
        const at =
          pr === undefined ? { draft: true, afterReady: null } : await draftAt(pr, r.created_at);
        draft = at.draft;
        // GitHub makes a run some seconds after the push it is for, which may have come while it
        // was a draft: one made soon after the ready mark is a full run only once it has ended
        // with none of its jobs skipped. Taken for a draft's wrongly, it only waits.
        if (!draft && at.afterReady !== null && at.afterReady < READY_LAG_MS) {
          const jobs =
            r.status === "completed" && r.conclusion !== "skipped" ? await this.jobs(r.id) : [];
          draft = jobs.length === 0 || jobs.some((j) => j.status === "skipped");
        }
      }
      out.push({
        id: r.id,
        number: r.id,
        workflow: r.path.split("/").at(-1) ?? r.path,
        event: r.event,
        action: null,
        status: statusOf(r.status, r.conclusion),
        draft,
      });
    }
    return out.sort((a, b) => b.id - a.id);
  }

  /**
   * Whether a pull request was a draft at a moment, from its `ready_for_review` and
   * `convert_to_draft` events: before the first of them it was the other way, and with none it
   * always was as it is now. Each pull request's history is read once per call.
   */
  private draftAt(): (
    pr: number,
    at: string,
  ) => Promise<{ draft: boolean; afterReady: number | null }> {
    const known = new Map<
      number,
      Promise<{ now: boolean; changes: { at: number; draft: boolean }[] }>
    >();
    const read = async (pr: number) => {
      const events = await this.pages(
        `/issues/${pr}/events`,
        (body: { event?: string; created_at?: string }[] | null) => body,
      );
      const changes = events
        .filter((e) => e.event === "ready_for_review" || e.event === "convert_to_draft")
        .map((e) => ({ at: Date.parse(e.created_at ?? ""), draft: e.event === "convert_to_draft" }))
        .sort((a, b) => a.at - b.at);
      if (changes.some((c) => Number.isNaN(c.at)))
        throw this.error(`forge GET /issues/${pr}/events: a change has no time`, SOON);
      const now = changes.length === 0 ? (await this.pull(pr)).draft : false;
      return { now, changes };
    };
    return async (pr, at) => {
      if (!known.has(pr)) known.set(pr, read(pr));
      const { now, changes } = await (known.get(pr) as ReturnType<typeof read>);
      if (changes.length === 0) return { draft: now, afterReady: null };
      const when = Date.parse(at);
      // A change in the same second as the run's start is not known to have come first.
      const before = changes.filter((c) => c.at < when).at(-1);
      // Before its first change it was what that change undid.
      const draft = before ? before.draft : !(changes[0] as { draft: boolean }).draft;
      return { draft, afterReady: before && !before.draft ? when - before.at : null };
    };
  }

  async branchRuns(workflow: string): Promise<BranchRun[]> {
    const query = new URLSearchParams({ branch: this.o.protectedBranch });
    const path = `/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`;
    const all = await this.pages(
      path,
      (body: { workflow_runs?: RunNode[] } | null) => body?.workflow_runs,
      BRANCH_RUNS / PAGE,
    );
    const each = [...new Map(all.map((r) => [r.id, r])).values()];
    return each
      .filter((r) => !r.event?.startsWith("pull_request"))
      .map((r) => {
        const at = Date.parse(r.created_at);
        if (!Number.isInteger(r.id) || !isCommit(r.head_sha) || Number.isNaN(at))
          throw this.error(`forge GET ${path}: run ${r.id} could not be read`, SOON);
        return {
          id: r.id,
          commit: r.head_sha,
          status: statusOf(r.status, r.conclusion),
          at,
          updated: r.updated_at,
          url: r.html_url,
        };
      })
      .sort((a, b) => b.id - a.id);
  }

  /** A pull request's list has no line counts, so each commit is read for its own. */
  async commits(pull: number): Promise<PullCommit[]> {
    const path = `/pulls/${pull}/commits`;
    // The list stops at 250 commits; the pull request says how many it has. Read first, so a
    // push in between shows as more in the list, not fewer.
    const has = (await this.json<{ commits?: number } | null>("GET", `/pulls/${pull}`))?.commits;
    const all = await this.pages(path, (body: { sha: string }[] | null) => body);
    if (typeof has === "number" && all.length < has)
      throw this.error(
        `forge GET ${path}: ${all.length} of its ${has} commits came`,
        all.length >= COMMITS_LISTED ? null : SOON,
      );
    const out: PullCommit[] = [];
    for (const { sha } of all) {
      const c = await this.json<{
        parents?: object[];
        stats?: { total?: number };
        commit?: { author?: { email?: string } | null };
      } | null>("GET", `/commits/${sha}`);
      const [by, lines] = [c?.commit?.author?.email, c?.stats?.total];
      if (typeof by !== "string" || !Number.isInteger(lines) || !Array.isArray(c?.parents))
        throw this.error(`forge GET /commits/${sha}: could not be read`, null);
      out.push({ by, lines: lines as number, isMerge: (c?.parents ?? []).length > 1 });
    }
    return out;
  }

  /**
   * A review stands when it is the last approval or request for changes of somebody who may write
   * to the repo, and was not dismissed: as GitHub counts them for a merge.
   */
  async reviews(pull: number): Promise<PullReview[]> {
    const path = `/pulls/${pull}/reviews`;
    // The threads asked about with these reviews are read after them, never before.
    this.threadsOf.delete(pull);
    type Node = { id: number; user: { login: string } | null; state: string; body: string | null };
    const all = await this.pages(path, (body: Node[] | null) => body);
    if (!all.every((r) => typeof r?.id === "number" && typeof r.state === "string"))
      throw this.error(`forge GET ${path}: one could not be read`, SOON);
    const counting = new Map<string, number>();
    for (const r of all.toSorted((a, b) => a.id - b.id)) {
      const by = r.user?.login ?? "";
      if (by && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state))
        counting.set(by.toLowerCase(), r.id);
    }
    const out: PullReview[] = [];
    const writers = new Map<string, boolean>();
    for (const { id, user, state, body } of all) {
      if (state === "PENDING") continue;
      const by = user?.login ?? "";
      const isLast = by !== "" && counting.get(by.toLowerCase()) === id;
      const stands =
        isLast &&
        state !== "DISMISSED" &&
        !sameName(by, this.o.self) &&
        (await this.writes(by, writers));
      out.push({ id, by, body: body ?? "", stands, asks: stands && state === "CHANGES_REQUESTED" });
    }
    return out.sort((a, b) => a.id - b.id);
  }

  /**
   * Whether the account may write to the repo, asked once per look: a permission granted or taken
   * away since counts at the next.
   */
  private async writes(login: string, writers: Map<string, boolean>): Promise<boolean> {
    const known = writers.get(login.toLowerCase());
    if (known !== undefined) return known;
    let can = false;
    try {
      const p = await this.json<{ permission?: string }>(
        "GET",
        `/collaborators/${encodeURIComponent(login)}/permission`,
      );
      can = WRITES.has(p.permission ?? "");
    } catch (e) {
      // Not a collaborator at all.
      if (!(e instanceof ForgeError) || e.status !== 404 || e.refused) throw e;
    }
    writers.set(login.toLowerCase(), can);
    return can;
  }

  /** The unresolved threads that the review began, each with its answers, from GraphQL. */
  async threads(pull: number, review: number): Promise<Thread[]> {
    const all = await this.allThreads(pull);
    return all
      .filter((t) => !t.isResolved && t.comments.nodes[0]?.pullRequestReview?.databaseId === review)
      .map((t) => ({
        path: t.path,
        line: t.line ?? t.originalLine ?? 0,
        removed: t.diffSide === "LEFT",
        said: t.comments.nodes.map((c) => ({ by: c.author?.login ?? "", text: c.body ?? "" })),
      }));
  }

  /** Every thread of a pull request, page by page; read once for the reviews asked about together. */
  private allThreads(pull: number): Promise<ThreadNode[]> {
    const kept = this.threadsOf.get(pull);
    if (kept && Date.now() - kept.at < THREADS_MS) return kept.all;
    const all = this.readThreads(pull);
    this.threadsOf.set(pull, { at: Date.now(), all });
    all.catch(() => this.threadsOf.delete(pull));
    return all;
  }

  private readonly threadsOf = new Map<number, { at: number; all: Promise<ThreadNode[]> }>();

  private async readThreads(pull: number): Promise<ThreadNode[]> {
    const [owner, name] = this.o.repo.split("/");
    type Page = {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: ThreadNode[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        } | null;
      } | null;
    };
    const all: ThreadNode[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: Page = await this.graphql<Page>(
        `query($owner: String!, $name: String!, $pull: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $pull) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { isResolved path line originalLine diffSide comments(first: 100) { pageInfo { hasNextPage } nodes { author { login } body pullRequestReview { databaseId } } } } } } } }`,
        { owner, name, pull, after },
      );
      const threads = data.repository?.pullRequest?.reviewThreads;
      if (!Array.isArray(threads?.nodes) || !threads?.pageInfo)
        throw this.error(`forge GraphQL threads of PR ${pull}: none read`, SOON);
      for (const t of threads.nodes) {
        if (!Array.isArray(t?.comments?.nodes) || typeof t.path !== "string")
          throw this.error(`forge GraphQL threads of PR ${pull}: one could not be read`, SOON);
        // Answers past the first hundred would be lost: said, not passed over.
        if (t.comments.pageInfo?.hasNextPage)
          throw this.error(`PR ${pull} has a thread of more than 100 comments on ${t.path}`, null);
        all.push(t);
      }
      if (!threads.pageInfo.hasNextPage) return all;
      after = threads.pageInfo.endCursor;
    }
    throw new ForgeError(
      `forge GraphQL threads of PR ${pull}: no end after ${MAX_PAGES} pages`,
      null,
    );
  }

  async jobs(run: number): Promise<Job[]> {
    const path = `/actions/runs/${run}/jobs`;
    type Node = {
      id: number;
      name: string;
      status: string;
      conclusion: string | null;
      run_attempt: number;
      runner_name: string | null;
      started_at: string | null;
      html_url: string;
    };
    const all = await this.pages(
      path,
      (body: { jobs?: Node[] } | null) => body?.jobs,
      undefined,
      (body: { total_count?: number } | null) => body?.total_count,
    );
    if (!all.every((j) => typeof j?.id === "number" && typeof j.run_attempt === "number"))
      throw this.error(`forge GET ${path}: one could not be read`, SOON);
    return all.map((j) => ({
      ...{ id: j.id, name: j.name, status: statusOf(j.status, j.conclusion) },
      ...{ attempt: j.run_attempt, ran: Boolean(j.runner_name), url: j.html_url },
    }));
  }

  /** The end of a job's log: GitHub sends all of it from elsewhere, and this cuts the end. */
  async log(job: number, maxBytes = 65_536): Promise<string> {
    const what = `forge GET job ${job} log`;
    let res: Response;
    try {
      res = await this.raw("GET", `/actions/jobs/${job}/logs`);
    } catch (e) {
      throw this.error(`${what}: no answer: ${(e as Error).message}`, SOON);
    }
    const where = res.headers.get("Location");
    // A log kept no longer is no log, as for Forgejo one that has nothing in it. A 404 is that
    // too, unless the repo itself is what the factory can no longer see.
    if (res.status === 410) return "";
    if (res.status === 404) {
      const e = await this.failure(what, res, await res.text().catch(() => ""));
      if (e.refused || e.later) throw e;
      return "";
    }
    if (res.status !== 302 || !where)
      throw res.ok
        ? this.error(`${what}: ${res.status} and no address`, SOON, res.status)
        : await this.failure(what, res, await res.text().catch(() => ""));
    // Its address carries its own grant, which no message repeats, and the token goes to GitHub only.
    keepSecret(where);
    try {
      const got = await fetch(where, { signal: AbortSignal.timeout(FILE_MS), redirect: "error" });
      if (got.status === 404 || got.status === 410) return "";
      if (!got.ok)
        throw this.error(`${what}: ${got.status} from where it is kept`, SOON, got.status);
      const bytes = new Uint8Array(await got.arrayBuffer());
      return new TextDecoder().decode(bytes.subarray(-maxBytes));
    } catch (e) {
      if (e instanceof ForgeError) throw e;
      throw this.error(`${what}: ${(e as Error).message}`, SOON);
    }
  }

  async rerun(run: number, attempt: number): Promise<void> {
    const path = `/actions/runs/${run}`;
    const now = await this.json<{ status?: string; run_attempt?: number } | null>("GET", path);
    if ((now?.run_attempt ?? 0) > attempt) return;
    if (now?.status !== "completed")
      throw this.error(`forge GET ${path}: not finished, but ${now?.status}`, SOON);
    await this.send("POST", `${path}/rerun`);
  }

  /** Who closed it last, from its events; "" for an account that is gone. */
  private async closedBy(number: number): Promise<string> {
    const events = await this.pages(
      `/issues/${number}/events`,
      (body: { id: number; event: string; actor: { login: string } | null }[] | null) => body,
    );
    const last = events.filter((e) => e.event === "closed").sort((a, b) => b.id - a.id)[0];
    if (!last) throw this.error(`PR ${number} is closed, but its events do not say so`, SOON);
    return last.actor?.login ?? "";
  }

  async headOf(branch: string): Promise<string | null> {
    return (await this.heads(branch)).get(`refs/heads/${branch}`) ?? null;
  }

  private async heads(...names: string[]): Promise<Map<string, string>> {
    const main = `refs/heads/${this.o.protectedBranch}`;
    const refs = names.map((n) => `refs/heads/${n}`);
    const { code, said, out } = await this.git(["ls-remote", this.o.cloneUrl, main, ...refs]);
    if (code !== 0) throw this.gitError("ls-remote", said);
    const at = new Map(out.split("\n").map((l) => l.split("\t").reverse() as [string, string]));
    if (!at.has(main)) throw this.error(`git ls-remote: no ${main} in the answer`, SOON);
    return at;
  }

  fetch(): Promise<void> {
    const mine = this.fetching.then(() => this.fetchNow());
    this.fetching = mine.catch(() => {});
    return mine;
  }

  private async fetchNow(): Promise<void> {
    const made = await this.git(["init", "--bare", "--quiet"]);
    if (made.code !== 0) throw this.gitError("init", made.said);
    const wait = ["-c", "gc.autoDetach=false", "-c", "maintenance.autoDetach=false"];
    const fetch = [
      ...wait,
      "fetch",
      "--prune",
      "--no-tags",
      "--quiet",
      this.o.cloneUrl,
      "+refs/heads/*:refs/heads/*",
      // What was attached to pull requests is no code the dispatcher needs.
      `^refs/heads/${RECORDINGS}`,
    ];
    const { code, said } = await this.git(fetch, FETCH_MS);
    if (code !== 0) throw this.gitError("fetch", said);
  }

  private needCommit(commit: string): void {
    if (!isCommit(commit)) throw new Error(`${JSON.stringify(commit)} is not a full commit id`);
  }

  private asPull(body: unknown, path: string): PullRequest {
    const p = body as PullNode | null;
    if (
      !p?.number ||
      !p.title ||
      !p.state ||
      !isCommit(p.head?.sha ?? "") ||
      typeof p.head.ref !== "string" ||
      typeof p.draft !== "boolean"
    )
      throw this.error(`forge ${path}: the pull request could not be read`, SOON);
    // A list leaves `merged` out; there `merged_at` says it.
    const merged = p.merged ?? typeof p.merged_at === "string";
    const made = p.merge_commit_sha ?? "";
    return {
      number: p.number,
      url: p.html_url,
      title: p.title,
      open: p.state === "open",
      merged,
      draft: p.draft,
      branch: p.head.ref,
      head: p.head.sha,
      mergeCommit: merged && isCommit(made) ? made : null,
    };
  }

  /** The token goes to GitHub only, as git over https takes it, through the environment. */
  private async git(
    args: string[],
    timeoutMs = this.timeoutMs,
  ): Promise<{ code: number; out: string; said: string }> {
    const { origin } = new URL(this.o.cloneUrl);
    const basic = Buffer.from(`x-access-token:${this.o.token}`).toString("base64");
    const config = [
      [`http.${origin}/.extraHeader`, `Authorization: Basic ${basic}`],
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
      detached: true,
    });
    let late = false;
    const timer = setTimeout(() => {
      try {
        process.kill(-p.pid, "SIGKILL");
        late = true;
      } catch {}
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
    const own = said.replaceAll(this.o.cloneUrl, "");
    const isFinal = FOR_GOOD.test(own) && !ITS_FAULT.test(own);
    const refused = isFinal && REFUSED.test(own) && !/\[(?:remote )?rejected\]/.test(own);
    return this.error(`git ${what}: ${said}`, isFinal ? null : SOON, undefined, refused);
  }

  /**
   * Every entry of a list that comes in pages: a page shorter than a whole one is the last. Where
   * the list says how long it is (`total`), fewer is no whole list, so it is said, never passed on.
   */
  private async pages<T>(
    path: string,
    rows: (body: never) => T[] | null | undefined,
    first?: number,
    total?: (body: never) => number | null | undefined,
  ): Promise<T[]> {
    const all: T[] = [];
    let count: number | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (first !== undefined && page > first) return all;
      const at = `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`;
      const body = await this.json<never>("GET", at);
      const got = rows(body);
      if (!Array.isArray(got)) throw this.error(`forge GET ${at}: not a list`, SOON);
      const said = total?.(body);
      if (typeof said === "number") count = said;
      all.push(...got);
      if (got.length < PAGE) {
        if (count !== null && all.length < count)
          throw this.error(`forge GET ${path}: ${all.length} of ${count} came`, SOON);
        return all;
      }
    }
    throw new ForgeError(`forge GET ${path}: no end after ${MAX_PAGES} pages`, null);
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const url = new URL(this.o.api);
    const at = url.pathname.replace(/\/$/, "").endsWith("/api/v3")
      ? `${url.origin}/api/graphql`
      : `${url.origin}/graphql`;
    const { status, bytes, headers } = await this.send("POST", at, { query, variables }, true);
    let body: { data?: T; errors?: { message?: string; type?: string }[] };
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw this.error(`forge GraphQL: ${status} without JSON`, SOON, status);
    }
    if (body.errors?.length) {
      const [first] = body.errors;
      const said = `forge GraphQL: ${first?.type ?? ""} ${first?.message ?? ""}`;
      switch (first?.type) {
        case "NOT_FOUND":
          throw this.error(said, null, 404);
        // The token may not do this: the factory's access, not this one call.
        case "FORBIDDEN":
        case "INSUFFICIENT_SCOPES":
          throw this.error(said, null, 403, true);
        // Answered with 200; the headers say when it resets.
        case "RATE_LIMITED": {
          const reset = Number(headers.get("x-ratelimit-reset") ?? Number.NaN);
          throw this.error(
            said,
            reset > 0 ? Math.max(SOON, reset * 1000 - Date.now()) : SOON,
            status,
          );
        }
        default:
          throw this.error(said, SOON, status);
      }
    }
    if (!body.data) throw this.error("forge GraphQL: no data", SOON, status);
    return body.data;
  }

  private async json<T>(method: string, path: string, body?: object): Promise<T> {
    const { status, bytes } = await this.send(method, path, body);
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch {
      throw this.error(`forge ${method} ${path}: ${status} without JSON`, SOON, status);
    }
  }

  private raw(method: string, path: string, body?: object, absolute = false): Promise<Response> {
    const url = absolute ? path : `${this.o.api}/repos/${this.o.repo}${path}`;
    return fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.o.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(method === "PUT" ? FILE_MS : this.timeoutMs),
    });
  }

  private async send(
    method: string,
    path: string,
    body?: object,
    absolute = false,
  ): Promise<{ status: number; bytes: Uint8Array; headers: Headers }> {
    const what = `forge ${method} ${absolute ? "graphql" : path}`;
    let res: Response;
    let bytes: Uint8Array;
    try {
      res = await this.raw(method, path, body, absolute);
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      const { message } = e as Error;
      const isFinal = FOR_GOOD.test(message);
      throw this.error(`${what}: no answer: ${message}`, isFinal ? null : SOON, undefined, isFinal);
    }
    const { status } = res;
    if (res.ok) return { status, bytes, headers: res.headers };
    // The repo's own address is what a 404 is checked against, so its own 404 is not checked again.
    const noProbe = absolute || path === "";
    throw await this.failure(what, res, new TextDecoder().decode(bytes), noProbe);
  }

  /**
   * What an answer that is not ok means, as one ForgeError. A rate limit, a 5xx or a 408 is for
   * later. A redirect (the repo renamed or moved), a 401 or any other 403 is the factory's access.
   * A 404 is the access too when the repo itself is hidden, and otherwise only what was asked.
   */
  private async failure(
    what: string,
    res: Response,
    text: string,
    absolute = false,
  ): Promise<ForgeError> {
    const { status } = res;
    const left = res.headers.get("x-ratelimit-remaining");
    const reset = Number(res.headers.get("x-ratelimit-reset") ?? Number.NaN);
    const retry = Number(res.headers.get("Retry-After") ?? Number.NaN);
    // A primary limit says so in its headers; a secondary one in its text or with Retry-After.
    const isLimit =
      status === 429 ||
      (status === 403 &&
        (left === "0" || retry > 0 || /rate limit|abuse detection|secondary/i.test(text)));
    if (isLimit) {
      const afterMs =
        retry > 0 ? retry * 1000 : reset > 0 ? Math.max(SOON, reset * 1000 - Date.now()) : SOON;
      return this.error(`${what}: ${status} rate limited`, afterMs, status);
    }
    const passes = status === 408 || status >= 500;
    // A redirect of the repo itself is the repo moved; of anything in it, such as a renamed
    // branch, only that thing, unless the repo no longer answers either.
    const isMoved = status >= 300 && status < 400;
    const refused =
      status === 401 || status === 403 || (isMoved && absolute)
        ? true
        : status === 404 || isMoved
          ? await this.isHidden(absolute)
          : false;
    return this.error(`${what}: ${status} ${text}`, passes ? SOON : null, status, refused);
  }

  /** After a 404: whether the repo itself is hidden from the factory. A limit says nothing yet. */
  private async isHidden(absolute: boolean): Promise<boolean> {
    if (absolute) return false;
    try {
      await this.send("GET", "");
      return false;
    } catch (e) {
      if (!(e instanceof ForgeError) || e.later) throw e;
      return e.refused || e.status === 404;
    }
  }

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
