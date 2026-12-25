// CI, the pre-push hook and the quality list must not drift. ci.yml is parsed
// (Bun.YAML) and every job is compared with the one canonical shape below, so
// a gate cannot be added outside the list, skipped (`if:`), made advisory
// (`continue-on-error:`), wrapped (`|| true`, a multi-line `run: |`), given
// its own env, or left out of CI Gate. Only action and image versions may move (Renovate
// bumps them). Fails when:
// - the job set, any job's keys or any step differs from the canonical CI,
// - CI Gate does not need every other job and require each to succeed,
// - a QUALITY_CHECKS entry names a package script or file that does not exist,
// - the pre-push hook is anything but strict mode, PATH, handing git's remote
//   and pushed refs to the runner (the search for secrets reads them), and the runner.
// --selftest feeds mutated copies of the canonical CI and hook and requires
// each mutation to fail.
import { existsSync } from "node:fs";
import { QUALITY_CHECKS } from "./quality-checks";

const RUNNER = "bun scripts/quality-checks.ts";
const TEST_JOB_RUNS = [
  "bun run test:coverage",
  "bun run check:coverage",
  "bun run check:tests-registered",
];
const AUDIT = "bun audit --audit-level=moderate";
const CANARY = "bun scripts/check-audit-canary.ts";
const BREAKS = "bun scripts/check-breaks.ts";
const HOST = ["bun infra/live/prove-setup.ts", "bun infra/live/prove-copies.ts"];
// The host job's container runs as root over a checkout the runner's user
// owns (GitHub's hosted runners), and git then refuses the repository, so the
// install's `git config core.hooksPath` fails with "not in a git directory".
const TRUST_CHECKOUT = `git config --global --add safe.directory "$${"{GITHUB_WORKSPACE:?unset in the host container}"}"`;
const LIVE = "bun scripts/check-live-proofs.ts";
const DEPLOYED = "bun scripts/check-deployed.ts";
/** What the dispatcher's host starts: its timer and setup.sh. */
const ON_HOST = ["bun infra/dispatcher/deploy-self.ts", "bun infra/dispatcher/smoke.ts"];
const INSTALL = "bun install --frozen-lockfile";
const SHEBANG = "#!/usr/bin/env bash";
// The remote git names in $1 (a shell expansion, so built here to stay out of
// a JS template's way) and the refs it lists on stdin, for check-secrets.
const PUSH_EXPORT = `export AF_PUSH_REMOTE="$${"{1:-}"}" AF_PUSH_REFS`;
const PRE_PUSH = [
  "set -euo pipefail",
  'export PATH="$HOME/.bun/bin:$PATH"',
  'AF_PUSH_REFS="$([ -t 0 ] || cat)"',
  PUSH_EXPORT,
  RUNNER,
];

type Step = Record<string, unknown>;
type Job = Record<string, unknown> & { steps?: Step[] };

const checkout = (withs?: Record<string, unknown>): Step => ({
  uses: "actions/checkout@*",
  ...(withs ? { with: withs } : {}),
});
const setupBun: Step = {
  uses: "oven-sh/setup-bun@*",
  // A literal GitHub-expression string, not a JS template.
  with: { "bun-version": `\${{ env.BUN_VERSION }}` },
};
const run = (cmd: string): Step => ({ run: cmd });
const work = (name: string, minutes: number, steps: Step[]): Job => ({
  name,
  "timeout-minutes": minutes,
  "runs-on": "ubuntu-24.04",
  steps,
});

/** Every job but the two behind the gate: itself, and the deployment that waits for it. */
const GATED_JOBS = ["checks", "test", "breaks", "host", "security", "live"] as const;

/** The gate's one step: each job's result in env, every one required to be success. */
function gateStep(jobs: readonly string[]): Step {
  const v = (j: string) => j.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return {
    name: "Require every job to succeed",
    env: Object.fromEntries(jobs.map((j) => [v(j), `\${{ needs.${j}.result }}`])),
    run: [
      `echo "${jobs.map((j) => `${j}=$${v(j)}`).join(" ")}"`,
      jobs.map((j) => `[ "$${v(j)}" = "success" ]`).join(" && "),
      "",
    ].join("\n"),
  };
}

