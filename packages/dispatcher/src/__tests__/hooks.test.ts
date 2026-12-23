import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertHooks, changesAtCommit, hookChanges, parseHooksConfig, readHooks } from "../hooks";
import { CommandFailed, type PveClient } from "../proxmox/api";
import { keepSecret } from "../secrets";
import { decoded } from "./guest-text";

const CFG = { dir: ".githooks", required: ["pre-commit", "pre-push"] };
const COMMIT_HOME = "/var/lib/agent-factory/commit-home";
let home: string;
let repo: string;
let commands: string[][];

const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], { env: { ...process.env, HOME: home } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};
const hook = (name: string, text = "#!/bin/sh\n", mode = 0o755) => {
  writeFileSync(join(repo, ".githooks", name), text);
  chmodSync(join(repo, ".githooks", name), mode);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "af-hooks-"));
  repo = join(home, "repo");
  mkdirSync(join(repo, ".githooks"), { recursive: true });
  git("init", "-q");
  git("config", "core.hooksPath", ".githooks");
  hook("pre-commit");
  hook("pre-push");
  writeFileSync(join(repo, "a file"), "");
  git("add", "a file");
  commands = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** The guest is this host: the command runs for real, as this user and in the test's repo. */
const pve = {
  now: () => Date.now(),
  sleep: async () => {},
  get: async (path: string) => {
    if (path.endsWith("/config")) return { name: "af-run-r1" };
    const command = commands.at(-1) as string[];
    const commitHome = join(home, "commit-home");
    const here: Record<string, string> = { "/workspace": repo, [COMMIT_HOME]: commitHome };
    const script = command
      .slice(command.indexOf("bash"))
      .map((a) => here[a] ?? a.replace("-o worker -g worker", ""));
    const isCommitter = command[0] === "runuser";
    const r = Bun.spawnSync(script, {
      env: {
        HOME: isCommitter ? commitHome : home,
        PATH: `${home}/bin:/usr/bin:/bin:/sbin`,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    return {
      exited: 1,
      exitcode: r.exitCode,
      "out-data": r.stdout.toString(),
      "err-data": r.stderr.toString(),
    };
  },
  // As the worker runs it, without the OOM score workerRun puts before it.
  post: async (_: string, body: { command: string[] }) => ({
    pid: commands.push(decoded(body.command)),
  }),
} as unknown as PveClient;
const vm = { node: "n1", vmid: 9200, name: "af-run-r1" };
const read = () => readHooks(pve, vm, CFG);

test("git is asked as the worker's user, with nothing from the environment", async () => {
  await read();
  expect(commands.at(-1)?.slice(0, 8)).toEqual([
    ...["runuser", "-u", "worker", "--", "env", "-i"],
    // Git itself comes before the wrapper that agents get.
    ...[`HOME=${COMMIT_HOME}`, "PATH=/usr/bin:/bin:/usr/local/bin"],
  ]);
});

test("a commit gets a home with nothing in it, whatever an agent left in one", async () => {
  const was = await read();
  writeFileSync(join(home, ".gitconfig"), "[commit]\n\tgpgsign = true\n");
  const left = "[core]\n\thooksPath = x\n\texcludesFile = y\n";
  writeFileSync(join(home, "commit-home/.gitconfig"), left);
  expect(hookChanges(was, await read())).toEqual([]);
  expect(readdirSync(join(home, "commit-home"))).toEqual([]);
});

test("without a home for it nothing is said of the hooks", async () => {
  const none = {
    ...pve,
    post: () => Promise.reject(new CommandFailed("a command", "exited 1: disk full")),
  } as unknown as PveClient;
  const e = await readHooks(none, vm, CFG).catch((e) => e);
  expect(e.message).toContain("no home for the commit: ");
  expect(e).not.toBeInstanceOf(CommandFailed);
});

test("a name the agent chose shows no secret, not even half of one", () => {
  keepSecret("hook-secret-0123");
  const name = `${"x".repeat(110)}hook-secret-0123`;
  expect(hookChanges(new Map(), new Map([[name, ["hook"]]]))[0]).not.toContain("hook-sec");
});

test("the target's hooks pass, and stay the same while nobody touches them", async () => {
  const was = await read();
  assertHooks(was, CFG);
  expect(hookChanges(was, await read())).toEqual([]);
});

test.each<[string, () => void, string]>([
  ["an edited hook", () => hook("pre-commit", "exit 0\n"), "`.githooks/pre-commit` changed"],
  [
    "a hook that no longer runs",
    () => hook("pre-push", "#!/bin/sh\n", 0o644),
    "`.githooks/pre-push` changed",
  ],
  [
    "a hook that is gone",
    () => rmSync(join(repo, ".githooks/pre-push")),
    "`.githooks/pre-push` is gone",
  ],
  ["a new hook", () => hook("post-commit"), "`.githooks/post-commit` is new"],
  [
    "a link to the same hook elsewhere",
    () => {
      renameSync(join(repo, ".githooks/pre-push"), join(repo, "elsewhere"));
      symlinkSync("../elsewhere", join(repo, ".githooks/pre-push"));
    },
    "`.githooks/pre-push` changed",
  ],
  [
    "a link to a folder",
    () => symlinkSync("..", join(repo, ".githooks/more")),
    "`.githooks/more` is new",
  ],
  [
    "a pipe, which nothing writes to,",
    () => Bun.spawnSync(["mkfifo", join(repo, ".githooks/pipe")]),
    "`.githooks/pipe` is new",
  ],
  [
    "a repository in the workspace, with settings of its own,",
    () => Bun.spawnSync(["git", "init", "-q", join(repo, "a/b")], { env: { HOME: home } }),
    "`a/b/.git` is new",
  ],
  [
    "a file kept out of every diff",
    () => git("update-index", "--skip-worktree", "a file"),
    "`a file` is new",
  ],
  [
    "a file taken as unchanged",
    () => git("update-index", "--assume-unchanged", "a file"),
    "`a file` is new",
  ],
  [
    "a file that git leaves out, though nothing in the repo says so,",
    () => writeFileSync(join(repo, ".git/info/exclude"), "new.ts\n"),
    "`.git/info/exclude` changed",
  ],
  ["another directory", () => git("config", "core.hooksPath", "x"), "`core.hookspath` changed"],
  ["no directory", () => git("config", "--unset", "core.hooksPath"), "`core.hookspath` is gone"],
  [
    "a second value, which wins",
    () => git("config", "--add", "core.hooksPath", "x"),
    "`core.hookspath` changed",
  ],
  [
    "another setting of the repo",
    () => git("config", "commit.gpgsign", "true"),
    "`commit.gpgsign` is new",
  ],
  ["a name made to look like more than it is", () => hook("a`@\n"), "`.githooks/a?@?` is new"],
])("%s is a change", async (_, act, change) => {
  const was = await read();
  act();
  expect(hookChanges(was, await read())).toEqual([change]);
});

test("a value cannot pass for the setting it hides", async () => {
  const was = await read();
  git("config", "--unset", "core.hooksPath");
  git("config", "user.name", "x\nfile:.git/config\tcore.hookspath=.githooks");
  expect(hookChanges(was, await read())).toEqual([
    "`core.hookspath` is gone",
    "`user.name` is new",
  ]);
});

test("a worker whose commit would not run the hooks is refused", async () => {
  hook("pre-push", "#!/bin/sh\n", 0o644);
  const why = "`.githooks/pre-push` is missing or not executable";
  await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow(why);
  rmSync(join(repo, ".githooks/pre-push"));
  await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow(why);
  hook("pre-push");
  git("config", "--add", "core.hooksPath", "x");
  await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow("the hooks of `x`");
  git("config", "--unset-all", "core.hooksPath");
  await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow("no tracked directory");
  // Git would look in a directory of that whole name.
  git("config", "core.hooksPath", "x\n.githooks");
  await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow("the hooks of `x");
});

test("a workspace with a repository inside it is refused", async () => {
  Bun.spawnSync(["git", "init", "-q", join(repo, "a/b")], { env: { HOME: home } });
  await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow(
    "a repository inside it: `a/b/.git`",
  );
});

test("a folder or a link to nothing is no hook", async () => {
  for (const target of ["..", "nowhere"]) {
    rmSync(join(repo, ".githooks/pre-push"));
    symlinkSync(target, join(repo, ".githooks/pre-push"));
    await expect(read().then((s) => assertHooks(s, CFG))).rejects.toThrow("pre-push` is missing");
  }
});

test("the first changes are told, what was there before among them", () => {
  const names = Array.from({ length: 30 }, (_, i): [string, string[]] => [`.githooks/${i}`, [""]]);
  const changes = hookChanges(new Map([["core.hookspath", ["a"]]]), new Map(names));
  expect(changes).toHaveLength(11);
  expect(changes[0]).toBe("`core.hookspath` is gone");
  expect(changes.at(-1)).toBe("and 21 more");
});

test("bytes that are no text are told apart", async () => {
  const name = (byte: number) =>
    writeFileSync(join(repo, ".git/more"), Buffer.from([...Buffer.from("[user]\nname = "), byte]));
  git("config", "include.path", "more");
  name(0xff);
  const was = await read();
  name(0xfe);
  expect(hookChanges(was, await read())).toEqual(["`user.name` changed"]);
});

describe("at the commit", () => {
  /** Stands in for pkill: it exits with each of these, and with the last one from then on. */
  const pkill = (...codes: number[]) => {
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "codes"), codes.join("\n"));
    const lines = [
      "#!/bin/bash",
      'echo "$@" >> "$HOME/asked"',
      'n=$(wc -l < "$HOME/asked")',
      'code=$(sed -n "$((n))p" "$HOME/codes")',
      `exit "\${code:-${codes.at(-1)}}"`,
    ];
    writeFileSync(join(home, "bin/pkill"), lines.join("\n"), { mode: 0o755 });
  };
  const asked = async () => (await Bun.file(join(home, "asked")).text()).trim().split("\n");

  test("the worker's processes are ended until none is left", async () => {
    pkill(0, 0, 1);
    expect(await changesAtCommit(pve, vm, CFG, await read())).toEqual([]);
    expect(await asked()).toEqual(Array(3).fill("-KILL -u worker"));
    // Before the last look, not after it.
    expect(commands.at(-3)?.join(" ")).toContain("pkill");
  });

  test("nothing is committed while one is left, or when that cannot be told", async () => {
    pkill(3);
    const was = await read();
    await expect(changesAtCommit(pve, vm, CFG, was)).rejects.toThrow("exited 2");
    rmSync(join(home, "bin"), { recursive: true });
    pkill(0);
    await expect(changesAtCommit(pve, vm, CFG, was)).rejects.toThrow("do not end");
  }, 20_000);

  test("hooks that can no longer be read are a change, a cluster that is away is none", async () => {
    pkill(1);
    const was = await read();
    rmSync(join(repo, ".githooks"), { recursive: true });
    const [change] = await changesAtCommit(pve, vm, CFG, was);
    expect(change).toMatch(/^they can no longer be read: `exited 1: find: .*\.githooks/);
    let asks = 0;
    const away = {
      ...pve,
      post: (path: string, body: object) =>
        ++asks > 1 ? Promise.reject(new Error("no answer")) : pve.post(path, body as never),
    } as PveClient;
    await expect(changesAtCommit(away, vm, CFG, was)).rejects.toThrow("no answer");
  });
});

test("what cannot be read is an error, not a state without hooks", async () => {
  rmSync(join(repo, ".githooks"), { recursive: true });
  const unreadable = read();
  await expect(unreadable).rejects.toThrow("the worker's git hooks cannot be read");
  await expect(unreadable).rejects.not.toThrow("pipefail");
  await expect(unreadable).rejects.toBeInstanceOf(CommandFailed);
  mkdirSync(join(repo, ".githooks"));
  writeFileSync(join(repo, ".git/config"), "[broken");
  await expect(read()).rejects.toThrow("the worker's git hooks cannot be read");
});

test("the config names the directory and at least one hook", async () => {
  const file = new URL("../../../../config/targets/example.yaml", import.meta.url);
  expect(parseHooksConfig(Bun.YAML.parse(await Bun.file(file).text()))).toEqual(CFG);
  for (const dir of [undefined, "", "/etc", "a/../..", "../x", "a b"])
    expect(() => parseHooksConfig({ hooks: { ...CFG, dir } })).toThrow("hooks.dir");
  for (const required of [undefined, [], "pre-commit", ["a/b"], [1]])
    expect(() => parseHooksConfig({ hooks: { ...CFG, required } })).toThrow("hooks.required");
  expect(() => parseHooksConfig(null)).toThrow("hooks.dir");
});
