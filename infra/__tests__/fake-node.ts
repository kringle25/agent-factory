/** What the operator's commands reach over ssh: every command there is a question to the test. */
import { spyOn } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Call {
  node: string;
  argv: string[];
  stdin: string;
  /** FORCE in its environment. */
  force?: string;
}
export type Answer = { code?: number; out?: string; err?: string };
export const json = (value: unknown): Answer => ({ out: JSON.stringify(value) });
export const failed = (err: string, code = 255): Answer => ({ code, err });

const COMMANDS = [
  ...["pvesh", "pveum", "pct", "cat", "sh", "bash", "systemctl", "pve-firewall"],
  ...["iptables-save", "ip6tables-save"],
];
const REPO = new URL("../../", import.meta.url).pathname;

const CURL = Bun.which("curl");
if (!CURL) throw new Error("these tests need curl");
const SSH = new URL("bin/ssh", import.meta.url).pathname;

const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** Each command there: sends what it was given, and does what comes back. No answer is a failure. */
const ASK = `#!/bin/sh
n=$#
for a; do set -- "$@" --form-string "arg=$a"; done
shift $n
is=$(${CURL} -sf --unix-socket "$AF_FAKE_NODE/sock" --form-string "node=$AF_NODE" --form-string "force=$FORCE" --form-string "arg=COMMAND" -F "stdin=@-;filename=in" "$@" http://node/) || { echo "the test gave no answer" >&2; exit 254; }
eval "$is"
`;

export interface FakeNode extends Disposable {
  calls: Call[];
  dir: string;
  /** Every command line so far, as one text each. */
  lines: () => string[];
  /** No host answers any more. */
  goDown: () => void;
  /** A copy of the config, changed: what the commands read from now on. */
  config: (change: (factory: Record<string, never>) => void) => Promise<void>;
}

export function fakeNode(answer: (call: Call) => Answer | Promise<Answer>): FakeNode {
  // The preload does this, and bun reads bunfig.toml only in the folder it is started in.
  if (Bun.which("ssh", { PATH: process.env.PATH ?? "" }) !== SSH)
    throw new Error("ssh is the real one here: run the tests from the repo's root");
  // Short: a socket's path may have no more than about 100 characters.
  const dir = mkdtempSync(join(tmpdir(), "afn-"));
  mkdirSync(`${dir}/bin`);
  for (const c of COMMANDS) {
    writeFileSync(`${dir}/bin/${c}`, ASK.replace("COMMAND", c));
    chmodSync(`${dir}/bin/${c}`, 0o755);
  }
  const calls: Call[] = [];
  const errors: unknown[] = [];
  const server = Bun.serve({
    unix: `${dir}/sock`,
    fetch: async (req) => {
      const form = await req.formData();
      const call: Call = {
        node: String(form.get("node")),
        argv: form.getAll("arg").map(String),
        stdin: await (form.get("stdin") as File).text(),
        ...(form.get("force") && { force: String(form.get("force")) }),
      };
      calls.push(call);
      let is: Answer;
      try {
        is = await answer(call);
      } catch (e) {
        errors.push(e);
        return new Response("", { status: 500 });
      }
      const { code = 0, out = "", err = "" } = is;
      return new Response(`printf %s ${quoted(out)}; printf %s ${quoted(err)} >&2; exit ${code}`);
    },
  });
  process.env.AF_FAKE_NODE = dir;
  return {
    calls,
    dir,
    lines: () => calls.map((c) => c.argv.join(" ")),
    goDown: () => writeFileSync(`${dir}/down`, ""),
    config: async (change) => {
      const to = `${dir}/config`;
      cpSync(`${REPO}config`, to, { recursive: true });
      const factory = Bun.YAML.parse(await Bun.file(`${to}/factory.yaml`).text());
      change(factory as Record<string, never>);
      // JSON is YAML too.
      writeFileSync(`${to}/factory.yaml`, JSON.stringify(factory));
      process.env.AF_CONFIG_DIR = to;
    },
    [Symbol.dispose]: () => {
      server.stop(true);
      delete process.env.AF_FAKE_NODE;
      delete process.env.AF_CONFIG_DIR;
      rmSync(dir, { recursive: true, force: true });
      // Whatever the command made of it, the test is wrong.
      if (errors.length > 0) throw errors[0];
    },
  };
}

/** Runs a command's main and returns what it printed with its exit code. */
export async function printed(
  act: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
  const lines = { out: [] as string[], err: [] as string[] };
  const keep = (to: string[]) => (text: unknown) => {
    to.push(String(text));
    return true;
  };
  const spies = [
    spyOn(console, "log").mockImplementation(keep(lines.out)),
    spyOn(console, "error").mockImplementation(keep(lines.err)),
    spyOn(process.stdout, "write").mockImplementation(keep(lines.out) as never),
    spyOn(process.stderr, "write").mockImplementation(keep(lines.err) as never),
  ];
  try {
    const code = await act();
    return { code, out: lines.out.join("\n"), err: lines.err.join("\n") };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}
