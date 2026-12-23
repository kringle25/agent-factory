/**
 * The tracker client (build-spec P3.4, architecture section 3): reads a
 * Linear ticket and shows on it what the factory is doing, through labels,
 * its state and comments.
 *
 * Every write can be repeated. It reads the ticket first, changes only what
 * differs, and gives a comment an id made from what it is about, so a run that
 * crashed halfway says everything once. A refused write counts as done
 * when the ticket shows it was: an earlier try can land after its answer was
 * given up on.
 *
 * Linear has no "only if it is still so" for a write. What a person changes
 * between the read and the write right after it can still be overwritten.
 *
 * Linear's side, read on 2026-12-12:
 *  - https://linear.app/developers/oauth-2-0-authentication (client credentials)
 *  - https://linear.app/developers/rate-limiting (429, RATELIMITED, Retry-After)
 *  - https://linear.app/developers/graphql (errors can come with status 200)
 */
import { type TicketTracker, TooManyLinks, TrackerError } from "./providers";
import { keepSecret, redact } from "./secrets";

/** The labels that say who has a ticket (D2). The factory leaves at most one on it. */
export const AGENT_LABELS = [
  "agent:ready",
  "agent:active",
  "agent:needs-spec",
  "agent:blocked",
] as const;
export type AgentLabel = (typeof AGENT_LABELS)[number];
/**
 * A person's word to stop the agent on this ticket: its job ends, a run going on stops, and the
 * factory takes the label off again. Not one of the factory's own: only a person puts it on.
 */
export const STOP = "agent:stop";

/**
 * A ticket that has to be done before another one, which the tracker shows as
 * blocked by it. `dropped`: it was cancelled, is a duplicate or was thrown
 * away, so its work will not come.
 */
/** What people wrote on a ticket, and what of it was left out (Tracker.notes). */
export interface Notes {
  notes: { by: string; at: string; body: string }[];
  /** Comments of the factory's former sign-in from before its app, left out. */
  withheld: number;
  /** More comments than were read: the oldest were left out. */
  older: boolean;
}

/** A person's name as one plain line: nothing in it can be read as markup in a task. */
export const nameOf = (name: string | undefined): string =>
  (name ?? "someone")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[*#`_[\]<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60) || "someone";

export interface Before {
  key: string;
  is: "open" | "done" | "dropped";
}

/** A ticket as it is now. */
export interface Ticket {
  /** Linear's own id, which stays when the ticket moves to another team. */
  id: string;
  /** What people call it: ENG-123. */
  key: string;
  title: string;
  url: string;
  description: string;
  state: string;
  /** In a state that ends it: done, cancelled or a duplicate. */
  closed: boolean;
  /** How it ended: done, or dropped (cancelled, a duplicate, thrown away); null while open. */
  end: "done" | "dropped" | null;
  /** Who filed it, by their id in Linear; null when Linear does not say. */
  creator: string | null;
  /** Who has it, by their id in Linear. */
  assignee: string | null;
  labels: string[];
  project: string | null;
  /** Archived or in the trash: nobody is waiting for it, and nothing is written on it. */
  gone: boolean;
  before: Before[];
}

/** Linear may still show a label that was changed a moment ago, for about this long. */
const SETTLE_MS = 60_000;

/** Short for what the ticket asks for now: another one when a person has changed that. */
export const versionOf = ({ title, description }: Pick<Ticket, "title" | "description">): string =>
  shortOf(JSON.stringify([title, description]));
/** Another one for another text. */
export const shortOf = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);

/** A question for a person, and the id in Linear of who decides. */
export interface Question {
  question: string;
  body: string;
  decider: string;
  /** What asks it, such as `job-12/questions`: one ticket for each. Without it, one for each question. */
  about?: string;
}
/** A ticket of its own, for a person to settle soon. `assignee` is their id in Linear. */
export interface Trouble {
  title: string;
  body: string;
  assignee: string;
}
/** One of several tickets that do the work of another one. `after`: which of those before it block it, from 1. */
export interface Part {
  title: string;
  body: string;
  after: readonly number[];
}
/** A ticket that the factory filed. */
export interface Filed {
  key: string;
  url: string;
  closed: boolean;
}

// What every tracker throws is the providers' own, so the dispatcher reads it alike whichever
// tracker this is. Named here too, for what imported it from here before there was a choice.
export { TooManyLinks, TrackerError };

/**
 * A person's API key, and then all the factory does there bears that person's
 * name; or an OAuth app of its own, with client credentials switched on.
 */
type TrackerAccess = { apiKey: string } | { clientId: string; clientSecret: string };

export type TrackerOptions = TrackerAccess & {
  /**
   * Who the factory signed in as before its app: on each ticket, that person's
   * comments from before the app's first one there are the factory's own, not notes
   * for the agent (see notes).
   */
  formerSelf?: { user: string };
  /** The team the factory's states and labels are set up in, as its tickets' keys begin: ENG. */
  team: string;
  api?: string;
  now?: () => number;
  timeoutMs?: number;
};

