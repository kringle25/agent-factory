import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS } from "../../packages/dispatcher/src/store";
import { ROOT } from "../cli";
import { STORE, withMigration } from "../live/prove-setup";

// The proof itself runs in CI's "Host setup" job only, so what it changes of the repo's own
// files is looked at here too.
test("the proof of the setup can add a migration to the store as it is now", async () => {
  const dir = await mkdtemp(join(tmpdir(), "store-"));
  try {
    const text = withMigration(await Bun.file(new URL(STORE, ROOT)).text());
    const list = text.slice(text.indexOf("export const MIGRATIONS"));
    await Bun.write(join(dir, "m.ts"), list.slice(0, list.indexOf("\n];\n") + 4));
    const more = (await import(join(dir, "m.ts"))) as { MIGRATIONS: string[] };
    expect(more.MIGRATIONS).toEqual([...MIGRATIONS, "CREATE TABLE more (x INTEGER) STRICT;"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("and says when the store has none where it looks", () => {
  expect(() => withMigration("export const OTHER = [\n];\n")).toThrow("as it did");
  // One whose end is not where it looks would be cut in two without a word.
  expect(() => withMigration('export const MIGRATIONS = [\n  "a",\n];')).toThrow("as it did");
});
