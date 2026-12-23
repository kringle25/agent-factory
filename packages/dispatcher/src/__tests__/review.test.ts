import { describe, expect, test } from "bun:test";
import {
  attachedOf,
  criteriaText,
  missingReviews,
  type Review,
  readAnswers,
  readFindings,
  readVerdicts,
  reviewText,
} from "../review";
import { keepSecret } from "../secrets";
import { REVIEWED } from "./fakes";

const finding = { file: "app/a.ts", line: 3, severity: "bug", summary: "it is off by one" };
const findings = (...all: object[]) => JSON.stringify({ findings: all });
const answer = { finding: 1, fixed: true, what: "counted from 0" };
const answers = (...all: object[]) => JSON.stringify({ answers: all });

describe("readFindings", () => {
  test("takes what a reviewer found, and nothing it adds", () => {
    const { line: _, ...noLine } = finding;
    const minor = { ...noLine, severity: "minor" };
    expect(readFindings(findings({ ...finding, x: 1 }, minor), 1)).toEqual({
      value: [finding, minor] as never,
    });
    expect(readFindings(findings(), 1)).toEqual({ value: [] });
  });

  test("in the second pass all that counts are bugs", () => {
    const { severity: _, ...said } = finding;
    expect(readFindings(findings(said, { ...finding, severity: "minor" }), 2)).toEqual({
      value: [finding, finding] as never,
    });
    expect(readFindings(findings(said), 1)).toEqual({
      problems: ["Finding 1: `severity` has to be bug or minor."],
    });
  });

  test.each<[string, object, string]>([
    ["no path", { file: " " }, "`file` has to be a path"],
    ["a line that is none", { line: "3" }, "`line` has to be a line's number, or not there"],
    ["a line before the first", { line: 0 }, "`line` has to be a line's number, or not there"],
    ["nothing to say", { summary: "" }, "`summary` has to say what is wrong"],
  ])("says what is wrong with one that has %s", (_, over, why) => {
    expect(readFindings(findings(finding, { ...finding, ...over }), 1)).toEqual({
      problems: [`Finding 2: ${why}.`],
    });
  });

  test("a list that nobody would read to its end is none", () => {
    const many = (n: number) => readFindings(findings(...Array(n).fill(finding)), 1);
    expect(many(30)).toHaveProperty("value");
    expect(many(31)).toEqual({
      problems: ["It has more than 30 findings: keep those that matter most."],
    });
  });

  test.each(["[]", "null", "{}", '{"findings": {}}', '{"findings": [1]}', '{"findings": [[]]}'])(
    "%s is no list of findings",
    (text) => {
      expect(readFindings(text, 1)).toEqual({
        problems: ["It has to be an object whose `findings` is a list of objects."],
      });
    },
  );
  test("nor is what is not JSON", () => {
    expect(readFindings("none", 1)).toEqual({
      problems: [expect.stringContaining("It is not JSON: ")],
    });
  });
});

test("every finding needs one answer, in whatever order they come", () => {
  const two = { ...answer, finding: 2, fixed: false, what: "it is right" };
  expect(readAnswers(answers(two, answer), 2)).toEqual({
    value: [
      { fixed: true, what: "counted from 0" },
      { fixed: false, what: "it is right" },
    ],
  });
  const bad = { problems: ["Finding 1 needs one answer, with `fixed` and `what`."] };
  expect(readAnswers(answers(), 1)).toEqual(bad);
  expect(readAnswers(answers(answer, answer), 1)).toEqual(bad);
  expect(readAnswers(answers({ ...answer, fixed: "yes" }), 1)).toEqual(bad);
  expect(readAnswers(answers({ ...answer, what: "" }), 1)).toEqual(bad);
  expect(readAnswers(answers(answer, two), 1)).toEqual({
    problems: ["There are only 1 findings to answer."],
  });
  expect(readAnswers("{}", 1)).toHaveProperty("problems");
});