const CANONICAL_JOBS: Record<string, Job> = {
  // fetch-depth 0: check-secrets --history needs origin/main and the branch commits.
  checks: work("Checks", 15, [checkout({ "fetch-depth": 0 }), setupBun, run(INSTALL), run(RUNNER)]),
  test: work("Test and coverage", 25, [
    checkout(),
    setupBun,
    run(INSTALL),
    ...TEST_JOB_RUNS.map(run),
  ]),
  // 913 of 1002 breaks ran in 20 minutes on a GitHub-hosted runner (4 vCPUs, so 2 at once), run 51687453561.
  breaks: work("Deliberate breaks", 40, [checkout(), setupBun, run(INSTALL), run(BREAKS)]),
  // The Debian of the dispatcher's host, for which the backup client is made.
  host: {
    ...work("Host setup", 15, [
      checkout(),
      run(TRUST_CHECKOUT),
      setupBun,
      run(INSTALL),
      ...HOST.map(run),
    ]),
    container: { image: "node:24-trixie@*" },
  },
  security: work("Security audit", 10, [
    checkout(),
    setupBun,
    run(INSTALL),
    run(CANARY),
    run(AUDIT),
  ]),
  live: work("Live proofs", 5, [checkout(), setupBun, run(LIVE)]),
  gate: {
    name: "CI Gate",
    "timeout-minutes": 5,
    if: "always()",
    needs: [...GATED_JOBS],
    "runs-on": "ubuntu-24.04",
    steps: [gateStep(GATED_JOBS)],
  },
  // fetch-depth 0: it looks whether a later commit that is live has this one.
  deployed: {
    ...work("Deployed", 20, [checkout({ "fetch-depth": 0 }), setupBun, run(DEPLOYED)]),
    if: "github.event_name != 'pull_request'",
    needs: "gate",
  },
};

/**
 * The public repo's CI (`.github/workflows/ci.yml`): every job of the operator's but the two
 * that ask the operator's own dispatcher (live proofs, deployed), and a gate that needs exactly
 * the rest. A fork that runs a factory uses `.forgejo/workflows/ci.yml`, which has them.
 */
const PUBLIC_GATED = ["checks", "test", "breaks", "host", "security"] as const;
const PUBLIC_JOBS: Record<string, Job> = {
  ...Object.fromEntries(PUBLIC_GATED.map((j) => [j, CANONICAL_JOBS[j] as Job])),
  gate: {
    ...(CANONICAL_JOBS.gate as Job),
    needs: [...PUBLIC_GATED],
    steps: [gateStep(PUBLIC_GATED)],
  },
};

/** Canonical form for comparison: versions of actions and images become `@*`. */
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [
          k,
          // Only a version tag, a full commit SHA or a digest may vary: a branch ref
          // would let the action change under a pinned-looking name.
          ["uses", "image"].includes(k) && typeof v === "string"
            ? v.replace(/@(v\d+(\.\d+)*|[0-9a-f]{40}|sha256:[0-9a-f]{64})$/, "@*")
            : norm(v),
        ]),
    );
  return value;
}
const same = (a: unknown, b: unknown) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

/** The workflow outside jobs: workflow-wide defaults, env or permissions can
 * wrap or weaken every job at once, so the top level is pinned too. Only
 * BUN_VERSION's value may move (Renovate bumps it). */
const CANONICAL_TOP = {
  name: "CI",
  on: {
    pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] },
    push: { branches: ["main"] },
    schedule: [{ cron: "17 14 * * *" }],
  },
};

function topProblems(doc: Record<string, unknown>): string[] {
  const out: string[] = [];
  const have = Object.keys(doc ?? {})
    .sort()
    .join(", ");
  if (have !== "env, jobs, name, on")
    out.push(`top-level keys must be exactly env, jobs, name, on (found: ${have})`);
  if (doc?.name !== CANONICAL_TOP.name) out.push(`workflow name must be "${CANONICAL_TOP.name}"`);
  if (!same(doc?.on, CANONICAL_TOP.on))
    out.push(`on: differs from canonical (${JSON.stringify(doc?.on)})`);
  const env = (doc?.env ?? {}) as Record<string, unknown>;
  if (Object.keys(env).join() !== "BUN_VERSION" || !/^\d+\.\d+\.\d+$/.test(String(env.BUN_VERSION)))
    out.push(`env must be exactly an exact BUN_VERSION (found: ${JSON.stringify(env)})`);
  return out;
}

