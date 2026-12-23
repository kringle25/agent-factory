import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILD_TAG,
  BUILT_TAG_PREFIX,
  type BuildParams,
  baseScript,
  builtAt,
  bunChecksum,
  freeVmid,
  LIVE_MEMORY,
  leftoverBuilds,
  liveMemoryProblems,
  manifestProblems,
  nodeTemplates,
  PLAYWRIGHT_VERSIONS_FILE,
  parseArgs,
  parseManifest,
  parseTargetConfig,
  parseTemplateConfig,
  provisionScript,
  readImages,
  readPin,
  staleTemplates,
  TEMPLATE_TAG,
} from "../proxmox/template-plan";

const ROOT = new URL("../../../../", import.meta.url);
const yaml = async (p: string) =>
  Bun.YAML.parse(await Bun.file(new URL(p, ROOT)).text()) as Record<string, unknown>;
const repoTemplate = async () =>
  parseTemplateConfig(
    ((await yaml("config/factory.yaml")).workers as { template: unknown }).template,
  );
const repoTarget = async () =>
  parseTargetConfig("example", await yaml("config/targets/example.yaml"));

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SHA = "a".repeat(64);

async function params(): Promise<BuildParams> {
  const cfg = await repoTemplate();
  return {
    node: "pve1",
    baseImage: cfg.image.name,
    target: await repoTarget(),
    commit: COMMIT,
    pins: {
      bun: "1.4.5",
      bunSha256: SHA,
      playwright: "1.65.0",
      images: ["postgres:18-alpine", "axllent/mailpit:v1.34"],
    },
    tools: cfg.tools,
  };
}

function rawTemplate() {
  return {
    image: {
      url: "https://cloud.example/x/debian-13-genericcloud-amd64-1.qcow2",
      sha512: "b".repeat(128),
    },
    vmid_range: { start: 9100, end: 9199 },
    api_hosts: ["node-a.example", "node-b.example"],
    import: { storage: "local", dir: "/var/lib/vz/import" },
    lock_file: "/var/lib/agent-factory/template-build.lock",
    rebuild_file: "/var/lib/agent-factory/template-rebuild.wanted",
    build: { cores: 4, memory_mb: 8192, disk_gb: 48 },
    target: "example",
    tools: {
      claude_code: "2.1.346",
      codex: "0.130.0",
      opencode: "1.19.6",
      graphify: "0.9.96",
      oxc_parser: "0.162.0",
      interceptor: { repo: "https://example.com/interceptor", commit: "c".repeat(40) },
      uv: { version: "0.13.14", sha256: SHA },
    },
  };
}

describe("config", () => {
  test("the repo's template and target config parse", async () => {
    const cfg = await repoTemplate();
    expect(cfg.image.file).toMatch(/^debian-13-genericcloud-amd64-.*\.qcow2$/);
    expect(cfg.image.name).toBe(`agent-factory-base-${cfg.image.file}`);
    expect(cfg.vmidRange.start).toBeLessThanOrEqual(cfg.vmidRange.end);
    const target = await repoTarget();
    expect(target.forgeRepo).toBe("acme/app");
  });

  test("each bad field is named", () => {
    const bad = (mut: (r: ReturnType<typeof rawTemplate>) => void, msg: RegExp) => {
      const r = rawTemplate();
      mut(r);
      expect(() => parseTemplateConfig(r)).toThrow(msg);
    };
    bad((r) => (r.image.url = "http://x/y.qcow2"), /workers\.template\.image\.url/);
    bad((r) => (r.image.sha512 = "abc"), /image\.sha512/);
    bad(
      (r) => Object.assign(r.vmid_range, { start: 9200, end: 9100 }),
      /vmid_range: start is after end/,
    );
    bad((r) => (r.build.memory_mb = 10), /build\.memory_mb/);
    bad((r) => (r.tools.codex = "1.0; rm -rf /"), /tools\.codex/);
    bad((r) => (r.tools.uv.sha256 = "z"), /tools\.uv\.sha256/);
    bad((r) => (r.tools.interceptor.commit = "main"), /tools\.interceptor\.commit/);
    bad((r) => (r.tools.interceptor.repo = "http://x/y; rm -rf /"), /tools\.interceptor\.repo/);
    bad((r) => Object.assign(r, { tools: undefined }), /tools: missing/);
    bad((r) => (r.api_hosts = []), /api_hosts: must be a non-empty list/);
    bad((r) => (r.api_hosts = ["bad host"]), /api_hosts\[0\]/);
    bad((r) => (r.import.dir = "relative/dir"), /import\.dir/);
    bad((r) => (r.import.storage = "a b"), /import\.storage/);
    bad((r) => (r.lock_file = "lock"), /lock_file/);
    bad((r) => (r.rebuild_file = "wanted"), /rebuild_file/);
    expect(() => parseTemplateConfig(undefined)).toThrow(/workers\.template: missing/);
  });

  test("a target pin source needs one capture group and a path inside the repo", () => {
    const t = (bun: unknown) =>
      parseTargetConfig("x", {
        forge_repo: "o/r",
        clone_url: "https://forge.example/o/r.git",
        protected_branch: "main",
        toolchain: {
          bun,
          playwright: { file: "a", pattern: "(x)" },
          images: { file: "b", pattern: "(y)" },
        },
      });
    expect(t({ file: ".tool-versions", pattern: "^bun (\\S+)$" }).toolchain.bun.file).toBe(
      ".tool-versions",
    );
    expect(() => t({ file: "a", pattern: "no group" })).toThrow(/exactly one capture group/);
    expect(() => t({ file: "a", pattern: "(a)(b)" })).toThrow(/exactly one capture group/);
    expect(() => t({ file: "a", pattern: "(" })).toThrow(/toolchain\.bun\.pattern/);
    expect(() => t({ file: "../etc/passwd", pattern: "(x)" })).toThrow(/inside the repo/);
    const withPast = (past_bun: unknown) =>
      parseTargetConfig("x", {
        forge_repo: "o/r",
        clone_url: "https://forge.example/o/r.git",
        protected_branch: "main",
        toolchain: {
          bun: { file: ".tool-versions", pattern: "^bun (\\S+)$" },
          playwright: { file: "a", pattern: "(x)" },
          images: { file: "b", pattern: "(y)" },
          past_bun,
        },
      }).toolchain.pastBun;
    expect(withPast(undefined)).toEqual([]);
    expect(
      parseTargetConfig("x", {
        forge_repo: "o/r",
        clone_url: "https://forge.example/o/r.git",
        protected_branch: "main",
        toolchain: {
          bun: { file: ".tool-versions", pattern: "^bun (\\S+)$" },
          playwright: { file: "a", pattern: "(x)" },
          images: { file: "b", pattern: "(y)" },
          past_playwright: ["1.62.1", "1.62.1"],
        },
      }).toolchain.pastPlaywright,
    ).toEqual(["1.62.1"]);
    // A key misspelled would read as an empty list, and a template build green without it.
    expect(() =>
      parseTargetConfig("x", {
        forge_repo: "o/r",
        clone_url: "https://forge.example/o/r.git",
        protected_branch: "main",
        toolchain: {
          bun: { file: ".tool-versions", pattern: "^bun (\\S+)$" },
          playwright: { file: "a", pattern: "(x)" },
          images: { file: "b", pattern: "(y)" },
          past_playwrights: ["1.62.1"],
        },
      }),
    ).toThrow(/toolchain\.past_playwrights is no toolchain key/);
    expect(withPast(["1.4.0", "1.4.0", "1.4.2"])).toEqual(["1.4.0", "1.4.2"]);
    expect(() => withPast("1.4.0")).toThrow(/past_bun must be a list of plain versions/);
    expect(() => withPast(["1.4 0"])).toThrow(/past_bun must be a list of plain versions/);
    expect(() =>
      parseTargetConfig("x", {
        forge_repo: "o/r",
        clone_url: "https://user:pw@forge/o/r.git",
        protected_branch: "m",
        toolchain: {},
      }),
    ).toThrow(/clone_url/);
  });
});

