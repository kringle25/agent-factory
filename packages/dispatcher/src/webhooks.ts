/**
 * The webhook endpoint (build-spec P3.2, architecture sections 2 and 3):
 *
 *   POST /webhooks/tracker   Linear, or Jira (`dispatcher.webhooks.tracker.provider`)
 *   POST /webhooks/forge     Forgejo, or GitHub (`forge_provider`)
 *
 * A webhook is only a hint that something changed. This module checks who sent
 * it, puts what it is about in the inbox, and answers; whoever works the inbox
 * reads the ticket or PR itself before acting. So a repeated, reordered or
 * replayed hint can at worst cause a look that finds nothing to do.
 *
 * Both senders sign the raw body with HMAC-SHA256 and send it as hex:
 *  - Linear: `Linear-Signature`, with the sending time inside the signed body
 *    (https://linear.app/developers/webhooks, "Securing Webhooks"). It retries
 *    3 times on anything but a 200, or after 5 seconds.
 *  - Forgejo: `X-Forgejo-Signature` (services/webhook/shared/payloader.go,
 *    AddDefaultHeaders, v17.0.2). It sends no time and never retries.
 *  - Jira Cloud, an admin webhook with a secret: `X-Hub-Signature: sha256=<hex>`, the method
 *    first (developer.atlassian.com/cloud/jira/platform/webhooks, "Secure admin webhooks", whose
 *    test vector the tests use). `X-Atlassian-Webhook-Identifier` is the same across its retries,
 *    which come up to five times, 5 to 15 minutes apart, with the same body: so its time is not
 *    held to a minute as Linear's is, and the identifier makes a retry a repeat.
 * Neither signs its headers, so the event name and delivery id are trusted no
 * further than the hint is.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { providerOf, TRACKER_PROVIDERS, type TrackerProvider } from "./providers";
import { readSecret, redact } from "./secrets";
import type { Hint, Store } from "./store";

const SOURCES = ["tracker", "forge"] as const;
type Source = (typeof SOURCES)[number];
/** By sender; one that is left out is not served. */
type Senders<T> = Partial<Record<Source, T>>;

export interface WebhookConfig {
  port: number;
  /**
   * `secretFile` holds the signing secret. `self` is the factory's own account
   * there (Linear: its id, Jira: its account id, Forgejo: its login): what it does starts
   * nothing. `provider` is which tracker sends, Linear when left out; the forge's is Forgejo.
   */
  senders: Senders<{ secretFile: string; self: string; provider?: TrackerProvider }>;
}

/** Reads `dispatcher.webhooks` from config/factory.yaml; throws naming the bad key. */
export function parseWebhookConfig(raw: unknown): WebhookConfig {
  const w = (raw ?? {}) as Record<string, unknown>;
  // The service has no right to open a port below 1024.
  if (!Number.isInteger(w.port) || (w.port as number) < 1024 || (w.port as number) > 65_535)
    throw new Error("dispatcher.webhooks.port must be a whole number from 1024 to 65535");
  // A misspelled sender would look like one that is left out on purpose.
  const unknown = Object.keys(w).find((k) => k !== "port" && !SOURCES.includes(k as Source));
  if (unknown) throw new Error(`dispatcher.webhooks.${unknown} is not a sender`);
  if (!SOURCES.some((s) => w[s] !== undefined))
    throw new Error("dispatcher.webhooks has no sender: nothing would reach the dispatcher");
  const senders: WebhookConfig["senders"] = {};
  for (const source of SOURCES) {
    if (w[source] === undefined) continue;
    const text = (key: string, ok: RegExp): string => {
      const v = (w[source] as Record<string, unknown> | null)?.[key];
      if (typeof v !== "string" || !ok.test(v))
        throw new Error(`dispatcher.webhooks.${source}.${key} is missing or not usable`);
      return v;
    };
    const s = (w[source] ?? {}) as Record<string, unknown>;
    const odd = Object.keys(s).find(
      (k) => !["secret_file", "self", ...(source === "tracker" ? ["provider"] : [])].includes(k),
    );
    if (odd) throw new Error(`dispatcher.webhooks.${source}.${odd} is not a key of the sender`);
    const provider =
      source === "tracker"
        ? providerOf(s.provider, TRACKER_PROVIDERS, "dispatcher.webhooks.tracker.provider")
        : undefined;
    senders[source] = {
      secretFile: text("secret_file", /^\/[\w./-]+$/),
      // A Jira account id has a colon in it: 712020:0a1b2c3d-...
      self: text("self", provider === "jira" ? /^[\w:-]+$/ : /^[\w-]+$/),
      ...(provider === "jira" ? { provider } : {}),
    };
  }
  return { port: w.port as number, senders };
}

