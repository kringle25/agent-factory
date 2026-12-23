/**
 * Copies of the state file on another machine (docs/runbooks/state-copies.md).
 *
 * `infra/dispatcher/state-copies.ts` makes one every few minutes, and once a day
 * fetches the newest one back and looks whether it would do. Each leaves a file
 * here with how that went, which the alerts read. What an old copy lacks, the
 * dispatcher finds on the forge and the tracker (architecture section 12).
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { cleanJson, readSecret, redact } from "./secrets";
import { openDb } from "./store";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** The one thing in a copy, and what the server calls it there. */
const PART = "state.img";
const STORED = `${PART}.fidx`;
/** Comes last, so a copy that has it is whole. */
const INDEX = "index.json.blob";
const GROUP = { type: "host", id: "agent-factory" };
/** A server that hangs must not keep the next copy from its turn. */
const CLIENT_MS = 4 * MIN;
/** The server has the time at which the client began, which is this soon after we called it. */
const BEGINS_MS = MIN;
/** SQLite writes it out and reads all of it before that. What came meanwhile is in the next one. */
const MADE_MS = 5 * MIN;
/**
 * Job numbers go on this far after the last one of a restored state. Those in
 * between may have been given out, and are in the names of branches and comments.
 */
export const JOBS_SKIPPED = 1000;

export interface CopiesConfig {
  /** `user@realm!token@server:datastore` */
  repository: string;
  namespace: string;
  /** Of the server's certificate, which nobody else has signed. */
  fingerprint: string;
  tokenFile: string;
  dir: string;
  maxAgeMinutes: number;
  drillMaxAgeHours: number;
}

/** Reads `dispatcher.copies` from config/factory.yaml; throws naming the bad key. */
export function parseCopiesConfig(raw: unknown): CopiesConfig {
  const c = (raw ?? {}) as Record<string, unknown>;
  const text = (key: string, form: RegExp): string => {
    const value = c[key];
    if (typeof value !== "string" || !form.test(value))
      throw new Error(`dispatcher.copies.${key} is missing or not usable`);
    return value;
  };
  const whole = (key: string): number => {
    const value = c[key];
    if (!Number.isInteger(value) || (value as number) < 1)
      throw new Error(`dispatcher.copies.${key} must be a whole number from 1`);
    return value as number;
  };
  return {
    repository: text("repository", /^[\w.-]+@[\w.-]+![\w.-]+@[\w.-]+:[\w.-]+$/),
    namespace: text("namespace", /^[\w-]+(\/[\w-]+)*$/),
    fingerprint: text("fingerprint", /^[0-9a-f]{2}(:[0-9a-f]{2}){31}$/i),
    tokenFile: text("token_file", /^\/[\w./-]+$/),
    dir: text("dir", /^\/[\w./-]+$/),
    maxAgeMinutes: whole("max_age_minutes"),
    drillMaxAgeHours: whole("drill_max_age_hours"),
  };
}

/** Runs the backup client and gives what it printed. */
export type Client = (args: readonly string[]) => Promise<string>;

export async function backupClient(
  c: CopiesConfig,
  { program = "proxmox-backup-client", timeout = CLIENT_MS } = {},
): Promise<Client> {
  const token = await readSecret(c.tokenFile);
  return async (args) => {
    const p = Bun.spawn([program, ...args, "--ns", c.namespace], {
      ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout },
      env: {
        PATH: process.env.PATH,
        PBS_REPOSITORY: c.repository,
        PBS_FINGERPRINT: c.fingerprint,
        // Not as an argument, which everybody on this host could read.
        PBS_PASSWORD: token,
        HOME: c.dir,
        XDG_CACHE_HOME: join(c.dir, "cache"),
      },
    });
    const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
    await p.exited;
    const what = `${program} ${args[0]}`;
    const why = redact(err.trim()).slice(-500);
    if (p.signalCode)
      throw new Error(`${what} was ended (${p.signalCode}), its time was over: ${why}`);
    if (p.exitCode !== 0) throw new Error(`${what} ended with ${p.exitCode}: ${why}`);
    return out;
  };
}

