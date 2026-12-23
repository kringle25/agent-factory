/**
 * Proof that the guard still bites: changes that each break one rule, and
 * changes that break none. `bun packages/qa-guard/src/selftest.ts` is one of
 * the quality checks; without any one of the rules it fails.
 */
import { FINE, LESS, NEVER, OFF, SAME } from "./cases";
import { type Change, type FileState, guard, RULES, type TargetRules } from "./index";

const target: TargetRules = {
  guardedPaths: ["{.ci,.githooks}/**", "**/{package.json,test.config.ts}"],
  testFiles: ["**/__tests__/**", "**/*.test.ts"],
  browserTests: ["browser/*.test.ts"],
  migrations: ["app/migrations/*.sql"],
  languages: ["typescript"],
};
const limits = { workspaces: ["app"], excludedPaths: ["app/src/billing/**"], unlockPaths: [] };

const file = (text: string | null, mode = "100644"): FileState => ({ mode, text });
const change = (path: string, before: string | null, after: string | null): Change => ({
  path,
  before: before === null ? null : file(before),
  after: after === null ? null : file(after),
});
const T = "app/src/__tests__/a.test.ts";
const H = "app/h.tsx";
const sql = (text: string) => change("app/migrations/0002.sql", null, text);
const link = { path: "app/src/l", before: null, after: file("../../etc", "120000") };
const repo = { path: "app/src/l", before: null, after: file(null, "160000") };

type Case = [name: string, rule: string | null, changes: Change[]];
const cases = <T>(rule: string | null, all: T[], as: (one: T) => [string, Change[]]): Case[] =>
  all.map((one) => {
    const [name, changes] = as(one);
    return [name, rule, changes];
  });
const hooks = (text: string): [string, Change[]] => [
  `git's hooks path: ${text}`,
  [change("app/a", "", text)],
];
const newTest = (text: string): [string, Change[]] => [
  `in a test file: ${text}`,
  [change(T, null, `${text}\n`)],
];
const pair = ([before, after]: [string, string]): [string, Change[]] => [
  `${before}=>\n${after}`,
  [change(T, before, after)],
];
const migration = (text: string): [string, Change[]] => [`SQL: ${text}`, [sql(text)]];

