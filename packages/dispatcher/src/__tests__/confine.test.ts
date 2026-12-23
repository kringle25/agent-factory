import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseTargetRules, type TargetRules } from "@agent-factory/qa-guard";
import {
  assertNoLogins,
  confine,
  GIT_WRAPPER,
  parsePast,
  parseServicesConfig,
  startServices,
} from "../confine";
import { codeOf, FakeGuest, WORKER } from "./fake-guest";

const TARGET = new URL("../../../../config/targets/example.yaml", import.meta.url);
const target = async () => Bun.YAML.parse(await Bun.file(TARGET).text()) as { guard: unknown };
const dir = mkdtempSync(join(tmpdir(), "confine-"));
afterAll(() => rmSync(dir, { recursive: true }));

// What the scripts come to as root is shown in a real worker: `agent:prove`.
describe("confine", () => {
  const rules: TargetRules = {
    guardedPaths: ["**/scripts/**", "**/package.json", "**/node_modules/**"],
    testFiles: ["**/*.test.ts"],
    browserTests: ["e2e/*.ts"],
    migrations: ["db/migrations/**/*.sql"],
    languages: ["typescript" as const],
  };
  /** Sorts these files with what the worker was sent. Each begins with a letter for what it is. */
  async function sorts(items: string[], unlockPaths: string[] = [], target = rules) {
    const g = new FakeGuest(() => ({}));
    let sent: string[] = [];
    g.prints = (command) => {
      if (command.length > 4) sent = command.slice(4);
      return "3\n";
    };
    expect(await confine(g.client, WORKER, target, { unlockPaths })).toBe(3);
    const [sort = "", ...lists] = sent;
    const r = Bun.spawnSync(["bun", "--no-install", "-e", sort, ...lists, dir], {
      stdin: new TextEncoder().encode(items.map((i) => `${i}\0`).join("")),
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    const list = (name: string) =>
      readFileSync(join(dir, name), "utf8").split("\0").filter(Boolean).sort();
    return {
      count: Number(r.stdout.toString()),
      ...{ files: list("files"), links: list("links") },
      ...{ closed: list("closed"), shared: list("shared") },
    };
  }

  test("only what is guarded is taken, with every folder above it", async () => {
    const items = ["fa/b/package.json", "fa/b/c.ts", "fa/scripts/x/run.sh", "fother/d.ts"];
    expect(await sorts(items)).toEqual({
      ...{ count: 2, files: ["a/b/package.json", "a/scripts/x/run.sh"], links: [] },
      closed: ["a/scripts", "a/scripts/x"],
      shared: [".", "a", "a/b"],
    });
  });

  test("a link is told from a file: what is done to it would be done to its target", async () => {
    const items = ["fpackage.json", "lnode_modules/@x/y"];
    expect(await sorts(items)).toMatchObject({
      ...{ count: 2, files: ["package.json"], links: ["node_modules/@x/y"] },
      closed: ["node_modules", "node_modules/@x"],
    });
  });

  test("what the ticket opens stays the agent's, in a folder it can write to", async () => {
    const items = ["fscripts/a.sh", "fscripts/b.sh", "fscripts/x/c.sh"];
    expect(await sorts(items, ["scripts/a.sh"])).toEqual({
      ...{ count: 2, files: ["scripts/b.sh", "scripts/x/c.sh"], links: [] },
      ...{ closed: ["scripts/x"], shared: [".", "scripts"] },
    });
    // One that it has yet to make.
    expect((await sorts(items, ["scripts/x/new.sh"])).shared).toEqual([
      ...[".", "scripts", "scripts/x"],
    ]);
  });

  test("a migration that has run is never opened, and a new one can be added", async () => {
    const run = "db/migrations/0001.sql";
    expect(await sorts([`f${run}`, "fpackage.json"], [run])).toEqual({
      ...{ count: 2, files: [run, "package.json"], links: [], closed: [] },
      shared: [".", "db", "db/migrations"],
    });
  });

  test("the agents' setup and git's hooks are never opened, whatever the ticket says", async () => {
    const own = ["apps/api/.claude/settings.json", ".claude/settings.json", ".githooks/pre-push"];
    const got = await sorts([...own.map((p) => `f${p}`), "fpackage.json"], own);
    expect(got.files).toEqual([...own, "package.json"].sort());
  });

  test("globs that fit nothing are told, whatever migrations there are", async () => {
    expect((await sorts(["fdb/migrations/0001.sql", "fa.ts"])).count).toBe(0);
  });

  test("a name with a line break or a quote is one name", async () => {
    const odd = `scripts/a\nb "c" '$x'.sh`;
    expect((await sorts([`f${odd}`])).files).toEqual([odd]);
  });

  test("the target's own rules hold what its hooks run", async () => {
    const own = parseTargetRules((await target()).guard);
    const items = [".githooks/pre-commit", "scripts/a.sh", "node_modules/x/i.js", "apps/api/a.ts"];
    const is = await sorts(
      items.map((i) => `f${i}`),
      [],
      own,
    );
    // The repo's own scripts are an agent's to change, as a developer's.
    expect(is.files).toEqual([".githooks/pre-commit", "node_modules/x/i.js"]);
    expect(is.closed).toEqual([".githooks", "node_modules", "node_modules/x"]);
  });

  test("the wrapper is put before git, and can be run", async () => {
    const g = new FakeGuest(() => ({}));
    await confine(g.client, WORKER, rules, { unlockPaths: [] });
    expect(g.files).toEqual({ "/usr/local/bin/git": GIT_WRAPPER });
    expect(g.commands.at(-1)).toBe("chmod 755 /usr/local/bin/git");
  });
});

describe("the wrapper", () => {
  const wrapper = join(dir, "git");
  beforeAll(() => {
    // macOS has a bash that cannot make a text lower case; the worker's can.
    const here = GIT_WRAPPER.replace("/usr/bin/git", "echo ran").replace(
      /\$\{1,,\}/,
      () => '$(tr A-Z a-z <<< "$1")',
    );
    writeFileSync(wrapper, here);
  });
  const run = (given: unknown[], env: Record<string, string> = {}) => {
    // After the arguments of a row come the runner's own.
    const args = given.filter((a) => typeof a === "string");
    const r = Bun.spawnSync(["bash", wrapper, ...args], {
      env: { PATH: process.env.PATH, ...env },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test.each([
    ["commit", "--no-verify", "-m", "x"],
    ["commit", "-m", "x", "--no-verify"],
    ["commit", "--no-veri"],
    ["commit", "-n"],
    ["commit", "-anm", "x"],
    ["commit", "-m", "x", "-n"],
    ["-C", "/workspace", "commit", "-n"],
    ["--no-pager", "commit", "-qn"],
    ["merge", "--no-verify", "x"],
    ["push", "--no-verify"],
    ["-c", "core.hooksPath=/dev/null", "commit"],
    ["-c", "CORE.HOOKSPATH=x", "commit"],
    ["--config-env=core.hooksPath=X", "commit"],
    ["--config-env", "core.hooksPath=X", "commit"],
    ["-c", "core.hooksPath=x", "push"],
  ])("refuses git %s %s %s %s", (...args) => {
    const { code, out, err } = run(args);
    expect({ code, out }).toEqual({ code: 1, out: "" });
    expect(err).toContain("is not for an agent of the factory");
  });

  test.each([
    { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "x" },
    { GIT_CONFIG_PARAMETERS: "'core.hooksPath'='x'" },
  ])("refuses the same from the environment: %o", (env) => {
    expect(run(["commit"], env as Record<string, string>).code).toBe(1);
  });

  test.each([
    ["status"],
    ["commit", "-m", "-n is what this is about"],
    ["commit", "-m", "-n"],
    ["commit", "-mnew"],
    ["commit", "-am", "no --no-verify here"],
    ["commit", "-F", "notes"],
    ["commit", "--", "-n"],
    ["log", "-n", "3"],
    ["merge", "-n", "x"],
    ["-c", "user.name=x", "commit", "-m", "x"],
    ["diff", "a b", "--", "c  d"],
    // A CLI's own look at the repo.
    ["-c", "core.hooksPath=/dev/null", "status"],
    [],
  ])("lets the rest through as it is: git %s %s %s %s", (...args) => {
    const given = args.filter((a) => typeof a === "string");
    expect(run(given)).toMatchObject({ code: 0, out: `${["ran", ...given].join(" ")}\n` });
  });
});

describe("the target's services", () => {
  /** Runs the script with a docker that says these in turn, the last one from then on. */
  async function start(...states: string[]) {
    const bin = mkdtempSync(join(dir, "bin-"));
    const g = new FakeGuest(() => ({}));
    let sent: string[] = [];
    g.prints = (command) => {
      sent = command;
      return "";
    };
    await startServices(g.client, WORKER, parseServicesConfig(await target()));
    for (const [n, s] of states.entries()) writeFileSync(join(bin, `s${n + 1}`), s);
    const docker = `#!/bin/bash
[[ $* == *" ps "* ]] || { echo "$*" > ${bin}/up; exit 0; }
echo x >> ${bin}/looks
n=$(wc -l < ${bin}/looks)
cat ${bin}/s$((n < ${states.length} ? n : ${states.length}))
`;
    writeFileSync(join(bin, "docker"), docker, { mode: 0o755 });
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
    const r = Bun.spawnSync(sent, { env: { PATH: `${bin}:${process.env.PATH}` } });
    const read = (name: string) => readFileSync(join(bin, name), "utf8");
    return {
      ...{ code: r.exitCode, err: r.stderr.toString().trim() },
      ...{ looks: read("looks").length / 2, up: read("up").trim() },
    };
  }
  const DB = "db|running|healthy|0";

  test("are up when each runs, or has ended well, for a while", async () => {
    const up = "compose --file /workspace/docker/docker-compose.yml up --detach --pull never";
    const all = `${DB}\nsetup|exited||0\nmail|running||0`;
    expect(await start(all)).toEqual({ code: 0, err: "", looks: 5, up });
    const first = "db|running|starting|0";
    expect(await start(first, all, first, all)).toMatchObject({ code: 0, looks: 8 });
  });

  test.each(["setup|exited||1", "db|running|unhealthy|0", "db|created||0", "db|restarting||1"])(
    "are not with %s",
    async (bad) => {
      const { code, err } = await start(DB, DB, `mail|running||0\n${bad}`);
      expect({ code, err }).toEqual({ code: 1, err: `the services do not come up: ${bad}` });
    },
    20_000,
  );

  test("are not when there are none", async () => {
    expect(await start("")).toMatchObject({ code: 1, err: "the compose file started nothing" });
  });

  test("run on the image of another tag only when that is asked for, as the benchmark does", async () => {
    const bin = mkdtempSync(join(dir, "bin-"));
    const g = new FakeGuest(() => ({}));
    const sent: string[][] = [];
    g.prints = (command) => {
      sent.push(command);
      return "";
    };
    const file = parseServicesConfig(await target());
    await startServices(g.client, WORKER, file);
    expect(sent).toHaveLength(1);
    sent.length = 0;
    const said: string[] = [];
    const then = { images: {}, hosts: {}, said: (what: string) => void said.push(what) };
    await startServices(g.client, WORKER, file, then);
    expect(sent).toHaveLength(2);
    const docker = `#!/bin/bash
case "$*" in
  *" config --images") printf "$WANTS" ;;
  "image inspect db:18") ;;
  "image inspect "*) exit 1 ;;
  "image ls --format {{.Repository}}:{{.Tag}} mail/pit") printf 'mail/pit:v2.0\\nmail/pit:v1.35\\nmail/pit:v1.33\\n' ;;
  "image ls --format {{.Repository}}:{{.Tag}} cache") echo cache:8-alpine ;;
  "image ls --format {{.Repository}}:{{.Tag}} early") echo early:v0.8.0 ;;
  "image ls --format {{.Repository}}:{{.Tag}} vector") echo vector:0.8.0-pg16 ;;
  "image ls --format {{.Repository}}:{{.Tag}} dated") echo dated:R.2026-09-01T07-13Z ;;
  "image ls "*) ;;
  *) echo "$*" >> ${bin}/did ;;
esac
`;
    writeFileSync(join(bin, "docker"), docker, { mode: 0o755 });
    const run = (wants: string) =>
      Bun.spawnSync(sent[0] as string[], {
        env: { PATH: `${bin}:${process.env.PATH}`, WANTS: wants },
      });
    const is = run("mail/pit:v1.34\\ndb:18\\n");
    expect(is.exitCode).toBe(0);
    // Which one it was is said: a result has to be told from one on the image itself.
    expect(is.stdout.toString()).toBe("mail/pit:v1.34 is mail/pit:v1.35 here\n");
    // What is there under its own name stays, and the other gets the older name too.
    expect(readFileSync(join(bin, "did"), "utf8")).toBe("tag mail/pit:v1.35 mail/pit:v1.34\n");
    const none = run("gone:1\\n");
    expect(none.exitCode).toBe(1);
    expect(none.stderr.toString()).toContain(
      "the template has no gone:1, nor another of its kind: none",
    );
    // Another major version is another service.
    const major = run("cache:7-alpine\\n");
    expect(major.exitCode).toBe(1);
    expect(major.stderr.toString()).toContain("nor another of its kind: cache:8-alpine");
    // So is another build of it: what is behind the number says which.
    const plain = run("cache:8\\n");
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr.toString()).toContain("cache:8-alpine");
    // Before its first whole version, a service changes with the second number.
    expect(run("vector:0.9.0-pg16\\n").exitCode).toBe(1);
    expect(run("early:v0.9.0\\n").exitCode).toBe(1);
    expect(run("early:v0.8.5\\n").stdout.toString()).toBe("early:v0.8.5 is early:v0.8.0 here\n");
    // Of another year it is another service.
    expect(run("dated:R.2025-08-04T00-00Z\\n").exitCode).toBe(1);
    // A date is a number like another: the same year will do, and it is said.
    expect(run("dated:R.2026-08-04T00-00Z\\n").stdout.toString()).toBe(
      "dated:R.2026-08-04T00-00Z is dated:R.2026-09-01T07-13Z here\n",
    );
    // Each of its numbers says which: a database for 16 is none for 17.
    expect(run("vector:0.8.1-pg16\\n").stdout.toString()).toBe(
      "vector:0.8.1-pg16 is vector:0.8.0-pg16 here\n",
    );
    expect(run("vector:0.8.0-pg17\\n").exitCode).toBe(1);
    // What was tagged before one that fails is in the error too.
    const both = run("mail/pit:v1.34\\ngone:1\\n");
    expect(both.stderr.toString()).toContain("mail/pit:v1.34 is mail/pit:v1.35 here");
    expect(run("").exitCode).toBe(1);
    // One that somebody else builds now stands in for the old one, whatever its version.
    expect(run("old/cache:3-slim\\n").exitCode).toBe(1);
    sent.length = 0;
    const images = { "old/cache": "cache", "old/gone": "gone" };
    await startServices(g.client, WORKER, file, { ...then, images });
    expect(run("old/cache:3-slim\\nmail/pit:v1.34\\n").stdout.toString()).toBe(
      "old/cache:3-slim is cache:8-alpine here\nmail/pit:v1.34 is mail/pit:v1.35 here\n",
    );
    expect(run("old/gone:1\\n").exitCode).toBe(1);
    // And only for that one.
    expect(run("cache:7-alpine\\n").exitCode).toBe(1);
  });

  test("name an image that moved by its old and its new name", () => {
    expect(parsePast({}, "x")).toEqual({ images: {}, hosts: {} });
    const good = { "minio/minio": "pgsty/minio", "a.example:5000/b": "c" };
    expect(parsePast({ moved_images: good }, "x").images).toEqual(good);
    for (const bad of [[], "a", { a: 1 }, { a: "a" }, { a: "b:1" }, { "a=b": "c" }, { "": "c" }])
      expect(() => parsePast({ moved_images: bad }, "x")).toThrow("moved_images");
  });

  test("give a commit of the past the address of a host without the network", async () => {
    const good = { "chat.example.com": "192.0.2.7", "b.example": "192.0.2.8" };
    for (const key of ["moved_images", "past_hosts"])
      expect(() => parsePast({ [key]: null }, "x")).toThrow(`${key} must be a mapping`);
    const { hosts } = parsePast({ past_hosts: good }, "x");
    expect(hosts).toEqual(good);
    for (const bad of [
      [],
      "a",
      { "a.b": 1 },
      { "a.b": "c.d" },
      { "a.b": "::1" },
      { "a b.c": "192.0.2.7" },
    ])
      expect(() => parsePast({ past_hosts: bad }, "x")).toThrow("past_hosts");
    const g = new FakeGuest(() => ({}));
    const sent: string[][] = [];
    g.prints = (command) => {
      sent.push(command);
      return "";
    };
    const said: string[] = [];
    const then = { images: {}, hosts, said: (what: string) => void said.push(what) };
    await startServices(g.client, WORKER, "compose.yml", then);
    // Before the services start: one may ask for it as it does.
    expect(sent).toHaveLength(3);
    const file = join(mkdtempSync(join(dir, "hosts-")), "hosts");
    writeFileSync(file, "127.0.0.1 localhost\n");
    const adds = (sent[1] as string[]).map((a) => a.replace("/etc/hosts", file));
    expect(Bun.spawnSync(adds).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(
      "127.0.0.1 localhost\n192.0.2.7 chat.example.com\n192.0.2.8 b.example\n",
    );
    // A result has to be told from one that asked the network.
    expect(said).toEqual([
      "192.0.2.7 chat.example.com is in its hosts file",
      "192.0.2.8 b.example is in its hosts file",
    ]);
  });

  test("are named by a file in the repo", () => {
    for (const file of [undefined, "", "/etc/x.yml", "a/../../x.yml", "x.sh", "a b.yml"])
      expect(() => parseServicesConfig({ toolchain: { images: { file } } })).toThrow(
        "a compose file",
      );
    expect(() => parseServicesConfig(null)).toThrow("a compose file");
  });
});

describe("a login in the worker", () => {
  /** Looks for real, in a folder of the test's own. */
  async function look(files: Record<string, string>) {
    const root = mkdtempSync(join(dir, "root-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const g = new FakeGuest(() => ({}));
    g.prints = ([, , script = ""]) => {
      const r = Bun.spawnSync(["bash", "-c", script.replaceAll("find /", `find ${root}`)]);
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().replaceAll(root, "");
    };
    return assertNoLogins(g.client, WORKER).then(
      () => "none",
      (e: Error) => e.message,
    );
  }

  test.each([
    ["root/.netrc", "machine x password y"],
    ["root/.git-credentials", ""],
    ["home/worker/.docker/config.json", "{}"],
    ["home/worker/.ssh/id_ed25519", ""],
    ["workspace/.git/config", '[http "https://x"]\n\textraHeader = Authorization: x'],
    ["workspace/.git/config", "[remote]\n\turl = https://me:secret@x/y.git"],
    ["srv/mirrors/a.git/config", "[credential]\n\thelper = store"],
    ["home/worker/.npmrc", "//x/:_authToken=y"],
  ])("ends the run, by its file's name: %s", async (path, text) => {
    const others = { "workspace/b.git/config": "[core]\n", "etc/gitconfig": "[safe]\n" };
    expect(await look({ ...others, [path]: text })).toBe(`the worker holds a login: /${path}`);
  });

  test("is not what has none in it", async () => {
    const url = "[remote]\n\turl = https://x/y.git\n# helper = store\n";
    const files = {
      "workspace/.git/config": url,
      "root/.ssh/id_ed25519.pub": "",
      "root/.npmrc": "",
    };
    expect(await look(files)).toBe("none");
    expect(await look({})).toBe("none");
  });

  test("is not ruled out when a file cannot be read", async () => {
    expect(await look({ "etc/gitconfig": "[a]\n" })).toBe("none");
    const g = new FakeGuest(() => ({}));
    const bin = mkdtempSync(join(dir, "bin-"));
    writeFileSync(join(bin, "grep"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    let code = 0;
    g.prints = ([, , script = ""]) => {
      const PATH = `${bin}:${process.env.PATH}`;
      writeFileSync(join(bin, ".npmrc"), "");
      const at = script.replaceAll("find /", `find ${bin}`);
      code = codeOf(Bun.spawnSync(["bash", "-c", at], { env: { PATH } }));
      return "";
    };
    await assertNoLogins(g.client, WORKER);
    expect(code).not.toBe(0);
  });
});
