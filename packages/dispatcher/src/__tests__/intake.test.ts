import { describe, expect, test } from "bun:test";
import {
  gapsComment,
  parseTicketClasses,
  readInvariants,
  readTicket,
  splitComment,
  ticketTemplate,
  unclassed,
  withWorkspaces,
} from "../intake";

const CLASS = {
  name: "small-fix",
  enabled: true,
  workspaces: ["apps/api", "packages/shared"],
  excluded_areas: ["tenancy"],
  excluded_paths: ["**/*billing*"],
};
const classes = parseTicketClasses([
  CLASS,
  {
    ...CLASS,
    name: "screens",
    enabled: false,
    workspaces: ["apps/web"],
    excluded_areas: ["none-has"],
  },
]);
const invariants = new Set(["queue.job-once", "tenancy.tenant-scope"]);
const read = (description: string) => readTicket(description, classes, invariants);

const block = (over: Record<string, string | undefined> = {}) => {
  const fields: Record<string, string | undefined> = {
    workspace: "apps/api",
    acceptance: '["GET /health answers 503 when the queue is down"]',
    invariants: "[queue.job-once]",
    out_of_bounds: "[apps/api/src/auth, the export job]",
    ...over,
  };
  const lines = Object.entries(fields).flatMap(([k, v]) => (v === undefined ? [] : `${k}: ${v}`));
  return `It answers 200 today.\n\n\`\`\`agent\n${lines.join("\n")}\n\`\`\`\n\nThanks.`;
};
/** The same under headings, with every field but the optional one. */
const headed = (over: Record<string, string> = {}) =>
  Object.entries({
    Workspace: "apps/api",
    Acceptance: "- It works",
    Invariants: "none",
    "Out of bounds": "none",
    ...over,
  })
    .map(([k, v]) => `## ${k}\n\n${v}`)
    .join("\n\n");
const spec = {
  ticketClass: "small-fix",
  workspaces: ["apps/api"],
  acceptance: ["GET /health answers 503 when the queue is down"],
  invariants: ["queue.job-once"],
  outOfBounds: ["apps/api/src/auth", "the export job"],
  unlockPaths: [],
};
/** The only gap a description has. */
const gap = (description: string): string => {
  const got = read(description);
  if (!("gaps" in got)) throw new Error("it was accepted");
  expect(got.gaps).toHaveLength(1);
  return got.gaps[0] as string;
};

describe("a ticket that says everything", () => {
  test("in an agent block", () => {
    expect(read(block())).toEqual({ spec });
    expect(read(block().replaceAll("\n", "\r\n"))).toEqual({ spec });
  });

  // As Linear gave it back on 2026-12-12, in a collapsible section.
  test("under headings, with whatever marks the editor put on them", () => {
    const description = `It answers 200 today.

>>> Details

## Workspace

\`apps/api/\`

## Acceptance criteria

- [ ] GET /health answers 503 when the queue is down
* The answer names \`queue\`

### Invariants

* queue.job-once

## Out of bounds

1. [scripts/setup.sh](http://scripts/setup.sh)

## Unlock paths

* \`./apps/api/src/$id.ts\`

>>>

## Notes

Not a field.`;
    expect(read(description)).toEqual({
      spec: {
        ...spec,
        acceptance: [...spec.acceptance, "The answer names `queue`"],
        outOfBounds: ["scripts/setup.sh"],
        unlockPaths: ["apps/api/src/$id.ts"],
      },
    });
  });

  test("with none where there is none", () => {
    const got = read(block({ invariants: "none", out_of_bounds: "None.", unlock_paths: "n/a" }));
    expect(got).toEqual({ spec: { ...spec, invariants: [], outOfBounds: [] } });
  });

  test("and a heading inside another code block is not one of its own", () => {
    const quoted = "```md\n```agent\n## Workspace\n\napps/web\n```\n";
    expect(read(`${quoted}\n${headed()}`)).toMatchObject({ spec: { workspaces: ["apps/api"] } });
  });
});

