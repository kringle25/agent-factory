import { describe, expect, test } from "bun:test";
import {
  askedIn,
  askingTask,
  blockedBy,
  checkDecider,
  type Decision,
  type DecisionLimits,
  decisionBody,
  notFiledText,
  parseDecisionsConfig,
  proposedComment,
  proposedText,
  readDecisions,
  toFile,
  unfiled,
} from "../decisions";
import { keepSecret } from "../secrets";
import type { Event } from "../store";

const DOC = "# Retention\n\nEvidence is kept\nfor 90 days.\n";
const open: Decision = {
  question: "Is a failed scan kept as long as a good one?",
  options: ["Yes, 90 days", "No, 30 days"],
  kind: "product",
  found: "The documents leave it open.",
  sources: [],
  docsSearched: [
    { path: "docs/retention.md", quote: "Evidence is kept for 90 days.", settles: false },
    { path: "docs/scans.md" },
  ],
  blocking: false,
  proposedReading: "Yes, 90 days",
};
const { proposedReading: _, ...rest } = open;
const blocking: Decision = { ...rest, blocking: true };
const limits: DecisionLimits = {
  docs: ["docs/**/*.md"],
  textOf: async (path) =>
    ({ "docs/retention.md": DOC, "docs/scans.md": "Scans.", "src/a.ts": DOC })[path] ?? null,
  asked: [],
};
const problems = async (over: object, l = limits) => {
  const r = await readDecisions([{ ...open, ...over }], l);
  return "problems" in r ? r.problems : [];
};

