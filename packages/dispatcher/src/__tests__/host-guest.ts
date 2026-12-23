/**
 * A worker whose commands run for real, on this machine and in a folder: only
 * what needs another user, systemd or the agent itself is played.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { forAgent, type PveClient } from "../proxmox/api";
import { WORKER } from "./fake-guest";
import { answered, decoded, sent, written } from "./guest-text";

/** What a call of the agent does; it returns what its CLI prints. */
export type Play = (call: { name: string; task: string }) => string;

const DONE = [
  ...["LoadState=loaded", "SubState=exited", "Result=success"],
  ...["ExecMainCode=1", "ExecMainStatus=0"],
].join("\n");

const SHIMS: Record<string, string> = {
  runuser: `shift 3; exec "$@"`,
  chown: "exit 0",
  chattr: "exit 0",
  // What a worker's own folders would get, this machine's must not.
  ln: "exit 0",
  // And this machine's sh need not be bash.
  cmp: "exit 0",
  install: `args=()
while [ $# -gt 0 ]; do case $1 in -o | -g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
exec /usr/bin/install "\${args[@]}"`,
  "systemd-run": `while [[ $1 == -* ]]; do
  case $1 in
    -p) case $2 in StandardOutput=file:*) out=\${2#*file:} ;; esac; shift 2 ;;
    --working-directory=*) cd "\${1#*=}" || exit 1; shift ;;
    *) shift ;;
  esac
done
"$@" > "$out" 2>&1 < /dev/null
code=$?
result=success
[ $code = 0 ] || result=exit-code
[ ! -f "$(dirname "$0")/result" ] || { result=$(cat "$(dirname "$0")/result"); code=1; }
# What the kernel killed for memory meanwhile, outside the unit (a test database's container).
[ ! -f "$(dirname "$0")/oom" ] || echo "oom_kill 1" > "$(dirname "$0")/../vmstat"
echo "Finished with result: $result" >&2
exit $code`,
};

export class HostGuest {
  clock = Date.now();
  /** Every command, its arguments joined, as it was sent. */
  commands: string[] = [];
  /** The names of the agent's calls. */
  calls: string[] = [];
  /** Answers a command in place of this machine. */
  prints: (command: string) => string | undefined = () => undefined;
  private readonly ends = new Map<number, object>();
  private readonly running = new Set<Promise<void>>();
  /** Told once, to who waits for it: the commands after it are not its doing. */
  private readonly failed: unknown[] = [];
  private readonly bin: string;

  constructor(
    readonly root: string,
    private readonly play: Play = () => "",
  ) {
    this.bin = join(root, "bin");
    // Not the dispatcher's own folder: a fresh worker has none.
    for (const dir of ["bin", "etc", "run", "home", "local"]) mkdirSync(join(root, dir));
    // As a fresh kernel has it: nothing killed for memory yet.
    writeFileSync(join(root, "vmstat"), "oom_kill 0\n");
    for (const [name, script] of Object.entries(SHIMS)) {
      writeFileSync(join(this.bin, name), `#!/bin/bash\n${script}\n`);
      chmodSync(join(this.bin, name), 0o755);
    }
  }

  get client(): PveClient {
    return this as unknown as PveClient;
  }
  /** From now on the kernel kills something for memory while each check runs, outside its unit. */
  killsForMemory(): void {
    writeFileSync(join(this.root, "vmstat"), "oom_kill 0\n");
    writeFileSync(join(this.bin, "oom"), "");
  }
  /** From now on systemd says this of every check. */
  ending(result: string): void {
    writeFileSync(join(this.bin, "result"), result);
  }
  /** Where a path of the worker is here, in any text. */
  here(text: string): string {
    const places = {
      "/var/lib/agent-factory": "lib",
      "/etc/agent-factory": "etc",
      "/etc/claude-code": "claude-code",
      "/etc/hosts": "hosts",
      "/run/agent-factory": "run/agent-factory",
      "/usr/local/bin/git": "git-wrapper",
      "/usr/local/bin/bunx": "local-bin/bunx",
      "/usr/local/bin/bun": "local-bin/bun",
      "/opt/bun-past": "bun-past",
      "/opt/bun-today": "bun-today",
      "/opt/ms-playwright": "ms-playwright",
      "/usr/local/lib/": "local/",
      "/home/worker": "home",
      "/workspace": "ws",
      "/proc/vmstat": "vmstat",
    };
    let is = text;
    for (const [path, dir] of Object.entries(places))
      is = is.replaceAll(path, join(this.root, dir));
    return is;
  }
  read(path: string): string {
    return readFileSync(this.here(path), "utf8");
  }
  write(path: string, text: string): void {
    if (!this.here(path).startsWith(this.root)) throw new Error(`${path} has no place in a test`);
    mkdirSync(dirname(this.here(path)), { recursive: true });
    writeFileSync(this.here(path), text);
  }

  now(): number {
    return this.clock;
  }
  async sleep(ms: number): Promise<void> {
    // The commands are real and take as long as they do, which is no time here.
    await Promise.all(this.running);
    if (this.failed.length > 0) throw this.failed.shift();
    this.clock += ms;
  }
  async get<T>(path: string, { pid }: { pid?: number } = {}): Promise<T> {
    if (path.endsWith("/config")) return { name: WORKER.name } as T;
    return (this.ends.get(pid as number) ?? { exited: 0 }) as T;
  }
  async post<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    if (path.endsWith("/file-write")) {
      // The guest agent makes no folder. A script has the worker's own paths in it.
      const file = this.here(body.file as string);
      if (!existsSync(dirname(file))) throw new Error(`${file}: no such file or directory`);
      this.write(body.file as string, this.here(written(body)));
      return {} as T;
    }
    // Read as the guest's shell runs it; a wrapped command still runs its real prelude.
    const wire = sent(body.command as string[]);
    const command = decoded(wire);
    const pid = this.commands.push(command.join(" "));
    const running = this.run(command, wire !== command)
      .then((end) => void this.ends.set(pid, { exited: 1, ...end }))
      .catch((e: unknown) => void this.failed.push(e))
      .finally(() => void this.running.delete(running));
    this.running.add(running);
    return { pid } as T;
  }

  private async run(command: string[], wrapped: boolean): Promise<object> {
    const said = (out: string) => ({ exitcode: 0, "out-data": out });
    const all = command.join(" ");
    const printed = this.prints(all);
    if (printed !== undefined) return said(printed);
    if (command[0] === "systemctl") return said(DONE);
    if (all.includes("systemctl stop ")) return said("");
    if (all.includes("--no-block")) {
      const [unit = "", , dir = ""] = command.slice(command.indexOf("-") + 1);
      const name = unit.replace("af-", "");
      this.calls.push(name);
      this.write(`${dir}/out`, this.play({ name, task: this.read(`${dir}/task`) }));
      this.write(`${dir}/err`, "");
      return said("");
    }
    // The worker's paths are this folder's, inside what the guest decodes too.
    const mapped = command.map((a) => this.here(a));
    const [first = "", ...rest] = wrapped ? forAgent(mapped) : mapped;
    const p = Bun.spawn([first in SHIMS ? join(this.bin, first) : first, ...rest], {
      env: {
        PATH: `${this.bin}:${process.env.PATH}`,
        HOME: join(this.root, "home"),
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, exitcode] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
    return { exitcode, "out-data": answered(out), "err-data": answered(err) };
  }
}