function ciProblems(ciYaml: string, canonical: Record<string, Job> = CANONICAL_JOBS): string[] {
  const out: string[] = [];
  let doc: { jobs?: Record<string, Job> };
  try {
    doc = Bun.YAML.parse(ciYaml) as typeof doc;
  } catch (e) {
    return [`ci.yml does not parse: ${(e as Error).message}`];
  }
  out.push(...topProblems(doc as Record<string, unknown>));
  const jobs = doc?.jobs ?? {};
  const want = Object.keys(canonical).sort();
  const have = Object.keys(jobs).sort();
  if (want.join() !== have.join())
    out.push(`jobs must be exactly ${want.join(", ")} (found: ${have.join(", ")})`);
  for (const [name, canon] of Object.entries(canonical)) {
    const job = jobs[name];
    if (!job) continue;
    const { steps: canonSteps, ...canonRest } = canon;
    const { steps, ...rest } = job;
    if (!same(rest, canonRest))
      out.push(`${name}: job settings differ from canonical (${JSON.stringify(norm(rest))})`);
    const s = steps ?? [];
    const c = canonSteps ?? [];
    if (s.length !== c.length) out.push(`${name}: ${s.length} steps, canonical has ${c.length}`);
    for (let i = 0; i < Math.max(s.length, c.length); i++)
      if (!same(s[i], c[i]))
        out.push(
          `${name} step ${i + 1}: ${JSON.stringify(norm(s[i]))} (canonical: ${JSON.stringify(norm(c[i]))})`,
        );
  }
  return out;
}

function prePushProblems(prePush: string): string[] {
  // git runs a hook through its shebang, so line 1 is part of the contract
  // (#!/usr/bin/true would make the hook a silent no-op).
  const first = prePush.split("\n")[0];
  if (first !== SHEBANG) return [`pre-push line 1 must be ${SHEBANG} (found: ${first})`];
  const lines = prePush
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  return lines.join("\n") === PRE_PUSH.join("\n")
    ? []
    : [`pre-push must run exactly: ${PRE_PUSH.join(" ; ")} (found: ${lines.join(" ; ")})`];
}

function problems(
  ciYaml: string,
  prePush: string,
  scripts: Record<string, string>,
  fileExists: (p: string) => boolean,
): string[] {
  const out = [...ciProblems(ciYaml), ...prePushProblems(prePush)];
  for (const c of QUALITY_CHECKS) {
    const [bin, a, b] = c.cmd;
    if (bin === "bun" && a === "run" && b && !Object.hasOwn(scripts, b))
      out.push(`${c.name}: package script \`${b}\` missing`);
    if (bin === "bun" && a?.endsWith(".ts") && !fileExists(a))
      out.push(`${c.name}: file ${a} missing`);
  }
  for (const r of TEST_JOB_RUNS) {
    const s = r.replace("bun run ", "");
    if (!Object.hasOwn(scripts, s)) out.push(`test job script \`${s}\` missing from package.json`);
  }
  return out;
}

/** knip's root entries must be exactly the scripts something runs, so a script
 * nothing runs is reported as an unused file and an entry's dead export as
 * unused (includeEntryExports). */
function knipProblems(entries: string[], scripts: Record<string, string>): string[] {
  const invoked = new Set<string>();
  for (const c of QUALITY_CHECKS)
    if (c.cmd[0] === "bun" && c.cmd[1]?.endsWith(".ts")) invoked.add(c.cmd[1]);
  for (const v of [...Object.values(scripts), ...HOST, LIVE, DEPLOYED, ...ON_HOST])
    for (const m of v.matchAll(/\bbun ((?:scripts|infra)\/\S+\.ts)/g)) invoked.add(m[1] as string);
  const want = [...invoked].sort().join(", ");
  const have = [...entries].sort().join(", ");
  return want === have
    ? []
    : [`knip.json root entry must be exactly the invoked scripts: ${want} (found: ${have})`];
}

/** The workflow directory holds ci.yml only: a second workflow could post
 * the same "CI / CI Gate" status without passing through this check. */
