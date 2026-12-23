import { describe, expect, test } from "bun:test";
import { ForgeError } from "../forge";
import { parseTargetConfig } from "../proxmox/template-plan";
import { targetRepo } from "../toolchain";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TARGET = parseTargetConfig(
  "example",
  Bun.YAML.parse(
    await Bun.file(new URL("../../../../config/targets/example.yaml", import.meta.url)).text(),
  ),
);
const FILES: Record<string, string> = {
  ".tool-versions": "nodejs 22\nbun 1.4.5\n",
  "apps/web/package.json": '{ "dependencies": { "playwright": "1.65.0" } }',
  "docker/docker-compose.yml": "services:\n  db:\n    image: postgres:18-alpine\n",
};

function repo(answer: (path: string) => Response | undefined = () => undefined) {
  const asked: { url: string; auth: string | null }[] = [];
  const t = targetRepo({
    api: "https://forge.example/api/v1",
    token: "sekret",
    target: TARGET,
    fetch: async (url, init) => {
      asked.push({ url, auth: new Headers(init.headers).get("authorization") });
      const path = url.replace(`https://forge.example/api/v1/repos/${TARGET.forgeRepo}`, "");
      const special = answer(path);
      if (special) return special;
      if (path === `/branches/${TARGET.protectedBranch}`)
        return Response.json({ commit: { id: COMMIT } });
      const file = /^\/raw\/(.+)\?ref=(.+)$/.exec(path);
      return file?.[2] === COMMIT && FILES[file[1] as string]
        ? new Response(FILES[file[1] as string])
        : new Response("no", { status: 404, statusText: "Not Found" });
    },
  });
  return { t, asked };
}

describe("targetRepo", () => {
  test("reads the head and every pin at one commit, the token only in a header", async () => {
    const { t, asked } = repo();
    expect(await t.pins(await t.head())).toEqual({
      bun: "1.4.5",
      playwright: "1.65.0",
      images: ["postgres:18-alpine"],
    });
    expect(asked).toHaveLength(4);
    for (const { url, auth } of asked) {
      expect(auth).toBe("token sekret");
      expect(url).not.toContain("sekret");
    }
  });

  test("reads GitHub as GitHub answers: a branch's sha, and a file's own bytes", async () => {
    const asked: { url: string; accept: string | null }[] = [];
    const t = targetRepo({
      api: "https://api.github.com",
      token: "sekret",
      target: TARGET,
      provider: "github",
      fetch: async (url, init) => {
        const accept = new Headers(init.headers).get("accept");
        asked.push({ url, accept });
        const path = url.replace(`https://api.github.com/repos/${TARGET.forgeRepo}`, "");
        if (path === `/branches/${TARGET.protectedBranch}`)
          return Response.json({ commit: { sha: COMMIT, url: "x" } });
        // Without the raw media type GitHub answers JSON with the file in base64.
        const file = /^\/contents\/(.+)\?ref=(.+)$/.exec(path);
        if (file && accept === "application/vnd.github.raw+json" && file[2] === COMMIT)
          return new Response(FILES[file[1] as string] ?? "", {
            status: FILES[file[1] as string] ? 200 : 404,
          });
        return new Response("no", { status: 404, statusText: "Not Found" });
      },
    });
    expect(await t.pins(await t.head())).toEqual({
      bun: "1.4.5",
      playwright: "1.65.0",
      images: ["postgres:18-alpine"],
    });
    // The raw media type only where a file is asked for: the branch is JSON.
    expect(asked.map((a) => a.accept)).toEqual([
      null,
      ...Array(3).fill("application/vnd.github.raw+json"),
    ]);
  });

  test("a file that is not there is an error naming it, never an empty pin", async () => {
    const { t } = repo((p) =>
      p.includes("package.json")
        ? new Response("", { status: 404, statusText: "Not Found" })
        : undefined,
    );
    await expect(t.pins(COMMIT)).rejects.toThrow("/raw/apps/web/package.json");
  });

  test("gives a file as the protected branch has it now", async () => {
    const ref = encodeURIComponent(TARGET.protectedBranch);
    const { t, asked } = repo((p) =>
      p === `/raw/docs/invariants.md?ref=${ref}` ? new Response("# Rules\n") : undefined,
    );
    expect(await t.file("docs/invariants.md")).toBe("# Rules\n");
    expect(asked).toHaveLength(1);
    await expect(t.file("docs/none.md")).rejects.toThrow("/raw/docs/none.md");
  });

  test("says whether asking again may help", async () => {
    for (const [status, later] of [
      [404, null],
      [401, null],
      [408, { afterMs: 60_000 }],
      [429, { afterMs: 60_000 }],
      [502, { afterMs: 60_000 }],
    ] as const) {
      const e = await repo(() => new Response("", { status }))
        .t.pins(COMMIT)
        .catch((x) => x);
      expect(e).toBeInstanceOf(ForgeError);
      expect(e).toMatchObject({ status, later });
    }
    const dead = repo(() => {
      throw new Error("timed out");
    });
    expect(await dead.t.head().catch((x) => x)).toMatchObject({ later: { afterMs: 60_000 } });
  });

  test("a repo that moved is said, with where to, and asking again does not help", async () => {
    let redirect: RequestInit["redirect"];
    const t = targetRepo({
      api: "https://forge.example/api/v1",
      token: "sekret",
      target: TARGET,
      fetch: async (_, init) => {
        redirect = init.redirect;
        return new Response("", {
          status: 301,
          headers: { location: "https://forge.example/new/x" },
        });
      },
    });
    const e = await t.head().catch((x) => x);
    expect(e).toBeInstanceOf(ForgeError);
    expect(e).toMatchObject({ status: 301, later: null });
    expect(e.message).toContain("sent to https://forge.example/new/x: the repo moved");
    expect(redirect).toBe("manual");
  });

  test("a branch answer with no full commit id, or a short id, is refused", async () => {
    await expect(repo(() => Response.json({ commit: {} })).t.head()).rejects.toThrow(
      "branch main has no full commit id",
    );
    const { t, asked } = repo();
    await expect(t.pins("main")).rejects.toThrow("is not a full commit id");
    expect(asked).toEqual([]);
  });
});
