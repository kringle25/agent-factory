import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Layer,
  layerProblems,
  memoryFor,
  parseLayout,
  parseNote,
  readLayer,
  rulesFor,
  simpleLayer,
} from "../index";

const note = (title: string, body: string, classes = "") =>
  `---\ntitle: ${title}\n${classes ? `classes: ${classes}\n` : ""}---\n${body}\n`;

describe("context.yaml", () => {
  test("names the rules every agent gets, those a class adds, and how much memory", () => {
    expect(
      parseLayout(
        "rules:\n  all: [rules/a.md, rules/b.md]\n  classes:\n    web: [rules/web.md]\nmemory:\n  most_bytes: 500\n",
      ),
    ).toEqual({
      all: ["rules/a.md", "rules/b.md"],
      classes: { web: ["rules/web.md"] },
      memoryBytes: 500,
    });
  });

  test("without classes or memory it has none, and 20000 bytes of notes", () => {
    expect(parseLayout("rules:\n  all: [rules/a.md]\n")).toEqual({
      all: ["rules/a.md"],
      classes: {},
      memoryBytes: 20_000,
    });
  });

  test.each([
    ["", "needs rules and memory"],
    ["rules:\n  all: [rules/a.md]\nmore: 1\n", "more is not a key"],
    ["memory: {}\n", "rules needs all"],
    ["rules:\n  all: rules/a.md\n", "rules.all must list files under rules/"],
    ["rules:\n  all: [a.md]\n", "rules.all must list files under rules/"],
    ["rules:\n  all: [rules/a.txt]\n", "rules.all must list files under rules/"],
    ["rules:\n  all: [rules/../../etc/passwd.md]\n", "rules.all must list files under rules/"],
    ["rules:\n  all: [rules/a.md]\n  classes: [web]\n", "rules.classes maps a class to files"],
    ["rules:\n  all: [rules/a.md]\n  classes:\n    web: [web.md]\n", "rules.classes.web must list"],
    ["rules:\n  all: [rules/a.md]\nmemory: 5\n", "memory needs most_bytes"],
    ["rules:\n  all: [rules/a.md]\nmemory:\n  most_bytes: -1\n", "memory.most_bytes must be"],
    ["rules:\n  all: [rules/a.md]\nmemory:\n  most_bytes: 1.5\n", "memory.most_bytes must be"],
    ["rules:\n  all: [rules/a.md]\nmemory:\n  most_bytes: 200001\n", "memory.most_bytes must be"],
  ])("refuses %j, naming what is wrong", (text, said) => {
    expect(() => parseLayout(text)).toThrow(said);
  });
});

describe("a memory note", () => {
  test("has its title, its classes and what it says", () => {
    expect(
      parseNote("memory/x.md", note("Migrations", "Number them from main.", " web , api ")),
    ).toEqual({
      file: "memory/x.md",
      title: "Migrations",
      classes: ["web", "api"],
      body: "Number them from main.",
    });
  });

  test("is for every class when it names none, and Windows line ends are read alike", () => {
    expect(parseNote("m.md", "---\r\ntitle: T\r\n---\r\nSays this.\r\n")).toMatchObject({
      classes: [],
      body: "Says this.",
    });
  });

  test.each([
    ["no header", "title: T\nSays this.\n", "a note starts with a header"],
    ["no title", "---\nclasses: web\n---\nSays this.\n", "its header has no title"],
    ["an empty title", "---\ntitle:\n---\nSays this.\n", "its header has no title"],
    ["nothing to say", "---\ntitle: T\n---\n\n", "says nothing"],
    // Singular or capitalized, a misspelled key would make the note every class's.
    [
      "a misspelled classes",
      "---\ntitle: T\nclass: web\n---\nSays this.\n",
      'its header has "class: web"',
    ],
    [
      "a header line that is no key",
      "---\ntitle: T\nweb only\n---\nSays this.\n",
      'its header has "web only"',
    ],
  ])("with %s is refused, naming its file", (_, text, said) => {
    expect(() => parseNote("memory/bad.md", text)).toThrow(`memory/bad.md: ${said}`);
  });
});

