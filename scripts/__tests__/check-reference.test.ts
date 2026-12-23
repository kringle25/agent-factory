/** The documents are held to the repo: each kind of thing is added to a copy of it, undocumented. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { printed } from "../../infra/__tests__/fake-node";
import { main } from "../check-reference";

const REPO = new URL("../../", import.meta.url).pathname;
let copy: string;
beforeEach(async () => {
  copy = realpathSync(mkdtempSync(join(tmpdir(), "af-reference-")));
  const list = await $`git ls-files --cached --others --exclude-standard`.cwd(REPO).text();
  for (const f of list.split("\n").filter((f) => f && !/__fixtures__|bun\.lock$/.test(f))) {
    const from = Bun.file(join(REPO, f));
    // One that was deleted and not committed yet is still listed.
    if (await from.exists()) await Bun.write(join(copy, f), from);
  }
  symlinkSync(join(REPO, "node_modules"), join(copy, "node_modules"));
});
afterEach(() => rmSync(copy, { recursive: true, force: true }));

const check = () => printed(() => main(copy));
/** Puts something in a file of the copy: in the place of a text, or at the end. */
const put = async (file: string, text: string, at?: string) => {
  const path = join(copy, file);
  const was = (await Bun.file(path).exists()) ? await Bun.file(path).text() : "";
  if (at !== undefined) expect(was).toContain(at);
  await Bun.write(path, at === undefined ? was + text : was.replace(at, () => text));
};

interface Planted {
  what: string;
  file: string;
  text: string;
  /** What it takes the place of; without it, it goes to the end. */
  at?: string;
  says: string;
}
const D = "packages/dispatcher/src";

test("this repo's documents have what it has", async () => {
  expect(await check()).toMatchObject({ code: 0, err: "" });
});