describe("a gap is named when", () => {
  test("a field is missing or empty", () => {
    for (const field of ["workspace", "acceptance", "invariants", "out_of_bounds"])
      for (const value of [undefined, "", "[]"])
        expect(gap(block({ [field]: value }))).toStartWith(`\`${field}\` is missing`);
  });

  test("the acceptance criteria are not written yet", () => {
    for (const value of ["none", '"It is done when:"', '"<!-- say how -->"'])
      expect(gap(block({ acceptance: value }))).toStartWith("`acceptance` is missing");
    for (const value of [
      "TBD, ask a reviewer",
      "todo",
      '"???"',
      '"-"',
      '"[ ]"',
      "~~503~~",
      "To be decided",
    ])
      for (const field of ["acceptance", "out_of_bounds", "unlock_paths"])
        expect(gap(block({ [field]: value }))).toStartWith(`\`${field}\` has an item that says`);
    expect(gap(block({ acceptance: "[it works, TBD]" }))).toContain("(TBD)");
    expect(read(block({ acceptance: "Todo items are sorted" }))).toHaveProperty("spec");
  });

  describe("the folders that no class has", () => {
    const paths = [
      ...["apps/api/src/a.ts", "apps/web/src/b.tsx", "apps/cli/main.ts", "packages/shared/x.ts"],
      ...["docs/a.md", "e2e/a.test.ts", ".githooks/pre-push", "README.md", "package.json"],
    ];
    const some = parseTicketClasses([
      CLASS,
      { ...CLASS, name: "screens", enabled: false, workspaces: ["apps/web"] },
      { ...CLASS, name: "words", enabled: false, workspaces: ["docs", "e2e"] },
    ]);

    test("are each app and package, and each folder at the top, that none has, closed ones counted", () => {
      expect(unclassed(paths, some, [])).toEqual(["apps/cli", ".githooks"]);
    });

    test("are not a file that lies in apps or packages itself", () => {
      const docs = parseTicketClasses([{ ...CLASS, workspaces: ["docs"] }]);
      expect(unclassed(["packages/README.md", "apps/x.json", "docs/a.md"], docs, [])).toEqual([]);
    });

    test("leave out those that the target says why no class has", () => {
      expect(unclassed(paths, some, [".githooks", "apps/cli"])).toEqual([]);
    });
  });

  describe("a spec as it was kept", () => {
    test("with one workspace is read as a list of it, and one with a list as it is", () => {
      expect(withWorkspaces({ workspace: "apps/api", acceptance: ["a"] })).toEqual({
        workspaces: ["apps/api"],
        acceptance: ["a"],
      });
      expect(withWorkspaces({ workspaces: ["a/x", "a/y"] })).toEqual({
        workspaces: ["a/x", "a/y"],
      });
    });

    test("with no workspace is refused, and never read as one that may change nothing", () => {
      for (const bad of [{}, { workspaces: [] }, { workspace: "" }, { workspaces: ["a", 1] }])
        expect(() => withWorkspaces(bad)).toThrow("names no workspace");
    });
  });

  describe("a workspace that more than one class has", () => {
    const both = parseTicketClasses([
      CLASS,
      {
        ...CLASS,
        name: "whole",
        workspaces: ["apps/api", "apps/web", "packages/shared"],
        workspaces_at_once: 3,
      },
    ]);
    const readBoth = (d: string) => readTicket(d, both, invariants);

    test("is the smallest class's that has all the ticket names", () => {
      expect(readBoth(block())).toMatchObject({ spec: { ticketClass: "small-fix" } });
      expect(readBoth(block({ workspace: "[apps/api, apps/web]" }))).toMatchObject({
        spec: { ticketClass: "whole", workspaces: ["apps/api", "apps/web"] },
      });
      expect(readBoth(block({ workspace: "apps/web" }))).toMatchObject({
        spec: { ticketClass: "whole" },
      });
    });
  });

  describe("several workspaces", () => {
    const wide = parseTicketClasses([
      { ...CLASS, workspaces_at_once: 2 },
      { ...CLASS, name: "screens", workspaces: ["apps/web"] },
    ]);
    const readWide = (d: string) => readTicket(d, wide, invariants);

    test("are taken when the class takes them together, in the order named", () => {
      const got = readWide(block({ workspace: "[packages/shared, apps/api]" }));
      expect(got).toMatchObject({
        spec: { ticketClass: "small-fix", workspaces: ["packages/shared", "apps/api"] },
      });
    });

    test("are refused past what the class takes, across classes, or twice", () => {
      const three = parseTicketClasses([
        { ...CLASS, workspaces: ["a/x", "a/y", "a/z"], workspaces_at_once: 2 },
      ]);
      expect(readTicket(block({ workspace: "[a/x, a/y, a/z]" }), three, invariants)).toEqual({
        gaps: [
          "`workspace`: small-fix tickets cover at most 2 workspaces at a time, and this one names 3, so split it.",
        ],
      });
      expect(readWide(block({ workspace: "[apps/api, apps/web]" }))).toEqual({
        gaps: [
          "`workspace`: no single kind of ticket covers `apps/api` and `apps/web` together, so split this ticket into one per kind.",
        ],
      });
      expect(readWide(block({ workspace: "[apps/api, apps/api]" }))).toEqual({
        gaps: ["`workspace`: `apps/api` is named twice."],
      });
    });

    test("are refused when each shares a class with the first, and no one class has them all", () => {
      const pairs = parseTicketClasses([
        { ...CLASS, name: "low", workspaces: ["a/x", "a/y"], workspaces_at_once: 2 },
        { ...CLASS, name: "high", workspaces: ["a/x", "a/z", "a/w"], workspaces_at_once: 2 },
      ]);
      expect(readTicket(block({ workspace: "[a/x, a/y, a/z]" }), pairs, invariants)).toEqual({
        gaps: [
          "`workspace`: no single kind of ticket covers `a/x`, `a/y` and `a/z` together, so split this ticket into one per kind.",
        ],
      });
    });

    test("let unlock_paths be in any of them", () => {
      const d = block({
        workspace: "[apps/api, packages/shared]",
        unlock_paths: "[packages/shared/x.ts]",
      });
      expect(readWide(d)).toMatchObject({ spec: { unlockPaths: ["packages/shared/x.ts"] } });
    });

    test("a class takes no more at once than it has, and a whole number", () => {
      for (const n of [0, 3, 1.5, "2"])
        expect(() => parseTicketClasses([{ ...CLASS, workspaces_at_once: n }])).toThrow(
          "ticket_classes[0].workspaces_at_once",
        );
    });
  });

  test("it says it has no workspace", () => {
    expect(gap(block({ workspace: "none" }))).toStartWith("`workspace` is missing");
  });

  test("it names two workspaces, or one that no enabled class has", () => {
    expect(gap(block({ workspace: "[apps/api, packages/shared]" }))).toBe(
      "`workspace`: small-fix tickets cover one workspace at a time, and this one names 2, so split it.",
    );
    for (const w of ["apps/web", "apps/nope"])
      expect(gap(block({ workspace: w }))).toBe(
        `\`workspace\`: agents do not work in \`${w}\` yet, only in: \`apps/api\`, \`packages/shared\`.`,
      );
    expect(gap(block({ workspace: "The workspace is apps/api" }))).toContain("only the name");
  });

  test("it touches an invariant the repo does not have, or one its class may not", () => {
    expect(gap(block({ invariants: "[queue.job-twice]" }))).toContain(
      "`queue.job-twice` is not in",
    );
    expect(gap(block({ invariants: "[tenancy.tenant-scope]" }))).toContain("tenancy code yet");
    expect(gap(block({ invariants: "queue.job-once and more" }))).toContain("only the ids");
    const got = read(block({ workspace: "apps/web", invariants: "tenancy.tenant-scope" }));
    expect("gaps" in got && got.gaps).toHaveLength(2);
  });

  test("it says none and something", () => {
    for (const [field, some] of [
      ["invariants", "queue.job-once"],
      ["out_of_bounds", "apps/web"],
      ["unlock_paths", "apps/api/a.ts"],
    ] as const)
      expect(gap(block({ [field]: `[none, ${some}]` }))).toBe(
        `\`${field}\` says both \`none\` and something else.`,
      );
  });

  test("a path to unlock cannot be unlocked", () => {
    for (const path of [
      "packages/db/**",
      "/etc/passwd",
      "../other",
      "a/../../b",
      "two words",
      "apps/api/",
      "a//b",
    ])
      expect(gap(block({ unlock_paths: `["${path}"]` }))).toContain(
        `\`${path}\` is not the path of one`,
      );
    expect(gap(block({ unlock_paths: "packages/shared/a.ts" }))).toContain("not in `apps/api`");
    expect(gap(block({ unlock_paths: "apps/api/src/billing.ts" }))).toContain(
      "do not change `apps/api/src/billing.ts` yet",
    );
    // What no ticket opens is said before an agent works on it, not refused at the end.
    for (const path of ["apps/api/.claude/settings.json", "apps/api/.githooks/pre-push"])
      expect(gap(block({ unlock_paths: path }))).toContain(
        `\`${path}\` is the agents' own setup or git's hooks, which no ticket opens`,
      );
  });

  test("the block cannot be read, or is not the only one", () => {
    expect(gap(block({ workspace: "[apps/api" }))).toContain("not valid YAML");
    expect(gap("```agent\njust words\n```")).toContain("has no fields");
    expect(gap(`${block()}\n${block()}`)).toContain("more than one `agent` block");
  });

  test("a field is misspelled, even one that may be left out", () => {
    expect(gap(block({ unlock_path: "[a.ts]" }))).toContain("`unlock_path`, which is not one");
  });

  test("YAML reads a line as something other than text", () => {
    expect(gap(block({ acceptance: "\n  - GET /health: answers 503" }))).toContain(
      "put quotes around it",
    );
    for (const [item, hidden] of [
      ["Answers 503 as in issue #12, never 500", "#12, never 500"],
      ["!never 500", "!never"],
      ["! never", "!"],
      ["&all requests answer 200", "&all"],
      ["*all", "*all"],
    ])
      expect(gap(block({ acceptance: `\n  - works\n  - ${item}` }))).toContain(
        `has \`${hidden}\`, which YAML does not read as text`,
      );
    expect(gap("```agent\n%never 500\n---\nworkspace: apps/api\n```")).toContain("`%never 500`");
    expect(read(block({ acceptance: "\n  - |\n    #12 !now\n  - 50% & more!" }))).toMatchObject({
      spec: { acceptance: ["#12 !now\n".trim(), "50% & more!"] },
    });
    expect(read(block({ acceptance: '["as in #12", 1.10, no]' }))).toMatchObject({
      spec: { acceptance: ["as in #12", "1.10", "no"] },
    });
  });

  test("the block gives a field twice", () => {
    expect(gap(block({ workspace: "packages/shared\nworkspace: apps/api" }))).toContain("unique");
    expect(gap(block({ Invariants: "none" }))).toContain("has `invariants` twice");
  });

  test("there is a block and a field outside it", () => {
    for (const also of ["## Out of bounds\n\n- apps/web", "## Out of scope\n\n- apps/web"])
      expect(gap(`${block()}\n\n${also}`)).toContain("`out_of_bounds` outside it too");
  });

  test("a code block or comment has no end, so the rest is lost in it", () => {
    for (const open of [
      "```",
      "~~~~\n~~~",
      "<!-- note",
      "<script> loads before the page is ready.",
      "<pre>",
      "<?php",
      "<![CDATA[",
      "<!DOCTYPE html",
    ])
      expect(gap(`${headed()}\n\n## Notes\n\n${open}\n\n## Unlock paths\n\n- a.ts`)).toContain(
        "not closed",
      );
    expect(gap(block().replace("\n```\n", "\n"))).toContain("not closed");
    expect(gap(`${headed()}\n\n## Notes\n\n~~~\n`)).toContain("not closed");
    for (const closed of ["    indented code", "uses <script> tags", "<pre>\na\n</pre>"])
      expect(read(`${headed()}\n\n## Notes\n\n${closed}`)).toHaveProperty("spec");
  });

  test("a parser gives up on it", () => {
    expect(gap("> ".repeat(20_000))).toContain("cannot be read");
  });

  test("a plain ticket says nothing at all: every field, in one go", () => {
    const got = read("The health check lies.");
    if (!("gaps" in got)) throw new Error("it was accepted");
    expect(got.gaps.map((g) => g.split("`")[1])).toEqual([
      "workspace",
      "acceptance",
      "invariants",
      "out_of_bounds",
    ]);
  });
});

