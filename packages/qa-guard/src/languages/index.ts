/**
 * The languages the guard reads, and which one judges a file. A file goes to the provider that
 * reads it, and only if the target named that language. A file of a language the target did not
 * name is refused whenever it changed, a new one too: the guard could read it, but was not told
 * to, so it is never passed unread. A file no provider reads is refused when an existing one
 * changes, as before there were providers.
 */
import type { Weaker } from "../assertions";
import { go } from "./go";
import { hcl } from "./hcl";
import { DEFAULT_LANGUAGES, LANGUAGE_NAMES, type Language, type LanguageName } from "./language";
import { php } from "./php";
import { python } from "./python";
import { rust } from "./rust";
import { typescript } from "./typescript";

export { DEFAULT_LANGUAGES, type Language, type LanguageName } from "./language";

const LANGUAGES: Readonly<Record<LanguageName, Language>> = {
  typescript,
  go,
  rust,
  python,
  php,
  hcl,
};

/** The provider that reads this file; null when none does. */
export function languageOf(path: string): Language | null {
  return Object.values(LANGUAGES).find((l) => l.matches(path)) ?? null;
}

/** A snapshot changes with what it shows, as a developer updates it; a person looks at the pull request. */
const isSnapshot = (path: string): boolean => /(?:^|\/)__snapshots__\/.+\.snap$/.test(path);

/** Every way in which a test file that changed checks less than it did, judged in its own language. */
export async function weaker(
  path: string,
  before: string | null,
  after: string,
  languages: readonly LanguageName[],
): Promise<Weaker[]> {
  const language = languageOf(path);
  if (language && languages.includes(language.name)) return language.weaker(path, before, after);
  if (before === after) return [];
  const claimed = language ? null : Object.values(LANGUAGES).find((l) => l.claims(path));
  if (claimed)
    return [
      {
        kind: "unreadable",
        what: `a ${claimed.name} test file changed under a name its parser cannot read`,
      },
    ];
  if (language)
    return [
      {
        kind: "unreadable",
        what: `a ${language.name} test file changed, and the target does not name ${language.name}`,
      },
    ];
  if (before === null || isSnapshot(path)) return [];
  return [{ kind: "unreadable", what: "a test file that is no script changed" }];
}

/** Reads `guard.languages`: the names of the languages the target uses. */
export function parseLanguages(raw: unknown): LanguageName[] {
  if (raw === undefined) return [...DEFAULT_LANGUAGES];
  if (!Array.isArray(raw) || raw.length === 0)
    throw new Error("guard.languages must be a list of the target's languages");
  const names = raw.map((v) => {
    if (typeof v !== "string" || !(LANGUAGE_NAMES as readonly string[]).includes(v))
      throw new Error(
        `guard.languages: ${JSON.stringify(v)} has no provider; known: ${LANGUAGE_NAMES.join(", ")}`,
      );
    return v as LanguageName;
  });
  return [...new Set(names)];
}