describe("what an agent may ask", () => {
  test("a question with its options, the documents and a reading or a stop is taken as it is", async () => {
    const other = { ...blocking, question: "Is it kept at all?" };
    expect(await readDecisions([open, other], limits)).toEqual({ decisions: [open, other] });
    expect(await readDecisions([], limits)).toEqual({ decisions: [] });
  });

  test.each<[string, object, string]>([
    ["no question", { question: " " }, "`question` has to be one line"],
    ["two lines", { question: "a\nb" }, "`question` has to be one line"],
    ["a long question", { question: "a".repeat(201) }, "at most 200 characters"],
    ["one option", { options: ["a"] }, "at least two answers"],
    ["an empty option", { options: ["a", ""] }, "at least two answers"],
    ["a long option", { options: ["a", "b".repeat(1_001)] }, "at most 1000 characters"],
    ["no flag", { blocking: "no" }, "`blocking` has to be true or false"],
    ["no reading", { proposedReading: undefined }, "it needs a `proposedReading`"],
    ["a stop with a reading", { blocking: true }, "there is no `proposedReading`"],
    ["no documents", { docsSearched: [] }, "has to list the documents"],
    ["a document of no shape", { docsSearched: [null] }, "each entry of `docsSearched`"],
    ["an empty quote", { docsSearched: [{ path: "docs/scans.md", quote: "" }] }, "or none"],
    ["a file that is no document", { docsSearched: [{ path: "src/a.ts" }] }, "`src/a.ts` is no"],
    ["one that is not there", { docsSearched: [{ path: "docs/x.md" }] }, "`docs/x.md` is no"],
    [
      "a made-up quote",
      {
        docsSearched: [
          { path: "docs/retention.md", quote: "Evidence is kept for 30 days.", settles: false },
        ],
      },
      "`docs/retention.md` does not say what is quoted from it",
    ],
    ["another key", { why: "x" }, "it has the key `why`"],
  ])("%s is sent back", async (_, over, why) => {
    const found = await problems(over);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith("Decision 1: ");
    expect(found[0]).toContain(why);
  });

  // What the documents answer is no question, and the agent says so of each quote.
  const retention = (over: object) => ({
    docsSearched: [{ path: "docs/retention.md", quote: "Evidence is kept for 90 days.", ...over }],
  });
  test("a question whose quote answers it is sent back, for the work to follow it", async () => {
    expect(await problems(retention({ settles: true }))).toEqual([
      "Decision 1: `docs/retention.md` answers it, in its own words: that is no question. Make the work follow those words, change what was built on another reading, and leave this question out.",
    ]);
  });

  test("a quote that does not say whether it settles the question is sent back", async () => {
    expect(await problems(retention({}))).toEqual([
      'Decision 1: the quote from `docs/retention.md` needs `"settles": false`, or the question goes.',
    ]);
  });

  test.each<[string, unknown]>([
    ["text", "false"],
    ["null", null],
    ["a number", 0],
  ])(
    "a quote whose settles is %s is told it has to be the JSON value false",
    async (_, settles) => {
      expect(await problems(retention({ settles }))).toEqual([
        `Decision 1: the quote from \`docs/retention.md\` has \`settles\` ${JSON.stringify(settles)}: it has to be the JSON value false (no quotes), or the question goes.`,
      ]);
    },
  );

  test("a made-up quote is never the reason a question goes", async () => {
    const found = await problems({
      docsSearched: [
        { path: "docs/retention.md", quote: "Evidence is kept for 30 days.", settles: true },
      ],
    });
    expect(found).toEqual(["Decision 1: `docs/retention.md` does not say what is quoted from it."]);
  });

  test("a document with no quote cannot settle it, but may say false as the shape shows", async () => {
    expect(
      await problems({ docsSearched: [{ path: "docs/retention.md", settles: true }] }),
    ).toEqual([
      "Decision 1: the entry of `docsSearched` for `docs/retention.md` says it settles the question and quotes nothing: a document settles it only by words you quote.",
    ]);
    expect(
      await problems({ docsSearched: [{ path: "docs/retention.md", settles: false }] }),
    ).toEqual([]);
  });

  test("all that is wrong with an entry is said at once", async () => {
    // A made-up quote with no settles: both, in one reply.
    expect(
      await problems({
        docsSearched: [{ path: "docs/retention.md", quote: "Evidence is kept for 30 days." }],
      }),
    ).toEqual([
      "Decision 1: `docs/retention.md` does not say what is quoted from it.",
      'Decision 1: the quote from `docs/retention.md` needs `"settles": false`, or the question goes.',
    ]);
    // A file that is no requirement document, said to settle it with no quote: both.
    expect(await problems({ docsSearched: [{ path: "src/a.ts", settles: true }] })).toEqual([
      "Decision 1: the entry of `docsSearched` for `src/a.ts` says it settles the question and quotes nothing: a document settles it only by words you quote.",
      "Decision 1: `src/a.ts` is no requirement document.",
    ]);
  });

  test("so is a list that is none, has too many or holds no objects", async () => {
    for (const raw of [undefined, {}, "x"])
      expect(await readDecisions(raw, limits)).toEqual({
        problems: ["`decisions` has to be a list."],
      });
    const many = await readDecisions(Array(6).fill(open), limits);
    expect(many).toEqual({ problems: ["`decisions` has more than 5 entries."] });
    expect(await readDecisions([open, null], limits)).toEqual({
      problems: ["Decision 2: it is no object."],
    });
  });

  test("what was asked before is not asked again", async () => {
    const asked = {
      ...limits,
      asked: [{ ...open, question: `  ${open.question.toUpperCase()} ` }],
    };
    expect(await problems({}, asked)).toEqual(["Decision 1: it was asked already."]);
    expect(await readDecisions([open, blocking], limits)).toEqual({
      problems: ["Decision 2: it was asked already."],
    });
    expect(askingTask(asked)).toContain("Go by: Yes, 90 days");
    expect(askingTask(limits)).not.toContain("asked already");
    expect(askingTask(limits)).toContain("`docs/**/*.md`");
  });
});

const event = (run_id: string | null, step: string, data: object | null, status = "done") =>
  ({ run_id, step, status, data, at: 0 }) as Event;

const openOne = open;