/** How the last one went. A failure keeps what the last good one left. */
interface Went {
  /** When the last good one was. */
  good: string | null;
  problem: string | null;
  /** When this host last began to send a copy: one that is newer is from another host. */
  tried?: string;
  /** And the last event in that one. */
  ends?: number;
}
const FILES = { copy: "copied.json", drill: "drilled.json" } as const;
type Kind = keyof typeof FILES;

async function readWent(dir: string, kind: Kind): Promise<Went> {
  const file = Bun.file(join(dir, FILES[kind]));
  return (await file.exists()) ? ((await file.json()) as Went) : { good: null, problem: null };
}

async function leave(dir: string, kind: Kind, is: Went): Promise<void> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, FILES[kind]);
  await Bun.write(`${file}.new`, `${cleanJson(is, 2)}\n`);
  await rename(`${file}.new`, file);
}

/** Does it, and leaves how that went. Throws what went wrong. */
async function recorded<T>(dir: string, kind: Kind, now: number, act: () => Promise<T>) {
  await mkdir(dir, { recursive: true });
  // One that cannot be read must not hide what goes wrong now.
  const before = () => readWent(dir, kind).catch((): Went => ({ good: null, problem: null }));
  try {
    const done = await act();
    await leave(dir, kind, {
      ...(await before()),
      good: new Date(now).toISOString(),
      problem: null,
    });
    return done;
  } catch (e) {
    const problem = (e as Error).message;
    await leave(dir, kind, { ...(await before()), problem }).catch((why: Error) => {
      const both = `${problem}; nor could that be written down: ${why.message}`;
      throw new Error(both, { cause: e });
    });
    throw e;
  }
}

/** What is wrong with the copies or the drill, or null. */
export async function copiesProblem(
  c: Pick<CopiesConfig, "dir" | "maxAgeMinutes" | "drillMaxAgeHours">,
  kind: Kind,
  now = Date.now(),
): Promise<string | null> {
  const { good, problem } = await readWent(c.dir, kind);
  const maxAge = kind === "copy" ? c.maxAgeMinutes * MIN : c.drillMaxAgeHours * HOUR;
  const [none, last] =
    kind === "copy"
      ? ["no copy of the state has been made yet", "the last copy of the state is from"]
      : ["no copy has been tried out yet", "a copy was last tried out with success at"];
  const is = good === null ? none : `${last} ${good}`;
  // A drill that failed says something at once. One copy that failed does not: the next is soon.
  if (kind === "drill" && problem) return `${is}; the last try failed: ${problem}`;
  // Also when its time cannot be read.
  if (good !== null && now - Date.parse(good) <= maxAge) return null;
  return problem ? `${is}; since then: ${problem}` : is;
}

/** Throws when SQLite finds something wrong with it. */
function checkSound(db: Database, path: string): void {
  const said = db.query("PRAGMA integrity_check").all() as { integrity_check: string }[];
  if (said.length !== 1 || said[0]?.integrity_check !== "ok")
    throw new Error(`${path} is damaged: ${said.map((r) => r.integrity_check).join("; ")}`);
  const broken = db.query("PRAGMA foreign_key_check").all();
  if (broken.length > 0) throw new Error(`${path} has ${broken.length} rows that point to nothing`);
}

const removeDb = async (path: string) => {
  for (const end of ["", "-wal", "-shm", "-journal"]) await rm(`${path}${end}`, { force: true });
};

/**
 * A new host starts with an empty state, and one from a backup with an old one.
 * A copy of that would be the newest, which is the one that a restore takes.
 */
async function mustBeOurs(dir: string, client: Client): Promise<void> {
  const [newest] = await listCopies(client);
  const { tried } = await readWent(dir, "copy");
  if (!newest || (tried && newest.at <= Date.parse(tried) + BEGINS_MS)) return;
  throw new Error(
    `the server has ${newest.name}, which this host did not make: restore it, or start anew with "copy over"`,
  );
}

/** The number of the last event. Every job has one from its start. */
const lastEvent = (db: Database): number =>
  (db.query("SELECT coalesce(max(id), 0) AS last FROM events").get() as { last: number }).last;

