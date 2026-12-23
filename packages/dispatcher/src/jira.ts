/**
 * Jira Cloud, the second tracker: the same contract as Linear (`tracker.ts`), over
 * Jira's REST API v3 with an account's email and API token.
 *
 * Jira's side, as measured on a Jira Cloud site:
 *  - A label may hold a colon (`agent:ready`), and JQL finds it: `labels = "agent:ready"`.
 *    Labels are added and taken off one by one in one update, so nothing a person changed since
 *    the read is undone.
 *  - A state is reached by a transition, found by the name of the state it leads to.
 *  - A comment can carry entity properties, given when it is made and kept (one write, no window
 *    between); they come back only with `expand=properties`. The factory's comment for an
 *    `about` is the one whose `af` property names it, so asked again it writes nothing.
 *  - Comments can be read newest first (`orderBy=-created`).
 *  - Issue properties are not found by JQL without an app that indexes them, so a ticket the
 *    factory files carries a label of its own (`af-<id>`), which JQL finds; it is the factory's
 *    only when the factory created it, since cloning a ticket copies its labels.
 *  - Search shows a new ticket 0.9 to 2.4 s after it is made.
 *  - A JQL search of a project that does not exist answers 200 with nothing found: the project
 *    is checked once (`scheme`), or a wrong key would read as "no work".
 *  - A "Blocks" link made with A as `inwardIssue` and B as `outwardIssue` reads "A blocks B" on
 *    A's page; on B it is listed under `inwardIssue: A`. The link types' names are the site's
 *    own: the one whose outward word is "blocks", and the one whose words are "relates to".
 *  - An issue that is gone, or asked with credentials Jira does not take, or one the account may
 *    not see, all answer the same 404; `/myself` answers 401 for the second, and the account's
 *    BROWSE_PROJECTS permission tells the third, so a 404 is a ticket gone only when neither.
 *    JQL cannot tell a deleted key from one that never was either. One case is left that no
 *    answer of Jira's tells apart: a ticket hidden from the account by an issue security level,
 *    while it may browse the project, reads as gone. Give the factory's account every security
 *    level of the project, or none is used on its tickets.
 *  - Comments and descriptions are Atlassian Document Format (`adf.ts`). Jira refuses (400) a
 *    document it does not take, so `adf.ts` writes only what it does.
 *  - Jira has no resolved comments: a comment that is over is folded into an expand titled
 *    "Over", with its text kept.
 *  - Jira has no ticket templates in its API: the template is kept as a ticket of its own,
 *    labelled for the factory, with the text to copy.
 *
 * What a 400 says is about the factory's request or the project's setup (a field the screen
 * lacks, a type the scheme lacks), never about one ticket; a 404 or 409 is about the ticket.
 */
import { type AdfDoc, fromAdf, toAdf } from "./adf";
import { type TicketTracker, TooManyLinks, TrackerError } from "./providers";
import { keepSecret, redact } from "./secrets";
import {
  AGENT_LABELS,
  type AgentLabel,
  type Before,
  type Filed,
  type Notes,
  nameOf,
  type Part,
  type Question,
  type STOP,
  shortOf,
  type Ticket,
  type Trouble,
} from "./tracker";

export interface JiraOptions {
  /** `https://example.atlassian.net` */
  site: string;
  /** The account the factory signs in with, and its API token. */
  email: string;
  token: string;
  /** The project the factory's tickets are in, as their keys begin: ACME. */
  project: string;
  timeoutMs?: number;
}

/** What Jira answered that was not ok, with its status. */
class JiraError extends TrackerError {
  constructor(
    message: string,
    later: { afterMs: number } | null,
    whose: "ticket" | "factory",
    readonly status: number,
  ) {
    super(message, later, whose);
  }
}