describe("the layer on disk", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const put = (files: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), "af-context-"));
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    return dir;
  };

  test("is the rules it names and the notes in memory/, by file name; the inbox reaches nobody", () => {
    const layer = readLayer(
      put({
        "context.yaml":
          "rules:\n  all: [rules/a.md]\n  classes:\n    web: [rules/web.md, rules/a.md]\n",
        "rules/a.md": "Rule A.\n",
        "rules/web.md": "Rule W.",
        "rules/unnamed.md": "Nobody gets this.",
        "memory/2026-02-01-b.md": note("B", "Second."),
        "memory/2026-01-01-a.md": note("A", "First."),
        "memory/README.txt": "not a note",
        "memory/README.md": "What this folder is for, and no note.",
        "memory/inbox/2026-03-01-c.md": note("C", "Only proposed."),
      }),
    );
    expect(layer.rules).toEqual({ "rules/a.md": "Rule A.", "rules/web.md": "Rule W." });
    expect(layer.notes.map((n) => n.title)).toEqual(["A", "B"]);
  });

  test("without a memory folder has no notes", () => {
    expect(
      readLayer(put({ "context.yaml": "rules:\n  all: [rules/a.md]\n", "rules/a.md": "A" })).notes,
    ).toEqual([]);
  });

  test("refuses a rule file that is named and missing, or empty", () => {
    expect(() => readLayer(put({ "context.yaml": "rules:\n  all: [rules/a.md]\n" }))).toThrow(
      "context.yaml names rules/a.md, which is not there",
    );
    rmSync(dir, { recursive: true, force: true });
    expect(() =>
      readLayer(put({ "context.yaml": "rules:\n  all: [rules/a.md]\n", "rules/a.md": " \n" })),
    ).toThrow("rules/a.md is empty");
  });

  test("this repo's own example reads, and gives its backend class one rule more", () => {
    const layer = readLayer(join(import.meta.dir, "../../../../config/context"));
    expect(layer.layout.all.length).toBeGreaterThan(0);
    expect(rulesFor(layer, "small-backend-fix").length).toBeGreaterThan(
      rulesFor(layer, null).length,
    );
    // Memory starts empty: the example note is only proposed.
    expect(layer.notes).toEqual([]);
    expect(layerProblems(layer, ["small-backend-fix", "screens"])).toEqual([]);
  });

  test("a class the target does not have, and a note bigger than an agent's memory, are found", () => {
    const layer: Layer = {
      layout: {
        all: ["rules/a.md"],
        classes: { web: ["rules/a.md"], wbe: ["rules/a.md"] },
        memoryBytes: 30,
      },
      rules: { "rules/a.md": "A" },
      notes: [
        { file: "memory/2027-01-01-fits.md", title: "Fits", classes: ["web"], body: "short" },
        { file: "memory/2027-01-02-typo.md", title: "Typo", classes: ["api"], body: "short" },
        { file: "memory/2027-01-03-big.md", title: "Big", classes: [], body: "x".repeat(40) },
        { file: "memory/zz-by-hand.md", title: "Hand", classes: [], body: "x" },
      ],
    };
    expect(layerProblems(layer, ["web"])).toEqual([
      "context.yaml: rules.classes.wbe is no ticket class of the target (web)",
      "memory/2027-01-02-typo.md: api is no ticket class of the target (web)",
      "memory/2027-01-03-big.md: 48 bytes, more than memory.most_bytes (30) lets an agent have",
      "memory/zz-by-hand.md: a kept note's name begins with the day it was accepted (af memory accept names it so)",
    ]);
  });
});

describe("what an agent of a class gets", () => {
  const layer: Layer = {
    layout: {
      all: ["rules/a.md", "rules/b.md"],
      classes: { web: ["rules/w.md", "rules/a.md"] },
      memoryBytes: 20_000,
    },
    rules: { "rules/a.md": "A", "rules/b.md": "B", "rules/w.md": "W" },
    notes: [
      { file: "memory/1.md", title: "One", classes: [], body: "every class" },
      { file: "memory/2.md", title: "Two", classes: ["web"], body: "web only" },
      { file: "memory/3.md", title: "Three", classes: ["api"], body: "api only" },
    ],
  };

  test("is every agent's rules, then its class's, each once", () => {
    expect(rulesFor(layer, "web")).toBe("A\n\nB\n\nW");
    expect(rulesFor(layer, "api")).toBe("A\n\nB");
    expect(rulesFor(layer, null)).toBe("A\n\nB");
  });

  test("is the notes for every class and for its own, newest first", () => {
    expect(memoryFor(layer, "web")).toBe("## Two\n\nweb only\n\n## One\n\nevery class");
    expect(memoryFor(layer, null)).toBe("## One\n\nevery class");
  });

  test("is as many notes as the bytes hold, counted in UTF-8, and stops at the first that does not fit", () => {
    const one = "## One\n\nevery class";
    const two = "## Two\n\nweb only";
    const exact = Buffer.byteLength(two) + 2 + Buffer.byteLength(one);
    const at = (memoryBytes: number) =>
      memoryFor({ ...layer, layout: { ...layer.layout, memoryBytes } }, "web");
    expect(at(exact)).toBe(`${two}\n\n${one}`);
    expect(at(exact - 1)).toBe(two);
    expect(at(0)).toBe("");
    // Three bytes a character in UTF-8: a character count would let it in.
    const wide = { ...layer, notes: [{ file: "m.md", title: "T", classes: [], body: "€€€" }] };
    const text = "## T\n\n€€€";
    expect(
      memoryFor({ ...wide, layout: { ...layer.layout, memoryBytes: text.length } }, null),
    ).toBe("");
    expect(
      memoryFor(
        { ...wide, layout: { ...layer.layout, memoryBytes: Buffer.byteLength(text) } },
        null,
      ),
    ).toBe(text);
    // A big newer note keeps the older ones out, so no newer note is ever left out for them.
    const big = {
      ...layer,
      notes: [layer.notes[0], { ...layer.notes[1], body: "x".repeat(100) }],
    } as Layer;
    expect(memoryFor({ ...big, layout: { ...layer.layout, memoryBytes: 50 } }, "web")).toBe("");
  });

  test("a simple layer is one rule file and no notes", () => {
    const s = simpleLayer("  Be careful.\n");
    expect(rulesFor(s, "any")).toBe("Be careful.");
    expect(memoryFor(s, "any")).toBe("");
  });
});
