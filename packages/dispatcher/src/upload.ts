/**
 * The one-time upload endpoint (build-spec P2.3c, architecture section 4
 * step 12): the only way anything comes back from a worker VM.
 *
 *   PUT /runs/<run id>/<bundle|transcript|recordings>   Authorization: Bearer <token>
 *   GET /runs/<run id>/source                           the same
 *
 * The second one hands the worker the commits that its template lacks (step
 * 6): the guest agent takes 60 KiB at a time, and the worker has no login for
 * the forge.
 *
 * A token is minted for one file of one run, works once and expires. It is
 * spent before the first byte is read, so a failed upload needs a new token;
 * the dispatcher drives the worker and can mint one. Only the token's hash is
 * stored. The body goes straight to disk, never into memory, and is cut off
 * at the kind's size cap. The first complete upload of a file stays: what the
 * dispatcher has checked cannot change under it. To take a file again, delete
 * the stored one before minting. What was uploaded is untrusted: this module
 * stores it and nothing more.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { link, mkdir, open, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { RUN_ID } from "./proxmox/workers";
import { keepOnce, readSecret, redact } from "./secrets";

/** graph: the code graph a worker built at its base commit, gzipped, kept for the next run (graph-cache.ts). */
export const UPLOAD_KINDS = ["bundle", "transcript", "recordings", "graph"] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

/** What the dispatcher has put there for the worker. */
export const SOURCE = "source";
/** A code graph kept from an earlier run at the same commit. */
export const GRAPH_IN = "graph-in";
/** What a worker fetches rather than hands over. */
export const DOWNLOADS = [SOURCE, GRAPH_IN] as const;
export type Download = (typeof DOWNLOADS)[number];
type FileKind = UploadKind | Download;

const isKind = (s: string | undefined): s is FileKind =>
  ([...DOWNLOADS, ...UPLOAD_KINDS] as readonly string[]).includes(s ?? "");
const isDownload = (s: FileKind): s is Download => (DOWNLOADS as readonly string[]).includes(s);
const MIB = 1024 * 1024;
/** All that browsers recorded in one run. More is not kept in the worker (`evidence.ts`), so none is refused here. */
export const RECORDED_BYTES = 128 * MIB;
/**
 * A graph gzipped: the repo's of 135 MB comes to about a tenth of that. An upload in progress
 * holds its whole cap of the disk, so the cap is not much more than that.
 */
export const GRAPH_BYTES = 64 * MIB;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface UploadConfig {
  port: number;
  /** The live proofs', which run beside the dispatcher. */
  proofPort: number;
  /** Uploads land in `<dir>/<run id>/<kind>`. */
  dir: string;
  tlsCert: string;
  tlsKey: string;
  /** How long a token waits to be used, and then how long its upload may take. */
  tokenMinutes: number;
  maxBytes: Record<UploadKind, number>;
  /** Disk space that must stay free after the largest upload of a kind. */
  minFreeBytes: number;
}

/** Reads `dispatcher.upload` from config/factory.yaml; throws naming the bad key. */
export function parseUploadConfig(raw: unknown): UploadConfig {
  const u = (raw ?? {}) as Record<string, unknown>;
  const int = (key: string, v: unknown, max: number): number => {
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max)
      throw new Error(`dispatcher.upload.${key} must be a whole number from 1 to ${max}`);
    return v as number;
  };
  const path = (key: string): string => {
    const v = u[key];
    if (typeof v !== "string" || !/^\/[\w./-]+$/.test(v) || v.split("/").includes(".."))
      throw new Error(`dispatcher.upload.${key} must be an absolute path`);
    return v;
  };
  const mb = (u.max_mb ?? {}) as Record<string, unknown>;
  const ports = {
    port: int("port", u.port, 65_535),
    proofPort: int("proof_port", u.proof_port, 65_535),
  };
  if (ports.port === ports.proofPort)
    throw new Error("dispatcher.upload.proof_port must be another one than port");
  return {
    ...ports,
    dir: path("dir"),
    tlsCert: path("tls_cert"),
    tlsKey: path("tls_key"),
    tokenMinutes: int("token_minutes", u.token_minutes, 24 * 60),
    maxBytes: {
      bundle: int("max_mb.bundle", mb.bundle, 4096) * MIB,
      transcript: int("max_mb.transcript", mb.transcript, 4096) * MIB,
      recordings: RECORDED_BYTES,
      graph: GRAPH_BYTES,
    },
    minFreeBytes: int("min_free_mb", u.min_free_mb, 1024 * 1024) * MIB,
  };
}

