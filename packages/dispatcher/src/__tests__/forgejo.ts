/**
 * A stand-in for Forgejo over real HTTP: git's own server for the repository,
 * and an API that answers in the shapes measured on 17.0.2 on 2026-12-12.
 */
import { mkdirSync } from "node:fs";

export const TOKEN = "bot-token-value";
export const REPO = "Org/app";
export const CHECKS = ["CI / Build (pull_request)", "CI / CI Gate (pull_request)"];

export interface Pull {
  number: number;
  title: string;
  state: string;
  merged: boolean;
  /** What its merge made of the protected branch. */
  made?: string;
  ref: string;
  from: string;
  base?: string;
  body?: string;
  closed_at?: string;
  /** Its branch is gone: then only the label still has the name. */
  deleted?: string;
}
interface Run {
  id: number;
  index_in_repo: number;
  event: string;
  status: string;
  head_sha: string;
  event_payload: string;
}
/** One of the protected branch, as the list of those has it. */
interface MainRun {
  id: number;
  status: string;
  commit_sha: string;
  trigger_event: string;
  created: string;
  updated: string;
  html_url: string;
}
interface Job {
  id: number;
  name: string;
  status: string;
  attempt: number;
  /** 0 until a runner has it. */
  task_id: number;
  html_url: string;
}
interface Status {
  id: number;
  context: string;
  status: string;
  target_url: string;
  /** The commit it is about. Without one it is about every commit. */
  sha?: string;
}

/** What a job says of its runner's task and its page. */
const ran = (id: number, task_id: number) => ({
  ...{ needs: null, task_id, html_url: `https://f/${id}` },
});

/** Git with nobody's settings, as a person of no account. */
export const git = (dir: string, ...args: string[]): string => {
  const p = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (p.exitCode !== 0) throw new Error(`git ${args}: ${p.stderr}`);
  return p.stdout.toString().trim();
};

