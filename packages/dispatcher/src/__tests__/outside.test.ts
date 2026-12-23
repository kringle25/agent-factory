/** The dispatcher's process with its loop on: the repo's own config, a played forge and tracker, and no cluster. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, simpleLayer } from "@agent-factory/context";
import { start } from "../main";
import { askForTemplates, keepTemplate } from "../outside";
import { READY_TEXT } from "./fakes";
import { Forgejo, REPO, TOKEN } from "./forgejo";
import { KEY, Linear, refusal, SECRET } from "./linear";
import { freePort, type Host, hostIn, OPERATOR_TOKEN } from "./process";

const TRACKER_SECRET = "tracker-webhook-0123";
const was = process.env.AF_FORGE_TOKEN_FILE;
let dir: string;
let host: Host;
let forge: Forgejo;
let linear: Linear;
let lines: string[];
let uploads: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "af-outside-"));
  host = hostIn(dir);
  forge = new Forgejo(join(dir, "forge.git"));
  linear = new Linear();
  Object.assign(linear.issue, { description: READY_TEXT, labels: [] });
  lines = [];
  uploads = freePort();
  const made = Bun.spawnSync([
    ...["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    ...["-nodes", "-keyout", join(dir, "key"), "-out", join(dir, "crt"), "-days", "2"],
    ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
  ]);
  expect(made.exitCode).toBe(0);
  writeFileSync(join(dir, "slice.md"), bundle(simpleLayer("Keep it simple.\n"), new Date()));
  writeFileSync(join(dir, "tracker"), SECRET);
  writeFileSync(join(dir, "tracker-key"), KEY);
  writeFileSync(join(dir, "tracker-hook"), TRACKER_SECRET);
  writeFileSync(join(dir, "bot"), TOKEN);
  process.env.AF_FORGE_TOKEN_FILE = join(dir, "bot");
  const target = join(dir, "targets/example.yaml");
  const raw = Bun.YAML.parse(await Bun.file(target).text()) as object;
  writeFileSync(target, JSON.stringify({ ...raw, forge_repo: REPO }));
  turnOn();
});
afterEach(() => {
  if (was === undefined) delete process.env.AF_FORGE_TOKEN_FILE;
  else process.env.AF_FORGE_TOKEN_FILE = was;
  forge.stop();
  linear.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** The loop on, and slow: what happens soon was not the clock's doing. */
const turnOn = (loop: object = {}, webhooks: object = {}) =>
  host.write(
    {
      webhooks: {
        port: host.port,
        forge: { secret_file: join(dir, "forge"), self: "agent-bot" },
        tracker: { secret_file: join(dir, "tracker-hook"), self: "app-1" },
        ...webhooks,
      },
      upload: {
        ...{ port: uploads, proof_port: freePort(), dir: join(dir, "uploads") },
        ...{ tls_cert: join(dir, "crt"), tls_key: join(dir, "key") },
        ...{
          token_minutes: 5,
          max_mb: { bundle: 1, transcript: 1 },
          min_free_mb: 1,
        },
      },
      transcripts: { dir: join(dir, "transcripts"), keep_days: 1 },
      loop: {
        ...{ enabled: true, target: "example", mirror: join(dir, "mirrors/app.git") },
        tracker: { client_id: "client-id", secret_file: join(dir, "tracker"), api: linear.api },
        ...{
          context_file: join(dir, "slice.md"),
          author: { name: "bot", email: "bot@example.com" },
        },
        ...{ max_jobs: 1, max_follow_ups: 1, max_deaths: 3, lease_minutes: 5 },
        proposals_per_day: 0,
        ...{ ci_start_minutes: 5, ci_max_minutes: 60 },
        ...{ tick_seconds: 60, poll_minutes: 60, sweep_minutes: 60 },
        ...loop,
      },
    },
    { forge_api: forge.access.api },
  );
const until = async (what: string, is: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(20))
    if (await is()) return;
  throw new Error(`it never came to this: ${what}\n${lines.join("\n")}`);
};
const status = async () => {
  const headers = { Authorization: `Bearer ${OPERATOR_TOKEN}` };
  const res = await fetch(`http://127.0.0.1:${host.operatorPort}/status`, { headers });
  return (await res.json()) as { loop: { last_turn: string | null }; paused: unknown[] };
};

/** Starts it; resolves with what resolves once it has stopped. */
const going = async () => {
  const stopped = Promise.withResolvers<void>();
  await start(host.config, (m) => {
    lines.push(m);
    if (m.startsWith("dispatcher stopped")) stopped.resolve();
  });
  return { stopped: stopped.promise };
};

