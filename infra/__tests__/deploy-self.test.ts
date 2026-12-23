/** The host follows main: with a forge of its own, and a setup.sh that only says how it went. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import { Forgejo, git, REPO, TOKEN } from "../../packages/dispatcher/src/__tests__/forgejo";
import {
  type DeployRecord,
  type DeployState,
  readRecords,
} from "../../packages/dispatcher/src/deploys";
import { deploySource, main } from "../dispatcher/deploy-self";
import { type FakeNode, fakeNode, printed } from "./fake-node";

const GREEN = "CI / CI Gate (push)";
const HOUR = 3_600_000;
/** What the real one writes, with the result that the commit has in a file. */
const SETUP = `cd "$(dirname "$0")/../.."
echo "setup $*"
is=$(cat result)
[ "$is" = dies ] && exit 1
[ "$is" = busy ] && exit 75
echo "{\\"at\\":\\"x\\",\\"release\\":\\"$(basename "$PWD")\\",\\"was\\":\\"\\",\\"result\\":\\"$is\\"}" >> DIR/deploys.jsonl
case "$is" in live*) ln -sfn "$PWD" APP ;; *) exit 1 ;; esac
[ "$is" = live ]
`;

let node: FakeNode;
let forge: Forgejo;
let work: string;
let operator: ReturnType<typeof Bun.serve>;
let asked: string[];
let going: string[];
const begins = () => asked.filter((a) => a.startsWith("/deploy/begin"));
const isHeld = () => asked.at(-1)?.startsWith("/deploy/begin");
/** What the operator's endpoint answers instead. */
let refuses: (path: string) => Response | null;
let now: number;
const path = process.env.PATH;

beforeEach(async () => {
  node = fakeNode(() => ({}));
  [asked, going, now, refuses] = [[], [], Date.now(), () => null];
  operator = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      asked.push(`${pathname} ${req.headers.get("authorization")}`);
      return refuses(pathname) ?? Response.json({ going });
    },
  });
  forge = new Forgejo(`${node.dir}/origin`);
  writeFileSync(`${node.dir}/forge-token`, TOKEN);
  writeFileSync(`${node.dir}/operator-token`, "0p3rator-01234");
  await node.config((factory) => {
    const { dispatcher } = factory as unknown as { dispatcher: Record<string, unknown> };
    dispatcher.operator = { port: operator.port, token_file: `${node.dir}/operator-token` };
    dispatcher.deploy = {
      ...{ repo: forge.access.cloneUrl.replace(/\.git$/, ""), branch: "main", check: GREEN },
      ...{ token_file: `${node.dir}/forge-token`, dir: `${node.dir}/deploys` },
    };
  });
  // Linux has one, and not every machine that runs the tests does.
  lock(0);
  process.env.PATH = `${node.dir}/bin:${path}`;
  work = `${node.dir}/work`;
  mkdirSync(`${work}/infra/dispatcher`, { recursive: true });
  mkdirSync(`${work}/config`);
  git(work, "init", "-q", "-b", "main");
  writeFileSync(`${work}/package.json`, '{"packageManager":"bun@1.4.5"}');
  writeFileSync(
    `${work}/config/factory.yaml`,
    "dispatcher: { node: pve, ctid: 1, hostname: factory.example }\n",
  );
  const setup = SETUP.replace("DIR", `${node.dir}/deploys`).replace("APP", `${node.dir}/app`);
  writeFileSync(`${work}/infra/dispatcher/setup.sh`, setup);
  const base = commit("live");
  mkdirSync(`${node.dir}/releases/1-${base.slice(0, 12)}`, { recursive: true });
  symlinkSync(`${node.dir}/releases/1-${base.slice(0, 12)}`, `${node.dir}/app`);
});
afterEach(async () => {
  process.env.PATH = path;
  forge.stop();
  await operator.stop(true);
  node[Symbol.dispose]();
});

