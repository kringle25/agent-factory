/**
 * The diff guard (build-spec P4.1, architecture section 8): whether what an
 * agent changed stays inside its ticket and leaves the checks that judge it
 * alone. A pure function: files before and after go in, violations come out.
 *
 * It fails closed. What it cannot read is a violation, and so is everything a
 * ticket did not ask for.
 */
import { type LanguageName, parseLanguages, weaker } from "./languages";
import { unsafeSql } from "./sql";

export interface FileState {
  /** As git has it: 100644, 100755, 120000 (a link), 160000 (another repo). */
  mode: string;
  /** Null when it is no text. */
  text: string | null;
  /** A PNG image whose header reads right: what a guide capture is. */
  image?: boolean;
}
/** One file that differs. Renames are a file gone and a file new. */
export interface Change {
  path: string;
  before: FileState | null;
  after: FileState | null;
  /** Of a new file: the ones there before that the same import could mean. */
  twins?: string[];
}

/** The target's own rules, from config/targets/<name>.yaml. */
export interface TargetRules {
  /** What judges the agent: CI, hooks, coverage and test-runner config. */
  guardedPaths: string[];
  testFiles: string[];
  /** Tests that drive the running app in a browser. They belong to no workspace, so every ticket may add and change them. */
  browserTests: string[];
  /** The files that a database keeps a record of having run. */
  migrations: string[];
  /**
   * Where images belong, such as the user guide's captures, which the repo's own
   * checks have an agent retake. One there that is a whole PNG is not refused as
   * no text; anything else there still is.
   */
  images?: string[];
  /** The languages the target's tests are in; each test file is judged by its own (`languages/`). */
  languages: LanguageName[];
}

export interface TicketLimits {
  /** Where the change may go: those of the ticket and of its plan, and what its class takes beside them. */
  workspaces: string[];
  /** Those of them that only go along with the class's own, such as the docs. */
  beside?: string[];
  /** What its class leaves out, but for `beside` and what is planned. No `unlockPaths` opens these. */
  excludedPaths: string[];
  /** The workspaces that its plan opened and the ticket does not name, each with what is left out there. */
  opened?: Record<string, string[]>;
  /** The files of its plan, when some class takes them: open though they are left out, and no others with them. */
  planned?: string[];
  /** Files this ticket may change although a rule says no, each a whole path. */
  unlockPaths: string[];
}

export interface Violation {
  rule: string;
  path: string;
  line?: number;
  what: string;
}

type Found = Omit<Violation, "rule">;
interface Rule {
  name: string;
  /** Whether a ticket's `unlock_paths` opens a file to it. */
  unlockable: boolean;
  check(changes: Change[], limits: TicketLimits, target: TargetRules): Found[] | Promise<Found[]>;
}

/**
 * The agents' own settings and git's hooks, in any folder, the folder or file itself too: they
 * check every agent's work, so no ticket opens them (the rule agent-setup, and intake).
 */
export const isAgentSetup = (path: string): boolean =>
  /(?:^|\/)\.(?:claude|githooks)(?:\/|$)/i.test(path);

/** The same as globs, for what holds them in the worker while an agent runs (confine.ts). */
export const AGENT_SETUP_GLOBS = [".claude/**", "**/.claude/**", ".githooks/**", "**/.githooks/**"];

/** The workspace `.` is the files at the top of the repo, such as its lockfile; any other one is a folder. */
export const isInWorkspace = (path: string, w: string): boolean =>
  w === "." ? !path.includes("/") : path.startsWith(`${w}/`);

const within = (globs: string[]) => {
  const all = globs.map((g) => new Bun.Glob(g));
  return (path: string) => all.some((g) => g.match(path));
};
const each =
  (why: (c: Change, limits: TicketLimits, target: TargetRules) => string | null) =>
  (changes: Change[], limits: TicketLimits, target: TargetRules): Found[] =>
    changes.flatMap((c) => {
      const what = why(c, limits, target);
      return what ? [{ path: c.path, what }] : [];
    });

/**
 * Whether a file says where git finds its hooks, in a command or in a config.
 * A script can still work that name out; the run checks the hooks themselves
 * before it trusts them (build-spec P4.2).
 */
