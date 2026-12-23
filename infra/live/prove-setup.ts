#!/usr/bin/env bun
/**
 * Runs infra/dispatcher/setup.sh for real, as root, on a machine that is thrown
 * away after: a first setup, the same again, a second release, one that does
 * not come up, one that comes up and does not work, one after which the way back
 * fails too, and one that cannot be installed. Then the host follows a main of
 * its own (deploy-self.ts): a green commit, a red one, and one that does not work.
 *
 *   bun infra/live/prove-setup.ts
 *
 * CI's "Host setup" job runs it in its own container. No container has a
 * systemd, so that is played. It starts the real dispatcher, but what only
 * systemd can tell is not shown here: that the units are valid, and that their
 * sandbox lets the release run. setup.sh checks those itself at every deploy.
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { $ } from "bun";
import { ROOT, readConfig, run } from "../cli";

const BUN = Bun.version;
const HOST = "dispatcher.example.com";
const RELEASES = "/opt/agent-factory-releases";
const APP = "/opt/agent-factory";
const PLAY = "/opt/af-played";
const LOCK = "/run/lock/agent-factory-setup.lock";
const SECRETS = "/etc/agent-factory/secrets";

const MAIN = "packages/dispatcher/src/main.ts";
const UNIT = "agent-factory-dispatcher.service";

/** systemd as setup.sh meets it. The dispatcher is the one service that it really runs. */
const PLAYED: Record<string, string> = {
  systemctl: `echo "$*" >> ${PLAY}/calls
runs() { [ -e ${PLAY}/pid ] && kill -0 "$(cat ${PLAY}/pid)" 2>/dev/null; }
end() {
  runs || return 0
  kill "$(cat ${PLAY}/pid)"
  n=0
  while runs && [ $n -lt 100 ]; do n=$((n + 1)); /bin/sleep 0.1; done
}
case "$1 $2" in
  "start --no-block") [ ! -e ${PLAY}/no-proofs ] || exit 1 ;;
  "stop ${UNIT}") end ;;
  "restart ${UNIT}") end
    cd ${APP} || exit 1
    # Without setup.sh's lock, which it would keep.
    setsid setpriv --reuid dispatcher --regid dispatcher --init-groups \\
      /usr/local/bin/bun ${MAIN} > ${PLAY}/log 2>&1 9>&- &
    echo $! > ${PLAY}/pid
    n=0
    while runs && ! grep -q "dispatcher started" ${PLAY}/log && [ $n -lt 200 ]; do
      n=$((n + 1)); /bin/sleep 0.1
    done ;;
esac
case "$1" in
  is-active) case "$2" in *.timer)
      if grep -qsx "$2" ${PLAY}/off; then echo inactive; exit 3; else echo active; exit 0; fi ;;
    esac
    runs && echo active || { echo failed; exit 3; } ;;
  show) shift; for unit; do :; done
    # A timer has no next run while its own service runs, and the deploy's is what deploys.
    # Its calendar says one all the same, or that there never is one.
    next="Sun 2026-12-13 10:00:00 UTC"
    calendar="$next"
    ! grep -qsx "$unit" ${PLAY}/busy || next=
    [ "$unit" != agent-factory-deploy.timer ] || [ ! -e ${PLAY}/never ] || { next= calendar="(null)"; }
    case "$2" in
      LoadState) [ -e "/etc/systemd/system/$unit" ] && echo loaded || echo not-found ;;
      DropInPaths) ls "/etc/systemd/system/$unit.d/"* 2>/dev/null || : ;;
      FragmentPath) echo "/etc/systemd/system/$unit" ;;
      NextElapseUSecRealtime) echo "$next" ;;
      TimersCalendar) echo "{ OnCalendar=*-*-* 10:00:00 ; next_elapse=$calendar }" ;;
      SubState) runs && echo running || echo failed ;;
      NRestarts) echo 0 ;;
    esac ;;
esac`,
  // The probe itself is real, as the service's user.
  "systemd-run": `while [ "\${1#/opt/bun-}" = "$1" ]; do shift; done
exec runuser -u dispatcher -- "$@"`,
  "systemd-analyze": "exit 0",
  // The server of the backup client answers what `${PLAY}/client` says, when there is one.
  curl: `case "$*" in *proxmox-backup-client_*) if [ -e ${PLAY}/client ]; then cat ${PLAY}/client; exit 0; fi ;; esac
exec /usr/bin/curl "$@"`,
  journalctl: `cat ${PLAY}/log`,
  sleep: "exit 0",
};