const lock = (code: number) =>
  writeFileSync(`${node.dir}/bin/flock`, `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
/** Puts a commit on main whose deployment ends like this, and whose CI said that. */
function commit(result: string, ci?: string): string {
  writeFileSync(`${work}/result`, result);
  git(work, "add", "-A");
  git(work, "commit", "-q", "--allow-empty", "-m", result);
  git(work, "push", "-q", `${node.dir}/origin`, "+HEAD:main");
  const sha = git(work, "rev-parse", "HEAD");
  if (ci) says(sha, ci);
  return sha;
}
const says = (sha: string, status: string) =>
  forge.statuses.push({
    id: forge.statuses.length + 1,
    ...{ context: GREEN, status, target_url: "", sha },
  });
const look = async () => {
  const run = await printed(() =>
    main([], {
      ...{ app: `${node.dir}/app`, releases: `${node.dir}/releases`, lock: `${node.dir}/lock` },
      now: () => now,
    }),
  );
  return { ...run, is: (await Bun.file(`${node.dir}/deploys/now.json`).json()) as DeployState };
};
const releases = () => readdirSync(`${node.dir}/releases`).map((r) => r.replace(/^\d+-/, ""));
const records = async () =>
  (await readRecords(`${node.dir}/deploys`)).map((r: DeployRecord) => r.result);
const TO_OPERATOR = " Bearer 0p3rator-01234";

test("setup.sh writes and reads where the config says", async () => {
  const at = (path: string) => Bun.file(new URL(`../../${path}`, import.meta.url)).text();
  const { dispatcher } = Bun.YAML.parse(await at("config/factory.yaml")) as {
    dispatcher: { deploy: { dir: string; token_file: string } };
  };
  const setup = await at("infra/dispatcher/setup.sh");
  expect(setup).toContain(`\nDEPLOYS=${dispatcher.deploy.dir}\n`);
  expect(setup).toContain(`chmod 0600 ${dispatcher.deploy.token_file}\n`);
});

test("it takes no argument", async () => {
  expect(await printed(() => main(["x"]))).toMatchObject({ code: 2 });
});

test("where nothing is newer, nothing is done", async () => {
  const { code, out, err, is } = await look();
  expect([code, out, err, is.commit, is.waiting, is.problem]).toEqual([
    0,
    "",
    "",
    null,
    null,
    null,
  ]);
  expect(is.at).toBe(new Date(now).toISOString());
  expect(begins()).toEqual([]);
});

test("a green commit goes live, set up from its own files", async () => {
  const sha = commit("live", "success");
  const { code, is } = await look();
  expect([code, is.waiting, is.problem]).toEqual([0, null, null]);
  expect(releases()).toContain(sha.slice(0, 12));
  expect(await Bun.file(`${node.dir}/app/result`).text()).toBe("live");
  expect(await records()).toEqual(["began", "live"]);
  expect(asked).toEqual([`/deploy/begin${TO_OPERATOR}`, `/deploy/end${TO_OPERATOR}`]);
  // It is the live one now.
  expect((await look()).is.commit).toBeNull();
  expect(await records()).toEqual(["began", "live"]);
});

test("the newest green one goes live, also below one that is still in CI", async () => {
  commit("live", "success");
  const green = commit("live", "success");
  commit("live", "pending");
  expect((await look()).code).toBe(0);
  expect(await Bun.file(`${node.dir}/app/package.json`).exists()).toBe(true);
  expect(releases().sort()).toEqual(
    [...releases().filter((r) => r !== green.slice(0, 12)), green.slice(0, 12)].sort(),
  );
  expect(releases()).toHaveLength(2);
});

test("one in CI is waited for, and one that failed there is a problem", async () => {
  const sha = commit("live");
  expect(await look()).toMatchObject({
    code: 0,
    is: { waiting: `${sha} is in CI`, problem: null },
  });
  says(sha, "failure");
  const red = await look();
  expect(red).toMatchObject({ code: 1, is: { problem: `${sha} did not pass CI`, commit: sha } });
  expect(red.err).toContain("did not pass CI");
  // Said once, and not every two minutes.
  expect((await look()).err).toBe("");
  expect(releases()).toHaveLength(1);
  expect(begins()).toEqual([]);
});

test("one whose CI was cancelled for a newer commit is not a problem while that one is in CI", async () => {
  // A merge right after another: the forge cancels the first one's run, which reads as failed.
  const red = commit("live", "failure");
  const newer = commit("live", "pending");
  // Waited for, but the red one is named, so that a newer one whose CI never comes cannot hide it.
  expect(await look()).toMatchObject({
    code: 0,
    is: { waiting: `${newer} is in CI, after ${red} did not pass`, problem: null },
  });
});

test("a red one below newer ones whose CI never comes is a problem after three hours, however many merge", async () => {
  commit("live", "failure");
  const second = commit("live", "pending");
  expect((await look()).code).toBe(0);
  now += 2 * HOUR;
  // Another merge, which has the forge cancel the run of the one before: the red one below
  // is another commit now, and it is still the same wait.
  const newest = commit("live", "pending");
  says(second, "failure");
  const red = second;
  expect((await look()).code).toBe(0);
  now += 2 * HOUR;
  const late = await look();
  expect(late.code).toBe(1);
  expect(late.is.problem).toContain(`${newest} is in CI, after ${red} did not pass`);
});

test("another check that passed does not stand in for the one that counts", async () => {
  const sha = commit("live");
  forge.statuses.push({
    id: 1,
    context: "CI / Checks (push)",
    status: "success",
    target_url: "",
    sha,
  });
  expect((await look()).is.waiting).toBe(`${sha} is in CI`);
});

test("a run that is going is waited for, with a problem when that takes too long", async () => {
  const sha = commit("live", "success");
  going = ["ENG-1"];
  const since = new Date(now).toISOString();
  const waiting = "runs: ENG-1 is being worked on";
  expect(await look()).toMatchObject({ code: 0, is: { commit: sha, waiting, since } });
  now += 5 * HOUR;
  expect(await look()).toMatchObject({ code: 0, is: { since, problem: null } });
  now += 2 * HOUR;
  const problem = `${waiting}, and that since ${since}`;
  expect(await look()).toMatchObject({ code: 1, is: { since, problem, waiting } });
  // New runs are kept back all that time.
  expect(asked.filter((a) => a.startsWith("/deploy/end"))).toEqual([]);
  expect(await records()).toEqual([]);
  going = [];
  expect((await look()).code).toBe(0);
  expect(await records()).toEqual(["began", "live"]);
});

test("new runs are let in again when the commit that waited is not green any more", async () => {
  const sha = commit("live", "success");
  going = ["ENG-1"];
  await look();
  says(sha, "failure");
  await look();
  expect(asked.at(-1)).toStartWith("/deploy/end");
});

test("new runs are let in again whatever goes wrong while they are kept back", async () => {
  const sha = commit("live", "success");
  going = ["ENG-1"];
  await look();
  expect(isHeld()).toBe(true);
  // The forge is down, and the next time the commit is not green any more.
  forge.instead.push(() => new Response("no", { status: 500 }));
  expect((await look()).code).toBe(1);
  expect(isHeld()).toBe(false);
  // What the last look left cannot be read.
  await look();
  expect(isHeld()).toBe(true);
  writeFileSync(`${node.dir}/deploys/now.json`, "{");
  says(sha, "failure");
  await look();
  expect(isHeld()).toBe(false);
});

test("also when the commit cannot be unpacked", async () => {
  writeFileSync(`${work}/package.json`, "{}");
  commit("live", "success");
  expect((await look()).code).toBe(1);
  expect(isHeld()).toBe(false);
});

test("a pause that cannot be taken back is a problem, and is taken back later", async () => {
  const sha = commit("live", "success");
  going = ["ENG-1"];
  await look();
  says(sha, "failure");
  refuses = (path) => (path === "/deploy/end" ? new Response("no", { status: 500 }) : null);
  expect(await look()).toMatchObject({
    code: 1,
    is: { problem: expect.stringContaining("new runs may still be kept back") },
  });
  refuses = () => null;
  expect(await look()).toMatchObject({ is: { problem: `${sha} did not pass CI` } });
});

test("an answer that does not say which runs are going is no go", async () => {
  commit("live", "success");
  refuses = (path) => (path === "/deploy/begin" ? Response.json({}) : null);
  expect((await look()).code).toBe(1);
  expect(await records()).toEqual([]);
});

test("a check that never comes is a problem after a while, also when main goes on", async () => {
  const sha = commit("live");
  expect((await look()).code).toBe(0);
  now += 2 * HOUR;
  const later = commit("live");
  expect((await look()).code).toBe(0);
  now += 2 * HOUR;
  const { code, is } = await look();
  expect([code, is.problem]).toEqual([1, expect.stringContaining(`${later} is in CI, and that`)]);
  expect(sha).not.toBe(later);
});

test("without a dispatcher there is no run to wait for, and a pause that it left is said", async () => {
  commit("live", "success");
  await operator.stop(true);
  // The pause is in the state file, where the next dispatcher finds it.
  const problem = expect.stringContaining("new runs may still be kept back");
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  expect(await records()).toEqual(["began", "live"]);
});

test("a pause that somebody else's setup left is taken back", async () => {
  // Killed in its smoke test; there is nothing newer to deploy.
  await look();
  expect(asked.at(-1)).toStartWith("/deploy/end");
});

test("a person who goes back to an older one keeps it, until there is a newer commit", async () => {
  const sha = commit("live", "success");
  await look();
  const old = readdirSync(`${node.dir}/releases`).find((r) => r.startsWith("1-")) as string;
  symlinkSync(`${node.dir}/releases/${old}`, `${node.dir}/back`);
  renameSync(`${node.dir}/back`, `${node.dir}/app`);
  const waiting = `${old.slice(2)} is live, since somebody went back to it from ${sha}`;
  expect(await look()).toMatchObject({ code: 0, is: { commit: sha, waiting } });
  expect(await records()).toEqual(["began", "live"]);
  commit("live", "success");
  expect(await look()).toMatchObject({ code: 0, is: { waiting: null } });
  expect(await records()).toEqual(["began", "live", "began", "live"]);
});

test("one that went live before there were records is remembered too", async () => {
  // Only that somebody went back from it is on record.
  const sha = commit("live", "success");
  const [old = ""] = readdirSync(`${node.dir}/releases`);
  const back = { at: "x", release: old, was: `2-${sha.slice(0, 12)}`, result: "live" };
  mkdirSync(`${node.dir}/deploys`);
  writeFileSync(`${node.dir}/deploys/deploys.jsonl`, `${JSON.stringify(back)}\n`);
  expect((await look()).is.waiting).toContain("somebody went back to it");
});

test("one that is live and whose setup ended with an error is said until that is mended", async () => {
  const sha = commit("live_with_error", "success");
  const problem = `${sha.slice(0, 12)} is live, but its setup ended with an error`;
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  commit("live", "success");
  expect(await look()).toMatchObject({ code: 0, is: { problem: null } });
});

test("one that is live and whose setup was cut off is said", async () => {
  const sha = commit("live", "success");
  await look();
  const file = `${node.dir}/deploys/deploys.jsonl`;
  const [began] = (await Bun.file(file).text()).split("\n");
  writeFileSync(file, `${began}\n`);
  const problem = `${sha.slice(0, 12)} is live, but its setup was cut off`;
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
});

test("a record that cannot be read is a problem, and nothing is deployed on it", async () => {
  commit("taken_back", "success");
  await look();
  const file = `${node.dir}/deploys/deploys.jsonl`;
  writeFileSync(file, `{"at":"\n${await Bun.file(file).text()}`);
  const { code, is } = await look();
  expect([code, is.problem]).toEqual([1, expect.stringContaining("line 1 of")]);
  expect(readdirSync(`${node.dir}/releases`)).toHaveLength(2);
});

