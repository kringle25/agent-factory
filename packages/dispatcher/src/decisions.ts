/**
 * Questions that only a person can settle (decision D13, architecture section
 * 4, step 8b): what an agent may ask, what is wrong with how it asks, and how
 * the question reads in the pull request and in the ticket the dispatcher
 * files for it.
 */
import { plain } from "./review";
import type { Data, Event } from "./store";
import type { Filed } from "./tracker";

export interface Decision extends Data {
  question: string;
  options: string[];
  /**
   * `law`: what a law, a regulation, a standard or another party outside the
   * company says or does, which can be looked up. `product`: what the product
   * should do, which only its people can say.
   */
  kind: "law" | "product";
  /** What the documents and the sources settle, and why that leaves the question open. */
  found: string;
  /**
   * Where it looked for an answer. Without a quote that document says nothing of it. With one,
   * `settles` says whether those words answer the question: one that does is no question.
   */
  docsSearched: { path: string; quote?: string; settles?: false }[];
  /** The pages on the web that it read, each with its own words; one at least for `law`. */
  sources: { url: string; quote: string; settles: false }[];
  /** The work cannot go on without an answer. */
  blocking: boolean;
  /** What the work goes by until somebody has decided; there unless it is blocking. */
  proposedReading?: string;
}

/** What a target sets up for questions: `decisions` in config/targets/<name>.yaml. */
export interface DecisionsConfig {
  /** Globs for the documents that its requirements are in. */
  docs: string[];
  /** The tracker's id of the person who decides. */
  decider: string;
}

/** What a run goes by when its agent asks. */
export interface DecisionLimits {
  docs: readonly string[];
  /** A file as it is at the base commit, read out of the agent's reach; null when there is none. */
  textOf: (path: string) => Promise<string | null>;
  /** What was asked before for this ticket and did not keep the work from going on. */
  asked: readonly Decision[];
}

/**
 * A person's id in the tracker: a Linear user's UUID, or a Jira account id, which is
 * `<number>:<UUID>` or, for an account from before 2019, 24 hex digits.
 */
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const LINEAR_PERSON = new RegExp(`^${UUID}$`);
const JIRA_PERSON = new RegExp(`^(?:\\d+:${UUID}|[0-9a-f]{24})$`);
const PERSON = new RegExp(`^(?:${UUID}|\\d+:${UUID}|[0-9a-f]{24})$`);

/**
 * Refuses a decider that is no person of the tracker the factory uses. The target cannot tell
 * (its file names no tracker), so the start checks it: a Linear id given to Jira, or one of
 * Jira's to Linear, would load and fail only when a DECISION or a red main is filed.
 */
export function checkDecider(decider: string, provider: "linear" | "jira"): void {
  const isJiras = JIRA_PERSON.test(decider);
  if (provider === "linear" ? LINEAR_PERSON.test(decider) : isJiras) return;
  const is = isJiras ? "a Jira account id" : "a Linear user id";
  throw new Error(`decisions.decider is ${is}, and the tracker is ${provider}`);
}

const MAX_ASKED = 5;
const MAX_QUESTION = 200;
const MAX_WORDS = 1_000;

/** Reads `decisions` from config/targets/<name>.yaml; throws naming the bad key. */
export function parseDecisionsConfig(raw: unknown): DecisionsConfig {
  const { docs, decider } = ((raw as { decisions?: unknown } | null)?.decisions ?? {}) as Record<
    string,
    unknown
  >;
  if (
    !Array.isArray(docs) ||
    docs.length === 0 ||
    !docs.every((d) => isText(d) && !/^[/!]/.test(d))
  )
    throw new Error("decisions.docs must list globs for files in the target's repo");
  if (typeof decider !== "string" || !PERSON.test(decider))
    throw new Error("decisions.decider must be the id of a person in the tracker");
  return { docs, decider };
}

