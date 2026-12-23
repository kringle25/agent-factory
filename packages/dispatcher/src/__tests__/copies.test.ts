/** Copies of a real state file, with the backup server played by a folder. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backupClient,
  type Client,
  type CopiesConfig,
  copiesProblem,
  copyState,
  drill,
  listCopies,
  parseCopiesConfig,
  restoreState,
} from "../copies";
import { openDb, Store } from "../store";
import { type BackupServer, backupServer } from "./backup-server";

const MIN = 60_000;
const T0 = Date.parse("2026-12-12T10:00:00Z");
const NAME = "host/agent-factory/2026-12-12T10:00:00Z";

let dir: string;
let file: string;
let db: ReturnType<typeof openDb>;
let store: Store;
let server: BackupServer;
let cfg: CopiesConfig;
let client: Client;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "af-copies-"));
  file = join(dir, "state.sqlite");
  db = openDb(file);
  store = new Store(db, () => T0);
  server = backupServer(dir);
  server.now(T0);
  cfg = parseCopiesConfig(server.config);
  client = await backupClient(cfg, { program: server.program });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const add = (n: number) =>
  store.enqueue({ ticket: `ENG-${n}`, target: "app", class: "backend", ticketId: `id-${n}` });
const copy = (now = T0) => {
  server.now(now);
  return copyState(cfg, file, client, now);
};
const try_ = async (now = T0) => (await drill(cfg, file, client, now)).name;
const free = async () => {};
const said = (kind: "copy" | "drill", now = T0) => copiesProblem(cfg, kind, now);
/** Nothing of the state stays beside what each leaves. */
const left = () => readdirSync(cfg.dir).sort();
const failure = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => {
      throw new Error("it worked");
    },
    (e: Error) => e.message,
  );