const namesHooks = (s: FileState | null): boolean =>
  /core[^a-z]{0,12}hooks["'+\s]*path|^\s*hookspath\s*=/im.test(s?.text ?? "");
/** A name git would not check out, or one that is another path than it looks. */
const isOdd = (path: string): boolean =>
  path.includes("\\") || path.split("/").some((part) => /^(?:|\.|\.\.|\.git)$/i.test(part));

function weakened(kinds: string[]) {
  return async (changes: Change[], _: TicketLimits, target: TargetRules): Promise<Found[]> => {
    const isTest = within(target.testFiles);
    const judged = await Promise.all(
      changes
        .filter((c) => isTest(c.path) && typeof c.after?.text === "string")
        .map(async (c) =>
          (await weaker(c.path, c.before?.text ?? null, c.after?.text as string, target.languages))
            .filter((w) => kinds.includes(w.kind))
            .map(({ line, what }) => ({ path: c.path, ...(line ? { line } : {}), what })),
        ),
    );
    return judged.flat();
  };
}

export const RULES: Rule[] = [
  {
    name: "workspace",
    unlockable: false,
    check: (changes, { workspaces }, { browserTests }) => {
      const isBrowserTest = within(browserTests);
      const isIn = (path: string) => workspaces.some((w) => isInWorkspace(path, w));
      return changes
        .filter((c) => !isIn(c.path) && !isBrowserTest(c.path))
        .map(({ path }) => ({
          path,
          what:
            workspaces.length === 0
              ? "is outside every workspace: the ticket names none"
              : `is outside ${workspaces.join(", ")}`,
        }));
    },
  },
  {
    name: "excluded",
    unlockable: false,
    check: (changes, { excludedPaths, beside = [], opened = {}, planned = [] }) => {
      const its = within(excludedPaths);
      const there = Object.entries(opened).map(([w, globs]) => ({ w, out: within(globs) }));
      const plan = new Set(planned);
      const excluded = (path: string) =>
        !plan.has(path) && (there.find(({ w }) => isInWorkspace(path, w))?.out(path) ?? its(path));
      // They name code by what its files are called. A page of the docs that is called like it
      // describes that code, and is none of it.
      const goesAlong = (path: string) => beside.some((w) => isInWorkspace(path, w));
      return changes
        .filter((c) => excluded(c.path) && !goesAlong(c.path))
        .map(({ path }) => ({ path, what: "is closed to this class of ticket" }));
    },
  },
  {
    name: "applied-migration",
    unlockable: false,
    check: (changes, _, { migrations }) => {
      const isMigration = within(migrations);
      return changes
        .filter((c) => c.before && isMigration(c.path))
        .map(({ path }) => ({ path, what: "is a migration that has run: add a new one instead" }));
    },
  },
  {
    // A link can point out of the workspace, and another repo hides all it has.
    name: "no-plain-file",
    unlockable: false,
    check: each(({ path, after }) => {
      if (isOdd(path)) return "has a path that is not what it looks like";
      return after && !/^100(?:644|755)$/.test(after.mode) ? `has the mode ${after.mode}` : null;
    }),
  },
  {
    name: "guarded",
    unlockable: true,
    check: (changes, _, { guardedPaths }) => {
      const guarded = within(guardedPaths);
      return changes
        .filter((c) => guarded(c.path))
        .map(({ path }) => ({ path, what: "is part of what checks this change" }));
    },
  },
  {
    // The agents' own settings and git's hooks check every agent's work: no ticket opens them,
    // whatever a target guards (docs/tickets.md, What it cannot be about).
    name: "agent-setup",
    unlockable: false,
    check: each(({ path }) =>
      isAgentSetup(path) ? "is the agents' own setup or git's hooks, which no ticket opens" : null,
    ),
  },
  {
    name: "hooks-path",
    unlockable: true,
    check: each((c) =>
      namesHooks(c.before) || namesHooks(c.after) ? "says where git finds its hooks" : null,
    ),
  },
  {
    name: "unreadable",
    unlockable: true,
    check: async (changes, limits, target) => [
      ...each(({ path, before, after }) => {
        const isImage = (s: FileState | null) => s === null || s.image === true;
        if (within(target.images ?? [])(path) && isImage(before) && isImage(after)) return null;
        return before?.text === null || after?.text === null
          ? "is no text, so it was not checked"
          : null;
      })(changes, limits, target),
      ...(await weakened(["unreadable"])(changes, limits, target)),
    ],
  },
  {
    // `./helpers` is helpers.tsx before it is helpers.ts.
    name: "hidden-file",
    unlockable: true,
    check: each(({ twins }) =>
      twins?.length ? `can be imported in the place of ${twins.join(", ")}` : null,
    ),
  },
  {
    name: "deleted-test",
    unlockable: true,
    check: (changes, _, { testFiles }) => {
      const isTest = within(testFiles);
      return changes
        .filter((c) => !c.after && isTest(c.path))
        .map(({ path }) => ({ path, what: "is a test file that is gone" }));
    },
  },
  { name: "switched-off-test", unlockable: true, check: weakened(["marker"]) },
  { name: "weaker-test", unlockable: true, check: weakened(["assertion"]) },
  {
    name: "unsafe-sql",
    unlockable: true,
    check: async (changes, _, { migrations }) => {
      const isMigration = within(migrations);
      const files = changes.flatMap(({ path, before, after }) =>
        (/\.sql$/i.test(path) || isMigration(path)) && after?.text
          ? [{ path, text: after.text, runs: !before && isMigration(path) }]
          : [],
      );
      if (files.length === 0) return [];
      return [...(await unsafeSql(files))].flatMap(([path, all]) =>
        all.map((u) => ({ path, ...u })),
      );
    },
  },
];

/** Everything that keeps these changes from being pushed. None means they may be. */
export async function guard(
  changes: Change[],
  limits: TicketLimits,
  target: TargetRules,
  rules: Rule[] = RULES,
): Promise<Violation[]> {
  const paths = changes.map((c) => c.path);
  if (new Set(paths).size !== paths.length || changes.some((c) => !c.before && !c.after))
    throw new Error("the changes name a file twice, or one that is neither there before nor after");
  const open = new Set(limits.unlockPaths);
  const found: Violation[] = [];
  for (const rule of rules)
    for (const f of await rule.check(changes, limits, target))
      if (!(rule.unlockable && open.has(f.path))) found.push({ rule: rule.name, ...f });
  return found;
}

/** A list of globs from a target's file; throws naming its key. */
export function parseGlobs(key: string, v: unknown): string[] {
  // One that matches no file guards nothing, without a word. So braces are
  // closed and not nested, a comma is in them, and no part is `.` or `..`.
  const ok = (x: unknown) =>
    typeof x === "string" &&
    /^(?:[^\s\\{}[\],!]|\{[^\s\\{}[\]!]+\})+$/.test(x) &&
    x.split("/").every((part) => !/^\.{0,2}$/.test(part));
  if (!Array.isArray(v) || v.length === 0 || !v.every(ok))
    throw new Error(`${key} is missing or not usable`);
  return v;
}

/** Reads `guard` from config/targets/<name>.yaml; throws naming the bad key. */
export function parseTargetRules(raw: unknown): TargetRules {
  const r = (raw ?? {}) as Record<string, unknown>;
  const list = (key: string) => parseGlobs(`guard.${key}`, r[key]);
  const keys = [
    "guarded_paths",
    "test_files",
    "browser_tests",
    "migrations",
    "images",
    "languages",
  ];
  const unknown = Object.keys(r).find((k) => !keys.includes(k));
  if (unknown) throw new Error(`guard.${unknown} is not a key of the guard's rules`);
  return {
    guardedPaths: list("guarded_paths"),
    testFiles: list("test_files"),
    // A target without any says so with an empty list.
    browserTests: Bun.deepEquals(r.browser_tests, []) ? [] : list("browser_tests"),
    migrations: list("migrations"),
    // A target that keeps no images leaves it out.
    images: r.images === undefined ? [] : list("images"),
    languages: parseLanguages(r.languages),
  };
}
