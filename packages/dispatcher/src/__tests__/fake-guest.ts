/** A worker as the agent's phases see it: its files, and its systemd running an agent that a test plays. */

import { type PveClient, PveError } from "../proxmox/api";
import { answered, decoded, written } from "./guest-text";

/**
 * A process's exit code. One ended by a signal has none (Bun 1.5's types say so), and in a test
 * fake that is never meant: it throws, so a crash is not taken for the failure a test expects.
 */
export function codeOf(r: { exitCode: number | null; signalCode?: unknown }): number {
  if (r.exitCode === null)
    throw new Error(`the stand-in was ended by ${r.signalCode ?? "a signal"}`);
  return r.exitCode;
}

/** What a call comes to: what it printed, and what systemd shows once it is over. */
export interface Played {
  out?: string;
  err?: string;
  /** Looks before it is over. */
  looks?: number;
  shown?: Record<string, string>;
}
export interface Started {
  unit: string;
  seconds: string;
  task: string;
  command: string[];
  script: string;
}

export const WORKER = { node: "n1", vmid: 9200, name: "af-run-r1" };
const EXITED = { LoadState: "loaded", SubState: "exited", Result: "success" };
const DONE = { ...EXITED, ExecMainCode: "1", ExecMainStatus: "0" };

export class FakeGuest implements Pick<PveClient, "get" | "post" | "now" | "sleep"> {
  clock = 0;
  /** Of the VM that has the worker's VMID now. */
  name = WORKER.name;
  /** What is left of a unit that does not stop. */
  stopped = "not-found";
  files: Record<string, string> = {};
  /** A real folder for /workspace, where the worker's own scripts then run. */
  workspace = "";
  started: Started[] = [];
  /** Every command, its arguments joined. */
  commands: string[] = [];
  /** Called before each command; what it throws, the cluster answers. */
  before: (command: string[]) => void = () => {};
  /** What a command prints that no agent has to do with. */
  prints: (command: string[]) => string | undefined = () => undefined;
  private answer: object = {};
  private running: Played = {};

  /** What the agent does: it may change the files. */
  constructor(private readonly agent: (call: Started, files: Record<string, string>) => Played) {}

  get client(): PveClient {
    return this as unknown as PveClient;
  }
  now(): number {
    return this.clock;
  }
  async sleep(ms: number): Promise<void> {
    this.clock += ms;
  }
  async get<T>(path: string): Promise<T> {
    return (path.endsWith("/config") ? { name: this.name } : this.answer) as T;
  }
  async post<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    if (path.endsWith("/file-write")) {
      this.files[body.file as string] = written(body);
      return {} as T;
    }
    // As the worker runs it: without the OOM score workerRun puts before it.
    const command = decoded(body.command as string[]);
    this.before(command);
    this.commands.push(command.join(" "));
    const ran = this.run(command);
    const said = { "out-data": answered(ran["out-data"]), "err-data": answered(ran["err-data"]) };
    this.answer = { exited: 1, ...ran, ...said };
    return { pid: 1 } as T;
  }

  private run(command: string[]): { exitcode: number; "out-data"?: string; "err-data"?: string } {
    const said = (out = "") => ({ exitcode: 0, "out-data": out });
    const last = command.at(-1) as string;
    const printed = this.prints(command);
    if (printed !== undefined) return said(printed);
    if (command[0] === "systemctl") {
      const looks = this.running.looks ?? 0;
      this.running.looks = looks - 1;
      const shown = { ...DONE, ...(looks > 0 ? { SubState: "running" } : this.running.shown) };
      return said(
        `${Object.entries(shown)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")}\n`,
      );
    }
    const script = command.find((c) => /\s/.test(c)) ?? "";
    if (script.startsWith("systemctl stop ")) {
      // Runs for real, against a unit that was stopped before: that fails with 5.
      const unit = `systemctl() { [ "$1" = show ] && echo ${this.stopped} || return 5; }`;
      return { exitcode: codeOf(Bun.spawnSync(["bash", "-c", `${unit}\n${script}`, "-", last])) };
    }
    if (script.includes("systemd-run")) {
      const [unit = "", seconds = "", dir = "", ...rest] = command.slice(command.indexOf("-") + 1);
      const task = this.files[`${dir}/task`] ?? "";
      const call = { unit, seconds, task, command: rest, script };
      this.started.push(call);
      this.running = { ...this.agent(call, this.files) };
      this.files[`${dir}/out`] = this.running.out ?? "";
      this.files[`${dir}/err`] = this.running.err ?? "";
      return said();
    }
    if (script.includes("base64")) {
      // Runs for real, with the file on its standard input.
      const [path = "", ...args] = command.slice(command.indexOf("-") + 1);
      const r = Bun.spawnSync(
        ["bash", "-o", "pipefail", "-c", script.replace(" -w0", ""), "-", "/dev/stdin", ...args],
        { stdin: new TextEncoder().encode(this.files[path] ?? "") },
      );
      return { ...said(r.stdout.toString().replaceAll("\n", "")), exitcode: codeOf(r) };
    }
    if (command[0] === "runuser") {
      if (command[4] === "rm") {
        delete this.files[last];
        return said();
      }
      if (this.workspace && script.includes("cd /workspace")) {
        const real = script.replaceAll("/workspace", this.workspace);
        const r = Bun.spawnSync(["bash", "-c", real, "-", last]);
        return {
          ...{ exitcode: codeOf(r), "out-data": r.stdout.toString() },
          "err-data": r.stderr.toString(),
        };
      }
      const text = this.files[last];
      return said(text === undefined ? "" : `it is there\n${text}`);
    }
    if (script.startsWith("mkdir -p") && `${last}/task` in this.files)
      return { exitcode: 1, "err-data": "File exists" };
    return said();
  }
}

/** The cluster gives no answer. */
export const silent = () => {
  throw new PveError(596, "no connection");
};
