#!/usr/bin/env bun
/**
 * Runs the copies of the state against a real Proxmox Backup Server, on a
 * machine that is thrown away after. The tests play client and server
 * (packages/dispatcher/src/__tests__/backup-server.ts); this is what shows that
 * the real ones are like that, and that the commands of the runbook make the
 * account that config/factory.yaml names, with the rights it should have.
 *
 *   bun infra/live/prove-copies.ts
 *
 * CI's "Host setup" job runs it after prove-setup.ts, which installs the client.
 */
import { existsSync, openSync } from "node:fs";
import { chmod, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import {
  backupClient,
  copyState,
  drill,
  listCopies,
  parseCopiesConfig,
  restoreState,
} from "../../packages/dispatcher/src/copies";
import { openDb, Store } from "../../packages/dispatcher/src/store";
import { ROOT, readConfig, run } from "../cli";

/** The server version this was proven with; prove a newer one here before running it. */
const SERVER = "proxmox-backup-server=4.2.15-1";
const SIGNERS = "https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg";
const SIGNERS_SHA = "136673be77aba35dcce385b28737689ad64fd785a797e57897589aed08db6e45";
const LIB = "/usr/lib/x86_64-linux-gnu/proxmox-backup";
/** Where the server wants its files to be in memory; a container has that here only. */
const SHARED = "/dev/shm/proxmox-backup";

/** Why this is no machine to do that to, or null. */
function refusal(): string | null {
  if (process.arch !== "x64") return "only on x86_64, there is no client for another";
  if (process.getuid?.() !== 0) return "only as root";
  if (!["/.dockerenv", "/run/.containerenv"].some((f) => existsSync(f)) || !process.env.CI)
    return "only in a container that is thrown away after, with CI set";
  if (existsSync("/etc/proxmox-backup")) return "not where there is a backup server";
  return Bun.which("proxmox-backup-client") ? null : "only after infra/live/prove-setup.ts";
}

/** The commands under "The account" in the runbook: once, for a token, and to take one away. */
async function commands(names: Record<string, string>): Promise<[string, string, string]> {
  const text = await Bun.file(new URL("docs/runbooks/state-copies.md", ROOT)).text();
  const account = text.split("## The account\n")[1] ?? "";
  const blocks = [...account.matchAll(/```bash\n([\s\S]*?)```/g)].map(([, block = ""]) =>
    block.replace(/<([\w-]+)>/g, (is, name: string) => names[name] ?? is),
  );
  const [once, token, remove, ...more] = blocks;
  if (!once || !token || !remove || more.length > 0 || /<[\w-]+>/.test(blocks.join()))
    throw new Error("the runbook's commands for the account are not what this knows");
  return [once, token, remove];
}

async function startServer(dir: string): Promise<() => void> {
  await $`curl -fsSL -o ${dir}/keyring.gpg ${SIGNERS}`;
  const sum = new Bun.CryptoHasher("sha256").update(await Bun.file(`${dir}/keyring.gpg`).bytes());
  if (sum.digest("hex") !== SIGNERS_SHA) throw new Error("the keyring is not the pinned one");
  await $`install -m 0644 ${dir}/keyring.gpg /usr/share/keyrings/proxmox-archive-keyring.gpg`;
  await Bun.write(
    "/etc/apt/sources.list.d/proxmox.sources",
    `Types: deb
URIs: http://download.proxmox.com/debian/pbs
Suites: trixie
Components: pbs-no-subscription
Signed-By: /usr/share/keyrings/proxmox-archive-keyring.gpg
`,
  );
  await $`apt-get update -qq`.quiet();
  await $`apt-get install -y -qq --no-install-recommends ${SERVER}`
    .env({ ...process.env, DEBIAN_FRONTEND: "noninteractive" })
    .quiet();
  await $`install -d -o backup -g backup ${SHARED} && ln -s ${SHARED} /run/proxmox-backup`;
  // Both write to its end.
  const log = openSync(`${dir}/server.log`, "a");
  const io = { stdin: "ignore", stdout: log, stderr: log } as const;
  const started = [
    Bun.spawn([`${LIB}/proxmox-backup-api`], io),
    // Once the first answers: by then it has made the certificate and every key.
    Bun.spawn(
      [
        ...["setpriv", "--reuid", "backup", "--regid", "backup", "--init-groups", "sh", "-c"],
        `until curl -so /dev/null http://127.0.0.1:82/; do sleep 0.2; done; exec ${LIB}/proxmox-backup-proxy`,
      ],
      io,
    ),
  ];
  const stop = () => {
    for (const p of started) p.kill();
  };
  for (let n = 0; n < 60; n++) {
    const r = await $`curl -ks -o ${dir}/answer https://127.0.0.1:8007/`.nothrow();
    if (r.exitCode === 0) return stop;
    await Bun.sleep(1000);
  }
  stop();
  throw new Error(
    `the backup server does not answer:\n${(await Bun.file(`${dir}/server.log`).text()).slice(-2000)}`,
  );
}

async function main(): Promise<number> {
  const no = refusal();
  if (no) {
    console.error(`${no}: it makes this machine a backup server`);
    return 2;
  }
  let wrong = 0;
  const check = (what: string, holds: boolean, seen: unknown = "") => {
    console.log(`${holds ? "holds" : "FAILS"}: ${what}`);
    if (holds) return;
    wrong++;
    if (seen !== "") console.log(seen);
  };
  const failure = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => "it worked",
      (e: Error) => e.message,
    );

  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { copies: { repository: string; namespace: string } };
  };
  const { repository, namespace } = dispatcher.copies;
  const [, user, token, datastore] =
    /^([\w-]+)@pbs!([\w-]+)@[^:]+:([\w-]+)$/.exec(repository) ?? [];
  if (!user || !token || !datastore) throw new Error(`${repository} is no token of a pbs user`);
  const [once, makeToken, removeToken] = await commands({ user, token, datastore, namespace });

  const dir = await mkdtemp(join(tmpdir(), "af-copies-"));
  // The server works as a user of its own.
  await chmod(dir, 0o755);
  const stop = await startServer(dir);
  try {
    await $`proxmox-backup-manager datastore create ${datastore} ${dir}/datastore`.quiet();
    const did = async (script: string) => {
      const r = await $`bash -euo pipefail -c ${script}`.quiet().nothrow();
      return { holds: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const cfg = parseCopiesConfig({
      ...dispatcher.copies,
      repository: `${user}@pbs!${token}@127.0.0.1:${datastore}`,
      fingerprint: /Fingerprint \(sha256\): (\S+)/.exec(
        await $`proxmox-backup-manager cert info`.text(),
      )?.[1],
      ...{ token_file: join(dir, "token"), dir: join(dir, "copies") },
    });
    /** As the runbook says, and what it shows goes where the secret belongs. */
    const newToken = async () => {
      const { holds, out, err } = await did(makeToken);
      const secret = /"value": "([^"]+)"/.exec(out)?.[1];
      if (!holds || !secret) throw new Error(`there is no token: ${err}`);
      await Bun.write(cfg.tokenFile, `${secret}\n`);
      await chmod(cfg.tokenFile, 0o600);
      return backupClient(cfg);
    };

    const made = await did(once);
    check("the runbook's commands make the account", made.holds, made.err);
    let client = await newToken();

    const file = join(dir, "state.sqlite");
    const db = openDb(file);
    const store = new Store(db);
    const add = (ticket: string) =>
      store.enqueue({ ticket, target: "app", class: "backend", ticketId: ticket });
    const tickets = () => {
      const is = openDb(file);
      const all = new Store(is).open().map((j) => j.ticket);
      is.close();
      return all.join();
    };
    // The server names a copy by its second, and takes none of the same one again.
    const copy = async () => {
      const [last] = await listCopies(client);
      if (last) await Bun.sleep(Math.max(0, last.at + 1000 - Date.now()));
      await copyState(cfg, file, client);
    };
    check("there is no copy at first", (await listCopies(client)).length === 0);
    add("ENG-1");
    await copy();
    const [first] = await listCopies(client);
    check("a copy arrives and is listed", first !== undefined);
    add("ENG-2");
    await copy();
    const all = await listCopies(client);
    check("the next one is taken for this host's own, and is the newest", all.length === 2, all);
    const is = await drill(cfg, file, client);
    check("the drill holds", is.name === all[0]?.name && is.events === 2 && is.jobs === 2, is);

    const deleted = await failure(client(["snapshot", "forget", all[0]?.name ?? ""]));
    check("the account cannot delete one", /missing .*Datastore\.Prune/.test(deleted), deleted);
    const other = { ...cfg, fingerprint: Array(32).fill("ab").join(":") };
    const stranger = await failure(listCopies(await backupClient(other)));
    check("a server with another certificate is refused", /certificate/.test(stranger), stranger);

    const old = client;
    const removed = await did(removeToken);
    check("the runbook's command takes the token away", removed.holds, removed.err);
    const refused = await failure(listCopies(old));
    check("which opens nothing then", refused.includes("authentication failed"), refused);
    client = await newToken();
    await copy();
    check("with a new one it goes on", (await listCopies(client)).length === 3);

    db.close();
    const free = async () => {};
    await restoreState(cfg, file, client, free, first?.name);
    check("a copy that is named is put back", tickets() === "ENG-1", tickets());
    await restoreState(cfg, file, client, free);
    check("and so is the newest", tickets() === "ENG-1,ENG-2", tickets());
  } finally {
    stop();
  }
  console.log(wrong === 0 ? "the copies of the state are proven" : `${wrong} do not hold`);
  return wrong === 0 ? 0 : 1;
}

if (import.meta.main) run(main);
