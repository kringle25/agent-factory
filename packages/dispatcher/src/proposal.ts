/**
 * What the factory works out for a ticket that does not say all that an agent
 * needs (build-spec P6.10, docs/tickets.md): what it lacks or, when it is too
 * large for one run, several small tickets in their order. An agent writes it,
 * and work begins by it (follow.ts), so the intake gate reads each of them
 * first. What the ticket asks for and no agent can do is named, and the ticket
 * then stays open whatever is merged.
 */
import { fenced } from "@agent-factory/context";
import {
  type Decision,
  type DecisionLimits,
  questionShape,
  readDecisions,
  researchTask,
} from "./decisions";
import { readTicket, type TicketClass, type TicketSpec } from "./intake";
import { askFor, FIRST, type Phase } from "./phases";
import type { Data } from "./store";
import { fold } from "./ticket-text";

export interface ProposedTicket extends Data {
  title: string;
  /** What its reader has to know and the ticket does not say. */
  text: string;
  /** As the intake gate reads it. */
  spec: TicketSpec;
  /** Which of those before it in the list have to be merged first, from 1. */
  after: number[];
  /** Whether it is the only one, which then goes into the ticket itself and files nothing. */
  whole: boolean;
}

/** One ticket by itself: whether it is whole is seen in the list it is in. */
type Listed = Pick<ProposedTicket, "title" | "text" | "spec" | "after">;

/**
 * One that is whole: what the ticket itself lacks. Otherwise: what to do below
 * it. `questions`: what only a person can say, after the documents and the web
 * were read, for one DECISION ticket. `elsewhere`: what it asks for that is in
 * no part of the repo, which is said and files nothing.
 */
export type Proposal =
  | { tickets: ProposedTicket[]; questions: Decision[]; elsewhere: string[] }
  | { why: string };

/** A ticket filed below this one before, which a proposal does not file again. */
interface FiledBelow {
  key: string;
  title: string;
}

export interface ProposalLimits {
  classes: TicketClass[];
  invariants: ReadonlySet<string>;
  /** What the questions are held against: the requirement documents at the commit it read. */
  decisions: DecisionLimits;
  /** Filed below it already, by what was worked out before a question was answered. */
  filed: readonly FiledBelow[];
}

const FILE = "/home/worker/proposal.json";
/** More than that is a project, which a person has to plan. */
const MAX_TICKETS = 10;
/** A ticket with more to show is more than one run does well. */
const MAX_ACCEPTANCE = 8;

const SHAPE = `{
  "tickets": [{
    "title": "what changes, on one line",
    "text": "what its reader has to know and the ticket does not say, such as where in the code it is. Empty when there is nothing",
    "workspaces": ["a part of the repo that changes; several only when one class takes them together"],
    "acceptance": ["what is true when it is done and is not true now, so that a test can tell"],
    "invariants": ["the id of a rule in the repo's docs/invariants.md whose code this changes"],
    "out_of_bounds": ["what is near and has to stay as it is"],
    "unlock_paths": ["a guarded file that has to change, as its path"],
    "after": [1]
  }],
  "questions": "what only a person can say, each as below",
  "elsewhere": ["what the ticket asks for that is in no part of this repo, and where it is"],
  "why_not": ""
}`;

const quoted = (all: readonly string[]) => all.map((a) => `\`${a}\``).join(", ");

/** A line for each class: where agents work, and on what there not. Files that several leave out are listed once. */
function whereOf(classes: readonly TicketClass[]): string {
  const filesOf = (c: TicketClass) => quoted(c.excludedPaths);
  const all = classes.map(filesOf).filter(Boolean);
  const shared = [...new Set(all.filter((f, i) => all.indexOf(f) !== i))];
  const lines = classes.map((c) => {
    const files = filesOf(c);
    const nth = shared.indexOf(files);
    const not = [...c.excludedAreas, nth < 0 ? files : `the files of list ${nth + 1} below`];
    const left = not.filter(Boolean).join(", ");
    return `  - ${quoted(c.workspaces)}, ${c.atOnce === 1 ? "one at a time" : `at most ${c.atOnce} of them in one ticket`}${c.beside.length > 0 ? `, with ${quoted(c.beside)} beside when what is there has to change along` : ""}, and there ${left === "" ? "on everything" : `not on ${left}`}`;
  });
  return [...lines, ...shared.map((f, i) => `  - List ${i + 1}: ${f}`)].join("\n");
}

