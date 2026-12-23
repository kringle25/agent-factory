/**
 * Root over SSH to a Proxmox node, for the operator-side infra scripts
 * (network.ts, access.ts, dispatcher/deploy.ts, operate.ts and slice.ts). Each call is one command
 * whose exit code comes back in a marker, so an SSH failure is never read as an answer.
 */
import { splitMarked } from "../../packages/dispatcher/src/proxmox/network-plan";

const RC = "__agent_factory_rc=";

/** POSIX single-quote, so the remote shell sees each argument whole. */
function quote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** One shell line on a node. The code is ssh's own when there was no connection. */
export async function remoteShell(
  node: string,
  line: string,
  stdin?: string | Uint8Array<ArrayBuffer>,
): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(
    [
      "ssh",
      ...["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"],
      // A link that dies without a word ends the call within a minute.
      ...["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"],
      `root@${node}`,
      line,
    ],
    {
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
      // Named, or Bun looks for ssh in the PATH this process began with, past the tests' own.
      env: process.env,
    },
  );
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, out, err };
}

/**
 * Runs a command on a node, with `stdin` fed to it when given. The remote
 * shell prints the command's exit code after it, so an SSH failure (no
 * marker) is told apart from a remote command that exits 255, which pvesh
 * does for a missing object. An SSH failure always throws.
 */
export async function ssh(
  node: string,
  args: string[],
  stdin?: string | Uint8Array<ArrayBuffer>,
): Promise<{ code: number; out: string; err: string }> {
  const line = `${args.map(quote).join(" ")}; printf '\\n${RC}%s' "$?"`;
  const { out, err } = await remoteShell(node, line, stdin);
  const r = splitMarked(out, RC);
  if (!r) throw new Error(`root@${node}: ssh failed running ${args.join(" ")}: ${err.trim()}`);
  return { ...r, err };
}

/** Runs a command that must succeed; its stderr is part of the error. */
export async function must(node: string, args: string[]): Promise<string> {
  const r = await ssh(node, args);
  if (r.code !== 0)
    throw new Error(`root@${node}: ${args.join(" ")} exited ${r.code}: ${r.err.trim()}`);
  return r.out;
}

/** A pvesh read that must succeed. */
export async function pvesh<T>(node: string, path: string, extra: string[] = []): Promise<T> {
  return JSON.parse(
    await must(node, ["pvesh", "get", path, ...extra, "--output-format", "json"]),
  ) as T;
}
