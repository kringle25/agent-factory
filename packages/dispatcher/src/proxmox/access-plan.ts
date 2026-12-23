/**
 * The dispatcher's Proxmox access (build-spec P2.2, D9): one resource pool
 * for factory VMs, and one API token that can work on VMs in that pool and
 * nothing outside it. Every decision about what the access must be lives
 * here and is tested; infra/proxmox/access.ts reads and writes the cluster.
 * Runbook: docs/runbooks/proxmox-access.md.
 *
 * Proxmox gives a token with privilege separation the intersection of its
 * own ACLs and its user's, so every ACL is granted to both, and the user has
 * no password: it exists only to own the token.
 */

const NAME = /^[A-Za-z][A-Za-z0-9._-]*$/;
const USER = /^[A-Za-z0-9._-]+@pve$/;
const ABS_PATH = /^\/[A-Za-z0-9._/-]+$/;

export interface AccessConfig {
  user: string;
  token: string;
  secretFile: string;
  pool: string;
  /** Storage the worker disks live on. */
  storage: string;
  /** Storage the template build imports the base image from (read only). */
  importStorage: string;
  /** SDN zone holding the worker VNet. */
  zone: string;
  /** VMIDs for access:prove's throwaway clones. */
  proofVmidRange: { start: number; end: number };
  /** VMs outside the pool that access:prove reads and must be refused. */
  proofOutside: { node: string; vmid: number }[];
}

function outside(v: unknown): { node: string; vmid: number }[] {
  if (!Array.isArray(v) || v.length === 0)
    throw new Error("workers.access.proof_outside: at least one VM outside the pool is required");
  return v.map((e, i) => {
    const o = e as { node?: unknown; vmid?: unknown } | null;
    if (typeof o?.node !== "string" || !NAME.test(o.node) || !Number.isInteger(o.vmid))
      throw new Error(
        `workers.access.proof_outside[${i}]: ${JSON.stringify(e)} is not { node, vmid }`,
      );
    return { node: o.node, vmid: o.vmid as number };
  });
}

function range(v: unknown, path: string): { start: number; end: number } {
  const r = v as { start?: unknown; end?: unknown } | null;
  const ok = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 100;
  if (!r || !ok(r.start) || !ok(r.end) || r.start > r.end)
    throw new Error(`workers.access.${path}: ${JSON.stringify(v)} is not a VMID range`);
  return { start: r.start, end: r.end };
}

function field(v: unknown, path: string, re: RegExp): string {
  if (typeof v !== "string" || !re.test(v))
    throw new Error(`workers.access.${path}: ${JSON.stringify(v)} is not valid`);
  return v;
}

export function parseAccessConfig(
  raw: unknown,
  workers: { pool: string; storage: string; network: { zone: string } },
): AccessConfig {
  if (raw === null || typeof raw !== "object") throw new Error("workers.access: missing");
  const a = raw as Record<string, unknown>;
  return {
    user: field(a.user, "user", USER),
    token: field(a.token, "token", NAME),
    secretFile: field(a.secret_file, "secret_file", ABS_PATH),
    importStorage: field(a.import_storage, "import_storage", NAME),
    proofVmidRange: range(a.proof_vmid_range, "proof_vmid_range"),
    proofOutside: outside(a.proof_outside),
    pool: workers.pool,
    storage: workers.storage,
    zone: workers.network.zone,
  };
}

export function tokenId(cfg: AccessConfig): string {
  return `${cfg.user}!${cfg.token}`;
}

/**
 * The roles, each the smallest set its job needs. Granted on the pool, a
 * VM privilege reaches only VMs in the pool; Proxmox checks a new VM's
 * create and clone options against the pool too, which is why a VM is always
 * created or cloned into it.
 */
