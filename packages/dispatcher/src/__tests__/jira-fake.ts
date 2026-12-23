/**
 * A Jira Cloud site in memory, answering as the real one did on 2026-12-23 (project ACME): the
 * REST API v3 routes the Jira tracker uses, labels with colons, transitions by the state they
 * lead to, comments with entity properties given at creation and shown only with
 * `expand=properties`, "Blocks" links whose `inwardIssue` is the blocker, the same 404 for a
 * ticket gone and one the account may not see, and a 400 for a document Jira refuses.
 */
import type { AdfDoc, AdfNode } from "../adf";

export interface FakeIssue {
  id: string;
  key: string;
  project: string;
  summary: string;
  description: AdfDoc | null;
  status: string;
  resolution: string | null;
  labels: string[];
  type: string;
  parent: string | null;
  assignee: string | null;
  creator: string;
  priority: string;
  comments: FakeComment[];
  properties: Record<string, unknown>;
}
export interface FakeComment {
  id: string;
  body: AdfDoc;
  created: string;
  author: { accountId: string; displayName: string; accountType: string };
  properties: { key: string; value: { about?: string } }[];
}
interface Link {
  type: string;
  /** For Blocks: the blocker. */
  inward: string;
  outward: string;
}

const STATES: Record<string, string> = {
  "To Do": "new",
  "In Progress": "indeterminate",
  Done: "done",
  "Won't Do": "done",
};
export const SELF = "acct-factory";

/**
 * What Jira refused on 2026-12-23: a quote in a quote, an empty one, a heading or rule in one,
 * and an expand in an expand (a nestedExpand is taken there).
 */
function refused(nodes: AdfNode[] = [], inQuote = false, inExpand = false): boolean {
  if (nodes.some((n) => inExpand && n.type === "expand")) return true;
  const allowed = [
    "paragraph",
    "bulletList",
    "orderedList",
    "codeBlock",
    "listItem",
    "text",
    "hardBreak",
  ];
  return nodes.some(
    (n) =>
      (inQuote && !allowed.includes(n.type)) ||
      (n.type === "blockquote" && !n.content?.length) ||
      refused(n.content, inQuote || n.type === "blockquote", inExpand || n.type === "expand"),
  );
}

export class FakeJira {
  readonly issues = new Map<string, FakeIssue>();
  readonly links: Link[] = [];
  readonly requests: { method: string; path: string; body: unknown }[] = [];
  /** Answers to give in place of the next ones, by `METHOD path-prefix`. */
  readonly next: {
    match: string;
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
    /** Do what was asked first, then give this answer: the answer was lost. */
    after?: boolean;
  }[] = [];
  /** Whether search sees an issue: real search lags a write by seconds. */
  searchLag = false;
  /** How many searches a newly made issue stays out of, as real search lags a create by seconds. */
  lagSearches = 0;
  private readonly unseen = new Map<string, number>();
  /** Whether a transition is taken without moving the issue. */
  stuck = false;
  /** The transitions the workflow offers now; all of them when null. */
  offered: string[] | null = null;
  /** Called while a ticket's comments are read, after the first page: a person comments then. */
  duringRead: ((i: FakeIssue) => void) | null = null;
  /** Whether the account may browse the project. */
  browse = true;
  /** The project's setup. */
  types = [
    { name: "Task", subtask: false },
    { name: "Epic", subtask: false },
    { name: "Subtask", subtask: true },
  ];
  linkTypes = [
    { name: "Blocks", inward: "is blocked by", outward: "blocks" },
    { name: "Relates", inward: "relates to", outward: "relates to" },
  ];
  priorities = ["Highest", "High", "Medium", "Low", "Lowest"];
  private n = 0;
  private c = 10000;
  private server: ReturnType<typeof Bun.serve> | null = null;
  url = "";

  start(): this {
    this.server = Bun.serve({ port: 0, fetch: (r) => this.handle(r) });
    this.url = `http://localhost:${this.server.port}`;
    return this;
  }
  stop(): void {
    this.server?.stop(true);
  }

  add(over: Partial<FakeIssue> = {}): FakeIssue {
    this.n++;
    const project = over.project ?? "ACME";
    const i: FakeIssue = {
      id: String(13000 + this.n),
      key: `${project}-${this.n}`,
      project,
      summary: "a ticket",
      description: null,
      status: "To Do",
      resolution: null,
      labels: [],
      type: "Task",
      parent: null,
      assignee: null,
      creator: "acct-person",
      priority: "Medium",
      comments: [],
      properties: {},
      ...over,
    };
    this.issues.set(i.key, i);
    return i;
  }