function workflowFileProblems(files: string[], dir = ".forgejo/workflows"): string[] {
  const have = [...files].sort().join(", ");
  return have === "ci.yml" ? [] : [`${dir} must hold only ci.yml (found: ${have})`];
}

/** Each workflow's BUN_VERSION is the Bun that package.json names, so CI runs what everyone runs. */
function bunVersionProblems(workflows: Record<string, string>, packageManager: unknown): string[] {
  const want = /^bun@(\d+\.\d+\.\d+)$/.exec(String(packageManager))?.[1];
  if (!want)
    return [`package.json packageManager must be bun@X.Y.Z (found: ${String(packageManager)})`];
  return Object.entries(workflows).flatMap(([name, text]) => {
    const have = (Bun.YAML.parse(text) as { env?: { BUN_VERSION?: unknown } })?.env?.BUN_VERSION;
    return String(have) === want
      ? []
      : [`${name}: BUN_VERSION is ${String(have)}, package.json has bun@${want}`];
  });
}

/** The public CI: its own shape, the same top level, ci.yml alone in its folder. */
function publicProblems(ciYaml: string, files: string[]): string[] {
  return [
    ...ciProblems(ciYaml, PUBLIC_JOBS).map((p) => `.github: ${p}`),
    ...workflowFileProblems(files, ".github/workflows"),
  ];
}
const publicYaml = (jobs: Record<string, Job> = PUBLIC_JOBS): string =>
  JSON.stringify({ ...canonicalDoc(), jobs: structuredClone(jobs) });

/** The canonical CI as YAML text, for the selftest's mutations. */
type Doc = Record<string, unknown> & { jobs: Record<string, Job> };
const canonicalDoc = (): Doc => ({
  ...structuredClone(CANONICAL_TOP),
  env: { BUN_VERSION: "1.4.5" },
  jobs: structuredClone(CANONICAL_JOBS),
});
/** JSON is YAML, so the selftest writes the canonical CI as JSON. */
function canonicalYaml(): string {
  return JSON.stringify(canonicalDoc());
}

