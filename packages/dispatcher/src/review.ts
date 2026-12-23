/**
 * What a run's review comes to (decision D13, architecture section 4, step 8a):
 * the findings as the agents write them, the answer to each, and the record
 * without which nothing is pushed. `review-phase.ts` has the agents do it.
 */
import type { Shown } from "./evidence";
import { redact } from "./secrets";
import type { Data } from "./store";

export const REVIEWERS = ["code", "silent-failure", "criteria"] as const;
export type ReviewerName = (typeof REVIEWERS)[number];
export type Pass = 1 | 2;

interface Finding extends Data {
  file: string;
  line?: number;
  severity: "bug" | "minor";
  summary: string;
}
interface Answer extends Data {
  fixed: boolean;
  /** What was done, or why nothing had to be. */
  what: string;
}
export interface ReviewPass extends Data {
  pass: Pass;
  reviewer: ReviewerName;
  /** Null when there was nothing to read: the first pass led to no change. */
  profile: string | null;
  findings: (Finding & { answer?: Answer })[];
}
/** What a reviewer said of an acceptance criterion. */
export interface Verdict extends Data {
  criterion: number;
  met: boolean;
  why: string;
}
/** A criterion with what shows it: each of these tests fails without the change and passes with it. */
interface Judged extends Verdict {
  shown: Pick<Shown, "path" | "name" | "before" | "recordings">[];
}
/** What the review step of a run keeps. */
export interface Review extends Data {
  passes: ReviewPass[];
  criteria: Judged[];
  /** Git's id of all the files after the last fix. Nothing else may be pushed. */
  tree: string;
}

/** What a reviewer writes, as it is told it. In the second pass all that counts are bugs. */
export const findingsShape = (pass: Pass) => `{
  "findings": [{
    "file": "path from the repo's root",
    "line": 12,${pass === 1 ? '\n    "severity": "bug, or minor for what is right but could be better",' : ""}
    "summary": "what is wrong, when it shows, and what would be right"
  }]
}`;
export const ANSWERS_SHAPE = `{
  "answers": [{
    "finding": 1,
    "fixed": true,
    "what": "what you did about it, or why it needs no change"
  }]
}`;

export const VERDICTS_SHAPE = `{
  "criteria": [{
    "criterion": 1,
    "met": true,
    "why": "what shows that the line holds, or what is missing and in which case it does not hold"
  }]
}`;

type Read<T> = { value: T } | { problems: string[] };

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isLine = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) > 0);

/** The objects in the one list that a file has, or what is wrong with it. */
function listIn(text: string, key: string): Read<Record<string, unknown>[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { problems: [`It is not JSON: ${(e as Error).message}`] };
  }
  const list = (raw as Record<string, unknown> | null)?.[key];
  const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!Array.isArray(list) || !list.every(isObject))
    return { problems: [`It has to be an object whose \`${key}\` is a list of objects.`] };
  return { value: list };
}

/** The entries that are about none of so many by number, as with a misspelled key. */
const misnumbered = (
  list: readonly Record<string, unknown>[],
  { of, key, count }: { of: string; key: string; count: number },
) =>
  list.flatMap(({ [key]: n }, i) =>
    Number.isInteger(n) && (n as number) >= 1 && (n as number) <= count
      ? []
      : [
          `Entry ${i + 1} of \`${of}\` needs \`${key}\`, a whole number from 1 to ${count} without quotes.`,
        ],
  );

/** Of one reviewer in one pass. All of them are quoted in the pull request. */
const MAX_FINDINGS = 30;

export function readFindings(text: string, pass: Pass): Read<Finding[]> {
  const list = listIn(text, "findings");
  if ("problems" in list) return list;
  const problems: string[] = [];
  const value = list.value.map(({ file, line, severity, summary }, i): Finding => {
    const wrong = (what: string) => problems.push(`Finding ${i + 1}: ${what}.`);
    if (!isText(file)) wrong("`file` has to be a path");
    if (!isLine(line)) wrong("`line` has to be a line's number, or not there");
    if (!isText(summary)) wrong("`summary` has to say what is wrong");
    if (pass === 1 && severity !== "bug" && severity !== "minor")
      wrong("`severity` has to be bug or minor");
    return {
      ...{ file: file as string, summary: summary as string },
      ...(line !== undefined && { line: line as number }),
      severity: pass === 1 ? (severity as Finding["severity"]) : "bug",
    };
  });
  if (value.length > MAX_FINDINGS)
    problems.push(`It has more than ${MAX_FINDINGS} findings: keep those that matter most.`);
  return problems.length > 0 ? { problems } : { value };
}

/** One answer to each of so many findings, in their order. */
export function readAnswers(text: string, count: number): Read<Answer[]> {
  const list = listIn(text, "answers");
  if ("problems" in list) return list;
  const problems: string[] = [];
  const value = Array.from({ length: count }, (_, i): Answer => {
    const [a, ...more] = list.value.filter(({ finding }) => finding === i + 1);
    if (!a || more.length > 0 || typeof a.fixed !== "boolean" || !isText(a.what))
      problems.push(`Finding ${i + 1} needs one answer, with \`fixed\` and \`what\`.`);
    return { fixed: a?.fixed as boolean, what: a?.what as string };
  });
  if (problems.length > 0) {
    const wrong = misnumbered(list.value, { of: "answers", key: "finding", count });
    return { problems: [...wrong, ...problems] };
  }
  if (list.value.length > count)
    return { problems: [`There are only ${count} findings to answer.`] };
  return { value };
}