export const ROLES: Record<string, string[]> = {
  AgentFactoryWorker: [
    "Pool.Audit", // read the pool's members
    "VM.Allocate", // create, clone into, template and destroy VMs
    "VM.Audit", // read config and status
    "VM.Clone", // clone a template
    "VM.Config.CDROM", // the cloud-init drive
    "VM.Config.CPU",
    "VM.Config.Cloudinit",
    "VM.Config.Disk", // import, resize
    "VM.Config.HWType", // scsihw, serial, vga
    "VM.Config.Memory",
    "VM.Config.Network", // NIC and the VM firewall
    "VM.Config.Options", // name, tags, description, agent, boot
    "VM.GuestAgent.Audit", // ping and read-only agent calls
    "VM.GuestAgent.FileRead",
    "VM.GuestAgent.FileWrite",
    "VM.GuestAgent.Unrestricted", // exec
    "VM.PowerMgmt", // start, shutdown, stop
  ],
  AgentFactoryStorage: ["Datastore.AllocateSpace", "Datastore.Audit"],
  AgentFactoryImportRead: ["Datastore.Audit"],
  AgentFactorySDN: ["SDN.Use"],
};

export interface Acl {
  path: string;
  ugid: string;
  roleid: string;
  /** Proxmox reports 1 or 0; a missing value means 1. */
  propagate?: number;
  type?: string;
}

/** Every ACL the access needs, for the user and for the token. */
export function wantAcls(cfg: AccessConfig): Acl[] {
  const grants: [string, string][] = [
    [`/pool/${cfg.pool}`, "AgentFactoryWorker"],
    [`/storage/${cfg.storage}`, "AgentFactoryStorage"],
    [`/storage/${cfg.importStorage}`, "AgentFactoryImportRead"],
    [`/sdn/zones/${cfg.zone}`, "AgentFactorySDN"],
  ];
  return [cfg.user, tokenId(cfg)].flatMap((ugid) =>
    grants.map(([path, roleid]) => ({ path, ugid, roleid, propagate: 1 })),
  );
}

export interface AccessState {
  roles: { roleid: string; privs?: string }[];
  acls: Acl[];
  /** null when the user does not exist. */
  user: {
    enable?: number;
    expire?: number;
    tokens?: Record<string, { privsep?: number; expire?: number }>;
  } | null;
  /** null when the pool does not exist. */
  pool: { members: { id: string; type: string; vmid?: number }[] } | null;
}

