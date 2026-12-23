import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";
import { keepSecret, redact } from "../secrets";
import { openDb } from "../store";
import {
  checkReach,
  forProofs,
  parseUploadConfig,
  serveUploads,
  type UploadConfig,
  UploadTokens,
  uploadHandler,
} from "../upload";

const MIN = 60_000;
const RAW = {
  port: 8443,
  proof_port: 8444,
  dir: "/var/lib/agent-factory/uploads",
  tls_cert: "/etc/agent-factory/tls/upload.crt",
  tls_key: "/etc/agent-factory/secrets/upload.key",
  token_minutes: 30,
  max_mb: { bundle: 512, transcript: 64 },
  min_free_mb: 2048,
};

let dir: string;
let clock: number;
let tokens: UploadTokens;
let logs: string[];
let handle: (req: Request) => Promise<Response>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "af-upload-"));
  clock = 1_000_000;
  logs = [];
  tokens = new UploadTokens(openDb(":memory:"), () => clock);
  handle = handler({});
});
const handler = (o: { minFreeBytes?: number; maxMs?: number }) =>
  uploadHandler({
    tokens,
    dir,
    maxBytes: { bundle: 10, transcript: 5, recordings: 5, graph: 5 },
    minFreeBytes: 0,
    maxMs: MIN,
    log: (m) => logs.push(m),
    ...o,
  });
afterEach(() => rm(dir, { recursive: true, force: true }));