const filedText = (filed: readonly FiledBelow[]) =>
  filed.length === 0
    ? ""
    : `\nThese tickets were filed below it already, by what was worked out before. They are being done and are not yours to propose again: propose only what is left.\n\n${filed.map((f) => `- ${f.key}: ${f.title}`).join("\n")}\n`;

const proposeTask = ({ classes, decisions, filed }: ProposalLimits) => `${FIRST}

Write to \`${FILE}\` what the ticket has to say so that an agent can do it alone, as JSON with exactly these keys:

${SHAPE}

Each of \`questions\` is:

${questionShape()}
${filedText(filed)}
It is good when all of this holds:

- Each ticket is one that another agent can finish in one session, with a pull request that a person reads in one go. Most are one ticket, and then it is the ticket you were given: nothing is filed. Never split work only because part of the ticket waits for a person. When the work is too large for that, or is in workspaces that no one class below takes together, there are several, at most ${MAX_TICKETS}, each of use on its own once it is merged. \`after\` has the numbers of the earlier tickets in the list that have to be merged before it; the first is number 1.
- Agents work in these workspaces only. A ticket belongs to the line with the fewest workspaces that has all of its own, so it names those that have to change and no other: one more can open files that the work has no business in. When the work is about something that a line keeps from agents, the ticket names its rule in \`invariants\` or its file in \`unlock_paths\`, and then belongs to the next line that allows it.
${whereOf(classes.filter((c) => c.enabled))}
- \`acceptance\` has at most ${MAX_ACCEPTANCE} lines. Each is about what the repo does, and a test can show it: it fails today and passes once the ticket is done. You looked in the code that it is not so today. "Handles errors better" is none. "Answers 400 and names the field" is one.
- \`out_of_bounds\` names what somebody could easily change along with it and must not. What has to stay as it is belongs there and not in \`acceptance\`.
- \`invariants\` has every rule whose code changes, and \`unlock_paths\` only a file that the ticket cannot do without. A test that is there today and says the opposite of what the ticket asks is one, and so are a script and its test. Both may be empty.
- All that the ticket asks for is in one of the tickets, in \`questions\` or in \`elsewhere\`. Work that is in the repo is in a ticket, also where a line keeps it from agents: name the rule in \`invariants\` or the file in \`unlock_paths\`. \`questions\` has only what a person has to answer before some of that work can be done, each question once. ${researchTask(decisions.docs)} \`elsewhere\` has only what is in no part of this repo, and says where it is. What the ticket does not ask for is in none of them. A cause or a fix that the ticket only suggests is no more than that: you looked whether it is right.
- With several tickets, the agent that works on one sees that one alone and not the ticket you were given. Its \`text\` then says what is wrong, how that was found, and all else that is needed from there.
- Agents start on what you write, and nobody reads it before that. Nothing is made up. The MCP server \`graph\` has the code graph of the repo: its tool \`get_neighbors\` says who uses what, such as \`src/a.ts::save\`.

When nothing can be done before a person answers, \`tickets\` is empty and \`questions\` has what they have to answer. When nothing of the ticket is work for agents at all, all three are empty and \`why_not\` says why. In every other case \`why_not\` is empty.
`;

const isText = (v: unknown): v is string => typeof v === "string";
const isTexts = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => isText(x) && x.trim() !== "");
const LISTS = ["workspaces", "acceptance", "invariants", "out_of_bounds", "unlock_paths"] as const;
const KEYS = ["title", "text", ...LISTS, "after"];

/** The fields of a ticket in the one form that no Markdown editor changes. */
const blockOf = (s: Omit<TicketSpec, "ticketClass">): string => {
  const items = (name: string, all: readonly string[]) =>
    all.length === 0
      ? `${name}: none`
      : `${name}:\n${all.map((i) => `  - ${JSON.stringify(i)}`).join("\n")}`;
  return [
    "```agent",
    items("workspace", s.workspaces),
    items("acceptance", s.acceptance),
    items("invariants", s.invariants),
    items("out_of_bounds", s.outOfBounds),
    items("unlock_paths", s.unlockPaths),
    "```",
  ].join("\n");
};

