// Fails when something shaped like a credential is in the repo. Never prints
// the matched value.
//   (default)  every tracked text file at the working tree
//   --history  every line ADDED by the commits that will be pushed. From the
//              pre-push hook (AF_PUSH_REMOTE and AF_PUSH_REFS): what each pushed
//              ref reaches and the remote does not have, the first push to an
//              empty repository included. Otherwise, as in CI: the commits on
//              this branch that main does not have. A secret added in
//              one commit and deleted in the next is still in what gets
//              pushed, and the tree scan alone cannot see it.
// Files with a NUL byte are skipped as binary, and the count is printed.
// --selftest plants each pattern (built at run time so this file stays clean)
// and requires that exact pattern to fire.
import { $ } from "bun";

const HEX40 = "[0-9a-f]{40}";
const PATTERNS: { name: string; re: RegExp }[] = [
  { name: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/ },
  { name: "AWS access key id", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    name: "AWS secret key",
    re: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+]{40}\b/i,
  },
  { name: "Anthropic key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  // A real key mixes cases and digits; prose like sk-refactor-the-queue does not.
  { name: "OpenAI key", re: /\bsk-(?:proj-)?(?=[A-Za-z0-9_-]*[0-9A-Z])[A-Za-z0-9_-]{32,}/ },
  { name: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/ },
  { name: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Slack webhook", re: /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\// },
  { name: "Linear key", re: /\blin_api_[A-Za-z0-9]{30,}/ },
  // A Jira Cloud API token. source: https://github.com/gitleaks/gitleaks, rule atlassian-api-token
  // (the ATATT3 prefix); the length here is a floor, looser than theirs on purpose.
  { name: "Atlassian API token", re: /\bATATT3[A-Za-z0-9_=-]{100,}/ },
  { name: "Stripe key", re: /\b[sr]k_live_[A-Za-z0-9]{20,}/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Proxmox API token", re: /PVEAPIToken=[^\s=]+=[0-9a-f-]{36}/ },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "token header", re: /\b(token|bearer)\s+[0-9a-f]{40,64}\b/i },
  {
    name: "credential assignment",
    re: new RegExp(`(token|secret|key|password|passwd)\\w*["']?\\s*[:=]\\s*["']?${HEX40}`, "i"),
  },
  { name: "credentials in URL", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s:/@]{8,}@/i },
];

type Hit = { path: string; line: number; name: string };

export function scanLine(text: string): string[] {
  return PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

function scan(files: { path: string; content: string }[]): Hit[] {
  const hits: Hit[] = [];
  for (const f of files) {
    f.content.split("\n").forEach((text, i) => {
      for (const name of scanLine(text)) hits.push({ path: f.path, line: i + 1, name });
    });
  }
  return hits;
}

/** Added lines of a `git log -p -U0` stream, attributed to commit and path. */
function scanPatch(patch: string): Hit[] {
  const hits: Hit[] = [];
  let commit = "";
  let path = "";
  let line = 0;
  // In a file header (diff --git up to the first @@) "+++ " names the file;
  // inside a hunk every "+" line is content, even one that reads "+++ ".
  let inHeader = false;
  for (const text of patch.split("\n")) {
    const c = text.match(/^commit ([0-9a-f]{7,})/);
    if (c) commit = (c[1] as string).slice(0, 10);
    if (c || text.startsWith("diff --git ")) inHeader = true;
    else if (inHeader && text.startsWith("+++ ")) path = text.slice(4).replace(/^b\//, "");
    else if (text.startsWith("@@")) {
      inHeader = false;
      line = Number(text.match(/\+(\d+)/)?.[1] ?? 0) - 1;
    } else if (!inHeader && text.startsWith("+")) {
      line++;
      for (const name of scanLine(text.slice(1)))
        hits.push({ path: `${commit}:${path}`, line, name });
    }
  }
  return hits;
}

async function trackedTextFiles(): Promise<{
  files: { path: string; content: string }[];
  binary: number;
}> {
  const paths = (await $`git ls-files -z`.text()).split("\0").filter(Boolean);
  const files: { path: string; content: string }[] = [];
  let binary = 0;
  for (const path of paths) {
    const file = Bun.file(path);
    if (!(await file.exists())) continue;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0)) {
      binary++;
      continue;
    }
    files.push({ path, content: new TextDecoder().decode(bytes) });
  }
  return { files, binary };
}

function selftest(): number {
  const r = (n: number, c = "A") => c.repeat(n);
  const hex = (n: number) => "0123456789abcdef".repeat(8).slice(0, n);
  const planted: [string, string][] = [
    ["private key", `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`],
    ["private key", `-----BEGIN PGP ${"PRIVATE"} KEY BLOCK-----`],
    ["AWS access key id", `AKIA${r(16, "Q")}`],
    ["AWS secret key", `aws_secret_access_key = ${r(20, "w")}${r(20, "W")}`],
    ["Anthropic key", `sk-ant-${r(24, "b")}`],
    ["OpenAI key", `sk-proj-${r(20, "c")}9${r(19, "C")}`],
    ["GitHub token", `ghp_${r(36, "d")}`],
    ["GitHub token", `github_pat_${r(55, "g")}`],
    ["Slack token", `xoxb-${r(12, "1")}`],
    ["Slack webhook", `https://hooks.slack.com/services/T${r(8)}/B${r(8)}/${r(24, "x")}`],
    ["Linear key", `lin_api_${r(32, "e")}`],
    ["Atlassian API token", `ATATT3xFfGF0${r(120, "t")}=${hex(8)}`],
    ["Stripe key", `sk_live_${r(24, "s")}`],
    ["Google API key", `AIza${r(35, "z")}`],
    [
      "Proxmox API token",
      `PVEAPIToken=root@pam!factory=${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`,
    ],
    ["JWT", `Authorization: Bearer eyJ${r(12, "h")}.eyJ${r(12, "p")}.${r(20, "s")}`],
    ["token header", `Authorization: token ${hex(40)}`],
    ["token header", `bearer ${hex(64)}`],
    ["credential assignment", `FORGEJO_TOKEN=${hex(40)}`],
    ["credential assignment", `forge_token: "${hex(40)}"`],
    ["credentials in URL", `${["https://user", hex(40)].join(":")}@git.example.test/repo.git`],
  ];
  const wrong = planted.filter(([name, text]) => !scanLine(text).includes(name));
  const cleanText = [
    "const tokenCount = 40; // sk- prefix docs",
    "sk-refactor-the-whole-dispatcher-queue-now",
    "see https://git.example.test/user/repo.git",
  ];
  const noisy = cleanText.filter((t) => scanLine(t).length > 0);
  // An added line that itself starts with "++ " shows as "+++ ..." in the
  // patch; it is content, not a file header, because it follows the "@@".
  const patch = [
    "commit 1234567890abcdef",
    "diff --git a/config.env b/config.env",
    "--- /dev/null",
    "+++ b/config.env",
    "@@ -0,0 +1,3 @@",
    "+NAME=x",
    `+FORGEJO_TOKEN=${hex(40)}`,
    `+++ API_TOKEN=${hex(40)}`,
    "commit fedcba0987654321",
    "diff --git a/config.env b/config.env",
    "--- a/config.env",
    "+++ b/config.env",
    "@@ -2,2 +1,0 @@",
    `-FORGEJO_TOKEN=${hex(40)}`,
  ].join("\n");
  const ph = scanPatch(patch);
  const patchOk =
    ph.length === 2 &&
    ph.every((h) => h.path === "1234567890:config.env") &&
    ph[0]?.line === 2 &&
    ph[1]?.line === 3;
  if (wrong.length > 0 || noisy.length > 0 || !patchOk) {
    console.error("check-secrets selftest FAILED:", {
      missed: wrong.map(([n, t]) => `${n} (${t.length} chars)`),
      falsePositives: noisy,
      patch: ph,
    });
    return 1;
  }
  console.log(`check-secrets selftest ok (${planted.length} planted, ${cleanText.length} clean)`);
  return 0;
}

const FAIL = "refusing to report a pass";

// The commits a push sends, from what git hands its pre-push hook: one line
// per ref, `<local ref> <local sha> <remote ref> <remote sha>`. What the
// remote already has is asked of the remote itself, never read from local
// tracking refs, which go stale when a remote is replaced or emptied. The
// range is every commit a pushed sha reaches that no remote ref reaches.
async function pushRange(remote: string, refs: string): Promise<string[] | string> {
  const sent = refs
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[1] ?? "")
    .filter((sha) => sha !== "" && !/^0+$/.test(sha));
  if (sent.length === 0) return [];
  const ls = await $`git ls-remote ${remote}`
    .env({ ...process.env, GIT_TERMINAL_PROMPT: "0" })
    .quiet()
    .nothrow();
  if (ls.exitCode !== 0) {
    const why = ls.stderr.toString().trim().split("\n")[0] ?? "";
    return `git ls-remote ${remote} failed (exit ${ls.exitCode}): ${why}`;
  }
  const theirs = [
    ...new Set(
      ls
        .text()
        .split("\n")
        .map((l) => l.split("\t")[0] ?? ""),
    ),
  ].filter((s) => s !== "");
  // Only what is here can be left out; a remote commit we never fetched just
  // means more is read, never less.
  const known = Bun.spawnSync(["git", "cat-file", "--batch-check=%(objectname)"], {
    stdin: new TextEncoder().encode(theirs.map((s) => `${s}^{commit}`).join("\n")),
  });
  if (known.exitCode !== 0) return "git cat-file --batch-check failed";
  const have = known.stdout
    .toString()
    .split("\n")
    .filter((l) => /^[0-9a-f]+$/.test(l));
  return have.length > 0 ? [...sent, "--not", ...have] : sent;
}