const put = (
  path: string,
  token: string | null,
  body: string | ReadableStream<Uint8Array> = "data",
  method = "PUT",
) =>
  new Request(`https://d${path}`, {
    method,
    body: method === "GET" ? undefined : body,
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
/** A body with no declared length, so only the running count can stop it. */
const chunks = (...parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });
const files = () => readdir(dir, { recursive: true });

describe("a run's upload", () => {
  test("is stored once, with its size and hash in the answer", async () => {
    const res = await handle(put("/runs/r-1/bundle", tokens.mint("r-1", "bundle", MIN)));
    expect(res.status).toBe(201);
    const sha256 = createHash("sha256").update("data").digest("hex");
    expect(await res.json()).toEqual({ bytes: 4, sha256 });
    expect(await Bun.file(join(dir, "r-1/bundle")).text()).toBe("data");
    expect((await files()).sort()).toEqual(["r-1", "r-1/bundle"]);
  });

  test("a reused token is refused and the first upload stays", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    await handle(put("/runs/r-1/bundle", token, "first"));
    expect((await handle(put("/runs/r-1/bundle", token, "again"))).status).toBe(401);
    expect(await Bun.file(join(dir, "r-1/bundle")).text()).toBe("first");
  });

  test("a body in several chunks lands whole and in order", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    const res = await handle(put("/runs/r-1/bundle", token, chunks("abc", "de", "f")));
    expect(await Bun.file(join(dir, "r-1/bundle")).text()).toBe("abcdef");
    expect(((await res.json()) as { sha256: string }).sha256).toBe(
      createHash("sha256").update("abcdef").digest("hex"),
    );
  });

  /** An upload that has sent `first` and waits; `end` finishes or breaks it. */
  const slow = async (first: string) => {
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(x) {
        c = x;
        c.enqueue(new TextEncoder().encode(first));
      },
    });
    const parts = async () => (await files()).filter((f) => f.endsWith(".part"));
    const before = (await parts()).length;
    const res = handle(put("/runs/r-1/bundle", tokens.mint("r-1", "bundle", MIN), body));
    while ((await parts()).length === before) await Bun.sleep(1);
    return {
      res,
      end: (last: string | Error) => {
        if (last instanceof Error) return c.error(last);
        c.enqueue(new TextEncoder().encode(last));
        c.close();
      },
    };
  };

  test("two uploads of one file at once: the first to finish stays, byte for byte", async () => {
    const a = await slow("AA");
    const b = await slow("BBBB");
    a.end("AA");
    const saved = (await (await a.res).json()) as { sha256: string };
    b.end("BB");
    expect((await b.res).status).toBe(409);
    const disk = await Bun.file(join(dir, "r-1/bundle")).text();
    expect(disk).toBe("AAAA");
    expect(saved.sha256).toBe(createHash("sha256").update(disk).digest("hex"));
    expect(logs.at(-1)).toBe("upload r-1/bundle: refused, already stored");
    expect((await files()).sort()).toEqual(["r-1", "r-1/bundle"]);
  });

  test("an upload that dies does not take its retry with it", async () => {
    const dead = await slow("AA");
    const retry = await slow("BB");
    dead.end(new Error("connection reset"));
    expect((await dead.res).status).toBe(500);
    retry.end("BB");
    expect((await retry.res).status).toBe(201);
    expect(await Bun.file(join(dir, "r-1/bundle")).text()).toBe("BBBB");
  });

  test("a new token voids the unspent one for the same file only", async () => {
    const old = tokens.mint("r-1", "bundle", MIN);
    const other = tokens.mint("r-1", "transcript", MIN);
    const token = tokens.mint("r-1", "bundle", MIN);
    expect((await handle(put("/runs/r-1/bundle", old))).status).toBe(401);
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(201);
    expect((await handle(put("/runs/r-1/transcript", other))).status).toBe(201);
  });

  test("the log, not the client, says why a token was refused", async () => {
    const used = tokens.mint("r-1", "bundle", MIN);
    await handle(put("/runs/r-1/bundle", used));
    const late = tokens.mint("r-2", "bundle", MIN);
    clock += MIN;
    const said = async (path: string, token: string | null) => {
      const res = await handle(put(path, token));
      expect([res.status, await res.text()]).toEqual([401, "unauthorized\n"]);
      return logs.at(-1)?.split("refused, ")[1];
    };
    expect(await said("/runs/r-1/bundle", used)).toBe("token already used or voided");
    expect(await said("/runs/r-2/bundle", late)).toBe("token expired");
    expect(await said("/runs/r-3/bundle", late)).toBe("token is for r-2/bundle");
    expect(await said("/runs/r-1/bundle", "nope")).toBe("unknown token");
    expect(await said("/runs/r-1/bundle", null)).toBe("no token");
  });

  test("an upload that keeps sending past its time is cut off", async () => {
    handle = handler({ maxMs: 20 });
    const u = await slow("AA");
    expect((await u.res).status).toBe(500);
    expect(logs).toEqual(["upload r-1/bundle: failed: still sending after 0.02 s"]);
    expect(await files()).toEqual(["r-1"]);
  });

  test("nothing is stored when the disk is nearly full", async () => {
    handle = handler({ minFreeBytes: Number.MAX_SAFE_INTEGER });
    const token = tokens.mint("r-1", "bundle", MIN);
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(500);
    expect(logs).toEqual(["upload r-1/bundle: failed: the disk is too full"]);
    expect(await files()).toEqual([]);
  });

  test("uploads in progress count against the free space", async () => {
    const { bavail, bsize } = statfsSync(dir);
    // Room for two caps of 1 TB less a margin other programs may use up.
    const tb = 1e12;
    handle = uploadHandler({
      tokens,
      dir,
      maxBytes: { bundle: tb, transcript: tb, recordings: tb, graph: tb },
      minFreeBytes: bavail * bsize - 1.5 * tb,
      maxMs: MIN,
      log: (m) => logs.push(m),
    });
    const first = await slow("AA");
    const token = () => tokens.mint("r-2", "bundle", MIN);
    expect((await handle(put("/runs/r-2/bundle", token()))).status).toBe(500);
    expect(logs).toEqual(["upload r-2/bundle: failed: the disk is too full"]);
    first.end("AA");
    expect((await first.res).status).toBe(201);
    expect((await handle(put("/runs/r-2/bundle", token()))).status).toBe(201);
  });

  test("a database error while spending a token names the upload", async () => {
    tokens.spend = () => {
      throw new Error("database is locked");
    };
    expect((await handle(put("/runs/r-1/bundle", "t"))).status).toBe(500);
    expect(logs).toEqual(["upload r-1/bundle: failed: database is locked"]);
  });

  test("two requests with one token at the same time: one wins", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    const both = await Promise.all([1, 2].map(() => handle(put("/runs/r-1/bundle", token))));
    expect(both.map((r) => r.status).sort()).toEqual([201, 401]);
  });

  test.each([
    ["another run", "/runs/r-2/bundle"],
    ["another kind", "/runs/r-1/transcript"],
  ])("a token used for %s is refused, stores nothing and is not spent", async (_, path) => {
    const token = tokens.mint("r-1", "bundle", MIN);
    expect((await handle(put(path, token))).status).toBe(401);
    expect(await files()).toEqual([]);
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(201);
  });

  test("an expired token is refused", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    clock += MIN;
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(401);
  });

  test("a revoked run's tokens are refused, another run's still work", async () => {
    const mine = tokens.mint("r-1", "bundle", MIN);
    const other = tokens.mint("r-2", "bundle", MIN);
    tokens.revoke("r-1");
    expect((await handle(put("/runs/r-1/bundle", mine))).status).toBe(401);
    expect((await handle(put("/runs/r-2/bundle", other))).status).toBe(201);
  });

  test.each([null, "", "nope", "a b"])("no valid token (%p) is refused", async (token) => {
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(401);
    expect(await files()).toEqual([]);
  });

  test("an oversize upload is cut off with nothing left on disk", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    const res = await handle(put("/runs/r-1/bundle", token, chunks("123456", "78901")));
    expect(res.status).toBe(413);
    expect(await files()).toEqual(["r-1"]);
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(401);
  });

  test("an upload of exactly the cap is stored; each kind has its own cap", async () => {
    const b = tokens.mint("r-1", "bundle", MIN);
    const t = tokens.mint("r-1", "transcript", MIN);
    expect((await handle(put("/runs/r-1/bundle", b, chunks("1234567890")))).status).toBe(201);
    expect((await handle(put("/runs/r-1/transcript", t, chunks("123456")))).status).toBe(413);
  });

  test("a declared length over the cap is refused before the body is read", async () => {
    const req = put("/runs/r-1/bundle", tokens.mint("r-1", "bundle", MIN));
    req.headers.set("content-length", "11");
    expect((await handle(req)).status).toBe(413);
    expect(await files()).toEqual([]);
  });

  test("an empty upload fails and says so in the log", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    expect((await handle(put("/runs/r-1/bundle", token, chunks()))).status).toBe(500);
    expect(logs.join()).toContain("empty upload");
    expect(await files()).toEqual(["r-1"]);
  });

  test.each([
    ["/", 404],
    ["/runs/r-1", 404],
    ["/runs/r-1/secrets", 404],
    ["/runs/r-1/bundle/x", 404],
    ["/runs/%2e%2e%2fx/bundle", 404],
    ["/runs/R_1/bundle", 404],
  ])("%s is not a place to upload", async (path, status) => {
    expect((await handle(put(path, "t"))).status).toBe(status);
    expect(logs.join()).toContain("refused, not an upload path");
    const half = `/${"x".repeat(190)}${keepSecret("upload-path-0123")}`;
    await handle(put(half, "t"));
    expect(logs.at(-1)).toContain("xxx");
    expect(logs.at(-1)).not.toContain("upload-p");
  });

  test("only PUT is served, and a GET does not spend the token", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    expect((await handle(put("/runs/r-1/bundle", token, "", "GET"))).status).toBe(405);
    expect(logs).toEqual(['GET "/runs/r-1/bundle": refused, not a PUT']);
    expect((await handle(put("/runs/r-1/bundle", token))).status).toBe(201);
  });
});