/** No event is ever taken out of the state, so one that ends earlier is another one. */
async function mustGoOn(dir: string, stateFile: string, is: number): Promise<void> {
  const { ends: was = 0 } = await readWent(dir, "copy");
  if (is >= was) return;
  throw new Error(
    `${stateFile} ends at event ${is}, and the last copy had event ${was}: restore it, or start anew with "copy over"`,
  );
}

/** Copies the live state to the other machine. The dispatcher goes on writing meanwhile. */
export function copyState(
  c: CopiesConfig,
  stateFile: string,
  client: Client,
  now = Date.now(),
  over = false,
): Promise<void> {
  const began = performance.now();
  return recorded(c.dir, "copy", now, async () => {
    if (!over) await mustBeOurs(c.dir, client);
    const file = join(c.dir, "state.copy");
    await removeDb(file);
    try {
      // Without `create`: a state file that is gone must not be copied as an empty one.
      const live = new Database(stateFile, { readwrite: true, create: false });
      try {
        live.run("PRAGMA busy_timeout = 5000");
        // One moment of it, also while it is written to; its files alone may lack the last writes.
        live.run("VACUUM INTO ?", [file]);
      } finally {
        live.close();
      }
      const copy = new Database(file, { readonly: true });
      let ends: number;
      try {
        checkSound(copy, file);
        ends = lastEvent(copy);
      } finally {
        copy.close();
      }
      if (!over) await mustGoOn(c.dir, stateFile, ends);
      // Before it: one that arrives without our hearing of it is ours too.
      const tried = new Date(now + performance.now() - began).toISOString();
      await leave(c.dir, "copy", { ...(await readWent(c.dir, "copy")), tried, ends });
      await client([
        ...["backup", `${PART}:${file}`],
        ...["--backup-type", GROUP.type, "--backup-id", GROUP.id],
      ]);
    } finally {
      await removeDb(file);
    }
  });
}

interface Snapshot {
  "backup-type": string;
  "backup-id": string;
  "backup-time": number;
  files: { filename: string }[];
}

/** The copies that are whole, the newest first: how the server names each, and its time. */
export async function listCopies(client: Client): Promise<{ name: string; at: number }[]> {
  const said = await client([
    ...["snapshot", "list", `${GROUP.type}/${GROUP.id}`, "--output-format", "json"],
  ]);
  return (
    (JSON.parse(said) as Snapshot[])
      // One that is being made, or broke off, is listed without it.
      .filter((s) => [STORED, INDEX].every((name) => s.files.some((f) => f.filename === name)))
      .sort((a, b) => b["backup-time"] - a["backup-time"])
      .map((s) => {
        const at = s["backup-time"] * 1000;
        const time = new Date(at).toISOString().replace(".000Z", "Z");
        return { name: `${s["backup-type"]}/${s["backup-id"]}/${time}`, at };
      })
  );
}

async function fetchCopy(client: Client, name: string, to: string): Promise<void> {
  await removeDb(to);
  await client(["restore", name, PART, to]);
  if (!existsSync(to)) throw new Error(`${name} was fetched and ${to} is not there`);
}

/**
 * Every event of `copy`, word for word, and every job of it has to be in `live`
 * too, and the other way round what `live` had at `made`. Says how many there were.
 */
function checkSame(copy: Database, live: Database, made: number): { events: number; jobs: number } {
  const last = lastEvent(copy);
  const { lacks } = live
    .query("SELECT count(*) AS lacks FROM events WHERE id > ? AND at < ?")
    .get(last, made - MADE_MS) as { lacks: number };
  if (lacks > 0)
    throw new Error(`the copy lacks ${lacks} events that the live state had before it`);
  const events = (db: Database) => {
    const hash = new Bun.CryptoHasher("sha256");
    let count = 0;
    const rows = db
      .query(
        "SELECT id, job_id, run_id, step, status, data, at FROM events WHERE id <= ? ORDER BY id",
      )
      .iterate(last);
    for (const row of rows) {
      hash.update(JSON.stringify(row));
      count++;
    }
    return { count, hash: hash.digest("hex") };
  };
  const [was, is] = [events(copy), events(live)];
  if (was.hash !== is.hash)
    throw new Error(
      `the copy's events up to ${last} are not those of the live state (${was.count} and ${is.count})`,
    );
  const changes = live.query("SELECT change FROM jobs WHERE id = ? AND ticket = ?");
  const jobs = copy.query("SELECT id, ticket, change FROM jobs").all() as {
    id: number;
    ticket: string;
    change: number;
  }[];
  for (const j of jobs) {
    const live = changes.get(j.id, j.ticket) as { change: number } | null;
    if (!live || live.change < j.change)
      throw new Error(`job ${j.id} of ${j.ticket} is in the copy and not in the live state`);
  }
  return { events: was.count, jobs: jobs.length };
}

