/** Text from an agent or a check, as a person reads it on a ticket. */
import { describe, expect, test } from "bun:test";
import { closeFences, fold, listIn, quote, quoteTail, tame } from "../ticket-text";

describe("text for a ticket", () => {
  test("from an agent cannot close a fold, show an image or notify anybody", () => {
    expect(tame(">>>\nnext\n  >>> Title")).toBe("\\>>>\nnext\n  \\>>> Title");
    expect(tame("see ![x](https://host/?d=secret)")).toBe("see [x](https://host/?d=secret)");
    expect(tame("ask @alice, mail a@b.c, `@code`")).toBe("ask @\u200balice, mail a@b.c, `@code`");
  });

  test("closes a fence that it opens, and leaves a closed one as it is", () => {
    expect(closeFences("```text\nout")).toBe("```text\nout\n```");
    expect(closeFences("```\nout\n```")).toBe("```\nout\n```");
    // One in a list item counts, so a closed one is not closed twice.
    expect(closeFences("- ```\n  code\n  ```")).toBe("- ```\n  code\n  ```");
    expect(fold("T", listIn(["```\ncode", "next"], 1000))).toBe(
      ">>> T\n\n- ```\n  code\n  ```\n- next\n\n>>>",
    );
  });

  test("folds under a title, and the agent's own fold lines stay inside it", () => {
    expect(fold("Details", "a\n>>>\nb")).toBe(">>> Details\n\na\n\\>>>\nb\n\n>>>");
    expect(fold("Log", "```\nerr")).toBe(">>> Log\n\n```\nerr\n```\n\n>>>");
  });

  test("keeps the end of a long text as a quote, never past its size as shown, nor splitting a letter", () => {
    expect(quoteTail("  short  ", 100)).toBe("> short");
    const many = quoteTail(`a${"\n".repeat(698)}b`, 700);
    expect(many.length).toBeLessThanOrEqual(700);
    expect(many).toStartWith("> ...");
    expect(many).toEndWith("> b");
    const long = quoteTail(`${"x".repeat(2000)}\nI made no change.`, 700);
    expect(long).toEndWith("> I made no change.");
    expect(long.length).toBeLessThanOrEqual(700);
    const wide = quoteTail("😀".repeat(1000), 100);
    expect(wide.length).toBeLessThanOrEqual(100);
    expect(wide).not.toContain("\ud83d\n");
  });

  test("quotes each line", () => {
    expect(quote("one\ntwo")).toBe("> one\n> two");
  });

  test("lists what fits, counts the rest, and keeps an item's lines together", () => {
    expect(listIn(["a\nb", "c"], 100)).toBe("- a\n  b\n- c");
    expect(listIn(["a".repeat(40), "b".repeat(40), "c".repeat(40)], 100)).toBe(
      `- ${"a".repeat(40)}\n- and 2 more, which did not fit here`,
    );
    const one = listIn(["x".repeat(500), "y"], 200);
    expect(one).toStartWith("- xxx");
    expect(one).toContain("... (cut to fit)\n- and 1 more, which did not fit here");
    expect(one.length).toBeLessThanOrEqual(200);
    // Wide letters count as .length counts them, two units each.
    expect(listIn(["😀".repeat(3000)], 300).length).toBeLessThanOrEqual(300);
  });
});