describe("the commits for the worker", () => {
  const get = (token: string | null, method = "GET", kind = "source") =>
    handle(put(`/runs/r-1/${kind}`, token, "", method));

  test("are handed over once", async () => {
    await Bun.write(join(dir, "r-1/source"), "commits");
    const token = tokens.mint("r-1", "source", MIN);
    const first = await get(token);
    expect([first.status, await first.text()]).toEqual([200, "commits"]);
    expect((await get(token)).status).toBe(401);
    expect(logs[0]).toBe("download r-1/source: sending 7 bytes");
  });

  test("a kept code graph is downloaded as the source is, with a token of its own kind", async () => {
    await Bun.write(join(dir, "r-1/graph-in"), "graph");
    expect((await get(tokens.mint("r-1", "source", MIN), "GET", "graph-in")).status).toBe(401);
    const r = await get(tokens.mint("r-1", "graph-in", MIN), "GET", "graph-in");
    expect([r.status, await r.text()]).toEqual([200, "graph"]);
  });

  test("need their own token, and cannot be replaced by the worker", async () => {
    await Bun.write(join(dir, "r-1/source"), "commits");
    expect((await get(null)).status).toBe(401);
    expect((await get(tokens.mint("r-1", "bundle", MIN))).status).toBe(401);
    expect((await get(tokens.mint("r-2", "source", MIN))).status).toBe(401);
    expect((await get(tokens.mint("r-1", "source", MIN), "PUT")).status).toBe(405);
    expect(await Bun.file(join(dir, "r-1/source")).text()).toBe("commits");
  });

  test("that are not there are an error, not an empty file", async () => {
    expect((await get(tokens.mint("r-1", "source", MIN))).status).toBe(500);
    expect(logs).toEqual(["download r-1/source: failed: the file is not there"]);
  });
});