/** Changes one place of a file. */
async function swap(file: string, from: string, to: string): Promise<void> {
  const text = await Bun.file(file).text();
  if (text.split(from).length !== 2) throw new Error(`${file} does not have this once: ${from}`);
  await Bun.write(
    file,
    text.replace(from, () => to),
  );
}
export const STORE = "packages/dispatcher/src/store.ts";
/** The store with one more migration behind its last, whichever that is and whatever follows. */
export function withMigration(store: string): string {
  const from = store.indexOf("export const MIGRATIONS");
  const end = store.indexOf("\n];\n", from);
  if (from < 0 || end < 0) throw new Error(`${STORE} does not have its migrations as it did`);
  const more = `\n  "CREATE TABLE more (x INTEGER) STRICT;",`;
  return store.slice(0, end) + more + store.slice(end);
}
/** A dispatcher that comes up and is not the one it should be. */
const wrongOne = (dir: string) =>
  swap(`${dir}/${MAIN}`, "releaseAnswer(deploy.dir, release)", 'releaseAnswer(deploy.dir, "x")');
const dies = (dir: string) =>
  Bun.write(`${dir}/${MAIN}`, 'throw new Error("it does not start");\n');

/**
 * Without the loop: what it needs (the tracker's key, the bot's token, an
 * agent's credential) is not the setup's to make, and a host has it or not.
 */
