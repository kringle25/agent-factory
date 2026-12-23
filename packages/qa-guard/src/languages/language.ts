/**
 * A language the guard can judge test files in. A target names the languages it uses
 * (`guard.languages`), and each test file is judged by the provider for its own language; a file
 * of a language the target did not name, or that has no provider, is never judged as another.
 */
import type { Weaker } from "../assertions";

export const LANGUAGE_NAMES = ["typescript", "go", "rust", "python", "php", "hcl"] as const;
export type LanguageName = (typeof LANGUAGE_NAMES)[number];

/** What a target that names no languages uses. */
export const DEFAULT_LANGUAGES: readonly LanguageName[] = ["typescript"];

export interface Language {
  name: LanguageName;
  /**
   * Whether it reads this file, by its path: matched exactly, as the language's own tools match
   * it (a parser that picks its grammar by extension reads `a.TS` as another language).
   */
  matches(path: string): boolean;
  /**
   * Whether the file is of this language as its runner sees it, which can be wider than what
   * `matches` reads (bun runs `a.test.TS` as TypeScript, while oxc reads it as JavaScript). A file
   * it claims but does not match is refused whenever it is new or changed: never passed unread.
   */
  claims(path: string): boolean;
  /**
   * Every way a test file that changed checks less than it did: what was there has to stay, and
   * only what the provider lists may change. `before` is null for a new file. Throws for nothing:
   * what it cannot read is an `unreadable` finding.
   */
  weaker(path: string, before: string | null, after: string): Weaker[] | Promise<Weaker[]>;
}