describe("tokens", () => {
  test("long-expired ones are deleted, recent ones kept", () => {
    const db = openDb(":memory:");
    const t = new UploadTokens(db, () => clock);
    t.mint("r-old", "bundle", MIN);
    clock += 7 * 24 * 60 * MIN;
    t.mint("r-kept", "bundle", MIN);
    clock += 2 * MIN;
    t.mint("r-new", "bundle", MIN);
    expect(db.query("SELECT run_id FROM upload_tokens ORDER BY run_id").values().flat()).toEqual([
      "r-kept",
      "r-new",
    ]);
  });

  test("only the hash is stored", () => {
    const db = openDb(":memory:");
    const token = new UploadTokens(db).mint("r-1", "bundle", MIN);
    expect(token.length).toBeGreaterThanOrEqual(43);
    const rows = JSON.stringify(db.query("SELECT * FROM upload_tokens").all());
    expect(rows).toContain("r-1");
    expect(rows).not.toContain(token);
  });

  test("a spent token stays spent after a restart", async () => {
    const file = join(dir, "state.sqlite");
    const token = new UploadTokens(openDb(file)).mint("r-1", "bundle", MIN);
    expect(new UploadTokens(openDb(file)).spend(token, "r-1", "bundle")).toBe(true);
    expect(new UploadTokens(openDb(file)).spend(token, "r-1", "bundle")).toBe(false);
  });

  test("a run id that is not one is refused", () => {
    expect(() => tokens.mint("../x", "bundle", MIN)).toThrow("bad run id");
  });

  test("the log never holds a token", async () => {
    const token = tokens.mint("r-1", "bundle", MIN);
    for (let i = 0; i < 2; i++) await handle(put("/runs/r-1/bundle", token));
    expect(logs).toHaveLength(2);
    expect(logs.join()).not.toContain(token);
  });
});