describe("what becomes of a question", () => {
  test("only what a step of that run ended with counts", () => {
    const events = [
      event(null, "plan", { decisions: [open] }),
      event("r0", "plan", { decisions: [open] }),
      event("r1", "plan", { decisions: [blocking] }, "started"),
      event("r1", "plan", { decisions: [open] }),
      event("r1", "verify", null),
      event("r1", "implement", { decisions: [blocking] }),
    ];
    expect(askedIn(events, "r1")).toEqual([open, blocking]);
  });

  test("one that is filed nowhere is named, once, and one that is filed is not", () => {
    // In its own words: one in the words of one that is filed was asked there.
    const open = { ...openOne, question: "Is it kept for a week?" };
    const stopped = [event("r1", "plan", { decisions: [open, blocking] })];
    // The blocking one of the last run blocked its job, and was filed then.
    expect(unfiled(stopped)).toEqual([open]);
    const url = "https://forge.example/pulls/1";
    const later = [event("r2", "implement", { decisions: [open] }), event("r2", "pr", { url })];
    // Asked again in a run with a pull request: filed there, so not named. The blocking one
    // of the run before the last is filed nowhere now, and is.
    expect(unfiled([...stopped, ...later])).toEqual([blocking]);
    // Asked in two runs that both ended first: named once.
    const twice = [...stopped, event("r3", "plan", { decisions: [open] })];
    expect(unfiled(twice)).toEqual([open, blocking]);
  });

  test("one filed nowhere is shown as any agent's words are: calling nobody, on one line", () => {
    const said = notFiledText([{ ...open, question: "Should @sam keep ENG-242\r as it is?" }]);
    expect(said).toContain("never filed as a ticket");
    expect(said).not.toContain("@sam");
    expect(said).not.toContain("ENG-242");
    expect(said).not.toContain("\r");
    expect(notFiledText([])).toBe("");
    // One named twice, in other spacing, is shown once.
    expect(
      notFiledText([open, { ...open, question: ` ${open.question.toUpperCase()} ` }]),
    ).toContain("a question that was");
    const two = notFiledText([open, { ...open, question: "Another?" }]);
    expect(two).toContain("questions that were never filed");
    expect(two).toContain("To answer them,");
  });

  test("one in other spacing or case than one that is filed counts as filed", () => {
    const filedOne = [
      event("r2", "implement", { decisions: [open] }),
      event("r2", "pr", { url: "https://f/1" }),
    ];
    const again = { ...open, question: `  ${open.question.toUpperCase()}  ` };
    expect(unfiled([event("r1", "plan", { decisions: [again] }), ...filedOne])).toEqual([]);
  });

  test("a blocking one gets a ticket, another only with the pull request built on it", () => {
    const stopped = [event("r1", "plan", { decisions: [open, blocking] })];
    expect(toFile(stopped, true)).toEqual([{ decision: blocking, url: null }]);
    const failed = [...stopped, event("r1", "pr", { error: "x" }, "failed")];
    expect(toFile(failed, true)).toEqual([{ decision: blocking, url: null }]);
    const url = "https://forge.example/pulls/1";
    const open2 = [event("r2", "implement", { decisions: [open] }), event("r2", "pr", { url })];
    // The first run was lost before it could stop over it.
    for (const isBlocked of [true, false])
      expect(toFile([...stopped, ...open2], isBlocked)).toEqual([{ decision: open, url }]);
    expect(toFile(stopped, false)).toEqual([]);
  });

  test("a run stops over a blocking one only", () => {
    expect(blockedBy([open])).toBeNull();
    expect(blockedBy([open, blocking])).toBe(
      `The work can't continue until someone decides:\n\n- ${open.question}`,
    );
  });

  test("its ticket holds all that a person needs to decide", () => {
    const body = decisionBody(open, "ENG-1", "https://forge.example/pulls/1");
    for (const part of [
      "came up while working on ENG-1.",
      "- Yes, 90 days\n- No, 30 days",
      '- `docs/retention.md`: "Evidence is kept for 90 days."',
      "- `docs/scans.md`: nothing about this question",
      "**Proposed answer (not yet decided):** Yes, 90 days",
      "https://forge.example/pulls/1",
      "stays open until you decide",
    ])
      expect(body).toContain(part);
    const stopped = decisionBody(blocking, "ENG-1", null);
    expect(stopped).toContain("**Work on ENG-1 is paused**");
    expect(stopped).not.toContain("Proposed");
  });

  test("a pull request names each reading as proposed", () => {
    expect(proposedText([])).toBe("");
    expect(proposedText([blocking])).toBe("");
    const text = proposedText([open, blocking]);
    expect(text).toContain("## Proposed answers, not yet decided");
    expect(text).toContain(`- ${open.question} **Proposed:** Yes, 90 days\n`);
  });

  test("an agent's words call nobody, close nothing and show no secret", () => {
    const secret = keepSecret("the-key-of-this-test-123");
    const d: Decision = {
      ...open,
      question: `Closes ENG-7? @alice <img> ${secret}`,
      proposedReading: `Closes ENG-7 @alice ${secret}`,
    };
    const filed = { key: "ENG-9", url: "https://linear.example/ENG-9", closed: false };
    for (const text of [
      decisionBody(d, "ENG-1", null),
      proposedText([d]),
      proposedComment(d, filed),
      blockedBy([{ ...d, blocking: true }]) ?? "",
    ]) {
      for (const bad of ["ENG-7", "@alice", "<img", secret]) expect(text).not.toContain(bad);
      expect(text).toContain("Closes ENG-");
    }
  });
});