test.each<Planted>([
  {
    what: "a command",
    file: "package.json",
    text: '"scripts": {"new:one": "x",',
    at: '"scripts": {',
    says: "lacks the command `bun run new:one`",
  },
  {
    what: "a command a runbook still names, that is gone",
    file: "docs/runbooks/benchmark.md",
    text: "\nThen `bun run dispatcher:slice --send <hash>`.\n",
    says: "has `bun run dispatcher:slice`, which is no script of package.json",
  },
  {
    what: "a variable",
    file: "infra/cli.ts",
    text: "\nprocess.env.AF_NEW_ONE;\n",
    says: "lacks the variable `AF_NEW_ONE`",
  },
  {
    what: "a config key",
    file: "config/factory.yaml",
    text: "\nnew_one: { deep: 1 }\n",
    says: "lacks the key `new_one.deep`",
  },
  {
    what: "a key of a target",
    file: "config/targets/example.yaml",
    text: "\nnew_one: 1\n",
    says: '"## config/targets/NAME.yaml", lacks the key `new_one`',
  },
  {
    what: "a job state",
    file: `${D}/store.ts`,
    text: "(state IN ('new_one', ",
    at: "(state IN (",
    says: "lacks the job state `new_one`",
  },
  {
    what: "a kind of run",
    file: `${D}/store.ts`,
    text: "(phase IN ('new_one', ",
    at: "(phase IN (",
    says: "lacks the kind of run `new_one`",
  },
  {
    what: "an event status",
    file: `${D}/store.ts`,
    text: "(status IN ('new_one', ",
    at: "(status IN (",
    says: "lacks the event status `new_one`",
  },
  {
    what: "a step",
    file: `${D}/store.ts`,
    text: 'export const STEPS = ["new_one",',
    at: "export const STEPS = [",
    says: "lacks the step `new_one`",
  },
  {
    what: "a webhook",
    file: `${D}/webhooks.ts`,
    text: 'const SOURCES = ["new", ',
    at: "const SOURCES = [",
    says: "lacks the endpoint `POST /webhooks/new`",
  },
  {
    what: "a page",
    file: `${D}/webhooks.ts`,
    text: 'if (path === "/new") return o.watched.proofs();\nif (path === "/proofs"',
    at: 'if (path === "/proofs"',
    says: "lacks the endpoint `GET /new`",
  },
  {
    what: "an operator's request",
    file: `${D}/operator.ts`,
    text: '    "/new": ["GET", async () => answer({})],\n    "/status": [',
    at: '    "/status": [',
    says: "lacks the endpoint `GET /new`",
  },
  {
    what: "a file of a run",
    file: `${D}/upload.ts`,
    text: 'const UPLOAD_KINDS = ["new", ',
    at: "const UPLOAD_KINDS = [",
    says: "lacks the endpoint `PUT /runs/<run>/new`",
  },
  {
    what: "a server",
    file: `${D}/loop.ts`,
    text: "\nexport const s = () => Bun.serve({} as never);\n",
    says: "has other servers than this check reads",
  },
  {
    what: "a secret in the config",
    file: "config/factory.yaml",
    text: "\nx: /etc/agent-factory/secrets/new-one\n",
    says: "lacks the secret `new-one`",
  },
  {
    what: "a secret of the host's setup",
    file: "infra/dispatcher/setup.sh",
    text: "\nown_secret new.token\n",
    says: "lacks the secret `new.token`",
  },
  {
    what: "a pause",
    file: `${D}/loop.ts`,
    text: '\nstore.pause("new-one", "x");\n',
    says: "lacks the pause `new-one`",
  },
  {
    what: "a pause by the state file itself",
    file: `${D}/store.ts`,
    text: '\nif (Date.now() < 0) this.pause("new-one", "x");\n',
    says: "lacks the pause `new-one`",
  },
  {
    what: "a pause by a name of the code",
    file: `${D}/loop.ts`,
    text: '\nconst NEW = "new-one";\nstore.pause(NEW, "x");\n',
    says: "lacks the pause `new-one`",
  },
  {
    what: "a pause that is put together",
    file: `${D}/loop.ts`,
    text: '\nstore.pause(`new-one`, "x");\n',
    says: "and this cannot tell what it is",
  },
  {
    what: "a pause of what the follower reaches",
    file: `${D}/follow.ts`,
    text: 'const SOURCES = ["new-one", ',
    at: "const SOURCES = [",
    says: "lacks the pause `new-one`",
  },
  {
    what: "a field of a ticket",
    file: `${D}/intake.ts`,
    text: 'const FIELDS = ["new_one", ',
    at: "const FIELDS = [",
    says: "lacks the ticket field `new_one`",
  },
  {
    what: "a file of a package",
    file: `${D}/new-one.ts`,
    text: "export {};\n",
    says: "packages/dispatcher/AGENTS.md does not name `new-one.ts`",
  },
  {
    what: "a command's file",
    file: "infra/live/new-one.ts",
    text: "export {};\n",
    says: "infra/AGENTS.md does not name `live/new-one.ts`",
  },
  {
    what: "a package",
    file: "packages/new-one/src/index.ts",
    text: "export {};\n",
    says: "packages/new-one/AGENTS.md is missing",
  },
  {
    what: "a folder",
    file: "new-one/x.txt",
    text: "x\n",
    says: "AGENTS.md does not name `new-one`",
  },
  {
    what: "a document",
    file: "docs/new-one.md",
    text: "# New\n",
    says: "docs/README.md does not link to docs/new-one.md",
  },
  {
    what: "a runbook",
    file: "docs/runbooks/new-one.md",
    text: "# New\n",
    says: "docs/runbooks/README.md lacks `new-one.md`",
  },
])("$what that no document has is found", async ({ file, text, at, says }) => {
  await put(file, text, at);
  const { code, err } = await check();
  expect([code, err]).toEqual([1, expect.stringContaining(says)]);
});

