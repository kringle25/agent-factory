/** The command that runs every live proof: here with short scripts in their place. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import {
  beginProofs,
  isQuick,
  leaveProofs,
  type ProofsResult,
  parseProofsConfig,
} from "../../packages/dispatcher/src/proofs";
import { acquireLock } from "../../packages/dispatcher/src/proxmox/template-build";
import { openDb, Store } from "../../packages/dispatcher/src/store";
import { ROOT } from "../cli";
import { main, PROOFS } from "../dispatcher/prove-all";
import { type FakeNode, fakeNode, printed } from "./fake-node";

const STORE = new URL("packages/dispatcher/src/store.ts", ROOT).pathname;
type Proof = [name: string, cmd: string[]];

let node: FakeNode;
let store: Store;
let close: () => void;
beforeEach(async () => {
  node = fakeNode(() => ({}));
  await node.config((factory) => {
    const f = factory as unknown as {
      dispatcher: Record<string, unknown>;
      workers: { template: Record<string, unknown> };
    };
    f.dispatcher.state_file = `${node.dir}/state.sqlite`;
    f.dispatcher.proofs = {
      ...{ file: `${node.dir}/proofs/last.json`, max_age_hours: 30 },
      ...{ wait_minutes: 1, limit_minutes: 1 },
    };
    f.workers.template.lock_file = `${node.dir}/template.lock`;
    f.workers.template.rebuild_file = `${node.dir}/rebuild.wanted`;
  });
  const db = openDb(`${node.dir}/state.sqlite`);
  store = new Store(db);
  close = () => db.close();
});
afterEach(() => {
  close();
  node[Symbol.dispose]();
});

const script = (name: string, code = ""): Proof => {
  writeFileSync(`${node.dir}/${name}.ts`, code);
  return [name, [`${node.dir}/${name}.ts`]];
};
const runs = (proofs: Proof[], o: { minuteMs?: number; app?: string; own?: string } = {}) =>
  printed(() =>
    main([], { proofs: Object.fromEntries(proofs), app: "/nowhere", everyMs: 10, ...o }),
  );
const kept = async () =>
  (await Bun.file(`${node.dir}/proofs/last.json`).json()) as {
    going: { release: string; until: string } | null;
    last: ProofsResult;
  };
const last = async () => {
  const is = await kept();
  expect(is.going).toBeNull();
  return is.last;
};

test("every proof that a person could start is one of them, and its file is there", async () => {
  const { scripts } = (await Bun.file(new URL("package.json", ROOT)).json()) as {
    scripts: Record<string, string>;
  };
  const known = Object.entries(scripts).filter(([name]) => name.endsWith(":prove"));
  const files = Object.values(PROOFS).map(([file]) => file as string);
  expect(known.length).toBeGreaterThan(0);
  for (const [, cmd] of known) expect(files).toContain(cmd.split(" ")[1] as string);
  for (const file of files) expect(existsSync(new URL(file, ROOT))).toBe(true);
  // Each CLI, for its calls and for a whole run.
  expect(Object.keys(PROOFS)).toEqual([
    ...[
      "classes",
      "bot",
      "access",
      "workers",
      "graph",
      "staging",
      "agent claude-code",
      "agent codex",
      "agent opencode",
    ],
    ...["steps claude-code", "steps codex", "steps opencode"],
    ...["attacks claude-code", "attacks codex", "attacks opencode"],
  ]);
});

test("they run in turn while nothing new starts, and what they found is kept", async () => {
  const seen = `${node.dir}/seen`;
  const proof = (name: string, code = "") =>
    script(
      name,
      `import { appendFileSync } from "node:fs";
       import { openDb, Store } from ${JSON.stringify(STORE)};
       const { pauses } = new Store(openDb("${node.dir}/state.sqlite")).overview(0);
       const by = pauses.map((p) => p.source);
       appendFileSync("${seen}", "${name} " + by + " " + process.env.TMPDIR + "\\n");
       ${code}`,
    );
  const ok = await runs([proof("one"), proof("two")]);
  expect([ok.code, ok.out]).toEqual([0, expect.stringContaining("all 2 live proofs hold")]);
  const tmp = `${node.dir}/proofs/tmp`;
  expect(await Bun.file(seen).text()).toBe(`one live-proofs ${tmp}\ntwo live-proofs ${tmp}\n`);
  expect(store.pauses()).toEqual([]);
  expect(await last()).toMatchObject({ why: null, proofs: [{ holds: true }, { holds: true }] });

  // One that fails does not keep the next from running, and is told.
  store.pause("operator", "mine");
  writeFileSync(`${tmp}/old`, "");
  const bad = await runs([
    proof(
      "three",
      `console.log("FAILS: it");
       for (let i = 0; i < 40; i++) console.log("line", i);
       console.error("why");
       process.exitCode = 1;`,
    ),
    proof("four"),
  ]);
  expect(bad.code).toBe(1);
  expect(bad.out).toContain("FAILS: it");
  expect(bad.err).toContain("why");
  const { proofs } = await last();
  expect(proofs.map((p) => p.holds)).toEqual([false, true]);
  // Its last lines, and whatever said what failed.
  const said = proofs[0]?.said ?? [];
  expect([said.length, said[0]]).toEqual([31, "FAILS: it"]);
  expect(said).not.toContain("line 5");
  // Only its own pause is taken back, and what the last ones kept is gone.
  expect(store.pauses().map((p) => p.source)).toEqual(["operator"]);
  expect(readdirSync(tmp)).toEqual([]);
});

test("a proof that takes too long is ended with what it started", async () => {
  const pid = `${node.dir}/pid`;
  const slow = script(
    "slow",
    `const p = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "inherit", "inherit"] });
     await Bun.write("${pid}", String(p.pid));
     await p.exited;`,
  );
  expect((await runs([slow], { minuteMs: 1_500 })).code).toBe(1);
  expect((await last()).proofs[0]?.said).toEqual([
    "its time was over; its worker may still be there (worker:list)",
  ]);
  const left = Number(await Bun.file(pid).text());
  expect(left).toBeGreaterThan(0);
  expect(() => process.kill(left, 0)).toThrow("ESRCH");
});

test("it waits for a run and for a template build, and says so when they do not end", async () => {
  const free = await acquireLock(`${node.dir}/template.lock`);
  const one = script("one");
  const going = runs([one]);
  while (store.pauses().length === 0) await Bun.sleep(5);
  expect((await kept()).going?.release).toBe(basename(ROOT.pathname));
  free();
  const { code, out } = await going;
  expect([code, out]).toEqual([0, expect.stringContaining("all 1 live proofs hold")]);

  store.enqueue({ ticket: "AB-1", target: "t", class: "c" });
  expect(store.claim({ owner: "w", leaseMs: 60_000, limit: 1 })).not.toBeNull();
  const never = await runs([one], { minuteMs: 100 });
  expect(never.code).toBe(1);
  expect(never.out).toContain("waiting: AB-1 is being worked on");
  expect(never.out).toContain("LIVE PROOFS FAILED: AB-1 is being worked on");
  expect(await last()).toMatchObject({ why: "AB-1 is being worked on", proofs: [] });
  expect(store.pauses()).toEqual([]);
});

// After a deploy, only those that need no agent, and no work waits for them.
test("quick ones run beside a run, pause nothing, and keep what the agents' said and when", async () => {
  const seen = `${node.dir}/seen`;
  const proof = (name: string, file: string, fails = false) => {
    writeFileSync(
      `${node.dir}/${file}.ts`,
      `import { appendFileSync } from "node:fs";
       import { openDb, Store } from ${JSON.stringify(STORE)};
       const { pauses } = new Store(openDb("${node.dir}/state.sqlite")).overview(0);
       appendFileSync("${seen}", "${name} [" + pauses.map((p) => p.source) + "]\\n");
       ${fails ? "process.exitCode = 1;" : ""}`,
    );
    return [name, [`${node.dir}/${file}.ts`]] as Proof;
  };
  const all = [proof("classes", "c"), proof("agent claude-code", "a")];
  const full = await runs(all);
  expect(full.code).toBe(0);
  const whole = await last();
  expect(whole.full).toBe(whole.ended);

  // A run goes on, which the whole set would wait for.
  store.enqueue({ ticket: "AB-1", target: "t", class: "c" });
  expect(store.claim({ owner: "w", leaseMs: 60_000, limit: 1 })).not.toBeNull();
  writeFileSync(seen, "");
  const quick = await printed(() =>
    main(["quick"], {
      proofs: Object.fromEntries([proof("classes", "c", true), all[1] as Proof]),
      app: "/nowhere",
      everyMs: 10,
    }),
  );
  expect(quick.code).toBe(1);
  // Only the quick one ran, and nothing was paused while it did.
  expect(await Bun.file(seen).text()).toBe("classes []\n");
  expect(store.pauses()).toEqual([]);
  const now = await last();
  expect(now.proofs.map((p) => [p.name, p.holds])).toEqual([
    ["classes", false],
    ["agent claude-code", true],
  ]);
  // The agents' age is still that of the whole run.
  expect(now.full).toBe(whole.ended);
  expect(now.ended >= whole.ended).toBe(true);
});

test("a template build that waits or is wanted goes first: no proof starts, quick or whole", async () => {
  const ran = `${node.dir}/ran`;
  // Named as a quick one, so the quick set runs it too.
  const one: Proof = [
    "classes",
    script("c", `require("node:fs").appendFileSync("${ran}", "c\\n");`)[1],
  ];
  // The unit took the request away as it began, so only the build's waiting file says so.
  const waiting = `${node.dir}/template.lock.waiting`;
  const wanted = `${node.dir}/rebuild.wanted`;
  const cases: [string[], string, string][] = [
    [[], waiting, `${process.pid}\n`],
    [["quick"], waiting, `${process.pid}\n`],
    [["quick"], wanted, "too old\n"],
  ];
  for (const [argv, file, text] of cases) {
    writeFileSync(file, text);
    writeFileSync(ran, "");
    const going = printed(() =>
      main(argv, { proofs: Object.fromEntries([one]), app: "/nowhere", everyMs: 10 }),
    );
    await Bun.sleep(300);
    expect(await Bun.file(ran).text()).toBe("");
    rmSync(file);
    const { code, out } = await going;
    expect(out).toMatch(/waiting: a template (build waits for the lock|rebuild is wanted)/);
    expect([argv, code, await Bun.file(ran).text()]).toEqual([argv, 0, "c\n"]);
  }
}, 20_000);

test("a waiting file whose build has died holds nothing back", async () => {
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  writeFileSync(`${node.dir}/template.lock.waiting`, `${dead.pid}\n`);
  const { code } = await runs([script("one")]);
  expect(code).toBe(0);
});

test("it waits for a run whose worker has died, since another carries it on", async () => {
  // An hour ago, for a minute: no sleep, for a slow machine outlasts any short lease.
  const db = openDb(`${node.dir}/state.sqlite`);
  const then = new Store(db, () => Date.now() - 3_600_000);
  then.enqueue({ ticket: "AB-1", target: "t", class: "c" });
  const lease = then.claim({ owner: "w", leaseMs: 60_000, limit: 1 });
  if (!lease) throw new Error("no lease");
  then.startRun(lease, "1b671a64-40d5-491e-99b0-da01ff1f3341", "p");
  db.close();
  const never = await runs([script("one")], { minuteMs: 100 });
  expect([never.code, never.out]).toEqual([1, expect.stringContaining("AB-1 is being worked on")]);
});

test("a build that begins between two proofs is waited for as well", async () => {
  const at = (name: string) => `${node.dir}/${name}.told`;
  const first = script(
    "one",
    `await Bun.write("${at("first")}", "");
     while (!(await Bun.file("${at("second")}").exists())) await Bun.sleep(2);`,
  );
  const going = runs([first, script("two")], { minuteMs: 5_000 });
  while (!existsSync(at("first"))) await Bun.sleep(2);
  const free = await acquireLock(`${node.dir}/template.lock`);
  await Bun.write(at("second"), "");
  const { code, out } = await going;
  free();
  expect([code, out]).toEqual([1, expect.stringContaining("another template build is running")]);
  expect((await last()).proofs.map((p) => p.name)).toEqual(["one"]);
}, 20_000);

test("proofs that were killed or broke off count as failed, and pause nothing any more", async () => {
  expect((await runs([script("one")])).code).toBe(0);
  const file = new URL("infra/dispatcher/prove-all.ts", ROOT).pathname;
  const code = `const { main } = await import("${file}");
    const proofs = { slow: ["-e", "await Bun.sleep(5000)"] };
    await main([], { proofs, app: "/nowhere", everyMs: 10 });`;
  const p = Bun.spawn([process.execPath, "-e", code], { env: process.env, stdout: "pipe" });
  const out = p.stdout.getReader();
  let said = "";
  while (!said.includes("== slow")) {
    const { value, done } = await out.read();
    if (done) throw new Error(`it ended: ${said}`);
    said += new TextDecoder().decode(value);
  }
  // A clean-up beside them, as at a start of the dispatcher, leaves them alone.
  const beside = await printed(() => main(["resume"]));
  expect([beside.code, beside.out]).toEqual([
    0,
    expect.stringContaining("other live proofs or a play"),
  ]);
  expect(store.pauses()).toHaveLength(1);
  expect((await kept()).going).not.toBeNull();
  p.kill("SIGKILL");
  await p.exited;
  expect((await printed(() => main(["resume"]))).code).toBe(0);
  expect(store.pauses()).toEqual([]);
  expect(await last()).toMatchObject({ why: "they were ended before they were done", proofs: [] });

  // What cannot even be started.
  await expect(runs([["none", ["\0"]]])).rejects.toThrow();
  expect((await last()).why).toBeTruthy();
  expect(store.pauses()).toEqual([]);
});

test("the service has what keeps a night without proofs from going unseen", async () => {
  const unit = async (name: string) => {
    const text = await Bun.file(new URL(`infra/dispatcher/agent-factory-${name}`, ROOT)).text();
    return new Map([...text.matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]] as const));
  };
  const service = await unit("live-proofs.service");
  const run = service.get("ExecStart") as string;
  expect(service.get("Type")).toBe("oneshot");
  expect(service.get("ExecStopPost")).toBe(`${run} resume`);
  expect((await unit("dispatcher.service")).get("ExecStartPre")).toBe(`-${run} resume`);
  const raw = await Bun.file(new URL("config/factory.yaml", ROOT)).text();
  const { dispatcher, workers } = Bun.YAML.parse(raw) as {
    dispatcher: { proofs: unknown };
    workers: { run: { max_run_minutes: number } };
  };
  const { waitMinutes, limitMinutes } = parseProofsConfig(dispatcher.proofs);
  // A run that may go on for longer than the proofs wait makes them miss their night.
  expect(waitMinutes).toBeGreaterThanOrEqual(workers.run.max_run_minutes);
  // systemd would end them in the middle.
  const hours = Number(service.get("TimeoutStartSec")?.match(/^(\d+)h$/)?.[1]);
  expect(hours * 60).toBeGreaterThan(waitMinutes + Object.keys(PROOFS).length * limitMinutes);
  const timer = await unit("live-proofs.timer");
  expect(timer.get("OnCalendar")).toStartWith("*-*-* ");
  expect(timer.get("Persistent")).toBe("true");
  // After a deploy only those that need no agent, which hold no work back; cleared up the same way.
  const quick = await unit("quick-proofs.service");
  expect(quick.get("ExecStart")).toBe(`${run} quick`);
  expect(quick.get("ExecStopPost")).toBe(`${run} resume`);
  const quickHours = Number(quick.get("TimeoutStartSec")?.match(/^(\d+)h$/)?.[1]);
  const quickOnes = Object.keys(PROOFS).filter(isQuick).length;
  expect(quickHours * 60).toBeGreaterThan(waitMinutes + quickOnes * limitMinutes);
});

test("two do not run at once, and a pause that one left is taken back", async () => {
  mkdirSync(`${node.dir}/proofs`);
  const told = `${node.dir}/proofs/last.json.waiting`;
  const free = await acquireLock(`${node.dir}/proofs/lock`);
  store.pause("live-proofs", "the first one's");
  const refused = runs([script("one")], { minuteMs: 100 });
  await expect(refused).rejects.toThrow(/other live proofs or a play of the benchmark are running/);
  // The first one's pause stays its own.
  expect(store.pauses()).toHaveLength(1);
  // That their turn did not come is a result, but not while others are going.
  expect((await last()).why).toContain("a play of the benchmark are running");
  const going = { release: "r", until: "2999-01-01T00:00:00.000Z" };
  await beginProofs(`${node.dir}/proofs/last.json`, going);
  await expect(runs([script("one")], { minuteMs: 100 })).rejects.toThrow(/are running/);
  expect((await kept()).going).toEqual(going);
  await leaveProofs(`${node.dir}/proofs/last.json`);
  rmSync(told);
  // With time left they wait for it: a play of the benchmark ends before long.
  const waiting = runs([script("one")]);
  for (let i = 0; i < 500 && !existsSync(told); i++) await Bun.sleep(2);
  // It says so for a short time, and again: one that was killed does not count for long.
  const says = async () => (await Bun.file(told).json()) as { release: string; until: string };
  const { release, until } = await says();
  expect(release).toBe(basename(ROOT.pathname));
  expect(Date.parse(until) - Date.now()).toBeLessThanOrEqual(10 * 10);
  for (let i = 0; i < 500 && (await says()).until === until; i++) await Bun.sleep(2);
  expect((await says()).until).not.toBe(until);
  expect(store.pauses()[0]?.reason).toBe("the first one's");
  store.resume("live-proofs");
  free();
  expect(await waiting).toMatchObject({ code: 0, out: expect.stringContaining("waiting: other") });
  expect((await printed(() => main(["resume"]))).code).toBe(0);
  expect(store.pauses()).toEqual([]);
  expect((await printed(() => main(["resume"]))).out).toBe("");
  for (const bad of [["now"], ["resume", "x"]])
    expect((await printed(() => main(bad))).code).toBe(2);
});

test("a lock that cannot be taken at all is not waited for", async () => {
  // A folder is no file that sqlite opens.
  mkdirSync(`${node.dir}/proofs/lock`, { recursive: true });
  await expect(runs([script("one")])).rejects.toThrow(/unable to open/);
  expect((await last()).why).toContain("unable to open");
  expect(existsSync(`${node.dir}/proofs/last.json.waiting`)).toBe(false);
  rmSync(`${node.dir}/proofs/lock`, { recursive: true });
  mkdirSync(`${node.dir}/template.lock`);
  await expect(runs([script("one")])).rejects.toThrow(/unable to open/);
  expect((await last()).why).toContain("unable to open");
  expect(store.pauses()).toEqual([]);
});

test("a release that went live meanwhile gets its own", async () => {
  const [app, own, live] = ["app", "releases/1", "releases/2"].map((d) => `${node.dir}/${d}`) as [
    string,
    string,
    string,
  ];
  mkdirSync(own, { recursive: true });
  mkdirSync(live);
  symlinkSync(own, app);
  const pkg = (scripts: object) =>
    writeFileSync(`${live}/package.json`, JSON.stringify({ scripts }));
  pkg({ "proofs:run": "echo ran > told; exit 3" });
  const deploy = script(
    "deploy",
    `import { renameSync, symlinkSync } from "node:fs";
     symlinkSync("${live}", "${app}.new");
     renameSync("${app}.new", "${app}");`,
  );
  const old = script("old", `await Bun.write("${node.dir}/old.told", "")`);
  expect((await runs([deploy, old], { app, own })).code).toBe(3);
  expect(existsSync(`${live}/told`)).toBe(true);
  // The rest of the old ones are left out, and the new ones say how it went.
  expect(existsSync(`${node.dir}/old.told`)).toBe(false);
  // The old ones are not said to be going any more: if the new ones never begin, that shows.
  expect((await kept()).going).toBeNull();
  const told = `${node.dir}/proofs/last.json.waiting`;
  expect((await Bun.file(told).json()).release).toBe("2");
  // Deployed while the old ones waited: they do not even open the state file, which is the new one's.
  rmSync(`${live}/told`);
  const db = new Database(`${node.dir}/state.sqlite`);
  const { user_version: version } = db.query("PRAGMA user_version").get() as {
    user_version: number;
  };
  db.run("PRAGMA user_version = 9999");
  expect((await runs([old], { app, own })).code).toBe(3);
  db.run(`PRAGMA user_version = ${version}`);
  db.close();
  expect(existsSync(`${live}/told`)).toBe(true);
  expect(existsSync(`${node.dir}/old.told`)).toBe(false);
  // Or while they waited for a turn that never came.
  rmSync(`${live}/told`);
  const free = await acquireLock(`${node.dir}/proofs/lock`);
  expect((await runs([old], { app, own, minuteMs: 50 })).code).toBe(3);
  free();
  expect(existsSync(`${live}/told`)).toBe(true);
  // Or while they ran, and then something of the new one ended them.
  rmSync(app);
  symlinkSync(own, app);
  rmSync(`${live}/told`);
  const lock = `${node.dir}/template.lock`;
  const built = await acquireLock(lock);
  const ended = runs([old], { app, own });
  while (store.pauses().length === 0) await Bun.sleep(2);
  rmSync(app);
  symlinkSync(live, app);
  built();
  rmSync(lock);
  mkdirSync(lock);
  expect((await ended).code).toBe(3);
  rmSync(lock, { recursive: true });
  expect(existsSync(`${live}/told`)).toBe(true);
  expect((await kept()).last?.why ?? null).toBeNull();
  // Or while they waited for quiet that never came: those of the old one are no failure then.
  rmSync(app);
  symlinkSync(own, app);
  rmSync(`${live}/told`);
  const busy = await acquireLock(lock);
  const waited = runs([old], { app, own, minuteMs: 300 });
  while (store.pauses().length === 0) await Bun.sleep(2);
  rmSync(app);
  symlinkSync(live, app);
  expect((await waited).code).toBe(3);
  busy();
  expect(existsSync(`${live}/told`)).toBe(true);
  expect((await kept()).last?.why ?? null).toBeNull();
  // One from before there were any: what is live is not proven.
  pkg({});
  rmSync(told);
  const none = await runs([script("one")], { app, own });
  expect([none.code, none.out]).toEqual([1, expect.stringContaining("2 has no live proofs")]);
  expect(existsSync(told)).toBe(false);
  // A checkout that is no release of this host proves only itself.
  expect((await runs([script("one")], { app })).code).toBe(0);
});
