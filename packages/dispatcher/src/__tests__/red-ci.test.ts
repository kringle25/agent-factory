import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ForgeError, type Job } from "../forge";
import { readLog, whyRed } from "../red-ci";
import { keepSecret } from "../secrets";
import { exited } from "./fakes";

/** The ends of logs of the forge's own runners, recorded in December 2026. */
const recorded = (name: string) => Bun.file(join(import.meta.dir, "ci-logs", `${name}.txt`)).text();
const GATES = /^CI Gate$/;

describe("the end of a job's log", () => {
  test("of a command that ended badly is the code's", async () => {
    const is = readLog(await recorded("command-failed"));
    expect(is).toMatchObject({ by: "code", why: "exitcode '1': failure" });
    // As the command wrote it, without what the runner did after it.
    expect(is.end).toStartWith("✅ every route returns a typed body");
    expect(is.end).toEndWith("\n   bun scripts/generate-client.ts");
  });

  test("that breaks off is of a runner that died", async () => {
    expect(readLog(await recorded("runner-died"))).toMatchObject({
      ...{ by: "machines", why: "its log breaks off" },
    });
    expect(readLog("\n")).toEqual({ by: "machines", why: "it left no log", end: "" });
  });

  test("of an action that could not be fetched is not the code's", async () => {
    const is = readLog(await recorded("action-not-fetched"));
    expect(is.by).toBe("machines");
    expect(is.why).toContain("Could not resolve host: github.com");
  });

  test.each([
    "npm error code EAI_AGAIN",
    "tar: write error: No space left on device",
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock.",
  ])("of a command that could not do its work is not the code's: %s", (line) => {
    expect(readLog(exited("bun install", line))).toEqual({
      ...{ by: "machines", printed: true, why: line, end: `bun install\n${line}` },
    });
    // Long before the end it was got over.
    const after = Array.from({ length: 30 }, (_, i) => `(pass) ${i}`);
    expect(readLog(exited(line, ...after)).by).toBe("code");
  });

  test("is cut to its last lines, and to so many characters", () => {
    const many = Array.from({ length: 500 }, (_, i) => `line ${i}`);
    expect(readLog(exited(...many)).end.split("\n")).toEqual(many.slice(-80));
    expect(readLog(exited("x".repeat(50_000), "the end")).end).toMatch(/^x{5992}\nthe end$/);
  });

  test("has no half of a secret where it was cut", () => {
    const secret = "s3cr3t-".repeat(6);
    keepSecret(secret);
    const { end } = readLog(exited(`${"y".repeat(99)}${secret}${"x".repeat(5_980)}`));
    expect(end).not.toContain("s3cr3t");
  });

  test("has no colors", () => {
    expect(readLog(exited("\u001b[31mred\u001b[0m")).end).toBe("red");
  });
});

describe("a red run", () => {
  type Is = [name: string, status: string, log?: string | null];
  /** A job without a log never had a runner; with null the runner wrote none. */
  const why = (...jobs: Is[]) => {
    const all = jobs.map(
      ([name, status, log], id): Job => ({
        ...{ id, name, status, attempt: 1 },
        ...{ ran: log !== undefined, url: `https://f/${id}` },
      }),
    );
    const log = async (id: number) => {
      const is = jobs[id]?.[2];
      if (is == null) throw new ForgeError("no such log", null, 404);
      return is;
    };
    return whyRed({ log }, all, GATES);
  };
  const red = exited("Expected: 1");

  test("is told by the jobs that failed themselves, not by those that waited for them", async () => {
    expect(
      await why(
        ["Lint", "success"],
        ["Build", "failure", red],
        ["Deploy", "failure"],
        ["CI Gate", "failure", exited("a job failed")],
      ),
    ).toEqual({
      ...{ by: "code", printed: false, what: "Build", links: "- [Build](https://f/1)" },
      brief: "The job Build failed. The end of its log:\n\nExpected: 1",
    });
  });

  test("is the code's when any of it is", async () => {
    expect(await why(["A", "failure", "(pass) a"], ["B", "failure", red])).toMatchObject({
      ...{ by: "code", what: "B", links: "- [B](https://f/1)" },
    });
  });

  test("that only its own words call the machines' comes with them", async () => {
    const offline = exited("getaddrinfo EAI_AGAIN db");
    expect(await why(["A", "failure", offline])).toMatchObject({
      ...{ by: "machines", printed: true, what: "A: getaddrinfo EAI_AGAIN db" },
      brief: "The job A failed. The end of its log:\n\ngetaddrinfo EAI_AGAIN db",
    });
    expect(await why(["A", "failure", offline], ["B", "failure", "x"])).toMatchObject({
      ...{ by: "machines", printed: false },
    });
  });

  test("gives the logs of three jobs, and the names of the others", async () => {
    const all = ["A", "B", "C", "D", "E"].map((n): Is => [n, "failure", exited(`it is ${n}`)]);
    const { what, brief } = (await why(...all)) ?? { what: "", brief: "" };
    expect(what).toBe("A, B, C, D, E");
    expect(brief).toContain("it is C");
    expect(brief).not.toContain("it is D");
    expect(brief).toEndWith("These failed as well: D, E.");
  });

  test.each<[string, Is[], string]>([
    [
      "no runner took",
      [
        ["A", "failure"],
        ["CI Gate", "failure"],
      ],
      "no runner took its jobs",
    ],
    [
      "only its gate had a runner for",
      [
        ["A", "failure"],
        ["CI Gate", "failure", red],
      ],
      "no runner",
    ],
    ["with no runner for its gate", [["CI Gate", "failure"]], "no runner took its jobs"],
    [
      "somebody stopped",
      [
        ["A", "cancelled"],
        ["CI Gate", "failure", red],
      ],
      "was cancelled",
    ],
    ["whose runner wrote no log", [["A", "failure", null]], "A: it left no log"],
    [
      "whose runners died",
      [
        ["A", "failure", "x"],
        ["B", "failure", "y"],
      ],
      "A: its log breaks off; B: ",
    ],
  ])("that %s is the machines'", async (_, jobs, what) => {
    const is = await why(...jobs);
    expect(is?.by).toBe("machines");
    expect(is?.what).toContain(what);
    expect(is?.links).toContain("](https://f/0)");
  });

  test("by its gate alone is read from that", async () => {
    expect(await why(["A", "success"], ["CI Gate", "failure", red])).toMatchObject({
      ...{ by: "code", what: "CI Gate" },
    });
  });

  test("is none when no job of it is red", async () => {
    expect(await why(["A", "success"], ["B", "skipped"])).toBeNull();
  });

  test("shows no secret of what it quotes", async () => {
    const secret = keepSecret("a-secret-of-this-test");
    const code = await why(["A", "failure", exited(`key ${secret}`)]);
    const machines = await why(["A", "failure", exited(`${secret}: Could not resolve host`)]);
    for (const is of [code, machines]) {
      expect(JSON.stringify(is)).not.toContain(secret);
      expect(is?.brief).toContain(is?.by === "code" ? "key " : "Could not resolve host");
    }
  });

  test("whose log the forge cannot show now is asked about again", async () => {
    for (const e of [
      new ForgeError("down", { afterMs: 1 }, 503),
      new ForgeError("the repo is hidden", null, 404, true),
    ]) {
      const job = {
        ...{ id: 1, name: "A", status: "failure" },
        ...{ attempt: 1, ran: true, url: "" },
      };
      await expect(whyRed({ log: () => Promise.reject(e) }, [job], GATES)).rejects.toBe(e);
    }
  });
});
