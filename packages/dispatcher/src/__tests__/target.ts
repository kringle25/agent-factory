/** A small target repo, and the agent's side of a run in it, for the tests that do real work. */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentAdapter } from "@agent-factory/adapters";
import type { HostGuest, Play } from "./host-guest";

export const HOOKS = { dir: ".githooks", required: ["pre-commit", "pre-push"] };
export const AUTHOR = { name: "agent-bot", email: "agent-bot@example.com" };
export const WORK = {
  setup: "git config core.hooksPath .githooks",
  scratch: ["scripts/scratch"],
  checks: ["sh check.sh {workspace}"],
  checkMinutes: 5,
  evidence: {
    // With this very Bun: the one of a worker is not here.
    test: `NODE_ENV=test "${process.execPath}" test "./$1" -t "$2" --reporter=junit --reporter-outfile="$3"`,
    minutes: 5,
    recorded: {
      // It is told where its browser leaves what it records.
      test: `NODE_ENV=test RECORDINGS="$4" "${process.execPath}" test "./$1" -t "$2" --reporter=junit --reporter-outfile="$3"`,
      minutes: 5,
      seen: ["apps/web/**/*.tsx"],
    },
  },
};
export const git = (where: string, ...args: string[]): string => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const r = Bun.spawnSync(["git", "-C", where, ...who, ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
export const RULES = {
  guardedPaths: ["**/.githooks/**"],
  testFiles: ["**/*.test.ts"],
  browserTests: ["e2e/*.test.ts"],
  migrations: [],
  languages: ["typescript" as const],
};
/** Its hook refuses BAD and its check refuses FAILS, anywhere under apps. */
export const FILES: Record<string, string> = {
  ".gitignore": "scratch/\n",
  ".githooks/pre-commit": `#!/bin/sh
[ ! -f touch-in-hook ] || { echo more >> apps/api/a.ts; git add apps/api/a.ts; }
[ ! -f lock-in-hook ] || touch "$(git rev-parse --git-dir)/$(git symbolic-ref HEAD).lock"
! grep -r BAD apps || { echo "the hook says no"; exit 1; }
`,
  ".githooks/pre-push": `#!/bin/sh
[ ! -f apps/api/no-push ] || { echo "the push hook says no"; exit 1; }
cat >> "$(git rev-parse --git-dir)/pushed"
echo "$1 $2" >> "$(git rev-parse --git-dir)/pushed"
`,
  "check.sh": `[ "$1" = apps/api ] || exit 9
! grep -r FAILS apps || { echo "1 test failed"; exit 1; }
[ ! -f touch-in-check ] || echo more >> apps/api/made.ts
`,
  "docs/rules.md": "# Rules\n",
  "apps/api/a.ts": "export const a = 1;\n",
  "apps/api/old.test.ts": `import { expect, test } from "bun:test";
test("one", () => expect(1).toBe(1));
`,
};
export const put = (dir: string, files: Record<string, string>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    if (path.startsWith(".githooks")) chmodSync(join(dir, path), 0o755);
  }
};

const PLAN = {
  files: ["apps/api/a.ts", "apps/api/a.test.ts"],
  symbols: [],
  tests: [{ path: "apps/api/a.test.ts", shows: "that a is 2, see ENG-9" }],
  criteria: [{ criterion: 1, path: "apps/api/a.test.ts", name: "a is 2" }],
  invariants: [],
  risks: ["none"],
  decisions: [],
};
/** What it proposes for a ticket that was sent back. */
export const PROPOSED = {
  ...{ title: "Make a 2", text: "It is in `apps/api/a.ts`.", workspaces: ["apps/api"] },
  ...{ acceptance: ["a is more than 1"], invariants: [], out_of_bounds: [], unlock_paths: [] },
  after: [] as number[],
};
/** Fails with the base's a.ts. */
export const A_TEST = `import { expect, test } from "bun:test";
test("a is 2", async () => expect((await import("./a")).a).toBeGreaterThan(1));
`;
/**
 * An agent that does its work at once and well. `acts` are what a test has it
 * do after that, by the name of the call.
 */
export const playAgent =
  (
    g: HostGuest,
    acts: Record<string, (g: HostGuest) => void>,
    prints: (name: string) => string = () => "",
  ): Play =>
  ({ name }) => {
    const kind = name.replace(/-\d+$/, "");
    const say = (file: string, what: object) =>
      g.write(`/home/worker/${file}`, JSON.stringify(what));
    if (kind === "plan") say("plan.json", PLAN);
    if (kind === "propose")
      say("proposal.json", { tickets: [PROPOSED], questions: [], elsewhere: [], why_not: "" });
    if (kind === "implement") {
      put(g.here("/workspace"), {
        "apps/api/a.ts": "export const a = 2;\n",
        "apps/api/a.test.ts": A_TEST,
      });
      say("result.json", { decisions: [] });
    }
    if (kind === "review") {
      say("findings.json", { findings: [] });
      say("verdicts.json", { criteria: [{ criterion: 1, met: true, why: "its test says so" }] });
    }
    if (kind === "fix")
      say("answers.json", { answers: [{ finding: 1, fixed: true, what: "done" }] });
    acts[name]?.(g);
    return prints(name);
  };
export const adapter: AgentAdapter = {
  id: "claude-code",
  command: () => ({ argv: ["agent"], env: {} }),
  read: () => ({ status: "ok" }),
};

/**
 * What templatePrints says, and the graph packed to be kept: a small file where this worker's
 * would be, so that it is handed over for real.
 */
export const workerPrints =
  (guest: HostGuest) =>
  (command: string): string | undefined => {
    if (!command.includes("gzip -c /graph/graph.json")) return templatePrints(command);
    const packed = guest.here("/run/agent-factory-graph.json.gz");
    mkdirSync(dirname(packed), { recursive: true });
    const gz = Bun.gzipSync("{}");
    writeFileSync(packed, gz);
    return `${gz.length}\n`;
  };

/** What a worker's services, its confinement and its code graph say: none of them is here. */
const templatePrints = (command: string): string | undefined => {
  if (command.includes("docker compose") || command.includes("find / -xdev")) return "";
  if (command.includes("groups=$(id")) return "3\n";
  // A booted worker: 16 GiB of swap less its header page, and /tmp on its disk.
  if (command.includes("swapon --show")) return `${16 * 2 ** 30 - 4096}\next2/ext3\n`;
  if (command.includes("graphify update"))
    return `{"files":9,"nodes":9,"links":9,"added":1,"unread":[]}\n`;
  if (command.includes("8130/mcp")) return "";
  if (command.includes("/code-graph.js changed ")) return `{"symbols":[],"broken":[]}`;
  if (command.includes("/code-graph.js users ")) return `""`;
  return undefined;
};
