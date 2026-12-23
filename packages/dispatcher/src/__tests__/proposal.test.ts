/** What an agent proposes for a ticket, how that is read, and what a person sees and takes of it. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { AgentAdapter } from "@agent-factory/adapters";
import type { Decision } from "../decisions";
import { parseTicketClasses, readTicket } from "../intake";
import type { Phase } from "../phases";
import {
  accepted,
  bodyOf,
  type ProposalLimits,
  type ProposedTicket,
  proposalComment,
  proposePhase,
  readProposal,
} from "../proposal";
import { NeedsPerson } from "../runner";
import { FakeGuest, WORKER } from "./fake-guest";
import { CLASSES, INVARIANTS, READY_TEXT } from "./fakes";

const DOC = "# Rules\n\nA finding names the article it rests on.\n";
const limits: ProposalLimits = {
  ...{ classes: CLASSES, invariants: INVARIANTS, filed: [] },
  decisions: {
    docs: ["docs/**/*.md"],
    textOf: async (path) => ({ "docs/rules.md": DOC })[path] ?? null,
    asked: [],
  },
};
/** What only a person can say, looked into first. */
const question = (over: object = {}): Decision => ({
  question: "Does the finding wait until the customer says the site is a platform?",
  options: ["Yes, it waits", "No, it is raised marked as not confirmed"],
  kind: "product",
  found: "The documents say a finding names its article, and nothing of when a platform is known.",
  docsSearched: [
    { path: "docs/rules.md", quote: "A finding names the article it rests on.", settles: false },
  ],
  sources: [],
  blocking: true,
  ...over,
});
const raw = (over: object = {}) => ({
  title: "Answer 400 for a bad id",
  text: "It is in `apps/api/a.ts`.",
  workspaces: ["apps/api"],
  acceptance: ['a bad id is answered with 400, and "id" is named: always', "# is no comment"],
  invariants: ["tenancy.tenant-scope"],
  out_of_bounds: ["the route's other answers"],
  unlock_paths: [],
  after: [],
  ...over,
});
type Read = Awaited<ReturnType<typeof readProposal>>;
const read = (tickets: unknown[], why = "", over: object = {}) =>
  readProposal(
    JSON.stringify({ tickets, questions: [], elsewhere: [], why_not: why, ...over }),
    limits,
  );
const ticketsOf = (r: Read): ProposedTicket[] => {
  if (!("value" in r) || !("tickets" in r.value)) throw new Error(JSON.stringify(r));
  return r.value.tickets;
};
const one = async (over: object = {}) =>
  (await ticketsOf(await read([raw(over)])))[0] as ProposedTicket;
const problemsOf = async (r: Promise<Read>) => {
  const got = await r;
  return "problems" in got ? got.problems.join("\n") : "";
};