test("a webhook wakes the loop, which reads the ticket with a person's key", async () => {
  turnOn({ tracker: { key_file: join(dir, "tracker-key"), api: linear.api } });
  const { stopped } = await going();
  try {
    // The cluster cannot be reached without its token: that holds back runs and nothing else.
    await until("a whole turn, with a sweep", async () =>
      JSON.stringify((await status()).paused).includes("proxmox"),
    );
    expect(Date.parse((await status()).loop.last_turn ?? "")).toBeGreaterThan(Date.now() - 10_000);
    expect(linear.comments).toEqual([]);
    expect(linear.writes).toEqual(["templateCreate"]);
    const served = await fetch(`https://localhost:${uploads}/runs/r-1/bundle`, {
      tls: { ca: await Bun.file(join(dir, "crt")).text() },
    });
    expect(served.status).toBe(405);

    linear.issue.labels = ["l-ready"];
    const body = JSON.stringify({
      ...{ action: "update", type: "Issue", webhookTimestamp: Date.now() },
      data: { id: linear.issue.id, identifier: "ENG-1" },
      actor: { id: "a-person", type: "user" },
    });
    const told = await fetch(`http://127.0.0.1:${host.port}/webhooks/tracker`, {
      method: "POST",
      body,
      headers: {
        "Linear-Delivery": "d-1",
        "Linear-Signature": createHmac("sha256", TRACKER_SECRET).update(body).digest("hex"),
      },
    });
    expect(await told.text()).toBe("received\n");
    // Its invariants document is not there, so it gets no further than being read.
    await until("the ticket was looked at", () => lines.some((l) => l.includes("invariants.md")));
  } finally {
    process.emit("SIGTERM", "SIGTERM");
    await stopped;
  }
  expect(linear.asked).toEqual([]);
  await expect(fetch(`https://localhost:${uploads}/`)).rejects.toThrow();
});

test("a stop waits for the turn that is under way, and then closes the state file", async () => {
  linear.issue.labels = ["l-ready"];
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<undefined>();
  linear.instead.push((_, name) => {
    if (name !== "issue") return undefined;
    asked.resolve();
    return answer.promise as never;
  });
  const { stopped } = await going();
  await asked.promise;
  process.emit("SIGTERM", "SIGTERM");
  // Twice, as a person and systemd would: the second one has nothing left to do.
  process.emit("SIGINT", "SIGINT");
  await Bun.sleep(100);
  // Others may say something meanwhile, as the alerts do of their channel.
  const stops = lines.filter((l) => /^SIG|^dispatcher stopped/.test(l));
  expect(stops).toEqual(["SIGTERM: ending the runs, then the rest"]);
  answer.resolve(undefined);
  await stopped;
  expect(lines.join("\n")).not.toContain("closed database");
});

test("a tracker that takes no template is said, and keeps nothing else from starting", async () => {
  linear.issue.labels = [];
  linear.templates = [];
  linear.before.templateCreate = () => {
    throw refusal("No room for templates");
  };
  const { stopped } = await going();
  await until("it was said", () =>
    lines.some((l) => l.includes("is not up to date, and is tried again: Linear, ")),
  );
  expect((await status()).paused).not.toContainEqual(
    expect.objectContaining({ source: "tracker" }),
  );
  process.emit("SIGTERM", "SIGTERM");
  await stopped;
});

test("a template that the tracker refused is tried again, until it takes it", async () => {
  let tries = 0;
  const said: string[] = [];
  const tracker = {
    template: async () => {
      if (++tries < 3) throw new Error("Linear is down");
      return "written" as const;
    },
  };
  await keepTemplate(tracker, (m) => said.push(m), 1);
  expect(tries).toBe(3);
  expect(said).toEqual([
    "the tracker's template for tickets is not up to date, and is tried again: Linear is down",
    "the tracker's template for tickets is not up to date, and is tried again: Linear is down",
    "the tracker's template for tickets was brought up to date",
  ]);
});

test("asks for new templates with a file, where the unit that builds them looks", async () => {
  await askForTemplates(join(dir, "wanted"), "bun is old", (m) => lines.push(m));
  expect(await Bun.file(join(dir, "wanted")).text()).toBe("bun is old\n");
  expect(lines).toEqual(["asked for new templates: bun is old"]);
});

test("with a certificate that is none, or another one's key, it does not start, nor touch the state", async () => {
  const key = await Bun.file(join(dir, "key")).text();
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  writeFileSync(join(dir, "key"), privateKey.export({ type: "pkcs8", format: "pem" }));
  await expect(start(host.config, () => {})).rejects.toThrow("is not the key of");
  writeFileSync(join(dir, "key"), key);
  writeFileSync(join(dir, "crt"), "no certificate\n");
  await expect(start(host.config, () => {})).rejects.toThrow(
    `${join(dir, "crt")} is no certificate`,
  );
  expect(existsSync(host.state)).toBe(false);
});

test.each([
  ["the tracker's secret", "tracker"],
  ["the forge's token", "bot"],
  ["the agents' rules", "slice.md"],
  ["the endpoint's key", "key"],
  ["the endpoint's certificate", "crt"],
])("without %s it does not start, nor touch the state", async (_, file) => {
  rmSync(join(dir, file));
  await expect(start(host.config, () => {})).rejects.toThrow(
    `ENOENT: no such file or directory, open '${join(dir, file)}'`,
  );
  expect(existsSync(host.state)).toBe(false);
});

test("a loop without its own account on the forge, or a class that no profile works, does not start", async () => {
  turnOn({}, { forge: undefined });
  await expect(start(host.config, () => {})).rejects.toThrow("dispatcher.webhooks.forge");
  turnOn();
  const profiles = join(dir, "profiles.yaml");
  const raw = Bun.YAML.parse(await Bun.file(profiles).text()) as { classes: object };
  writeFileSync(profiles, JSON.stringify({ ...raw, classes: { unknown: ["subscription-1"] } }));
  await expect(start(host.config, () => {})).rejects.toThrow(/class/);
  expect(existsSync(host.state)).toBe(false);
});