/**
 * Refuses a webhook tracker that is not the loop's: every delivery would be checked for the
 * other's signature and refused, and Jira does not send a refused one again.
 */
export function checkWebhookTracker(cfg: WebhookConfig, loop: TrackerProvider | undefined): void {
  const sender = cfg.senders.tracker;
  if (!sender || !loop) return;
  const hook = sender.provider ?? "linear";
  if (hook !== loop)
    throw new Error(
      `dispatcher.webhooks.tracker.provider is ${hook} and dispatcher.loop.tracker.provider is ${loop}: name the same tracker in both`,
    );
}

/** How far a tracker delivery's own time may be from ours; Linear advises a minute. */
const MAX_SKEW_MS = 60_000;
/** How old a Jira delivery may be: its retries come up to five times, 5 to 15 minutes apart. */
const MAX_JIRA_AGE_MS = 2 * 60 * 60_000;

const HEADERS: Record<Source | "jira" | "github", { signature: string; delivery: string }> = {
  tracker: { signature: "linear-signature", delivery: "linear-delivery" },
  forge: { signature: "x-forgejo-signature", delivery: "x-forgejo-delivery" },
  jira: { signature: "x-hub-signature", delivery: "x-atlassian-webhook-identifier" },
  // GitHub signs as Jira does, `sha256=<hex>` (docs.github.com, "Validating webhook deliveries").
  github: { signature: "x-hub-signature-256", delivery: "x-github-delivery" },
};

/**
 * Whether `signature` is the hex HMAC-SHA256 of `body` under `secret`. Jira's comes as
 * `sha256=<hex>`, the method first; one with another method is refused, not guessed at.
 */
function signed(body: Uint8Array, given: string | null, secret: string, prefixed = false): boolean {
  const signature = prefixed ? (/^sha256=([0-9a-f]{64})$/.exec(given ?? "")?.[1] ?? null) : given;
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const ours = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(ours, Buffer.from(signature, "hex"));
}

/** Signed, but not what this version knows how to read. */
class Unreadable extends Error {}

type Json = Record<string, unknown>;
const object = (v: unknown, name: string): Json => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new Unreadable(`${name} is missing`);
  return v as Json;
};
const string = (v: unknown, name: string, ok: RegExp): string => {
  if (typeof v !== "string" || !ok.test(v)) throw new Unreadable(`${name} is missing or odd`);
  return v;
};
const number = (v: unknown, name: string): number => {
  if (!Number.isSafeInteger(v)) throw new Unreadable(`${name} is missing`);
  return v as number;
};

/** What a delivery is about, or why it is nothing to us. */
type Read = Hint | { ignored: string };

function readTracker(body: Json, self: string): Read {
  if (body.type !== "Issue") return { ignored: `type ${String(body.type)}` };
  // Null when whoever did it has since been deleted; that is not us.
  if (body.actor !== null && object(body.actor, "actor").id === self)
    return { ignored: "our own change" };
  const { identifier } = object(body.data, "data");
  return {
    kind: "ticket",
    subject: string(identifier, "data.identifier", /^[A-Z][A-Z0-9]*-\d+$/),
  };
}

/** Jira's events about a ticket and what is said on it (`webhookEvent`). */
const JIRA_EVENTS = /^(jira:issue_(created|updated|deleted)|comment_(created|updated|deleted))$/;

function readJira(body: Json, self: string): Read {
  const event = String(body.webhookEvent);
  if (!JIRA_EVENTS.test(event)) return { ignored: `event ${event}` };
  // Who did it: for a comment its author, or who changed it for one changed; else the user.
  const comment = body.comment && typeof body.comment === "object" ? (body.comment as Json) : null;
  // A deletion is by the user; the comment's updateAuthor is only who changed it last.
  const who =
    comment && event === "comment_created"
      ? comment.author
      : comment && event === "comment_updated"
        ? (comment.updateAuthor ?? body.user)
        : body.user;
  if (who && typeof who === "object" && (who as Json).accountId === self)
    return { ignored: "our own change" };
  const { key } = object(body.issue, "issue");
  return { kind: "ticket", subject: string(key, "issue.key", /^[A-Z][A-Z0-9]*-\d+$/) };
}

/** `X-Forgejo-Event` values about a pull request (modules/webhook/type.go, Event()). */
const PULL_EVENTS = [
  "pull_request",
  "pull_request_approved",
  "pull_request_rejected",
  "pull_request_comment",
];
/** Those about a CI run that has ended. */
const RUN_EVENTS = [
  "workflow_run_success",
  "workflow_run_failure",
  "workflow_run_cancelled",
  "workflow_run_skipped",
];