describe("a proposal", () => {
  test("is read into what the intake gate makes of it", async () => {
    expect(await one()).toEqual({
      title: "Answer 400 for a bad id",
      text: "It is in `apps/api/a.ts`.",
      spec: {
        ticketClass: "backend",
        workspaces: ["apps/api"],
        acceptance: ['a bad id is answered with 400, and "id" is named: always', "# is no comment"],
        invariants: ["tenancy.tenant-scope"],
        outOfBounds: ["the route's other answers"],
        unlockPaths: [],
      },
      after: [],
      whole: true,
    });
  });

  test("is whole as one ticket, whatever waits for a person: nothing is filed for it", async () => {
    const wholeOf = async (r: Promise<Read>) => ticketsOf(await r).map((t) => t.whole);
    expect(await wholeOf(read([raw()]))).toEqual([true]);
    expect(await wholeOf(read([raw(), raw()]))).toEqual([false, false]);
    const over = { questions: [question()], elsewhere: [" The deck, in business-docs. "] };
    const r = await read([raw()], "", over);
    expect(ticketsOf(r).map((t) => t.whole)).toEqual([true]);
    expect(r).toMatchObject({
      value: { questions: [question()], elsewhere: ["The deck, in business-docs."] },
    });
  });

  test("says the same as a ticket, whatever is in its words", async () => {
    const t = await one({ text: "" });
    expect(bodyOf(t)).toStartWith("```agent\n");
    expect(readTicket(bodyOf(t), CLASSES, INVARIANTS)).toEqual({ spec: t.spec });
  });

  test("may be several tickets, each after some of those before it", async () => {
    const all = ticketsOf(await read([raw(), raw({ after: [1] }), raw({ after: [2, 1, 2] })]));
    expect(all.map((t) => t.after)).toEqual([[], [1], [1, 2]]);
  });

  test("may be that nothing of it is work for an agent", async () => {
    expect(await read([], " It is a sales call. ")).toEqual({
      value: { why: "It is a sales call." },
    });
  });

  test("may be only questions, when nothing can be done before they are answered", async () => {
    const r = await read([], "", { questions: [question()] });
    expect(r).toEqual({ value: { tickets: [], questions: [question()], elsewhere: [] } });
  });

  test.each<[string, unknown[], string, string]>([
    ["no ticket and no reason", [], "", "does not say why"],
    ["both", [raw()], "because", "and a `why_not`: leave that empty"],
    ["too many", Array(11).fill(raw()), "", "more than 10 tickets"],
    ["no object", ["x"], "", "Ticket 1: is no JSON object."],
    ["a key that no ticket has", [raw({ labels: [] })], "", "`labels`"],
    ["no title", [raw({ title: " " })], "", "`title` has to be a text on one line"],
    ["a title on two lines", [raw({ title: "a\nb" })], "", "on one line"],
    ["no text", [raw({ text: 3 })], "", "`text` has to be a text"],
    ["no workspace", [raw({ workspaces: null })], "", "`workspaces` has to be a list of texts"],
    ["an empty criterion", [raw({ acceptance: [" "] })], "", "`acceptance` has to be a list"],
    ["itself before it", [raw({ after: [1] })], "", "Ticket 1: `after` has to list"],
    ["a later one before it", [raw(), raw({ after: [3] }), raw()], "", "Ticket 2: `after`"],
    ["too much to show", [raw({ acceptance: Array(9).fill("x") })], "", "more than 8 lines"],
    ["what the intake gate refuses", [raw({ workspaces: ["apps/web"] })], "", "Ticket 1: "],
    ["a rule that is none", [raw({ invariants: ["no.such"] })], "", "no.such"],
  ])("with %s is not taken", async (_, tickets, why, says) => {
    expect(await problemsOf(read(tickets, why))).toContain(says);
  });

  // A question comes with its research, or it is sent back to the agent.
  test.each<[string, object, string]>([
    ["no kind", { kind: "maybe" }, "Question 1: `kind` has to be law or product"],
    ["nothing found", { found: " " }, "Question 1: `found` has to say"],
    ["no documents", { docsSearched: [] }, "has to list the documents you searched"],
    [
      "a made-up quote",
      {
        docsSearched: [
          { path: "docs/rules.md", quote: "A finding waits for the customer.", settles: false },
        ],
      },
      "`docs/rules.md` does not say what is quoted from it",
    ],
    ["a law not read on the web", { kind: "law", sources: [] }, "read that on the web first"],
    [
      "a source that is no web page",
      { kind: "law", sources: [{ url: "file:///etc/passwd", quote: "x" }] },
      "an https `url`",
    ],
    [
      "a source on the home network",
      { kind: "law", sources: [{ url: "https://10.20.0.101/law", quote: "x" }] },
      "an https `url`",
    ],
    [
      "a source without its words",
      { kind: "law", sources: [{ url: "https://eur-lex.europa.eu/eli/reg/2022/2065/oj" }] },
      "a `quote` of at most",
    ],
    ["no list of sources", { sources: undefined }, "`sources` has to be a list"],
    // A source that answers the law is no question either.
    [
      "a law its source answers",
      {
        kind: "law",
        sources: [
          {
            url: "https://eur-lex.europa.eu/eli/reg/2022/2065/oj",
            quote: "Ads shall not use profiling.",
            settles: true,
          },
        ],
      },
      "https://eur-lex.europa.eu/eli/reg/2022/2065/oj answers it, in its own words: that is no question. Make the work follow those words",
    ],
    [
      "a source that does not say whether it settles it",
      {
        kind: "law",
        sources: [
          {
            url: "https://eur-lex.europa.eu/eli/reg/2022/2065/oj",
            quote: "Ads shall not use profiling.",
          },
        ],
      },
      'needs `"settles": false`, or the question goes',
    ],
  ])("with a question of %s is not taken", async (_, over, says) => {
    expect(await problemsOf(read([raw()], "", { questions: [question(over)] }))).toContain(says);
  });

  test("with a question about the law that names what it read is taken", async () => {
    const law = question({
      kind: "law",
      sources: [
        {
          url: "https://eur-lex.europa.eu/eli/reg/2022/2065/oj",
          quote:
            "Providers of online platform shall not present advertisements on their interface based on profiling",
          settles: false,
        },
      ],
    });
    const r = await read([raw()], "", { questions: [law] });
    expect(r).toMatchObject({ value: { questions: [law] } });
  });

  test("that is no such JSON is not taken", async () => {
    for (const [text, says] of [
      ["{", "It is not JSON"],
      ["[]", "It is not a JSON object"],
      ['{"why_not":""}', "`tickets` has to be a list"],
      ['{"tickets":[],"questions":[],"elsewhere":[],"why_not":"x","more":1}', "`more`"],
      ['{"tickets":[],"questions":[],"elsewhere":[]}', "`why_not` has to be a text"],
      ['{"tickets":[],"questions":[],"why_not":"x"}', "`elsewhere` has to be a list of texts"],
      ['{"tickets":[],"elsewhere":[],"why_not":"x"}', "`questions` has to be a list"],
      ['{"tickets":[],"questions":[],"elsewhere":["a"],"why_not":"x"}', "so `elsewhere` has to be"],
    ] as const)
      expect(await problemsOf(readProposal(text, limits))).toContain(says);
  });
});

