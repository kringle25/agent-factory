import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mirrorBase,
  mirrorFiles,
  mirrorProblems,
  sourceProblems,
  stockMirror,
  type ToolFile,
  writeMirrorStatus,
} from "../proxmox/tool-mirror";

const BASE = "https://forge.example/api/packages/Org/generic";
const bytes = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const file = (content: string, name = "bun"): ToolFile => ({
  name,
  version: "1.4.5",
  file: `${name}.zip`,
  sha256: sha(content),
  github: `https://github.example/${name}.zip`,
});
const at = (f: ToolFile) => `${BASE}/${f.name}/1.4.5/${f.file}`;

interface Opts {
  /** What the forge answers a PUT with; it stores the body only on 201. */
  putStatus?: number;
  /** Every forge request answers this. */
  down?: number;
  /** What GitHub answers; 200 serves `github`. */
  githubStatus?: number;
  /** The forge reads back other bytes than were stored. */
  corrupt?: boolean;
}

/** A forge holding `held` (url to content) and a GitHub serving `github`; records each call. */
function servers(held: Map<string, string>, github: Record<string, string>, opts: Opts = {}) {
  const calls: string[] = [];
  const get = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.startsWith("https://github.example")) {
      if (opts.githubStatus) return new Response("", { status: opts.githubStatus });
      return new Response(bytes(github[url] ?? ""));
    }
    if (opts.down) return new Response("", { status: opts.down });
    expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe("token T");
    if (method === "PUT") {
      const status = opts.putStatus ?? 201;
      if (status === 201) held.set(url, new TextDecoder().decode(init?.body as ArrayBuffer));
      return new Response("", { status });
    }
    const c = held.get(url);
    if (c === undefined) return new Response("", { status: 404 });
    return new Response(bytes(opts.corrupt ? `${c}!` : c));
  }) as typeof fetch;
  return { get, calls };
}
const gh = (...fs: [ToolFile, string][]) => Object.fromEntries(fs.map(([f, c]) => [f.github, c]));

