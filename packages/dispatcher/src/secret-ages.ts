/**
 * How old the secrets on the dispatcher's host are (docs/reference/secrets.md).
 * Each has an owner and an age limit in the config, and one that has neither is
 * a trouble itself: nobody would replace it. A file is as old as its content:
 * replacing a secret writes its file anew, and nothing else does.
 */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const DAY = 24 * 60 * 60_000;
/** Longer than this and nobody remembers how. */
const MAX_DAYS = 730;

export interface SecretAges {
  dir: string;
  /** By the file's name. */
  files: Readonly<Record<string, { owner: string; maxDays: number }>>;
}

/** Reads `dispatcher.secrets` from config/factory.yaml; throws naming the bad key. */
export function parseSecretAges(raw: unknown): SecretAges {
  const { dir, files } = (raw ?? {}) as { dir?: unknown; files?: unknown };
  if (typeof dir !== "string" || !/^\/[\w./-]+$/.test(dir))
    throw new Error("dispatcher.secrets.dir is missing or not usable");
  if (typeof files !== "object" || !files || Object.keys(files).length === 0)
    throw new Error("dispatcher.secrets.files is missing or empty");
  const all = Object.entries(files).map(([name, one]) => {
    const key = `dispatcher.secrets.files.${name}`;
    const { owner, max_days: maxDays } = (one ?? {}) as { owner?: unknown; max_days?: unknown };
    if (!/^[\w-][\w.-]*$/.test(name)) throw new Error(`${key} is not a file's name`);
    if (typeof owner !== "string" || !owner.trim()) throw new Error(`${key}.owner is missing`);
    if (!Number.isInteger(maxDays) || (maxDays as number) < 1 || (maxDays as number) > MAX_DAYS)
      throw new Error(`${key}.max_days must be a whole number from 1 to ${MAX_DAYS}`);
    return [name, { owner, maxDays: maxDays as number }] as const;
  });
  return { dir, files: Object.fromEntries(all) };
}

/** What is wrong with the age of each secret, by its file's name. */
export async function secretProblems(
  { dir, files }: SecretAges,
  now = Date.now(),
): Promise<{ name: string; what: string }[]> {
  const there = await readdir(dir);
  const all = [...new Set([...Object.keys(files), ...there])].sort();
  const found = await Promise.all(
    all.map(async (name): Promise<string | null> => {
      const is = Object.hasOwn(files, name) ? files[name] : undefined;
      // Also what is left of one that was being put there: it holds a secret like any other.
      if (!is)
        return "has no owner and no age limit: delete it, or add it to dispatcher.secrets in config/factory.yaml";
      if (!there.includes(name))
        return `is not there, though config/factory.yaml gives it an age limit (its owner: ${is.owner})`;
      // Only this one is not known then; the others are looked at all the same.
      const file = await stat(join(dir, name)).catch((e) => e as Error);
      if (file instanceof Error) return `cannot be looked at: ${file.message}`;
      const days = Math.floor((now - file.mtimeMs) / DAY);
      // It would stay young for as long as that.
      if (days < -1) return "has a date in the future, so its age is not known";
      if (days < is.maxDays) return null;
      return `is ${days} days old, and ${is.maxDays} is its limit: its owner, ${is.owner}, has to replace it`;
    }),
  );
  return all.flatMap((name, i) => (found[i] ? [{ name, what: found[i] }] : []));
}
