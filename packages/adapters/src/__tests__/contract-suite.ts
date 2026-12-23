/**
 * What every adapter has to get right, whichever CLI it is for. Each scenario
 * runs the adapter's own command in a git repository, against a stand-in on
 * PATH that plays what the real CLI printed (infra/live/record-agent.ts).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentAdapter, type AgentCall, type AgentResult, resultOf } from "../contract";

const upstream = (needsPerson: boolean) => ({ status: "upstream_error", needsPerson });

/** How each scenario ends, by its name in the recordings. */
const ENDINGS: Readonly<Record<string, Record<string, unknown>>> = {
  ok: { status: "ok" },
  turns: { status: "limit", limit: "turns" },
  budget: { status: "limit", limit: "budget" },
  time: { status: "limit", limit: "time" },
  "time-while-retrying": upstream(false),
  "rate-limit": upstream(false),
  "rate-limit-later": upstream(false),
  "server-error": upstream(false),
  overloaded: upstream(false),
  "no-connection": upstream(false),
  "used-up-5-hours": upstream(false),
  "used-up-week": upstream(false),
  "sign-in": upstream(true),
  revoked: upstream(true),
  "no-credit": upstream(true),
  "no-model": upstream(true),
  "unknown-model": upstream(true),
  "no-credential": upstream(true),
  "bad-request": { status: "failed" },
  refusal: { status: "failed" },
  "answer-too-long": { status: "failed" },
};
/** The limits a CLI may have itself, with the scenario in which it keeps to each. */
const LIMITS = { turns: { maxTurns: 7 }, budget: { maxBudgetUsd: 3 } };

/** In what the CLIs differ. Everything else is the same for each. */
export interface Cli {
  /** The scenarios in which it names the answer's HTTP status. */
  httpStatus: Readonly<Record<string, number>>;
  /** Those in which it says what it used. */
  used: readonly string[];
  /** Those it cannot end in. */
  lacks?: readonly string[];
  /** Those in which it prints nothing. */
  silent?: readonly string[];
}

const MODEL = "some/model-1";
const TASK = "Make a file.\nWith 'quotes' and $HOME.";
const SECRET = "made-up-credential-value";