  comment(
    key: string,
    text: string,
    by = { accountId: "acct-person", displayName: "a reviewer", accountType: "atlassian" },
    at = new Date(Date.now() + this.c).toISOString(),
  ): FakeComment {
    const c: FakeComment = {
      id: String(++this.c),
      body: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      },
      created: at,
      author: by,
      properties: [],
    };
    this.issues.get(key)?.comments.push(c);
    return c;
  }

  private status(name: string) {
    return { name, statusCategory: { key: STATES[name] ?? "new" } };
  }

  private shown(i: FakeIssue) {
    const links = this.links
      .filter((l) => l.inward === i.key || l.outward === i.key)
      .map((l, k) => {
        const other = l.inward === i.key ? l.outward : l.inward;
        const o = this.issues.get(other) as FakeIssue;
        // A link shows the other's state, and not its resolution.
        const side = { key: o.key, fields: { summary: o.summary, status: this.status(o.status) } };
        // On the blocker its link names the blocked one as outward; on the blocked, the blocker as inward.
        return {
          id: String(k),
          type: { name: l.type },
          ...(l.inward === i.key ? { outwardIssue: side } : { inwardIssue: side }),
        };
      });
    return {
      id: i.id,
      key: i.key,
      fields: {
        summary: i.summary,
        description: i.description,
        status: this.status(i.status),
        resolution: i.resolution ? { name: i.resolution } : null,
        labels: [...i.labels],
        creator: { accountId: i.creator },
        assignee: i.assignee ? { accountId: i.assignee } : null,
        project: { key: i.project, name: i.project === "ACME" ? "Agent Factory proof" : i.project },
        issuelinks: links,
        subtasks: [...this.issues.values()]
          .filter((s) => s.parent === i.key)
          .map((s) => ({ key: s.key, fields: { status: this.status(s.status) } })),
      },
    };
  }

  /** The keys JQL finds, for the forms the tracker sends. */
  private find(jql: string): FakeIssue[] {
    let all = [...this.issues.values()];
    const project = /project = "([^"]+)"/.exec(jql);
    if (project) all = all.filter((i) => i.project === project[1]);
    const label = /labels = "([^"]+)"/.exec(jql);
    if (label) all = all.filter((i) => i.labels.includes(label[1] as string));
    const keys = /key in \(([^)]*)\)/.exec(jql);
    if (keys) {
      const want = (keys[1] as string).split(",").map((k) => k.trim().replace(/"/g, ""));
      all = all.filter((i) => want.includes(i.key));
    }
    if (this.searchLag) return [];
    const shown = all.filter((i) => (this.unseen.get(i.key) ?? 0) <= 0);
    for (const [k, left] of this.unseen) this.unseen.set(k, left - 1);
    return /ORDER BY created ASC/.test(jql) ? shown : shown.reverse();
  }

  private async handle(r: Request): Promise<Response> {
    const u = new URL(r.url);
    const path = u.pathname;
    const body = r.method === "GET" ? null : await r.json().catch(() => null);
    this.requests.push({ method: r.method, path: path + u.search, body });
    if (
      r.headers.get("authorization") !==
      `Basic ${Buffer.from("bot@example.com:jira-token-0123456789").toString("base64")}`
    )
      return Response.json({ errorMessages: ["unauthorized"] }, { status: 401 });
    const canned = this.next.findIndex((n) => `${r.method} ${path}`.startsWith(n.match));
    if (canned >= 0) {
      const [n] = this.next.splice(canned, 1);
      if (n?.after) await this.answer(r, u, body);
      return Response.json(n?.body ?? {}, { status: n?.status ?? 200, headers: n?.headers ?? {} });
    }
    return this.answer(r, u, body);
  }

  private async answer(r: Request, u: URL, body: unknown): Promise<Response> {
    const path = u.pathname;
    const ok = (b: unknown, status = 200) => Response.json(b, { status });
    const none = (status = 204) => new Response(null, { status });
    const bad = (why: string) => ok({ errorMessages: [why], errors: {} }, 400);
    const gone = () =>
      ok({ errorMessages: ["Issue does not exist or you do not have permission to see it."] }, 404);
    if (path === "/rest/api/3/myself") return ok({ accountId: SELF });
    if (path === "/rest/api/3/mypermissions")
      return ok({ permissions: { BROWSE_PROJECTS: { havePermission: this.browse } } });
    if (path === "/rest/api/3/project/ACME") return ok({ key: "ACME", issueTypes: this.types });
    if (path === "/rest/api/3/project/ACME/statuses")
      return ok([{ name: "Task", statuses: Object.keys(STATES).map((name) => ({ name })) }]);
    if (path.startsWith("/rest/api/3/project/")) return ok({ errorMessages: ["No project"] }, 404);
    if (path === "/rest/api/3/issueLinkType") return ok({ issueLinkTypes: this.linkTypes });
    if (path === "/rest/api/3/priority") return ok(this.priorities.map((name) => ({ name })));
    if (path === "/rest/api/3/search/jql" && r.method === "POST") {
      const b = body as {
        jql: string;
        maxResults: number;
        nextPageToken?: string;
        fields: string[];
      };
      const all = this.find(b.jql);
      const from = Number(b.nextPageToken ?? 0);
      const page = all.slice(from, from + b.maxResults);
      return ok({
        issues: page.map((i) => {
          const s = this.shown(i).fields as Record<string, unknown>;
          return {
            id: i.id,
            key: i.key,
            fields: Object.fromEntries(b.fields.map((f) => [f, s[f]])),
          };
        }),
        ...(from + b.maxResults < all.length ? { nextPageToken: String(from + b.maxResults) } : {}),
      });
    }
    if (path === "/rest/api/3/issue" && r.method === "POST") {
      const f = (body as { fields: Record<string, unknown> }).fields;
      const type = (f.issuetype as { name: string }).name;
      if (!this.types.some((t) => t.name === type)) return bad(`issuetype ${type} is not valid`);
      const priority = (f.priority as { name: string } | undefined)?.name;
      if (priority && !this.priorities.includes(priority)) return bad(`priority ${priority}`);
      if (refused((f.description as AdfDoc | undefined)?.content)) return bad("INVALID_INPUT");
      const i = this.add({
        summary: f.summary as string,
        description: (f.description as AdfDoc) ?? null,
        labels: (f.labels as string[]) ?? [],
        type,
        parent: (f.parent as { key: string } | undefined)?.key ?? null,
        assignee: (f.assignee as { accountId: string } | undefined)?.accountId ?? null,
        priority: priority ?? "Medium",
        creator: SELF,
      });
      if (this.lagSearches > 0) this.unseen.set(i.key, this.lagSearches);
      return ok({ id: i.id, key: i.key }, 201);
    }
    if (path === "/rest/api/3/issueLink" && r.method === "POST") {
      const b = body as {
        type: { name: string };
        inwardIssue: { key: string };
        outwardIssue: { key: string };
      };
      if (!this.linkTypes.some((l) => l.name === b.type.name)) return bad("No issue link type");
      this.links.push({
        type: b.type.name,
        inward: b.inwardIssue.key,
        outward: b.outwardIssue.key,
      });
      return none(201);
    }
    const m = /^\/rest\/api\/3\/issue\/([^/]+)(\/.*)?$/.exec(path);
    const i = m ? this.issues.get(decodeURIComponent(m[1] as string)) : undefined;
    if (!m || !i || !this.browse) return gone();
    const rest = m[2] ?? "";
    if (rest === "" && r.method === "GET") return ok(this.shown(i));
    if (rest === "" && r.method === "PUT") {
      const b = body as {
        fields?: Record<string, unknown>;
        update?: { labels?: ({ add: string } | { remove: string })[] };
      };
      if (refused((b.fields?.description as AdfDoc | undefined)?.content))
        return bad("INVALID_INPUT");
      for (const op of b.update?.labels ?? []) {
        if ("add" in op && !i.labels.includes(op.add)) i.labels.push(op.add);
        if ("remove" in op) i.labels = i.labels.filter((l) => l !== op.remove);
      }
      if (b.fields?.description) i.description = b.fields.description as AdfDoc;
      return none();
    }
    const prop = /^\/properties\/([\w-]+)$/.exec(rest);
    if (prop && r.method === "GET")
      return (prop[1] as string) in i.properties
        ? ok({ key: prop[1], value: i.properties[prop[1] as string] })
        : ok({ errorMessages: ["no property"] }, 404);
    if (prop && r.method === "PUT") {
      i.properties[prop[1] as string] = body;
      return none(200);
    }
    if (rest === "/transitions" && r.method === "GET")
      return ok({
        transitions: Object.keys(STATES)
          .filter((name) => this.offered === null || this.offered.includes(name))
          .map((name) => ({ id: name, name, to: { name } })),
      });
    if (rest === "/transitions" && r.method === "POST") {
      if (!this.stuck) i.status = (body as { transition: { id: string } }).transition.id;
      return none();
    }
    if (rest === "/comment" && r.method === "GET") {
      const at = Number(u.searchParams.get("startAt") ?? 0);
      const most = Number(u.searchParams.get("maxResults") ?? 50);
      const newest = u.searchParams.get("orderBy") === "-created";
      const withProps = (u.searchParams.get("expand") ?? "").split(",").includes("properties");
      const ordered = newest ? [...i.comments].reverse() : i.comments;
      // A person comments while the pages are read: after the first one is served.
      if (at > 0) this.duringRead?.(i);
      return ok({
        comments: ordered
          .slice(at, at + most)
          .map((c) => (withProps ? c : { ...c, properties: undefined })),
        total: i.comments.length,
        maxResults: most,
        startAt: at,
      });
    }
    if (rest === "/comment" && r.method === "POST") {
      const b = body as { body: AdfDoc; properties?: FakeComment["properties"] };
      if (refused(b.body.content)) return bad("INVALID_INPUT");
      const c = this.comment(i.key, "", {
        accountId: SELF,
        displayName: "Factory",
        accountType: "atlassian",
      });
      c.body = b.body;
      c.properties = b.properties ?? [];
      return ok({ id: c.id }, 201);
    }
    const cm = /^\/comment\/(\d+)$/.exec(rest);
    if (cm && r.method === "PUT") {
      const c = i.comments.find((x) => x.id === cm[1]);
      if (!c) return ok({ errorMessages: ["no comment"] }, 404);
      if (refused((body as { body: AdfDoc }).body.content)) return bad("INVALID_INPUT");
      c.body = (body as { body: AdfDoc }).body;
      return ok({ id: c.id });
    }
    return ok({ errorMessages: [`no route ${r.method} ${path}`] }, 404);
  }
}