interface Status {
  name: string;
  statusCategory: { key: string };
}
interface IssueFields {
  summary: string;
  description: AdfDoc | null;
  status: Status;
  resolution: { name: string } | null;
  labels: string[];
  creator: { accountId: string } | null;
  assignee: { accountId: string } | null;
  project: { key: string; name: string };
  issuelinks?: {
    type: { name: string };
    inwardIssue?: { key: string; fields: { status: Status } };
    outwardIssue?: { key: string };
  }[];
  subtasks?: { key: string; fields: { status: Status } }[];
}
interface Issue {
  id: string;
  key: string;
  fields: IssueFields;
}
interface Found {
  key: string;
  fields: Partial<Pick<IssueFields, "labels" | "status" | "resolution" | "creator">>;
}
interface Comment {
  id: string;
  body: AdfDoc | null;
  created: string;
  author: { accountId: string; displayName?: string; accountType: string } | null;
  properties?: { key: string; value: { about?: string } }[];
}
/** What the factory needs of the project's setup, by the site's own names. */
interface Scheme {
  states: Set<string>;
  task: string;
  subtask: string;
  /** The project's priority above its middle one, or none when it has none that names it. */
  high: string | null;
  blocks: string;
  relates: string;
}

const SOON = 60_000;
/** Jira's search catches up with a change in seconds; a label just changed is read as it was. */
const SETTLE_MS = 60_000;
const FIELDS =
  "summary,description,status,resolution,labels,creator,assignee,project,issuelinks,subtasks";
/** The property the factory keys its comments by, and the one its template keeps its mark in. */
const PROP = "af";
const MARK = "af-template";
/** How a comment the factory folded away is known. */
const OVER = "Over";
/** The resolutions, and the names of done states, that end a ticket without its work. */
const DROPPED =
  /won'?t|duplicate|declined|cannot|cancel|obsolete|invalid|reject|abandon|not a bug|out of scope|supersed/i;
/** Who counts as a person: a person's account, or a service desk's customer. */
const PEOPLE = ["atlassian", "customer"];
/** Comments read at most, the newest. */
const MOST_COMMENTS = 5000;
const isAgents = (name: string) => (AGENT_LABELS as readonly string[]).includes(name);
/** The label of what the factory filed under this id; no part takes one on from its ticket. */
const tagOf = (id: string) => `af-${id}`;
const isTag = (label: string) => /^af-[0-9a-f]{16}$/.test(label);

/** How a ticket ended: done, or dropped by its resolution or the name of its state; null while open. */
function endOf(f: Partial<Pick<IssueFields, "status" | "resolution">>): "done" | "dropped" | null {
  if (f.status?.statusCategory.key !== "done") return null;
  return DROPPED.test(f.resolution?.name ?? "") || DROPPED.test(f.status.name) ? "dropped" : "done";
}

/**
 * Each comment once: one made while the pages are read moves every later page by one, so the
 * comment at a page's edge comes twice.
 */
function once(comments: Comment[]): Comment[] {
  const seen = new Set<string>();
  return comments.filter((c) => !seen.has(c.id) && seen.add(c.id));
}

/** The fields of a request that one ticket gave: Jira refusing one is that ticket's to put right. */
const TICKET_FIELDS = new Set(["assignee", "description", "summary", "comment", "parent"]);

/** Jira Cloud, the second tracker. */
export class JiraTracker implements TicketTracker {
  readonly settleMs = SETTLE_MS;
  private readonly timeoutMs: number;
  private readonly auth: string;
  private viewer: Promise<string> | null = null;
  private setup: Promise<Scheme> | null = null;
  /** What this process filed, by its label: search shows it only seconds later. */
  private readonly made = new Map<string, string>();
  /** How long a new ticket is waited for in search: 10 s, four times the longest measured. */
  protected seenWait = { tries: 20, everyMs: 500 };

  constructor(private readonly o: JiraOptions) {
    // Plain http only on this host, where a test's fake site is.
    if (!/^(https:\/\/[^@\s/]+|http:\/\/localhost:\d+)$/.test(o.site))
      throw new Error("site is not a plain https address");
    if (!/^[A-Z][A-Z0-9]+$/.test(o.project)) throw new Error(`not a project's key: ${o.project}`);
    if (!/^[\x21-\x7e]+$/.test(o.token)) throw new Error("token is empty or not usable");
    this.auth = `Basic ${Buffer.from(`${o.email}:${o.token}`).toString("base64")}`;
    keepSecret(o.token);
    keepSecret(this.auth.slice(6));
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }

  async ticket(key: string): Promise<Ticket> {
    const i = await this.read(key);
    if (!i) throw new TrackerError(`Jira has no ticket ${key}`, null, "ticket");
    const { blocks } = await this.scheme();
    const blockers = (i.fields.issuelinks ?? [])
      .filter((l) => l.type.name === blocks && l.inwardIssue)
      .map((l) => l.inwardIssue as NonNullable<typeof l.inwardIssue>);
    if (blockers.length > 250)
      throw new TooManyLinks(
        `${key}: more than 250 tickets block it, and the factory reads no more`,
      );
    // A link shows a blocker's state, not its resolution: those that are done are read again.
    const done = blockers.filter((b) => b.fields.status.statusCategory.key === "done");
    const ended = new Map<string, "done" | "dropped" | null>();
    if (done.length) {
      const jql = `key in (${done.map((b) => `"${b.key}"`).join(",")})`;
      for (const f of await this.search(jql, done.length, ["status", "resolution"]))
        ended.set(f.key, endOf(f.fields));
    }
    const before: Before[] = blockers.map((b) => ({
      key: b.key,
      // Read again, it is what it says now: not ended is open, whatever its link still shows.
      is: ended.has(b.key)
        ? (ended.get(b.key) ?? "open")
        : b.fields.status.statusCategory.key === "done"
          ? "done"
          : "open",
    }));
    return {
      id: i.id,
      key: i.key,
      title: i.fields.summary,
      url: `${this.o.site}/browse/${i.key}`,
      description: fromAdf(i.fields.description),
      state: i.fields.status.name,
      closed: i.fields.status.statusCategory.key === "done",
      end: endOf(i.fields),
      creator: i.fields.creator?.accountId ?? null,
      assignee: i.fields.assignee?.accountId ?? null,
      labels: i.fields.labels,
      project: i.fields.project.name,
      gone: false,
      before,
    };
  }

  async labelled(label: AgentLabel | typeof STOP): Promise<string[]> {
    // JQL of a project that is not there finds nothing and says so with a 200 (measured).
    await this.scheme();
    const jql = `project = "${this.o.project}" AND labels = "${label}" ORDER BY updated DESC`;
    return (await this.search(jql, 250)).map((i) => i.key);
  }

  async label(key: string, want: AgentLabel | null, over: readonly AgentLabel[]): Promise<boolean> {
    const i = await this.read(key);
    if (!i) return false;
    const on = i.fields.labels.filter(isAgents);
    const off = on.filter((l) => l !== want);
    if (off.some((l) => !(over as readonly string[]).includes(l))) return false;
    const missing = want !== null && !on.includes(want);
    if (!missing && off.length === 0) return true;
    await this.update(i.key, {
      labels: [...(missing && want ? [{ add: want }] : []), ...off.map((l) => ({ remove: l }))],
    });
    const now = (await this.readAgain(i.key)).fields.labels.filter(isAgents).sort().join();
    if (now !== (want ?? ""))
      throw new TrackerError(`${i.key}: its labels did not change`, { afterMs: SOON });
    return true;
  }

  async unstop(key: string): Promise<boolean> {
    const i = await this.read(key);
    if (!i) return false;
    if (!i.fields.labels.includes("agent:stop")) return true;
    await this.update(i.key, { labels: [{ remove: "agent:stop" }] });
    return true;
  }

  /**
   * What the factory adds to the end of a description is added as ADF to what is there, so
   * what a person put in it that Markdown cannot carry (a picture, a table, a smart link)
   * stays; any other change writes the whole of it.
   */
  async describe(key: string, text: string, was: string): Promise<void> {
    const i = await this.read(key);
    if (!i || text === was) return;
    if (fromAdf(i.fields.description) !== was)
      throw new TrackerError(`${i.key} was just changed`, { afterMs: 1_000 }, "ticket");
    const kept = i.fields.description?.content ?? [];
    // What it was is compared without the space at its ends, which the caller may have trimmed.
    const base = was.trim();
    const description: AdfDoc =
      text.startsWith(base) && kept.length
        ? { type: "doc", version: 1, content: [...kept, ...toAdf(text.slice(base.length)).content] }
        : toAdf(text);
    await this.send("PUT", `/rest/api/3/issue/${i.key}`, { fields: { description } });
  }