const DECISIONS_SHAPE = `[{
  "question": "one question, in one line",
  "options": ["each answer it could have, at least two"],
  "kind": "law when it is about what a law, a regulation, a standard or a party outside the company says or does; product when only the company's people can say it",
  "found": "what the documents and the sources settle, and why the question is still open after that",
  "docsSearched": [{ "path": "a document you searched, from the repo's root", "quote": "its exact words about this; leave the key out when it says nothing", "settles": false }],
  "sources": [{ "url": "https address of a page you read, the law's own text where there is one", "quote": "its exact words about this", "settles": false }],
  "blocking": false,
  "proposedReading": "what your work goes by until somebody has decided; leave the key out when blocking is true"
}]`;

/** How a question is looked into before it is asked: in a phase, and when a ticket is worked out. */
export function researchTask(docs: readonly string[]): string {
  return `A person is asked only what the work cannot find out by itself. Before you ask, search the requirement documents (${docs.map((d) => `\`${d}\``).join(", ")}): what they say is settled. When the question is about what a law, a regulation, a standard or another company says or does, read it on the web as well, the law's own text where there is one (search for it, then fetch the page). What the documents or the sources answer is no question: build by it and say so in your work. Ask only what is left open after that, and say in \`found\` what you found and why it does not settle it. Every quote you give, from a document or a page, carries \`"settles": false\` (the JSON value, not text): its words leave the question open. A document with no quote has no \`settles\`. If a quote's words answer the question, it is no question: leave the whole question out and build by those words.`;
}

/** What every phase that may ask is told about it. */
export function askingTask({ docs, asked }: DecisionLimits): string {
  const before = asked.map((d) => `- ${d.question} Go by: ${d.proposedReading}`);
  const known = `\n\nThese were asked already. Do not ask them again:\n\n${before.join("\n")}`;
  return `\`decisions\` is for questions that only a person can settle: what the product should do, what the law or a contract asks for. How to build it is yours to settle. ${researchTask(docs)} Each entry is:

${DECISIONS_SHAPE}

Set \`blocking\` to true only when no reading is safe to build on, and then stop there. Most tasks leave nothing open: write \`[]\` then.${before.length > 0 ? known : ""}`;
}

/** The shape of one, for a prompt that asks for them under another key. */
export const questionShape = (): string => DECISIONS_SHAPE;

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
/** A page anybody can open: an https address with a host of the web's own. */
const isWeb = (url: string): boolean => {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && hostname.includes(".") && !/^[\d.]+$/.test(hostname);
  } catch {
    return false;
  }
};
const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
/** A question as the tracker takes it (isSame): another spacing or case is no other one. */
const key = (d: Decision) => squeeze(d.question).toLowerCase();
/** As the tracker tells one question from another. */
const isSame = (a: unknown, b: string) =>
  typeof a === "string" && squeeze(a).toLowerCase() === squeeze(b).toLowerCase();
const KEYS = [
  "question",
  "options",
  "kind",
  "found",
  "docsSearched",
  "sources",
  "blocking",
  "proposedReading",
];

/**
 * What one quote's `settles` asks of the agent, `where` naming the document or page.
 * True: its words answer the question, so the question goes, and work already built on another
 * reading is changed to follow those words. Anything but the JSON value false is sent back.
 */
function settlesProblems(settles: unknown, where: string): string[] {
  if (settles === false) return [];
  if (settles === true)
    return [
      `${where} answers it, in its own words: that is no question. Make the work follow those words, change what was built on another reading, and leave this question out.`,
    ];
  if (settles === undefined)
    return [`the quote from ${where} needs \`"settles": false\`, or the question goes.`];
  return [
    `the quote from ${where} has \`settles\` ${JSON.stringify(settles)}: it has to be the JSON value false (no quotes), or the question goes.`,
  ];
}

