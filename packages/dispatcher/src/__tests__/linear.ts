import { buildSchema, GraphQLError, graphql } from "graphql";

/**
 * A stand-in for Linear over real HTTP. It runs the client's own queries
 * against Linear's schema, so one that asks for the wrong thing fails here.
 * What it says about a wrong ticket, token or client is what api.linear.app
 * answered on 2026-12-12. That it refuses a comment id it has seen, and to take
 * off a label that is not on, is assumed.
 */
type Args = Record<string, unknown>;
type Filter = Record<
  string,
  { eq?: string; in?: string[]; some?: { name: { eq: string } }; key?: { eq: string } }
>;
/** Linear names these types of state itself; a team names its states. */
const TYPES: Record<string, string> = {
  Todo: "unstarted",
  Done: "completed",
  Canceled: "canceled",
  Duplicate: "duplicate",
};

const SCHEMA = buildSchema(await Bun.file(`${import.meta.dir}/linear.graphql`).text());
export const SECRET = "client-secret-value";
/** A person's key, which goes without "Bearer". */
export const KEY = "lin-api-key-0123456789";
/** Who decides. */
export const DECIDER = "5f0f3f0e-0000-4000-8000-000000000001";
export const UNAUTHENTICATED = {
  errors: [
    {
      message: "Authentication required, not authenticated",
      extensions: {
        type: "authentication error",
        code: "AUTHENTICATION_ERROR",
        statusCode: 401,
        userError: true,
        userPresentableMessage: "You need to authenticate to access this operation.",
      },
    },
  ],
};

interface Issue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description: string | null;
  archivedAt: string | null;
  trashed: boolean | null;
  state: string;
  project: { id: string; name: string } | null;
  labels: string[];
  creator?: { id: string } | null;
  assignee?: { id: string } | null;
}

export const refusal = (message: string) =>
  new GraphQLError(message, {
    extensions: { type: "invalid input", code: "INPUT_ERROR", userError: true },
  });
type PageArgs = { first?: number; filter?: Filter; includeArchived?: boolean };