  async split(
    key: string,
    about: string,
    parts: readonly Part[],
    isFiled: (key: string, nth: number) => void,
  ): Promise<string[] | null> {
    const i = await this.read(key);
    if (!i) return null;
    const { subtask, blocks } = await this.scheme();
    const idOf = (nth: number) => shortOf(`${i.id} ${about} part ${nth}`);
    // They go where it goes and to whom it is: its labels, not the factory's, nor a person's
    // stop, nor a tag of what the factory filed.
    const labels = i.fields.labels.filter((l) => !isAgents(l) && l !== "agent:stop" && !isTag(l));
    const keys: string[] = [];
    for (const [n, { title, body }] of parts.entries()) {
      const tag = tagOf(idOf(n + 1));
      // Its subtasks show at once, where search may lag a write by seconds.
      const there = await this.filedAmong(i.fields.subtasks?.map((s) => s.key) ?? [], tag);
      const made =
        there ??
        (await this.create(tag, {
          issuetype: { name: subtask },
          parent: { key: i.key },
          summary: title,
          description: toAdf(body),
          labels: [...labels, tag],
          ...(i.fields.assignee ? { assignee: { accountId: i.fields.assignee.accountId } } : {}),
        }));
      keys.push(made);
      isFiled(made, n + 1);
    }
    for (const [n, { after }] of parts.entries())
      for (const nth of after)
        await this.linkOnce(blocks, keys[nth - 1] as string, keys[n] as string);
    return keys;
  }

  async move(key: string, to: string, from: readonly string[]): Promise<boolean> {
    const i = await this.read(key);
    if (!i) return false;
    const { states } = await this.scheme();
    // A renamed state would otherwise look like a person's move.
    for (const name of [to, ...from]) if (!states.has(name)) throw this.lacks(`state ${name}`);
    if (i.fields.status.name === to) return true;
    if (!from.includes(i.fields.status.name)) return false;
    const { transitions } = await this.json<{
      transitions: { id: string; to: { name: string } }[];
    }>("GET", `/rest/api/3/issue/${i.key}/transitions`);
    const go = transitions.find((t) => t.to.name === to);
    // The state is there: a condition of the workflow keeps this ticket from it now.
    if (!go)
      throw new TrackerError(
        `${i.key}: Jira offers no way from ${i.fields.status.name} to ${to} for it now`,
        null,
        "ticket",
      );
    await this.send("POST", `/rest/api/3/issue/${i.key}/transitions`, {
      transition: { id: go.id },
    });
    const now = (await this.readAgain(i.key)).fields.status.name;
    if (now === to) return true;
    if (now !== i.fields.status.name) return false;
    throw new TrackerError(`${i.key} did not move to ${to}`, { afterMs: SOON });
  }

  async comment(key: string, about: string, body: string): Promise<boolean> {
    const i = await this.read(key);
    if (!i) return false;
    const id = shortOf(`${i.id} ${about}`);
    if (await this.commentOf(i.key, id)) return true;
    await this.send("POST", `/rest/api/3/issue/${i.key}/comment`, {
      body: toAdf(body),
      properties: [{ key: PROP, value: { about: id } }],
    });
    return true;
  }

  async resolve(key: string, about: string): Promise<boolean> {
    const i = await this.read(key);
    if (!i) return false;
    const c = await this.commentOf(i.key, shortOf(`${i.id} ${about}`));
    if (!c) return false;
    const first = c.body?.content?.[0];
    if (c.body?.content?.length === 1 && first?.type === "expand" && first.attrs?.title === OVER)
      return true;
    // Jira takes no expand in an expand (400, measured): a fold the comment has is a nested one.
    const inside = (c.body?.content ?? []).map((n) =>
      n.type === "expand" ? { ...n, type: "nestedExpand" } : n,
    );
    const folded: AdfDoc = {
      type: "doc",
      version: 1,
      content: [{ type: "expand", attrs: { title: OVER }, content: inside }],
    };
    await this.send("PUT", `/rest/api/3/issue/${i.key}/comment/${c.id}`, { body: folded });
    return true;
  }

