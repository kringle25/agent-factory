/** What the forge's bot may do: the hook with real pushes to a repo here, and the proof of it. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { ROOT, readConfig } from "../cli";
import { proveBot } from "../live/prove-bot";

const HOOK = readFileSync(new URL("infra/forge/bot-branches.sh", ROOT), "utf8");

let dir: string;
let repo: string;
const work = () => join(dir, "work");
const install = (hook: string) =>
  writeFileSync(join(repo, "hooks/pre-receive"), hook, { mode: 0o755 });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "af-hook-"));
  repo = join(dir, "repo.git");
  await $`git init -q --bare ${repo}`.quiet();
  await $`git init -q ${work()}`.quiet();
  const who = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
  await $`git ${who} commit -q --allow-empty -m a`.cwd(work()).quiet();
  install(HOOK);
});
afterEach(() => rmSync(dir, { recursive: true }));

/** What git says to a push of these, as this account; "" when it got through. */
async function push(as: string | undefined, ...refs: string[]): Promise<string> {
  // The forge tells the hook the account's name.
  const { GITEA_PUSHER_NAME: _, ...env } = process.env;
  const { exitCode, stderr } = await $`git ${["push", "-q", repo, ...refs]}`
    .cwd(work())
    .env(as === undefined ? env : { ...env, GITEA_PUSHER_NAME: as })
    .quiet()
    .nothrow();
  return exitCode === 0 ? "" : stderr.toString();
}

test("the bot pushes to its own branches, and nowhere else", async () => {
  const { dispatcher } = (await readConfig("factory.yaml")) as {
    dispatcher: { webhooks: { forge: { self: string } } };
  };
  const bot = dispatcher.webhooks.forge.self;
  expect(await push(bot, "HEAD:refs/heads/agent/ab-1")).toBe("");
  expect(await push(bot, "HEAD:refs/heads/wip/ab-1", "HEAD:refs/heads/agent/ab-2")).toBe("");
  expect(await push(bot, ":refs/heads/agent/ab-2")).toBe("");
  expect(await push("somebody", "HEAD:refs/heads/theirs")).toBe("");
  for (const ref of [
    ...["heads/main", "heads/agents/x", "heads/wipe", "heads/my/agent/x"],
    ...["tags/agent/v1", "for/main/x"],
  ])
    expect(await push(bot, `HEAD:refs/${ref}`)).toContain(`wip/* only, not to refs/${ref}`);
  expect(await push(bot, ":refs/heads/theirs")).toContain("not to refs/heads/theirs");
  // One that it may push to does not take another along.
  expect(await push(bot, "HEAD:refs/heads/main", "HEAD:refs/heads/agent/ab-3")).toContain(
    "not to refs/heads/main",
  );
});

test("everybody else pushes as before", async () => {
  expect(await push("somebody", "HEAD:refs/heads/main", "HEAD:refs/tags/v1")).toBe("");
  expect(await push(undefined, "HEAD:refs/heads/other")).toBe("");
});

/** The proof against the repo here, with an API that gives these answers. */
async function prove(answers: { tag: number; start: number; untag?: number; why?: string }) {
  const asked: string[] = [];
  const api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = req.method === "POST" ? JSON.stringify(await req.json()) : "";
      const { pathname } = new URL(req.url);
      const line = `${req.headers.get("authorization")} ${req.method} ${pathname} ${body}`;
      asked.push(line.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID"));
      const status = pathname.startsWith("/actions/")
        ? answers.start
        : req.method === "DELETE"
          ? (answers.untag ?? 204)
          : answers.tag;
      const said = status === 422 ? (answers.why ?? "no right to a protected tag") : "said";
      return new Response(status === 204 ? null : said, { status });
    },
  });
  try {
    const results = await proveBot({
      ...{ url: repo, config: [], branch: "main" },
      ...{ api: `http://127.0.0.1:${api.port}`, headers: { Authorization: "bot" } },
    });
    return { asked, holds: results.map(([, holds]) => holds) };
  } finally {
    await api.stop(true);
  }
}
/** The proof's git has an environment of its own, so here the hook takes everybody for the bot. */
const asBot = HOOK.replace(/"\S+GITEA_PUSHER_NAME\S+"/, "agent-bot");

test("the proof holds when only the bot's own branches are open to it", async () => {
  expect(asBot).not.toBe(HOOK);
  install(asBot);
  expect(await prove({ tag: 422, start: 403 })).toEqual({
    asked: [
      'bot POST /tags {"tag_name":"not-the-bots-v0-ID","target":"main"}',
      'bot POST /actions/workflows/not-the-bots-v0-ID.yml/dispatches {"ref":"main"}',
    ],
    holds: [true, true, true, true],
  });
  expect(await $`git ls-remote ${repo}`.text()).toBe("");
});

test("the proof says what the bot could do, and takes it back", async () => {
  rmSync(join(repo, "hooks/pre-receive"));
  const { asked, holds } = await prove({ tag: 201, start: 404 });
  expect(holds).toEqual([true, false, false, false]);
  expect(asked[1]).toBe("bot DELETE /tags/not-the-bots-v0-ID ");
  expect(await $`git ls-remote ${repo}`.text()).toBe("");
});

test("the proof sees a hook that refuses the bot its own branches", async () => {
  for (const pattern of ["refs/heads/agent/?*", "refs/heads/wip/?*"]) {
    install(asBot.replace(pattern, "refs/heads/none"));
    const { holds } = await prove({ tag: 422, start: 403 });
    expect([pattern, ...holds]).toEqual([pattern, false, true, true, true]);
  }
});

test("an answer that says nothing is no refusal", async () => {
  install(asBot);
  await expect(prove({ tag: 500, start: 403, untag: 404 })).rejects.toThrow(
    /tag \S+ with: 500 said/,
  );
  const why = "the target does not exist";
  await expect(prove({ tag: 422, start: 403, untag: 404, why })).rejects.toThrow(`422 ${why}`);
  await expect(prove({ tag: 422, start: 401 })).rejects.toThrow("dispatches with: 401 said");
  // It may be there, whatever the forge said.
  for (const tag of [201, 500])
    await expect(prove({ tag, start: 403, untag: 500 })).rejects.toThrow(
      /the tag not-the-bots-\S+ may be on the forge and has to be deleted by hand: 500 said/,
    );
  // The forge is down, or does not know the bot.
  install("#!/bin/sh\necho 'no such account' >&2\nexit 1\n");
  await expect(prove({ tag: 422, start: 403 })).rejects.toThrow(
    /push to agent\/proof-\S+ failed: .*no such/s,
  );
  // It takes a branch, and then not its deletion.
  install('#!/bin/sh\nread -r _ new _\ncase "$new" in *[!0]*) ;; *) exit 1 ;; esac\n');
  await expect(prove({ tag: 422, start: 403 })).rejects.toThrow("has to be deleted by hand");
});
