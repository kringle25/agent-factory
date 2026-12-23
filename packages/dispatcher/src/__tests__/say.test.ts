import { expect, test } from "bun:test";
import { NeedsPerson } from "../runner";
import { saying, textOf } from "../say";

test("an error with other words stays what it is", () => {
  const e = new NeedsPerson("one");
  expect(saying(e, `${textOf(e)} and two`)).toBe(e);
  expect(e).toBeInstanceOf(NeedsPerson);
  expect(e.message).toBe("one and two");
  // Once more, as when the undoing fails too.
  expect(saying(e, "three").message).toBe("three");
});

test("so does one whose message can only be read, as that of a call that timed out", () => {
  const e = new DOMException("timed out", "TimeoutError");
  expect(saying(e, "timed out, after that")).toBe(e);
  expect(e.message).toBe("timed out, after that");
  expect(e.name).toBe("TimeoutError");
});

test("what is thrown and is no error becomes one", () => {
  expect(textOf("a word")).toBe("a word");
  expect(saying("a word", "more words")).toEqual(new Error("more words"));
});