test("the config names the documents and who decides", async () => {
  const file = new URL("../../../../config/targets/example.yaml", import.meta.url);
  const { docs, decider } = parseDecisionsConfig(Bun.YAML.parse(await Bun.file(file).text()));
  const is = (path: string) => docs.some((g) => new Bun.Glob(g).match(path));
  expect(is("docs/architecture/decisions/adr-003-storage.md")).toBe(true);
  expect(is("AGENTS.md")).toBe(true);
  expect(is("apps/api/AGENTS.md")).toBe(true);
  expect(is("apps/api/src/app.ts")).toBe(false);
  for (const bad of [undefined, [], "docs", [""], ["/etc/*"], ["!docs/*"]])
    expect(() => parseDecisionsConfig({ decisions: { docs: bad, decider } })).toThrow(
      "decisions.docs",
    );
  for (const bad of [undefined, "", "the operator", `${decider}x`])
    expect(() => parseDecisionsConfig({ decisions: { docs, decider: bad } })).toThrow(
      "decisions.decider",
    );
  expect(() => parseDecisionsConfig(null)).toThrow("decisions.docs");
});

test("a decider may be a Jira account, as well as a Linear user", () => {
  const docs = ["docs/**/*.md"];
  for (const decider of [
    "4f6d1c2e-8a3b-4c5d-9e7f-1a2b3c4d5e6f",
    "712020:0a1b2c3d-1111-4222-8333-444455556666",
    "5b10ac8d82e05b22cc7d4ef5",
  ])
    expect(parseDecisionsConfig({ decisions: { docs, decider } }).decider).toBe(decider);
  for (const decider of ["alice", "712020:", "x:y", "4f6d1c2e"])
    expect(() => parseDecisionsConfig({ decisions: { docs, decider } })).toThrow(
      "decisions.decider must be the id of a person in the tracker",
    );
});

test("the decider is a person of the tracker the factory uses, checked at the start", () => {
  const linear = "4f6d1c2e-8a3b-4c5d-9e7f-1a2b3c4d5e6f";
  const jira = "712020:0a1b2c3d-1111-4222-8333-444455556666";
  checkDecider(linear, "linear");
  checkDecider(jira, "jira");
  checkDecider("5b10ac8d82e05b22cc7d4ef5", "jira");
  expect(() => checkDecider(jira, "linear")).toThrow(
    "decisions.decider is a Jira account id, and the tracker is linear",
  );
  expect(() => checkDecider(linear, "jira")).toThrow(
    "decisions.decider is a Linear user id, and the tracker is jira",
  );
});