async function history(): Promise<number> {
  const remote = process.env.AF_PUSH_REMOTE ?? "";
  let range: string[];
  let since: string;
  if (remote !== "") {
    const r = await pushRange(remote, process.env.AF_PUSH_REFS ?? "");
    if (typeof r === "string") {
      console.error(`check-secrets --history: ${r}; ${FAIL}`);
      return 1;
    }
    if (r.length === 0) {
      console.log(`check-secrets --history: this push to ${remote} sends no commits`);
      return 0;
    }
    range = r;
    since = `that this push sends to ${remote}`;
  } else {
    // CI, which fetches origin/main fresh, and a run by hand (where a stale
    // origin/main can hide commits; the hook's push mode above cannot).
    const hasMain = await $`git rev-parse --verify -q origin/main`.quiet().nothrow();
    if (hasMain.exitCode !== 0) {
      console.error(
        `check-secrets --history: origin/main is not available (CI checkout needs fetch-depth: 0); ${FAIL}`,
      );
      return 1;
    }
    const mb = await $`git merge-base origin/main HEAD`.quiet().nothrow();
    if (mb.exitCode !== 0) {
      console.error(
        `check-secrets --history: no merge base with origin/main (shallow clone? use fetch-depth: 0 or git fetch --unshallow); ${FAIL}`,
      );
      return 1;
    }
    range = [`${mb.text().trim()}..HEAD`];
    since = "since main";
  }
  const count = Number((await $`git rev-list --count ${range}`.text()).trim());
  const patch =
    await $`git log -p -U0 --root --text --no-textconv --no-color --no-ext-diff --diff-merges=remerge --format=commit%x20%H ${range}`.text();
  const hits = scanPatch(patch);
  for (const h of hits)
    console.error(`possible secret in history (${h.name}): ${h.path}:${h.line}`);
  if (hits.length > 0) return 1;
  console.log(`check-secrets --history: 0 found in ${count} commits ${since}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  if (argv.includes("--history")) return await history();
  const { files, binary } = await trackedTextFiles();
  if (files.length === 0) {
    console.error("check-secrets: no tracked text files found; refusing to report a pass");
    return 1;
  }
  const hits = scan(files);
  for (const h of hits) console.error(`possible secret (${h.name}): ${h.path}:${h.line}`);
  if (hits.length > 0) return 1;
  console.log(
    `check-secrets: 0 found in ${files.length} tracked text files (${binary} skipped as binary)`,
  );
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