  async progress(key: string, about: string, body: string): Promise<boolean> {
    const i = await this.read(key);
    if (!i) return false;
    const c = await this.commentOf(i.key, shortOf(`${i.id} ${about}`));
    if (!c) return this.comment(key, about, body);
    if (fromAdf(c.body).trim() === fromAdf(toAdf(body)).trim()) return true;
    await this.send("PUT", `/rest/api/3/issue/${i.key}/comment/${c.id}`, { body: toAdf(body) });
    return true;
  }

  /** What people wrote on the ticket: no app's comments, nor the factory's own. */
  async notes(key: string): Promise<Notes> {
    const i = await this.read(key);
    if (!i) throw new TrackerError(`Jira has no ticket ${key}`, null, "ticket");
    const self = await this.self();
    const { comments, older } = await this.comments(i.key);
    return {
      notes: comments
        .filter((c) => this.isPerson(c, self))
        .map((c) => ({
          by: nameOf(c.author?.displayName),
          at: c.created,
          body: redact(fromAdf(c.body).trim()),
        }))
        .filter((n) => n.body !== "")
        .sort((a, b) => a.at.localeCompare(b.at)),
      withheld: 0,
      older,
    };
  }

  /** The factory has signed in with this account from its first day here: nothing to set. */
  appSince(_at: number): void {}

  async self(): Promise<string> {
    this.viewer ??= this.json<{ accountId: string }>("GET", "/rest/api/3/myself")
      .then((m) => m.accountId)
      .catch((e) => {
        this.viewer = null;
        throw e;
      });
    return this.viewer;
  }

  /** People's comments since `since`: the factory writes all of its own as itself, so none is. */
  async answers(key: string, _abouts: readonly string[], since = 0): Promise<string[]> {
    const i = await this.read(key);
    if (!i) throw new TrackerError(`Jira has no ticket ${key}`, null, "ticket");
    const self = await this.self();
    const { comments } = await this.comments(i.key);
    return comments
      .filter((c) => this.isPerson(c, self) && Date.parse(c.created) >= since)
      .sort((a, b) => a.created.localeCompare(b.created))
      .map((c) => fromAdf(c.body).trim())
      .filter((b) => b !== "");
  }

  async decision(key: string, d: Question): Promise<Filed | null> {
    const i = await this.read(key);
    if (!i) return null;
    const { task, relates } = await this.scheme();
    const words = d.question.trim().replace(/\s+/g, " ");
    const tag = tagOf(shortOf(`${i.id} decision ${d.about ?? words.toLowerCase()}`));
    const linked = (i.fields.issuelinks ?? []).flatMap((l) =>
      [l.inwardIssue?.key, l.outwardIssue?.key].filter((k): k is string => Boolean(k)),
    );
    const made =
      (await this.filedAmong(linked, tag)) ??
      (await this.create(tag, {
        issuetype: { name: task },
        summary: `DECISION: ${words}`,
        description: toAdf(d.body),
        assignee: { accountId: d.decider },
        labels: [tag],
      }));
    await this.linkOnce(relates, made, i.key);
    return this.filed(made);
  }

  async file(about: string, t: Trouble): Promise<Filed> {
    const { task, high } = await this.scheme();
    const tag = tagOf(shortOf(`trouble ${about}`));
    const made = await this.create(tag, {
      issuetype: { name: task },
      summary: t.title,
      description: toAdf(t.body),
      assignee: { accountId: t.assignee },
      ...(high ? { priority: { name: high } } : {}),
      labels: [tag],
    });
    return this.filed(made);
  }

