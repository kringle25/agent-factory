/**
 * A stand-in for GitHub over real HTTP: git's own server for the repository, wanting the token as
 * Basic `x-access-token`, and an API that answers in the shapes measured on github.com on
 * 2026-12-23 (see the header of github.ts).
 */
import { mkdirSync } from "node:fs";

export const TOKEN = "gh-token-value-0123456789";
export const REPO = "org/app";
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;

export const git = (dir: string, ...args: string[]): string => {
  const p = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.invalid",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.invalid",
    },
  });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
};

export interface Pull {
  number: number;
  title: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  ref: string;
  from?: string;
  made?: string;
  /** How many commits it says it has. */
  commits?: number;
  /** Its head when last seen: GitHub keeps it once the branch is deleted. */
  last?: string;
}
export interface Run {
  id: number;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  run_attempt: number;
  created_at: string;
  updated_at: string;
  html_url: string;
  pull_requests?: { number: number }[];
}

export class GitHub {
  pulls: Pull[] = [];
  runs: Run[] = [];
  checkRuns: object[] = [];
  statuses: object[] = [];
  jobs: Record<number, object[]> = {};
  logs: Record<number, string> = {};
  labels: string[] = ["agent-made", "Bug"];
  pullLabels: Record<number, string[]> = {};
  comments = new Map<number, { body: string; user: { login: string } }[]>();
  contents = new Map<string, string>();
  events: Record<
    number,
    { id: number; event: string; actor: { login: string } | null; created_at?: string }[]
  > = {};
  reviews: Record<number, object[]> = {};
  threads: Record<number, object[]> = {};
  permissions: Record<string, string> = {};
  protection: object | null = null;
  rules: object[] = [];
  commitStats: Record<string, number> = {};
  /** What `update-branch` answers next: 202, or a 422 with its message. */
  update: { status: number; message?: string; moves?: boolean } = { status: 202, moves: true };
  /** Whether marking a pull request ready starts a run, as a workflow with ready_for_review does. */
  runsOnReady = true;
  /** Every request as `method path`, with what it was authorized by. */
  asked: { what: string; auth: string | null }[] = [];
  /** Answers the next matching request instead of the stand-in. */
  instead: ((what: string) => Response | undefined)[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(readonly origin: string) {
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(origin, "config", "http.receivepack", "true");
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.answer(req) });
  }

  stop(): void {
    this.server.stop(true);
  }

  get at(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  get access() {
    return {
      ...{ api: this.at, repo: REPO, cloneUrl: `${this.at}/${REPO}.git` },
      ...{ protectedBranch: "main", token: TOKEN, self: "agent-bot" },
    };
  }

  private head(p: Pull): string {
    if (p.made) return p.made;
    // GitHub keeps a pull request's head once its branch is deleted.
    try {
      p.last = git(this.origin, "rev-parse", `refs/heads/${p.ref}`);
    } catch (e) {
      if (!p.last) throw e;
    }
    return p.last;
  }

  node(p: Pull) {
    return {
      number: p.number,
      node_id: `PR_${p.number}`,
      html_url: `https://github.com/${REPO}/pull/${p.number}`,
      title: p.title,
      state: p.state,
      merged: p.merged,
      merged_at: p.merged ? "2026-01-01T00:00:00Z" : null,
      draft: p.draft,
      merge_commit_sha: p.made ?? null,
      commits: p.commits ?? 1,
      head: { ref: p.ref, sha: this.head(p), repo: { full_name: p.from ?? REPO } },
    };
  }

  addRun(sha: string, o: Partial<Run> = {}): Run {
    const id = 5000 + this.runs.length;
    const run: Run = {
      id,
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      status: "completed",
      conclusion: "success",
      head_sha: sha,
      run_attempt: 1,
      created_at: "2026-12-23T07:00:00Z",
      updated_at: "2026-12-23T07:05:00Z",
      html_url: `https://github.com/${REPO}/actions/runs/${id}`,
      pull_requests: this.pulls
        .filter((p) => (o.event ?? "pull_request") === "pull_request" && this.head(p) === sha)
        .map((p) => ({ number: p.number })),
      ...o,
    };
    this.runs.push(run);
    return run;
  }

  private async answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const what = `${req.method} ${url.pathname}${url.search}`;
    this.asked.push({ what, auth: req.headers.get("Authorization") });
    const instead = this.instead[0]?.(what);
    if (instead) {
      this.instead.shift();
      return instead;
    }
    if (url.pathname.startsWith(`/${REPO}.git`)) return this.gitHttp(req, url);
    if (url.pathname.startsWith("/blob/"))
      return new Response(this.logs[Number(url.pathname.slice(6))] ?? "");
    if (req.headers.get("Authorization") !== `Bearer ${TOKEN}`)
      return this.say(401, "Bad credentials");
    if (url.pathname === "/graphql")
      return this.graphql(
        (await req.json()) as { query: string; variables: Record<string, unknown> },
      );
    const path = url.pathname.replace(`/repos/${REPO}`, "");
    const body =
      req.method === "GET" || req.method === "DELETE" ? {} : await req.json().catch(() => ({}));
    return this.api(req.method, path, url.searchParams, body as Record<string, unknown>);
  }

  private say(status: number, message: string): Response {
    return Response.json({ message, status: `${status}` }, { status });
  }

  private paged<T>(all: T[], q: URLSearchParams): T[] {
    const per = Number(q.get("per_page") ?? 30);
    const page = Number(q.get("page") ?? 1);
    return all.slice((page - 1) * per, page * per);
  }

  private api(
    method: string,
    path: string,
    q: URLSearchParams,
    body: Record<string, unknown>,
  ): Response {
    const pullAt = /^\/pulls\/(\d+)$/.exec(path);
    const issue = /^\/issues\/(\d+)\/(labels|comments|events)$/.exec(path);
    if (path === "" && method === "GET") return Response.json({ full_name: REPO });
    if (path === "/pulls" && method === "GET") {
      const [, name] = (q.get("head") ?? "").split(":");
      const state = q.get("state") ?? "open";
      const all = this.pulls.filter(
        (p) => p.ref === name && (state === "all" || p.state === state),
      );
      return Response.json(
        this.paged(
          all.map((p) => this.node(p)),
          q,
        ),
      );
    }
    if (path === "/pulls" && method === "POST") {
      if (this.pulls.some((p) => p.ref === body.head && p.state === "open"))
        return this.say(422, "A pull request already exists");
      const p: Pull = {
        number: this.pulls.length + 1,
        title: `${body.title}`,
        state: "open",
        merged: false,
        draft: body.draft === true,
        ref: `${body.head}`,
      };
      this.pulls.push(p);
      return Response.json(this.node(p), { status: 201 });
    }
    if (pullAt) {
      const p = this.pulls.find((x) => x.number === Number(pullAt[1]));
      if (!p) return this.say(404, "Not Found");
      if (method === "PATCH") {
        if (typeof body.title === "string") p.title = body.title;
        if (body.state === "closed" || body.state === "open") {
          p.state = body.state;
          this.events[p.number] ??= [];
          this.events[p.number]?.push({
            id: Date.now() + Math.random(),
            event: body.state === "closed" ? "closed" : "reopened",
            actor: { login: "agent-bot" },
            created_at: new Date().toISOString(),
          });
        }
      }
      return Response.json(this.node(p));
    }
    if (/^\/pulls\/\d+\/update-branch$/.test(path)) {
      if (this.update.status === 202 && this.update.moves) {
        const p = this.pulls.find((x) => path === `/pulls/${x.number}/update-branch`);
        if (p) {
          const head = this.head(p);
          const tree = git(this.origin, "rev-parse", `${head}^{tree}`);
          const main = git(this.origin, "rev-parse", "refs/heads/main");
          const merge = git(
            this.origin,
            "commit-tree",
            tree,
            "-p",
            head,
            "-p",
            main,
            "-m",
            "merge main",
          );
          git(this.origin, "update-ref", `refs/heads/${p.ref}`, merge);
        }
      }
      return this.update.status === 202
        ? Response.json({ message: "Updating pull request branch." }, { status: 202 })
        : this.say(this.update.status, this.update.message ?? "");
    }
    if (path === "/labels")
      return Response.json(
        this.paged(
          this.labels.map((name) => ({ name })),
          q,
        ),
      );
    if (issue?.[2] === "labels") {
      const n = Number(issue[1]);
      if (method === "POST") {
        // GitHub makes a label it does not have.
        for (const l of body.labels as string[]) if (!this.labels.includes(l)) this.labels.push(l);
        this.pullLabels[n] = [
          ...new Set([...(this.pullLabels[n] ?? []), ...(body.labels as string[])]),
        ];
      }
      return Response.json((this.pullLabels[n] ?? []).map((name) => ({ name })));
    }
    if (issue?.[2] === "comments") {
      const list = this.comments.get(Number(issue[1])) ?? [];
      if (method === "POST") list.push({ body: `${body.body}`, user: { login: "agent-bot" } });
      this.comments.set(Number(issue[1]), list);
      return Response.json(method === "POST" ? list.at(-1) : this.paged(list, q), {
        status: method === "POST" ? 201 : 200,
      });
    }
    if (issue?.[2] === "events")
      return Response.json(this.paged(this.events[Number(issue[1])] ?? [], q));
    const content = /^\/contents\/(.+)$/.exec(path);
    if (content) {
      const key = `${q.get("ref") ?? body.branch}:${content[1]}`;
      if (method === "PUT") {
        if (this.contents.has(`${body.branch}:${content[1]}`))
          return this.say(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
        this.contents.set(`${body.branch}:${content[1]}`, `${body.content}`);
        return Response.json(
          { content: { html_url: `https://github.com/${REPO}/blob/${body.branch}/${content[1]}` } },
          { status: 201 },
        );
      }
      return this.contents.has(key)
        ? Response.json({
            html_url: `https://github.com/${REPO}/blob/${q.get("ref")}/${content[1]}`,
          })
        : this.say(404, "Not Found");
    }
    if (path === "/git/refs" && method === "POST") {
      const ref = `${body.ref}`;
      try {
        git(this.origin, "rev-parse", "--verify", ref);
        return this.say(422, "Reference already exists");
      } catch {
        git(this.origin, "update-ref", ref, `${body.sha}`);
        return Response.json({ ref }, { status: 201 });
      }
    }
    const ref = /^\/git\/refs\/heads\/(.+)$/.exec(path);
    if (ref && method === "DELETE") {
      try {
        git(this.origin, "update-ref", "-d", `refs/heads/${ref[1]}`);
        return new Response(null, { status: 204 });
      } catch {
        return this.say(422, "Reference does not exist");
      }
    }
    const branch = /^\/branches\/(.+)$/.exec(path);
    if (branch) {
      const name = decodeURIComponent(branch[1] as string);
      try {
        git(this.origin, "rev-parse", "--verify", `refs/heads/${name}`);
      } catch {
        return this.say(404, "Branch not found");
      }
      return Response.json({ name, protection: this.protection });
    }
    if (/^\/rules\/branches\//.test(path)) return Response.json(this.paged(this.rules, q));
    const commit = /^\/commits\/([0-9a-f]{40})(?:\/(check-runs|statuses))?$/.exec(path);
    if (commit?.[2] === "check-runs")
      return Response.json({ check_runs: this.paged(this.checkRuns, q) });
    if (commit?.[2] === "statuses") return Response.json(this.paged(this.statuses, q));
    if (commit)
      return Response.json({
        parents: git(this.origin, "rev-list", "--parents", "-n1", commit[1] as string)
          .split(" ")
          .slice(1)
          .map((sha) => ({ sha })),
        stats: { total: this.commitStats[commit[1] as string] ?? 3 },
        commit: { author: { email: "agent-bot@example.invalid" } },
      });
    if (/^\/pulls\/\d+\/commits$/.test(path)) {
      const p = this.pulls.find((x) => `/pulls/${x.number}/commits` === path);
      return Response.json(this.paged(p ? [{ sha: this.head(p) }] : [], q));
    }
    if (path === "/actions/runs") {
      const sha = q.get("head_sha");
      return Response.json({
        workflow_runs: this.paged(
          this.runs.filter((r) => r.head_sha === sha),
          q,
        ),
      });
    }
    if (/^\/actions\/workflows\/.+\/runs$/.test(path))
      return Response.json({
        workflow_runs: this.paged(
          this.runs.filter((r) => r.event === "push"),
          q,
        ),
      });
    const run = /^\/actions\/runs\/(\d+)(\/jobs|\/rerun)?$/.exec(path);
    if (run) {
      const r = this.runs.find((x) => x.id === Number(run[1]));
      if (!r) return this.say(404, "Not Found");
      if (run[2] === "/jobs") return Response.json({ jobs: this.paged(this.jobs[r.id] ?? [], q) });
      if (run[2] === "/rerun") {
        r.run_attempt += 1;
        r.status = "queued";
        return new Response(null, { status: 201 });
      }
      return Response.json(r);
    }
    const log = /^\/actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (log)
      return new Response(null, {
        status: 302,
        headers: { Location: `${this.at}/blob/${log[1]}` },
      });
    if (/^\/pulls\/\d+\/reviews$/.test(path))
      return Response.json(this.paged(this.reviews[Number(path.split("/")[2])] ?? [], q));
    const perm = /^\/collaborators\/(.+)\/permission$/.exec(path);
    if (perm) {
      const p = this.permissions[decodeURIComponent(perm[1] as string)];
      return p ? Response.json({ permission: p }) : this.say(404, "Not a collaborator");
    }
    return this.say(404, `the stand-in has no ${method} ${path}`);
  }

  private graphql(body: { query: string; variables: Record<string, unknown> }): Response {
    if (body.query.includes("markPullRequestReadyForReview")) {
      const n = Number(`${body.variables.id}`.replace("PR_", ""));
      const p = this.pulls.find((x) => x.number === n);
      if (!p) return Response.json({ errors: [{ type: "NOT_FOUND", message: "no such PR" }] });
      p.draft = false;
      this.events[p.number] ??= [];
      this.events[p.number]?.push({
        id: Date.now() + Math.random(),
        event: "ready_for_review",
        actor: { login: "agent-bot" },
        created_at: new Date().toISOString(),
      });
      // A workflow that asks for ready_for_review starts a full run of its head.
      if (this.runsOnReady) {
        const run = this.addRun(this.head(p), {
          created_at: new Date(Date.now() + 1000).toISOString(),
          pull_requests: [{ number: p.number }],
        });
        this.jobs[run.id] = [
          {
            ...{ id: run.id * 10, name: "test", status: "completed", conclusion: "success" },
            ...{ run_attempt: 1, runner_name: "r", started_at: "x", html_url: "u" },
          },
        ];
      }
      return Response.json({
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
      });
    }
    const n = Number(body.variables.pull);
    const after = Number(body.variables.after ?? 0);
    const all = this.threads[n] ?? [];
    const page = all.slice(after, after + 100);
    const more = after + 100 < all.length;
    return Response.json({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: page,
              pageInfo: { hasNextPage: more, endCursor: more ? String(after + 100) : null },
            },
          },
        },
      },
    });
  }

  /** Git's own HTTP server, which wants the token as GitHub does. */
  private async gitHttp(req: Request, url: URL): Promise<Response> {
    if (req.headers.get("Authorization") !== BASIC)
      return new Response("no", { status: 401, headers: { "WWW-Authenticate": "Basic" } });
    const p = Bun.spawn(["git", "http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: this.origin,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        REMOTE_USER: "agent-bot",
        PATH_INFO: url.pathname.replace(`/${REPO}.git`, ""),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers.get("Content-Type") ?? "",
        HTTP_CONTENT_ENCODING: req.headers.get("Content-Encoding") ?? "",
        GIT_PROTOCOL: req.headers.get("Git-Protocol") ?? "",
      },
      stdin: new Uint8Array(await req.arrayBuffer()),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [said, why, code] = await Promise.all([p.stdout.bytes(), p.stderr.text(), p.exited]);
    const out = Buffer.from(said);
    if (code !== 0 || !out.includes("\r\n\r\n"))
      return new Response(`git http-backend ended with ${code}: ${why}`, { status: 500 });
    const end = out.indexOf("\r\n\r\n");
    const headers = new Headers();
    for (const line of out.subarray(0, end).toString().split("\r\n")) {
      const at = line.indexOf(":");
      headers.append(line.slice(0, at), line.slice(at + 1).trim());
    }
    const status = Number.parseInt(headers.get("Status") ?? "200", 10);
    return new Response(out.subarray(end + 4), { status, headers });
  }
}
