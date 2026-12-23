import { describe, expect, test } from "bun:test";
import {
  bundle,
  type Context,
  contextFiles,
  fenced,
  type Layer,
  parseBundle,
  proposalFiles,
  sha256,
  type Task,
} from "../index";

const layer: Layer = {
  layout: { all: ["rules/a.md"], classes: { web: ["rules/w.md"] }, memoryBytes: 20_000 },
  rules: { "rules/a.md": "Rule for all.", "rules/w.md": "Rule for web." },
  notes: [{ file: "memory/1.md", title: "Web note", classes: ["web"], body: "Seen on web." }],
};
const when = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678));

describe("the bundle", () => {
  test("is a head line with when it was made and the hash of the rest, and reads back", () => {
    const text = bundle(layer, when);
    const [head, ...rest] = text.split("\n");
    expect(head).toBe(
      `<!-- agent-factory context 2026-01-02T03:04:05Z sha256:${sha256(rest.join("\n"))} -->`,
    );
    expect(parseBundle(text)).toEqual({
      made: "2026-01-02T03:04:05Z",
      sha256: sha256(rest.join("\n")),
      layer,
    });
  });

  test("is the same for the same layer, whenever it is made", () => {
    expect(parseBundle(bundle(layer, when)).sha256).toBe(
      parseBundle(bundle(layer, new Date())).sha256,
    );
  });

  test("changed after it was made is refused", () => {
    const text = bundle(layer, when).replace("Rule for all.", "Rule for nobody.");
    expect(() => parseBundle(text)).toThrow("the context bundle was changed after it was built");
  });

  test("without its head line, or with another, is refused", () => {
    const text = bundle(layer, when);
    expect(() => parseBundle(text.slice(text.indexOf("\n") + 1))).toThrow("has no head line");
    expect(() => parseBundle(text.replace("agent-factory context", "context"))).toThrow(
      "has no head line",
    );
    expect(() => parseBundle("")).toThrow("has no head line");
  });

  test("with no rules is refused", () => {
    const none = { ...layer, layout: { ...layer.layout, all: [] } };
    expect(() => parseBundle(bundle(none, when))).toThrow("the context bundle has no rules");
  });
});

test("a fence is longer than any run of backticks in what it holds", () => {
  expect(fenced("plain")).toBe("```text\nplain\n```");
  expect(fenced("a ```` b")).toBe("`````text\na ```` b\n`````");
});

describe("the worker's context files", () => {
  const context: Context = parseBundle(bundle(layer, when));
  const task: Task = {
    ticketClass: "web",
    key: "ENG-1",
    title: "A title",
    description: "What to do.",
    workspaces: ["apps/web"],
    acceptance: ["It works", "It is tested"],
    invariants: [],
    outOfBounds: ["apps/api"],
    unlockPaths: [],
  };

  test("are the system prompt, the class's rules and its notes", () => {
    const files = contextFiles(context, task);
    expect(Object.keys(files)).toEqual(["system-prompt.md", "rules.md", "memory.md"]);
    expect(files["rules.md"]).toContain("Rule for all.\n\nRule for web.");
    expect(files["memory.md"]).toContain("## Web note\n\nSeen on web.");
    const system = files["system-prompt.md"] as string;
    expect(system).toContain("# Your task: ENG-1");
    expect(system).toContain("starts Chrome with the Interceptor extension on a screen of its own");
    expect(system).toContain("1. It works\n2. It is tested");
    expect(system).toContain("## Invariants that must hold\n\nThe ticket names none.");
    expect(system).toContain("- apps/api");
    expect(system).toContain(fenced("A title\n\nWhat to do."));
    expect(system).not.toContain("## This is a follow-up");
    expect(system).not.toContain("## What people said on the ticket");
  });

  test("of another class have none of this class's rules or notes", () => {
    const files = contextFiles(context, { ...task, ticketClass: "api" });
    expect(files["rules.md"]).not.toContain("Rule for web.");
    expect(files["memory.md"]).toContain("No notes yet.");
  });

  test("carry a follow-up, a tests-only task and what people said, each fenced", () => {
    const system = contextFiles(context, {
      ...task,
      workspaces: ["apps/web", "packages/ui"],
      followUp: "CI failed: ``` x",
      testsAlone: true,
      notes: [{ by: "a reviewer", at: "2026-01-03T10:00:00Z", body: "Use the old name." }],
    })["system-prompt.md"] as string;
    expect(system).toContain("## Workspaces\n\n- apps/web\n- packages/ui");
    expect(system).toContain(`## This is a follow-up`);
    expect(system).toContain(fenced("CI failed: ``` x"));
    expect(system).toContain("## The tests are the work");
    expect(system).toContain(`**a reviewer, 2026-01-03:**\n\n${fenced("Use the old name.")}`);
  });

  test("for a ticket sent back are about what it lacks, with every agent's rules only", () => {
    const files = proposalFiles(context, {
      key: "ENG-2",
      title: "T",
      description: "D",
      gaps: ["no tests named"],
    });
    expect(files["system-prompt.md"]).toContain("# Your task: write what ENG-2 lacks");
    expect(files["system-prompt.md"]).toContain(fenced("no tests named"));
    expect(files["rules.md"]).not.toContain("Rule for web.");
    expect(files["memory.md"]).toContain("No notes yet.");
  });
});