describe("the server", () => {
  const serve = async (fn: (port: number, cert: string) => Promise<void>, idleSeconds?: number) => {
    const cert = join(dir, "upload.crt");
    const key = join(dir, "upload.key");
    const made = Bun.spawnSync([
      ...["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
      ...["-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost"],
      ...["-addext", "subjectAltName=DNS:localhost"],
    ]);
    expect(made.exitCode).toBe(0);
    const cfg: UploadConfig = {
      ...parseUploadConfig(RAW),
      port: 0,
      dir: join(dir, "up"),
      tlsCert: cert,
      tlsKey: key,
      maxBytes: { bundle: 10, transcript: 5, recordings: 5, graph: 5 },
      minFreeBytes: 0,
    };
    // One address, as in webhooks.test.ts: no other program answers on its port.
    const say = (m: string) => logs.push(m);
    const server = await serveUploads(cfg, tokens, say, idleSeconds, "127.0.0.1");
    try {
      expect(server.hostname).toBe("127.0.0.1");
      expect(redact(await Bun.file(key).text()).trim()).toBe("[REDACTED]");
      await fn(server.port as number, await Bun.file(cert).text());
    } finally {
      await server.stop(true);
    }
  };

  test("takes an upload over HTTPS from a client that pins its certificate", () =>
    serve(async (port, ca) => {
      const send = () =>
        fetch(`https://localhost:${port}/runs/r-1/transcript`, {
          method: "PUT",
          body: "hi",
          headers: { Authorization: `Bearer ${token}` },
          tls: { ca },
        });
      const token = tokens.mint("r-1", "transcript", MIN);
      expect((await send()).status).toBe(201);
      expect((await send()).status).toBe(401);
      expect(await Bun.file(join(dir, "up/r-1/transcript")).text()).toBe("hi");
      await expect(fetch(`https://localhost:${port}/`)).rejects.toThrow();
    }));

  test.each([
    ["with its length", "12345678901"],
    ["in chunks", chunks("123456", "78901")],
  ])("an oversize upload sent %s is refused by the handler, which logs it", (_, body) =>
    serve(async (port, ca) => {
      const token = tokens.mint("r-1", "bundle", MIN);
      const res = await fetch(`https://localhost:${port}/runs/r-1/bundle`, {
        method: "PUT",
        body,
        headers: { Authorization: `Bearer ${token}` },
        tls: { ca },
      });
      expect(res.status).toBe(413);
      expect(logs).toEqual(["upload r-1/bundle: refused, over 10 bytes"]);
    }),
  );

  test("a malformed Host header is a bad request, not a server error", () =>
    serve(async (port, ca) => {
      const answer = await new Promise<string>((done) => {
        const c = connectTls({ port, host: "localhost", ca }, () => {
          c.write("GET / HTTP/1.1\r\nHost: [\r\n\r\n");
        });
        c.on("data", (d) => {
          done(d.toString("latin1"));
          c.destroy();
        });
      });
      expect(answer).toContain("400");
      expect(logs).toEqual(["a request with a malformed Host header: refused"]);
    }));

  test("Bun's own size limit stays out of the way of every configured cap", () =>
    serve(async (port, ca) => {
      // Bun refuses a declared length over its limit before the handler runs;
      // 5 GB is over the largest cap the config accepts (4096 MB).
      const status = await new Promise<string>((done) => {
        const c = connectTls({ port, host: "localhost", ca }, () => {
          c.write("PUT /nope HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5000000000\r\n\r\n");
        });
        c.on("data", (d) => {
          done(d.toString("latin1").split("\r\n")[0] as string);
          c.destroy();
        });
      });
      expect(status).toContain("404");
      expect(logs).toHaveLength(1);
    }));

  test(
    "an upload that stalls is cut off and leaves nothing on disk",
    () =>
      serve(async (port, ca) => {
        const token = tokens.mint("r-1", "bundle", MIN);
        await new Promise<void>((done) => {
          const c = connectTls({ port, host: "localhost", ca }, () => {
            c.write(
              `PUT /runs/r-1/bundle HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9\r\nAuthorization: Bearer ${token}\r\n\r\nabc`,
            );
          });
          c.on("error", () => {});
          c.on("close", () => done());
        });
        for (let i = 0; i < 100 && logs.length === 0; i++) await Bun.sleep(20);
        expect(logs.join()).toContain("upload r-1/bundle: failed");
        expect(await readdir(join(dir, "up/r-1"))).toEqual([]);
      }, 1),
    8_000,
  );

  test("starting sweeps what a killed process left, and only that", async () => {
    await mkdir(join(dir, "up/r-1"), { recursive: true });
    await Bun.write(join(dir, "up/r-1/bundle.0011.part"), "half");
    await Bun.write(join(dir, "up/r-1/transcript"), "whole");
    await serve(async () => {
      expect(await readdir(join(dir, "up/r-1"))).toEqual(["transcript"]);
      expect(logs.join()).toContain("removed r-1/bundle.0011.part");
    });
  });

  test("a connection that drops mid-upload leaves nothing on disk", () =>
    serve(async (port, ca) => {
      const token = tokens.mint("r-1", "bundle", MIN);
      await new Promise<void>((done) => {
        const c = connectTls({ port, host: "localhost", ca }, () => {
          c.write(
            `PUT /runs/r-1/bundle HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9\r\nAuthorization: Bearer ${token}\r\n\r\nabc`,
          );
          setTimeout(() => c.destroy(), 100);
        });
        c.on("close", () => done());
      });
      for (let i = 0; i < 100 && logs.length === 0; i++) await Bun.sleep(20);
      expect(logs.join()).toContain("upload r-1/bundle: failed");
      expect(await readdir(join(dir, "up/r-1"))).toEqual([]);
    }));

  test("does not answer plain HTTP", () =>
    serve(async (port) => {
      let opened = false;
      const answer = await new Promise<string>((done) => {
        let out = "";
        const c = connect(port, "127.0.0.1", () => {
          opened = true;
          c.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
        });
        c.on("data", (d) => {
          out += d.toString("latin1");
        });
        c.on("close", () => done(out));
        c.on("error", () => done(out));
      });
      expect(opened).toBe(true);
      expect(answer).not.toContain("not found");
      expect(logs).toEqual([]);
    }));
});

describe("parseUploadConfig", () => {
  test("reads sizes as MiB", () => {
    const cfg = parseUploadConfig(RAW);
    const MIB = 1024 * 1024;
    expect(cfg.maxBytes).toEqual({
      ...{ bundle: 512 * MIB, transcript: 64 * MIB, recordings: 128 * MIB, graph: 64 * MIB },
    });
    expect(cfg.tlsKey).toBe(RAW.tls_key);
  });
  test.each([
    ["port", { port: 0 }],
    ["port", { port: "8443" }],
    ["proof_port", { proof_port: undefined }],
    ["proof_port", { proof_port: 8443 }],
    ["dir", { dir: "uploads" }],
    ["dir", { dir: "/var/../etc" }],
    ["tls_cert", { tls_cert: undefined }],
    ["tls_key", { tls_key: "" }],
    ["token_minutes", { token_minutes: 1.5 }],
    ["min_free_mb", { min_free_mb: undefined }],
    ["max_mb.bundle", { max_mb: { transcript: 1 } }],
    ["max_mb.transcript", { max_mb: { bundle: 1, transcript: 0 } }],
  ])("names a bad %s", (key, change) => {
    expect(() => parseUploadConfig({ ...RAW, ...change })).toThrow(`dispatcher.upload.${key}`);
  });
  test("the live proofs get a port and a folder of their own", () => {
    const cfg = parseUploadConfig(RAW);
    const run = { dispatcherUrl: "https://dispatcher.example.com:8443", cores: 4 };
    expect(forProofs(cfg, run, "/tmp/x")).toEqual({
      uploads: { ...cfg, port: 8444, dir: "/tmp/x" },
      run: { dispatcherUrl: "https://dispatcher.example.com:8444", cores: 4 },
    });
  });
  test("the workers are sent to its port, and may reach both", () => {
    const at = { port: 8443, proofPort: 8444 };
    const tcp = (port: number, dest = "10.0.0.7") => ({ dest: [dest], proto: "tcp", port });
    const reach = (url: string, list: ReturnType<typeof tcp>[], ports = at) =>
      checkReach(ports, url, "10.0.0.7", list);
    const url = "https://d.example.com:8443";
    expect(() => reach(url, [tcp(8443), tcp(8444)])).not.toThrow();
    expect(() => reach("https://d.example.com", [tcp(8443), tcp(8444)])).toThrow(
      "workers.run.dispatcher_url",
    );
    const https = { port: 443, proofPort: 8444 };
    expect(() => reach("https://d.example.com", [tcp(443), tcp(8444)], https)).not.toThrow();
    expect(() => reach(url, [tcp(8443)])).toThrow("lacks tcp 8444 of 10.0.0.7");
    expect(() => reach(url, [{ ...tcp(8443), proto: "udp" }, tcp(8444)])).toThrow("tcp 8443");
    // The same port of another machine does not help.
    expect(() => reach(url, [tcp(8443, "10.0.0.8"), tcp(8444)])).toThrow("tcp 8443");
  });
  test("a missing block is an error, not a default", () => {
    expect(() => parseUploadConfig(undefined)).toThrow("dispatcher.upload.port");
  });
});
