/**
 * Runs inside a worker, as part of a CLI's recorder: calls the installed CLI
 * with its adapter's own command against an API on localhost that answers as
 * each scenario says, and writes what it printed and its exit code to the
 * directory given. No account and no network.
 */
import { existsSync, mkdirSync } from "node:fs";
import type { AgentAdapter, AgentCall } from "../../packages/adapters/src/contract";

export interface Scenario {
  call?: Partial<AgentCall>;
  /** Interrupt it after this many seconds, as a run does when its time is up. */
  stopAfter?: number;
  /** A file that has to be in the repository afterwards: it did work there. */
  makes?: string;
  /** When the CLI says the subscription works again (epoch ms). */
  until?: number;
}

/** A credential for the CLI that must not show in what it prints. */
export const MADE_UP = "made-up-for-this-recording";

/** Text of other scripts as escapes, which mean the same in JSON: this repo takes no em-dash. */
const ascii = (s: string) =>
  s.replace(/[^\x20-\x7e\n]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export async function record<S extends Scenario>(o: {
  adapter: AgentAdapter;
  model: string;
  scenarios: Record<string, S>;
  /** Starts the API of a scenario. */
  serve: (s: S) => Pick<Bun.Server<undefined>, "port" | "stop">;
  /** What sends the CLI to that API: more arguments and environment. */
  aim: (s: S, port: number) => { args?: string[]; env: Record<string, string> };
  /** Whether it had ended by itself, so that the interrupt came too late. */
  isOver: (printed: string) => boolean;
}): Promise<void> {
  const out = process.argv[2] as string;
  mkdirSync(out, { recursive: true });
  const index: Record<string, object> = {};
  const [program = ""] = o.adapter.command({ model: o.model }).argv;
  const version = Bun.spawnSync([program, "--version"]).stdout.toString();
  await Bun.write(`${out}/version.txt`, version);
  for (const [name, s] of Object.entries(o.scenarios)) {
    const server = o.serve(s);
    const cwd = `/tmp/recording/${name}`;
    mkdirSync(cwd, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd });
    const { argv, env } = o.adapter.command({ model: o.model, ...s.call });
    const aim = o.aim(s, server.port as number);
    const p = Bun.spawn([...argv, ...(aim.args ?? [])], {
      cwd,
      stdin: new Blob(["Make a file."]),
      stdout: "pipe",
      stderr: "inherit",
      // opencode tries again for more than a minute.
      timeout: 120_000,
      // As a shell that has gone there would: opencode works in the folder this names.
      env: { ...process.env, PWD: cwd, ...env, ...aim.env },
    });
    if (s.stopAfter) setTimeout(() => p.kill("SIGINT"), s.stopAfter * 1000);
    const printed = await new Response(p.stdout).text();
    let exitCode = await p.exited;
    await server.stop(true);
    // One that the interrupt ends has the code that a run reads for it.
    if (s.stopAfter && p.signalCode === "SIGINT") exitCode = 130;
    else if (p.signalCode) throw new Error(`${name} did not end by itself`);
    if (s.makes && !existsSync(`${cwd}/${s.makes}`)) throw new Error(`${name} made no ${s.makes}`);
    if (s.stopAfter && o.isOver(printed)) throw new Error(`${name} was over before its interrupt`);
    await Bun.write(`${out}/${name}.jsonl`, ascii(printed));
    index[name] = {
      exitCode,
      stopped: s.stopAfter !== undefined,
      ...(s.until && { until: s.until }),
    };
    console.log(`${name}: exit ${exitCode}, ${printed.length} bytes`);
  }
  await Bun.write(`${out}/index.json`, `${JSON.stringify(index, null, 2)}\n`);
}