/**
 * Fetches the newest copy, opens it as this release would after a restore, and
 * compares it with the live state. Gives which one it tried, and how much was in it.
 */
export function drill(
  c: CopiesConfig,
  stateFile: string,
  client: Client,
  now = Date.now(),
): Promise<{ name: string; events: number; jobs: number }> {
  return recorded(c.dir, "drill", now, async () => {
    const [newest] = await listCopies(client);
    if (!newest) throw new Error("the server has no copy");
    // Its own word for it, whatever the copies of this host say of themselves.
    if (!(now - newest.at <= c.maxAgeMinutes * MIN))
      throw new Error(`the newest copy on the server is ${newest.name}`);
    const file = join(c.dir, "state.drill");
    try {
      await fetchCopy(client, newest.name, file);
      const copy = openDb(file);
      try {
        checkSound(copy, newest.name);
        const live = new Database(stateFile, { readwrite: true, create: false });
        try {
          live.run("PRAGMA busy_timeout = 5000");
          return { name: newest.name, ...checkSame(copy, live, newest.at) };
        } finally {
          live.close();
        }
      } finally {
        copy.close();
      }
    } finally {
      await removeDb(file);
    }
  });
}

/**
 * Puts a copy in the place of the state file: the newest one, or the one named.
 * What is there stays beside it under another name. `mustBeFree` throws while
 * somebody may have the state file open, who would go on with the one taken away.
 */
export async function restoreState(
  c: Pick<CopiesConfig, "dir">,
  stateFile: string,
  client: Client,
  mustBeFree: () => Promise<void>,
  name?: string,
  now = Date.now(),
): Promise<{ name: string; aside: string | null }> {
  const all = await listCopies(client);
  const from = name === undefined ? all[0] : all.find((s) => s.name === name);
  if (!from) throw new Error(name ? `the server has no copy ${name}` : "the server has no copy");
  const file = `${stateFile}.restored`;
  let ends: number;
  try {
    await fetchCopy(client, from.name, file);
    const db = openDb(file);
    try {
      checkSound(db, from.name);
      ends = lastEvent(db);
      db.transaction(() => {
        const { changes } = db.run("UPDATE sqlite_sequence SET seq = seq + ? WHERE name = 'jobs'", [
          JOBS_SKIPPED,
        ]);
        // It had no job yet, and may have got some since.
        if (changes === 0)
          db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('jobs', ?)", [JOBS_SKIPPED]);
      })();
      // All of it into the one file that is moved.
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    // Only now: what came before may have taken minutes.
    await mustBeFree();
  } catch (e) {
    // What went wrong is what counts; the next restore has to take it away too, and says if it cannot.
    await removeDb(file).catch(() => {});
    throw e;
  }
  // What SQLite keeps beside a state file may have its last writes. It goes along
  // also when the file itself is gone: SQLite would put it into the one that comes.
  const there = ["-wal", "-shm", ""].filter((end) => existsSync(`${stateFile}${end}`));
  const time = new Date(now).toISOString().replace(/\D/g, "").slice(0, 14);
  const aside = there.length > 0 ? `${stateFile}.before-${time}` : null;
  for (const end of there) await rename(`${stateFile}${end}`, `${aside}${end}`);
  for (const end of ["-wal", "-shm"]) await rm(`${file}${end}`, { force: true });
  await rename(file, stateFile);
  // From here on this host's copies are the ones that follow.
  await leave(c.dir, "copy", {
    ...{ good: new Date(from.at).toISOString(), problem: null },
    ...{ tried: new Date(now).toISOString(), ends },
  });
  return { name: from.name, aside };
}