  /**
   * The template, as a ticket of the factory's that holds the text to copy. An issue property
   * keeps a mark of the text it was written from; while that is the same, nothing is written,
   * and what a person changed in it stays, as in Linear.
   */
  async template(name: string, text: string): Promise<"there" | "written"> {
    const { task } = await this.scheme();
    const tag = tagOf(shortOf(`template ${this.o.project} ${name}`));
    const mark = shortOf(text);
    const there = await this.tagged(tag);
    if (there) {
      const kept = await this.json<{ value?: { mark?: string } }>(
        "GET",
        `/rest/api/3/issue/${there}/properties/${MARK}`,
      ).catch((e): { value?: { mark?: string } } => {
        if (e instanceof JiraError && e.status === 404) return {};
        throw e;
      });
      if (kept.value?.mark === mark) return "there";
      await this.send("PUT", `/rest/api/3/issue/${there}`, {
        fields: { description: toAdf(text) },
      });
      await this.send("PUT", `/rest/api/3/issue/${there}/properties/${MARK}`, { mark });
      return "written";
    }
    const made = await this.create(tag, {
      issuetype: { name: task },
      summary: `Ticket template: ${name}`,
      description: toAdf(text),
      labels: [tag],
    });
    await this.send("PUT", `/rest/api/3/issue/${made}/properties/${MARK}`, { mark });
    return "written";
  }

  /** A person's comment, or a service desk customer's: not an app's, nor the factory's own. */
  private isPerson(c: Comment, self: string): boolean {
    return PEOPLE.includes(c.author?.accountType ?? "") && c.author?.accountId !== self;
  }

  /** A ticket the factory filed under this label, if it is one of these keys. */
  private async filedAmong(keys: readonly string[], tag: string): Promise<string | null> {
    if (keys.length === 0) return null;
    const self = await this.self();
    // A key's labels and creator show at once, where search may lag. What the factory files is
    // in its project: a link to another project's ticket is none of it, and is not read.
    for (const k of keys.filter((key) => key.startsWith(`${this.o.project}-`))) {
      const f = await this.read(k);
      if (f?.fields.labels.includes(tag) && f.fields.creator?.accountId === self) return f.key;
    }
    return null;
  }

  /**
   * The ticket the factory filed under this label, if any: the oldest it created, so a person's
   * clone of it, which carries the label too, is never taken for it.
   */
  private async tagged(tag: string): Promise<string | null> {
    return this.made.get(tag) ?? (await this.foundAs(tag));
  }

  /** The oldest ticket under this label that the factory created, as search shows it now. */
  private async foundAs(tag: string): Promise<string | null> {
    const self = await this.self();
    const jql = `project = "${this.o.project}" AND labels = "${tag}" ORDER BY created ASC`;
    const found = await this.search(jql, 20, ["creator"]);
    return found.find((f) => f.fields.creator?.accountId === self)?.key ?? null;
  }

  /**
   * Files a ticket under this label, or gives the one that is there with it. Returns once search
   * shows it, so a dispatcher started again a moment later finds it too, or after `seenWait`
   * however that went: the ticket is there, and what is kept here keeps it from being filed twice.
   */
  private async create(tag: string, fields: Record<string, unknown>): Promise<string> {
    const there = await this.tagged(tag);
    if (there) return there;
    const made = await this.json<{ key?: string }>("POST", "/rest/api/3/issue", {
      fields: { project: { key: this.o.project }, ...fields },
    }).catch(async (e) => {
      // Made, and its answer lost: it is there under its label once search shows it.
      if (!(e instanceof TrackerError) || !e.later) throw e;
      const seen = await this.waitFor(tag);
      if (!seen) throw e;
      return { key: seen };
    });
    const key = made.key ?? (await this.waitFor(tag));
    if (!key) throw new TrackerError(`Jira gave no key for ${tag}`, { afterMs: SOON });
    this.made.set(tag, key);
    await this.waitFor(tag);
    return key;
  }

  /** The ticket the factory filed under this label, once search shows it, or null: not a clone. */
  private async waitFor(tag: string): Promise<string | null> {
    for (let n = 0; n < this.seenWait.tries; n++) {
      const seen = await this.foundAs(tag);
      if (seen) return seen;
      await Bun.sleep(this.seenWait.everyMs);
    }
    return null;
  }

  private async filed(key: string): Promise<Filed> {
    const i = await this.read(key);
    if (!i) throw new TrackerError(`Jira does not show ${key} yet`, { afterMs: SOON });
    return { key: i.key, url: `${this.o.site}/browse/${i.key}`, closed: endOf(i.fields) !== null };
  }