test("every criterion needs one verdict", () => {
  const of = (...all: object[]) => readVerdicts(JSON.stringify({ criteria: all }), 2);
  const one = { criterion: 1, met: true, why: "a test says so" };
  const two = { criterion: 2, met: false, why: "nothing does" };
  expect(of(two, { ...one, x: 1 })).toEqual({ value: [one, two] });
  const bad = { problems: ["Criterion 1 needs one verdict, with `met` and `why`."] };
  for (const wrong of [[], [one, one], [{ ...one, met: "yes" }], [{ ...one, why: " " }]])
    expect(of(...wrong, two)).toEqual(bad);
  expect(of(one, two, { ...two, criterion: 3 })).toEqual({
    problems: ["There are only 2 criteria to judge."],
  });
  expect(readVerdicts("{}", 1)).toHaveProperty("problems");
});

// A reviewer wrote `criteria` for `criterion`, was told only that the verdict was missing,
// wrote the same again, and a change that it found right was thrown away (benchmark, 2026-12-16).
describe("an entry without a number that counts is named, with the key that it needs", () => {
  const verdict = { met: true, why: "a test says so" };
  const verdicts = (...all: object[]) => readVerdicts(JSON.stringify({ criteria: all }), 2);
  const needs = (entry: number) =>
    `Entry ${entry} of \`criteria\` needs \`criterion\`, a whole number from 1 to 2 without quotes.`;

  test.each([
    ["a misspelled key", { criteria: 2 }],
    ["a number in quotes", { criterion: "2" }],
    ["no whole number", { criterion: 1.5 }],
    ["a count that starts at 0", { criterion: 0 }],
    ["a number past the last", { criterion: 3 }],
  ])("%s", (_, wrong) => {
    expect(verdicts({ criterion: 1, ...verdict }, { ...wrong, ...verdict })).toEqual({
      problems: [needs(2), "Criterion 2 needs one verdict, with `met` and `why`."],
    });
  });

  test("in the answers too", () => {
    const answers = { answers: [{ finding: "1", fixed: true, what: "done" }] };
    expect(readAnswers(JSON.stringify(answers), 1)).toEqual({
      problems: [
        "Entry 1 of `answers` needs `finding`, a whole number from 1 to 1 without quotes.",
        "Finding 1 needs one answer, with `fixed` and `what`.",
      ],
    });
  });

  test("but one that is too many has to go, not to get a number", () => {
    const extra = { summary: "all good" };
    expect(verdicts({ criterion: 1, ...verdict }, { criterion: 2, ...verdict }, extra)).toEqual({
      problems: ["There are only 2 criteria to judge."],
    });
    const answers = { answers: [{ finding: 1, fixed: true, what: "done" }, extra] };
    expect(readAnswers(JSON.stringify(answers), 1)).toEqual({
      problems: ["There are only 1 findings to answer."],
    });
  });
});

test("a push needs every criterion shown and met", () => {
  const [its] = REVIEWED.criteria;
  const of = (...criteria: object[]) => missingReviews({ ...REVIEWED, criteria } as never);
  expect(of(its as object)).toEqual([]);
  expect(of()).toEqual(["every criterion"]);
  expect(of({ ...its, met: false })).toEqual(["criterion 1"]);
  expect(of({ ...its, shown: [] })).toEqual(["criterion 1"]);
  expect(of({ ...its, shown: undefined })).toEqual(["criterion 1"]);
  expect(of(its as object, { ...its, criterion: 2, met: undefined })).toEqual(["criterion 2"]);
});

test("a pull request says what shows each criterion", () => {
  const shown = (name: string, before: "failed" | "unrun" | "absent" | "skipped") => ({
    path: "a.test.ts",
    name,
    before,
  });
  const review: Review = {
    ...REVIEWED,
    criteria: [
      {
        criterion: 1,
        met: true,
        why: "both do",
        shown: [shown("a `b`", "failed"), shown("c", "unrun")],
      },
      {
        ...{ criterion: 2, met: true, why: "see ENG-7" },
        shown: ["b", "c"].map((sha256) => ({
          ...shown("d", "failed"),
          recordings: [{ sha256, bytes: 1 }],
        })),
      },
    ],
  };
  const attached = attachedOf(review, "0123456789abcdef");
  expect(attached).toEqual([
    { criterion: 2, sha256: "b", name: "criterion-2-0123456789-1.webm" },
    { criterion: 2, sha256: "c", name: "criterion-2-0123456789-2.webm" },
  ]);
  expect(criteriaText(["It is <b>", "It stays"], review, attached)).toBe(`## Done when

1. It is &lt;b>
   - \`a 'b'\` in \`a.test.ts\` fails without the change and passes with it.
   - \`c\` in \`a.test.ts\` cannot even run without the change and passes with it.
   - Judged: both do
2. It stays
   - \`d\` in \`a.test.ts\` fails without the change and passes with it.
   - \`d\` in \`a.test.ts\` fails without the change and passes with it.
   - Recorded in a browser, attached as \`criterion-2-0123456789-1.webm\`.
   - Recorded in a browser, attached as \`criterion-2-0123456789-2.webm\`.
   - Judged: see ENG-\u200b7
`);
});