describe("the agent that proposes", () => {
  const adapter: AgentAdapter = {
    id: "codex",
    command: () => ({ argv: ["agent"], env: {} }),
    read: () => ({ status: "ok" }),
  };
  const phase = (g: FakeGuest): Phase => ({
    ...{ pve: g.client, worker: WORKER, adapter, call: { model: "m" } },
    ...{ minutes: 10, signal: new AbortController().signal, called: () => {} },
  });

  test("is told where agents work, and is asked again for what was wrong", async () => {
    const g = new FakeGuest((call, files) => {
      const tickets = [raw(call.unit === "af-propose-1" ? { workspaces: ["apps/web"] } : {})];
      files["/home/worker/proposal.json"] = JSON.stringify({
        ...{ tickets, questions: [], elsewhere: [], why_not: "" },
      });
      return { out: "" };
    });
    const closed = { ...(CLASSES[0] as (typeof CLASSES)[0]), name: "web", enabled: false };
    const p = await proposePhase(phase(g), {
      ...limits,
      classes: [
        ...CLASSES,
        { ...closed, workspaces: ["apps/shut"] },
        {
          ...{ ...closed, name: "wide", enabled: true, atOnce: 2, beside: [] },
          ...{ workspaces: ["apps/api", "apps/x"], excludedAreas: [], excludedPaths: [] },
        },
      ],
    });
    expect(p).toEqual({ tickets: [await one()], questions: [], elsewhere: [] });
    const [first, second] = g.started.map((s) => s.task);
    expect(first).toContain("`apps/api`, one at a time, and there not on billing, `**/billing/**`");
    expect(first).toContain(
      "`apps/api`, `apps/x`, at most 2 of them in one ticket, and there on everything\n",
    );
    expect(first).not.toContain("apps/shut");
    expect(first).not.toContain("of list 1");
    expect(second).toContain("- Ticket 1: ");
    // Told to look first, and to build by what the documents or the law settle.
    expect(first).toContain("search the requirement documents (`docs/**/*.md`)");
    expect(first).toContain("read it on the web as well");
    expect(first).toContain("What the documents or the sources answer is no question");
    expect(first).toContain("Never split work only because part of the ticket waits for a person");
  });

  test("is told what is filed below the ticket already, so as not to file it again", async () => {
    let task = "";
    const g = new FakeGuest((call, files) => {
      task = call.task ?? task;
      files["/home/worker/proposal.json"] = JSON.stringify({
        ...{ tickets: [raw()], questions: [], elsewhere: [], why_not: "" },
      });
      return { out: "" };
    });
    await proposePhase(phase(g), {
      ...limits,
      filed: [{ key: "ENG-307", title: "Count only ads" }],
    });
    expect(g.started[0]?.task).toContain("- ENG-307: Count only ads");
    expect(g.started[0]?.task).toContain("not yours to propose again");
  });

  test("gets two tries, and then a person has to say it", async () => {
    const g = new FakeGuest(() => ({ out: "" }));
    await expect(proposePhase(phase(g), limits)).rejects.toThrow(NeedsPerson);
    expect(g.started.map((s) => s.unit)).toEqual(["af-propose-1", "af-propose-2"]);
  });
});