test("one that is taken back is a problem, and is not tried again", async () => {
  const sha = commit("taken_back", "success");
  const problem = `${sha}: it did not hold, so the release before is live again`;
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  expect(await records()).toEqual(["began", "taken_back"]);
  // The next one is.
  commit("live", "success");
  expect((await look()).code).toBe(0);
});

test("a host between releases is said", async () => {
  commit("between", "success");
  expect((await look()).is.problem).toContain("the host is between releases");
});

test("one that could not be set up is tried three times, with more time each time", async () => {
  const sha = commit("dies", "success");
  for (const [tried, minutes] of [
    [1, 15],
    [2, 30],
  ] as const) {
    const at = new Date(now + minutes * 60_000).toISOString();
    const waiting = `${sha} could not be set up, and is tried again at ${at}`;
    expect(await look()).toMatchObject({ code: 0, is: { waiting } });
    now += (minutes - 1) * 60_000;
    expect(await look()).toMatchObject({ code: 0, is: { waiting } });
    expect(await records()).toHaveLength(tried);
    now += 60_000;
  }
  const problem = `${sha}: it could not be set up in 3 tries`;
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  expect(await look()).toMatchObject({ code: 1, is: { problem } });
  expect(await records()).toEqual(["began", "began", "began"]);
  expect(begins()).toHaveLength(3);
  expect(isHeld()).toBe(false);
});