/** What an agent asks, or what it has to change about how it does. */
export async function readDecisions(
  raw: unknown,
  l: DecisionLimits,
): Promise<{ decisions: Decision[] } | { problems: string[] }> {
  if (!Array.isArray(raw)) return { problems: ["`decisions` has to be a list."] };
  if (raw.length > MAX_ASKED)
    return { problems: [`\`decisions\` has more than ${MAX_ASKED} entries.`] };
  const asked = l.asked.map((a) => a.question);
  const all = raw.map((d, i) => {
    const before = raw.slice(0, i).map((b) => b?.question);
    return problemsOf(d, l, [...asked, ...before]);
  });
  const problems = (await Promise.all(all)).flatMap((own, i) =>
    own.map((p) => `Decision ${i + 1}: ${p}`),
  );
  return problems.length > 0 ? { problems } : { decisions: raw };
}

async function problemsOf(raw: unknown, l: DecisionLimits, before: unknown[]): Promise<string[]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["it is no object."];
  const {
    question,
    options,
    kind,
    found,
    docsSearched,
    sources,
    blocking,
    proposedReading,
    ...other
  } = raw as Record<string, unknown>;
  const problems = Object.keys(other).map(
    (k) => `it has the key \`${k}\`. There are only ${KEYS.join(", ")}.`,
  );
  if (!isText(question) || question.trim().includes("\n") || question.length > MAX_QUESTION)
    problems.push(`\`question\` has to be one line of at most ${MAX_QUESTION} characters.`);
  else if (before.some((b) => isSame(b, question))) problems.push("it was asked already.");
  const isWords = (v: unknown) => isText(v) && v.length <= MAX_WORDS;
  if (!Array.isArray(options) || options.length < 2 || !options.every(isWords))
    problems.push(
      `\`options\` has to list at least two answers of at most ${MAX_WORDS} characters.`,
    );
  if (typeof blocking !== "boolean") problems.push("`blocking` has to be true or false.");
  else if (blocking ? proposedReading !== undefined : !isWords(proposedReading))
    problems.push(
      blocking
        ? "with `blocking` true there is no `proposedReading`."
        : `without \`blocking\` it needs a \`proposedReading\` of at most ${MAX_WORDS} characters.`,
    );
  if (kind !== "law" && kind !== "product") problems.push("`kind` has to be law or product.");
  // Asked without it, a person would do the looking that the agent was there for.
  if (!isWords(found) || (found as string).trim() === "")
    problems.push(
      `\`found\` has to say in at most ${MAX_WORDS} characters what you found and why that leaves it open.`,
    );
  if (!Array.isArray(sources)) problems.push("`sources` has to be a list.");
  else {
    const isSource = (s: unknown) => {
      const { url, quote } = (s ?? {}) as { url?: unknown; quote?: unknown };
      return isText(url) && isWeb(url) && isWords(quote);
    };
    if (!sources.every(isSource))
      problems.push(
        `each entry of \`sources\` has an https \`url\` and a \`quote\` of at most ${MAX_WORDS} characters.`,
      );
    else if (kind === "law" && sources.length === 0)
      problems.push(
        "it is about what a law or another party says: read that on the web first, and name it in `sources`.",
      );
    // What a source answers is no question; the agent says so for each one it quotes.
    for (const s of sources.filter(isSource) as { url: string; settles?: unknown }[])
      problems.push(...settlesProblems(s.settles, s.url));
  }
  if (!Array.isArray(docsSearched) || docsSearched.length === 0)
    problems.push("`docsSearched` has to list the documents you searched.");
  else
    for (const d of docsSearched as ({
      path?: unknown;
      quote?: unknown;
      settles?: unknown;
    } | null)[]) {
      const path = d?.path;
      const quote = d?.quote;
      if (!isText(path) || (quote !== undefined && !isWords(quote))) {
        problems.push(
          `each entry of \`docsSearched\` has a \`path\`, and a \`quote\` of at most ${MAX_WORDS} characters or none.`,
        );
        continue;
      }
      // Without a quote the document says nothing of it, so it can settle nothing. (false asks
      // nothing of anybody, and the shape shows it, so only true is turned away.)
      if (quote === undefined && d?.settles === true)
        problems.push(
          `the entry of \`docsSearched\` for \`${path}\` says it settles the question and quotes nothing: a document settles it only by words you quote.`,
        );
      const isOne = l.docs.some((g) => new Bun.Glob(g).match(path));
      const text = isOne ? await l.textOf(path) : null;
      const isHeld =
        text !== null && quote !== undefined && squeeze(text).includes(squeeze(quote as string));
      if (text === null) problems.push(`\`${path}\` is no requirement document.`);
      // Made up, it would tell the person who decides something wrong.
      else if (quote !== undefined && !isHeld)
        problems.push(`\`${path}\` does not say what is quoted from it.`);
      // All that is wrong with settles is said at once; but "it answers the question"
      // only for a quote the document really holds: a made-up quote never makes a question go.
      if (quote !== undefined && (isHeld || d?.settles !== true))
        problems.push(...settlesProblems(d?.settles, `\`${path}\``));
    }
  return problems;
}