describe("a copy", () => {
  test("has what was committed last, also while the state file is written to", async () => {
    add(1);
    // Still in the file beside it: one that only copied state.sqlite would lack it.
    expect(existsSync(`${file}-wal`)).toBe(true);
    await copy();
    const [stored] = server.files();
    const is = new Database(stored as string, { readonly: true });
    expect(is.query("SELECT ticket FROM jobs").all()).toEqual([{ ticket: "ENG-1" }]);
    is.close();
    expect(left()).toEqual(["copied.json"]);
    expect(await said("copy")).toBeNull();
  });

  test("says when the last good one was, once it is too old", async () => {
    expect(await said("copy")).toBe("no copy of the state has been made yet");
    await copy();
    server.fails("connection refused");
    const why = await failure(copy(T0 + 5 * MIN));
    expect(why).toBe(
      "proxmox-backup-client snapshot ended with 255: Error: connection refused".replace(
        "proxmox-backup-client",
        server.program,
      ),
    );
    // The next one is soon.
    expect(await said("copy", T0 + 20 * MIN)).toBeNull();
    expect(await said("copy", T0 + 21 * MIN)).toBe(
      `the last copy of the state is from 2026-12-12T10:00:00.000Z; since then: ${why}`,
    );
    expect(left()).toEqual(["copied.json"]);
    server.fails(null);
    await copy(T0 + 25 * MIN);
    expect(await said("copy", T0 + 26 * MIN)).toBeNull();
    // Nothing has started it for a while.
    expect(await said("copy", T0 + 50 * MIN)).toBe(
      "the last copy of the state is from 2026-12-12T10:25:00.000Z",
    );
  });

  test("is not made of a state file that is gone or damaged", async () => {
    add(1);
    const gone = join(dir, "nowhere.sqlite");
    expect(await failure(copyState(cfg, gone, client, T0))).toContain("unable to open");
    expect(existsSync(gone)).toBe(false);
    db.run("PRAGMA foreign_keys = OFF");
    db.run(
      "INSERT INTO events (job_id, run_id, step, status, at) VALUES (99, NULL, 'x', 'note', 1)",
    );
    expect(await failure(copy())).toContain("has 1 rows that point to nothing");
    expect(server.files()).toEqual([]);
    expect(await said("copy")).toContain("no copy of the state has been made yet; since then: ");
  });

  test("from a server that hangs is given up", async () => {
    server.hangs();
    const hasty = await backupClient(cfg, { program: server.program, timeout: 1500 });
    expect(await failure(copyState(cfg, file, hasty, T0))).toMatch(/its time was over: it waits$/);
  });

  test("that fails says why, also when that cannot be written down", async () => {
    server.fails("connection refused");
    // In the way of the file that says it.
    mkdirSync(join(cfg.dir, "copied.json.new"), { recursive: true });
    expect(await failure(copy())).toMatch(/connection refused; nor could that be written down: /);
  });

  test("that took long to make is still this host's own", async () => {
    let late = 0;
    const real = performance.now.bind(performance);
    const clock = spyOn(performance, "now").mockImplementation(() => real() + late);
    const slow: Client = async (args) => {
      const said = await client(args);
      // SQLite needs this long for a big one, and then the client begins.
      if (args[0] === "snapshot") late = 10 * MIN;
      server.now(T0 + late);
      return said;
    };
    try {
      await copyState(cfg, file, slow, T0);
    } finally {
      clock.mockRestore();
    }
    await copy(T0 + 15 * MIN);
    expect(server.files().length).toBe(2);
  });

  test("from another host is told apart, also one two minutes after this host's last", async () => {
    await copy();
    const mine = await Bun.file(join(cfg.dir, "copied.json")).text();
    await copy(T0 + 2 * MIN);
    writeFileSync(join(cfg.dir, "copied.json"), mine);
    expect(await failure(copy(T0 + 7 * MIN))).toContain("which this host did not make");
  });

  test("is not made of a state that has lost what the last one had", async () => {
    add(1);
    await copy();
    db.close();
    for (const end of ["", "-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
    db = openDb(file);
    expect(await failure(copy(T0 + 5 * MIN))).toBe(
      `${file} ends at event 0, and the last copy had event 1: restore it, or start anew with "copy over"`,
    );
    expect(server.files().length).toBe(1);
    server.now(T0 + 6 * MIN);
    await copyState(cfg, file, client, T0 + 6 * MIN, true);
    await copy(T0 + 10 * MIN);
    expect(server.files().length).toBe(3);
  });

  test("does not cover up what another host had, until somebody has chosen", async () => {
    add(1);
    await copy();
    const all = server.files();
    // A new host, with an empty queue and nothing in its folder.
    rmSync(cfg.dir, { recursive: true });
    const why = await failure(copy(T0 + 30 * MIN));
    expect(why).toContain(`the server has ${NAME}, which this host did not make`);
    // Nor does the next one, after the first has failed.
    await failure(copy(T0 + 35 * MIN));
    expect(server.files()).toEqual(all);
    // The choice is kept.
    server.now(T0 + 40 * MIN);
    await copyState(cfg, file, client, T0 + 40 * MIN, true);
    await copy(T0 + 45 * MIN);
    expect(server.files().length).toBe(3);
    // This host as it was a while ago, from a backup of it.
    writeFileSync(
      join(cfg.dir, "copied.json"),
      JSON.stringify({ good: null, problem: null, tried: new Date(T0).toISOString() }),
    );
    expect(await failure(copy(T0 + 50 * MIN))).toContain("which this host did not make");
  });

  test("goes on after one that arrived and was not confirmed", async () => {
    await copy();
    server.breaks(true);
    await failure(copy(T0 + 5 * MIN));
    expect(server.files().length).toBe(2);
    server.breaks(false);
    await copy(T0 + 10 * MIN);
    expect(server.files().length).toBe(3);
  });

  test("never shows the token", async () => {
    server.fails("what is a-token-of-the-server?");
    expect(await failure(copy())).not.toContain("a-token-of-the-server");
    expect(await Bun.file(join(cfg.dir, "copied.json")).text()).not.toContain("a-token");
  });
});

describe("a drill", () => {
  test("holds for a copy whose state has gone on since", async () => {
    add(1);
    await copy();
    add(2);
    store.close(1, "closed since");
    expect(await try_()).toBe(NAME);
    expect(await said("drill")).toBeNull();
    expect(await said("drill", T0 + 31 * 60 * MIN)).toBe(
      "a copy was last tried out with success at 2026-12-12T10:00:00.000Z",
    );
    expect(left()).toEqual(["copied.json", "drilled.json"]);
  });

  test("fails for a copy that lacks what was there before it", async () => {
    add(1);
    await copy();
    add(2);
    const all = join(dir, "backup-server", "copies");
    const is = (from: number, to: number) =>
      renameSync(join(all, String((T0 + from) / 1000)), join(all, String((T0 + to) / 1000)));
    // What came while a big one was made is no fault of the copy.
    is(0, 2 * MIN);
    expect((await drill(cfg, file, client, T0 + 3 * MIN)).jobs).toBe(1);
    // The server says that it is from later than it is.
    is(2 * MIN, 10 * MIN);
    expect(await failure(try_(T0 + 11 * MIN))).toBe(
      "the copy lacks 1 events that the live state had before it",
    );
  });

  test("says how much it has compared", async () => {
    add(1);
    add(2);
    store.close(1, "with an event of its own");
    await copy();
    expect(await drill(cfg, file, client, T0)).toEqual({ name: NAME, events: 3, jobs: 2 });
  });

  test("takes the newest that is whole", async () => {
    await copy(T0 - 10 * MIN);
    await copy();
    server.addBroken(T0 + MIN);
    expect((await listCopies(client)).map((s) => s.name)).toEqual([
      NAME,
      "host/agent-factory/2026-12-12T09:50:00Z",
    ]);
    expect(await try_()).toBe(NAME);
  });

  test("fails without a copy, and when the server has only an old one", async () => {
    expect(await failure(try_())).toBe("the server has no copy");
    await copy();
    expect(await failure(try_(T0 + 21 * MIN))).toBe(`the newest copy on the server is ${NAME}`);
    expect(await said("drill", T0 + 21 * MIN)).toBe(
      `no copy has been tried out yet; the last try failed: the newest copy on the server is ${NAME}`,
    );
  });

  test("fails for a copy that cannot be read", async () => {
    await copy();
    const [stored] = server.files();
    writeFileSync(stored as string, "this is no database, however long it may be".repeat(99));
    expect(await failure(try_())).toContain("not a database");
    expect(await said("drill")).toContain("not a database");
    expect(left()).toEqual(["copied.json", "drilled.json"]);
  });

  test.each([
    ["an event that says something else", "UPDATE events SET at = at + 1 WHERE id = 1"],
    ["an event that is not there", "DELETE FROM events WHERE id = 1"],
    ["a job that the live state has not", "UPDATE jobs SET ticket = 'ENG-9' WHERE id = 1"],
    ["a job that is further on", "UPDATE jobs SET change = change + 1"],
  ])("fails for %s", async (_, change) => {
    add(1);
    add(2);
    await copy();
    const [stored] = server.files();
    const other = new Database(stored as string);
    other.run("DROP TRIGGER events_no_update; ");
    other.run("DROP TRIGGER events_no_delete;");
    other.run(change);
    other.close();
    expect(await failure(try_())).toMatch(/not those of the live state|not in the live state/);
  });

  test("fails for a copy that a newer release made", async () => {
    await copy();
    const other = new Database(server.files()[0] as string);
    other.run("PRAGMA user_version = 99");
    other.close();
    expect(await failure(try_())).toContain("deploy the version that wrote it");
  });
});

describe("a restore", () => {
  test("puts the newest copy in place, and what was there aside", async () => {
    add(1);
    await copy();
    add(2);
    db.close();
    const r = await restoreState(cfg, file, client, free, undefined, T0);
    expect(r).toEqual({ name: NAME, aside: `${file}.before-20261212100000` });
    db = openDb(file);
    store = new Store(db, () => T0);
    expect(store.open().map((j) => j.ticket)).toEqual(["ENG-1"]);
    // Number 2 was given out after the copy.
    add(3);
    expect(store.newest("ENG-3")?.id).toBe(1002);
    // And its copies go on from here.
    await copy(T0 + 5 * MIN);
    const was = openDb(r.aside as string);
    expect(new Store(was).open().map((j) => j.ticket)).toEqual(["ENG-1", "ENG-2"]);
    was.close();
    expect(readdirSync(dir).filter((f) => f.includes("restored"))).toEqual([]);
  });

  test("on a new host has nothing to put aside, and no job yet skips numbers too", async () => {
    await copy();
    db.close();
    rmSync(cfg.dir, { recursive: true });
    rmSync(file);
    for (const end of ["-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
    expect((await restoreState(cfg, file, client, free)).aside).toBeNull();
    db = openDb(file);
    store = new Store(db, () => T0);
    add(1);
    expect(store.newest("ENG-1")?.id).toBe(1001);
    await copy(T0 + 60 * MIN);
  });

  test("puts aside also what SQLite left of one that is gone", async () => {
    add(1);
    await copy();
    db.close();
    rmSync(file);
    // SQLite would put this into whatever has the name.
    writeFileSync(`${file}-wal`, "what it wrote last");
    const { aside } = await restoreState(cfg, file, client, free, undefined, T0);
    expect(readFileSync(`${aside}-wal`, "utf8")).toBe("what it wrote last");
    expect(existsSync(`${file}-wal`)).toBe(false);
    db = openDb(file);
  });

  test("looks once more whether nobody has it open, with the copy at hand", async () => {
    add(1);
    await copy();
    const back = async () => {
      expect(existsSync(`${file}.restored`)).toBe(true);
      throw new Error("the dispatcher is back");
    };
    expect(await failure(restoreState(cfg, file, client, back))).toBe("the dispatcher is back");
    expect(store.open().length).toBe(1);
    expect(readdirSync(dir).filter((f) => /restored|before/.test(f))).toEqual([]);
    // Nor does what is in the way of clearing up hide why.
    const stuck = async () => {
      rmSync(`${file}.restored`);
      mkdirSync(`${file}.restored/x`, { recursive: true });
      throw new Error("the dispatcher is back again");
    };
    expect(await failure(restoreState(cfg, file, client, stuck))).toBe(
      "the dispatcher is back again",
    );
  });

  test("takes the one that is named, and touches nothing when there is none", async () => {
    await copy(T0 - 10 * MIN);
    add(1);
    await copy();
    expect(await failure(restoreState(cfg, file, client, free, "host/agent-factory/x"))).toBe(
      "the server has no copy host/agent-factory/x",
    );
    expect(store.open().length).toBe(1);
    db.close();
    const old = "host/agent-factory/2026-12-12T09:50:00Z";
    expect((await restoreState(cfg, file, client, free, old)).name).toBe(old);
    db = openDb(file);
    store = new Store(db);
    expect(store.open()).toEqual([]);
  });

  test("leaves the state as it is when the copy is damaged", async () => {
    add(1);
    await copy();
    writeFileSync(server.files()[0] as string, "this is no database".repeat(99));
    expect(await failure(restoreState(cfg, file, client, free))).toContain("not a database");
    expect(store.open().length).toBe(1);
    expect(readdirSync(dir).filter((f) => f.includes("restored"))).toEqual([]);
  });
});

test.each([
  ["repository", "main"],
  ["namespace", "a b"],
  ["fingerprint", "ab:cd"],
  ["token_file", "token"],
  ["dir", "copies"],
  ["max_age_minutes", 0],
  ["drill_max_age_hours", "30"],
])("a config with a wrong %s is refused by its name", (key, value) => {
  expect(() => parseCopiesConfig({ ...server.config, [key]: value })).toThrow(
    `dispatcher.copies.${key}`,
  );
  expect(() => parseCopiesConfig(undefined)).toThrow("dispatcher.copies.repository");
});