test("a try that took long still leaves time until the next one", async () => {
  const sha = commit("refused", "success");
  const began = { at: new Date(now).toISOString(), was: "x" };
  const release = `1-${sha.slice(0, 12)}`;
  const ended = { ...began, at: new Date(now + 20 * 60_000).toISOString() };
  mkdirSync(`${node.dir}/deploys`);
  writeFileSync(
    `${node.dir}/deploys/deploys.jsonl`,
    [
      { ...began, release, result: "began" },
      { ...ended, release, result: "refused" },
    ]
      .map((r) => `${JSON.stringify(r)}\n`)
      .join(""),
  );
  now += 21 * 60_000;
  expect((await look()).is.waiting).toContain("could not be set up, and is tried again");
  expect(await records()).toEqual(["began", "refused"]);
});

test("one that met somebody else's setup has not been tried", async () => {
  commit("busy", "success");
  for (const _ of [1, 2, 3, 4])
    expect(await look()).toMatchObject({ code: 0, is: { waiting: "somebody is deploying" } });
  expect(isHeld()).toBe(false);
});

test("a release that main does not have is left alone until it does", async () => {
  const mine = `${node.dir}/releases/2-0123456789ab`;
  mkdirSync(mine);
  Bun.spawnSync(["ln", "-sfn", mine, `${node.dir}/app`]);
  commit("live", "success");
  const { code, is } = await look();
  expect([code, is.waiting]).toEqual([0, expect.stringContaining("0123456789ab is live")]);
  expect(await records()).toEqual([]);
  // Merged under another name, or forgotten.
  now += 25 * HOUR;
  expect(await look()).toMatchObject({
    code: 1,
    is: { problem: expect.stringContaining("and that since") },
  });
});