/** Throws when a worker would be sent to another port than these, or its network lets it reach one of them not. */
export function checkReach(
  { port, proofPort }: Pick<UploadConfig, "port" | "proofPort">,
  dispatcherUrl: string,
  address: string,
  allowlist: readonly { dest: readonly string[]; proto: string; port: number }[],
): void {
  // A URL has no port when it is the one of its scheme.
  if ((new URL(dispatcherUrl).port || "443") !== String(port))
    throw new Error(`workers.run.dispatcher_url is not on dispatcher.upload.port, ${port}`);
  for (const p of [port, proofPort])
    if (!allowlist.some((e) => e.proto === "tcp" && e.port === p && e.dest.includes(address)))
      throw new Error(
        `workers.network.allowlist lacks tcp ${p} of ${address}, dispatcher.address, which workers upload to`,
      );
}

/**
 * The endpoint of the live proofs and how their workers get to it: on a port and
 * in a folder of their own, so that the dispatcher goes on serving its runs.
 */
export function forProofs<R extends { dispatcherUrl: string }>(
  uploads: UploadConfig,
  run: R,
  dir: string,
): { uploads: UploadConfig; run: R } {
  const url = new URL(run.dispatcherUrl);
  url.port = String(uploads.proofPort);
  return {
    uploads: { ...uploads, port: uploads.proofPort, dir },
    run: { ...run, dispatcherUrl: url.origin },
  };
}

/** The one-time tokens, in the dispatcher's SQLite file (store.ts) so a restart keeps them. */
export class UploadTokens {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * A new token for one file of one run. Returned once; only its hash is
   * kept. An earlier unspent token for the same file stops working.
   */
  mint(runId: string, kind: FileKind, ttlMs: number): string {
    if (!RUN_ID.test(runId)) throw new Error(`bad run id ${JSON.stringify(runId)}`);
    const token = keepOnce(randomBytes(32).toString("base64url"));
    const now = this.now();
    this.db.transaction(() => {
      this.db.run(
        "UPDATE upload_tokens SET used_at = ? WHERE run_id = ? AND kind = ? AND used_at IS NULL",
        [now, runId, kind],
      );
      this.db.run("DELETE FROM upload_tokens WHERE expires_at < ?", [now - 7 * 24 * 60 * 60_000]);
      this.db.run(
        "INSERT INTO upload_tokens (hash, run_id, kind, expires_at) VALUES (?, ?, ?, ?)",
        [sha256(token), runId, kind, now + ttlMs],
      );
    })();
    return token;
  }

  /**
   * Spends a token. True exactly once, and only for the run and kind it was
   * minted for; one statement, so two requests cannot both win. A token shown
   * for the wrong run or kind is refused and not spent.
   */
  spend(token: string, runId: string, kind: FileKind): boolean {
    const now = this.now();
    const { changes } = this.db.run(
      `UPDATE upload_tokens SET used_at = ?
       WHERE hash = ? AND run_id = ? AND kind = ? AND used_at IS NULL AND expires_at > ?`,
      [now, sha256(token), runId, kind, now],
    );
    return changes === 1;
  }

  /** Why spend() refused a token, for the log only; the client is never told. */
  refusal(token: string, runId: string, kind: FileKind): string {
    const row = this.db
      .query("SELECT run_id, kind, used_at FROM upload_tokens WHERE hash = ?")
      .get(sha256(token)) as { run_id: string; kind: string; used_at: number | null } | null;
    if (!row) return "unknown token";
    if (row.run_id !== runId || row.kind !== kind) return `token is for ${row.run_id}/${row.kind}`;
    return row.used_at === null ? "token expired" : "token already used or voided";
  }