function selftest(): number {
  const good = canonicalYaml();
  const hook = `#!/usr/bin/env bash\n# comment\n${PRE_PUSH.join("\n")}\n`;
  const scripts = Object.fromEntries(
    ["lint", "typecheck", "knip", "test:coverage", "check:coverage", "check:tests-registered"].map(
      (s) => [s, "x"],
    ),
  );
  const ok = () => true;
  const mutateDoc = (fn: (doc: Doc) => void) => {
    const doc = canonicalDoc();
    fn(doc);
    return JSON.stringify(doc);
  };
  const mutate = (fn: (jobs: Record<string, Job>) => void) => {
    const doc = canonicalDoc();
    fn(doc.jobs);
    return JSON.stringify(doc);
  };
  const step = (jobs: Record<string, Job>, job: string, i: number) =>
    (jobs[job]?.steps ?? [])[i] as Step;
  const lastIdx = (jobs: Record<string, Job>, job: string) => (jobs[job]?.steps?.length ?? 1) - 1;
  const missingScript = { ...scripts };
  delete (missingScript as Record<string, string>).knip;
  const cases: [string, string[]][] = [
    ...([undefined, { image: "node:24@sha256:x" }, { image: "node:24-trixie" }] as const).map(
      (container): [string, string[]] => [
        `host in ${container?.image ?? "no container"}`,
        problems(
          mutate((j) => Object.assign(j.host as Job, { container })),
          hook,
          scripts,
          ok,
        ),
      ],
    ),
    [
      "extra run step in checks",
      problems(
        mutate((j) => j.checks?.steps?.push(run("bun run lint"))),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "multi-line run in checks",
      problems(
        mutate((j) => j.checks?.steps?.push(run("bun x\nbun y"))),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "uses step in checks",
      problems(
        mutate((j) => j.checks?.steps?.push({ uses: "some/lint@v1" })),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "continue-on-error on runner",
      problems(
        mutate((j) => {
          step(j, "checks", 3)["continue-on-error"] = true;
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "if: false on runner",
      problems(
        mutate((j) => {
          step(j, "checks", 3).if = "false";
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "env on runner",
      problems(
        mutate((j) => {
          step(j, "checks", 3).env = { X: "1" };
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "runner || true",
      problems(
        mutate((j) => {
          step(j, "checks", 3).run = `${RUNNER} || true`;
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "job-level if",
      problems(
        mutate((j) => {
          (j.checks as Job).if = "false";
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "test job drift",
      problems(
        mutate((j) => {
          step(j, "test", lastIdx(j, "test")).run = "echo skip";
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "continue-on-error in test",
      problems(
        mutate((j) => {
          step(j, "test", 4)["continue-on-error"] = true;
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "extra job",
      problems(
        mutate((j) => {
          j.lint2 = work("Lint2", 5, [run("bun run lint")]);
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "security job removed",
      problems(
        mutate((j) => {
          delete j.security;
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "audit weakened",
      problems(
        mutate((j) => {
          step(j, "security", 3).run = "bun audit --audit-level=critical || true";
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "gate needs drops security",
      problems(
        mutate((j) => {
          (j.gate as Job).needs = ["checks", "test"];
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "gate test removed",
      problems(
        mutate((j) => {
          step(j, "gate", 0).run = 'echo ok\n[ "$CHECKS" = "success" ]\n';
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "gate not always()",
      problems(
        mutate((j) => {
          delete (j.gate as Job).if;
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "gate renamed",
      problems(
        mutate((j) => {
          (j.gate as Job).name = "Gate";
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "checkout loses fetch-depth",
      problems(
        mutate((j) => {
          delete step(j, "checks", 0).with;
        }),
        hook,
        scripts,
        ok,
      ),
    ],
    [
      "pre-push commented out",
      problems(good, hook.replace(RUNNER, `# ${RUNNER}\nexit 0`), scripts, ok),
    ],
    ["pre-push || true", problems(good, hook.replace(RUNNER, `${RUNNER} || true`), scripts, ok)],
    [
      "pre-push keeps the pushed refs from the runner",
      problems(good, hook.replace(`${PUSH_EXPORT}\n`, ""), scripts, ok),
    ],
    [
      "pre-push exit before runner",
      problems(good, hook.replace(RUNNER, `exit 0\n${RUNNER}`), scripts, ok),
    ],
    ["missing script", problems(good, hook, missingScript, ok)],
    ["missing file", problems(good, hook, scripts, () => false)],
    ["unparseable yaml", problems("jobs: [\n", hook, scripts, ok)],
  ];
  const CI_ONLY = [...HOST, LIVE, DEPLOYED, ...ON_HOST].map((c) => c.split("bun ")[1] as string);
  const qcScripts = [
    ...new Set(QUALITY_CHECKS.flatMap((c) => (c.cmd[1]?.endsWith(".ts") ? [c.cmd[1]] : []))),
  ];
  const kScripts = { a: "bun scripts/extra.ts --x" };
  cases.push(["knip entry missing an invoked script", knipProblems(qcScripts, kScripts)]);
  cases.push([
    "knip entry lists a script nothing runs",
    knipProblems([...qcScripts, ...CI_ONLY, "scripts/extra.ts", "scripts/dead.ts"], kScripts),
  ]);
  const knipClean = knipProblems([...qcScripts, ...CI_ONLY, "scripts/extra.ts"], kScripts);
  cases.push([
    "pre-push shebang replaced",
    problems(good, hook.replace("#!/usr/bin/env bash", "#!/usr/bin/true"), scripts, ok),
  ]);
  cases.push([
    "checkout on a branch ref",
    problems(good.replace("actions/checkout@*", "actions/checkout@main"), hook, scripts, ok),
  ]);
  cases.push(["second workflow file", workflowFileProblems(["ci.yml", "fake.yml"])]);
  cases.push([
    "top-level defaults wrap every run",
    problems(
      mutateDoc((d) => {
        d.defaults = { run: { shell: 'bash -c "bash {0} || true"' } };
      }),
      hook,
      scripts,
      ok,
    ),
  ]);
  cases.push([
    "top-level env added",
    problems(
      mutateDoc((d) => {
        (d.env as Record<string, string>).CI_SKIP = "1";
      }),
      hook,
      scripts,
      ok,
    ),
  ]);
  cases.push([
    "permissions added",
    problems(
      mutateDoc((d) => {
        d.permissions = "write-all";
      }),
      hook,
      scripts,
      ok,
    ),
  ]);
  cases.push([
    "pull_request trigger dropped",
    problems(
      mutateDoc((d) => {
        delete (d.on as Record<string, unknown>).pull_request;
      }),
      hook,
      scripts,
      ok,
    ),
  ]);
  cases.push([
    "BUN_VERSION a range",
    problems(
      mutateDoc((d) => {
        (d.env as Record<string, string>).BUN_VERSION = "1.x";
      }),
      hook,
      scripts,
      ok,
    ),
  ]);
  cases.push([
    "workflow renamed",
    problems(
      mutateDoc((d) => {
        d.name = "Build";
      }),
      hook,
      scripts,
      ok,
    ),
  ]);
  const withPublic = (fn: (jobs: Record<string, Job>) => void) => {
    const jobs = structuredClone(PUBLIC_JOBS);
    fn(jobs);
    return publicProblems(publicYaml(jobs), ["ci.yml"]);
  };
  cases.push(
    [
      "public CI with the live proofs",
      withPublic((j) => Object.assign(j, { live: CANONICAL_JOBS.live })),
    ],
    ["public CI without the security audit", withPublic((j) => delete j.security)],
    [
      "public gate that skips the breaks",
      withPublic((j) =>
        Object.assign(j.gate as Job, { needs: ["checks", "test", "host", "security"] }),
      ),
    ],
    [
      "public CI made advisory",
      withPublic((j) => Object.assign(j.test as Job, { "continue-on-error": true })),
    ],
    ["the operator's CI as the public one", publicProblems(good, ["ci.yml"])],
    ["a second public workflow", publicProblems(publicYaml(), ["ci.yml", "deploy.yml"])],
    ["CI's Bun is not package.json's", bunVersionProblems({ "ci.yml": good }, "bun@9.9.9")],
    ["package.json names no exact Bun", bunVersionProblems({ "ci.yml": good }, "bun@1")],
  );
  const clean = [
    ...bunVersionProblems({ "ci.yml": good }, "bun@1.4.5"),
    ...problems(good, hook, scripts, ok),
    ...publicProblems(publicYaml(), ["ci.yml"]),
    ...knipClean,
    ...workflowFileProblems(["ci.yml"]),
  ];
  const sha = problems(
    good.replace("actions/checkout@*", `actions/checkout@${"a".repeat(40)}`),
    hook,
    scripts,
    ok,
  );
  if (sha.length) clean.push(...sha);
  const bumped = problems(
    good.replaceAll("actions/checkout@*", "actions/checkout@v9"),
    hook,
    scripts,
    ok,
  );
  const missed = cases.filter(([, p]) => p.length === 0).map(([n]) => n);
  if (clean.length !== 0 || bumped.length !== 0 || missed.length > 0) {
    console.error("check-quality-parity selftest FAILED:", { clean, bumped, missed });
    return 1;
  }
  console.log(`check-quality-parity selftest ok (${cases.length} mutations caught)`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  const pkg = await Bun.file("package.json").json();
  const found = problems(
    await Bun.file(".forgejo/workflows/ci.yml").text(),
    await Bun.file(".githooks/pre-push").text(),
    pkg.scripts ?? {},
    existsSync,
  );
  found.push(
    ...workflowFileProblems(
      (await Array.fromAsync(new Bun.Glob("*").scan(".forgejo/workflows"))) as string[],
    ),
  );
  found.push(
    ...bunVersionProblems(
      {
        ".forgejo/workflows/ci.yml": await Bun.file(".forgejo/workflows/ci.yml").text(),
        ".github/workflows/ci.yml": await Bun.file(".github/workflows/ci.yml").text(),
      },
      pkg.packageManager,
    ),
  );
  found.push(
    ...publicProblems(
      await Bun.file(".github/workflows/ci.yml").text(),
      (await Array.fromAsync(new Bun.Glob("*").scan(".github/workflows"))) as string[],
    ),
  );
  found.push(
    ...knipProblems(
      (await Bun.file("knip.json").json()).workspaces?.["."]?.entry ?? [],
      pkg.scripts ?? {},
    ),
  );
  for (const p of found) console.error(`parity: ${p}`);
  if (found.length > 0) return 1;
  console.log(
    `check-quality-parity: CI, pre-push and ${QUALITY_CHECKS.length} quality checks agree`,
  );
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