/** Says what it was given, does the work and plays the recording. */
const STAND_IN = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$SEEN/argv"
cat > "$SEEN/stdin"
pwd -P > "$SEEN/cwd"
printf %s "\${CREDENTIAL-}" > "$SEEN/credential"
[ -d .git ] && echo hello > made.txt
cat "$RECORDING"
exit "$EXIT_CODE"
`;

interface Recorded {
  exitCode: number;
  stopped: boolean;
  until?: number;
}

/** As whoever runs the command finds them. */
const stepsOf = (prefix: string, output: string) => ({
  output: output
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .join("\n"),
  isCut: false,
});

const isTaken = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};

/** Everything that this adapter gets wrong; `dir` holds its recordings. */
export async function contractProblems(
  adapter: AgentAdapter,
  dir: string,
  cli: Cli,
): Promise<string[]> {
  const problems: string[] = [];
  const endings = Object.entries(ENDINGS).filter(([name]) => !cli.lacks?.includes(name));
  const recorded = (await Bun.file(join(dir, "index.json")).json()) as Record<string, Recorded>;
  if (String(Object.keys(recorded).sort()) !== String(endings.map(([name]) => name).sort()))
    problems.push("the recordings are not those of the suite's scenarios");
  const root = mkdtempSync(join(tmpdir(), "adapter-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    const call: AgentCall = { model: MODEL };
    for (const [name, limit] of Object.entries(LIMITS)) {
      if (!cli.lacks?.includes(name)) Object.assign(call, limit);
      else if (isTaken(() => adapter.command({ model: MODEL, ...limit })))
        problems.push(`it takes a limit that the CLI does not have: ${name}`);
    }
    const { argv, env } = adapter.command(call);
    // Whoever runs the command puts it there, and this would take its place.
    for (const key of Object.keys(env))
      if (/TOKEN|KEY|SECRET|CREDENTIAL|AUTH/.test(key))
        problems.push(`the environment names a credential: ${key}`);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const program = join(bin, argv[0] as string);
    await Bun.write(program, STAND_IN);
    chmodSync(program, 0o755);
    for (const [name, want] of endings) {
      const rec = recorded[name];
      if (!rec) continue;
      const wrong = (what: string) => problems.push(`${name}: ${what}`);
      rmSync(join(repo, "made.txt"), { force: true });
      const run = Bun.spawnSync(argv, {
        cwd: repo,
        stdin: new TextEncoder().encode(TASK),
        env: {
          ...env,
          PATH: `${bin}:${process.env.PATH}`,
          SEEN: root,
          CREDENTIAL: SECRET,
          RECORDING: join(dir, `${name}.jsonl`),
          EXIT_CODE: String(rec.exitCode),
        },
      });
      const seen = (what: string) => Bun.file(join(root, what)).text();
      if ((await seen("stdin")) !== TASK) wrong("the task did not arrive on standard input");
      if ((await seen("credential")) !== SECRET) wrong("the credential did not reach the CLI");
      if (!(await Bun.file(join(repo, "made.txt")).exists())) wrong("it ran beside the repository");
      const args = (await seen("argv")).split("\n");
      if (!args.includes(MODEL)) wrong("the command does not name the model");
      if (args.some((a) => a.includes("Make a file"))) wrong("the command holds the task");
      if (args.some((a) => a.includes(SECRET))) wrong("the command holds the credential");

      const output = run.stdout.toString();
      if ((output === "") !== (cli.silent?.includes(name) ?? false))
        wrong(`the recording has ${output.length} characters`);
      const ended = {
        ...{ exitCode: rec.exitCode, stopped: rec.stopped },
        ...(adapter.steps && { steps: stepsOf(adapter.steps.prefix, output) }),
      };
      const got = resultOf(adapter, { ...ended, output });
      const part = Object.fromEntries(
        Object.keys(want).map((k) => [k, got[k as keyof typeof got]]),
      );
      const httpStatus = got.status === "upstream_error" ? got.httpStatus : undefined;
      if (!Bun.deepEquals(part, want) || httpStatus !== cli.httpStatus[name])
        wrong(`read as ${JSON.stringify(got)}`);
      if (got.status !== "ok" && !got.why.trim()) wrong("says no reason");
      // What was used may be named nowhere, and it counts against the day all the same.
      const answered = got.status === "upstream_error" && got.answered === true;
      if (answered !== (name === "rate-limit-later")) wrong(`answered before: ${answered}`);
      const until = got.status === "upstream_error" ? got.until : undefined;
      if (until !== rec.until) wrong(`until ${until}, want ${rec.until}`);
      const used = (got.usage?.inputTokens ?? 0) > 0 && (got.usage?.outputTokens ?? 0) > 0;
      if (used && got.usage?.isPartial) wrong("a part of what was used is missing");
      if (used !== cli.used.includes(name)) wrong(`usage ${JSON.stringify(got.usage)}`);

      // Only the end of a long output is read, and it may start within a line.
      // With a single line, the cut was in one before it.
      const isLong = output.trimEnd().includes("\n");
      const tail = isLong ? output.slice(100) : `half a line"}\n${output}`;
      if (!Bun.deepEquals(resultOf(adapter, { ...ended, output: tail }), got))
        wrong("the end of the output reads differently");
      if (adapter.isStuck?.(output)) wrong("it looks stuck");
    }
    const killed = { output: "", exitCode: 137 };
    const ends: [string, AgentResult["status"], boolean][] = [
      ["ended by the system", "failed", false],
      ["ended by force when its time was up", "limit", true],
    ];
    for (const [name, want, stopped] of ends) {
      const got = resultOf(adapter, { ...killed, stopped });
      if (got.status !== want) problems.push(`${name}: read as ${got.status}`);
    }
    const done = await Bun.file(join(dir, "ok.jsonl")).text();
    const ended = { output: done, exitCode: 1, stopped: false };
    if (resultOf(adapter, ended).status === "ok")
      problems.push("a CLI that failed after its result counts as done");
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