const HOST = "## On the dispatcher's host\n";
/** The row of something that is not there, as the first of a table's section. */
const gone = (what: string, file: string, heading: string): Planted => ({
  what,
  file,
  text: `${heading}\n\n| \`gone\` | x |\n`,
  at: `${heading}\n`,
  says: `has ${what} \`gone\`, which is not in the code`.replace(/has an? /, "has the "),
});
const STATES = "docs/reference/state-machine.md";
test.each<Planted>([
  {
    what: "a command",
    file: "docs/reference/commands.md",
    text: "## Commands\n\n| `bun run gone` | x |\n",
    at: "## Commands\n",
    says: "has the command `bun run gone`, which is not in the code",
  },
  {
    what: "a secret",
    file: "docs/reference/secrets.md",
    text: `${HOST}\n| \`gone\` | x |\n`,
    at: HOST,
    says: "has the secret `gone`, which is not in the code",
  },
  gone("a variable", "docs/reference/commands.md", "## Variables"),
  gone("a key", "docs/reference/configuration.md", "## config/factory.yaml"),
  gone("a job state", STATES, "## Job states"),
  gone("a kind of run", STATES, "## Kinds of run"),
  gone("a step", STATES, "## Steps of a run"),
  gone("an event status", STATES, "## Events"),
  gone("a table", STATES, "## The state file"),
  gone("an endpoint", "docs/reference/endpoints.md", "## Webhooks"),
  gone("a pause", "docs/troubleshooting.md", "## What pauses new work"),
  gone("a ticket field", "docs/tickets.md", "## Fields"),
  {
    what: "a secret that could be set and that nothing knows",
    file: "docs/reference/secrets.md",
    text: `${HOST}\n| \`such.limits\` | Not set yet |\n`,
    at: HOST,
    says: "has the secret `such.limits`, which is not in the code",
  },
  {
    what: "the code that would read what is not set",
    file: `${D}/webhooks.ts`,
    text: 'const SOURCES = ["forge"]',
    at: 'const SOURCES = ["tracker", "forge"]',
    says: "has the endpoint `POST /webhooks/tracker`",
  },
  {
    what: "a file in a folder's list",
    file: "infra/AGENTS.md",
    text: "\n| `live/gone.ts` | x |\n",
    says: "infra/AGENTS.md has `live/gone.ts`, which is not there",
  },
  {
    what: "a link with a title",
    file: "README.md",
    text: "\n[x](docs/gone.md 'Gone')\n",
    says: "README.md links to docs/gone.md, which is not there",
  },
  {
    what: "a link by its name",
    file: "README.md",
    text: "\n[x][y]\n\n[^1]: a note\n\n[y]: <docs/gone.md>\n",
    says: "README.md links to docs/gone.md, which is not there",
  },
  {
    what: "a path in a command",
    file: "README.md",
    text: "\n`bun scripts/gone.ts --x`\n",
    says: "README.md names `scripts/gone.ts`, which is not there",
  },
  {
    what: "a path with a line",
    file: "README.md",
    text: "\n`scripts/gone.ts:12`\n",
    says: "README.md names `scripts/gone.ts`, which is not there",
  },
  {
    what: "a path in a command that is shown",
    file: "README.md",
    text: "\n```bash\nx=$(bash infra/gone.sh);\n```\n",
    says: "README.md names `infra/gone.sh`, which is not there",
  },
  {
    what: "a linked file",
    file: "README.md",
    text: "\n[x](docs/gone.md)\n",
    says: "README.md links to docs/gone.md, which is not there",
  },
  {
    what: "a linked heading",
    file: "README.md",
    text: "\n[x](docs/README.md#gone)\n",
    says: "README.md links to docs/README.md#gone, and there is no such heading",
  },
  {
    what: "a path",
    file: "README.md",
    text: "\n`docs/gone.md`\n",
    says: "README.md names `docs/gone.md`, which is not there",
  },
  {
    what: "a runbook",
    file: "docs/runbooks/README.md",
    text: "\n| `gone.md` | x |\n",
    says: "docs/runbooks/README.md has `gone.md`, which is not there",
  },
  {
    what: "a section",
    file: "docs/reference/commands.md",
    text: "## Other",
    at: "## Commands",
    says: 'there is no "## Commands"',
  },
  {
    what: "a list in the code",
    file: `${D}/intake.ts`,
    text: "const NAMES = [",
    at: "const FIELDS = [",
    says: "intake.ts has no",
  },
])("$what that is no longer there is found", async ({ file, text, at, says }) => {
  await put(file, text, at);
  const { code, err } = await check();
  expect([code, err]).toEqual([1, expect.stringContaining(says)]);
});

test("the operator's own target, its cases and memory notes need no document", async () => {
  // What `af setup` and `af memory` write, committed by the operator: no doc names them.
  const example = await Bun.file(`${copy}/config/targets/example.yaml`).text();
  await put("config/targets/shop.yaml", `${example}\nshop_only: 1\n`);
  await put(
    "config/benchmark/shop.yaml",
    await Bun.file(`${copy}/config/benchmark/example.yaml`).text(),
  );
  await put("config/context/memory/2026-01-02T03-04-05Z-a-note.md", "title: A note\n\nIt holds.\n");
  await put("config/context/memory/inbox/b-note.md", "title: B note\n\nIt holds.\n");
  expect(await check()).toMatchObject({ code: 0, err: "" });
  // The examples themselves are still the repo's, and held to the docs.
  await put("config/benchmark/example.yaml", "\nnew_one: 1\n");
  expect((await check()).code).toBe(1);
});

test("what may be set stays only while something reads it", async () => {
  const file = `${copy}/${D}/profiles.ts`;
  await Bun.write(file, (await Bun.file(file).text()).replaceAll("daily_usd", "weekly_usd"));
  const { code, err } = await check();
  expect([code, err]).toEqual([
    1,
    expect.stringContaining("has the key `profiles.<name>.limits.daily_usd`, which is not in"),
  ]);
});

test("an example is no statement", async () => {
  await put("README.md", "\n```\n[x](docs/gone.md) `docs/gone.md`\n```\n");
  await put("README.md", "\n````markdown\n```agent\nx\n```\n[x](docs/gone.md)\n````\n");
  expect(await check()).toMatchObject({ code: 0, err: "" });
});