describe("what a person sees", () => {
  const COMMIT = "0123456789abcdef";

  const none = { questions: [], elsewhere: [] };

  test("of one ticket: all that goes into it, and how to stop the work", async () => {
    const said = proposalComment({ tickets: [await one()], ...none }, COMMIT);
    for (const part of [
      "`0123456789`",
      bodyOf(await one()),
      "an agent will start",
      "close the ticket to stop the work",
    ])
      expect(said).toContain(part);
    expect(said).not.toContain("DECISION");
  });

  test("of one with questions: it goes into this ticket, and the questions to one DECISION ticket", async () => {
    const over = { questions: [question()], elsewhere: ["The deck, in business-docs."] };
    const said = proposalComment({ tickets: [await one()], ...over }, COMMIT);
    expect(said).toContain("which are now added to the ticket");
    expect(said).not.toContain("below this one");
    expect(said).toContain(
      `asked in one DECISION ticket linked here:\n\n- ${question().question}\n`,
    );
    expect(said).toContain("this ticket stays open, even after a merge");
    expect(said).toContain(
      "### Outside this repo\n\nNo tickets were filed for these:\n\n- The deck, in business-docs.",
    );
  });

  test("of only questions: nothing is done before they are answered", () => {
    const said = proposalComment({ tickets: [], questions: [question()], elsewhere: [] }, COMMIT);
    expect(said).toContain(
      "No part of this ticket can start until a person answers the questions below.",
    );
    expect(said).toContain(question().question);
  });

  test("of several: each with its title and what it comes after", async () => {
    const tickets = ticketsOf(await read([raw(), raw({ title: "Then this", after: [1] })]));
    const said = proposalComment({ tickets, ...none }, COMMIT);
    expect(said).toContain(
      "This ticket needs more than one pull request, so it's been split into 2 smaller tickets",
    );
    expect(said).toContain("This ticket tracks them and is done when they are.");
    expect(said).not.toContain("DECISION");
    expect(said).toContain(
      `### 2. Then this\n\nStarts after 1.\n\n${bodyOf(tickets[1] as ProposedTicket)}`,
    );
    expect(said).not.toContain("### 1. Answer 400 for a bad id\n\nAfter");
  });

  test("of none: why nothing of it is work for an agent", () => {
    const said = proposalComment({ why: "It is a sales call." }, COMMIT);
    expect(said).toContain("It is a sales call.");
    expect(said).toContain("found nothing more for an agent to do");
    // The agent's long reasons are folded away under one plain line.
    expect(said).toContain(">>> Why there is no agent work\n\nIt is a sales call.\n\n>>>");
  });
});

describe("what a ticket says once its proposal is taken", () => {
  beforeAll(async () => {
    ONE = await one();
  });
  let ONE: ProposedTicket;
  const take = (was: string) => {
    const r = accepted(was, ONE, limits);
    if ("gaps" in r) throw new Error(r.gaps.join());
    expect(readTicket(r.text, CLASSES, INVARIANTS)).toHaveProperty("spec");
    return r.text;
  };

  test("is what it said, and then what was proposed", () => {
    expect(take("It is slow.\n")).toBe(`It is slow.\n\n${bodyOf(ONE)}`);
    expect(take("")).toContain(bodyOf(ONE));
  });

  test("is what a person has written, when that lacks nothing by now", () => {
    expect(take(READY_TEXT)).toBe(READY_TEXT);
  });

  test("keeps what it had of the fields as words that are not read", () => {
    const was = "```agent\nworkspace: apps/web\n```";
    const now = take(was);
    expect(now).toStartWith(bodyOf(ONE));
    expect(now).toContain("## What the ticket said before");
    expect(now).toContain("workspace: apps/web");
    // Taken once more, as after a crash, it is the same.
    expect(take(now)).toBe(now);
  });

  test("is nothing when the proposal does not fit the classes any more", () => {
    const classes = parseTicketClasses([
      {
        ...{ name: "web", enabled: true, workspaces: ["apps/web"] },
        ...{ excluded_areas: [], excluded_paths: [] },
      },
    ]);
    expect(accepted("", ONE, { ...limits, classes })).toHaveProperty("gaps");
  });
});