export class Linear {
  issue: Issue = {
    id: "uuid-1",
    identifier: "ENG-1",
    title: "A ticket",
    url: "https://linear.app/x/issue/ENG-1",
    description: "words",
    archivedAt: null,
    trashed: null,
    state: "Todo",
    project: { id: "p1", name: "Backend" },
    labels: ["l-bug", "l-ready"],
  };
  states = ["Todo", "In Progress", "In Review"];
  /** The ticket is in another team now, and still answers to its old name. */
  moved = false;
  labels: { id: string; name: string; team: { id: string } | null }[] = [
    { id: "l-bug", name: "Bug", team: null },
    { id: "l-other", name: "agent:blocked", team: { id: "t2" } },
    { id: "l-ready", name: "agent:ready", team: { id: "t1" } },
    { id: "l-active", name: "agent:active", team: { id: "t1" } },
    { id: "l-blocked", name: "agent:blocked", team: { id: "t1" } },
    { id: "l-spec", name: "agent:needs-spec", team: null },
    { id: "l-stop", name: "agent:stop", team: { id: "t1" } },
  ];
  comments: {
    id: string;
    issueId: string;
    body: string;
    archivedAt?: string;
    createdAt?: string;
    /** Who wrote it; null for an integration. The factory by default. */
    user?: { id: string; name?: string; app?: boolean } | null;
    /** A person in a synced thread, such as Slack's. */
    externalUser?: { id: string; name?: string } | null;
  }[] = [];
  /** The tickets that were filed, and what each is linked to. */
  filed: (Args & { id: string; state: string; labels: string[]; archivedAt?: string })[] = [];
  /** The links to the ticket, from the one that each starts at. */
  blockers: { type: string; key: string; state: string; trashed?: boolean; archivedAt?: string }[] =
    [];
  links: { issueId: string; relatedIssueId: string; type: string }[] = [];
  templates: (Args & { id: string; description: string })[] = [];
  /** The changes that were made, by name. */
  writes: string[] = [];
  tokens: string[] = [];
  /** The person's key is no longer good. */
  revoked = false;
  asked: { auth: string | null; form: URLSearchParams }[] = [];
  /** Every query's name, in order. */
  queries: string[] = [];
  now = 1_000_000;
  lifetime = 2_591_999;
  /** Answers the next requests instead of the stand-in: the hook of each failure test. */
  instead: ((path: string, name: string) => Response | Promise<Response> | undefined)[] = [];
  /** Runs before the change of this name is made, as somebody else at the same moment. */
  before: Record<string, () => void> = {};
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => this.answer(req),
  });

  stop(): void {
    this.server.stop(true);
  }
  get api(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }
  /** The names of the labels on the ticket. */
  get on(): string[] {
    return this.labels.filter((l) => this.issue.labels.includes(l.id)).map((l) => l.name);
  }

  private async answer(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const text = await req.text();
    const { query = "", variables = {} } =
      path === "/graphql" ? (JSON.parse(text) as { query: string; variables: Args }) : {};
    const name = /\{\s*(\w+)\(/.exec(query)?.[1] ?? "";
    if (name) this.queries.push(name);
    const other = await this.instead[0]?.(path, name);
    if (other) {
      this.instead.shift();
      return other;
    }
    if (path === "/oauth/token") {
      this.asked.push({ auth: req.headers.get("Authorization"), form: new URLSearchParams(text) });
      const token = `access-token-${this.asked.length}`;
      this.tokens.push(token);
      return Response.json({
        access_token: token,
        token_type: "Bearer",
        expires_in: this.lifetime,
        scope: "read write",
      });
    }
    const given = req.headers.get("Authorization") ?? "";
    const isToken = given.startsWith("Bearer ") && this.tokens.includes(given.slice(7));
    if (!isToken && (given !== KEY || this.revoked))
      return Response.json(UNAUTHENTICATED, { status: 401 });
    return Response.json(
      await graphql({
        schema: SCHEMA,
        source: query,
        rootValue: this.root,
        variableValues: variables,
      }),
    );
  }

  private matches(row: Record<string, unknown>, filter: Filter = {}): boolean {
    return Object.entries(filter).every(([field, { eq, in: any, some, key }]) => {
      // An issue's team, by its key: the one the ticket is in now.
      if (key) return row.teamKey === key.eq;
      if (some)
        return this.labels.some(
          (l) => l.name === some.name.eq && (row[field] as string[]).includes(l.id),
        );
      const value = row[field] as string;
      return (eq === undefined || value === eq) && (any === undefined || any.includes(value));
    });
  }
  private page(rows: () => object[]) {
    return ({ first = 50, last, filter, includeArchived }: PageArgs & { last?: number }) => {
      const all = rows()
        .filter((r) => includeArchived || !(r as { archivedAt?: string }).archivedAt)
        .filter((r) => this.matches(r as Record<string, unknown>, filter));
      if (last !== undefined)
        return {
          nodes: all.slice(-last),
          pageInfo: { hasNextPage: false, hasPreviousPage: all.length > last },
        };
      return {
        nodes: all.slice(0, first),
        pageInfo: { hasNextPage: all.length > first, hasPreviousPage: false },
      };
    };
  }

  private readonly root = {
    issue: ({ id }: Args) => {
      const names = [this.issue.id, this.issue.identifier, ...(this.moved ? ["OPS-5"] : [])];
      const own = this.filed[Number(/^ENG-1(\d\d)$/.exec(id as string)?.[1])];
      if (!own && !names.includes(id as string)) throw refusal("Entity not found: Issue");
      const {
        state,
        labels: on,
        ...rest
      } = own
        ? {
            ...{ ...this.issue, id: own.id, identifier: id, state: own.state, labels: own.labels },
            ...{ title: own.title, description: own.description },
          }
        : this.issue;
      const before = this.filed
        .map((f, i) => ({ type: "blocks", key: `ENG-${100 + i}`, state: f.state, id: f.id }))
        .filter((f) => this.links.some((l) => l.issueId === f.id && l.relatedIssueId === own?.id));
      return {
        ...rest,
        ...(this.moved ? { identifier: "OPS-5" } : {}),
        state: { id: `s-${state}`, name: state, type: TYPES[state] ?? "started" },
        creator: rest.creator ?? null,
        assignee: rest.assignee ?? null,
        comments: this.page(() =>
          this.comments
            .filter((c) => c.issueId === rest.id)
            .map((c) => ({
              ...c,
              createdAt: c.createdAt ?? new Date(this.now).toISOString(),
              user:
                c.user === undefined
                  ? { id: "factory-user", name: "Agent Factory", app: true }
                  : c.user && { name: c.user.id, app: false, ...c.user },
              externalUser: c.externalUser && { name: c.externalUser.id, ...c.externalUser },
            })),
        ),
        team: {
          id: "t1",
          states: this.page(() => this.states.map((name) => ({ id: `s-${name}`, name }))),
        },
        labels: this.page(() => this.labels.filter((l) => on.includes(l.id))),
        inverseRelations: this.page(() => [
          ...(own ? (before as Linear["blockers"]) : this.blockers)
            .map((b) => ({ ...b }))
            .map(({ type, key, state: at, trashed = null, archivedAt = null }) => ({
              type,
              issue: {
                identifier: key,
                trashed,
                archivedAt,
                state: { type: TYPES[at] ?? "started" },
              },
            })),
        ]),
      };
    },
    issues: this.page(() => [
      {
        id: this.issue.id,
        identifier: this.issue.identifier,
        archivedAt: this.issue.archivedAt,
        labels: this.issue.labels,
        teamKey: this.moved ? "OPS" : "ENG",
      },
      ...this.filed.map((f, i) => ({
        ...f,
        teamKey: "ENG",
        identifier: `ENG-${100 + i}`,
        url: `https://linear.app/x/issue/ENG-${100 + i}`,
        state: { id: `s-${f.state}`, name: f.state, type: TYPES[f.state] ?? "started" },
        relations: this.page(() =>
          this.links
            .filter((l) => l.issueId === f.id)
            .map((l) => ({ relatedIssue: { id: l.relatedIssueId } })),
        ),
      })),
    ]),
    teams: this.page(() => [{ id: "t1", key: "ENG" }]),
    issueLabels: this.page(() => this.labels),
    comments: this.page(() => this.comments),
    templates: () => this.templates,
    viewer: () => ({ id: "factory-user" }),
    templateCreate: ({ input }: Args) => {
      this.before.templateCreate?.();
      const t = input as Linear["templates"][0];
      if (this.templates.some((other) => other.id === t.id)) throw refusal("Entity already exists");
      this.templates.push(t);
      this.writes.push("templateCreate");
      return { success: true };
    },
    templateUpdate: ({ id, input }: Args) => {
      const t = this.templates.find((other) => other.id === id);
      if (!t) throw refusal("Entity not found: Template");
      Object.assign(t, input);
      this.writes.push("templateUpdate");
      return { success: true };
    },
    issueUpdate: ({ id, input }: Args) => {
      this.before.issueUpdate?.();
      const { stateId, addedLabelIds, removedLabelIds, description } = input as {
        stateId?: string;
        description?: string;
        addedLabelIds?: string[];
        removedLabelIds?: string[];
      };
      const issue = [this.issue, ...this.filed].find((i) => i.id === id);
      if (!issue) throw refusal("Entity not found: Issue");
      if (removedLabelIds?.some((l) => !issue.labels.includes(l))) throw refusal("Label not on it");
      if (stateId && !this.states.includes(stateId.slice(2)))
        throw refusal("Entity not found: State");
      if (stateId) issue.state = stateId.slice(2);
      if (description !== undefined) issue.description = description;
      issue.labels = [...issue.labels, ...(addedLabelIds ?? [])].filter(
        (l) => !removedLabelIds?.includes(l),
      );
      this.writes.push("issueUpdate");
      return { success: true };
    },
    issueCreate: ({ input }: Args) => {
      this.before.issueCreate?.();
      const f = input as Args & { id: string };
      if (this.filed.some((other) => other.id === f.id)) throw refusal("Entity already exists");
      if (f.teamId !== "t1") throw refusal("Entity not found: Team");
      // One filed below another goes to whom that one is; a question goes to its decider.
      if (f.assigneeId !== (f.parentId ? this.issue.assignee?.id : DECIDER))
        throw refusal("Entity not found: User");
      if (f.parentId && f.parentId !== this.issue.id) throw refusal("Entity not found: Issue");
      this.filed.push({ ...f, state: "Todo", labels: (f.labelIds as string[] | undefined) ?? [] });
      this.writes.push("issueCreate");
      return { success: true };
    },
    issueRelationCreate: ({ input }: Args) => {
      const l = input as Linear["links"][0];
      if (!this.filed.some((f) => f.id === l.issueId)) throw refusal("Entity not found: Issue");
      this.links.push(l);
      this.writes.push("issueRelationCreate");
      return { success: true };
    },
    commentCreate: ({ input }: Args) => {
      this.before.commentCreate?.();
      const c = input as { id: string; issueId: string; body: string };
      if (![this.issue, ...this.filed].some((i) => i.id === c.issueId))
        throw refusal("Entity not found: Issue");
      if (this.comments.some((other) => other.id === c.id)) throw refusal("Entity already exists");
      this.comments.push(c);
      this.writes.push("commentCreate");
      return { success: true };
    },
    commentUpdate: ({ id, input }: Args) => {
      const c = this.comments.find((other) => other.id === id);
      if (!c) throw refusal("Entity not found: Comment");
      c.body = (input as { body: string }).body;
      this.writes.push("commentUpdate");
      return { success: true };
    },
    commentResolve: ({ id }: Args) => {
      const c = this.comments.find((other) => other.id === id) as
        | { resolvedAt?: string }
        | undefined;
      if (!c) throw refusal("Entity not found: Comment");
      c.resolvedAt = "2026-12-20T00:00:00.000Z";
      this.writes.push("commentResolve");
      return { success: true };
    },
  };
}