const aclKey = (a: Acl) => `${a.path} ${a.ugid} ${a.roleid}`;
const privSet = (privs: string | undefined) =>
  (privs ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .sort()
    .join(",");

/** What differs from the wanted access, one line each; empty means none. */
export function accessProblems(cfg: AccessConfig, s: AccessState): string[] {
  const out: string[] = [];
  if (!s.pool) out.push(`pool ${cfg.pool} does not exist`);
  for (const m of s.pool?.members ?? [])
    if (m.type === "storage")
      out.push(
        `pool ${cfg.pool} holds storage ${m.id}: storage is granted by ACL, not through the pool`,
      );
  for (const [roleid, privs] of Object.entries(ROLES)) {
    const have = s.roles.find((r) => r.roleid === roleid);
    if (!have) out.push(`role ${roleid} does not exist`);
    else if (privSet(have.privs) !== [...privs].sort().join(","))
      out.push(
        `role ${roleid} has ${privSet(have.privs) || "no privileges"}, want ${[...privs].sort().join(",")}`,
      );
  }
  if (!s.user) out.push(`user ${cfg.user} does not exist`);
  else {
    if (s.user.enable === 0) out.push(`user ${cfg.user} is disabled`);
    // An expiry is a scheduled outage: the dispatcher starts getting 401s on that day.
    if (s.user.expire) out.push(`user ${cfg.user} expires (${s.user.expire}); it must not`);
    const tokens = s.user.tokens ?? {};
    const t = tokens[cfg.token];
    if (!t) out.push(`token ${tokenId(cfg)} does not exist`);
    else {
      if (t.privsep !== 1)
        out.push(
          `token ${tokenId(cfg)} has no privilege separation: it would get all of ${cfg.user}'s rights`,
        );
      if (t.expire) out.push(`token ${tokenId(cfg)} expires (${t.expire}); it must not`);
    }
    for (const other of Object.keys(tokens).filter((k) => k !== cfg.token))
      out.push(
        `user ${cfg.user} has another token, ${other}: remove it by hand (pveum user token remove)`,
      );
  }
  const ours = new Set([cfg.user, tokenId(cfg)]);
  const want = new Map(wantAcls(cfg).map((a) => [aclKey(a), a]));
  const have = s.acls.filter((a) => ours.has(a.ugid));
  for (const a of have) {
    const w = want.get(aclKey(a));
    if (!w) out.push(`extra ACL: ${a.roleid} on ${a.path} for ${a.ugid}`);
    else if ((a.propagate ?? 1) !== 1)
      out.push(`ACL ${a.roleid} on ${a.path} for ${a.ugid} does not propagate`);
  }
  // VM.Allocate lets the token grant a role made of its own privileges on a
  // pool VM to anyone (Proxmox check_perm_modify); no ACL belongs there.
  const poolVms = new Set(
    (s.pool?.members ?? []).filter((m) => m.vmid !== undefined).map((m) => `/vms/${m.vmid}`),
  );
  for (const a of s.acls)
    if (poolVms.has(a.path))
      out.push(
        `ACL ${a.roleid} on ${a.path}, a pool VM, for ${a.ugid}: nothing grants rights on factory VMs`,
      );
  const haveKeys = new Set(have.map(aclKey));
  for (const [k, a] of want)
    if (!haveKeys.has(k)) out.push(`missing ACL: ${a.roleid} on ${a.path} for ${a.ugid}`);
  return out;
}

/**
 * The pveum commands that repair what config owns. A missing token is not
 * among them: creating one returns its secret, which the caller must write
 * straight to the dispatcher (createTokenArgs). Extra tokens are reported,
 * never removed: deleting a credential is the operator's call.
 */
export function applyCommands(cfg: AccessConfig, s: AccessState): string[][] {
  const cmds: string[][] = [];
  if (!s.pool)
    cmds.push([
      "pveum",
      "pool",
      "add",
      cfg.pool,
      "--comment",
      "agent-factory worker VMs and templates",
    ]);
  for (const m of s.pool?.members ?? [])
    if (m.type === "storage")
      cmds.push([
        "pveum",
        "pool",
        "modify",
        cfg.pool,
        "--storage",
        m.id.split("/").at(-1) as string,
        "--delete",
        "1",
      ]);
  for (const [roleid, privs] of Object.entries(ROLES)) {
    const have = s.roles.find((r) => r.roleid === roleid);
    const list = [...privs].sort().join(",");
    if (!have) cmds.push(["pveum", "role", "add", roleid, "--privs", list]);
    else if (privSet(have.privs) !== list)
      cmds.push(["pveum", "role", "modify", roleid, "--privs", list]);
  }
  if (!s.user)
    cmds.push([
      "pveum",
      "user",
      "add",
      cfg.user,
      "--comment",
      "agent-factory dispatcher (token only, no password)",
    ]);
  else if (s.user.enable === 0 || s.user.expire) {
    const fix = ["pveum", "user", "modify", cfg.user];
    if (s.user.enable === 0) fix.push("--enable", "1");
    if (s.user.expire) fix.push("--expire", "0");
    cmds.push(fix);
  }
  const t = s.user?.tokens?.[cfg.token];
  if (t && (t.privsep !== 1 || t.expire)) {
    const fix = ["pveum", "user", "token", "modify", cfg.user, cfg.token];
    if (t.privsep !== 1) fix.push("--privsep", "1");
    if (t.expire) fix.push("--expire", "0");
    cmds.push(fix);
  }
  const who = (ugid: string) => (ugid.includes("!") ? "--tokens" : "--users");
  const ours = new Set([cfg.user, tokenId(cfg)]);
  const want = new Map(wantAcls(cfg).map((a) => [aclKey(a), a]));
  for (const a of s.acls.filter((x) => ours.has(x.ugid))) {
    const w = want.get(aclKey(a));
    if (!w) cmds.push(["pveum", "acl", "delete", a.path, "--roles", a.roleid, who(a.ugid), a.ugid]);
    else if ((a.propagate ?? 1) !== 1)
      cmds.push([
        "pveum",
        "acl",
        "modify",
        a.path,
        "--roles",
        a.roleid,
        who(a.ugid),
        a.ugid,
        "--propagate",
        "1",
      ]);
  }
  const haveKeys = new Set(s.acls.map(aclKey));
  // Proxmox refuses an ACL for a token that does not exist yet (and drops a
  // token's ACLs when it is removed): those wait for the next round, after
  // the token is created.
  const tokenExists = Boolean(s.user?.tokens?.[cfg.token]);
  for (const [k, a] of want)
    if (!haveKeys.has(k) && (a.ugid !== tokenId(cfg) || tokenExists))
      cmds.push([
        "pveum",
        "acl",
        "modify",
        a.path,
        "--roles",
        a.roleid,
        who(a.ugid),
        a.ugid,
        "--propagate",
        "1",
      ]);
  return cmds;
}

/**
 * True only for pvesh's own "does not exist" answer for this user or pool
 * (PVE 9.3: `No such user ('<id>')`, `pool '<id>' does not exist`); any
 * other failure is a failed read, never "missing".
 */
export function isMissing(kind: "user" | "pool", id: string, stderr: string): boolean {
  const want = kind === "user" ? `No such user ('${id}')` : `pool '${id}' does not exist`;
  return stderr
    .trim()
    .split("\n")
    .some((l) => l.trim() === want);
}

/**
 * What the token's own `GET /access/permissions` answer must be: the four
 * granted paths with exactly their roles' privileges, plus `/vms/<id>` with
 * the worker role's for each VM in the pool, and nothing else.
 */
export function permissionProblems(
  cfg: AccessConfig,
  perms: Record<string, Record<string, unknown>>,
  poolVmids: number[],
): string[] {
  const want = new Map<string, Set<string>>();
  const add = (path: string, role: string) =>
    want.set(path, new Set([...(want.get(path) ?? []), ...(ROLES[role] ?? [])]));
  for (const a of wantAcls(cfg)) if (a.ugid === tokenId(cfg)) add(a.path, a.roleid);
  for (const id of poolVmids) add(`/vms/${id}`, "AgentFactoryWorker");
  const out: string[] = [];
  for (const [path, privs] of Object.entries(perms)) {
    const w = want.get(path);
    if (!w) {
      out.push(
        `the token holds ${Object.keys(privs).sort().join(",")} on ${path}, outside what config grants`,
      );
      continue;
    }
    const extra = Object.keys(privs).filter((p) => !w.has(p));
    if (extra.length)
      out.push(`the token holds ${extra.sort().join(",")} on ${path} beyond its role`);
  }
  for (const [path, w] of want) {
    const have = perms[path];
    // A pool VM made since the permissions were read has no entry yet.
    if (!have && path.startsWith("/vms/")) continue;
    const missing = [...w].filter((p) => !have || !(p in have));
    if (missing.length) out.push(`the token lacks ${missing.sort().join(",")} on ${path}`);
  }
  return out;
}

/**
 * The proof's refusal targets, checked as root: a token with no rights on a
 * VMID gets 403 whether the guest exists or not, so a refusal proves nothing
 * about a target that is gone, moved or in the pool.
 */
export function proofTargetProblems(
  cfg: AccessConfig,
  dispatcher: { node: string; ctid: number },
  resources: { vmid?: number; node?: string; type?: string; pool?: string }[],
): string[] {
  const targets = [
    { what: "the dispatcher container", type: "lxc", node: dispatcher.node, vmid: dispatcher.ctid },
    ...cfg.proofOutside.map((o) => ({ what: "proof_outside VM", type: "qemu", ...o })),
  ];
  const out: string[] = [];
  for (const t of targets) {
    const r = resources.find((x) => x.vmid === t.vmid);
    if (!r || r.type !== t.type || r.node !== t.node)
      out.push(
        `${t.what} ${t.node}/${t.vmid} is not a ${t.type} guest on ${t.node}: access:prove would probe nothing`,
      );
    else if (r.pool === cfg.pool) out.push(`${t.what} ${t.node}/${t.vmid} is in pool ${cfg.pool}`);
  }
  return out;
}

/** The group that may read the secret: the dispatcher service's (infra/dispatcher/setup.sh). */
export const SECRET_GROUP = "dispatcher";

const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * A bash script, run as root on the node hosting the dispatcher container,
 * that creates the token and writes its secret into the container as
 * `user@realm!token=<uuid>` (what api.ts reads), mode 0640 root:dispatcher.
 * The secret exists only in Proxmox's answer, so it never leaves the node and
 * is never printed. A token whose secret could not be written is removed:
 * nothing could ever use it.
 */
export function createTokenScript(
  cfg: AccessConfig,
  ctid: number,
  lockFile = "/run/lock/agent-factory-token.lock",
): string {
  const id = tokenId(cfg);
  const file = cfg.secretFile;
  const write = [
    "umask 027",
    // A leftover temp file would keep its own mode through cat >.
    `rm -f ${sq(`${file}.tmp`)}`,
    `cat > ${sq(`${file}.tmp`)}`,
    `chown root:${SECRET_GROUP} ${sq(`${file}.tmp`)}`,
    `chmod 0640 ${sq(`${file}.tmp`)}`,
    `mv ${sq(`${file}.tmp`)} ${sq(file)}`,
  ].join(" && ");
  // Checked with bash's own matching (the repo carries no Python, and a
  // node may not have it); the matched value never reaches argv or output.
  const bad = `{ echo "token add returned an unexpected answer" >&2; exit 1; }`;
  const list = `pveum user token list ${sq(cfg.user)} --output-format json </dev/null`;
  // Once the add may have run, any exit before the secret is written (a
  // failed step, set -e, a signal, which bash holds until the add returns)
  // removes the token and the temp file. What is left is read back, never
  // assumed. The script arrives on bash's stdin, so no command may read stdin.
  const cleanup = [
    `[ "$written" = 1 ] && exit`,
    `pct exec ${ctid} -- rm -f ${sq(`${file}.tmp`)} </dev/null || true`,
    `pveum user token remove ${sq(cfg.user)} ${sq(cfg.token)} </dev/null >/dev/null 2>&1 && removed="; removed it" || removed=""`,
    `if ! left=$(${list}); then echo "token ${id} not written to CT ${ctid}; could not tell whether it is left: check pveum user token list ${cfg.user}" >&2`,
    `elif [[ $left =~ $re_have ]]; then echo "token ${id} not written and could not be removed: remove it by hand" >&2`,
    `else echo "token ${id} not written to CT ${ctid}$removed" >&2; fi`,
  ].join("; ");
  return [
    "set -euo pipefail",
    "umask 077",
    // One creation at a time, and only of an absent token: the cleanup below
    // must never remove a token another run made.
    `exec 9>${sq(lockFile)}`,
    `flock -n 9 || { echo "another access:apply is creating a token" >&2; exit 1; }`,
    `re_have=${sq(`"tokenid" *: *"${cfg.token}"`)}`,
    `have=$(${list})`,
    `if [[ $have =~ $re_have ]]; then echo "token ${id} already exists; changed nothing" >&2; exit 1; fi`,
    "written=0",
    `trap ${sq(cleanup)} EXIT`,
    "trap 'exit 1' HUP INT TERM",
    `answer=$(pveum user token add ${sq(cfg.user)} ${sq(cfg.token)} --privsep 1 --comment 'agent-factory dispatcher' --output-format json </dev/null)`,
    `re_id='"full-tokenid" *: *"([^"]*)"' re_value='"value" *: *"([0-9a-f-]{36})"'`,
    `[[ $answer =~ $re_id ]] && [ "\${BASH_REMATCH[1]}" = ${sq(id)} ] || ${bad}`,
    `[[ $answer =~ $re_value ]] || ${bad}`,
    `line=${sq(`${id}=`)}"\${BASH_REMATCH[1]}"`,
    `printf '%s\\n' "$line" | pct exec ${ctid} -- sh -c ${sq(write)}`,
    "written=1",
    `echo "token ${id} created; secret written to ${file} on CT ${ctid}"`,
    "",
  ].join("\n");
}

/** Where Proxmox keeps token secrets (root only; one `user@realm!token <uuid>` per line, PVE 9.3). */
const TOKEN_CFG = "/etc/pve/priv/token.cfg";

/**
 * A command run as root on a node that prints the SHA-256 of this token's
 * secret as Proxmox stores it, or nothing (exit 1) when there is none. The
 * secret itself is never printed.
 */
export function tokenHashArgs(cfg: AccessConfig, tokenCfg = TOKEN_CFG): string[] {
  return [
    "sh",
    "-c",
    `v=$(awk -v id=${sq(tokenId(cfg))} '$1 == id {print $2}' ${sq(tokenCfg)}) && [ -n "$v" ] && printf '%s\\n' "$v" | sha256sum | cut -c1-64`,
  ];
}

/**
 * A command run inside the dispatcher container that reports the secret
 * file's mode and owner, whether it is exactly one line `<token id>=<uuid>`,
 * and the SHA-256 of that secret, never the secret:
 * `<mode> <user> <group> format=<ok|bad> sha=<hex|none>`. Plain awk only
 * (no regex intervals), so it behaves the same under mawk.
 */
export function secretCheckArgs(cfg: AccessConfig): string[] {
  const one = `NR == 1 && index($0, id "=") == 1 && length($0) == length(id) + 37 && substr($0, length(id) + 2) ~ /^[0-9a-f-]+$/ {ok = 1} END {exit !(ok && NR == 1)}`;
  const f = sq(cfg.secretFile);
  return [
    "sh",
    "-c",
    // A failed stat prints nothing on stdout, so its error is all the caller sees.
    `m=$(stat -c '%a %U %G' ${f}) && if awk -v id=${sq(tokenId(cfg))} ${sq(one)} ${f}; then echo "$m format=ok sha=$(cut -d= -f2- ${f} | sha256sum | cut -c1-64)"; else echo "$m format=bad sha=none"; fi`,
  ];
}

/**
 * Problems in secretCheckArgs' answer, given tokenHashArgs' answer from the
 * node (or why it gave none, which is shown); empty means the file is as it
 * must be and holds the token's current secret.
 */
export function secretProblems(cfg: AccessConfig, answer: string, nodeHash: string): string[] {
  const m = /^(\d+) (\S+) (\S+) format=(ok|bad) sha=([0-9a-f]{64}|none)$/.exec(answer.trim());
  if (!m) return [`${cfg.secretFile}: could not read it (${answer.trim() || "no answer"})`];
  const out: string[] = [];
  if (m[1] !== "640" || m[2] !== "root" || m[3] !== SECRET_GROUP)
    out.push(`${cfg.secretFile} is ${m[1]} ${m[2]}:${m[3]}, want 640 root:${SECRET_GROUP}`);
  if (m[4] !== "ok")
    out.push(`${cfg.secretFile} is not exactly one line of ${tokenId(cfg)}=<secret>`);
  else if (!/^[0-9a-f]{64}$/.test(nodeHash.trim()))
    out.push(
      `could not read ${tokenId(cfg)}'s secret on the node (${TOKEN_CFG}): ${nodeHash.trim() || "no answer"}`,
    );
  else if (m[5] !== nodeHash.trim())
    out.push(
      `${cfg.secretFile} holds a different secret from ${tokenId(cfg)}'s: run the rotation in the runbook`,
    );
  return out;
}
