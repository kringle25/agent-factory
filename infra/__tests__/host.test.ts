/** The commands that reach the dispatcher's host: deploy, context, status, pause and resume. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { $ } from "bun";
import { parseBundle } from "../../packages/context/src/index";
import { versionOf } from "../../packages/dispatcher/src/benchmark";
import { readConfig } from "../cli";
import { casesOf, RESULTS, readBench } from "../dispatcher/bench-config";
import { main as context, triedContext } from "../dispatcher/context";
import { main as deploy } from "../dispatcher/deploy";
import { main as operate } from "../dispatcher/operate";
import { type Answer, type FakeNode, failed, fakeNode, printed } from "./fake-node";

const { dispatcher: host } = (await readConfig("factory.yaml")) as {
  dispatcher: { node: string; ctid: number; operator: { port: number } };
};

let answer: (line: string) => Answer;
let node: FakeNode;
beforeEach(() => {
  answer = () => ({});
  node = fakeNode(({ argv }) => answer(argv.join(" ")));
});
afterEach(() => node[Symbol.dispose]());

test("the operator's words go to the dispatcher's own host, as root there", async () => {
  answer = () => ({ out: '{"paused":[]}\n' });
  expect(await printed(() => operate(["status"]))).toMatchObject({ code: 0, out: '{"paused":[]}' });
  expect(await printed(() => operate(["pause", "the", "forge's", "down"]))).toMatchObject({
    code: 0,
  });
  const [status, pause] = node.calls;
  expect(status).toMatchObject({ node: host.node, stdin: "" });
  expect(status?.argv.slice(0, 4)).toEqual(["pct", "exec", `${host.ctid}`, "--"]);
  const url = `http://127.0.0.1:${host.operator.port}`;
  expect(status?.argv.slice(-2)).toEqual(["GET", `${url}/status`]);
  expect(pause?.stdin).toBe(JSON.stringify({ reason: "the forge's down" }));
  expect(pause?.argv.slice(-2)).toEqual(["POST", `${url}/pause`]);
});

test("a refusal is a failure here too, and no use of it asks nobody", async () => {
  answer = () => ({ code: 22, out: "unauthorized", err: "curl: (22) 401\n" });
  const { code, out, err } = await printed(() => operate(["resume", "p1"]));
  expect([code, out, err.trim()]).toEqual([22, "unauthorized", "curl: (22) 401"]);
  expect((await printed(() => operate(["pause"]))).code).toBe(2);
  expect(node.calls).toHaveLength(1);
});

/** A repo with an origin, whose first commit is merged and whose second is not. */
async function repos(): Promise<{ repo: string; merged: string; own: string; old: string }> {
  const [origin, repo] = [`${node.dir}/origin`, `${node.dir}/repo`];
  await $`git init -q -b main ${origin} && git clone -q ${origin} ${repo}`.quiet();
  const sh = new $.Shell().cwd(repo).env(
    Object.assign({}, process.env, {
      ...{ GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com" },
      ...{ GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" },
    }) as Record<string, string>,
  );
  const commit = async (name: string) => {
    await sh`git add -A && git commit -q -m ${name}`;
    return (await sh`git rev-parse HEAD`.text()).trim();
  };
  const factory = { dispatcher: { node: "n7", ctid: 77, hostname: "d.example.com" } };
  mkdirSync(`${repo}/config`);
  await Bun.write(`${repo}/config/factory.yaml`, JSON.stringify(factory));
  await Bun.write(`${repo}/package.json`, '{"packageManager":"bun@9.8.7"}');
  const old = await commit("old");
  await Bun.write(`${repo}/infra/dispatcher/agent-factory-template-rebuild.timer`, "");
  const merged = await commit("merged");
  await sh`git push -q origin HEAD:release && git -C ${origin} update-ref refs/heads/main release`;
  await Bun.write(`${repo}/config/factory.yaml`, "not this one, nor this checkout");
  const own = await commit("own");
  return { repo, merged, own, old };
}

test("a merged commit is unpacked beside the live release and set up from there", async () => {
  const { repo, merged, own, old } = await repos();
  answer = (line) => ({ out: line.includes("setup.sh") ? "dispatcher host ready\n" : "" });
  const { code, out } = await printed(() => deploy([], repo));
  expect(code).toBe(0);
  expect(out).toContain(`deploying ${merged}`);
  expect(out).toContain("dispatcher host ready");
  const [unpack, setup] = node.calls;
  expect(node.calls).toHaveLength(2);
  // The host's facts come from the commit, whatever this checkout has.
  expect(unpack).toMatchObject({ node: "n7" });
  const release = unpack?.argv.at(-1) ?? "";
  expect(release).toMatch(new RegExp(`^/opt/agent-factory-releases/\\d+-${merged.slice(0, 12)}$`));
  expect(setup?.argv).toEqual([
    ...["pct", "exec", "77", "--"],
    ...["bash", `${release}/infra/dispatcher/setup.sh`, "9.8.7", "d.example.com"],
  ]);

  const refused = await printed(() => deploy([own], repo));
  expect(refused).toMatchObject({ code: 1, err: expect.stringContaining("is not on origin/main") });
  const before = await printed(() => deploy([old], repo));
  expect(before).toMatchObject({ code: 1, err: expect.stringContaining("from before releases") });
  for (const words of [["a", "b"], ["--force"]])
    expect((await printed(() => deploy(words, repo))).code).toBe(2);
  expect(node.calls).toHaveLength(2);
});

test("a commit that did not arrive is not set up, and a setup that fails is said", async () => {
  const { repo } = await repos();
  answer = () => failed("tar: no space left", 2);
  expect(await printed(() => deploy([], repo))).toMatchObject({
    ...{ code: 1, err: expect.stringContaining("no space left") },
  });
  expect(node.calls).toHaveLength(1);
  answer = (line) => (line.includes("setup.sh") ? failed("setup.sh: no", 1) : {});
  expect((await printed(() => deploy([], repo))).code).toBe(1);
});

test("the context goes out only as a person read it, and never with a secret in it", async () => {
  await node.config(() => {});
  const dir = `${node.dir}/config/context`;
  const rule = (text: string) => Bun.write(`${dir}/rules/all.md`, `- ${text}\n`);
  await Bun.write(`${dir}/context.yaml`, JSON.stringify({ rules: { all: ["rules/all.md"] } }));
  await rule("Test it until done.");
  await Bun.write(
    `${dir}/memory/2026-01-02-a.md`,
    "---\ntitle: A thing learned\n---\nRun it from the root.\n",
  );

  const read = await printed(() => context([]));
  expect(read.code).toBe(0);
  expect(read.out).toContain("- Test it until done.");
  expect(read.out).toContain("A thing learned");
  const hash = /--send ([0-9a-f]{64})$/.exec(read.err)?.[1] ?? "";
  expect(read.err).toContain("Nothing was sent");

  expect((await printed(() => context(["--send"]))).code).toBe(2);
  await rule("Test it all until done.");
  const moved = await printed(() => context(["--send", hash]));
  expect(moved).toMatchObject({ code: 1, err: expect.stringContaining("Read it again") });
  await rule(`Use the key ${"AKIA"}${"Q3EGRZ7T2WXNPL5V"} for it.`);
  const secret = await printed(() => context(["--send", hash])).catch((x) => x);
  expect(String(secret.message ?? secret)).toContain("rules/all.md: line 1 looks like a");
  expect(String(secret.message ?? secret)).not.toContain("Q3EGRZ");
  expect(node.calls).toEqual([]);
  await rule("Test it until done.");
  // A note is scanned whole, as the file is: its header is the first three lines.
  const note = `${dir}/memory/2026-01-02-a.md`;
  const noteWas = await Bun.file(note).text();
  await Bun.write(note, `${noteWas}Use ${"AKIA"}${"Q3EGRZ7T2WXNPL5V"} for it.\n`);
  const inNote = await printed(() => context([])).catch((x) => x);
  expect(String(inNote.message ?? inNote)).toContain("memory/2026-01-02-a.md: line 5 looks like a");
  // A class that the target does not have would reach nobody.
  await Bun.write(
    note,
    noteWas.replace("title: A thing learned\n", "title: A thing learned\nclasses: no-such-class\n"),
  );
  const unknown = await printed(() => context([])).catch((x) => x);
  expect(String(unknown.message ?? unknown)).toContain(
    "no-such-class is no ticket class of the target",
  );
  await Bun.write(note, noteWas);
  expect(node.calls).toEqual([]);

  // A results file, even an empty one: the benchmark has begun, so it asks for plays.
  await Bun.write(`${node.dir}/config/${RESULTS}`, JSON.stringify({ played: [], proven: [] }));
  // Nobody has seen the agents work with this.
  const refused = await printed(() => context(["--send", hash]));
  expect(refused.code).toBe(1);
  expect(refused.err).toMatch(/NOT OK: \S+: (was never played|no result with the new [^;]*)/);
  expect(refused.err).toContain(`--try ${hash}`);
  expect(node.calls).toEqual([]);
  expect((await printed(() => context(["--try", hash, "--unplayed"]))).code).toBe(2);
  expect((await printed(() => context(["--try", hash]))).code).toBe(0);
  const [tried] = node.calls.splice(0);
  expect(tried?.argv.at(-2)).toBe(triedContext(hash));

  const { sha256 } = parseBundle(tried?.stdin ?? "");
  const bench = await readBench();
  const [name] = Object.keys(bench.profiles.profiles) as [string];
  const { times } = bench.limits;
  const plays = casesOf(bench, name).flatMap((c) =>
    Array.from({ length: times }, (_, i) => ({
      ...{ case: c.id, was: versionOf(c), at: new Date(i).toISOString() },
      ...{ solved: true, runs: 1, usd: 1, minutes: 1, why: null },
    })),
  );
  const played = [{ profile: name, parts: { ...bench.parts(name), rules: sha256 }, plays }];
  await Bun.write(`${node.dir}/config/${RESULTS}`, JSON.stringify({ played, proven: [] }));
  const sent = await printed(() => context(["--send", hash]));
  expect(sent.code).toBe(0);
  expect(sent.err).toContain(`sent to ${host.node}/${host.ctid}:`);
  expect(sent.err).toContain("The dispatcher reads it when it starts: restart it");
  const [call] = node.calls;
  expect(call?.argv.at(-2)).toBe("/etc/agent-factory/context.md");
  expect(call?.stdin).toContain("- Test it until done.");
  expect(call?.argv.at(-1)).toBe(
    new Bun.CryptoHasher("sha256").update(call?.stdin ?? "").digest("hex"),
  );

  // There is no way past the benchmark.
  expect((await printed(() => context(["--send", hash, "--unplayed"]))).code).toBe(2);
  const anyway = ["--send", hash];
  answer = () => failed("it did not arrive whole", 1);
  const lost = await printed(() => context(anyway));
  expect(lost).toMatchObject({ code: 1, err: expect.stringContaining("it did not arrive whole") });
  node.goDown();
  const e: Error = await printed(() => context(anyway)).catch((x) => x);
  expect(e.message).toContain("It may be there or not.");
  expect(e.message).not.toContain("mktemp");
});

test("the context goes where the dispatcher reads it, as factory.yaml names that", async () => {
  await node.config((f) => {
    (f.dispatcher as unknown as { loop: { context_file: string } }).loop.context_file =
      "/srv/factory/context.md";
  });
  const dir = `${node.dir}/config/context`;
  await Bun.write(`${dir}/context.yaml`, JSON.stringify({ rules: { all: ["rules/all.md"] } }));
  await Bun.write(`${dir}/rules/all.md`, "- Test it until done.\n");
  rmSync(`${node.dir}/config/${RESULTS}`, { force: true });
  const hash = /--send ([0-9a-f]{64})$/.exec((await printed(() => context([]))).err)?.[1] ?? "";
  expect((await printed(() => context(["--send", hash]))).code).toBe(0);
  const paths = node.calls.map((c) => c.argv.at(-2));
  expect(paths).toContain("/srv/factory/context.md");
  expect(paths).not.toContain("/etc/agent-factory/context.md");
});

test("a factory that has played nothing yet sends its first context without a benchmark", async () => {
  await node.config(() => {});
  const dir = `${node.dir}/config/context`;
  await Bun.write(`${dir}/context.yaml`, JSON.stringify({ rules: { all: ["rules/all.md"] } }));
  await Bun.write(`${dir}/rules/all.md`, "- Test it until done.\n");
  rmSync(`${node.dir}/config/${RESULTS}`, { force: true });
  const hash = /--send ([0-9a-f]{64})$/.exec((await printed(() => context([]))).err)?.[1] ?? "";
  const sent = await printed(() => context(["--send", hash]));
  expect(sent.code).toBe(0);
  expect(sent.err).toContain("first context: no case has been proven or played yet");
  expect(sent.err).not.toContain("NOT OK");
  // One call asked the host; the other put it there.
  expect(node.calls.map((c) => c.argv.at(-2))).toContain("/etc/agent-factory/context.md");
  // Only the first: a context already live, or plays not fetched, mean the gate holds.
  const ask = (out: string) => {
    answer = (line) => (line.includes("has-results") ? { out } : {});
    return printed(() => context(["--send", hash]));
  };
  const live = await ask("<!-- agent-factory context 2026-12-01T00:00:00Z sha256:ab -->\n");
  expect(live).toMatchObject({
    code: 1,
    err: expect.stringContaining("a context is live on the host"),
  });
  const played = await ask("has-results\n");
  expect(played).toMatchObject({
    code: 1,
    err: expect.stringContaining("bun run benchmark:fetch first"),
  });
  // What cannot be told is no first context.
  answer = (line) => (line.includes("has-results") ? failed("ssh: no route", 255) : {});
  const lost = await printed(() => context(["--send", hash]));
  expect(lost).toMatchObject({ code: 1, err: expect.stringContaining("could not be told") });
  answer = () => ({});
  // With no profile for any class nothing would use it, and nothing could judge it.
  const profiles = `${node.dir}/config/profiles.yaml`;
  const raw = Bun.YAML.parse(await Bun.file(profiles).text()) as object;
  // A profile whose class has no case is wrong with the cases, not unplayed: it still stops it.
  const [name] = Object.keys((raw as { profiles: object }).profiles) as [string];
  await Bun.write(profiles, JSON.stringify({ ...raw, classes: { "tests-and-docs": [name] } }));
  const caseless = await printed(() => context(["--send", hash]));
  expect(caseless).toMatchObject({
    code: 1,
    err: expect.stringContaining("no case is of a class"),
  });
  await Bun.write(profiles, JSON.stringify({ ...raw, classes: {} }));
  const none = await printed(() => context(["--send", hash]));
  expect(none).toMatchObject({
    code: 1,
    err: expect.stringContaining("no profile works on any ticket class"),
  });
});

test("what the dispatcher leaves to have templates built is what the units wait for", async () => {
  const read = (name: string) => Bun.file(new URL(`../../${name}`, import.meta.url)).text();
  const { workers } = Bun.YAML.parse(await read("config/factory.yaml")) as {
    workers: { template: { rebuild_file: string } };
  };
  const unit = "infra/dispatcher/agent-factory-template-rebuild";
  const wanted = workers.template.rebuild_file;
  expect(await read(`${unit}.path`)).toContain(`\nPathExists=${wanted}\n`);
  // Taken away first, or the service would start again for ever.
  expect(await read(`${unit}.service`)).toContain(`\nExecStartPre=/usr/bin/rm -f ${wanted}\n`);
});
