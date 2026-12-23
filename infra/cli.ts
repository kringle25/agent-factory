/** What the operator's commands share: the config they read, their output, and how they end. */
import { dieClean, redact } from "../packages/dispatcher/src/secrets";

export const ROOT = new URL("../", import.meta.url);
export const log = (msg: string) => console.log(redact(msg));
export const warn = (msg: string) => console.error(redact(msg));

/** Another folder than config/, which only a test may name. */
const testConfig = () => (process.env.NODE_ENV === "test" ? process.env.AF_CONFIG_DIR : undefined);

/** A file under config/ of this checkout. */
export async function readConfig(file: string): Promise<Record<string, unknown>> {
  return Bun.YAML.parse(await configText(file)) as Record<string, unknown>;
}

export const configFile = (file: string): string =>
  `${testConfig() ?? new URL("config", ROOT).pathname}/${file}`;

export const configText = (file: string): Promise<string> => Bun.file(configFile(file)).text();

/** For a command whose errors are answers to the operator: the message, and no stack but for a bug. */
export function dieBriefly(e: unknown): never {
  const isBug = e instanceof TypeError || e instanceof ReferenceError;
  warn((isBug && e.stack) || (e as Error)?.message || String(e));
  process.exit(1);
}

/** Runs a command as this process: its answer is the exit code, and no error shows a secret. */
export function run(
  main: (argv: string[]) => Promise<number>,
  onError?: (e: unknown) => void,
): void {
  // Always: it also takes the errors that nothing waits for.
  const clean = dieClean();
  main(process.argv.slice(2)).then((code) => process.exit(code), onError ?? clean);
}