test("a person who deploys right now comes first, and a lock that fails is no person", async () => {
  commit("live", "success");
  lock(75);
  expect(await look()).toMatchObject({ code: 0, is: { waiting: "somebody is deploying" } });
  now += 2 * HOUR;
  expect((await look()).code).toBe(1);
  lock(127);
  const { code, err } = await look();
  expect([code, err]).toEqual([1, expect.stringContaining("flock failed")]);
  expect(await records()).toEqual([]);
});

test("a forge that cannot be asked is a problem, and no secret is in what it says", async () => {
  forge.instead.push(() => new Response("no", { status: 500 }));
  const { code, is, err } = await look();
  expect([code, is.problem]).toEqual([
    1,
    expect.stringContaining("look for a newer commit failed"),
  ]);
  expect(err).not.toContain(TOKEN);
  expect(existsSync(`${node.dir}/deploys/repo.git`)).toBe(true);
  expect(basename(REPO)).toBe("app");
});

test("the factory's own repo is asked through its own forge's API: GitHub's, or a Forgejo's", () => {
  expect(deploySource("https://github.com/acme/agent-factory")).toEqual([
    "github",
    {
      api: "https://api.github.com",
      repo: "acme/agent-factory",
      cloneUrl: "https://github.com/acme/agent-factory.git",
    },
  ]);
  expect(deploySource("https://git.example.com/acme/agent-factory.git")).toEqual([
    "forgejo",
    {
      api: "https://git.example.com/api/v1",
      repo: "acme/agent-factory",
      cloneUrl: "https://git.example.com/acme/agent-factory.git",
    },
  ]);
});

test("a repo address with a slash at the end is the same repo", () => {
  expect(deploySource("https://github.com/acme/agent-factory/")[1].repo).toBe("acme/agent-factory");
});
