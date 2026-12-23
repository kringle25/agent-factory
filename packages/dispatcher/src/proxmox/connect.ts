/** The dispatcher's own connections: Proxmox with the pool token, the forge with the bot's. */
import { keepSecret, readSecret } from "../secrets";
import { type AccessConfig, tokenId } from "./access-plan";
import { connectFirst, createPve, type PveClient, PveError, type PveLimits } from "./api";
import { parseTargetConfig, type TargetConfig } from "./template-plan";

const CONFIG = new URL("../../../../config/", import.meta.url);

/** The token from secret_file (AF_PROXMOX_TOKEN_FILE overrides); it must be the configured one. */
async function readToken(cfg: AccessConfig): Promise<string> {
  const path = process.env.AF_PROXMOX_TOKEN_FILE ?? cfg.secretFile;
  const text = await readSecret(path);
  // Without its name it is just as secret, and whoever's it is.
  try {
    keepSecret(text.slice(text.indexOf("=") + 1));
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  if (!text.startsWith(`${tokenId(cfg)}=`))
    throw new Error(`${path} does not hold ${tokenId(cfg)}'s secret`);
  return text;
}

export async function connectPool(
  cfg: AccessConfig,
  apiHosts: string[],
  limits?: PveLimits,
): Promise<PveClient> {
  const ca = await Bun.file(new URL("pve-root-ca.pem", CONFIG)).text();
  return connectFirst(apiHosts, await readToken(cfg), ca, (o) =>
    createPve(limits ? { ...o, limits } : o),
  );
}

/**
 * A client for as long as the process lives. It connects with the first request,
 * and again with the next one after its host gave no answer. That request itself
 * fails: whether it did something there, nobody knows.
 */
export function lasting(
  connect: () => Promise<PveClient>,
  clock: Pick<PveClient, "sleep" | "now"> = { sleep: Bun.sleep, now: Date.now },
): PveClient {
  let has: Promise<PveClient> | null = null;
  const ask = async <T>(act: (pve: PveClient) => Promise<T>): Promise<T> => {
    has ??= connect();
    const mine = has;
    try {
      return await act(await mine);
    } catch (e) {
      // A refusal is an answer, except of the token: there may be a new one in its file.
      if (!(e instanceof PveError && e.status !== 401) && has === mine) has = null;
      throw e;
    }
  };
  return {
    get: (path, params) => ask((pve) => pve.get(path, params)),
    post: (path, body) => ask((pve) => pve.post(path, body)),
    put: (path, body) => ask((pve) => pve.put(path, body)),
    del: (path, params) => ask((pve) => pve.del(path, params)),
    ...clock,
  };
}

/** config/targets/<name>.yaml */
export async function loadTarget(name: string): Promise<TargetConfig> {
  const file = new URL(`targets/${name}.yaml`, CONFIG);
  return parseTargetConfig(name, Bun.YAML.parse(await Bun.file(file).text()));
}

/**
 * The forge token for the copy of Bun and uv kept there (ci-bot, write:package;
 * AF_PACKAGES_TOKEN_FILE overrides). The default file missing is undefined: the
 * build then takes the tools from GitHub and tells the alerts. An override that
 * names no file, or an empty file, is an error: that is a mistake, not "no copy".
 */
export const readPackagesToken = async (): Promise<string | undefined> => {
  const given = process.env.AF_PACKAGES_TOKEN_FILE;
  const path = given ?? "/etc/agent-factory/secrets/forge-packages.token";
  if (given === undefined && !(await Bun.file(path).exists())) return undefined;
  return readSecret(path);
};

/** The agent bot's forge token (AF_FORGE_TOKEN_FILE overrides). */
export const readForgeToken = (): Promise<string> =>
  readSecret(process.env.AF_FORGE_TOKEN_FILE ?? "/etc/agent-factory/secrets/forge-agent-bot.token");