export class Forgejo {
  pulls: Pull[] = [];
  runs: Run[] = [];
  /** The runs of ci.yml on main, newest first. */
  onMain: MainRun[] = [];
  statuses: Status[] = [];
  timeline: { id: number; type: string; at: string; user: { login: string } | null }[] = [];
  /** The reviews of every pull request, and what each says about places in the change. */
  reviews: object[] = [];
  remarks: Record<number, object[]> = {};
  /** The commits of every pull request, where a test does not want git's. */
  commits: object[] | null = null;
  /** The attempt and the state of run 7, which has two jobs. */
  seven = { attempt: 1, status: "failure" };
  /** The jobs of any other run. */
  jobs: Record<number, Job[]> = {};
  protection: object = { enable_status_check: true, status_check_contexts: CHECKS };
  logs: Record<number, string> = {};
  /** What is attached to a pull request. */
  assets: { pull: number; name: string; text: string }[] = [];
  /** The repo's labels, by name. One it does not have is left out, as a real one may. */
  repoLabels: string[] = [];
  /** Said in place of the labels a pull request has, for one that answers oddly. */
  labelAnswer: unknown = undefined;
  /** What each pull request is labelled. */
  labels: Record<number, string[]> = {};
  /** The changes asked of the API, in order. */
  writes: string[] = [];
  /** Comments on each issue, as the forge lists them; each is the bot's own. */
  issueComments = new Map<number, { body: string; user: { login: string } }[]>();
  /** Every request as `method path`, with what it was authorized by. */
  asked: { what: string; auth: string | null }[] = [];
  /** Answers the next matching request instead of the stand-in. */
  instead: ((what: string) => Response | Promise<Response | undefined> | undefined)[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  /** `origin` is a folder for its repository. `headOf` says where a pull request's branch is, if not git. */
  constructor(
    readonly origin: string,
    private readonly headOf?: (p: Pull) => string,
  ) {
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(origin, "config", "http.receivepack", "true");
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => this.answer(req),
    });
  }

  stop(): void {
    this.server.stop(true);
  }
  /** What a client of it needs. */
  get access() {
    const at = `http://127.0.0.1:${this.server.port}`;
    return {
      ...{ api: `${at}/api/v1`, repo: REPO, cloneUrl: `${at}/${REPO}.git` },
      ...{ protectedBranch: "main", token: TOKEN, self: "agent-bot" },
    };
  }

  /** Its head, or null while its branch is not there. */
  private headOrNull(p: Pull): string | null {
    try {
      return this.shaOf(p);
    } catch {
      return null;
    }
  }

  private shaOf(p: Pull): string {
    return p.deleted ?? this.headOf?.(p) ?? git(this.origin, "rev-parse", `refs/heads/${p.ref}`);
  }

  /** As the API shows it. */
  node(p: Pull) {
    return {
      number: p.number,
      html_url: `https://forge.example/${REPO}/pulls/${p.number}`,
      title: p.title,
      state: p.state,
      merged: p.merged,
      merge_commit_sha: p.made ?? null,
      draft: /^(?:WIP:|\[WIP\])/i.test(p.title),
      closed_at: p.state === "closed" ? (p.closed_at ?? "2026-01-01T00:00:09Z") : null,
      head: {
        ref: p.deleted ? `refs/pull/${p.number}/head` : p.ref,
        label: p.ref,
        sha: this.shaOf(p),
        repo: { full_name: p.from },
      },
    };
  }

  /** Newest first, without the merge that ended it. */
  private commitsOf(p: Pull): object[] {
    if (this.commits) return this.commits;
    const range = p.made ? `${p.made}^1..${p.made}^2` : `main..${this.shaOf(p)}`;
    const said = git(this.origin, "log", "--numstat", "--format=%x01%H %ae %P", range);
    return said
      .split("\x01")
      .slice(1)
      .map((c) => {
        const [head = "", ...files] = c.trim().split("\n").filter(Boolean);
        const [sha, email, ...parents] = head.split(" ");
        const changed = files.flatMap((f) => f.split("\t").slice(0, 2).map(Number));
        return {
          ...{ sha, commit: { author: { email } }, parents: parents.map((of) => ({ sha: of })) },
          stats: { total: changed.reduce((a, b) => a + b, 0) },
        };
      });
  }

  /** Its address has another number than its id, as on a forge with more than one repo. */
  addRun(
    sha: string,
    draft: boolean,
    event = "pull_request",
    action = "opened",
    workflow = "ci.yml",
  ): Run {
    const run = {
      id: this.runs.length + 1,
      index_in_repo: this.runs.length + 101,
      workflow_id: workflow,
      event,
      status: "running",
      head_sha: sha,
      event_payload:
        event === "pull_request" ? JSON.stringify({ action, pull_request: { draft } }) : "",
    };
    this.runs.push(run);
    return run;
  }

  private async answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(`/api/v1/repos/${REPO}`, "");
    const what = `${req.method} ${path}${url.search}`;
    this.asked.push({ what, auth: req.headers.get("Authorization") });
    const answer = await this.instead[0]?.(what);
    if (answer) {
      this.instead.shift();
      return answer;
    }
    return path.startsWith(`/${REPO}.git`)
      ? this.gitHttp(req, path, url.search.slice(1))
      : this.api(req, path, url.searchParams);
  }

  /** Git's own HTTP server, which wants the token for everything. */
  private async gitHttp(req: Request, path: string, query: string): Promise<Response> {
    if (req.headers.get("Authorization") !== `token ${TOKEN}`)
      return new Response("no", { status: 401, headers: { "WWW-Authenticate": "Basic" } });
    // As the forge does: a push to a pull request's branch starts its CI, as "synchronized".
    const open = this.pulls.filter((p) => p.state === "open" && p.from === REPO);
    const was = new Map(open.map((p) => [p, this.headOrNull(p)]));
    const p = Bun.spawn(["git", "http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: this.origin,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        REMOTE_USER: "agent-bot",
        PATH_INFO: path.replace(`/${REPO}.git`, ""),
        QUERY_STRING: query,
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
    for (const [pull, before] of was) {
      const now = this.headOrNull(pull);
      if (now !== null && now !== before)
        this.addRun(now, pull.title.startsWith("WIP:"), "pull_request", "synchronized");
    }
    return new Response(out.subarray(end + 4), { status, headers });
  }

  private async api(req: Request, path: string, query: URLSearchParams): Promise<Response> {
    if (req.headers.get("Authorization") !== `token ${TOKEN}`)
      return Response.json({ message: "access token does not exist" }, { status: 401 });
    const { pulls, seven } = this;
    const limit = Number(query.get("limit") ?? 30);
    const page = Number(query.get("page") ?? 1);
    const cut = <T>(rows: T[]) => rows.slice((page - 1) * limit, page * limit);
    const labelled = Number(/^\/issues\/(\d+)\/labels$/.exec(path)?.[1]);
    if (labelled && req.method === "POST" && this.labelAnswer !== undefined)
      return Response.json(this.labelAnswer);
    if (labelled && req.method === "POST") {
      const { labels: names } = JSON.parse(await req.text()) as { labels: string[] };
      this.writes.push(`POST ${path} ${JSON.stringify(names)}`);
      // As Forgejo 17.0.2 looks them up: by name, with SQL's IN, the collation deciding case.
      const known = (n: string) => this.repoLabels.find((l) => l.toLowerCase() === n.toLowerCase());
      const asked = names.map(known).filter((n): n is string => n !== undefined);
      const now = [...new Set([...(this.labels[labelled] ?? []), ...asked])];
      this.labels[labelled] = now;
      return Response.json(now.map((name, i) => ({ id: i + 1, name })));
    }
    const its = Number(/^\/issues\/(\d+)\/assets$/.exec(path)?.[1]);
    if (its && req.method === "GET")
      return Response.json(this.assets.filter((a) => a.pull === its));
    if (its) {
      const file = (await req.formData()).get("attachment");
      if (!(file instanceof Blob)) return Response.json({ message: "no file" }, { status: 400 });
      const name = query.get("name") ?? "";
      this.assets.push({ pull: its, name, text: await file.text() });
      return Response.json({ id: this.assets.length, name, size: file.size }, { status: 201 });
    }
    const body = req.method === "GET" ? {} : JSON.parse((await req.text()) || "{}");
    if (req.method !== "GET") this.writes.push(`${req.method} ${path} ${JSON.stringify(body)}`);
    const route = `${req.method} ${path}`;

    if (route === "GET ") return Response.json({ full_name: REPO });
    // A comment on a pull request is one on its issue, as in Forgejo.
    const commented = /^(POST|GET) \/issues\/(\d+)\/comments$/.exec(route);
    if (commented) {
      const issue = Number(commented[2]);
      const list = this.issueComments.get(issue) ?? [];
      if (commented[1] === "GET") return Response.json(list);
      list.push({ body: body.body, user: { login: "agent-bot" } });
      this.issueComments.set(issue, list);
      return Response.json({ id: this.writes.length, body: body.body }, { status: 201 });
    }
    const branch = /^GET \/branches\/(.+)$/.exec(route)?.[1];
    if (branch && branch !== "main") {
      try {
        git(
          this.origin,
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${decodeURIComponent(branch)}`,
        );
      } catch {
        return Response.json({ message: "branch not found" }, { status: 404 });
      }
      return Response.json({ name: decodeURIComponent(branch) });
    }
    const deleted = /^DELETE \/branches\/(.+)$/.exec(route)?.[1];
    if (deleted) {
      const ref = `refs/heads/${decodeURIComponent(deleted)}`;
      try {
        git(this.origin, "rev-parse", "--verify", "--quiet", ref);
      } catch {
        return Response.json({ message: "branch not found" }, { status: 404 });
      }
      git(this.origin, "update-ref", "-d", ref);
      return new Response(null, { status: 204 });
    }
    if (route === "GET /branches/main") return Response.json(this.protection);
    if (route === "GET /pulls")
      return Response.json(
        cut(
          pulls
            .filter(
              (p) =>
                ["all", p.state].includes(query.get("state") ?? "open") &&
                p.ref === query.get("head") &&
                (p.base ?? "main") === query.get("base"),
            )
            .map((p) => this.node(p)),
        ),
      );
    if (route === "POST /pulls") {
      const { title, head, body: text } = body as { title: string; head: string; body: string };
      if (pulls.some((p) => p.ref === head && p.state === "open" && p.from === REPO))
        return Response.json({ message: "pull request already exists" }, { status: 409 });
      const made = {
        ...{ number: pulls.length + 1, title, state: "open", merged: false },
        ...{ ref: head, from: REPO, body: text },
      };
      pulls.push(made);
      // And opening one starts its CI, a draft's too.
      const tip = this.headOrNull(made);
      if (tip !== null) this.addRun(tip, title.startsWith("WIP:"), "pull_request", "opened");
      return Response.json(this.node(made), { status: 201 });
    }
    const pull = pulls.find((p) => path === `/pulls/${p.number}`);
    if (pull && req.method === "PATCH") {
      const { title, state, body: text } = body as Record<string, string | undefined>;
      if (pull.merged) return Response.json({ message: "merged" }, { status: 412 });
      if (title !== undefined) pull.title = title;
      if (text !== undefined) pull.body = text;
      if (state !== undefined && state !== pull.state) {
        pull.state = state;
        pull.closed_at = "2026-01-01T00:00:09Z";
        this.timeline.push({
          id: this.timeline.length + 1,
          type: state === "open" ? "reopen" : "close",
          at: pull.closed_at,
          user: { login: "agent-bot" },
        });
        if (state === "open")
          this.addRun(this.shaOf(pull), pull.title.startsWith("WIP:"), "pull_request", "reopened");
      }
      return Response.json(this.node(pull), { status: 201 });
    }
    if (pull && req.method === "GET") return Response.json(this.node(pull));
    const of = pulls.find((p) => route === `GET /pulls/${p.number}/commits`);
    if (of) return Response.json(cut(this.commitsOf(of)));
    if (/^GET \/pulls\/\d+\/reviews$/.test(route)) return Response.json(cut(this.reviews));
    const review = /^GET \/pulls\/\d+\/reviews\/(\d+)\/comments$/.exec(route)?.[1];
    if (review) return Response.json(this.remarks[Number(review)] ?? []);
    if (/^GET \/issues\/\d+\/timeline$/.test(route)) {
      const rows = cut(this.timeline.filter((e) => e.at >= (query.get("since") ?? "")));
      // Inline comments are dropped after the page was cut.
      const shown = rows.filter((e) => e.type !== "inline");
      return Response.json(shown.length ? shown : null);
    }
    const commit = /^GET \/commits\/([0-9a-f]{40})\/statuses$/.exec(route)?.[1];
    if (commit) {
      return Response.json(cut(this.statuses.filter((s) => (s.sha ?? commit) === commit)));
    }
    if (route === "GET /actions/runs" && query.has("ref")) {
      const rows = this.onMain.filter(
        () => query.get("ref") === "refs/heads/main" && query.get("workflow_id") === "ci.yml",
      );
      return Response.json({ workflow_runs: cut(rows), total_count: rows.length });
    }
    if (route === "GET /actions/runs") {
      const rows = this.runs.filter((r) => r.head_sha === query.get("head_sha"));
      return Response.json({ workflow_runs: cut(rows), total_count: rows.length });
    }
    if (route === "GET /actions/runs/7/jobs")
      return Response.json([
        { id: 70, name: "Build", status: "failure", attempt: seven.attempt, ...ran(70, 9) },
        { id: 71, name: "Gate", status: "skipped", attempt: seven.attempt, ...ran(71, 0) },
      ]);
    if (route === "GET /actions/runs/7") return Response.json({ id: 7, status: seven.status });
    if (route === "POST /actions/runs/7/rerun") {
      this.seven = { attempt: seven.attempt + 1, status: "waiting" };
      return new Response(null, { status: 204 });
    }
    const again = /^(GET|POST) \/actions\/runs\/(\d+)(\/rerun)?$/.exec(route);
    const run = this.runs.find((r) => r.id === Number(again?.[2]));
    if (run && again?.[1] === "GET") return Response.json({ id: run.id, status: run.status });
    if (run && again?.[3]) {
      run.status = "waiting";
      for (const j of this.jobs[run.id] ?? [])
        Object.assign(j, { attempt: j.attempt + 1, status: "waiting", task_id: 0 });
      // Each job says anew that it waits.
      const its = this.statuses.filter((s) => s.target_url.includes(`/runs/${run.index_in_repo}/`));
      for (const s of new Map(its.map((s) => [s.context, s])).values())
        this.statuses.push({ ...s, id: this.statuses.length + 1, status: "pending" });
      return new Response(null, { status: 204 });
    }
    const jobs = this.jobs[Number(/^GET \/actions\/runs\/(\d+)\/jobs$/.exec(route)?.[1])];
    if (jobs) return Response.json(jobs);
    const log = this.logs[Number(/^\/actions\/jobs\/(\d+)\/logs$/.exec(path)?.[1])];
    if (log !== undefined) {
      const last = Number(/^bytes=-(\d+)$/.exec(req.headers.get("Range") ?? "")?.[1]);
      if (log === "") return new Response("invalid range", { status: 416 });
      return new Response(log.slice(-last), { status: 206 });
    }
    return Response.json({ message: "The target couldn't be found." }, { status: 404 });
  }
}