describe("under headings, nothing in a field is skipped", () => {
  const accepted = (over: Parameters<typeof headed>[0]) => {
    const got = read(headed(over));
    if (!("spec" in got)) throw new Error(got.gaps.join("\n"));
    return got.spec;
  };

  test("the fields as they are", () => {
    expect(accepted({})).toEqual({
      ...spec,
      invariants: [],
      outOfBounds: [],
      acceptance: ["It works"],
    });
  });

  test("a heading inside a field", () => {
    const out = "- apps/api/src/a\n\n### Also\n\n- packages/auth";
    expect(gap(headed({ "Out of bounds": out }))).toContain("has a heading inside it (`Also`)");
    expect(gap(headed({ Acceptance: "### When it fails\n\n- 503" }))).toContain("inside it");
  });

  test("a code block, a table, a quote or HTML", () => {
    for (const [part, name] of [
      ["```\npackages/auth\n```", "a code block"],
      ["- b\n\n  ```\n  packages/auth\n  ```", "a code block"],
      ["| a | b |\n| - | - |\n| c | d |", "a table"],
      ["> packages/auth", "a quote"],
      ["<b>\npackages/auth\n</b>", "HTML"],
    ])
      expect(gap(headed({ "Out of bounds": `- apps/web\n\n${part}` }))).toContain(`has ${name},`);
  });

  test("text after a rule or a closed section, but not a section of its own", () => {
    for (const end of ["---", ">>>"])
      expect(gap(headed({ "Out of bounds": `none\n\n${end}\n\n- packages/auth` }))).toContain(
        "text after the end of `out_of_bounds`",
      );
    const notes = "- a\n\n>>> Agent notes\n\n### More\n\nTitle\n===\n\nx\n\n---\n\n>>>";
    expect(accepted({ "Out of bounds": notes }).outOfBounds).toEqual(["a"]);
    expect(gap(headed({ "Out of bounds": `${notes}\n\n- packages/auth` }))).toContain(
      "text after the end of `out_of_bounds`",
    );
    for (const end of ["---", ">>>", "---\n\n>>>"])
      expect(gap(headed({ "Out of bounds": `- a\n\n${end}\n\n### Also` }))).toContain(
        "inside it (`Also`)",
      );
    const section = `>>> Details\n\n${headed()}\n\n>>>\n\n### Notes\n\nx`;
    expect(read(section)).toHaveProperty("spec");
    expect(read(section.replaceAll(">>>", "+++"))).toHaveProperty("spec");
  });

  test("a line that a rule right below it makes a heading", () => {
    for (const rule of ["---", "==="])
      expect(gap(headed({ Acceptance: `- a\n\nIt must never answer 500\n${rule}` }))).toContain(
        "a line right below `It must never answer 500`",
      );
    const under = headed().replace(/## (.*)/g, "$1\n---");
    expect(read(under)).toHaveProperty("spec");
  });

  test("text between two comments", () => {
    for (const out of [
      "- a\n\n<!-- c --> never b <!-- d -->",
      "- a\n- <!-- c --> never b <!-- d -->",
    ])
      expect(gap(headed({ "Out of bounds": out }))).toContain("has HTML,");
    const both = "- a\n\n<!-- c --> <!-- d -->";
    expect(accepted({ "Out of bounds": both }).outOfBounds).toEqual(["a"]);
  });

  test("a heading or label that is nearly a field", () => {
    for (const [heading, field] of [
      ["Unlock path", "unlock_paths"],
      ["Out of scope", "out_of_bounds"],
      ["Workspace: apps/web", "workspace"],
      ["~~Unlock paths~~", "unlock_paths"],
    ])
      expect(gap(`${headed()}\n\n## ${heading}\n\n- a.ts`)).toContain(
        `\`${field}\`, call it just that`,
      );
    for (const label of [
      "**Unlock paths**",
      "Unlock paths: a.ts",
      "**Unlock path:** a.ts",
      "- Unlock paths: a.ts",
      "> ## Unlock paths\n> - a.ts",
      "| a | b |\n| - | - |\n| Unlock paths | a.ts |",
      "<summary>unlock_paths</summary>",
    ])
      expect(gap(`${label}\n\n${headed()}`)).toContain("is not a heading: write `## unlock_paths`");
    for (const other of [
      "# Out of memory",
      "# Accept header",
      "# Unlock the account",
      "Workspace members: x",
    ])
      expect(read(`${other}\n\n${headed()}`)).toHaveProperty("spec");
    expect(gap(headed({ Acceptance: "It works\n\nUnlock paths: a.ts" }))).toContain(
      "is not a heading: write `## unlock_paths`",
    );
    const escaped = accepted({ "out\\_of\\_bounds": "a", "Out of bounds": "b" });
    expect(escaped.outOfBounds).toEqual(["b", "a"]);
    expect(read(`\`\`\`agent-log\nx\n\`\`\`\n\n${headed()}`)).toHaveProperty("spec");
  });

  test("a very long line does not hold the dispatcher up", () => {
    const from = performance.now();
    expect(read(`${headed()}\n\n## Notes\n\na${"1".repeat(100_000)}b`)).toHaveProperty("spec");
    expect(read(`${headed()}\n\n## a${"1".repeat(100_000)}b`)).toHaveProperty("spec");
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  test("a checklist with empty lines, and text on both sides of a nested list", () => {
    const todo = "- [ ] a\n\n- [x] when down:\n  - 503\n\n  but not in dev";
    expect(accepted({ Acceptance: todo }).acceptance).toEqual([
      "a",
      "when down:",
      "503",
      "but not in dev",
    ]);
    const later = "- [ ] a\n\n- [ ] TBD, ask a reviewer";
    expect(gap(headed({ Acceptance: later }))).toContain("says nothing yet");
  });

  test("a comment beside a marked value, and a link that says more", () => {
    expect(accepted({ Workspace: "`apps/api` <!-- one of them -->" }).workspaces).toEqual([
      "apps/api",
    ]);
    expect(accepted({ "Out of bounds": "**none** <!-- or a list -->" }).outOfBounds).toEqual([]);
    const titled = '[a/b.sh](http://a/b.sh "and c")';
    expect(accepted({ "Out of bounds": titled }).outOfBounds).toEqual([titled]);
  });

  test("an item that says nothing yet", () => {
    for (const item of [
      "[TBD]",
      "(todo)",
      "_TBD_ by a reviewer",
      "**TBD**: x",
      "TODO write this",
      "~old~",
      "~~old~~",
      "![shot](https://x.example/a.png)",
    ])
      expect(gap(headed({ Acceptance: `- a\n- ${item}` }))).toContain("says nothing yet");
    const kept = ["~~a~~ keep ~~b~~", "Todo items are sorted", "todo-lists stay"];
    expect(accepted({ Acceptance: kept.map((k) => `- ${k}`).join("\n") }).acceptance).toEqual(kept);
  });

  test("what is read: bold headings, titles of sections, repeats, wrapped and nested items", () => {
    const description = `## **Workspace:**

**apps/api**

## Acceptance

- [ ]
-
- it answers 503 when
  the queue is down
  - and says so
<!-- how to tell -->

>>> Out of bounds

- [the module](https://git.example/src/packages/auth)
- \`a\` and \`b\`

>>>

## Invariants

none

## Acceptance

Nothing else changes`;
    const got = read(description);
    expect(got).toEqual({ gaps: [expect.stringContaining("says nothing yet ([ ])")] });
    expect(read(description.replace("- [ ]\n", ""))).toMatchObject({
      spec: {
        workspaces: ["apps/api"],
        acceptance: [
          "it answers 503 when the queue is down",
          "and says so",
          "Nothing else changes",
        ],
        outOfBounds: ["[the module](https://git.example/src/packages/auth)", "`a` and `b`"],
      },
    });
  });

  test("a comment hides what is in it", () => {
    expect(read(`<!--\n${block()}\n-->\n\n${headed()}`)).toMatchObject({
      spec: { acceptance: ["It works"] },
    });
  });
});

test("an excluded area that no invariant is in stops the gate", () => {
  const typo = parseTicketClasses([{ ...CLASS, excluded_areas: ["tenency"] }]);
  expect(() => readTicket(block(), typo, invariants)).toThrow("small-fix excludes tenency");
});

test("with no class open, a ticket is told so", () => {
  const got = readTicket(block({ invariants: "none" }), classes.slice(1), invariants);
  expect(got).toEqual({ gaps: [expect.stringContaining("none at the moment")] });
});

test("the comment lists every gap, and its own example is a ticket that is accepted", () => {
  const comment = gapsComment(["`a` is missing.", "`b` is missing."], false);
  expect(comment).toContain("\n- `a` is missing.\n- `b` is missing.\n");
  expect(comment).toContain("`agent:ready`");
  expect(read(comment)).toHaveProperty("spec");
});

test("the comment asks for nothing when the factory works it out, and says each missing field plainly", () => {
  const { gaps } = read("Make it better") as { gaps: string[] };
  const comment = gapsComment(gaps, true);
  expect(comment).toStartWith("There's nothing you need to do.");
  expect(comment).toContain(
    "doesn't say yet: which part of the repo it changes; how to tell when it's done; which of the repo's rules it touches; what it should leave alone.\n",
  );
  // Nobody is to fill the fields in, so neither they nor the workspaces to choose from are named.
  expect(comment).not.toContain("`");
  expect(comment).not.toContain("apps/api");
});

test("the comment lists as it stands any gap that is more than a missing field, or with nowhere open to work", () => {
  const odd = [
    "`workspace` is missing: name what it changes (`apps/api`).",
    "`acceptance` has an item YAML does not read as text: put quotes around it.",
  ];
  const comment = gapsComment(odd, true);
  expect(comment).toContain("doesn't say yet:\n\n- `workspace` is missing");
  expect(comment).toContain("put quotes around it.\n\nAfter that, the work starts");
  const none = readTicket("Make it better", classes.slice(1), invariants) as { gaps: string[] };
  expect(gapsComment(none.gaps, true)).toContain("(none at the moment)");
});

describe("the tracker's template", () => {
  /** The fields as the document for whoever writes a ticket has them: yes when one has to be there. */
  const documented = async () => {
    const text = await Bun.file(new URL("../../../../docs/tickets.md", import.meta.url)).text();
    const rows = text.matchAll(/^\| `(\w+)`\s*\| (Yes|No)\s*\|/gm);
    return new Map([...rows].map((m) => [m[1] as string, m[2] === "Yes"]));
  };
  const headings = () =>
    [...ticketTemplate().matchAll(/^## (.+)$/gm)].map((m) =>
      (m[1] as string).toLowerCase().replaceAll(" ", "_"),
    );

  test("has the fields that the document names, in its order", async () => {
    expect(headings()).toEqual([...(await documented()).keys()]);
  });

  test("is sent back for each field that has to be filled in, and for nothing else", async () => {
    const needed = [...(await documented())].filter(([, must]) => must).map(([name]) => name);
    const got = read(ticketTemplate()) as { gaps: string[] };
    for (const name of needed)
      expect(got.gaps.filter((g) => g.startsWith(`\`${name}\``)).length).toBeGreaterThan(0);
    const others = got.gaps.filter((g) => !needed.some((name) => g.startsWith(`\`${name}\``)));
    expect(others).toEqual([]);
  });

  test("is a ticket that can be worked on once it is filled in", () => {
    const filled = ticketTemplate()
      .replace(/TODO: the part.*/, "apps/api")
      .replace(/TODO: what is true.*/, "GET /a answers 200")
      .replace(/TODO: .*/g, "none");
    expect(read(filled)).toMatchObject({
      spec: { workspaces: ["apps/api"], acceptance: ["GET /a answers 200"], outOfBounds: [] },
    });
  });
});

describe("parseTicketClasses", () => {
  test("names the bad key", () => {
    const bad = (raw: unknown, key: string) => expect(() => parseTicketClasses(raw)).toThrow(key);
    bad(undefined, "ticket_classes must list");
    bad([], "ticket_classes must list");
    bad([null], "ticket_classes[0].name");
    bad([CLASS, { ...CLASS, name: "A b" }], "ticket_classes[1].name");
    bad([{ ...CLASS, enabled: "yes" }], "ticket_classes[0].enabled");
    bad([{ ...CLASS, workspaces: ["../x"] }], "ticket_classes[0].workspaces");
    bad([{ ...CLASS, excluded_areas: undefined }], "ticket_classes[0].excluded_areas");
    bad([{ ...CLASS, workspaces: [] }], "ticket_classes[0].workspaces is empty");
    bad([{ ...CLASS, workspaces: ["apps/api/"] }], "ticket_classes[0].workspaces");
    bad([{ ...CLASS, excluded_areas: ["Tenancy"] }], "ticket_classes[0].excluded_areas");
    bad([{ ...CLASS, excluded_paths: undefined }], "ticket_classes[0].excluded_paths");
    bad([{ ...CLASS, excluded_area: [] }], "ticket_classes[0].excluded_area is not a key");
    bad([CLASS, { ...CLASS, enabled: false }], "small-fix is there twice");
    // Which one a ticket of these would be is not to be told.
    bad([CLASS, { ...CLASS, name: "other" }], "other has the same workspaces as small-fix");
    bad(
      [CLASS, { ...CLASS, name: "other", workspaces: ["apps/api", "apps/web"] }],
      "other and small-fix have as many workspaces, and both have apps/api",
    );
    bad([{ ...CLASS, workspaces: ["apps/api", "apps"] }], "apps/api is open twice");
    bad([CLASS, { ...CLASS, name: "other", workspaces: ["apps"] }], "apps/api is open twice");
    for (const dead of [
      "/a/**",
      "./a/**",
      "../a/**",
      "a/b/",
      "a/b",
      "a/** ",
      "!a/**",
      "a/*{b,c*",
      "a/[b*",
    ])
      bad([{ ...CLASS, excluded_paths: [dead] }], "ticket_classes[0].excluded_paths");
    const beside = { ...CLASS, workspaces: ["apps/api", "apps/api-x"] };
    expect(parseTicketClasses([beside])).toHaveLength(1);
  });

  test("a class that is not open may share a workspace with one that is", () => {
    const closed = { ...CLASS, name: "other", enabled: false };
    expect(parseTicketClasses([CLASS, closed])).toHaveLength(2);
  });

  test("the committed target has all its classes on, and the first is the narrow one (D11)", async () => {
    const file = new URL("../../../../config/targets/example.yaml", import.meta.url);
    const { ticket_classes } = Bun.YAML.parse(await Bun.file(file).text()) as {
      ticket_classes: unknown;
    };
    const all = parseTicketClasses(ticket_classes);
    expect(all.filter((c) => !c.enabled)).toEqual([]);
    expect(all.slice(0, 1)).toEqual([
      {
        name: "small-backend-fix",
        enabled: true,
        workspaces: ["apps/api", "packages/shared", "packages/db"],
        atOnce: 3,
        excludedAreas: ["authz", "billing", "migrations"],
        excludedPaths: expect.any(Array),
        prLabels: [],
        beside: ["docs", "e2e", "."],
      },
    ]);
    const [first] = all;
    const closed = (path: string) =>
      first?.excludedPaths.some((g) => new Bun.Glob(g).match(path)) ?? false;
    for (const path of [
      "packages/db/src/migrations/0001_a.sql",
      "packages/db/src/schema/orgs.ts",
      "packages/shared/src/auth-token.ts",
      "apps/api/src/billing/invoice.ts",
      "apps/api/src/routes/session.ts",
      "apps/api/src/secrets/vault.ts",
    ])
      expect([path, closed(path)]).toEqual([path, true]);
    expect(closed("apps/api/src/routes/health.ts")).toBe(false);
  });
});

describe("readInvariants", () => {
  test("takes the headings that name one", () => {
    const md =
      "# docs/invariants.md\n\n## Tenancy\n\n### `tenancy.tenant-scope`\n\n```\n### area.name\n```\n\n### queue.job-once: y\n";
    expect([...readInvariants(md)]).toEqual(["tenancy.tenant-scope", "queue.job-once"]);
  });

  test("refuses a document with none, or with one twice", () => {
    expect(() => readInvariants("# Invariants\n")).toThrow("defines none");
    expect(() => readInvariants("## a.b\n\n## a.b\n")).toThrow("a.b twice");
    for (const id of ["tenancy.tenant_scope", "Tenancy.tenant-scope", "tenancy.tenant-scope.read"])
      expect(() => readInvariants(`## a.b\n\n### ${id}\n`)).toThrow(`not an id: ${id}`);
  });

  test("refuses what would leave an id out", () => {
    for (const heading of ["a.b and c.d", "a.b / c.d", "1. c.d", "Rule c.d", "tenancy. org"])
      expect(() => readInvariants(`## x.y\n\n### ${heading}\n`)).toThrow(`not an id: ${heading}`);
    expect(() => readInvariants("## x.y\n\n###c.d\n")).toThrow("makes no heading: ###c.d");
    for (const open of ["```", "<!--", "<script>"])
      expect(() => readInvariants(`## x.y\n\n${open}\n\n## c.d\n`)).toThrow("not closed");
    expect([...readInvariants("# x.y\n\n> ## c.d: not e.f\n")]).toEqual(["x.y", "c.d"]);
  });
});

describe("two classes as large as each other", () => {
  const sized = (name: string, workspaces: string[], enabled = true) => ({
    ...{ name, enabled, workspaces, excluded_areas: [], excluded_paths: [] },
  });
  const wide = sized("wide", ["a/x", "a/y", "a/z"]);
  const deep = sized("deep", ["a/x", "a/y", "a/w"]);

  test("are refused when nothing smaller has all they share: which one is a ticket of a/x", () => {
    expect(() => parseTicketClasses([wide, deep])).toThrow(
      "deep and wide have as many workspaces, and both have a/x, a/y",
    );
    expect(() => parseTicketClasses([sized("one", ["a/x"]), wide, deep])).toThrow(
      "deep and wide have as many workspaces, and both have a/x, a/y",
    );
  });

  test("are taken when a smaller class has all they share, as it is then the one", () => {
    const classes = parseTicketClasses([sized("small", ["a/x", "a/y"]), wide, deep]);
    const read = (w: string) => readTicket(block({ workspace: w }), classes, invariants);
    expect(read("a/x")).toMatchObject({ spec: { ticketClass: "small" } });
    expect(read("a/z")).toMatchObject({ spec: { ticketClass: "wide" } });
  });
});

describe("a class's labels", () => {
  const base = { ...CLASS };
  test("are none unless named, and are kept as named", () => {
    expect(parseTicketClasses([base])[0]?.prLabels).toEqual([]);
    const named = parseTicketClasses([{ ...base, pr_labels: ["needs-design"] }]);
    expect(named[0]?.prLabels).toEqual(["needs-design"]);
  });

  test("are names, each once", () => {
    for (const bad of [[" a"], [""], "needs-design", ["x", "x"], [1]])
      expect(() => parseTicketClasses([{ ...base, pr_labels: bad }])).toThrow(
        "ticket_classes[0].pr_labels",
      );
  });
});

describe("the class of a ticket is the narrowest that accepts it", () => {
  const of = (name: string, workspaces: string[], more: object = {}) => ({
    ...{ name, enabled: true, workspaces, excluded_areas: [], excluded_paths: [] },
    ...more,
  });
  const small = of("small", ["a/x", "a/y"], {
    excluded_areas: ["tenancy"],
    excluded_paths: ["**/*billing*"],
  });
  const whole = of("whole", ["a/x", "a/y", "a/web"], {
    ...{ workspaces_at_once: 3, excluded_areas: ["tenancy"], excluded_paths: ["**/*billing*"] },
  });
  const deep = of("deep", ["a/x", "a/y", "a/auth"], { workspaces_at_once: 3 });
  const read = (raw: object[], over: Record<string, string>) =>
    readTicket(block(over), parseTicketClasses(raw), invariants);
  const classOf = (raw: object[], over: Record<string, string>) => {
    const got = read(raw, over);
    return "spec" in got ? got.spec.ticketClass : got.gaps;
  };
  const tenant = [...invariants].find((id) => id.startsWith("tenancy.")) as string;

  test("by the areas of the rules it names, and by the files it unlocks", () => {
    const all = [small, whole, deep];
    expect(classOf(all, { workspace: "a/x" })).toBe("small");
    // small and whole leave tenancy out, so a ticket that names its rule is deep's.
    expect(classOf(all, { workspace: "a/x", invariants: `[${tenant}]` })).toBe("deep");
    expect(classOf(all, { workspace: "a/x", unlock_paths: "[a/x/billing.ts]" })).toBe("deep");
  });

  test("by how many workspaces it takes, the one that leaves out more before one as large", () => {
    // small takes one at a time, and whole and deep are as large.
    expect(classOf([small, deep, whole], { workspace: "[a/x, a/y]" })).toBe("whole");
    expect(classOf([small, whole, deep], { workspace: "[a/x, a/y]" })).toBe("whole");
  });

  test("and when none accepts it, the gap is the narrowest's", () => {
    expect(classOf([small, whole], { workspace: "a/x", invariants: `[${tenant}]` })).toEqual([
      `\`invariants\`: agents do not change tenancy code yet (\`${tenant}\`).`,
    ]);
  });

  test("two as large that leave out as many are in doubt when the smaller takes fewer at once", () => {
    const twin = of("twin", ["a/x", "a/y", "a/z"], { workspaces_at_once: 3 });
    expect(() => parseTicketClasses([small, deep, twin])).toThrow("twin and deep");
    const wide = { ...small, workspaces_at_once: 2, excluded_areas: [], excluded_paths: [] };
    expect(() => parseTicketClasses([wide, deep, twin])).not.toThrow();
  });
});

describe("what a class takes beside its own workspaces", () => {
  const of = (over: object = {}) => ({
    ...{ name: "api", enabled: true, workspaces: ["a/x", "a/y"], beside: ["docs"] },
    ...{ excluded_areas: [], excluded_paths: [], ...over },
  });
  const readBy = (raw: object[], workspace: string) =>
    readTicket(block({ workspace }), parseTicketClasses(raw), invariants);

  test("goes along with one of them, and does not count for how many it takes at once", () => {
    expect(readBy([of()], "[a/x, docs]")).toMatchObject({
      spec: { ticketClass: "api", workspaces: ["a/x", "docs"] },
    });
    expect(readBy([of()], "[a/x, a/y, docs]")).toEqual({
      gaps: [
        expect.stringContaining("api tickets cover one workspace at a time, and this one names 2"),
      ],
    });
  });

  test("is no ticket of the class alone: that is of a class of its own, or none", () => {
    const words = of({ name: "words", workspaces: ["docs", "e2e"], beside: [] });
    expect(readBy([of(), words], "docs")).toMatchObject({ spec: { ticketClass: "words" } });
    expect(readBy([of()], "docs")).toEqual({
      gaps: [expect.stringContaining("`docs` goes along with one of `a/x`, `a/y`")],
    });
  });

  test("two classes may take the same beside, and neither is in doubt for it", () => {
    const other = of({ name: "web", workspaces: ["a/web", "a/z"] });
    expect(() => parseTicketClasses([of(), other])).not.toThrow();
  });

  test("is not shut by the names of files that the class leaves out of its own", () => {
    const shut = of({ excluded_paths: ["**/*billing*"] });
    const unlocking = (path: string) =>
      readTicket(
        block({ workspace: "[a/x, docs]", unlock_paths: `[${path}]` }),
        parseTicketClasses([shut]),
        invariants,
      );
    expect(unlocking("docs/settings-billing.md")).toMatchObject({ spec: { ticketClass: "api" } });
    expect(unlocking("a/x/billing.ts")).toEqual({
      gaps: [expect.stringContaining("agents do not change `a/x/billing.ts` yet")],
    });
  });

  test("is a list of folders, none of them its own already", () => {
    for (const bad of ["docs", ["../x"], ["a/x"], ["docs", "docs"]])
      expect(() => parseTicketClasses([of({ beside: bad })])).toThrow("ticket_classes[0].beside");
  });
});

test("a ticket split before is told its work goes on in its parts, named one by one", () => {
  const many = splitComment(
    ["ENG-2", "ENG-3", "ENG-4"],
    ["ENG-2", "ENG-3", "ENG-4"],
    ["`a` is missing."],
  );
  expect(many).toContain(
    "split into smaller tickets: ENG-2, ENG-3 and ENG-4. The work goes on there,",
  );
  expect(splitComment(["ENG-2", "ENG-3"], ["ENG-3"], ["`a` is missing."])).toContain(
    "split into smaller tickets: ENG-2 and ENG-3. The work goes on in ENG-3,",
  );
  expect(many).toContain("- `a` is missing.");
  expect(many).toContain("There's nothing you need to do on this ticket.");
  expect(splitComment(["ENG-2"], ["ENG-2"], ["`a` is missing."])).toContain(
    "split into a smaller ticket: ENG-2.",
  );
});