/** What a proposed ticket says, as its description. */
export const bodyOf = ({ text, spec }: { text: string; spec: Omit<TicketSpec, "ticketClass"> }) =>
  [text.trim(), blockOf(spec)].filter(Boolean).join("\n\n");

function readOne(raw: unknown, nth: number, l: ProposalLimits): Listed | string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["is no JSON object."];
  const t = raw as Record<string, unknown>;
  const { title, text, after } = t;
  const problems = Object.keys(t)
    .filter((k) => !KEYS.includes(k))
    .map((k) => `has a key that no ticket has: \`${k}\`.`);
  for (const key of LISTS)
    if (!isTexts(t[key])) problems.push(`\`${key}\` has to be a list of texts.`);
  if (!isText(title) || title.trim() === "" || /[\r\n]/.test(title))
    problems.push("`title` has to be a text on one line.");
  if (!isText(text)) problems.push("`text` has to be a text.");
  const isBefore = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) < nth;
  if (!Array.isArray(after) || !after.every(isBefore))
    problems.push("`after` has to list numbers of tickets that come before it.");
  if (problems.length > 0) return problems;
  const said = {
    workspaces: t.workspaces as string[],
    acceptance: t.acceptance as string[],
    invariants: t.invariants as string[],
    outOfBounds: t.out_of_bounds as string[],
    unlockPaths: t.unlock_paths as string[],
  };
  if (said.acceptance.length > MAX_ACCEPTANCE)
    problems.push(`has more than ${MAX_ACCEPTANCE} lines in \`acceptance\`: make it several.`);
  const read = readTicket(bodyOf({ text: text as string, spec: said }), l.classes, l.invariants);
  if ("gaps" in read) problems.push(...read.gaps);
  if ("gaps" in read || problems.length > 0) return problems;
  return {
    ...{ title: (title as string).trim(), text: (text as string).trim(), spec: read.spec },
    after: [...new Set(after as number[])].sort((a, b) => a - b),
  };
}

/** The proposal in this text, or what its agent has to change about it. */
export async function readProposal(
  text: string,
  l: ProposalLimits,
): Promise<{ value: Proposal } | { problems: string[] }> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { problems: [`It is not JSON: ${(e as Error).message}`] };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { problems: ["It is not a JSON object."] };
  const { tickets, questions, elsewhere, why_not: why, ...other } = raw as Record<string, unknown>;
  const problems = Object.keys(other).map((k) => `It has a key that it should not: \`${k}\`.`);
  if (!Array.isArray(tickets)) return { problems: [...problems, "`tickets` has to be a list."] };
  if (!isTexts(elsewhere)) problems.push("`elsewhere` has to be a list of texts.");
  // Held to what any question is: the documents searched and quoted right, the web read for a law.
  const asked = Array.isArray(questions)
    ? await readDecisions(questions, { ...l.decisions, asked: [] })
    : { problems: ["`questions` has to be a list."] };
  if ("problems" in asked)
    problems.push(
      ...asked.problems.map((p) =>
        p.replace(/^Decision (\d+)/, "Question $1").replace("`decisions`", "`questions`"),
      ),
    );
  const hasAsked = "decisions" in asked && asked.decisions.length > 0;
  if (!isText(why)) problems.push("`why_not` has to be a text.");
  else if (tickets.length === 0 && !hasAsked && why.trim() === "")
    problems.push("`tickets` and `questions` are empty, and `why_not` does not say why.");
  else if ((tickets.length > 0 || hasAsked) && why.trim() !== "")
    problems.push("It has `tickets` or `questions`, and a `why_not`: leave that empty.");
  else if (tickets.length === 0 && !hasAsked && isTexts(elsewhere) && elsewhere.length > 0)
    problems.push(
      "`tickets` and `questions` are empty, so `elsewhere` has to be: say it in `why_not`.",
    );
  if (tickets.length > MAX_TICKETS) problems.push(`It has more than ${MAX_TICKETS} tickets.`);
  const read: Listed[] = [];
  for (const [i, t] of tickets.entries()) {
    const one = readOne(t, i + 1, l);
    if (Array.isArray(one)) problems.push(...one.map((p) => `Ticket ${i + 1}: ${p}`));
    else read.push(one);
  }
  if (problems.length > 0 || !("decisions" in asked)) return { problems };
  if (read.length === 0 && !hasAsked) return { value: { why: (why as string).trim() } };
  // One is the ticket itself, whatever waits for a person: nothing is filed for it.
  const whole = read.length === 1;
  return {
    value: {
      tickets: read.map((t) => ({ ...t, whole })),
      questions: asked.decisions,
      elsewhere: (elsewhere as string[]).map((o) => o.trim()),
    },
  };
}

