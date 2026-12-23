/**
 * The backup client and its server, played by a program that keeps the files in
 * a folder. Options, names and answers are those of proxmox-backup-client 4.2;
 * what it is called with that it does not know ends it, as the real one does.
 */
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PLAYED = `#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
const dir = DIR;
const fail = (m) => { console.error("Error: " + m); process.exit(255); };
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const env = process.env;
if (existsSync(dir + "/hangs")) { console.error("it waits"); await Bun.sleep(60_000); }
if (existsSync(dir + "/fails")) fail(readFileSync(dir + "/fails", "utf8"));
if (env.PBS_PASSWORD !== "a-token-of-the-server") fail("authentication failed - invalid credentials");
if (env.PBS_REPOSITORY !== "factory@pbs!host@backup.example:main") fail("no such repository");
if (!/^(ab:){31}ab$/.test(env.PBS_FINGERPRINT ?? "")) fail("certificate validation failed");
if (option("--ns") !== "factory") fail("no such namespace");
const timeOf = (name) => new Date(Number(name) * 1000).toISOString().replace(".000Z", "Z");
const [command, ...rest] = args;
if (command === "backup") {
  if (option("--backup-type") !== "host" || option("--backup-id") !== "agent-factory") fail("group");
  const [, archive, path] = /^([\\w-]+\\.img):(.+)$/.exec(args[1]) ?? fail("spec");
  const now = existsSync(dir + "/now") ? readFileSync(dir + "/now", "utf8") : String(Math.floor(Date.now() / 1000));
  mkdirSync(dir + "/copies/" + now, { recursive: true });
  copyFileSync(path, dir + "/copies/" + now + "/" + archive + ".fidx");
  writeFileSync(dir + "/copies/" + now + "/index.json.blob", "");
  if (existsSync(dir + "/breaks")) fail("connection lost");
} else if (command === "snapshot" && rest[0] === "list") {
  if (option("--output-format") !== "json" || args[2] !== "host/agent-factory") fail("list");
  console.log(JSON.stringify(readdirSync(dir + "/copies").map((t) => ({
    "backup-type": "host", "backup-id": "agent-factory", "backup-time": Number(t),
    files: readdirSync(dir + "/copies/" + t).map((filename) => ({ filename, size: 1 })),
    owner: "factory@pbs!host", protected: false,
  }))));
} else if (command === "restore") {
  const [name, archive, target] = rest;
  const t = readdirSync(dir + "/copies").find((t) => "host/agent-factory/" + timeOf(t) === name);
  if (!t) fail("no such snapshot " + name);
  if (existsSync(target)) fail("File exists (os error 17)");
  copyFileSync(dir + "/copies/" + t + "/" + archive + ".fidx", target);
} else fail("no such command '" + command + "'");
`;

export interface BackupServer {
  /** The program to call. */
  program: string;
  /** `dispatcher.copies` for it. */
  config: Record<string, unknown>;
  /** When it thinks it is, in ms. */
  now(at: number): void;
  /** Makes every call end with this, or work again. */
  fails(why: string | null): void;
  hangs(): void;
  /** Whether a copy arrives and the client never hears of it. */
  breaks(on: boolean): void;
  /** The files of the copies that it has, the oldest first. */
  files(): string[];
  /** One that broke off, or is being made: the server has no index of it yet. */
  addBroken(at: number): void;
}

export function backupServer(root: string): BackupServer {
  const dir = join(root, "backup-server");
  mkdirSync(join(dir, "copies"), { recursive: true });
  const program = join(dir, "proxmox-backup-client");
  writeFileSync(
    program,
    PLAYED.replace("DIR", () => JSON.stringify(dir)),
  );
  chmodSync(program, 0o755);
  writeFileSync(join(dir, "token"), "a-token-of-the-server\n");
  const second = (at: number) => String(Math.floor(at / 1000));
  return {
    program,
    config: {
      ...{ repository: "factory@pbs!host@backup.example:main", namespace: "factory" },
      ...{ fingerprint: Array(32).fill("ab").join(":"), token_file: join(dir, "token") },
      ...{ dir: join(root, "copies"), max_age_minutes: 20, drill_max_age_hours: 30 },
    },
    now: (at) => writeFileSync(join(dir, "now"), second(at)),
    fails: (why) =>
      why === null
        ? rmSync(join(dir, "fails"), { force: true })
        : writeFileSync(join(dir, "fails"), why),
    hangs: () => writeFileSync(join(dir, "hangs"), ""),
    breaks: (on) =>
      on ? writeFileSync(join(dir, "breaks"), "") : rmSync(join(dir, "breaks"), { force: true }),
    files: () =>
      readdirSync(join(dir, "copies"))
        .sort()
        .map((t) => join(dir, "copies", t, "state.img.fidx")),
    addBroken: (at) => {
      mkdirSync(join(dir, "copies", second(at)));
      writeFileSync(join(dir, "copies", second(at), "state.img.fidx"), "");
    },
  };
}