/** One verdict on each of so many criteria, in their order. */
export function readVerdicts(text: string, count: number): Read<Verdict[]> {
  const list = listIn(text, "criteria");
  if ("problems" in list) return list;
  const problems: string[] = [];
  const value = Array.from({ length: count }, (_, i): Verdict => {
    const [v, ...more] = list.value.filter(({ criterion }) => criterion === i + 1);
    if (!v || more.length > 0 || typeof v.met !== "boolean" || !isText(v.why))
      problems.push(`Criterion ${i + 1} needs one verdict, with \`met\` and \`why\`.`);
    return { criterion: i + 1, met: v?.met as boolean, why: v?.why as string };
  });
  if (problems.length > 0) {
    const wrong = misnumbered(list.value, { of: "criteria", key: "criterion", count });
    return { problems: [...wrong, ...problems] };
  }
  if (list.value.length > count)
    return { problems: [`There are only ${count} criteria to judge.`] };
  return { value };
}

/** What a push needs and the record does not have: a review, or a criterion that is shown and met. */
export function missingReviews(data: Data | null | undefined): string[] {
  const { passes = [], criteria = [] } = (data ?? {}) as Partial<Review>;
  const wanted = ([1, 2] as const).flatMap((pass) =>
    REVIEWERS.map((reviewer) => ({ pass, reviewer })),
  );
  const isChanged = passes.some((p) => p.findings.some((f) => f.answer?.fixed));
  const unmet = criteria
    .filter(({ met, shown }) => met !== true || !(shown?.length > 0))
    .map(({ criterion }) => `criterion ${criterion}`);
  const noReview = wanted
    .filter(({ pass, reviewer }) => {
      const [of, ...more] = passes.filter((p) => p.pass === pass && p.reviewer === reviewer);
      if (!of || more.length > 0 || !of.findings.every((f) => f.answer)) return true;
      // Nobody read: right only when there was nothing to read.
      return of.profile === null && (pass === 1 || isChanged);
    })
    .map(({ pass, reviewer }) => `${reviewer} in pass ${pass}`);
  return [...noReview, ...(criteria.length === 0 ? ["every criterion"] : unmet)];
}

const MAX_TEXT = 400;
/** A space of no width. */
const GAP = String.fromCodePoint(0x200b);
/** An agent's words on one line, where they can call nobody and close nothing. */
const quiet = (text: string, max = MAX_TEXT) => {
  // A cut before the secrets are out could leave half of one, which nothing finds.
  const line = redact(text).replace(/\s+/g, " ").trim();
  const short = line.length > max ? `${line.slice(0, max)}...` : line;
  return short.replace(/[@#]|[a-z]+-(?=\d)/gi, `$&${GAP}`);
};
export const plain = (text: string, max?: number) => quiet(text, max).replaceAll("<", "&lt;");

const WITHOUT: Readonly<Record<Shown["before"], string>> = {
  failed: "fails without the change",
  unrun: "cannot even run without the change",
  absent: "was not there before",
  skipped: "was skipped before",
};
const codeOf = (text: string) => `\`${quiet(text).replaceAll("`", "'")}\``;

/** A recording as it is attached to the pull request. */
export interface Attached extends Data {
  criterion: number;
  name: string;
  sha256: string;
}
/** All of them, named by the commit they show: a follow-up attaches its own beside them. */
export const attachedOf = ({ criteria }: Review, commit: string): Attached[] =>
  criteria.flatMap(({ criterion, shown }) =>
    shown
      .flatMap((s) => s.recordings ?? [])
      .map(({ sha256 }, i) => ({
        ...{ criterion, sha256 },
        name: `criterion-${criterion}-${commit.slice(0, 10)}-${i + 1}.webm`,
      })),
  );

/** Each criterion of the ticket with what shows it, as the pull request's body has it. */
export function criteriaText(
  acceptance: readonly string[],
  { criteria }: Review,
  attached: readonly Attached[],
): string {
  const items = acceptance.map((text, i) => {
    const its = criteria.find((c) => c.criterion === i + 1);
    const tests = (its?.shown ?? []).map(
      ({ path, name, before }) =>
        `   - ${codeOf(name)} in ${codeOf(path)} ${WITHOUT[before]} and passes with it.`,
    );
    const films = attached
      .filter((a) => a.criterion === i + 1)
      .map(({ name }) => `   - Recorded in a browser, attached as \`${name}\`.`);
    const judged = `   - Judged: ${plain(its?.why ?? "")}`;
    return [`${i + 1}. ${plain(text)}`, ...tests, ...films, judged].join("\n");
  });
  return `## Done when\n\n${items.join("\n")}\n`;
}

/** The review as the pull request's body quotes it. */
export function reviewText({ passes }: Review): string {
  const lines = passes.flatMap(({ pass, reviewer, profile, findings }) => {
    const by = `Pass ${pass}, ${reviewer}`;
    if (profile === null) return [`- ${by}: nothing to read, the first pass led to no change.`];
    if (findings.length === 0) return [`- ${by}: no findings.`];
    return findings.map(({ file, line, severity, summary, answer }) => {
      const at = `\`${quiet(file).replaceAll("`", "")}${line === undefined ? "" : `:${line}`}\``;
      const done = answer ? (answer.fixed ? "Fixed" : "Not changed") : "Not answered";
      const said = `- ${by}, ${severity}, ${at}: ${plain(summary)} **${done}:** ${plain(answer?.what ?? "")}`;
      return said.trimEnd();
    });
  });
  return `## Review\n\n${lines.join("\n")}\n`;
}