interface Node {
  id: string;
  name: string;
}
interface IssueNode {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description: string | null;
  archivedAt: string | null;
  trashed: boolean | null;
  state: Node & { type: string };
  project: Node | null;
  creator: { id: string } | null;
  assignee: { id: string } | null;
  team: { id: string; states: { nodes: Node[] } };
  labels: { nodes: Node[] };
  /** The links in which this ticket is the second one: of `blocks`, the blocked one. */
  inverseRelations: {
    nodes: { type: string; issue: BeforeNode }[];
    pageInfo: { hasNextPage: boolean };
  };
}
interface BeforeNode {
  identifier: string;
  archivedAt: string | null;
  trashed: boolean | null;
  state: { type: string };
}
interface FiledNode {
  identifier: string;
  url: string;
  state: { type: string };
  relations: { nodes: { relatedIssue: { id: string } }[] };
}
interface Read {
  issue: IssueNode;
  issueLabels: { nodes: (Node & { team: { id: string } | null })[] };
}
interface GraphQlError {
  message?: string;
  extensions?: { type?: string; code?: string; userPresentableMessage?: string };
}

/** All that a new label or state needs, so that nothing is asked between reading and writing. */
const READ = `query($key: String!, $names: [String!]!) {
  issue(id: $key) {
    id identifier title url description archivedAt trashed
    state { id name type } project { id name } creator { id } assignee { id }
    labels(first: 250) { nodes { id name } }
    team { id states(first: 250) { nodes { id name } } }
    inverseRelations(first: 250) {
      nodes { type issue { identifier archivedAt trashed state { type } } }
      pageInfo { hasNextPage }
    }
  }
  issueLabels(first: 250, filter: { name: { in: $names } }) { nodes { id name team { id } } }
}`;
/** The types of state that end a ticket, as Linear's schema has them. */
const CLOSED = ["completed", "canceled", "duplicate"];
/** What Linear calls an error (packages/sdk/src/error.ts) that passes by itself. */
const PASSING = [
  "ratelimited",
  "lock timeout",
  "internal error",
  "network error",
  "bootstrap error",
  "internal_server_error",
];
/** The ones about what was asked for, not about who asks or how. */
const TICKET = ["invalid input", "user error"];
const SOON = 60_000;
/** The second of Linear's five priorities, after urgent. */
const HIGH = 2;
/** What a ticket shows after a write was refused, against what it showed before. */
type After = "done" | "changed" | "same";
/** A token lasts 30 days, and is used for this much of that: 27. */
const USED = 0.9;