/** What the agent asked in a run, of everything that happened to its job. */
export function askedIn(events: readonly Event[], run: string): Decision[] {
  return events
    .filter((e) => e.run_id === run && e.status === "done")
    .flatMap((e) => (e.data?.decisions ?? []) as Decision[]);
}

/** A question that needs a ticket, with the pull request that goes by its reading. */
export interface ToFile {
  decision: Decision;
  url: string | null;
}

/**
 * Those that need a ticket: what a pull request is built on, and what stopped
 * the last run when its job is blocked. A run that was lost stopped nothing.
 */
export function toFile(events: readonly Event[], isBlocked: boolean): ToFile[] {
  const runs = [...new Set(events.flatMap((e) => e.run_id ?? []))];
  return runs.flatMap((run) => {
    const pr = events.findLast((e) => e.run_id === run && e.step === "pr" && e.status === "done");
    return askedIn(events, run)
      .filter((d) => (d.blocking ? isBlocked && run === runs.at(-1) : pr))
      .map((decision) => ({ decision, url: (pr?.data?.url as string | undefined) ?? null }));
  });
}

/**
 * What the agent asked that toFile files nowhere: a question of a run that ended before its
 * pull request, or a blocking one of a run before the last. Once each, by its words. A job
 * that stops for a person names them, or they would be lost with the run.
 */
export function unfiled(events: readonly Event[]): Decision[] {
  // A blocking question of the last run blocks its job, and is filed then: a job closed later
  // (its pull request closed) has it filed all the same.
  const filed = new Set(toFile(events, true).map(({ decision }) => key(decision)));
  const runs = [...new Set(events.flatMap((e) => e.run_id ?? []))];
  const left = new Map<string, Decision>();
  for (const d of runs.flatMap((run) => askedIn(events, run)))
    if (!filed.has(key(d)) && !left.has(key(d))) left.set(key(d), d);
  return [...left.values()];
}

/**
 * What a ticket's comment says of questions that are filed as no ticket: each as any agent's
 * words are shown (words: redacted, and calling nobody), and what a person does with them.
 * Empty when there are none.
 */
export function notFiledText(all: readonly Decision[]): string {
  const left = [...new Map(all.map((d) => [key(d), d] as const)).values()];
  if (left.length === 0) return "";
  const one = left.length === 1;
  const list = left.map((d) => `- ${words(d.question)}`).join("\n");
  // How the work goes on again is said after it, as for any stop: this only says where.
  return `\n\nThe agent also had ${one ? "a question" : "questions"} that ${one ? "was" : "were"} never filed as a ticket:\n\n${list}\n\nTo answer ${one ? "it" : "them"}, add the answer to this ticket's description: the work that comes next reads it there.`;
}

/** How to answer one: the factory reads the answer from there and goes on by itself. */
const HOW_TO_ANSWER =
  "Write your answer as a comment on this ticket and move it to Done. The factory reads it from there, copies it into the ticket the question came from, and carries on automatically. If that part of the work shouldn't be done at all, cancel this ticket instead.";