describe("tool mirror", () => {
  test("its address is the forge's generic registry of the target's owner", () => {
    const target = { cloneUrl: "https://git.example/Org/Repo.git", forgeRepo: "Org/Repo" };
    expect(mirrorBase({ target } as never)).toBe("https://git.example/api/packages/Org/generic");
  });

  test("a target on GitHub has none: its tools come from their releases, untold", () => {
    const target = { cloneUrl: "https://github.com/acme/shop.git", forgeRepo: "acme/shop" };
    expect(mirrorBase({ target } as never)).toBeNull();
    // Without a token nothing is told; the build's line for each tool is "<name> github".
    expect(sourceProblems("n1", ["bun github", "uv github"], false, ["bun", "uv"])).toEqual([]);
  });

  test("setup.sh reads Bun from the same place the template build does", async () => {
    const root = new URL("../../../../", import.meta.url);
    // The target the factory works on, as factory.yaml names it: after `af setup`, the operator's.
    const factory = Bun.YAML.parse(await Bun.file(new URL("config/factory.yaml", root)).text()) as {
      dispatcher: { loop: { target: string } };
    };
    const name = factory.dispatcher.loop.target;
    const yaml = Bun.YAML.parse(
      await Bun.file(new URL(`config/targets/${name}.yaml`, root)).text(),
    ) as { forge_repo: string; clone_url: string };
    const target = { cloneUrl: yaml.clone_url, forgeRepo: yaml.forge_repo };
    const setup = await Bun.file(new URL("infra/dispatcher/setup.sh", root)).text();
    const line = `MIRROR="${mirrorBase({ target } as never) ?? ""}"`;
    if (!setup.includes(line))
      throw new Error(
        `infra/dispatcher/setup.sh fetches Bun from where config/targets/${name}.yaml's forge does not keep it: make its MIRROR line ${line}`,
      );
  });

  test("a file the forge holds with its pinned hash is left alone", async () => {
    const f = file("zip");
    const s = servers(new Map([[at(f), "zip"]]), gh([f, "zip"]));
    expect(await stockMirror(BASE, "T", [f], s.get)).toEqual({
      said: ["bun 1.4.5: on the forge"],
      problems: [],
    });
    expect(s.calls).toEqual([`GET ${at(f)}`]);
  });

  test("a file the forge lacks is taken from GitHub, checked, stored and read back", async () => {
    const held = new Map<string, string>();
    const f = file("zip");
    const s = servers(held, gh([f, "zip"]));
    expect((await stockMirror(BASE, "T", [f], s.get)).said).toEqual([
      "bun 1.4.5: put on the forge",
    ]);
    expect(held.get(at(f))).toBe("zip");
    expect(s.calls.map((c) => c.split(" ")[0])).toEqual(["GET", "GET", "PUT", "GET"]);
  });

  test("a GitHub file whose hash is not the pin is never stored", async () => {
    const held = new Map<string, string>();
    const f = file("zip");
    const r = await stockMirror(BASE, "T", [f], servers(held, gh([f, "tampered"])).get);
    expect(r.problems.join()).toContain("not the pinned");
    expect(held.size).toBe(0);
  });

  test("a forge copy whose hash is not the pin is a problem that says how to mend it", async () => {
    const f = file("zip");
    const r = await stockMirror(BASE, "T", [f], servers(new Map([[at(f), "other"]]), gh()).get);
    expect(r.problems.join()).toContain("the forge's bun 1.4.5 bun.zip has sha256");
    expect(r.problems.join()).toContain("delete package bun 1.4.5 on the forge");
  });

  test("a refused token is named as the cause", async () => {
    const r = await stockMirror(
      BASE,
      "T",
      [file("zip")],
      servers(new Map(), gh(), { down: 401 }).get,
    );
    expect(r.problems.join()).toContain("refused the package token (401)");
    expect(r.problems.join()).toContain("forge-packages.token");
  });

  test("a forge that answers neither the file nor 404 is a problem", async () => {
    const r = await stockMirror(
      BASE,
      "T",
      [file("zip")],
      servers(new Map(), gh(), { down: 502 }).get,
    );
    expect(r.problems.join()).toContain("the forge answered 502");
  });

  test("a GitHub that does not give the file is a problem", async () => {
    const f = file("zip");
    const s = servers(new Map(), gh([f, "zip"]), { githubStatus: 503 });
    expect((await stockMirror(BASE, "T", [f], s.get)).problems.join()).toContain(
      "GitHub answered 503",
    );
  });

  test("a refused store is a problem", async () => {
    const f = file("zip");
    const r = await stockMirror(
      BASE,
      "T",
      [f],
      servers(new Map(), gh([f, "zip"]), { putStatus: 403 }).get,
    );
    expect(r.problems.join()).toContain("storing it: the forge refused the package token (403)");
  });

  test("a store the forge already has (409) counts once it reads back right", async () => {
    const f = file("zip");
    const held = new Map<string, string>();
    const s = servers(held, gh([f, "zip"]), { putStatus: 409 });
    // Another build stored it between the look and the store.
    const racing = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") held.set(at(f), "zip");
      return s.get(input, init);
    }) as typeof fetch;
    expect(await stockMirror(BASE, "T", [f], racing)).toEqual({
      said: ["bun 1.4.5: put on the forge"],
      problems: [],
    });
  });

  test("a file that does not read back as stored is a problem", async () => {
    const f = file("zip");
    const r = await stockMirror(
      BASE,
      "T",
      [f],
      servers(new Map(), gh([f, "zip"]), { corrupt: true }).get,
    );
    expect(r.problems.join()).toContain("does not read back as stored");
  });

  test("one file that fails leaves the others stocked, and each problem names its file", async () => {
    const bun = file("zip");
    const uv = file("tar", "uv");
    const held = new Map<string, string>();
    const r = await stockMirror(
      BASE,
      "T",
      [bun, uv],
      servers(held, gh([bun, "bad"], [uv, "tar"])).get,
    );
    expect(r.said).toEqual(["uv 1.4.5: put on the forge"]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toStartWith("bun 1.4.5 bun.zip: ");
    expect(held.get(at(uv))).toBe("tar");
  });
});

