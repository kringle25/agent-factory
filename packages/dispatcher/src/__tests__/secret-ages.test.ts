import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseSecretAges, secretProblems } from "../secret-ages";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-13T10:00:00Z");
const ROOT = new URL("../../../../", import.meta.url);
const readYaml = async (path: string) =>
  Bun.YAML.parse(await Bun.file(new URL(path, ROOT)).text()) as Record<string, unknown>;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-ages-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A file that was written that many days ago. */
const put = (name: string, days: number) => {
  writeFileSync(join(dir, name), "s3cret-s3cret");
  const at = new Date(NOW - days * DAY);
  utimesSync(join(dir, name), at, at);
};
const problems = (names = ["a.token"]) =>
  secretProblems(
    { dir, files: Object.fromEntries(names.map((n) => [n, { owner: "Ann", maxDays: 90 }])) },
    NOW,
  );

describe("how old a secret is", () => {
  test("one that has reached its limit is named, with who has to replace it", async () => {
    put("a.token", 89.9);
    expect(await problems()).toEqual([]);
    put("a.token", 90);
    expect(await problems()).toEqual([
      {
        name: "a.token",
        what: "is 90 days old, and 90 is its limit: its owner, Ann, has to replace it",
      },
    ]);
    // Replaced.
    put("a.token", 0);
    expect(await problems()).toEqual([]);
  });

  test("one that nobody looks after is named, and one that is missing", async () => {
    put("constructor", 1);
    // What is left when putting one there broke off holds one as well.
    put("a.token.new", 1);
    expect(await problems()).toMatchObject([
      { name: "a.token", what: expect.stringContaining("is not there") },
      { name: "a.token.new", what: expect.stringContaining("has no owner and no age limit") },
      { name: "constructor", what: expect.stringContaining("has no owner and no age limit") },
    ]);
  });

  test("one from the future has no age", async () => {
    put("a.token", -0.5);
    expect(await problems()).toEqual([]);
    put("a.token", -400);
    expect((await problems())[0]?.what).toContain("a date in the future");
  });

  test("one that cannot be looked at hides none of the others", async () => {
    symlinkSync(join(dir, "gone"), join(dir, "a.token"));
    put("b.token", 91);
    expect(await problems(["a.token", "b.token"])).toMatchObject([
      { name: "a.token", what: expect.stringContaining("cannot be looked at: ENOENT") },
      { name: "b.token", what: expect.stringContaining("is 91 days old") },
    ]);
  });

  test("a folder that cannot be read is an error, and not all well", async () => {
    rmSync(dir, { recursive: true });
    await expect(problems()).rejects.toThrow("ENOENT");
  });
});

describe("the config", () => {
  const one = { owner: "Ann", max_days: 90 };
  test.each([
    [undefined, "dispatcher.secrets.dir"],
    [{ dir: "secrets", files: { a: one } }, "dispatcher.secrets.dir"],
    [{ dir: "/s", files: {} }, "dispatcher.secrets.files is missing or empty"],
    [{ dir: "/s", files: { "a/b": one } }, "files.a/b is not a file's name"],
    [{ dir: "/s", files: { a: null } }, "files.a.owner"],
    [{ dir: "/s", files: { a: { ...one, owner: " " } } }, "files.a.owner"],
    [{ dir: "/s", files: { a: { owner: "Ann" } } }, "files.a.max_days"],
    [{ dir: "/s", files: { a: { ...one, max_days: 0 } } }, "files.a.max_days"],
    [{ dir: "/s", files: { a: { ...one, max_days: 731 } } }, "files.a.max_days"],
    [{ dir: "/s", files: { a: { ...one, max_days: "90" } } }, "files.a.max_days"],
    [{ dir: "/s", files: { a: { ...one, max_days: 1.5 } } }, "files.a.max_days"],
  ])("%j is refused", (raw, says) => {
    expect(() => parseSecretAges(raw)).toThrow(says);
  });

  test("the one in the repo has each secret that the config and the document name", async () => {
    const factory = await readYaml("config/factory.yaml");
    const { secrets } = factory.dispatcher as { secrets: unknown };
    const ages = parseSecretAges(secrets);
    const listed = Object.keys(ages.files).sort();

    const used = new Set<string>();
    const walk = (is: unknown): void => {
      if (typeof is === "string" && dirname(is) === ages.dir) used.add(basename(is));
      if (typeof is === "object" && is) for (const one of Object.values(is)) walk(one);
    };
    walk([factory, await readYaml("config/profiles.yaml")]);
    // The one that no config names.
    const connect = await Bun.file(new URL("../proxmox/connect.ts", import.meta.url)).text();
    for (const [, file = ""] of connect.matchAll(/"(\/etc\/[^"]+)"/g)) walk(file);
    expect([...used].sort()).toEqual(listed);

    const text = await Bun.file(new URL("docs/reference/secrets.md", ROOT)).text();
    const [table = "", ...rest] = text.split("\n## In a worker\n");
    expect(rest).toHaveLength(1);
    const named = [...table.matchAll(/^\| `([^`]+)`/gm)].map((m) => m[1] as string);
    // In the document for the day that it is set up: the tracker's webhook, and Jira's token in
    // place of the Linear app's secret.
    const later = ["tracker-webhook.secret", "jira-token"];
    expect(named.filter((n) => !later.includes(n)).sort()).toEqual(listed);
  });
});