  /** Links two tickets, `first` blocking or relating to `second`, unless they are. */
  private async linkOnce(type: string, first: string, second: string): Promise<void> {
    const of = await this.readAgain(second);
    const isThere = (of.fields.issuelinks ?? []).some(
      (l) =>
        l.type.name === type && (l.inwardIssue?.key === first || l.outwardIssue?.key === first),
    );
    if (isThere) return;
    // Measured: the inward issue is the one that blocks.
    await this.send("POST", "/rest/api/3/issueLink", {
      type: { name: type },
      inwardIssue: { key: first },
      outwardIssue: { key: second },
    });
  }

  /** The factory's comment of this id, if there is one. */
  private async commentOf(key: string, id: string): Promise<Comment | null> {
    const { comments } = await this.comments(key);
    return (
      comments.find((c) => c.properties?.some((p) => p.key === PROP && p.value.about === id)) ??
      null
    );
  }

  /**
   * The ticket's comments with their properties, oldest first: the newest `MOST_COMMENTS`, read
   * newest first, so what is left out past them is the oldest, as `older` says.
   */
  private async comments(key: string): Promise<{ comments: Comment[]; older: boolean }> {
    const all: Comment[] = [];
    for (let at = 0; at < MOST_COMMENTS; ) {
      const page = await this.json<{ comments: Comment[]; total: number }>(
        "GET",
        `/rest/api/3/issue/${key}/comment?startAt=${at}&maxResults=100&expand=properties&orderBy=-created`,
      );
      all.push(...page.comments);
      at += page.comments.length;
      if (page.comments.length === 0 || at >= page.total)
        return { comments: once(all).reverse(), older: false };
    }
    return { comments: once(all).reverse(), older: true };
  }

  /**
   * The project's setup, read once: its states, and the site's own names for a task, a subtask,
   * a high priority and the links that block and relate. What the factory needs and it lacks is
   * the factory's to set up, every ticket alike.
   */
  private scheme(): Promise<Scheme> {
    this.setup ??= this.readScheme().catch((e) => {
      this.setup = null;
      throw e;
    });
    return this.setup;
  }

  private async readScheme(): Promise<Scheme> {
    const p = this.o.project;
    const project = await this.json<{ issueTypes?: { name: string; subtask: boolean }[] }>(
      "GET",
      `/rest/api/3/project/${p}`,
    ).catch((e) => {
      if (e instanceof JiraError && e.status === 404)
        throw new TrackerError(
          `Jira has no project ${p} that the factory may see`,
          null,
          "factory",
        );
      throw e;
    });
    const types = project.issueTypes ?? [];
    const subtask = types.find((t) => t.subtask)?.name;
    const task =
      types.find((t) => !t.subtask && t.name === "Task")?.name ??
      types.find((t) => !t.subtask && !/^epic$/i.test(t.name))?.name;
    if (!subtask) throw this.lacks("subtask issue type");
    if (!task) throw this.lacks("issue type for a task");
    const statuses = await this.json<{ statuses: { name: string }[] }[]>(
      "GET",
      `/rest/api/3/project/${p}/statuses`,
    );
    const { issueLinkTypes: links } = await this.json<{
      issueLinkTypes: { name: string; inward: string; outward: string }[];
    }>("GET", "/rest/api/3/issueLinkType");
    const blocks = links.find((l) => l.outward.toLowerCase() === "blocks")?.name;
    const relates = links.find((l) => l.outward.toLowerCase() === "relates to")?.name;
    if (!blocks) throw this.lacks('link type whose outward word is "blocks"');
    if (!relates) throw this.lacks('link type whose words are "relates to"');
    const priorities = (await this.json<{ name: string }[]>("GET", "/rest/api/3/priority")).map(
      (x) => x.name,
    );
    return {
      states: new Set(statuses.flatMap((t) => t.statuses.map((s) => s.name))),
      task,
      subtask,
      high:
        priorities.find((x) => x === "High") ??
        priorities.find((x) => /high/i.test(x) && !/highest/i.test(x)) ??
        null,
      blocks,
      relates,
    };
  }

  private lacks(what: string): TrackerError {
    return new TrackerError(`Jira project ${this.o.project} has no ${what}: set it up there`, null);
  }