/** The agent's proposal, checked. */
export function proposePhase(o: Phase, l: ProposalLimits): Promise<Proposal> {
  let tries = 0;
  return askFor(o, {
    ...{ what: "The proposal", name: () => `propose-${++tries}`, file: FILE },
    ...{ task: proposeTask(l), read: async (text) => readProposal(text, l) },
  });
}

/** The comment on the ticket, before work begins by what it says. */
export function proposalComment(p: Proposal, commit: string): string {
  // The agent's reasons are long and full of paths: they are there for whoever wants them.
  if ("why" in p)
    return `The factory read this ticket against the repo and found nothing more for an agent to do. Its reasons, including anything it says is left for a person, are below.

${fold("Why there is no agent work", p.why)}

If there is work for an agent here, describe it in the ticket and add the \`agent:ready\` label again.`;
  const at = `The factory read the repo at \`${commit.slice(0, 10)}\``;
  const asked =
    p.questions.length > 0
      ? `\n\n### Questions for whoever filed this ticket\n\nThe factory checked the requirement documents first, and for legal questions it also searched the web. These questions are still open, and they're asked in one DECISION ticket linked here:\n\n${p.questions.map((q) => `- ${q.question}`).join("\n")}\n\nOnce they're answered there, the factory copies the answers into this ticket and carries on automatically. Until then this ticket stays open, even after a merge.`
      : "";
  const outside =
    p.elsewhere.length > 0
      ? `\n\n### Outside this repo\n\nNo tickets were filed for these:\n\n${p.elsewhere.map((o) => `- ${o}`).join("\n")}`
      : "";
  const [first] = p.tickets;
  if (!first)
    return `${at}. No part of this ticket can start until a person answers the questions below.${asked}${outside}`;
  if (first.whole)
    return `${at}. Once nothing is blocking it, an agent will start on this ticket using the details below, which are now added to the ticket:

${bodyOf(first)}${asked}${outside}

If something here is wrong, close the ticket to stop the work, correct it, then reopen the ticket and add the \`agent:ready\` label.`;
  const parts = p.tickets.map((t, i) => {
    const after = t.after.length > 0 ? `\n\nStarts after ${t.after.join(" and ")}.` : "";
    return `### ${i + 1}. ${t.title}${after}\n\n${bodyOf(t)}`;
  });
  return `${at}. This ticket needs more than one pull request, so it's been split into ${p.tickets.length} smaller tickets below it. Agents start on each one as soon as the tickets it depends on are done:

${parts.join("\n\n")}${asked}${outside}

This ticket tracks them and is done when they are. If something in one of them is wrong, close that ticket to stop work on it.`;
}

/**
 * The ticket's description with what was proposed for it, or why that cannot be
 * any more. One that lacks nothing by now stays as a person has written it.
 */
export function accepted(
  description: string,
  t: ProposedTicket,
  l: Pick<ProposalLimits, "classes" | "invariants">,
): { text: string } | { gaps: string[] } {
  const own = bodyOf(t);
  let gaps: string[] = [];
  for (const text of [
    description,
    `${description.trim()}\n\n${own}`,
    // It has some of the fields, or something that keeps the rest from being read.
    `${own}\n\n## What the ticket said before\n\n${fenced(description)}`,
  ]) {
    const read = readTicket(text, l.classes, l.invariants);
    if ("spec" in read) return { text };
    gaps = read.gaps;
  }
  return { gaps };
}