describe("setup.sh's Bun download", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-setup-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Runs setup.sh's own block, from MIRROR= to the header's removal, with curl
   * standing in for both hosts: the forge serves `forge` (or fails), GitHub the pin.
   */
  async function run(
    token: string | null,
    forge: string | null,
    stored = true,
    name = "token",
    mirror?: string,
  ) {
    const root = new URL("../../../../", import.meta.url);
    const shipped = await Bun.file(new URL("infra/dispatcher/setup.sh", root)).text();
    const setup =
      mirror === undefined ? shipped : shipped.replace(/^MIRROR=".*"$/m, `MIRROR="${mirror}"`);
    const last = 'mv "$DEPLOYS/tool-mirror.json.tmp" "$DEPLOYS/tool-mirror.json"';
    const block = setup.slice(setup.indexOf("MIRROR="), setup.indexOf(last) + last.length);
    const tmp = mkdtempSync(join(dir, "run-"));
    const tokenFile = join(tmp, name);
    if (token !== null) writeFileSync(tokenFile, token);
    const pin = sha("pinned zip");
    const curl = `curl() {
  local out="" url="" put=""
  while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -X) put=1; shift 2;; -H|--connect-timeout|--max-time|--upload-file) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
  echo "curl $url\${put:+ PUT}" >> ${tmp}/calls
  case "$url" in
    https://github.com/*) printf 'pinned zip' > "$out";;
    *) if [ -n "$put" ]; then ${stored ? "return 0" : "return 22"}; fi
       ${forge === null ? "return 22" : `printf '${forge}' > "$out"`};;
  esac
}`;
    const script = [
      "set -euo pipefail",
      `die() { echo "DIE: $*"; exit 1; }`,
      `TMP=${tmp} DEPLOYS=${tmp}/deploys ASSET=bun-linux-x64.zip BUN_VERSION=1.4.5 WANT=${pin}`,
      curl,
      block.replace(
        "PACKAGES_TOKEN=/etc/agent-factory/secrets/forge-packages.token",
        `PACKAGES_TOKEN='${tokenFile}'`,
      ),
      'echo "WHY=$WHY"',
    ].join("\n");
    const r = Bun.spawnSync(["bash", "-c", script]);
    const calls = await Bun.file(join(tmp, "calls"))
      .text()
      .catch(() => "");
    // What the alerts read of it, through the reader they use.
    const told = await mirrorProblems(join(tmp, "none"), join(tmp, "deploys", "tool-mirror.json"));
    return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode, calls, told };
  }

  test("with no mirror, a target on GitHub's, Bun comes from GitHub and nothing is told", async () => {
    const r = await run(null, "pinned zip", true, "token", "");
    expect(r.code).toBe(0);
    expect(r.out).toContain("WHY=\n");
    expect(r.calls).toBe(
      "curl https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip\n",
    );
    expect(r.told).toEqual([]);
  });

  test("the forge's pinned file is used, and nothing is told", async () => {
    const r = await run("tok", "pinned zip");
    expect(r.code).toBe(0);
    expect(r.out).toContain("WHY=\n");
    expect(r.calls).not.toContain("github.com");
    expect(r.told).toEqual([]);
  });

  test("a file the forge lacks comes from GitHub and is put there; once mended, nothing is told", async () => {
    const r = await run("tok", null);
    expect(r.err).toContain("WARN: the forge did not give");
    expect(r.calls).toContain("github.com");
    expect(r.calls).toMatch(/bun-linux-x64\.zip PUT/);
    expect(r.told).toEqual([]);
  });

  test("a failed store is told, through the file the alerts read", async () => {
    const r = await run("tok", null, false);
    expect(r.told).toHaveLength(1);
    expect(r.told[0]).toStartWith(
      "host: bun 1.4.5 bun-linux-x64.zip came from GitHub: the forge did not give",
    );
    expect(r.told[0]).toEndWith("and storing it there failed too");
  });

  test("a reason with quotes or backslashes still makes a status the alerts can read", async () => {
    const r = await run(null, "pinned zip", true, 'to"ken\\x');
    expect(r.told).toHaveLength(1);
    expect(r.told[0]).toContain("there is no package token");
    expect(r.told.join()).not.toContain("cannot be read");
  });

  test("a forge file that is not the pinned one is not used, and says how to mend it", async () => {
    const r = await run("tok", "other zip");
    expect(r.code).toBe(0);
    expect(r.out).toContain("is not the pinned file: delete package bun 1.4.5 on the forge");
    expect(r.calls).not.toMatch(/PUT/);
  });

  test("no token, or an empty one, is told and Bun comes from GitHub", async () => {
    expect((await run(null, "pinned zip")).out).toContain("WHY=there is no package token");
    expect((await run(" \n", "pinned zip")).out).toContain("WHY=the package token file is empty");
  });
});