  /** Voids every unspent token of a run, for when its VM is destroyed. */
  revoke(runId: string): void {
    this.db.run("UPDATE upload_tokens SET used_at = ? WHERE run_id = ? AND used_at IS NULL", [
      this.now(),
      runId,
    ]);
  }
}

class TooLarge extends Error {}
class AlreadyStored extends Error {}

const PART = ".part";

/** Makes a directory's new or removed names survive a power loss. */
async function syncDir(dir: string): Promise<void> {
  const d = await open(dir, "r");
  try {
    await d.sync();
  } finally {
    await d.close();
  }
}

/**
 * Streams a body to a part file of its own, so two uploads of one file never
 * share bytes, then links it into place unless the file is already there.
 * Nothing is left on failure; `log` hears of a cleanup that failed, so it
 * cannot hide the reason for the failure itself.
 */
async function store(
  body: ReadableStream<Uint8Array> | null,
  dir: string,
  kind: UploadKind,
  maxBytes: number,
  maxMs: number,
  log: (msg: string) => void,
): Promise<{ bytes: number; sha256: string }> {
  const part = join(dir, `${kind}.${randomBytes(8).toString("hex")}${PART}`);
  const hash = createHash("sha256");
  const cleanup = (e: unknown) => log(`could not clean up ${part}: ${(e as Error).message}`);
  let bytes = 0;
  const out = await open(part, "wx", 0o600);
  const reader = body?.getReader();
  let late = false;
  // A cancelled body reads as finished, so `late` is checked after every read.
  const timer = setTimeout(() => {
    late = true;
    reader?.cancel().catch(cleanup);
  }, maxMs);
  try {
    try {
      for (;;) {
        // A connection that drops or stalls mid-body throws here (measured on Bun 1.4.5;
        // upload.test.ts holds it on the Bun that CI runs), so a truncated upload never
        // reaches the link.
        const chunk = (await reader?.read())?.value;
        if (late) throw new Error(`still sending after ${maxMs / 1000} s`);
        if (!chunk) break;
        bytes += chunk.length;
        if (bytes > maxBytes) throw new TooLarge();
        hash.update(chunk);
        await out.writeFile(chunk);
      }
      await out.sync();
    } finally {
      clearTimeout(timer);
      // Not waited for, and its error is the one already thrown.
      reader?.cancel().catch(() => {});
      await out.close().catch(cleanup);
    }
    if (bytes === 0) throw new Error("empty upload");
    await link(part, join(dir, kind)).catch((e: NodeJS.ErrnoException) => {
      throw e.code === "EEXIST" ? new AlreadyStored() : e;
    });
  } finally {
    await rm(part, { force: true }).catch(cleanup);
  }
  await syncDir(dir);
  return { bytes, sha256: hash.digest("hex") };
}

/** Removes part files a killed process left. Synchronous: no upload can start meanwhile. */
function sweepParts(dir: string, log: (msg: string) => void): void {
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" }))
    if (name.endsWith(PART)) {
      rmSync(join(dir, name), { force: true });
      log(`removed ${name}, left by an upload that was cut off`);
    }
}