test("the record needs each reviewer once in each pass, with every finding answered", () => {
  const all = ["code in pass 1", "silent-failure in pass 1", "criteria in pass 1"];
  const { criteria } = REVIEWED;
  expect(missingReviews(REVIEWED)).toEqual([]);
  expect(missingReviews(null)).toEqual([
    ...all,
    ...["code in pass 2", "silent-failure in pass 2", "criteria in pass 2", "every criterion"],
  ]);
  expect(missingReviews({})).toHaveLength(7);
  const { passes } = REVIEWED;
  for (const [i, p] of passes.entries()) {
    const missing = [`${p.reviewer} in pass ${p.pass}`];
    expect(missingReviews({ criteria, passes: passes.filter((_, at) => at !== i) })).toEqual(
      missing,
    );
    expect(missingReviews({ criteria, passes: [...passes, p] })).toEqual(missing);
    const open = { ...p, findings: [finding] };
    expect(missingReviews({ criteria, passes: passes.with(i, open as never) })).toEqual(missing);
  }
});

test("a pass that had nothing to read counts only after a first one that fixed nothing", () => {
  const { passes, criteria } = REVIEWED;
  const idle = passes.map((p) => ({ ...p, profile: p.pass === 2 ? null : p.profile }));
  expect(missingReviews({ criteria, passes: idle })).toEqual([]);
  const all = passes.map((p) => ({ ...p, profile: null }));
  expect(missingReviews({ criteria, passes: all })).toEqual([
    ...["code in pass 1", "silent-failure in pass 1", "criteria in pass 1"],
  ]);
  const of = (fixed: boolean) => [{ ...finding, answer: { fixed, what: "x" } }] as never;
  const [first, ...rest] = idle;
  expect(
    missingReviews({ criteria, passes: [{ ...first, findings: of(false) }, ...rest] }),
  ).toEqual([]);
  expect(missingReviews({ criteria, passes: [{ ...first, findings: of(true) }, ...rest] })).toEqual(
    ["code in pass 2", "silent-failure in pass 2", "criteria in pass 2"],
  );
});

test("a quoted text is cut without leaving half a secret", () => {
  keepSecret("review-secret-0123");
  const summary = `${"x".repeat(395)} review-secret-0123`;
  const passes = [{ ...REVIEWED.passes[0], findings: [{ ...finding, summary }] }] as never;
  expect(reviewText({ passes, criteria: [], tree: "" })).not.toContain("revi");
});

test("a pull request quotes the review, in words that call nobody and close nothing", () => {
  const said = { fixed: false, what: "ask @someone,\nit closes #12 <b> and eng-7" };
  const review: Review = {
    ...{ tree: "", criteria: [] },
    passes: [
      {
        ...{ pass: 1, reviewer: "code", profile: "p2" },
        findings: [
          { ...finding, severity: "bug", answer: { fixed: true, what: "x".repeat(500) } },
          { file: "a`b/ENG-7.ts", severity: "minor", summary: "odd", answer: said },
          { file: "c.ts", severity: "bug", summary: "open" },
        ],
      },
      { pass: 1, reviewer: "silent-failure", profile: "p2", findings: [] },
      { pass: 2, reviewer: "code", profile: null, findings: [] },
    ],
  };
  expect(reviewText(review)).toBe(`## Review

- Pass 1, code, bug, \`app/a.ts:3\`: it is off by one **Fixed:** ${"x".repeat(400)}...
- Pass 1, code, minor, \`ab/ENG-\u200b7.ts\`: odd **Not changed:** ask @​someone, it closes #​12 &lt;b> and eng-\u200b7
- Pass 1, code, bug, \`c.ts\`: open **Not answered:**
- Pass 1, silent-failure: no findings.
- Pass 2, code: nothing to read, the first pass led to no change.
`);
});
