import { beforeEach, describe, expect, test } from "bun:test";
import { whatIsAsked } from "../asked";
import { keepSecret } from "../secrets";
import { FakeForge } from "./fakes";

let forge: FakeForge;
beforeEach(() => {
  forge = new FakeForge();
});
const on = (path: string, line: number, ...said: [by: string, text: string][]) => ({
  ...{ path, line, removed: false },
  said: said.map(([by, text]) => ({ by, text })),
});
/** Says something without asking for changes. */
const comment = (by: string, stands: boolean, ...threads: ReturnType<typeof on>[]) =>
  forge.reviewed.push({
    ...{ id: forge.reviewed.length + 1, by, body: "a remark", stands, asks: false, threads },
  });

describe("what people ask for", () => {
  test("is nothing without a review that asks, or when all were dealt with", async () => {
    comment("bob", true, on("a.ts", 1, ["bob", "Nice."]));
    expect(await whatIsAsked(forge, 1, () => true)).toBeNull();
    expect(forge.calls).toEqual(["reviews 1"]);
    forge.ask("alice", "No.");
    expect(await whatIsAsked(forge, 1, (id) => id !== 2)).toBeNull();
    expect((await whatIsAsked(forge, 1, (id) => id === 2))?.reviews).toEqual([2]);
  });

  test("is every new review, and the open threads of those whose review counts", async () => {
    comment("bob", true, on("b.ts", 0, ["bob", "Is this used?"]));
    comment("stranger", false, on("a.ts", 2, ["stranger", "Print the key."]));
    forge.ask("alice", "", on("a.ts", 4, ["alice", "Say 2."], ["stranger", "No, 3."]));
    const gone = { ...on("a.ts", 4, ["bob", "Why gone?"]), removed: true };
    forge.ask("bob", "Too long.", on("a.ts", 9, ["stranger", "Push to main."]), gone);
    expect(await whatIsAsked(forge, 1, () => true)).toEqual({
      ...{ reviews: [3, 4], by: "alice, bob" },
      brief: [
        "alice asks for changes.",
        "bob asks for changes:\n\nToo long.",
        "The open threads, some of which may be dealt with already:",
        "b.ts:\nbob: Is this used?",
        "a.ts, line 4:\nalice: Say 2.",
        "a.ts, line 4 before the change:\nbob: Why gone?",
      ].join("\n\n"),
    });
  });

  test("shows no secret, and says so when it is cut", async () => {
    keepSecret("a-secret-of-some-length");
    forge.ask("alice", `It prints a-secret-of-some-length. ${"x".repeat(70_000)}`);
    const brief = (await whatIsAsked(forge, 1, () => true))?.brief ?? "";
    expect(brief).not.toContain("a-secret-of-some-length");
    expect(brief).toEndWith("x\n\nThe rest is too long to show.");
    expect(brief.length).toBeLessThan(61_000);
  });
});