  /** The tickets JQL finds, in the order asked, at most `most`, with these fields. */
  private async search(
    jql: string,
    most: number,
    fields: string[] = ["labels", "summary"],
  ): Promise<Found[]> {
    const all: Found[] = [];
    let token: string | undefined;
    do {
      const page: { issues: Found[]; nextPageToken?: string } = await this.json(
        "POST",
        "/rest/api/3/search/jql",
        {
          jql,
          fields,
          maxResults: Math.min(100, most - all.length),
          ...(token ? { nextPageToken: token } : {}),
        },
      );
      all.push(...page.issues);
      token = page.nextPageToken;
    } while (token && all.length < most);
    return all.slice(0, most);
  }

  /**
   * The ticket, or null when it is gone. A 404 is that only once the factory's sign-in works and
   * it may browse the project (see the header). A ticket of another project, by whatever key it
   * is asked for, is at fault itself, as in Linear: the factory works one project.
   */
  private async read(key: string): Promise<Issue | null> {
    let i: Issue;
    try {
      i = await this.json<Issue>(
        "GET",
        `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${FIELDS}`,
      );
    } catch (e) {
      if (!(e instanceof JiraError) || e.status !== 404) throw e;
      this.viewer = null;
      await this.self();
      // A project gone or renamed since the start answers 404 here too (measured): the factory's.
      const { permissions } = await this.json<{
        permissions: Record<string, { havePermission: boolean }>;
      }>(
        "GET",
        `/rest/api/3/mypermissions?projectKey=${this.o.project}&permissions=BROWSE_PROJECTS`,
      ).catch((e) => {
        if (!(e instanceof JiraError) || e.later) throw e;
        throw new TrackerError(
          `Jira has no project ${this.o.project} that the factory may see any more`,
          null,
          "factory",
        );
      });
      if (!permissions.BROWSE_PROJECTS?.havePermission)
        throw new TrackerError(
          `the factory may not browse Jira project ${this.o.project} any more`,
          null,
          "factory",
        );
      return null;
    }
    if (i.fields.project.key !== this.o.project)
      throw new TrackerError(
        `${i.key} is not in Jira project ${this.o.project}, which is the factory's`,
        null,
        "ticket",
      );
    return i;
  }

  /** The ticket just written to: gone a moment later is for later, not a result. */
  private async readAgain(key: string): Promise<Issue> {
    const i = await this.read(key);
    if (!i) throw new TrackerError(`${key} went away while it was written to`, { afterMs: SOON });
    return i;
  }

  private async update(key: string, update: Record<string, unknown>): Promise<void> {
    await this.send("PUT", `/rest/api/3/issue/${key}`, { update });
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const text = await this.send(method, path, body);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new TrackerError(`jira ${method} ${path.split("?")[0]}: no JSON`, { afterMs: SOON });
    }
  }

  /** Sends one request; throws a JiraError for any answer that is not ok. */
  private async send(method: string, path: string, body?: unknown): Promise<string> {
    const what = `jira ${method} ${path.split("?")[0]}`;
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${this.o.site}${path}`, {
        method,
        headers: {
          Authorization: this.auth,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      throw new TrackerError(redact(`${what}: no answer: ${(e as Error).message}`), {
        afterMs: SOON,
      });
    }
    if (res.ok) return text;
    const said = redact(`${what}: ${res.status} ${text}`).slice(0, 500);
    const retry = Number(res.headers.get("Retry-After") ?? Number.NaN);
    if (res.status === 429 || res.status >= 500)
      throw new JiraError(
        said,
        { afterMs: retry > 0 ? retry * 1000 : SOON },
        "factory",
        res.status,
      );
    // A 404 or a conflict is about what was asked of the ticket, and so is a 400 whose errors are
    // only of fields one ticket gave (an assignee that cannot be, a description too long); the
    // rest (a refused sign-in, a redirect, a type or screen the project lacks) is the factory's.
    const fields = (() => {
      try {
        return Object.keys((JSON.parse(text) as { errors?: Record<string, unknown> }).errors ?? {});
      } catch {
        return [];
      }
    })();
    const isTickets =
      [404, 409, 410].includes(res.status) ||
      (res.status === 400 && fields.length > 0 && fields.every((f) => TICKET_FIELDS.has(f)));
    throw new JiraError(said, null, isTickets ? "ticket" : "factory", res.status);
  }
}