/** What was looked into for one question, as sections of the ticket it is asked in. */
function researchOf(d: Decision, level = "##"): string {
  const said = d.docsSearched.map(
    ({ path, quote }) =>
      `- \`${path.replaceAll("`", "")}\`: ${quote === undefined ? "nothing about this question" : `"${words(quote)}"`}`,
  );
  // Asked before the research was asked for: nothing is said of what it did not do.
  const read = (d.sources ?? []).map(({ url, quote }) => `- <${url}>: "${words(quote)}"`);
  const found = d.found ? `${level} What the agent found\n\n${words(d.found)}\n\n` : "";
  const web = read.length > 0 ? `\n\n${level} What outside sources say\n\n${read.join("\n")}` : "";
  return `${found}${level} What the requirement documents say\n\n${said.join("\n")}${web}`;
}

/** One of them as a ticket of its own. */
export function decisionBody(d: Decision, ticket: string, url: string | null): string {
  const standing = d.blocking
    ? `**Work on ${ticket} is paused** until this is decided.`
    : `**Proposed answer (not yet decided):** ${words(d.proposedReading ?? "")}\n\nWork on ${ticket} uses that answer for now${url ? `: ${url}` : ""}. This ticket stays open until you decide.`;
  return `A factory agent has a question that came up while working on ${ticket}.

## Question

${words(d.question)}

## Options

${d.options.map((o) => `- ${words(o)}`).join("\n")}

${researchOf(d)}

## Where the work stands

${standing}

${HOW_TO_ANSWER}
`;
}

/**
 * What a ticket's proposal could not settle, all of it in one ticket: one
 * question to its person, however many it has.
 */
export function questionsBody(all: readonly Decision[], ticket: string): string {
  const each = all.map(
    (d, i) =>
      `## ${i + 1}. ${words(d.question)}\n\n${d.options.map((o) => `- ${words(o)}`).join("\n")}\n\n${researchOf(d, "###")}${d.blocking ? "" : `\n\n**Until you decide, the work uses:** ${words(d.proposedReading ?? "")}`}`,
  );
  return `The factory read ${ticket} and the repo, checked the requirement documents, and for questions about the law or another company also searched the web. These are the questions only a person can answer. The rest of ${ticket} is already being worked on.

${each.join("\n\n")}

## How to answer

Answer each question by its number. ${HOW_TO_ANSWER}
`;
}

/** The title of the ticket that asks them. */
export const questionsTitle = (all: readonly Decision[], title: string): string =>
  all.length === 1
    ? (all[0] as Decision).question
    : `${all.length} questions about "${plain(title, 120)}"`;

/** Says on the ticket it came up in what its pull request goes by. */
export const proposedComment = (d: Decision, { key, url, closed }: Filed): string => {
  const standing = closed
    ? "That ticket is already closed, so check whether this matches what was decided there."
    : "No one has decided it yet.";
  return `The pull request is built on a proposed answer: ${words(d.proposedReading ?? "")}\n\nThe question is in [${key}](${url}): ${words(d.question)}\n\n${standing}`;
};

/** Why a run stops over what its agent asks; null when it may go on. */
export function blockedBy(decisions: readonly Decision[]): string | null {
  const open = decisions.filter((d) => d.blocking).map((d) => `- ${words(d.question)}`);
  return open.length > 0
    ? `The work can't continue until someone decides:\n\n${open.join("\n")}`
    : null;
}

/** What a pull request is built on that nobody has decided, for its body; empty when there is nothing. */
export function proposedText(decisions: readonly Decision[]): string {
  const open = decisions.filter((d) => !d.blocking);
  if (open.length === 0) return "";
  const lines = open.map(
    (d) => `- ${words(d.question)} **Proposed:** ${words(d.proposedReading ?? "")}`,
  );
  return `\n\n## Proposed answers, not yet decided\n\nThis change is built on these answers. The ticket links to where each question is asked.\n\n${lines.join("\n")}\n`;
}

const words = (text: string) => plain(text, MAX_WORDS);