const loopless = async (dir: string) => {
  const file = `${dir}/config/factory.yaml`;
  const text = await Bun.file(file).text();
  const on = /^(\s+enabled:) true( # the runbook says what it needs.*)$/m;
  if (!on.test(text)) throw new Error(`${file} does not switch the loop on as it did`);
  await Bun.write(file, text.replace(on, "$1 false$2"));
};

async function release(name: string, change?: (dir: string) => Promise<unknown>): Promise<string> {
  const dir = `${RELEASES}/${name}`;
  await mkdir(dir, { recursive: true });
  await $`git -C ${ROOT.pathname} archive HEAD | tar -x -C ${dir}`;
  await loopless(dir);
  await change?.(dir);
  return dir;
}

async function setup(dir: string, bun = BUN) {
  const env = { ...process.env, PATH: `${PLAY}/bin:${process.env.PATH}` };
  const r = await $`bash ${dir}/infra/dispatcher/setup.sh ${bun} ${HOST}`
    .env(env)
    .quiet()
    .nothrow();
  return { code: r.exitCode, said: `${r.stdout}${r.stderr}` };
}

const owned = async (path: string) => (await $`stat -c ${"%U:%G %a"} ${path}`.text()).trim();
const sum = async () =>
  (
    await $`cat ${SECRETS}/operator.token ${SECRETS}/forge-webhook.secret ${SECRETS}/upload.key | sha256sum`.text()
  ).trim();

/** Why this is no machine to do that to; null in a container without a dispatcher. */
function refusal(): string | null {
  if (process.getuid?.() !== 0) return "only as root";
  if (!["/.dockerenv", "/run/.containerenv"].some((f) => existsSync(f)) || !process.env.CI)
    return "only in a container that is thrown away after, with CI set";
  // A host's own, whose releases may be gone.
  const there = [APP, RELEASES, SECRETS, "/run/systemd/system"].filter((f) =>
    lstatSync(f, { throwIfNoEntry: false }),
  );
  return there.length ? `not where there is ${there.join(", ")}` : null;
}

const { dispatcher } = (await readConfig("factory.yaml")) as {
  dispatcher: {
    operator: { port: number };
    webhooks: { port: number };
    deploy: { repo: string; check: string; token_file: string; dir: string };
  };
};

/** A forge of its own, with a main that the host has to follow. Returns all that was said. */
async function follow(
  check: (what: string, holds: boolean, seen?: string) => void,
  live: () => string,
  results: () => Promise<string[]>,
): Promise<string[]> {
  const dir = "/opt/af-origin";
  const states = new Map<string, string>();
  const forge = Bun.serve({
    ...{ port: 0, hostname: "127.0.0.1" },
    fetch: async (req) => {
      const { pathname, searchParams } = new URL(req.url);
      if (req.headers.get("authorization") !== "token a-deploy-token")
        return new Response("", { status: 403 });
      const commit = /\/commits\/([0-9a-f]{40})\/statuses$/.exec(pathname)?.[1];
      const status = commit && searchParams.get("page") === "1" && states.get(commit);
      const is = { id: 1, context: dispatcher.deploy.check, status };
      if (commit) return Response.json(status ? [is] : []);
      if (pathname.startsWith("/api/")) return Response.json({ workflow_runs: [], total_count: 0 });
      // Git can read a repo from plain files.
      const file = Bun.file(`${dir}/.git${pathname.replace(/^\/o\/r\.git/, "")}`);
      return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
    },
  });
  await $`git init -q -b main ${dir}`;
  await $`git -C ${ROOT.pathname} archive HEAD | tar -x -C ${dir}`;
  const own = `http://127.0.0.1:${forge.port}/o/r`;
  await swap(`${dir}/config/factory.yaml`, dispatcher.deploy.repo, own);
  await loopless(dir);
  const git = new $.Shell().cwd(dir).env({
    ...(process.env as Record<string, string>),
    ...{ GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com" },
    ...{ GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" },
  });
  const commit = async (what: string, state: string) => {
    await git`git add -A && git commit -q --allow-empty -m ${what} && git update-server-info`;
    const id = (await git`git rev-parse HEAD`.text()).trim();
    states.set(id, state);
    return id;
  };
  await Bun.write(dispatcher.deploy.token_file, "a-deploy-token\n");
  const base = await commit("base", "success");
  const first = `${RELEASES}/1000000006-${base.slice(0, 12)}`;
  await $`mkdir ${first} && git -C ${dir} archive HEAD | tar -x -C ${first}`;
  const said = [(await setup(first)).said];
  const look = async () => {
    const env = { ...process.env, PATH: `${PLAY}/bin:${process.env.PATH}` };
    // It is the timer's own service, and the live proofs of a deploy before may still run.
    await Bun.write(
      `${PLAY}/busy`,
      "agent-factory-deploy.timer\nagent-factory-live-proofs.timer\n",
    );
    const r = await $`bun ${APP}/infra/dispatcher/deploy-self.ts`
      .cwd(APP)
      .env(env)
      .quiet()
      .nothrow();
    await $`rm ${PLAY}/busy`;
    said.push(`${r.stdout}${r.stderr}`);
    const answer = await fetch(`http://127.0.0.1:${dispatcher.webhooks.port}/release`);
    return { status: answer.status, is: JSON.stringify(await answer.json()) };
  };
  const isLive = (id: string) => live().endsWith(`-${id.slice(0, 12)}`);
  const all = () => said.join("\n");
  let is = await look();
  check("a host with the newest commit stays as it is", is.status === 200 && isLive(base), all());
  const next = await commit("in CI", "pending");
  is = await look();
  check("a newer one waits for CI", is.is.includes(`${next} is in CI`) && isLive(base), is.is);
  states.set(next, "success");
  is = await look();
  check("and goes live by itself once it is green", is.status === 200 && isLive(next), all());
  check(
    "while its timer's service runs, and the quick live proofs, all of them later",
    (said.at(-1) ?? "").includes(
      "quick live proofs going, all of them next after the ones that run now",
    ),
    said.at(-1),
  );
  const red = await commit("red", "failure");
  is = await look();
  check(
    "a red one never does, and is said",
    is.status === 503 && is.is.includes(`${red} did not pass CI`) && isLive(next),
    is.is,
  );
  await wrongOne(dir);
  const wrong = await commit("green and of no use", "success");
  is = await look();
  check(
    "a green one that does not work is taken back",
    is.status === 503 && is.is.includes(`${wrong}: it did not hold`) && isLive(next),
    all(),
  );
  const before = (await results()).length;
  is = await look();
  check(
    "and is not tried again",
    is.is.includes(wrong) && (await results()).length === before,
    is.is,
  );
  await forge.stop(true);
  return said;
}

async function main(): Promise<number> {
  const no = refusal();
  if (no) {
    console.error(`${no}: it sets this machine up as a dispatcher`);
    return 2;
  }
  await mkdir(`${PLAY}/bin`, { recursive: true });
  for (const [name, script] of Object.entries(PLAYED)) {
    await Bun.write(`${PLAY}/bin/${name}`, `#!/bin/sh\n${script}\n`);
    await chmod(`${PLAY}/bin/${name}`, 0o755);
  }
  await $`git config --global --add safe.directory ${ROOT.pathname.replace(/\/$/, "")}`;

  let wrong = 0;
  const check = (what: string, holds: boolean, seen = "") => {
    console.log(`${holds ? "holds" : "FAILS"}: ${what}`);
    if (holds) return;
    wrong++;
    if (seen) console.log(seen);
  };
  /** What every run said, where no secret may be. */
  const all: string[] = [];
  const live = () => (existsSync(APP) ? readlinkSync(APP) : "none");

  const one = await release("1000000001-aaaaaaaaaaaa");
  const first = await setup(one);
  check(
    "a fresh host is set up",
    first.code === 0 && first.said.includes("host ready"),
    first.said,
  );
  check("the release is live", live() === one, live());
  check("its Bun is on PATH", (await $`/usr/local/bin/bun --version`.text()).trim() === BUN);
  const modes = {
    [SECRETS]: "root:dispatcher 750",
    [`${SECRETS}/operator.token`]: "root:dispatcher 640",
    [`${SECRETS}/forge-webhook.secret`]: "root:dispatcher 640",
    [`${SECRETS}/upload.key`]: "root:dispatcher 640",
    "/etc/agent-factory/dispatcher.env": "root:dispatcher 640",
    "/var/lib/agent-factory": "dispatcher:dispatcher 750",
  };
  for (const [path, want] of Object.entries(modes)) {
    const is = await owned(path);
    check(`${path} is ${want}`, is === want, is);
  }
  const cert = await $`openssl x509 -in /etc/agent-factory/tls/upload.crt -noout -checkhost ${HOST}`
    .nothrow()
    .text();
  check("the upload certificate is for its name", cert.includes("does match"), cert);
  // Proxmox makes none for another machine.
  if (process.arch === "x64") {
    const client = await $`runuser -u dispatcher -- proxmox-backup-client version`
      .quiet()
      .nothrow();
    check("the dispatcher has the backup client", client.exitCode === 0, `${client.stderr}`);

    const answered = async (status: string) => {
      await Bun.write(`${PLAY}/client`, status);
      const r = await setup(one);
      await $`rm ${PLAY}/client`;
      return r;
    };
    const path = "/usr/bin/proxmox-backup-client";
    // Put in its place, not written to: one that still runs cannot be ("Text file busy", in CI).
    await $`sh -c ${`cp -p ${path} ${path}.new && echo x >> ${path}.new && mv ${path}.new ${path}`}`;
    const other = await answered("503");
    check(
      "one that somebody changed does not stay",
      other.code === 1 && other.said.includes("is not as it was installed"),
      other.said,
    );
    await $`dpkg --remove proxmox-backup-client`.quiet();
    const gone = await answered("404");
    check(
      "a version that is there no more has to be pinned anew",
      gone.code === 1 && gone.said.includes("pin another one"),
      gone.said,
    );
    const down = await answered("503");
    check(
      "a server that is down stops no release, and is said",
      down.code === 0 && down.said.includes("cannot be fetched now (503)"),
      down.said,
    );
    const back = await setup(one);
    check(
      "and the next setup has the client again",
      back.code === 0 && existsSync(path),
      back.said,
    );
  }
  check(
    "that no copies of the state are made yet is said",
    first.said.includes(`${SECRETS}/state-copies.token is missing`),
    first.said,
  );

  const before = await sum();
  await chmod(`${SECRETS}/operator.token`, 0o644);
  const again = await setup(one);
  check("a second run is fine too", again.code === 0, again.said);
  check("and keeps every secret", (await sum()) === before);
  check("and repairs a mode", (await owned(`${SECRETS}/operator.token`)).endsWith(" 640"));

  const two = await release("1000000002-bbbbbbbbbbbb");
  const second = await setup(two);
  check("a newer release takes over", second.code === 0 && live() === two, second.said);

  const said = await Bun.file(`${PLAY}/calls`).text();
  const PROOFS = "agent-factory-live-proofs";
  const QUICK = "agent-factory-quick-proofs";
  check(
    "the quick live proofs are started, and all of them every night",
    said.includes(`start --no-block ${QUICK}.service`) &&
      !said.includes(`start --no-block ${PROOFS}.service`) &&
      said.includes(`restart ${PROOFS}.timer`),
    said,
  );

  const WATCH = "agent-factory-template-rebuild.path";
  check(
    "a run that asks for a new template is heard, also after a boot",
    said.includes(`enable --quiet ${WATCH}`) && said.includes(`restart ${WATCH}`),
    said,
  );

  const COPIES = ["agent-factory-state-copy", "agent-factory-state-drill"];
  check(
    "and so are the copies of the state and their drill",
    COPIES.every((name) => said.includes(`restart ${name}.timer`)),
    said,
  );

  // The new release does not stay up, the old one does. That one is from
  // before there were live proofs and copies.
  const NEWER = [PROOFS, ...COPIES];
  const files = NEWER.flatMap((name) => [`${name}.service`, `${name}.timer`]);
  await $`rm ${files.map((file) => `${two}/infra/dispatcher/${file}`)}`;
  const three = await release("1000000003-cccccccccccc", dies);
  const failed = await setup(three);
  check(
    "one that does not stay up is taken back",
    failed.code === 1 && failed.said.includes(`${two} is live again`) && live() === two,
    failed.said,
  );
  check(
    "and no unit is left that the old one does not have",
    !readdirSync("/etc/systemd/system").some((f) => files.includes(f)),
  );
  check("with its last lines shown", failed.said.includes("it does not start"));

  // Up, with the state file at a schema of its own, and of no use.
  const operator = async (method: string, path: string, body?: string) => {
    const token = (await Bun.file(`${SECRETS}/operator.token`).text()).trim();
    const headers = { Authorization: `Bearer ${token}` };
    const url = `http://127.0.0.1:${dispatcher.operator.port}${path}`;
    return (await fetch(url, { method, headers, ...(body && { body }) })).json();
  };
  const paused = async () => {
    const is = (await operator("GET", "/status")) as { paused: { source: string }[] };
    return is.paused.map((p) => p.source).join();
  };
  await operator("POST", "/pause", '{"reason":"to see it again"}');
  const useless = await setup(
    await release("1000000003-dddddddddddd", async (dir) => {
      await wrongOne(dir);
      const file = `${dir}/${STORE}`;
      await Bun.write(file, withMigration(await Bun.file(file).text()));
    }),
  );
  check(
    "one that comes up and does not work is taken back",
    useless.code === 1 &&
      useless.said.includes("the dispatcher that answers is x") &&
      useless.said.includes(`${two} is live again`) &&
      live() === two,
    useless.said,
  );
  check(
    "with the state file from before it, which the old one can read",
    useless.said.includes("had brought the state file from schema") &&
      (await paused()) === "operator",
    useless.said,
  );

  // And one where the old one does not come up again either.
  await dies(two);
  const lost = await setup(await release("1000000003-ffffffffffff", dies));
  check(
    "a way back that fails is said",
    lost.code === 1 && lost.said.includes("the host is between releases"),
    lost.said,
  );
  const next = await release("1000000003-gggggggggggg");
  const mended = await setup(next);
  check("and the next one that works mends it", mended.code === 0 && live() === next, mended.said);
  check("with everything that was kept", (await paused()) === "operator");

  const four = await release("1000000004-dddddddddddd", (dir) =>
    Bun.write(`${dir}/infra/proxmox/build-template.ts`, 'throw new Error("does not load");\n'),
  );
  const calls = statSync(`${PLAY}/calls`).size;
  const broken = await setup(four);
  const since = (await Bun.file(`${PLAY}/calls`).text()).slice(calls);
  check(
    "one whose code does not load changes nothing that is live",
    broken.code === 1 && live() === next && !/^(?!show|daemon-reload)./m.test(since),
    `${broken.said}${since}`,
  );
  await Bun.write(`${PLAY}/never`, "");
  const never = await setup(next);
  await $`rm ${PLAY}/never`;
  check(
    "a timer that would never run again is refused",
    never.code === 1 && never.said.includes("agent-factory-deploy.timer has no next run"),
    never.said,
  );
  await Bun.write(`${PLAY}/off`, "agent-factory-state-copy.timer\n");
  const off = await setup(next);
  await $`rm ${PLAY}/off`;
  check(
    "so is one that did not start",
    off.code === 1 && off.said.includes("agent-factory-state-copy.timer is inactive"),
    off.said,
  );
  const still = await setup(next);
  check("and the next setup mends that", still.code === 0 && live() === next, still.said);
  const dropIn = "/etc/systemd/system/agent-factory-dispatcher.service.d";
  await Bun.write(`${dropIn}/mine.conf`, "[Service]\n");
  const changed = await setup(next);
  check(
    "a unit that somebody changed on the host is refused",
    changed.code === 1 && changed.said.includes(`${dropIn}/mine.conf`),
    changed.said,
  );
  await $`rm -r ${dropIn}`;
  const pinned = await setup(one, "0.0.1");
  check(
    "a Bun nobody pinned is refused",
    pinned.code === 1 && pinned.said.includes("no pinned sha256"),
    pinned.said,
  );

  const five = await release("1000000005-eeeeeeeeeeee");
  const locked = await $`flock ${LOCK} bash ${five}/infra/dispatcher/setup.sh ${BUN} ${HOST}`
    .quiet()
    .nothrow();
  check("a second setup at the same time is told apart", locked.exitCode === 75 && live() === next);
  const kept = (...all: string[]) =>
    readdirSync(RELEASES).sort().join() === all.map((r) => r.split("/").at(-1)).join();
  const worker = Bun.spawn(["/bin/sleep", "600"], { cwd: one });
  const last = await setup(five);
  check(
    "the two live before it are kept, none that failed, and one that is still in use",
    last.code === 0 && kept(one, two, next, five) && last.said.includes("is still in use"),
    `${last.said}${readdirSync(RELEASES)}`,
  );
  worker.kill();
  await worker.exited;
  await Bun.write(`${PLAY}/no-proofs`, "");
  const half = await setup(five);
  await $`rm ${PLAY}/no-proofs`;
  check(
    "an error after the switch is said, and the release stays",
    half.code === 1 && half.said.includes("the quick live proofs did not start") && live() === five,
    half.said,
  );
  check("one that nobody uses any more goes", kept(two, next, five), `${readdirSync(RELEASES)}`);
  const results = async () => {
    const text = await Bun.file(`${dispatcher.deploy.dir}/deploys.jsonl`).text();
    return (Bun.JSONL.parse(text) as { result: string }[]).map((r) => r.result);
  };
  const went = (await results()).join();
  check(
    "how each of them went is on record",
    went ===
      (process.arch === "x64" ? "live,refused,refused,live," : "") +
        "live,live,live,taken_back,taken_back,between,live,refused,between,between,live,refused,refused,live,live_with_error",
    went,
  );
  const runs = [
    first,
    again,
    second,
    failed,
    useless,
    lost,
    mended,
    broken,
    never,
    off,
    still,
    changed,
    pinned,
    last,
    half,
  ];
  all.push(...runs.map((r) => r.said), ...(await follow(check, live, results)));
  for (const name of ["operator.token", "forge-webhook.secret", "upload.key"]) {
    const secret = (await Bun.file(`${SECRETS}/${name}`).text()).trim().split("\n");
    // Each line of a key: they all start with the same one.
    const lines = secret.filter((l) => l.length > 20 && !l.startsWith("-----"));
    const said = all.join();
    check(`${name} is in nothing it says`, !!lines[0] && !lines.some((l) => said.includes(l)));
  }
  console.log(wrong ? `${wrong} do not hold` : "setup.sh is proven");
  return wrong ? 1 : 0;
}

if (import.meta.main) run(main);
