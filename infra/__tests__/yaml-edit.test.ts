import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { deleteIn, renameIn, setIn } from "../yaml-edit";

const FACTORY = readFileSync(join(import.meta.dir, "../../config/factory.yaml"), "utf8");

/** The lines of `after` that are not those of `before`, by number. */
function changed(before: string, after: string) {
  const [a, b] = [before.split("\n"), after.split("\n")];
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) out.push(b[i] ?? "");
  return out;
}

describe("a setting changed in a config file", () => {
  test("changes its own text, and every other line stays as it was written", () => {
    const after = setIn(FACTORY, ["dispatcher", "loop", "target"], "shop");
    expect(changed(FACTORY, after)).toEqual([expect.stringMatching(/^ {4}target: shop(\s+#.*)?$/)]);
    expect(parse(after).dispatcher.loop.target).toBe("shop");
  });

  test("is quoted when it has to be, and keeps the comment after it", () => {
    const text = "a: 1 # one\nb: two\n";
    expect(setIn(text, ["a"], "x: y")).toBe('a: "x: y" # one\nb: two\n');
    expect(setIn(text, ["b"], 3)).toBe("a: 1 # one\nb: 3\n");
  });

  test("keeps a collection on one line in the style of the file", () => {
    const text = "nodes: [a, b] # the nodes\nhooks: { dir: x, on: [y] }\n";
    expect(setIn(text, ["nodes"], ["c", "d"])).toBe(
      "nodes: [c, d] # the nodes\nhooks: { dir: x, on: [y] }\n",
    );
    expect(setIn(text, ["hooks"], { dir: "z", on: ["w"] })).toBe(
      "nodes: [a, b] # the nodes\nhooks: { dir: z, on: [w] }\n",
    );
  });

  test("keeps a block a block, as far in as it was, with what is around it", () => {
    const text = [
      "top:",
      "  # the tracker",
      "  tracker:",
      "    provider: linear",
      "    client_id: abc",
      "  after: 1",
      "",
    ].join("\n");
    const after = setIn(text, ["top", "tracker"], {
      provider: "jira",
      api: "https://x",
      email: "a@b.c",
    });
    expect(after).toBe(
      [
        "top:",
        "  # the tracker",
        "  tracker:",
        "    provider: jira",
        "    api: https://x",
        "    email: a@b.c",
        "  after: 1",
        "",
      ].join("\n"),
    );
  });

  test("not there yet is added as the last of its parent's, with its parent if need be", () => {
    const text = "a:\n  b: 1 # bee\nc: 2\n";
    expect(setIn(text, ["a", "d"], 3)).toBe("a:\n  b: 1 # bee\n  d: 3\nc: 2\n");
    expect(setIn(text, ["e", "f"], "g")).toBe("a:\n  b: 1 # bee\nc: 2\ne:\n  f: g\n");
    expect(setIn("x: { y: 1 }\n", ["x", "z"], 2)).toBe("x: { y: 1, z: 2 }\n");
    expect(parse(setIn(text, ["a", "h"], { i: [1, 2] }))).toEqual({
      a: { b: 1, h: { i: [1, 2] } },
      c: 2,
    });
  });

  test("in a list is its item, in place", () => {
    expect(setIn("nodes: [a, b] # two\n", ["nodes", 1], "c")).toBe("nodes: [a, c] # two\n");
    const text =
      "rules:\n  - { name: dns, port: 53 }\n  - { name: web, port: 443 } # tls\nnext: 1\n";
    expect(setIn(text, ["rules", 1, "port"], 8443)).toBe(
      "rules:\n  - { name: dns, port: 53 }\n  - { name: web, port: 8443 } # tls\nnext: 1\n",
    );
    expect(setIn("l:\n  - a\n  - b\n", ["l", 0], "z")).toBe("l:\n  - z\n  - b\n");
    expect(() => setIn("nodes: [a]\n", ["nodes", 3], "c")).toThrow("nodes has no item 3");
  });

  test("not there yet goes after its parent's last setting, also when that is a block", () => {
    expect(setIn("a:\n  b:\n    c: 1\nd:\n  x: 1\n", ["a", "e"], 3)).toBe(
      "a:\n  b:\n    c: 1\n  e: 3\nd:\n  x: 1\n",
    );
    expect(setIn("a:\n  b:\n    - 1\nd: 2\n", ["a", "e"], 3)).toBe(
      "a:\n  b:\n    - 1\n  e: 3\nd: 2\n",
    );
    expect(setIn("a:\n  b:\n    c: 1\n", ["z"], 1)).toBe("a:\n  b:\n    c: 1\nz: 1\n");
    // On the shipped config: a new key of one agent stays that agent's.
    const after = setIn(FACTORY, ["agents", "claude-code", "allow"], ["Bash(ls)"]);
    expect(parse(after).agents["claude-code"].allow).toEqual(["Bash(ls)"]);
  });

  test("of a key with nothing after it goes after the colon, before its note", () => {
    expect(setIn("a: # nothing yet\nb: 1\n", ["a"], "v")).toBe("a: v # nothing yet\nb: 1\n");
    expect(setIn("a:\nb: 1\n", ["a"], "v")).toBe("a: v\nb: 1\n");
    expect(parse(setIn("a:\nb: 1\n", ["a"], { x: 1 }))).toEqual({ a: { x: 1 }, b: 1 });
    expect(parse(setIn("w:\n  forge:\nn: 1\n", ["w", "forge", "self"], "bot"))).toEqual({
      w: { forge: { self: "bot" } },
      n: 1,
    });
  });

  test("keeps a block as far in as it was, whatever the file's indent", () => {
    const four = "top:\n    tracker:\n        provider: linear\n    after: 1\n";
    expect(parse(setIn(four, ["top", "tracker"], { provider: "jira", api: "x" }))).toEqual({
      top: { tracker: { provider: "jira", api: "x" }, after: 1 },
    });
    expect(setIn("l:\n- a\n- b\nn: 1\n", ["l"], ["c", "d"])).toBe("l:\n- c\n- d\nn: 1\n");
  });

  test("writes a long or many-line text on its one line", () => {
    const long =
      "a sentence that goes on and on well past the eighty columns that yaml folds at by default";
    expect(parse(setIn("a:\n  b: 1\n", ["a", "b"], long))).toEqual({ a: { b: long } });
    expect(parse(setIn("a:\n  b: 1\n", ["a", "b"], "one\ntwo"))).toEqual({ a: { b: "one\ntwo" } });
  });

  test("that cannot be written in place is refused, never written somewhere else", () => {
    expect(() => setIn("base: &b\n  k: 1\nuse: *b\n", ["use", "k"], 2)).toThrow();
  });

  test("under a parent that is not a map is refused", () => {
    expect(() => setIn("a: [1]\n", ["a", "b"], 1)).toThrow("a is not a map of settings");
  });

  test("of a file that does not read is refused", () => {
    expect(() => setIn("a: [1\n", ["a"], 1)).toThrow("it does not read as YAML");
  });
});

describe("a key renamed", () => {
  test("keeps its value and its comment", () => {
    const text = "files:\n  old-name: { owner: a, days: 90 } # watched\n  other: 1\n";
    expect(renameIn(text, ["files", "old-name"], "new-name")).toBe(
      "files:\n  new-name: { owner: a, days: 90 } # watched\n  other: 1\n",
    );
  });

  test("that is not there is refused", () => {
    expect(() => renameIn("a: 1\n", ["b"], "c")).toThrow("there is no b");
  });

  test("of block text puts the note on its key's line, and leaves the text's own # as it is", () => {
    const text = "a:\n  x: 1\n  y: |  # n\n    echo foo # bar\n  z: 2\n";
    expect(renameIn(text, ["a", "y"], "w", "new")).toBe(
      "a:\n  x: 1\n  w: | # new\n    echo foo # bar\n  z: 2\n",
    );
  });

  test("of a list item's key renames that one only", () => {
    const text = "l:\n  - name: a\n    old: 1\n  - name: b\n    old: 2\n";
    expect(renameIn(text, ["l", 1, "old"], "new")).toBe(
      "l:\n  - name: a\n    old: 1\n  - name: b\n    new: 2\n",
    );
  });

  test("of a block takes the note off its own line, not off its last child's", () => {
    const text = "files:\n  old: # the old one\n    owner: x\n    days: 3 # keep\n";
    expect(renameIn(text, ["files", "old"], "new", null)).toBe(
      "files:\n  new:\n    owner: x\n    days: 3 # keep\n",
    );
  });

  test("onto a name that is there already is refused", () => {
    expect(() => renameIn("f:\n  a: 1\n  b: 2\n", ["f", "a"], "b")).toThrow("f.b is there already");
  });

  test("takes a new note, or none, in place of the old one's", () => {
    const text = "f:\n  old: { days: 90 } # the old one\n  x: 1\n";
    expect(renameIn(text, ["f", "old"], "new", null)).toBe("f:\n  new: { days: 90 }\n  x: 1\n");
    expect(renameIn(text, ["f", "old"], "new", "the new one")).toBe(
      "f:\n  new: { days: 90 } # the new one\n  x: 1\n",
    );
  });
});

describe("a setting taken out", () => {
  test("goes with its lines and the note above it, and nothing else", () => {
    const text = "a: 1\n# about b\n# more about b\nb:\n  c: 2\n  d: [3]\n# about e\ne: 4\n";
    expect(deleteIn(text, ["b"])).toBe("a: 1\n# about e\ne: 4\n");
    expect(deleteIn("x:\n  y: 1 # why\n  z: 2\n", ["x", "y"])).toBe("x:\n  z: 2\n");
  });

  test("that is not there is refused", () => {
    expect(() => deleteIn("a: 1\n", ["b"])).toThrow("there is no b");
  });

  test("from the shipped example target, its proofs go and the rest reads as before", async () => {
    const example = readFileSync(
      join(import.meta.dir, "../../config/targets/example.yaml"),
      "utf8",
    );
    const after = parse(deleteIn(example, ["proofs"]));
    const before = parse(example);
    delete before.proofs;
    expect(after).toEqual(before);
  });
});