describe("pins from the target", () => {
  test("the repo's pin sources read the target's real files", async () => {
    // Captured from the target at the commit the first template was built from.
    const t = (await repoTarget()).toolchain;
    expect(readPin("nodejs 22\nbun 1.4.5\n", t.bun, "bun")).toBe("1.4.5");
    expect(
      readPin(
        '{ "dependencies": {\n    "playwright": "1.65.0",\n  } }',
        t.playwright,
        "playwright",
      ),
    ).toBe("1.65.0");
    const compose =
      "services:\n  postgres:\n    image: postgres:18-alpine\n  redis:\n    image: redis:8-alpine\n  again:\n    image: postgres:18-alpine\n";
    expect(readImages(compose, t.images)).toEqual(["postgres:18-alpine", "redis:8-alpine"]);
  });

  test("no match, conflicting matches, and unsafe values are errors", async () => {
    const t = (await repoTarget()).toolchain;
    expect(() => readPin("nodejs 22\n", t.bun, "bun")).toThrow(/no match/);
    expect(() => readPin("bun 1.4.5\nbun 1.4.6\n", t.bun, "bun")).toThrow(
      /conflicting values 1.4.5, 1.4.6/,
    );
    expect(readPin("bun 1.4.5\nbun 1.4.5\n", t.bun, "bun")).toBe("1.4.5");
    expect(() => readPin("bun $(id)\n", t.bun, "bun")).toThrow(/not a plain version/);
    expect(() => readImages("x: 1\n", t.images)).toThrow(/no match/);
    expect(() => readImages("    image: a;b\n", t.images)).toThrow(/not a tagged image reference/);
  });

  test("a comment after an image does not hide it, and a form it cannot read is refused", async () => {
    const t = (await repoTarget()).toolchain;
    const plain = "    image: postgres:18-alpine\n";
    expect(readImages(`${plain}    image: redis:9-alpine # bumped\n`, t.images)).toEqual([
      "postgres:18-alpine",
      "redis:9-alpine",
    ]);
    expect(readImages(`${plain}    image : redis:9\n`, t.images)).toContain("redis:9");
    for (const odd of [
      'image: "redis:9"',
      "image: redis:9 x",
      "image: $REDIS",
      "image: &r redis:9",
      "image:\n      redis:9",
      "image: # below\n      redis:9",
      "redis: { image: redis:9 }",
    ])
      expect(() => readImages(`${plain}    ${odd}\n`, t.images)).toThrow(/tagged image reference/);
    expect(readImages(`${plain}    # image: redis:9\n`, t.images)).toEqual(["postgres:18-alpine"]);
  });

  test("an image pinned by digest or without a tag is refused: the manifest could never match it", async () => {
    const t = (await repoTarget()).toolchain;
    expect(() => readImages("    image: redis\n", t.images)).toThrow(/tagged image reference/);
    expect(() =>
      readImages("    image: postgres@sha256:" + "a".repeat(64) + "\n", t.images),
    ).toThrow(/tagged image reference/);
    expect(readImages("    image: registry.example:5000/team/app:1.2\n", t.images)).toEqual([
      "registry.example:5000/team/app:1.2",
    ]);
  });

  test("the bun checksum comes from the dispatcher's pin file", async () => {
    const sums = await Bun.file(new URL("infra/dispatcher/bun-sha256.txt", ROOT)).text();
    expect(bunChecksum(sums, "1.4.5")).toMatch(/^[0-9a-f]{64}$/);
    // A Bun release, as reviewed against the release's SHASUMS256.txt.
    expect(bunChecksum(sums, "1.5.0")).toBe(
      "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e",
    );
    expect(() => bunChecksum(sums, "9.9.9")).toThrow(/no pinned sha256 for bun 9\.9\.9/);
  });
});