const repoOf = (v: unknown, name: string): string =>
  string(object(v, name).full_name, `${name}.full_name`, /^[\w.-]+\/[\w.-]+$/);

function readForge(event: string, body: Json, self: string): Read {
  // Before the check for our own account: it is what sets off the runs on the
  // factory's PRs, and their results are wanted.
  if (RUN_EVENTS.includes(event)) {
    const run = object(body.run, "run");
    const commit = string(run.commit_sha, "run.commit_sha", /^[0-9a-f]{40,64}$/);
    return { kind: "ci", subject: `${repoOf(run.repository, "run.repository")}@${commit}` };
  }
  // A comment on a PR arrives as one on an issue that says it is a pull request.
  const comment = event === "issue_comment" && body.is_pull === true;
  if (!comment && !PULL_EVENTS.includes(event)) return { ignored: `event ${event}` };
  if (object(body.sender, "sender").login === self) return { ignored: "our own change" };
  const n = comment
    ? number(object(body.issue, "issue").number, "issue.number")
    : number(body.number, "number");
  return { kind: "pull", subject: `${repoOf(body.repository, "repository")}#${n}` };
}

/** GitHub's events about a pull request; a comment on one comes as `issue_comment`. */
const GITHUB_PULL_EVENTS = ["pull_request", "pull_request_review", "pull_request_review_comment"];
/** GitHub's events about CI, wanted once they have ended. */
const GITHUB_RUN_EVENTS = ["workflow_run", "check_suite"];

/** GitHub's delivery, by `X-GitHub-Event` (docs.github.com, "Webhook events and payloads"). */
function readGitHub(event: string, body: Json, self: string): Read {
  // Before the check for our own account, as Forgejo's: the factory's pushes set off the runs.
  if (GITHUB_RUN_EVENTS.includes(event)) {
    if (body.action !== "completed") return { ignored: `${event} ${String(body.action)}` };
    const run = object(body[event], event);
    const commit = string(run.head_sha, `${event}.head_sha`, /^[0-9a-f]{40,64}$/);
    return { kind: "ci", subject: `${repoOf(body.repository, "repository")}@${commit}` };
  }
  // A check another CI reports through the Statuses API, once it has spoken.
  if (event === "status") {
    if (body.state === "pending") return { ignored: "status pending" };
    const commit = string(body.sha, "sha", /^[0-9a-f]{40,64}$/);
    return { kind: "ci", subject: `${repoOf(body.repository, "repository")}@${commit}` };
  }
  const issue = event === "issue_comment" ? object(body.issue, "issue") : null;
  // A comment on a pull request is one on an issue that has a pull request.
  if (issue ? !issue.pull_request : !GITHUB_PULL_EVENTS.includes(event))
    return { ignored: `event ${event}` };
  if (object(body.sender, "sender").login === self) return { ignored: "our own change" };
  const n = issue
    ? number(issue.number, "issue.number")
    : event === "pull_request"
      ? number(body.number, "number")
      : number(object(body.pull_request, "pull_request").number, "pull_request.number");
  return { kind: "pull", subject: `${repoOf(body.repository, "repository")}#${n}` };
}

/** What whoever watches may ask, without a secret. */
type Watched = Readonly<Record<"health" | "proofs" | "release", () => Promise<Response>>>;

/**
 * A sender with its secret read: `provider` "jira" for a Jira tracker, Linear without it, and
 * "github" for a GitHub forge, Forgejo without it.
 */
type Sender = { secret: string; self: string; provider?: TrackerProvider | "github" };