/** Handles one request. Every refusal says as little as possible; the log says why. */
export function uploadHandler(o: {
  tokens: UploadTokens;
  dir: string;
  maxBytes: Record<UploadKind, number>;
  minFreeBytes: number;
  /** The longest one upload may take, however steadily it sends. */
  maxMs: number;
  log: (msg: string) => void;
}): (req: Request) => Promise<Response> {
  let reserved = 0;
  return async (req) => {
    // Bun passes a malformed Host header through into the URL.
    const pathname = URL.parse(req.url)?.pathname;
    if (pathname === undefined) {
      o.log("a request with a malformed Host header: refused");
      return new Response("bad request\n", { status: 400 });
    }
    const asked = `${req.method.slice(0, 10)} ${JSON.stringify(redact(pathname).slice(0, 200))}`;
    const [, root, runId, kind, ...rest] = pathname.split("/");
    if (root !== "runs" || !runId || !RUN_ID.test(runId) || !isKind(kind) || rest.length > 0) {
      o.log(`${asked}: refused, not an upload path`);
      return new Response("not found\n", { status: 404 });
    }
    const method = isDownload(kind) ? "GET" : "PUT";
    if (req.method !== method) {
      o.log(`${asked}: refused, not a ${method}`);
      return new Response("method not allowed\n", { status: 405, headers: { Allow: method } });
    }
    const what = `${isDownload(kind) ? "download" : "upload"} ${runId}/${kind}`;
    const max = isDownload(kind) ? 0 : o.maxBytes[kind];
    try {
      const token = /^Bearer ([\w-]+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
      if (!token || !o.tokens.spend(token, runId, kind)) {
        const why = token ? o.tokens.refusal(token, runId, kind) : "no token";
        o.log(`${what}: refused, ${why}`);
        return new Response("unauthorized\n", { status: 401 });
      }
      if (isDownload(kind)) {
        const file = Bun.file(join(o.dir, runId, kind));
        if (!(await file.exists())) throw new Error("the file is not there");
        o.log(`${what}: sending ${file.size} bytes`);
        return new Response(file);
      }
      if (Number(req.headers.get("content-length") ?? 0) > max) throw new TooLarge();
      // The dispatcher's queue is on the same disk. An upload in progress
      // counts at its full cap, so several at once cannot share one gap.
      const { bavail, bsize } = await statfs(o.dir);
      if (bavail * bsize < o.minFreeBytes + reserved + max) throw new Error("the disk is too full");
      reserved += max;
      try {
        const dir = join(o.dir, runId);
        if (await mkdir(dir, { recursive: true, mode: 0o700 })) await syncDir(o.dir);
        const saved = await store(req.body, dir, kind, max, o.maxMs, o.log);
        o.log(`${what}: stored ${saved.bytes} bytes, sha256 ${saved.sha256}`);
        return Response.json(saved, { status: 201 });
      } finally {
        reserved -= max;
      }
    } catch (e) {
      if (e instanceof AlreadyStored) {
        o.log(`${what}: refused, already stored`);
        return new Response("already stored\n", { status: 409 });
      }
      if (e instanceof TooLarge) {
        o.log(`${what}: refused, over ${max} bytes`);
        return new Response("too large\n", { status: 413 });
      }
      o.log(`${what}: failed: ${(e as Error).message}`);
      return new Response("upload failed\n", { status: 500 });
    }
  };
}

/** Serves the endpoint over HTTPS; the port carries nothing else. */
export async function serveUploads(
  cfg: UploadConfig,
  tokens: UploadTokens,
  log: (msg: string) => void,
  /** An upload that sends nothing for this long is cut off. */
  idleSeconds = 60,
  /** Only this address instead of every one of the host. */
  hostname?: string,
) {
  await mkdir(cfg.dir, { recursive: true, mode: 0o700 });
  const tls = {
    cert: await Bun.file(cfg.tlsCert).text(),
    key: await readSecret(cfg.tlsKey),
  };
  const server = Bun.serve({
    port: cfg.port,
    ...(hostname && { hostname }),
    tls,
    // Bun's own limit (128 MB by default) answers 413 without a log line, so
    // it is out of the way: the handler refuses an oversize upload and says so.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    idleTimeout: idleSeconds,
    fetch: uploadHandler({ ...cfg, tokens, maxMs: cfg.tokenMinutes * 60_000, log }),
    error(e) {
      log(`upload server error: ${e.message}`);
      return new Response("upload failed\n", { status: 500 });
    },
  });
  // Only once the port is ours: another endpoint's live uploads are not leftovers.
  sweepParts(cfg.dir, log);
  return server;
}