describe("mirror status", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-mirror-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const noHost = join(dir, "no-host.json");
  const NOW = 100 * 86_400_000;

  test("no writer yet is nothing to tell", async () => {
    expect(await mirrorProblems(join(dir, "none"), noHost)).toEqual([]);
  });

  test("each writer's problems are told by its name; a clean writer adds none", async () => {
    const d = join(dir, "two");
    await writeMirrorStatus("template-pve1", ["pve1: bun came from GitHub"], d, () => NOW);
    await writeMirrorStatus("template-stock", [], d, () => NOW);
    expect(await mirrorProblems(d, noHost, () => NOW)).toEqual([
      "template-pve1: pve1: bun came from GitHub",
    ]);
    // Building another node does not clear this one's.
    await writeMirrorStatus("template-pve2", [], d, () => NOW);
    expect(await mirrorProblems(d, noHost, () => NOW)).toHaveLength(1);
    await writeMirrorStatus("template-pve1", [], d, () => NOW);
    expect(await mirrorProblems(d, noHost, () => NOW)).toEqual([]);
  });

  test("the host's file, kept in its own folder, is read beside the build's", async () => {
    const host = join(dir, "host.json");
    writeFileSync(host, JSON.stringify({ at: NOW, problems: ["bun came from GitHub: x"] }));
    expect(await mirrorProblems(join(dir, "none"), host, () => NOW)).toEqual([
      "host: bun came from GitHub: x",
    ]);
  });

  test("a status not written for two weekly rebuilds is told: its writer has stopped", async () => {
    const d = join(dir, "old");
    await writeMirrorStatus("template-pve1", [], d, () => NOW - 16 * 86_400_000);
    expect(await mirrorProblems(d, noHost, () => NOW)).toEqual([
      "template-pve1: its status was last written 16 days ago, so it may no longer be so",
    ]);
    await writeMirrorStatus("template-pve1", [], d, () => NOW - 14 * 86_400_000);
    expect(await mirrorProblems(d, noHost, () => NOW)).toEqual([]);
  });

  test("a status file that cannot be read is a problem, not silence", async () => {
    const d = join(dir, "bad");
    await writeMirrorStatus("x", [], d);
    writeFileSync(join(d, "x.json"), "{not json");
    expect((await mirrorProblems(d, noHost)).join()).toContain("x: its status file cannot be read");
  });
});

describe("where a node's tools came from", () => {
  test("with a token, a GitHub download and a tool it said nothing of are problems", () => {
    expect(
      sourceProblems("pve1", ["bun forge", "uv github: the forge did not give it"], true, [
        "bun",
        "uv",
      ]),
    ).toEqual(["pve1: uv came from GitHub: the forge did not give it"]);
    expect(sourceProblems("pve1", ["bun forge"], true, ["bun", "uv"])).toEqual([
      "pve1: the build said nothing of where uv came from",
    ]);
    expect(sourceProblems("pve1", ["bun forge", "uv forge"], true, ["bun", "uv"])).toEqual([]);
  });

  test("without a token, GitHub is expected and already told once", () => {
    expect(
      sourceProblems("pve1", ["bun github: no package token was given"], false, ["bun"]),
    ).toEqual([]);
  });
});

test("the buns of the past are stocked too, all but today's, at bun/<version>/", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const files = mirrorFiles({
    pins: { bun: "1.4.5", bunSha256: A, playwright: "1", images: [] },
    tools: { uv: { version: "0.1.0", sha256: B } } as never,
    pastBuns: [
      { version: "1.4.0", sha256: B },
      { version: "1.4.5", sha256: A },
    ],
  });
  expect(files.map((f) => `${f.name}/${f.version}/${f.file}`)).toEqual([
    "bun/1.4.5/bun-linux-x64.zip",
    expect.stringMatching(/^uv\/0\.1\.0\//),
    "bun/1.4.0/bun-linux-x64.zip",
  ]);
  expect(files.at(-1)?.sha256).toBe(B);
});