/** The same id for the same words, in the UUID v4 form Linear asks for. */
function uuidOf(words: string): string {
  const bytes = new Bun.CryptoHasher("sha256").update(words).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

const isGone = (i: Pick<IssueNode, "archivedAt" | "trashed">) => Boolean(i.archivedAt || i.trashed);
/** One that is done stays done when it is archived, which happens by itself after a while. */
const endOf = (i: BeforeNode): "done" | "dropped" | null => {
  if (i.state.type === "completed" && !i.trashed) return "done";
  return isGone(i) || CLOSED.includes(i.state.type) ? "dropped" : null;
};
const beforeOf = ({ issue: i }: { issue: BeforeNode }): Before => ({
  key: i.identifier,
  is: endOf(i) ?? "open",
});
const shown = (f: FiledNode): Filed => ({
  key: f.identifier,
  url: f.url,
  closed: CLOSED.includes(f.state.type),
});
const isAgents = (name: string) => (AGENT_LABELS as readonly string[]).includes(name);

/** Whether one of the errors goes by this name, as a type or a code. */
const among = (names: string[], errors: GraphQlError[]) =>
  errors.some(({ extensions: e }) =>
    [e?.type, e?.code].some((n) => n !== undefined && names.includes(n.toLowerCase())),
  );

const wordsOf = (errors: GraphQlError[]) =>
  errors
    .map(({ message, extensions: e }) =>
      [
        message ?? "an error without a message",
        e?.userPresentableMessage && `(${e.userPresentableMessage})`,
      ]
        .filter(Boolean)
        .join(" "),
    )
    .join("; ");

type Token = Promise<{ value: string; until: number }>;

/** Linear, the first tracker. */
export class Tracker implements TicketTracker {
  readonly settleMs = SETTLE_MS;
  private readonly api: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  /** One request for a token, however many calls are waiting for it. */
  private token: Token | null = null;
  private viewer: Promise<string> | null = null;

  constructor(private readonly o: TrackerOptions) {
    this.api = o.api ?? "https://api.linear.app";
    if (!/^https?:\/\//.test(this.api)) throw new Error(`not a web address: ${this.api}`);
    if (!/^[A-Z][A-Z0-9]*$/.test(o.team)) throw new Error(`not a team's key: ${o.team}`);
    keepSecret("apiKey" in o ? o.apiKey : o.clientSecret);
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }

  async ticket(key: string): Promise<Ticket> {
    const { issue: i } = await this.read(key);
    // Those past the page might be open: the ticket is not begun on what could not be read.
    if (i.inverseRelations.pageInfo.hasNextPage)
      throw new TooManyLinks(
        `${key}: more than 250 tickets block it or are linked to it that way, and the factory reads no more: link fewer`,
      );
    return {
      id: i.id,
      key: i.identifier,
      title: i.title,
      url: i.url,
      description: i.description ?? "",
      state: i.state.name,
      closed: CLOSED.includes(i.state.type),
      end: endOf(i),
      creator: i.creator?.id ?? null,
      assignee: i.assignee?.id ?? null,
      labels: i.labels.nodes.map((l) => l.name),
      project: i.project?.name ?? null,
      gone: isGone(i),
      before: i.inverseRelations.nodes.filter((r) => r.type === "blocks").map(beforeOf),
    };
  }

  /**
   * The keys of the factory's team's tickets that carry this label, for what no
   * webhook reported: another team's tickets are not its work, even with a label
   * of the same name. At most 250, the newest; the rest come once those are taken.
   * A team that is not there is an error: it would find nothing, and say nothing.
   */
  async labelled(label: AgentLabel | typeof STOP): Promise<string[]> {
    const { issues, teams } = await this.call<{
      issues: { nodes: { identifier: string }[] };
      teams: { nodes: { id: string }[] };
    }>(
      `issues with ${label}`,
      `query($label: String!, $team: String!) {
        teams(filter: { key: { eq: $team } }) { nodes { id } }
        issues(first: 250, filter: { team: { key: { eq: $team } }, labels: { some: { name: { eq: $label } } } }) { nodes { identifier } }
      }`,
      { label, team: this.o.team },
    );
    if (teams.nodes.length === 0)
      throw new TrackerError(
        `Linear has no team ${this.o.team} that the factory can see: check the key, and that its app has the team`,
        null,
      );
    return issues.nodes.map((i) => i.identifier);
  }

  /**
   * Leaves `want` as the only agent label on the ticket, or none, in place of
   * those in `over`. Says whether it is so now: if not, the ticket is gone or
   * has an agent label that is in neither, which a person put there, and that
   * stays.
   *
   * A label in `over` that a person put back looks the same as one that never
   * left, so read what the tracker reported before telling a thing again.
   */
  async label(key: string, want: AgentLabel | null, over: readonly AgentLabel[]): Promise<boolean> {
    const { issue, issueLabels } = await this.read(key);
    if (isGone(issue)) return false;
    const on = issue.labels.nodes.filter((l) => isAgents(l.name));
    const off = on.filter((l) => l.name !== want);
    if (off.some((l) => !(over as readonly string[]).includes(l.name))) return false;
    const missing = want !== null && !on.some((l) => l.name === want);
    const label = issueLabels.nodes.find(
      (l) => l.name === want && (!l.team || l.team.id === issue.team.id),
    );
    if (missing && !label) throw this.lacks(`label ${want}`, key, issue);
    if (!missing && off.length === 0) return true;
    // Only these labels: sending the whole list would undo what a person changed since the read.
    await this.write(
      key,
      "issueUpdate",
      `mutation($id: String!, $add: [String!], $remove: [String!]) {
        issueUpdate(id: $id, input: { addedLabelIds: $add, removedLabelIds: $remove }) { success }
      }`,
      { id: issue.id, add: missing && label ? [label.id] : [], remove: off.map((l) => l.id) },
      async () => {
        const namesOf = (nodes: Node[]) =>
          nodes
            .map((l) => l.name)
            .filter(isAgents)
            .sort()
            .join();
        const now = namesOf((await this.read(key)).issue.labels.nodes);
        return now === (want ?? "") ? "done" : now === namesOf(on) ? "same" : "changed";
      },
    );
    return true;
  }

  /**
   * Takes a person's `agent:stop` off the ticket, once the factory has stopped for it. False when
   * the ticket is gone. Only that label is sent, so nothing a person changed since is undone.
   */
  async unstop(key: string): Promise<boolean> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return false;
    const on = issue.labels.nodes.filter((l) => l.name === STOP);
    if (on.length === 0) return true;
    await this.write(
      key,
      "issueUpdate",
      `mutation($id: String!, $remove: [String!]) {
        issueUpdate(id: $id, input: { removedLabelIds: $remove }) { success }
      }`,
      { id: issue.id, remove: on.map((l) => l.id) },
      async () =>
        (await this.read(key)).issue.labels.nodes.some((l) => l.name === STOP) ? "same" : "done",
    );
    return true;
  }

  /**
   * Writes the ticket's description in place of `was`. When it does not say
   * that any more, a person has changed it, and it has to be read again first.
   */
  async describe(key: string, text: string, was: string): Promise<void> {
    const { issue } = await this.read(key);
    if (isGone(issue) || text === was) return;
    if ((issue.description ?? "") !== was)
      throw new TrackerError(`${key} was just changed`, { afterMs: 1_000 }, "ticket");
    await this.write(
      key,
      "issueUpdate",
      `mutation($id: String!, $text: String) {
        issueUpdate(id: $id, input: { description: $text }) { success }
      }`,
      { id: issue.id, text },
      // Linear keeps Markdown in a form of its own, so that it is ours cannot be told by the text.
      async () =>
        (await this.read(key)).issue.description === issue.description ? "same" : "changed",
    );
  }

  /**
   * Files these tickets below the ticket, each blocked by those that it comes
   * after, and gives their keys in order. Once per `about`: what is there
   * already is left as it is. `isFiled` hears of each as soon as it is there, for
   * a later one may be refused. Null when the ticket is gone.
   */
  async split(
    key: string,
    about: string,
    parts: readonly Part[],
    isFiled: (key: string, nth: number) => void,
  ): Promise<string[] | null> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return null;
    const idOf = (nth: number) => uuidOf(`${issue.id} ${about} part ${nth}`);
    // They go where it goes and to whom it is: its labels, not the factory's.
    // Nor a person's stop: a part born with it would eat its own first agent:ready.
    const labelIds = issue.labels.nodes
      .filter((l) => !isAgents(l.name) && l.name !== STOP)
      .map((l) => l.id);
    const filed: FiledNode[] = [];
    for (const [i, { title, body }] of parts.entries()) {
      const one = await this.once(key, `part ${i + 1} of ${key}`, idOf(i + 1), {
        ...{ teamId: issue.team.id, title, description: body, labelIds },
        ...{ parentId: issue.id, projectId: issue.project?.id ?? null },
        ...(issue.assignee ? { assigneeId: issue.assignee.id } : {}),
      });
      filed.push(one);
      isFiled(one.identifier, i + 1);
    }
    for (const [i, { after }] of parts.entries())
      for (const nth of after)
        await this.link(key, filed[nth - 1], idOf(nth), idOf(i + 1), "blocks");
    return filed.map((f) => f.identifier);
  }

  /**
   * Moves the ticket to the state `to` if it is in one of `from`. Says whether
   * it is there now: if not, the ticket is gone or a person has put it
   * somewhere else, and that stays.
   */
  async move(key: string, to: string, from: readonly string[]): Promise<boolean> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return false;
    const states = issue.team.states.nodes;
    // A renamed state would otherwise look like a person's move.
    for (const name of [to, ...from])
      if (!states.some((s) => s.name === name)) throw this.lacks(`state ${name}`, key, issue);
    if (issue.state.name === to) return true;
    if (!from.includes(issue.state.name)) return false;
    await this.write(
      key,
      "issueUpdate",
      "mutation($id: String!, $state: String) { issueUpdate(id: $id, input: { stateId: $state }) { success } }",
      { id: issue.id, state: states.find((s) => s.name === to)?.id },
      async () => {
        const now = (await this.read(key)).issue.state.name;
        return now === to ? "done" : now === issue.state.name ? "same" : "changed";
      },
    );
    return true;
  }

  /**
   * Comments on the ticket once per `about`: asked again, it changes nothing,
   * whatever the text. So `about` names the run or the job as well as the kind,
   * such as `run-7/blocked` or `job-12/needs-spec`. Says whether the comment
   * is there now, which it is not on a ticket that is gone.
   */
  async comment(key: string, about: string, body: string): Promise<boolean> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return false;
    const [id, ...before] = this.commentIds(issue.id, about);
    // One said under the id it had before (a person's key) is said all the same.
    for (const was of before) if ((await this.commentBody(key, was)) !== null) return true;
    return this.newComment(key, issue.id, id, body);
  }

  /**
   * The ids of the comment under `about`: its own first; and, signed in as the app,
   * the one it had while the factory signed in with a person's key. That comment
   * bears the person's name, and the app may read and resolve it but not change it
   * (Linear: "You do not have permission to modify this comment", 2026-12-20).
   */
  private commentIds(issueId: string, about: string): [string, ...string[]] {
    const before = uuidOf(`${issueId} ${about}`);
    return "apiKey" in this.o ? [before] : [uuidOf(`${issueId} ${about} app`), before];
  }

  /** The body of the comment with this id, or null when there is none. */
  private async commentBody(key: string, id: string): Promise<string | null> {
    const { comments } = await this.call<{ comments: { nodes: { body: string }[] } }>(
      `comments on ${key}`,
      "query($id: ID!) { comments(filter: { id: { eq: $id } }, includeArchived: true) { nodes { body } } }",
      { id },
    );
    return comments.nodes[0]?.body ?? null;
  }

  /** Writes the comment with this id unless it is there. */
  private async newComment(
    key: string,
    issueId: string,
    id: string,
    body: string,
  ): Promise<boolean> {
    const said = async () => (await this.commentBody(key, id)) !== null;
    if (await said()) return true;
    const issue = { id: issueId };
    await this.write(
      key,
      "commentCreate",
      `mutation($id: String!, $issue: String!, $body: String!) {
        commentCreate(input: { id: $id, issueId: $issue, body: $body }) { success }
      }`,
      { id, issue: issue.id, body },
      async () => ((await said()) ? "done" : "same"),
    );
    return true;
  }

  /**
   * Marks the comment of `about` resolved, so the ticket folds it away as over.
   * Says whether it is resolved now; false when there is no such comment.
   */
  async resolve(key: string, about: string): Promise<boolean> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return false;
    // Its own and the one from before the app: whichever is there.
    let resolved = false;
    for (const id of this.commentIds(issue.id, about))
      if (await this.resolveOne(key, id)) resolved = true;
    return resolved;
  }

  /** Resolves the comment with this id; says whether it is resolved now, false when there is none. */
  private async resolveOne(key: string, id: string): Promise<boolean> {
    const now = async () => {
      const { comments } = await this.call<{
        comments: { nodes: { resolvedAt: string | null }[] };
      }>(
        `comments on ${key}`,
        "query($id: ID!) { comments(filter: { id: { eq: $id } }) { nodes { resolvedAt } } }",
        { id },
      );
      const c = comments.nodes[0];
      return c === undefined ? "none" : c.resolvedAt ? "resolved" : "open";
    };
    const was = await now();
    if (was !== "open") return was === "resolved";
    await this.write(
      key,
      "commentResolve",
      "mutation($id: String!) { commentResolve(id: $id) { success } }",
      { id },
      async () => ((await now()) === "resolved" ? "done" : "same"),
    );
    return true;
  }

  /**
   * One comment per `about` that says how things stand now: written the first
   * time and changed in place after that, so the ticket shows each step of its
   * work without a comment for each. Says whether it is there.
   */
  async progress(key: string, about: string, body: string): Promise<boolean> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return false;
    const [id, ...before] = this.commentIds(issue.id, about);
    const now = () => this.commentBody(key, id);
    const was = await now();
    if (was === null) await this.newComment(key, issue.id, id, body);
    // The one from before the app cannot be changed any more: it is folded away, so the
    // ticket shows one that keeps up. Each time, so that a death between the two writes
    // is made good by the next (resolving one that is folded or gone writes nothing).
    for (const old of before) await this.resolveOne(key, old);
    if (was === null || was.trim() === body.trim()) return true;
    await this.write(
      key,
      "commentUpdate",
      `mutation($id: String!, $body: String!) {
        commentUpdate(id: $id, input: { body: $body }) { success }
      }`,
      { id, body },
      // Linear keeps Markdown in a form of its own: changed or not is all that can be told.
      async () => ((await now()) === was ? "same" : "done"),
    );
    return true;
  }

  /**
   * What the people of the workspace wrote on the ticket for whoever works on it,
   * oldest first, with who and when; as the forge, where only those whose review
   * counts reach an agent, no bot, other app or synced thread's guest is heard.
   * Only signed in as the app, where its own comments are told apart by their
   * author; with a person's key it writes as that person, so none is given.
   *
   * The factory's comments from before its app bear `formerSelf`'s name, and all
   * come before the dispatcher first signed in as the app (`appSince`), so that
   * person's comments from before then are left out, and counted in `withheld`.
   * `older` says that comments past the newest 250 were not read.
   */
  async notes(key: string): Promise<Notes> {
    if ("apiKey" in this.o) return { notes: [], withheld: 0, older: false };
    const self = await this.self();
    const { issue } = await this.call<{
      issue: {
        comments: {
          pageInfo: { hasPreviousPage: boolean };
          nodes: {
            body: string;
            createdAt: string;
            user: { id: string; name: string; app: boolean } | null;
          }[];
        };
      } | null;
    }>(
      `comments on ${key}`,
      `query($key: String!) {
        issue(id: $key) {
          comments(last: 250) {
            pageInfo { hasPreviousPage }
            nodes { body createdAt user { id name app } }
          }
        }
      }`,
      { key },
    );
    if (!issue) throw new TrackerError(`Linear has no ticket ${key}`, null, "ticket");
    const isBefore = (c: { createdAt: string; user: { id: string } | null }) => this.wasOurs(c);
    const people = issue.comments.nodes.filter(
      (c) => c.user !== null && !c.user.app && c.user.id !== self && c.body.trim() !== "",
    );
    return {
      notes: people
        .filter((c) => !isBefore(c))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((c) => ({ by: nameOf(c.user?.name), at: c.createdAt, body: redact(c.body.trim()) })),
      withheld: people.filter(isBefore).length,
      older: issue.comments.pageInfo.hasPreviousPage,
    };
  }

  /**
   * When the dispatcher first signed in as the app, as its state file keeps it:
   * nothing has written under `formerSelf`'s name for the factory since. Until it
   * is told, nothing of that person's is taken for the factory's.
   */
  appSince(at: number): void {
    this.since = at;
  }
  private since: number | null = null;

  /** A comment the factory wrote under the person's key it signed in with before its app. */
  private wasOurs(c: { createdAt: string; user: { id: string } | null }): boolean {
    const former = this.o.formerSelf?.user;
    return (
      former !== undefined &&
      this.since !== null &&
      c.user?.id === former &&
      Date.parse(c.createdAt) < this.since
    );
  }

  /** The factory's own id in Linear, asked once: what it files bears that as its creator. */
  async self(): Promise<string> {
    this.viewer ??= this.call<{ viewer: { id: string } }>(
      "the factory's user",
      "query { viewer { id } }",
      {},
    )
      .then((v) => v.viewer.id)
      .catch((e) => {
        this.viewer = null;
        throw e;
      });
    return this.viewer;
  }

  /**
   * What people wrote on the ticket, oldest first: its comments, but for those
   * that the factory made itself under one of these `abouts`.
   */
  async answers(key: string, abouts: readonly string[], since = 0): Promise<string[]> {
    const { issue } = await this.read(key);
    const ours = new Set(abouts.flatMap((a) => this.commentIds(issue.id, a)));
    const self = "apiKey" in this.o ? null : await this.self();
    const { issue: got } = await this.call<{
      issue: {
        comments: {
          nodes: {
            id: string;
            body: string;
            createdAt: string;
            user: { id: string; app: boolean } | null;
            externalUser: { id: string } | null;
          }[];
        };
      };
    }>(
      `comments on ${key}`,
      `query($key: String!) {
        issue(id: $key) {
          comments(last: 100) { nodes { id body createdAt user { id app } externalUser { id } } }
        }
      }`,
      { key },
    );
    return (
      got.comments.nodes
        // A person's, in Linear or from a synced thread such as Slack's; with neither it is a bot's.
        // One from before the question is no answer.
        .filter((c) => (c.user ?? c.externalUser) !== null && Date.parse(c.createdAt) >= since)
        .filter((c) => !ours.has(c.id) && c.body.trim() !== "")
        // Signed in as the app, nothing it wrote is an answer, under whatever `about`, nor what
        // it wrote under its former name, nor another app's.
        .filter((c) => self === null || c.user?.id !== self)
        .filter((c) => !c.user?.app && !this.wasOurs(c))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((c) => c.body.trim())
    );
  }

  /**
   * Files a question that only a person can settle (D13) as a ticket of its
   * own, linked to the one it came up in, or gives the one that is there from
   * before: the same question on the same ticket is never filed twice. Null
   * when the ticket it came up in is gone.
   */
  async decision(key: string, d: Question): Promise<Filed | null> {
    const { issue } = await this.read(key);
    if (isGone(issue)) return null;
    const words = d.question.trim().replace(/\s+/g, " ");
    // By what asks it, when that is said: a later round with the same title is another question.
    const id = uuidOf(`${issue.id} decision ${d.about ?? words.toLowerCase()}`);
    const filed = await this.once(key, `the decision for ${key}`, id, {
      ...{ teamId: issue.team.id, title: `DECISION: ${words}`, description: d.body },
      ...{ assigneeId: d.decider, projectId: issue.project?.id ?? null },
    });
    await this.link(key, filed, id, issue.id, "related");
    return shown(filed);
  }

  /**
   * Files a ticket of high priority in the factory's team, once per `about`:
   * asked again it gives the one that is there, whatever the text.
   */
  async file(about: string, t: Trouble): Promise<Filed> {
    const id = uuidOf(`trouble ${about}`);
    const what = `the ticket about ${about}`;
    const there = await this.filed(what, id);
    if (there) return shown(there);
    const { team } = this.o;
    const { teams } = await this.call<{ teams: { nodes: { id: string }[] } }>(
      `the team ${team}`,
      "query($team: String!) { teams(filter: { key: { eq: $team } }) { nodes { id } } }",
      { team },
    );
    if (!teams.nodes[0]) throw new TrackerError(`Linear has no team ${team}`, null);
    const made = await this.once(about, what, id, {
      ...{ teamId: teams.nodes[0].id, title: t.title, description: t.body },
      ...{ assigneeId: t.assignee, priority: HIGH },
    });
    return shown(made);
  }

  /**
   * Keeps a template for new tickets in the factory's team, with this text.
   * Linear keeps a text in a form of its own, so a mark in the template's
   * description says which text it was made from. While that one is the same,
   * nothing is written, and what a person changed in it stays.
   */
  async template(name: string, text: string): Promise<"there" | "written"> {
    const { team } = this.o;
    const id = uuidOf(`template ${team} ${name}`);
    const mark = new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 12);
    const description = `For a ticket that an agent can take on. The factory keeps it (${mark}).`;
    const look = async () => {
      const got = await this.call<{
        teams: { nodes: { id: string }[] };
        templates: { id: string; description: string | null }[];
      }>(
        `the template ${name}`,
        `query($team: String!) {
          teams(filter: { key: { eq: $team } }) { nodes { id } }
          templates { id description }
        }`,
        { team },
      );
      return { teamId: got.teams.nodes[0]?.id, is: got.templates.find((t) => t.id === id) };
    };
    const { teamId, is } = await look();
    if (!teamId) throw new TrackerError(`Linear has no team ${team}`, null);
    if (is?.description === description) return "there";
    const input = { name, description, templateData: { title: "", description: text } };
    const isThere = async () =>
      (await look()).is?.description === description ? ("done" as const) : ("same" as const);
    if (is)
      await this.write(
        name,
        "templateUpdate",
        "mutation($id: String!, $input: TemplateUpdateInput!) { templateUpdate(id: $id, input: $input) { success } }",
        { id, input },
        isThere,
      );
    else
      await this.write(
        name,
        "templateCreate",
        "mutation($input: TemplateCreateInput!) { templateCreate(input: $input) { success } }",
        { input: { id, teamId, type: "issue", ...input } },
        isThere,
      );
    return "written";
  }

  /** Files a ticket under this id, or gives the one that is there with it. */
  private async once(key: string, what: string, id: string, input: object): Promise<FiledNode> {
    const find = () => this.filed(what, id);
    const there = await find();
    if (there) return there;
    await this.write(
      key,
      "issueCreate",
      "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success } }",
      { input: { id, ...input } },
      async () => ((await find()) ? "done" : "same"),
    );
    const made = await find();
    if (!made) throw new TrackerError(`Linear does not show ${what} yet`, { afterMs: SOON });
    return made;
  }

  /** Links a ticket that the factory filed to another one, unless it is. */
  private async link(
    key: string,
    from: FiledNode | undefined,
    id: string,
    to: string,
    type: "related" | "blocks",
  ): Promise<void> {
    const isLinked = (f?: FiledNode) =>
      f?.relations.nodes.some((r) => r.relatedIssue.id === to) ?? false;
    if (isLinked(from)) return;
    await this.write(
      key,
      "issueRelationCreate",
      "mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }",
      { input: { issueId: id, relatedIssueId: to, type } },
      async () => (isLinked(await this.filed(`what ${key} is linked to`, id)) ? "done" : "same"),
    );
  }

  /** The ticket with an id that the factory gave it. */
  private async filed(what: string, id: string): Promise<FiledNode | undefined> {
    const { issues } = await this.call<{ issues: { nodes: FiledNode[] } }>(
      what,
      `query($id: ID!) {
        issues(filter: { id: { eq: $id } }, includeArchived: true) {
          nodes { identifier url state { type } relations(first: 250) { nodes { relatedIssue { id } } } }
        }
      }`,
      { id },
    );
    return issues.nodes[0];
  }

  private async read(key: string): Promise<Read> {
    const got = await this.call<Read>(`issue ${key}`, READ, { key, names: AGENT_LABELS });
    if (!got.issue) throw new TrackerError(`Linear has no ticket ${key}`, null, "ticket");
    return got;
  }

  /** A ticket in another team is at fault itself, by whatever key it is asked for. */
  private lacks(what: string, key: string, { identifier }: IssueNode): TrackerError {
    const { team } = this.o;
    return identifier.startsWith(`${team}-`)
      ? new TrackerError(`Linear has no ${what} for ${key}`, null)
      : new TrackerError(
          `Linear has no ${what} for ${identifier}, which is not in the team ${team}`,
          null,
          "ticket",
        );
  }

  /** After a refusal, `look` says whether the change is there all the same. */
  private async write(
    key: string,
    name: string,
    query: string,
    variables: object,
    look: () => Promise<After>,
  ): Promise<void> {
    const what = `${name} on ${key}`;
    try {
      const got = await this.call<Record<string, { success: boolean }>>(what, query, variables);
      if (got[name]?.success !== true)
        throw new TrackerError(`Linear, ${what}: not done, without a reason`, null, "ticket");
    } catch (e) {
      if (!(e instanceof TrackerError) || e.later) throw e;
      const after = await look();
      // A person was faster: the next call decides on what they made of it.
      if (after === "changed") throw new TrackerError(e.message, { afterMs: 1_000 }, e.whose);
      if (after === "same") throw e;
    }
  }

  private async call<T>(what: string, query: string, variables: object): Promise<T> {
    const key = "apiKey" in this.o ? this.o.apiKey : null;
    const send = async () => {
      const token = key ?? (await this.bearer());
      const { status, body, afterMs } = await this.post(
        what,
        "/graphql",
        // Linear takes a key as it is, and only a token with "Bearer".
        { "Content-Type": "application/json", Authorization: key ?? `Bearer ${token}` },
        JSON.stringify({ query, variables }),
        token,
      );
      const { data, errors: said } = (body ?? {}) as { data?: T; errors?: unknown };
      const errors: GraphQlError[] = Array.isArray(said)
        ? said
        : said
          ? [{ message: String(said) }]
          : [];
      const refused =
        status === 401 || among(["authentication error", "authentication_error"], errors);
      return { status, data, errors, afterMs, token, refused };
    };
    let res = await send();
    // Revoked before its time, say because the app's secret was replaced.
    if (res.refused && key === null) {
      const held = this.token;
      if ((await held?.catch(() => null))?.value === res.token) this.drop(held);
      res = await send();
    }
    const { status, data, errors, afterMs } = res;
    if (errors.length > 0)
      throw this.error(
        `Linear, ${what}: ${wordsOf(errors)}`,
        among(PASSING, errors) ? afterMs : null,
        among(TICKET, errors) ? "ticket" : "factory",
      );
    if (!data) throw this.error(`Linear, ${what}: ${status} without data`, null);
    return data;
  }

  private async bearer(): Promise<string> {
    const held = this.token;
    const have = await held;
    if (have && this.now() < have.until) return have.value;
    this.drop(held);
    // No await between looking and asking, or two calls would both ask.
    if (!this.token) {
      const asked = this.newToken();
      asked.catch(() => this.drop(asked));
      this.token = asked;
    }
    return (await this.token).value;
  }

  /** Lets go of a token, unless another call has put a new one in its place. */
  private drop(held: Token | null): void {
    if (this.token === held) this.token = null;
  }

  private async newToken(): Token {
    if ("apiKey" in this.o) throw new Error("a key needs no token");
    const asked = this.now();
    const { status, body } = await this.post(
      "a token",
      "/oauth/token",
      { "Content-Type": "application/x-www-form-urlencoded" },
      new URLSearchParams({
        grant_type: "client_credentials",
        // Always the same: asking for others ends the tokens already given out.
        scope: "read,write",
        client_id: this.o.clientId,
        client_secret: this.o.clientSecret,
      }).toString(),
    );
    const got = (body ?? {}) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
      error_description?: unknown;
    };
    if (typeof got.access_token !== "string" || !(Number(got.expires_in) > 0))
      throw this.error(
        `Linear gave no token: ${status} ${got.error_description ?? got.error ?? "without access_token or expires_in"}`,
        null,
      );
    try {
      keepSecret(got.access_token);
    } catch (e) {
      throw this.error(`Linear's token: ${(e as Error).message}`, null, "factory");
    }
    return { value: got.access_token, until: asked + Number(got.expires_in) * 1000 * USED };
  }

  /**
   * Sends one request. Throws when there is no answer to read, and when there
   * is one that will be different later. A refused token may have no body.
   */
  private async post(
    what: string,
    path: string,
    headers: Record<string, string>,
    body: string,
    token?: string,
  ): Promise<{ status: number; body: object | null; afterMs: number }> {
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${this.api}${path}`, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      throw this.error(`Linear, ${what}: no answer: ${(e as Error).message}`, SOON);
    }
    const { status } = res;
    // The credentials do not go along to another address.
    if (status >= 300 && status < 400)
      throw this.error(
        `Linear, ${what}: ${status}, it has moved to ${res.headers.get("Location")}`,
        null,
      );
    const seconds = Number(res.headers.get("Retry-After") ?? Number.NaN);
    const afterMs = seconds > 0 ? seconds * 1000 : SOON;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Told apart below: cut off, or a page from something in between.
    }
    const json = typeof parsed === "object" && parsed !== null ? parsed : null;
    if (status === 408 || status === 429 || status >= 500 || (!json && status !== 401))
      throw this.error(
        // Without a token of our own yet, this text can hold the new one.
        token === undefined
          ? `Linear, ${what}: ${status}`
          : `Linear, ${what}: ${status} ${text
              .replace(/<[^>]*>/g, " ")
              .replace(/\s+/g, " ")
              .trim()}`,
        afterMs,
      );
    return { status, body: json, afterMs };
  }

  /** No message repeats a credential, whoever wrote the text, or goes on for pages. */
  private error(
    message: string,
    afterMs: number | null,
    whose?: "ticket" | "factory",
  ): TrackerError {
    const clean = redact(message).slice(0, 500);
    return new TrackerError(clean, afterMs === null ? null : { afterMs }, whose);
  }
}