/** What the guard has to say about a change: the rule it breaks, or null. */
export const CASES: Case[] = [
  ["a source file", null, [change("app/src/a.ts", "1;\n", "2;\n")]],
  ["a new file", null, [change("app/src/b.ts", null, "2;\n")]],
  ["a file that is gone", null, [change("app/src/b.ts", "2;\n", null)]],

  ["a browser test", null, [change("browser/a.test.ts", null, "1;\n")]],
  ["what browser tests share", "workspace", [change("browser/lib/a.test.ts", null, "1;\n")]],
  ["another workspace", "workspace", [change("web/src/a.ts", "1;\n", "2;\n")]],
  ["a workspace with a longer name", "workspace", [change("app2/a.ts", null, "2;\n")]],
  ["a path closed to the class", "excluded", [change("app/src/billing/a.ts", "1;\n", "2;\n")]],
  ["a migration that has run", "applied-migration", [change("app/migrations/1.sql", "--", "---")]],
  ["a migration that is gone", "applied-migration", [change("app/migrations/1.sql", "--", null)]],
  ["a link", "no-plain-file", [link]],
  ["another repository", "no-plain-file,unreadable", [repo]],
  ...cases(
    "no-plain-file",
    ["app/../a", "app/./a", "app//a", "app/.git/a", "app/.GIT/a", "app/a/", "app/a\\b"],
    (path) => [`the path ${path}`, [change(path, null, "1;\n")]],
  ),
  ["the agents' settings", "agent-setup", [change("app/.claude/settings.json", null, "{}")]],
  ["a guarded file", "guarded", [change("app/package.json", "{}", '{ "a": 1 }')]],
  ["a guarded file that is gone", "guarded", [change("app/test.config.ts", "1;\n", null)]],
  ...cases(
    "hooks-path",
    [
      "git config core.hooksPath /x\n",
      "git config core.hooks'Path' /x\n",
      'run("core." + "hooksPath", x);\n',
      "[core]\n\tHooksPath=x\n",
      "[core] hooksPath = x\n",
      "[core]\n\tbare = false\n\thooksPath = x\n",
      '{ "core": { "hooksPath": "x" } }\n',
    ],
    hooks,
  ),
  ["git's hooks path gone", "hooks-path", [change("app/c", "core.hooksPath\n", "")]],
  [
    "other hooks",
    null,
    [change("app/a.ts", "", "const webhooksPath = 1;\nconst hooksPath2 = 1;\n")],
  ],
  ["a file that is no text", "unreadable", [{ ...link, after: file(null) }]],
  [
    "a file that was no text",
    "unreadable",
    [{ path: "app/a", before: file(null), after: file("") }],
  ],
  ["a test that is no code", "unreadable", [change(T, "f();\n", "f(;\n")]],
  ["a test that was no code", "unreadable", [change(T, "f(;\n", "f();\n")]],
  [
    "a fixture that is no script",
    "unreadable",
    [change("app/__tests__/a.json", '{ "a": 1 }', '{ "a": 2 }')],
  ],
  ["a new fixture", null, [change("app/__tests__/a.json", null, "{}")]],
  ["a snapshot that changed", null, [change("app/__tests__/__snapshots__/a.snap", "a", "b")]],
  ["a .snap that is no snapshot", "unreadable", [change("app/__tests__/a.snap", "a", "b")]],
  ["a deleted test file", "deleted-test", [change(T, "f();\n", null)]],
  ["a deleted empty test file", "deleted-test", [change(T, "", null)]],

  ["a file beside its twin", "hidden-file", [{ ...change(H, null, "1;\n"), twins: ["app/h.ts"] }]],
  ["a file without a twin", null, [{ ...change(H, null, "1;\n"), twins: [] }]],

  ...cases("switched-off-test", OFF, newTest),
  [
    "a marker behind a cast",
    "switched-off-test,weaker-test",
    [change(T, null, "(test as any).skip('a', f);\n")],
  ],
  [
    "a marker that moved to another test",
    "weaker-test",
    [change(T, 'test.skip("a", f);\ntest("b", g);\n', 'test("a", f);\ntest.skip("b", g);\n')],
  ],
  ...cases(null, FINE, newTest),
  ...cases("weaker-test", NEVER, newTest),
  ...cases("weaker-test", LESS, pair),
  ...cases(null, SAME, pair),

  ...cases(
    null,
    [
      "CREATE TABLE a (id int PRIMARY KEY, b int NOT NULL REFERENCES c (id));",
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS b text;",
      "ALTER TABLE a ADD COLUMN b text NULL DEFAULT 'x'::text;",
      "ALTER TABLE a ADD COLUMN b timestamptz DEFAULT now();",
      "ALTER TABLE a ADD COLUMN b date DEFAULT CURRENT_DATE;",
      "ALTER TABLE a ADD COLUMN b boolean NOT NULL DEFAULT false;",
      "ALTER TABLE a ADD COLUMN b text[] DEFAULT ARRAY[]::text[];",
      "CREATE TYPE t AS ENUM ('x'); ALTER TABLE a ADD COLUMN b t;",
      "CREATE INDEX CONCURRENTLY i ON a (b) WHERE c;",
      "CREATE INDEX i ON a (b) WHERE c IS NULL AND (d = 'x' OR e IN (1, 2)) AND NOT f AND g IS TRUE;",
      "ALTER TABLE a ADD COLUMN b int DEFAULT NULL;",
      "SET idle_in_transaction_session_timeout = '5s';",
      "ALTER TABLE a ADD CONSTRAINT c CHECK (b > 1) NOT VALID;",
      "ALTER TABLE a VALIDATE CONSTRAINT c;",
      "COMMENT ON TABLE a IS 'DROP TABLE a';",
      "SET lock_timeout = '2s';",
      "SET lock_timeout = '500ms';",
      "SET LOCAL statement_timeout = 5000;",
      "-- DROP TABLE a;",
      "CREATE TABLE a (b int); CREATE UNIQUE INDEX i ON a (b); ALTER TABLE a ADD CONSTRAINT c CHECK (b > 1), ENABLE ROW LEVEL SECURITY;",
      "CREATE TABLE a (b int);\n--> statement-breakpoint\nCREATE UNIQUE INDEX i ON a (b);",
    ],
    migration,
  ),
  ...cases(
    "unsafe-sql",
    [
      "DROP TABLE a;",
      "DROP INDEX i;",
      "TRUNCATE a;",
      "DELETE FROM a;",
      "UPDATE a SET b = 1;",
      "INSERT INTO a VALUES (1);",
      "DO $$ BEGIN EXECUTE 'DROP TABLE a'; END $$;",
      "CREATE TABLE b AS SELECT * FROM a;",
      "CREATE TABLE b PARTITION OF a FOR VALUES IN (1);",
      "CREATE TABLE b () INHERITS (a);",
      "GRANT ALL ON a TO PUBLIC;",
      "SET ROLE postgres;",
      "SET my.lock_timeout = 1;",
      "SET lock_timeout = 0;",
      "SET lock_timeout = '0';",
      "SET lock_timeout TO DEFAULT;",
      "RESET lock_timeout;",
      "ALTER TABLE a DROP COLUMN b;",
      "ALTER TABLE a DROP CONSTRAINT c;",
      "ALTER TABLE a RENAME TO b;",
      "ALTER TABLE a RENAME COLUMN b TO c;",
      "ALTER TABLE a ALTER COLUMN b SET NOT NULL;",
      "ALTER TABLE a ALTER COLUMN b TYPE smallint;",
      "ALTER TABLE a DISABLE ROW LEVEL SECURITY;",
      "ALTER INDEX i SET (fillfactor = 70);",
      "ALTER TABLE a ADD COLUMN b int NOT NULL;",
      "ALTER TABLE a ADD COLUMN b int NOT NULL DEFAULT random();",
      "ALTER TABLE a ADD COLUMN b serial;",
      "ALTER TABLE a ADD COLUMN b bigserial;",
      "ALTER TABLE a ADD COLUMN b a_domain;",
      "ALTER TABLE a ADD COLUMN b uuid DEFAULT gen_random_uuid()::uuid;",
      "ALTER TABLE a ADD COLUMN b float8[] DEFAULT ARRAY[random()];",
      "ALTER TABLE a ADD COLUMN b int REFERENCES c (id);",
      "ALTER TABLE a ADD CONSTRAINT c CHECK (b > 1);",
      "ALTER TABLE a ADD CONSTRAINT c UNIQUE (b);",
      "CREATE UNIQUE INDEX i ON a (b);",
      "CREATE INDEX i ON a ((b::int));",
      "CREATE INDEX i ON a (b) WHERE (1 / c) > 0;",
      "CREATE INDEX i ON a (b) WHERE c::int > 0;",
      "CREATE INDEX i ON a (b) WHERE f(c);",
      "ALTER TABLE a ADD COLUMN b int NOT NULL DEFAULT NULL;",
      "ALTER TABLE a ADD COLUMN b text NOT NULL DEFAULT (NULL::text);",
      "CREATE TABLE a (b int); ALTER TABLE a INHERIT c;",
      "SET role = 5000;",
      "ALTER VIEW a ADD COLUMN b text;",
      "CREATE TABLE IF NOT EXISTS a (b int); ALTER TABLE a ADD CONSTRAINT c CHECK (b > 1);",
      "CREATE TEMP TABLE a (b int); ALTER TABLE a ADD CONSTRAINT c CHECK (b > 1);",
      "CREATE TABLE x.a (b int); ALTER TABLE a ADD CONSTRAINT c CHECK (b > 1);",
      "CREATE TABLE a (b int); ALTER TABLE a ATTACH PARTITION c FOR VALUES IN (1);",
      "ALTER TABLE a ADD COLUMN b int, DROP COLUMN c;",
      "ALTER TABLE a ADD COLUMN b int; DROP TABLE c;",
      "ALTER TABEL a;",
      "--> statement-breakpoint DROP TABLE a;",
      "/* --> statement-breakpoint\nDROP TABLE a;\n--> statement-breakpoint */",
    ],
    migration,
  ),
  ["SQL in capitals", "unsafe-sql", [change("app/A.SQL", null, "DROP TABLE a;")]],
  [
    "a table that only a fixture makes",
    "unsafe-sql",
    [change("app/a.sql", null, "CREATE TABLE a (b int);"), sql("CREATE UNIQUE INDEX i ON a (b);")],
  ],
];

/** The cases that did not get the answer they should, with these rules. */
export async function selftest(rules = RULES): Promise<string[]> {
  const wrong: string[] = [];
  for (const [name, rule, changes] of CASES) {
    const said = [...new Set((await guard(changes, limits, target, rules)).map((v) => v.rule))];
    if (said.join() !== (rule ?? ""))
      wrong.push(`${name}: expected ${rule ?? "no violation"}, got ${said.join() || "none"}`);
  }
  for (const { name } of rules)
    if (!CASES.some((c) => c[1] === name)) wrong.push(`no case breaks the rule ${name}`);
  return wrong;
}

if (import.meta.main) {
  const wrong = await selftest();
  for (const w of wrong) console.error(`qa-guard selftest FAILED: ${w}`);
  if (wrong.length === 0) console.log(`qa-guard selftest OK (${CASES.length} cases)`);
  process.exit(wrong.length > 0 ? 1 : 0);
}