/** Handles one request. A refusal says as little as possible; the log says why. */
function webhookHandler(o: {
  store: Pick<Store, "receive">;
  senders: Senders<Sender>;
  watched: Watched;
  log: (msg: string) => void;
}): (req: Request) => Promise<Response> {
  return async (req) => {
    // Bun passes a malformed Host header through into the URL.
    const path = URL.parse(req.url)?.pathname ?? "";
    if (["GET", "HEAD"].includes(req.method)) {
      if (path === "/health") return o.watched.health();
      if (path === "/proofs") return o.watched.proofs();
      if (path === "/release") return o.watched.release();
    }
    const source = SOURCES.find((s) => path === `/webhooks/${s}`);
    const sender = source && o.senders[source];
    if (!sender) {
      o.log(`webhook: refused, nothing at ${JSON.stringify(redact(path).slice(0, 200))}`);
      return new Response("not found\n", { status: 404 });
    }
    const what = `${source} webhook`;
    if (req.method !== "POST") {
      o.log(`${what}: refused, not a POST`);
      return new Response("method not allowed\n", { status: 405, headers: { Allow: "POST" } });
    }
    const jira = source === "tracker" && sender.provider === "jira";
    const github = source === "forge" && sender.provider === "github";
    const header = HEADERS[jira ? "jira" : github ? "github" : source];
    const given = req.headers.get(header.delivery) ?? "";
    const id = /^[\w-]{1,100}$/.test(given) ? given : undefined;
    let raw: Uint8Array;
    try {
      raw = await req.bytes();
    } catch (e) {
      o.log(`${what} ${id ?? "without an id"}: broke off: ${(e as Error).message}`);
      return new Response("bad request\n", { status: 400 });
    }
    try {
      if (!signed(raw, req.headers.get(header.signature), sender.secret, jira || github)) {
        o.log(`${what}: refused, the signature is missing or wrong`);
        return new Response("unauthorized\n", { status: 401 });
      }
      if (!id) throw new Unreadable(`${header.delivery} is missing or odd`);
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(raw));
      } catch (e) {
        throw new Unreadable(`not JSON: ${(e as Error).message}`);
      }
      const body = object(json, "the body");
      if (source === "tracker") {
        const skew = jira
          ? Date.now() - number(body.timestamp, "timestamp")
          : Date.now() - number(body.webhookTimestamp, "webhookTimestamp");
        // Jira's last retry comes at most 75 minutes on; a replay later than that is refused.
        if (jira ? skew > MAX_JIRA_AGE_MS || skew < -MAX_SKEW_MS : Math.abs(skew) > MAX_SKEW_MS) {
          o.log(`${what} ${id}: refused, its time is ${skew / 1000} s behind ours`);
          return new Response("unauthorized\n", { status: 401 });
        }
      }
      const read = jira
        ? readJira(body, sender.self)
        : source === "tracker"
          ? readTracker(body, sender.self)
          : github
            ? readGitHub(req.headers.get("x-github-event") ?? "", body, sender.self)
            : readForge(req.headers.get("x-forgejo-event") ?? "", body, sender.self);
      if ("ignored" in read) {
        o.log(`${what} ${id}: ignored, ${read.ignored}`);
        return new Response("ignored\n");
      }
      const fresh = o.store.receive(source, id, read);
      o.log(`${what} ${id}: ${read.kind} ${read.subject}${fresh ? "" : ", a repeat"}`);
      return new Response(fresh ? "received\n" : "already received\n");
    } catch (e) {
      if (e instanceof Unreadable) {
        o.log(`${what} ${id ?? "without an id"}: signed but unreadable, ${e.message}`);
        return new Response("bad request\n", { status: 400 });
      }
      o.log(`${what} ${id}: failed: ${(e as Error).message}`);
      return new Response("failed\n", { status: 500 });
    }
  };
}

/** Reads each configured sender's secret; throws when one is missing or empty. */
export async function readSenders(
  cfg: WebhookConfig,
  log: (msg: string) => void,
  /** The factory's forge: GitHub's deliveries are signed and named as GitHub's. */
  forgeProvider: "forgejo" | "github" = "forgejo",
): Promise<Senders<Sender>> {
  const senders: Senders<Sender> = {};
  for (const source of SOURCES) {
    const sender = cfg.senders[source];
    if (!sender) {
      log(`no ${source} webhook: dispatcher.webhooks.${source} is not configured`);
      continue;
    }
    senders[source] = {
      secret: await readSecret(sender.secretFile),
      self: sender.self,
      ...(sender.provider ? { provider: sender.provider } : {}),
      ...(source === "forge" && forgeProvider === "github" ? { provider: "github" as const } : {}),
    };
  }
  return senders;
}

/**
 * Serves the endpoint over plain HTTP: the forge is on the same network, the
 * tracker comes through the reverse proxy, and no body holds a secret. Whoever
 * watches this host asks here too (`GET /health`, `GET /proofs`, `GET /release`).
 */
export function serveWebhooks(
  port: number,
  senders: Senders<Sender>,
  store: Pick<Store, "receive">,
  watched: Watched,
  log: (msg: string) => void,
  /** Only this address instead of every one of the host. */
  hostname?: string,
) {
  return Bun.serve({
    port,
    ...(hostname && { hostname }),
    // Anyone can send a body here; the largest real one seen was 0.7 MB. Bun
    // answers 413 to a bigger one, and polling catches up on what it said.
    maxRequestBodySize: 5 * 1024 * 1024,
    idleTimeout: 10,
    fetch: webhookHandler({ store, senders, watched, log }),
    error(e) {
      log(`webhook server error: ${e.message}`);
      return new Response("failed\n", { status: 500 });
    },
  });
}
