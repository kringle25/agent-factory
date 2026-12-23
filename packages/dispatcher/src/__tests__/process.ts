/** The config of a dispatcher's whole process: the repo's own, with its files and ports in a test's folder. */
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freePort } from "./ports";

const CONFIG = new URL("../../../../config/", import.meta.url);
type Tree = { [key: string]: Tree | unknown };
const real = Bun.YAML.parse(await Bun.file(new URL("factory.yaml", CONFIG)).text()) as {
  dispatcher: Record<string, Tree>;
  workers: { access: Tree; template: Tree; run: Tree; network: Tree & { allowlist: Tree[] } };
};

export { freePort } from "./ports";

export const FORGE_SECRET = "s3cret-0123456";
export const OPERATOR_TOKEN = "0p3rator-01234";

export interface Host {
  config: string;
  state: string;
  port: number;
  operatorPort: number;
  /** Writes the config anew, with these changes to its `dispatcher`, and to all of it. */
  write: (dispatcher?: Tree, all?: Tree) => void;
}

export function hostIn(dir: string): Host {
  const is = {
    ...{ config: join(dir, "factory.yaml"), state: join(dir, "state.sqlite") },
    ...{ port: freePort(), operatorPort: freePort() },
  };
  const { dispatcher, workers } = real;
  const write = (changes: Tree = {}, all: Tree = {}) => {
    const { port, proof_port } = { ...dispatcher.upload, ...(changes.upload as Tree) } as Tree;
    const to = { name: "uploads", dest: ["10.20.0.120"], proto: "tcp" };
    writeFileSync(
      is.config,
      JSON.stringify({
        ...real,
        workers: {
          ...workers,
          access: { ...workers.access, secret_file: join(dir, "pve") },
          template: { ...workers.template, rebuild_file: join(dir, "rebuild") },
          run: { ...workers.run, dispatcher_url: `https://localhost:${port}` },
          network: {
            ...workers.network,
            allowlist: [
              ...workers.network.allowlist,
              { ...to, port },
              { ...to, name: "proof uploads", port: proof_port },
            ],
          },
        },
        dispatcher: {
          ...dispatcher,
          state_file: is.state,
          webhooks: {
            port: is.port,
            forge: { secret_file: join(dir, "forge"), self: "agent-bot" },
          },
          operator: { port: is.operatorPort, token_file: join(dir, "operator") },
          proofs: { ...dispatcher.proofs, file: join(dir, "last.json") },
          // Whatever the real one says: a test that wants it on says so, with its own servers.
          loop: { ...dispatcher.loop, enabled: false },
          deploy: { ...dispatcher.deploy, token_file: join(dir, "none"), dir },
          copies: {
            ...{ ...dispatcher.copies, token_file: join(dir, "none") },
            dir: join(dir, "copies"),
          },
          alerts: {
            ...{ ...dispatcher.alerts, min_free_percent: 1 },
            ...{ url_file: join(dir, "none"), file: join(dir, "alerts.json") },
          },
          secrets: { dir: join(dir, "secrets"), files: { one: { owner: "Ann", max_days: 9 } } },
          ...changes,
        },
        ...all,
      }),
    );
  };
  for (const made of ["targets", "secrets", "benchmark"])
    mkdirSync(join(dir, made), { recursive: true });
  for (const f of ["profiles.yaml", "targets/example.yaml", "benchmark/example.yaml"])
    if (!existsSync(join(dir, f))) cpSync(new URL(f, CONFIG), join(dir, f));
  writeFileSync(join(dir, "forge"), `${FORGE_SECRET}\n`);
  writeFileSync(join(dir, "operator"), `${OPERATOR_TOKEN}\n`);
  write();
  return { ...is, write };
}