describe("scripts", () => {
  test("base: verifies the pinned image, keeps an existing base, cleans up on any exit", async () => {
    const cfg = await repoTemplate();
    const s = baseScript(cfg);
    expect(s).toContain(`verify() { echo "${cfg.image.sha512}  $1" | sha512sum -c --strict`);
    // The hash check runs on the reuse path too, not just after a download.
    expect(s.indexOf('verify "$IMG"')).toBeLessThan(s.indexOf('echo "base exists'));
    expect(s.indexOf("mkdir -p '/var/lib/vz/import'")).toBeLessThan(s.indexOf("curl"));
    // A download is verified before it takes the image's name.
    expect(s.indexOf('verify "$IMG.part"')).toBeLessThan(s.indexOf('mv "$IMG.part" "$IMG"'));
    // A base from another recipe is rebuilt, and a new one records its recipe.
    expect(s).toContain('[ "$(cat "$BASE.recipe" 2>/dev/null)" = "$RECIPE" ]');
    expect(s.indexOf('echo "$RECIPE" > "$BASE.recipe"')).toBeGreaterThan(
      s.indexOf('mv "$BASE.part" "$BASE"'),
    );
    expect(s).toContain("trap 'set +e; unmount_all; rm -rf \"$WORK\"' EXIT");
    expect(s).toContain("apt-get install -y -q --no-install-recommends qemu-guest-agent");
    // The base lands under its final name only after the chroot is torn down.
    expect(s.lastIndexOf("unmount_all")).toBeLessThan(s.indexOf('mv "$WORK/base.qcow2"'));
  });

  test("base: runs against a fake node: reuse, a corrupt image, and --force", async () => {
    // The real script, with the paths moved to a temp dir and the heavy tools
    // stubbed, so the decisions around the image and the base run for real.
    const dir = `${process.env.TMPDIR ?? "/tmp"}/af-base-${process.pid}-${Date.now()}`;
    const bin = `${dir}/bin`;
    await Bun.$`mkdir -p ${bin} ${dir}/import`.quiet();
    const good = "good image\n";
    const sha = new Bun.CryptoHasher("sha512").update(good).digest("hex");
    const cfg = parseTemplateConfig({
      ...rawTemplate(),
      image: { url: "https://cloud.example/x/img.qcow2", sha512: sha },
      import: { storage: "local", dir: `${dir}/import` },
    });
    // curl writes the good image; everything that needs root stops the run
    // with a marker, so reaching it means "decided to build".
    await Bun.write(
      `${bin}/curl`,
      `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\nprintf 'good image\\n' > "$2"\n`,
    );
    await Bun.write(`${bin}/cp`, "#!/bin/sh\necho WOULD-BUILD; exit 42\n");
    await Bun.$`chmod +x ${bin}/curl ${bin}/cp`.quiet();
    const run = (force: boolean) =>
      Bun.spawnSync(["bash", "-c", baseScript(cfg)], {
        env: { PATH: `${bin}:${process.env.PATH}`, FORCE: force ? "1" : "0" },
      });
    const img = `${dir}/import/img.qcow2`;
    const base = `${dir}/import/${cfg.image.name}`;
    try {
      // Nothing there: downloads, verifies, goes on to build.
      let r = run(false);
      expect(r.stdout.toString()).toContain("WOULD-BUILD");
      expect(await Bun.file(img).text()).toBe(good);
      // A base of this recipe: kept.
      await Bun.write(base, "base");
      await Bun.write(`${base}.recipe`, "1\n");
      r = run(false);
      expect(r.stdout.toString()).toContain("base exists");
      expect(r.exitCode).toBe(0);
      // A base of an older recipe: rebuilt.
      await Bun.write(`${base}.recipe`, "0\n");
      expect(run(false).stdout.toString()).toContain("WOULD-BUILD");
      // A corrupt image: refused without --force, replaced with it.
      await Bun.write(img, "corrupt\n");
      r = run(false);
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("rerun with --force");
      r = run(true);
      expect(r.stdout.toString()).toContain("downloading it again");
      expect(await Bun.file(img).text()).toBe(good);
    } finally {
      await Bun.$`rm -rf ${dir}`.quiet();
    }
  });

  test("base: a download that fails its checksum never takes the image's name", async () => {
    const dir = `${process.env.TMPDIR ?? "/tmp"}/af-base-bad-${process.pid}-${Date.now()}`;
    const bin = `${dir}/bin`;
    await Bun.$`mkdir -p ${bin} ${dir}/import`.quiet();
    const cfg = parseTemplateConfig({
      ...rawTemplate(),
      image: { url: "https://cloud.example/x/img.qcow2", sha512: "c".repeat(128) },
      import: { storage: "local", dir: `${dir}/import` },
    });
    await Bun.write(
      `${bin}/curl`,
      `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\necho tampered > "$2"\n`,
    );
    await Bun.$`chmod +x ${bin}/curl`.quiet();
    try {
      const r = Bun.spawnSync(["bash", "-c", baseScript(cfg)], {
        env: { PATH: `${bin}:${process.env.PATH}` },
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("downloaded image fails its checksum");
      expect(await Bun.file(`${dir}/import/img.qcow2`).exists()).toBe(false);
      expect(await Bun.file(`${dir}/import/img.qcow2.part`).exists()).toBe(false);
    } finally {
      await Bun.$`rm -rf ${dir}`.quiet();
    }
  });

  test("base: the script is valid bash", async () => {
    const p = Bun.spawnSync(["bash", "-n"], {
      stdin: new Blob([baseScript(await repoTemplate())]),
    });
    expect(p.stderr.toString()).toBe("");
    expect(p.exitCode).toBe(0);
  });

  test("provision: pins every tool and verifies every download", async () => {
    const p = await params();
    const s = provisionScript(p);
    for (const want of [
      "'@anthropic-ai/claude-code@2.1.346'",
      "'@openai/codex@0.130.0'",
      "'opencode-ai@1.19.6'",
      "'graphifyy[mcp]==0.9.96'",
      "'oxc-parser@0.162.0'",
      "bun-v1.4.5/bun-linux-x64.zip",
      `echo '${SHA}  /tmp/bun.zip' | sha256sum -c --strict -`,
      `echo '${p.tools.uv.sha256}  /tmp/uv.tgz' | sha256sum -c --strict -`,
      "bunx 'playwright@1.65.0' install --with-deps chromium",
      "docker pull --quiet 'postgres:18-alpine'",
      "docker pull --quiet 'axllent/mailpit:v1.34'",
      "9DC858229FC7DD38854AE2D88D81803C0EBFCD88",
      `git -C '/srv/agent-factory/mirrors/app.git' cat-file -e '${COMMIT}^{commit}'`,
      "bun install --frozen-lockfile",
    ]) {
      expect(s).toContain(want);
    }
  });

  test("provision: each bun of the past is installed beside today's, held to its pinned sha256", async () => {
    const past = "b".repeat(64);
    const s = provisionScript({
      ...(await params()),
      pastBuns: [
        { version: "1.4.0", sha256: past },
        // Today's needs no second copy.
        { version: "1.4.5", sha256: SHA },
      ],
    });
    expect(s).toContain("step bun 1.4.0 of the past");
    expect(s).toContain(`echo '${past}  /tmp/bun-past.zip' | sha256sum -c --strict -`);
    expect(s).toContain(
      "install -D -m 0755 /tmp/bun-past/bun-linux-x64/bun '/opt/bun-past/1.4.0/bun'",
    );
    expect(s).toContain("bun-v1.4.0/bun-linux-x64.zip");
    expect(s).not.toContain("step bun 1.4.5 of the past");
    // After today's, which stays /usr/local/bin/bun.
    expect(s.indexOf("step bun 1.4.0 of the past")).toBeGreaterThan(
      s.indexOf("install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun"),
    );
  });

  test("provision: each playwright of the past gets its browsers beside today's, held to complete", async () => {
    const p = await params();
    const target = {
      ...p.target,
      toolchain: { ...p.target.toolchain, pastPlaywright: ["1.62.1", p.pins.playwright] },
    };
    const s = provisionScript({ ...p, target });
    expect(s).toContain("step playwright 1.62.1 chromium, of the past");
    expect(s).toContain("(cd /tmp && bunx 'playwright@1.62.1' install chromium)");
    // Every version's browsers are held to complete once all are in, today's among them.
    const every = s.slice(s.indexOf("step playwright browsers, every version"));
    expect(s.indexOf("step playwright browsers, every version")).toBeGreaterThan(
      s.indexOf("step playwright 1.62.1 chromium, of the past"),
    );
    expect(every).toContain(`for v in '${p.pins.playwright}' '1.62.1'; do`);
    expect(every).toContain(`[ -n "$DIRS" ] || fail "playwright $v named no browser directories"`);
    expect(every).toContain(
      `[ -e "$d/INSTALLATION_COMPLETE" ] || fail "$d (playwright $v) is not fully installed"`,
    );
    // And listed, for prepare.ts to read (MissingPlaywright).
    expect(every).toContain(
      `printf '%s\\n' '${p.pins.playwright}' '1.62.1' > ${PLAYWRIGHT_VERSIONS_FILE}`,
    );
    // Today's is installed once, as today's.
    expect(s).not.toContain(`step playwright ${p.pins.playwright} chromium, of the past`);
    expect(s.indexOf("step playwright 1.62.1 chromium, of the past")).toBeGreaterThan(
      s.indexOf(`step playwright ${p.pins.playwright} chromium
`),
    );
    const bad = {
      ...p.target,
      toolchain: { ...p.target.toolchain, pastPlaywright: ["1.62; rm -rf /"] },
    };
    expect(() => provisionScript({ ...p, target: bad })).toThrow(/not a plain version/);
  });

  test("provision: an install takes away no other version's browsers, in the build or a worker", async () => {
    const s = provisionScript(await params());
    const gc = "export PLAYWRIGHT_SKIP_BROWSER_GC=1";
    const today = s.indexOf("install --with-deps chromium");
    expect(s.indexOf(gc)).toBeGreaterThan(-1);
    expect(s.indexOf(gc)).toBeLessThan(today);
    const profile = s.slice(s.indexOf("cat > /etc/profile.d/agent-factory.sh"));
    expect(profile.slice(0, profile.indexOf("\nPROFILE"))).toContain(gc);
  });

  test("provision: with no playwright of the past, today's is still listed", async () => {
    const p = await params();
    const target = { ...p.target, toolchain: { ...p.target.toolchain, pastPlaywright: [] } };
    expect(provisionScript({ ...p, target })).toContain(
      `printf '%s\\n' '${p.pins.playwright}' > ${PLAYWRIGHT_VERSIONS_FILE}`,
    );
  });

  test("provision: a bun of the past with a bad version or sha256 is refused", async () => {
    const p = await params();
    expect(() =>
      provisionScript({ ...p, pastBuns: [{ version: "1.4.0; rm -rf /", sha256: SHA }] }),
    ).toThrow(/not a plain version/);
    expect(() => provisionScript({ ...p, pastBuns: [{ version: "1.4.0", sha256: "x" }] })).toThrow(
      /sha256 is not 64 hex digits/,
    );
  });

  test("provision: the forge token is read into a variable, shredded, then given to git's environment", async () => {
    const s = provisionScript(await params());
    expect(s).not.toMatch(/set -x|xtrace/);
    const clone = s.indexOf("git clone --quiet --mirror");
    const read = s.indexOf("FORGE_TOKEN=$(cat /run/af-build/forge-token)");
    const shred = s.indexOf("shred -u /run/af-build/forge-token\n");
    expect(read).toBeGreaterThan(-1);
    // The file is gone before git runs, so a failed clone cannot leave it behind.
    expect(read).toBeLessThan(shred);
    expect(shred).toBeLessThan(clone);
    expect(s.slice(0, clone)).toContain('GIT_CONFIG_VALUE_0="Authorization: token $FORGE_TOKEN"');
    expect(s.indexOf("unset FORGE_TOKEN")).toBeGreaterThan(clone);
    expect(s).not.toMatch(/git config[^\n]*extraHeader/);
  });

  test("provision: the EXIT trap shreds the token and records the exit status on any failure", async () => {
    const s = provisionScript(await params());
    const trap = s.indexOf("trap '");
    expect(trap).toBeGreaterThan(-1);
    // Set before anything that can fail, including the log redirect.
    expect(trap).toBeLessThan(s.indexOf("exec >>"));
    const line = s.slice(trap, s.indexOf("\n", trap));
    expect(line).toContain(
      "for f in /run/af-build/forge-token /run/af-build/packages-token /run/af-build/packages-header;",
    );
    expect(line).toContain('shred -u "$f"');
    expect(line).toContain('echo "$rc" > /run/af-build/status');
    expect(line).toMatch(/ EXIT$/);
  });

  test("provision: the trap really runs: a failing script leaves no token and its exit status", async () => {
    // The script's own trap line, run in a temp dir with a step that fails.
    const s = provisionScript(await params());
    const line = s.slice(s.indexOf("trap '"), s.indexOf("\n", s.indexOf("trap '")));
    const dir = `${process.env.TMPDIR ?? "/tmp"}/af-trap-${process.pid}-${Date.now()}`;
    await Bun.$`mkdir -p ${dir}`.quiet();
    const local = line.replaceAll("/run/af-build", dir);
    const secrets = ["forge-token", "packages-token", "packages-header"];
    for (const f of secrets) await Bun.write(`${dir}/${f}`, "secret");
    try {
      const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${local}\nfalse\n`]);
      expect(r.exitCode).toBe(1);
      for (const f of secrets) expect(await Bun.file(`${dir}/${f}`).exists()).toBe(false);
      expect((await Bun.file(`${dir}/status`).text()).trim()).toBe("1");
    } finally {
      await Bun.$`rm -rf ${dir}`.quiet();
    }
  });

  test("provision: Bun and uv come from the forge first, then GitHub, and are checked either way", async () => {
    const s = provisionScript(await params());
    const forge = "https://git.example.com/api/packages/acme/generic";
    const gh = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip";
    const p = await params();
    expect(s).toContain(
      `fetch_tool '/tmp/bun.zip' '${forge}/bun/1.4.5/bun-linux-x64.zip' '${gh}' '${p.pins.bunSha256}' 'bun'`,
    );
    expect(s).toContain(`fetch_tool '/tmp/uv.tgz' '${forge}/uv/`);
    for (const [file, step] of [
      ["/tmp/bun.zip", "step bun"],
      ["/tmp/uv.tgz", "step uv"],
    ]) {
      const at = s.indexOf(step as string);
      const fetched = s.indexOf(`fetch_tool '${file}'`, at);
      expect(fetched).toBeGreaterThan(at);
      expect(fetched).toBeLessThan(s.indexOf(`${file}' | sha256sum -c --strict -`, at));
    }
    // The token never sits in an argument list: it becomes a header file curl reads,
    // and a hung forge is given up on rather than holding the build.
    expect(s).toContain(
      "curl -fsS --connect-timeout 10 --max-time 300 -H @/run/af-build/packages-header",
    );
    expect(s.indexOf("shred -u /run/af-build/packages-token")).toBeLessThan(
      s.indexOf("step packages"),
    );
    expect(s.indexOf("shred -u /run/af-build/packages-header")).toBeGreaterThan(
      s.indexOf("step uv"),
    );
  });

  test("provision: fetch_tool takes the forge's pinned file, falls back to GitHub otherwise, and records which", async () => {
    const s = provisionScript(await params());
    const start = s.indexOf("fetch_tool() {");
    const fn = s.slice(start, s.indexOf("\n}\n", start) + 2);
    const dir = `${process.env.TMPDIR ?? "/tmp"}/af-fetch-${process.pid}-${Date.now()}`;
    await Bun.$`mkdir -p ${dir}`.quiet();
    await Bun.write(`${dir}/from-github`, "pinned bytes");
    await Bun.write(`${dir}/from-forge`, "pinned bytes");
    await Bun.write(`${dir}/wrong`, "other bytes");
    const pin = new Bun.CryptoHasher("sha256").update("pinned bytes").digest("hex");
    const local = fn.replaceAll("/run/af-build", dir);
    const run = async (header: boolean, forge: string) => {
      const h = header
        ? `printf 'Authorization: token t\\n' > ${dir}/packages-header`
        : `rm -f ${dir}/packages-header`;
      const script = [
        "set -euo pipefail",
        `: > ${dir}/tool-sources`,
        h,
        local,
        `fetch_tool ${dir}/out ${forge} file://${dir}/from-github ${pin} bun`,
      ].join("\n");
      const r = Bun.spawnSync(["bash", "-c", script]);
      return {
        said: r.stdout.toString(),
        source: (await Bun.file(`${dir}/tool-sources`).text()).trim(),
        code: r.exitCode,
      };
    };
    try {
      const forge = await run(true, `file://${dir}/from-forge`);
      expect(forge).toEqual({ said: "", source: "bun forge", code: 0 });
      const missing = await run(true, `file://${dir}/missing`);
      expect(missing.said).toContain("WARN: bun: the forge did not give");
      expect(missing.source).toStartWith("bun github: the forge did not give");
      // A forge file that is not the pinned one is not used: the build would fail on it.
      const wrong = await run(true, `file://${dir}/wrong`);
      expect(wrong.said).toContain("is not the pinned file");
      expect(wrong.source).toStartWith("bun github: the forge's");
      expect(wrong.code).toBe(0);
      const none = await run(false, `file://${dir}/from-forge`);
      expect(none.source).toBe("bun github: no package token was given");
    } finally {
      await Bun.$`rm -rf ${dir}`.quiet();
    }
  });

  test("provision: checks what it installed instead of trusting the exit codes", async () => {
    const s = provisionScript(await params());
    for (const want of [
      '[ "$(id -nG worker)" = worker ] || fail "worker is in other groups',
      "command -v graphify-mcp >/dev/null || fail",
      'install --dry-run chromium | awk \'$1 == "Install" && $2 == "location:" { print $3 }\'',
      '[ -e "$d/INSTALLATION_COMPLETE" ] || fail',
      'import importlib.metadata as m, mcp; print(m.version("mcp"))',
      '--arg kernel "$(ls -1 /lib/modules | sort -V | tail -n 1)"',
      "--arg node_js \"$(node --version | sed 's/^v//')\"",
      '--arg chromium "$CHROMIUM"',
    ]) {
      expect(s).toContain(want);
    }
    expect(s).not.toContain("uname -r");
  });

  test("provision: no account with sudo is left in the template or made on a clone", async () => {
    const s = provisionScript(await params());
    for (const want of [
      "if id debian >/dev/null 2>&1; then userdel -r debian; fi",
      "rm -f /etc/sudoers.d/90-cloud-init-users",
      "cat > /etc/cloud/cloud.cfg.d/99-agent-factory.cfg <<'CLOUD'\nsystem_info:\n  default_user:\n    name: worker\n    lock_passwd: true\n    sudo: false\n",
      '[ -z "$(getent group sudo | cut -d: -f4)" ] || fail',
    ]) {
      expect(s).toContain(want);
    }
    expect(s.indexOf("userdel -r debian")).toBeLessThan(s.indexOf("step seal"));
  });

  test("provision: seals the image so clones get fresh identities", async () => {
    const s = provisionScript(await params());
    const seal = s.indexOf("step seal");
    for (const want of [
      "cloud-init clean --logs --seed",
      "truncate -s 0 /etc/machine-id",
      "/etc/ssh/ssh_host_*",
      "systemctl disable ssh.service ssh.socket",
    ]) {
      expect(s).toContain(want);
    }
    expect(s.indexOf("step manifest")).toBeLessThan(seal);
  });

  test("provision: waits for cloud-init and keeps background apt out of the way", async () => {
    const s = provisionScript(await params());
    const wait = s.indexOf("cloud-init status --wait");
    expect(wait).toBeGreaterThan(-1);
    expect(wait).toBeLessThan(s.indexOf("apt-get update"));
    expect(s).toContain("systemctl disable --now apt-daily.timer apt-daily-upgrade.timer");
    expect(s).toContain(`DPkg::Lock::Timeout "600"`);
  });

  test("provision: the kernel never kills the guest agent, and the manifest says so from systemd", async () => {
    const s = provisionScript(await params());
    const dropIn = s.indexOf("/etc/systemd/system/qemu-guest-agent.service.d/af-oom.conf");
    expect(dropIn).toBeGreaterThan(-1);
    expect(s).toContain(
      "printf '[Service]\\nOOMScoreAdjust=-1000\\nOOMPolicy=continue\\n' > /etc/systemd/system/qemu-guest-agent.service.d/af-oom.conf",
    );
    expect(s).toContain("systemctl show qemu-guest-agent -p OOMPolicy --value");
    expect(s.indexOf("systemctl daemon-reload", dropIn)).toBeGreaterThan(dropIn);
    expect(s).toContain("systemctl show qemu-guest-agent -p OOMScoreAdjust --value");
  });

  test("provision: a worker swaps rather than dies when memory fills, and /tmp is on disk", async () => {
    // A Mac compresses and swaps; a worker with neither killed the agent mid-test (2026-12-20).
    const s = provisionScript(await params());
    expect(s).toContain("fallocate -l 16G /swapfile");
    expect(s).toContain("/swapfile none swap sw 0 0");
    expect(s).toContain("mkswap /swapfile");
    expect(s).toContain("systemctl mask tmp.mount");
    // Off until a clone boots: what the build pages out would stay in the image, tokens too.
    expect(s).not.toContain("swapon /swapfile");
    expect(s).toContain("stat -c %s /swapfile");
    expect(LIVE_MEMORY).toContain("stat -f -c %T /tmp");
    expect(s).toContain("systemctl is-enabled tmp.mount");
  });

  test.each([
    [`${16 * 2 ** 30 - 4096}\next2/ext3\n`, []],
    [`${16 * 2 ** 30 - 4096}\ntmpfs\n`, ["the worker has /tmp in memory (tmpfs)"]],
    [`${16 * 2 ** 30 - 4096}\nramfs\n`, ["the worker has /tmp in memory (ramfs)"]],
    ["0\next2/ext3\n", ["the worker runs with 0 bytes of swap, want 16 GiB"]],
    [
      "\n",
      [
        "the worker runs with no bytes of swap, want 16 GiB",
        "the worker says nothing of what /tmp is on",
      ],
    ],
  ])("a booted worker's own swap and /tmp are checked: %j", (said, problems) => {
    // The kernel keeps the swap file's first page for its header: 16 GiB shows 4 KiB less.
    expect(liveMemoryProblems(said)).toEqual(problems);
  });

  test("provision: a worker has a browser an agent drives, proven before the template is kept", async () => {
    // A worker had no browser, and work waited on a person for a screenshot (2026-12-20).
    const p = await params();
    const s = provisionScript(p);
    const step = s.slice(s.indexOf("step browser"), s.indexOf("step package cache"));
    // No secret of the build is left when a third party's code is built as root.
    expect(step).toContain(
      `[ ! -e "$f" ] || fail "$f is still there before a third party's code is built"`,
    );
    expect(step.indexOf("/run/af-build/forge-token")).toBeLessThan(
      step.indexOf("bun install --frozen-lockfile"),
    );
    expect(step).toContain("apt-get install -y -q --no-install-recommends xvfb xauth");
    expect(step).toContain(`git clone --quiet '${p.tools.interceptor.repo}' /opt/interceptor`);
    expect(step).toContain(`checkout --quiet --detach '${p.tools.interceptor.commit}'`);
    expect(step).toContain("interceptor is not at its pinned commit");
    expect(step).toContain("/etc/opt/chrome_for_testing");
    // The proof: started, a page read by a word only it has, a real picture, all of it gone after.
    expect(step).toContain(`"\${AS_WORKER[@]}" /usr/local/bin/af-browser start`);
    expect(step).toContain(
      'grep -q "$MARK" <<< "$READ" || fail "interceptor did not read the page it opened',
    );
    expect(step).toContain('[ "$(stat -c %s "$FILE")" -gt 2000 ] || fail');
    expect(step).toContain("grep -qE '^(ffd8ff|89504e)' || fail");
    expect(step).toContain(`"\${AS_WORKER[@]}" /usr/local/bin/af-browser stop`);
    expect(step).toContain('[ "$LEFT" = 1 ] || fail "worker processes outlive the browser proof');
    // The picture is of the tab that opened the page, and an early end of its server is told.
    expect(step).toContain(
      '[ -n "$OPENED" ] && [ "$OPENED" = "$TOOK" ] || fail "the picture is of tab',
    );
    expect(step).toContain(
      'kill "$PAGE" 2> /dev/null || fail "the proof\'s page server ended early',
    );
    expect(step).toContain('grep -oE \'"filePath": *"[^"]+"\' <<< "$SHOT" || true; }');
    expect(step).toContain("xvfb xauth procps");
    // A fresh build has no /etc/agent-factory yet: the directory is made before the file.
    const made = step.indexOf('mkdir -p "$(dirname /etc/agent-factory/browser.env)"');
    expect(made).toBeGreaterThan(-1);
    expect(made).toBeLessThan(step.indexOf("> /etc/agent-factory/browser.env"));
    expect(step).toContain("/tmp/interceptor* /tmp/xvfb-run.*");
    expect(step).toContain("cat > /usr/local/bin/af-browser <<'BROWSER'\n#!/bin/bash");
    expect(s).toContain('--arg interceptor "$(git -C /opt/interceptor rev-parse HEAD)"');
  });

  test("af-browser is valid bash, starts once, waits on its own group and says why it failed", async () => {
    const s = provisionScript(await params());
    const script = s.slice(s.indexOf("<<'BROWSER'\n") + 12, s.indexOf("\nBROWSER\n"));
    const file = join(mkdtempSync(join(tmpdir(), "af-browser-")), "af-browser");
    writeFileSync(file, script);
    const parsed = Bun.spawnSync(["bash", "-n", file]);
    expect(parsed.stderr.toString()).toBe("");
    expect(parsed.exitCode).toBe(0);
    expect(script).toContain("if alive && answers; then exit 0; fi");
    expect(script).toContain('answers() { [ "$(listed)" -ge 1 ] && interceptor tabs');
    expect(script).toContain('echo $! > "$GROUP"');
    expect(script).toContain('kill -TERM -- -"$g"');
    expect(script).toContain("outlived its stop");
    // Only its own live members: a stale or reused group number is not killed, nor a zombie waited on.
    expect(script).toContain('$1 !~ /^Z/ && ($2 == "xvfb-run" || $2 == "Xvfb" || $2 ~ /^chrome/)');
    expect(script).toContain('alive() { [ -s "$GROUP" ] && [ -n "$(mine "$(cat "$GROUP")")" ]; }');
    expect(script).toContain('[ "$rc" -le 1 ] || { echo "af-browser: pgrep failed');
    // A start that fails takes down what it started.
    expect(script.match(/stop \|\| true\n\s+exit 1/g)?.length).toBe(2);
    // The daemon the CLI starts by itself, by its process name: no pattern an agent's shell matches.
    expect(script).toContain('pkill -u "$(id -u)" -x interceptor-dae 2> /dev/null || true');
    expect(script).not.toContain('pkill -u "$(id -u)" -f');
    expect(script).toContain("the browser ended at once");
    expect(script).toContain("did not answer through interceptor in 60 seconds");
  });

  test("provision: installs node, which the codex launcher runs on", async () => {
    const s = provisionScript(await params());
    expect(s).toMatch(/apt-get install [^\n]* nodejs\n/);
    expect(s.indexOf(" nodejs\n")).toBeLessThan(s.indexOf("step agent CLIs"));
  });

  test("provision: the script is valid bash", async () => {
    const p = Bun.spawnSync(["bash", "-n"], { stdin: new Blob([provisionScript(await params())]) });
    expect(p.stderr.toString()).toBe("");
    expect(p.exitCode).toBe(0);
  });

  test("provision: refuses values that could break out of the script", async () => {
    const p = await params();
    expect(() => provisionScript({ ...p, commit: "main" })).toThrow(/not a full commit id/);
    expect(() => provisionScript({ ...p, pins: { ...p.pins, bun: "1.4.5'; id; '" } })).toThrow(
      /bun pin/,
    );
    expect(() => provisionScript({ ...p, pins: { ...p.pins, bunSha256: "x" } })).toThrow(
      /bun sha256/,
    );
    expect(() => provisionScript({ ...p, pins: { ...p.pins, images: ["a b"] } })).toThrow(
      /image reference/,
    );
  });
});

describe("manifest", () => {
  async function good(p: BuildParams) {
    return {
      schema: 1,
      node: p.node,
      base_image: p.baseImage,
      os: {
        debian: "13.3",
        kernel: "6.12.57+deb13-cloud-amd64",
        guest_agent_oom: "-1000",
        guest_agent_oom_policy: "continue",
        swap_bytes: String(16 * 2 ** 30),
        tmp_mount: "masked",
      },
      tools: {
        bun: "1.4.5",
        node: "20.19.2",
        git: "2.47.3",
        choom: "2.41.5",
        docker: "29.1.0",
        compose: "2.40.0",
        "claude-code": p.tools.claudeCode,
        codex: p.tools.codex,
        opencode: p.tools.opencode,
        uv: p.tools.uv.version,
        graphify: p.tools.graphify,
        "graphify-mcp": "1.21.0",
        "oxc-parser": p.tools.oxcParser,
        interceptor: p.tools.interceptor.commit,
        playwright: "1.65.0",
        chromium: "chromium-1254",
      },
      target: {
        repo: p.target.forgeRepo,
        commit: p.commit,
        mirror: "/srv/agent-factory/mirrors/app.git",
        playwright_pin: "1.65.0",
      },
      images: ["postgres:18-alpine", "axllent/mailpit:v1.34"],
    };
  }

  test("a manifest that matches the pins has no problems", async () => {
    const p = await params();
    expect(manifestProblems(parseManifest(JSON.stringify(await good(p))), p)).toEqual([]);
  });

  test("a silently failed install, a wrong pin or a missing image is reported", async () => {
    const p = await params();
    const m = await good(p);
    m.tools.codex = "";
    m.tools.bun = "1.4.4";
    m.tools.chromium = "";
    m.tools.node = "";
    m.tools["graphify-mcp"] = "";
    m.os = {
      ...{ debian: "", kernel: "", guest_agent_oom: "", guest_agent_oom_policy: "" },
      ...{ swap_bytes: "1024", tmp_mount: "static" },
    };
    m.base_image = "other.qcow2";
    m.images = ["postgres:18-alpine"];
    m.target.commit = "f".repeat(40);
    m.target.repo = "o/other";
    m.target.playwright_pin = "1.64.0";
    expect(manifestProblems(parseManifest(JSON.stringify(m)), p)).toEqual([
      "target repo is o/other, want acme/app",
      'bun is "1.4.4", want 1.4.5',
      'playwright is "1.64.0", want 1.65.0',
      'codex is "", want 0.130.0',
      "node is missing",
      "graphify-mcp is missing",
      "chromium is missing",
      'the guest agent may be killed when the worker runs out of memory (its OOMScoreAdjust is "", want -1000)',
      'the guest agent stops when a command it runs is killed for memory (its OOMPolicy is "", want continue)',
      "the template's swap file has 1024 bytes, want 16 GiB: a full memory kills what runs",
      '/tmp is in memory (tmp.mount is "static", want masked)',
      "image axllent/mailpit:v1.34 is not pulled, the template holds none",
      "os.debian is missing",
      "os.kernel is missing",
      `base image is other.qcow2, want ${p.baseImage}`,
      `target commit is ${"f".repeat(40)}, want ${COMMIT}`,
    ]);
  });

  test("an unknown shape is refused, naming the file and showing its start", () => {
    expect(() => parseManifest("")).toThrow(
      /manifest \/etc\/agent-factory\/manifest\.json is not JSON/,
    );
    expect(() => parseManifest("{trunc")).toThrow(/it starts: "\{trunc"/);
    expect(() => parseManifest("null")).toThrow(/is not an object/);
    expect(() => parseManifest("[]")).toThrow(/is not an object/);
    expect(() => parseManifest('{"schema":2}')).toThrow(/has schema 2/);
    expect(() => parseManifest('{"schema":1}')).toThrow(/has no tools/);
    expect(() => parseManifest('{"schema":1,"tools":{"bun":1}}')).toThrow(
      /non-string value for tool bun/,
    );
    expect(() => parseManifest('{"schema":1,"tools":{}}')).toThrow(/has no os/);
    expect(() => parseManifest('{"schema":1,"tools":{},"os":{}}')).toThrow(/has no target/);
    expect(() => parseManifest('{"schema":1,"tools":{},"os":{},"target":{"commit":"x"}}')).toThrow(
      /has no playwright_pin/,
    );
    expect(() =>
      parseManifest(
        '{"schema":1,"tools":{},"os":{},"target":{"commit":"x","playwright_pin":"1"},"images":[1]}',
      ),
    ).toThrow(/has no image list/);
  });
});

describe("VMs", () => {
  test("the first free VMID in the range", async () => {
    const used = new Set([9100, 9101]);
    expect(await freeVmid({ start: 9100, end: 9105 }, async (id) => used.has(id), new Set())).toBe(
      9102,
    );
    await expect(
      freeVmid({ start: 9100, end: 9101 }, async (id) => used.has(id), new Set()),
    ).rejects.toThrow(/no free VMID in 9100-9101/);
  });

  test("a taken id, or one whose probe fails, is not kept claimed", async () => {
    const claimed = new Set<number>();
    expect(await freeVmid({ start: 1, end: 3 }, async (id) => id < 3, claimed)).toBe(3);
    expect([...claimed]).toEqual([3]);
    const down = async () => {
      throw new Error("nextid down");
    };
    await expect(freeVmid({ start: 1, end: 3 }, down, claimed)).rejects.toThrow("nextid down");
    expect([...claimed]).toEqual([3]);
  });

  test("parallel callers sharing a claim set never get the same VMID", async () => {
    // The probe answers "free" for everything and yields, as nextid does
    // while another build has picked an id but not yet created it.
    const probe = async () => {
      await Bun.sleep(1);
      return false;
    };
    const claimed = new Set<number>();
    const ids = await Promise.all(
      [1, 2, 3].map(() => freeVmid({ start: 9100, end: 9105 }, probe, claimed)),
    );
    expect(new Set(ids).size).toBe(3);
    expect(ids.sort()).toEqual([9100, 9101, 9102]);
  });

  const P = "agent-factory";
  const built = (t: number) => `${TEMPLATE_TAG};${BUILT_TAG_PREFIX}${t}`;

  test("older templates: all but the new one and the newest older one, in this pool on this node", () => {
    const vms = [
      { vmid: 9100, node: "pve1", pool: P, template: 1, tags: TEMPLATE_TAG }, // untagged time: oldest
      { vmid: 9101, node: "pve1", pool: P, template: 1, tags: built(100) },
      { vmid: 9107, node: "pve1", pool: P, template: 1, tags: built(300) }, // the rollback
      { vmid: 9102, node: "pve2", pool: P, template: 1, tags: built(50) },
      { vmid: 9103, node: "pve1", pool: P, template: 1, tags: "something-else" },
      { vmid: 9108, node: "pve1", pool: "other", template: 1, tags: built(10) },
      { vmid: 9106, node: "pve1", pool: P, template: 1, tags: built(400) }, // the new one
    ];
    expect(staleTemplates(vms, "pve1", 9106, P)).toEqual([9100, 9101]);
    expect(nodeTemplates(vms, "pve1", P).map((v) => v.vmid)).toEqual([9106, 9107, 9101, 9100]);
    // With only the new one and one older, nothing goes.
    expect(staleTemplates(vms.slice(5), "pve1", 9106, P)).toEqual([]);
    expect(staleTemplates(vms, "pve2", 9999, P)).toEqual([]);
  });

  test("builtAt reads the finish time and treats a missing or bad one as oldest", () => {
    expect(builtAt({ vmid: 1, tags: built(1797048748) })).toBe(1797048748);
    expect(builtAt({ vmid: 1, tags: TEMPLATE_TAG })).toBe(0);
    expect(builtAt({ vmid: 1, tags: `${BUILT_TAG_PREFIX}x` })).toBe(0);
    expect(builtAt({ vmid: 1 })).toBe(0);
  });

  test("leftover builds include a build that became a template and a template tag that never did, never a clone", () => {
    const vms = [
      { vmid: 9104, node: "pve1", pool: P, tags: BUILD_TAG },
      { vmid: 9109, node: "pve1", pool: P, template: 1, tags: BUILD_TAG }, // converted, never retagged
      { vmid: 9105, node: "pve1", pool: P, name: "af-template-pve1-1", tags: TEMPLATE_TAG }, // tagged, never converted
      {
        vmid: 9112,
        node: "pve1",
        pool: P,
        name: "af-run-r1",
        tags: `${TEMPLATE_TAG};${built(1)}`,
      }, // a fresh clone, not yet re-tagged
      { vmid: 9106, node: "pve1", pool: P, template: 1, tags: built(1) }, // a real template
      { vmid: 9110, node: "pve1", pool: "other", tags: BUILD_TAG },
      { vmid: 9111, node: "pve2", pool: P, tags: BUILD_TAG },
    ];
    expect(leftoverBuilds(vms, "pve1", P)).toEqual([9104, 9105, 9109]);
    expect(leftoverBuilds(vms, "pve2", P)).toEqual([9111]);
  });
});

describe("CLI arguments", () => {
  const all = ["node-a", "node-b"];
  test("no nodes means every node; named nodes and known flags pass", () => {
    expect(parseArgs(all, [], ["--force"])).toEqual({ nodes: all, flags: new Set() });
    expect(parseArgs(all, ["node-b", "--force"], ["--force"])).toEqual({
      nodes: ["node-b"],
      flags: new Set(["--force"]),
    });
  });

  test("a mistyped flag or an unknown node is refused, never ignored", () => {
    expect(() => parseArgs(all, ["--keep-faild"], ["--keep-failed"])).toThrow(
      "unknown flag --keep-faild (allowed: --keep-failed)",
    );
    expect(() => parseArgs(all, ["-f"], [])).toThrow("unknown flag -f (allowed: none)");
    expect(() => parseArgs(all, ["node-c"], [])).toThrow(
      "node-c is not a worker node (node-a, node-b)",
    );
  });
});
