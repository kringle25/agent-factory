import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "../main";
import { openDb, Store } from "../store";
import { FORGE_SECRET, type Host, hostIn, OPERATOR_TOKEN } from "./process";

const MAIN = new URL("../main.ts", import.meta.url).pathname;
let dir: string;
let host: Host;
let config: string;
let state: string;
let port: number;
let operatorPort: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-main-"));
  host = hostIn(dir);
  ({ config, state, port, operatorPort } = host);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One signed delivery about a PR numbered after the text's length. */
const delivery = (text = "SIGTERM") => {
  const body = JSON.stringify({
    number: text.length,
    repository: { full_name: "Org/repo" },
    sender: { login: "a-person" },
  });
  const headers = {
    "X-Forgejo-Event": "pull_request",
    "X-Forgejo-Delivery": `d-${text}`,
    "X-Forgejo-Signature": createHmac("sha256", FORGE_SECRET).update(body).digest("hex"),
  };
  return { body, headers };
};
const deliver = () =>
  fetch(`http://127.0.0.1:${port}/webhooks/forge`, { method: "POST", ...delivery() });
const kept = () => {
  const db = openDb(state);
  try {
    return new Store(db).inbox().map((w) => w.subject);
  } finally {
    db.close();
  }
};

describe("the dispatcher process", () => {
  test("keeps what it was told across a stop", async () => {
    const before = openDb(state);
    new Store(before).pause("deploy", "a new release is about to go live");
    before.close();
    const proc = Bun.spawn([process.execPath, MAIN, config], { stdout: "pipe", stderr: "pipe" });
    const out = proc.stdout.getReader();
    let said = "";
    const hears = async (text: string) => {
      while (!said.includes(text)) {
        const { value, done } = await out.read();
        if (done) throw new Error(`it ended: ${said}${await new Response(proc.stderr).text()}`);
        said += new TextDecoder().decode(value);
      }
    };
    await hears(`dispatcher started, webhooks on port ${port}`);
    const proofs = await fetch(`http://127.0.0.1:${port}/proofs`);
    expect([proofs.status, await proofs.text()]).toEqual([
      503,
      expect.stringContaining("there were none yet"),
    ]);
    // Nobody has given it an address yet, and that is told to whoever asks.
    await hears("alerts: not told yet");
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(503);
    const release = await fetch(`http://127.0.0.1:${port}/release`);
    expect([release.status, await release.json()]).toEqual([
      503,
      expect.objectContaining({ problem: "nothing has looked for a newer commit yet" }),
    ]);
    expect((await deliver()).status).toBe(200);
    // Two jobs that nobody has recorded anything for, just over and just under a run and ten minutes.
    const { workers } = Bun.YAML.parse(await Bun.file(config).text()) as {
      workers: { run: { max_run_minutes: number } };
    };
    const stuck = workers.run.max_run_minutes + 10;
    const db = new Store(openDb(state), () => Date.now() - minutes * 60_000);
    // A start in the middle of a deployment lets no run in: whoever deploys takes it back.
    expect(db.resume("deploy")).toBe(true);
    let minutes = stuck + 1;
    for (const ticket of ["ENG-1", "ENG-2"]) {
      db.enqueue({ ticket, target: "t", class: "c" });
      db.claim({ owner: "x", leaseMs: 1_000_000_000, limit: 5 });
      minutes = stuck - 1;
    }
    const headers = { Authorization: `Bearer ${OPERATOR_TOKEN}` };
    const status = await fetch(`http://127.0.0.1:${operatorPort}/status`, { headers });
    // There is no token for the cluster here, so it cannot know the VMs.
    const vms = { unknown: expect.stringContaining(join(dir, "pve")) };
    expect(await status.json()).toMatchObject({
      loop: { on: false, last_turn: null },
      paused: [],
      jobs: [{ stuck: true }, { stuck: false }],
      vms,
      profiles: [{ profile: "subscription-1", kind: "subscription-oauth", paused: null }],
    });
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    await hears("dispatcher stopped by SIGTERM");
    expect(kept()).toEqual(["Org/repo#7"]);
  });

  test("ends with the reason when something it needs is missing", async () => {
    for (const name of [...["operator", "forge", "targets/example.yaml", "profiles.yaml"]]) {
      rmSync(join(dir, name));
      const proc = Bun.spawn([process.execPath, MAIN, config], { stdout: "pipe", stderr: "pipe" });
      const err = await new Response(proc.stderr).text();
      expect(await proc.exited).not.toBe(0);
      expect(err).toContain(join(dir, name));
      // The release this one replaced still has to be able to read it.
      expect(existsSync(state)).toBe(false);
    }
  });

  test("a benchmark file it cannot use does not stop the tickets, and is said", async () => {
    rmSync(join(dir, "benchmark/example.yaml"));
    const proc = Bun.spawn([process.execPath, MAIN, config], { stdout: "pipe", stderr: "pipe" });
    const out = proc.stdout.getReader();
    let said = "";
    while (!said.includes("dispatcher started")) {
      const { value, done } = await out.read();
      if (done) throw new Error(`it ended: ${said}${await new Response(proc.stderr).text()}`);
      said += new TextDecoder().decode(value);
    }
    expect(said).toContain("the benchmark's cases could not be read, so the report knows of none");
    proc.kill("SIGTERM");
    await proc.exited;
  });

  test("a secret is in nothing it prints", async () => {
    // Paths as secrets, since those are what it prints.
    const run = () =>
      Bun.spawn([process.execPath, MAIN, config], { stdout: "pipe", stderr: "pipe" });
    writeFileSync(join(dir, "operator"), state);
    const proc = run();
    const out = proc.stdout.getReader();
    let said = "";
    while (!said.includes("dispatcher started")) {
      const { value, done } = await out.read();
      if (done) throw new Error(`it ended: ${said}`);
      said += new TextDecoder().decode(value);
    }
    proc.kill("SIGKILL");
    await proc.exited;
    expect(said).not.toContain(state);
    expect(said).toContain("WARNING: [REDACTED] is missing or empty");

    writeFileSync(join(dir, "forge"), join(dir, "operator"));
    rmSync(join(dir, "operator"));
    const failed = run();
    const err = await failed.stderr.text();
    expect(await failed.exited).toBe(1);
    expect(err).toContain("[REDACTED]");
    expect(err).not.toContain(join(dir, "operator"));
  });

  test("ends when its port is taken", async () => {
    const other = Bun.serve({ port, fetch: () => new Response() });
    try {
      await expect(start(config, () => {})).rejects.toThrow(/port|address/i);
    } finally {
      other.stop(true);
    }
  });

  test("warns about the missing state file also when it cannot make one", async () => {
    host.write({ state_file: join(dir, "nowhere", "state.sqlite") });
    const log: string[] = [];
    await expect(start(config, (m) => log.push(m))).rejects.toThrow(/open/);
    expect(log.join("\n")).toContain("is missing or empty");
  });

  // Only Linux turns core dumps off; elsewhere the guard ignores AF_GUARD_LIBC.
  test.skipIf(process.platform !== "linux")(
    "does not start with a guard that cannot run safely here",
    async () => {
      const was = process.env.AF_GUARD_LIBC;
      process.env.AF_GUARD_LIBC = "libnothere.so.0";
      try {
        await expect(start(config, () => {})).rejects.toThrow(
          "the guard could not turn its core dumps off: libnothere.so.0: ",
        );
      } finally {
        if (was === undefined) delete process.env.AF_GUARD_LIBC;
        else process.env.AF_GUARD_LIBC = was;
      }
    },
  );

  test("needs to be told where its state is", async () => {
    host.write({ state_file: "state.sqlite" });
    await expect(start(config, () => {})).rejects.toThrow("dispatcher.state_file");
  });

  test("needs its templates to be of the repo whose tickets it takes", async () => {
    const { dispatcher } = Bun.YAML.parse(await Bun.file(config).text()) as {
      dispatcher: { loop: object };
    };
    host.write({ loop: { ...dispatcher.loop, target: "another" } });
    await expect(start(config, () => {})).rejects.toThrow("dispatcher.loop.target");
  });

  test("needs its decider to be a person of the tracker it uses", async () => {
    const { dispatcher } = Bun.YAML.parse(await Bun.file(config).text()) as {
      dispatcher: { loop: { tracker: object } };
    };
    // The target's decider is a Linear user; the tracker here is Jira.
    const tracker = {
      ...{ provider: "jira", key_file: "/etc/jira-token" },
      ...{ api: "https://example.atlassian.net", email: "bot@example.com" },
    };
    host.write({ loop: { ...dispatcher.loop, tracker } });
    await expect(start(config, () => {})).rejects.toThrow(
      "decisions.decider is a Linear user id, and the tracker is jira",
    );
  });

  test("needs the workers to get to where they upload", async () => {
    host.write({ address: "10.20.0.121" });
    await expect(start(config, () => {})).rejects.toThrow("workers.network.allowlist");
  });

  test("says what is worth saying in the config, also when a later check of it ends the start", async () => {
    // A staging site with no way there is said; the wrong address after it then ends the start.
    host.write({ address: "10.20.0.121" });
    const written = (await Bun.file(config).json()) as {
      workers: { network: Record<string, unknown> };
    };
    written.workers.network.recheck_allowlist = [];
    await Bun.write(config, JSON.stringify(written));
    const log: string[] = [];
    await expect(start(config, (m) => log.push(m))).rejects.toThrow("workers.network.allowlist");
    expect(log.join("\n")).toContain(
      "names a staging site, but workers.network.recheck_allowlist opens no way to it",
    );
  });

  test("finishes the delivery it is reading when it is told to stop, then lets go", async () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const stopped = Promise.withResolvers<void>();
      const log: string[] = [];
      await start(config, (m) => {
        log.push(m);
        if (m.startsWith("dispatcher stopped")) stopped.resolve();
      });
      const { body, headers } = delivery(signal);
      const answered = Promise.withResolvers<string>();
      let said = "";
      const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data: (_, chunk) => {
            said += chunk.toString();
            if (said.includes("received")) answered.resolve(said);
          },
          close: () => answered.resolve(said),
        },
      });
      const head = Object.entries({ ...headers, Host: "x", "Content-Length": String(body.length) });
      const lines = head.map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(`POST /webhooks/forge HTTP/1.1\r\n${lines}\r\n${body.slice(0, 20)}`);
      await Bun.sleep(50); // the server has to have the first half
      process.emit(signal, signal);
      await Bun.sleep(50);
      socket.write(body.slice(20));
      expect(await answered.promise).toStartWith("HTTP/1.1 200");
      socket.end();
      await stopped.promise;
      expect(log.at(-1)).toBe(`dispatcher stopped by ${signal}`);
      await expect(deliver()).rejects.toThrow();
      expect(kept()).toContain(`Org/repo#${signal.length}`);
    }
  });

  test("says so when there was no state file, and which one it uses", async () => {
    const log: string[] = [];
    const run = async () => {
      const stopped = Promise.withResolvers<void>();
      await start(config, (m) => {
        log.push(m);
        if (m.startsWith("dispatcher stopped")) stopped.resolve();
      });
      process.emit("SIGTERM", "SIGTERM");
      await stopped.promise;
    };
    const warning = `WARNING: ${state} is missing or empty, so this starts with an empty queue`;
    await run();
    expect(log).toContain(warning);
    // What an open that failed can leave behind.
    for (const f of [state, `${state}-wal`, `${state}-shm`]) rmSync(f, { force: true });
    writeFileSync(state, "");
    log.length = 0;
    await run();
    expect(log).toContain(warning);
    log.length = 0;
    await run();
    expect(log.join("\n")).not.toContain("WARNING");
    expect(log).toContain(
      `dispatcher started, webhooks on port ${port}, operator on port ${operatorPort} of this host only, state in ${state}`,
    );
  });
});
