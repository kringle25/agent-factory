import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccessConfig,
  type AccessState,
  accessProblems,
  applyCommands,
  createTokenScript,
  isMissing,
  parseAccessConfig,
  permissionProblems,
  proofTargetProblems,
  ROLES,
  SECRET_GROUP,
  secretCheckArgs,
  secretProblems,
  tokenHashArgs,
  tokenId,
  wantAcls,
} from "../proxmox/access-plan";
import { parseWorkersConfig } from "../proxmox/network-plan";

const ROOT = new URL("../../../../", import.meta.url);
const factory = Bun.YAML.parse(readFileSync(new URL("config/factory.yaml", ROOT), "utf8")) as {
  workers: { access: unknown };
};
const workers = parseWorkersConfig(factory.workers);
const CFG: AccessConfig = parseAccessConfig(factory.workers.access, workers);
const TOKEN = tokenId(CFG);

const sorted = (privs: string[]) => [...privs].sort().join(",");

/** The access exactly as config wants it. */
function goodState(): AccessState {
  return {
    roles: Object.entries(ROLES).map(([roleid, privs]) => ({ roleid, privs: sorted(privs) })),
    acls: wantAcls(CFG).map((a) => ({ ...a, type: "user" })),
    user: { enable: 1, expire: 0, tokens: { [CFG.token]: { privsep: 1, expire: 0 } } },
    pool: { members: [{ id: "qemu/9103", type: "qemu", vmid: 9103 }] },
  };
}

/** A model of the pveum commands applyCommands emits, applied to a state. */
function simulate(s: AccessState, cmds: string[][]): AccessState {
  const next: AccessState = structuredClone(s);
  const flag = (c: string[], f: string) => c[c.indexOf(f) + 1] as string;
  for (const c of cmds) {
    const [, noun, verb, id] = c;
    const who = c.includes("--tokens") ? flag(c, "--tokens") : flag(c, "--users");
    if (noun === "pool" && verb === "add") next.pool = { members: [] };
    else if (noun === "pool" && verb === "modify" && c.includes("--delete"))
      next.pool = {
        members: (next.pool?.members ?? []).filter(
          (m) => m.id.split("/").at(-1) !== flag(c, "--storage"),
        ),
      };
    else if (noun === "role" && verb === "add")
      next.roles.push({ roleid: id as string, privs: flag(c, "--privs") });
    else if (noun === "role" && verb === "modify")
      next.roles = next.roles.map((r) =>
        r.roleid === id ? { ...r, privs: flag(c, "--privs") } : r,
      );
    else if (noun === "user" && verb === "add") next.user = { enable: 1, tokens: {} };
    else if (noun === "user" && verb === "modify" && next.user) next.user.enable = 1;
    else if (noun === "user" && verb === "token" && next.user?.tokens) {
      const t = next.user.tokens[c[4] as string];
      if (t) t.privsep = 1;
    } else if (noun === "acl" && verb === "delete")
      next.acls = next.acls.filter(
        (a) => !(a.path === id && a.ugid === who && a.roleid === flag(c, "--roles")),
      );
    else if (noun === "acl" && verb === "modify") {
      // Proxmox: update_acl runs check_token_exist on every --tokens entry.
      if (c.includes("--tokens") && !next.user?.tokens?.[who.split("!")[1] as string])
        throw new Error(`no such token '${who}'`);
      next.acls = next.acls.filter(
        (a) => !(a.path === id && a.ugid === who && a.roleid === flag(c, "--roles")),
      );
      next.acls.push({ path: id as string, ugid: who, roleid: flag(c, "--roles"), propagate: 1 });
    } else throw new Error(`simulate: unmodelled command ${c.join(" ")}`);
  }
  return next;
}

describe("parseAccessConfig", () => {
  test("reads config and takes pool, storage and zone from workers", () => {
    expect(CFG).toMatchObject({
      user: "agent-factory@pve",
      token: "dispatcher",
      secretFile: "/etc/agent-factory/secrets/proxmox-token",
      pool: "agent-factory",
      storage: "local-lvm",
      importStorage: "local",
      zone: "agents",
      proofVmidRange: { start: 9190, end: 9199 },
      proofOutside: [{ node: "pve3", vmid: 150 }],
    });
    expect(TOKEN).toBe("agent-factory@pve!dispatcher");
  });

  test.each([
    ["user", { user: "root@pam" }],
    ["token", { token: "1bad" }],
    ["secret_file", { secret_file: "relative/path" }],
    ["import_storage", { import_storage: "" }],
    ["proof_vmid_range", { proof_vmid_range: { start: 20, end: 10 } }],
    ["proof_vmid_range", { proof_vmid_range: { start: 9190 } }],
    ["proof_outside", { proof_outside: [] }],
    ["proof_outside[0]", { proof_outside: [{ node: "pve3" }] }],
  ])("refuses a bad %s", (field, patch) => {
    const raw = { ...(factory.workers.access as object), ...patch };
    expect(() => parseAccessConfig(raw, workers)).toThrow(`workers.access.${field}`);
  });

  test("refuses a missing block", () => {
    expect(() => parseAccessConfig(undefined, workers)).toThrow("workers.access: missing");
  });
});

describe("accessProblems", () => {
  test("the wanted state has none", () => {
    expect(accessProblems(CFG, goodState())).toEqual([]);
  });

  test("every grant is for both the user and the token, and propagates", () => {
    const acls = wantAcls(CFG);
    expect(acls).toHaveLength(8);
    for (const ugid of [CFG.user, TOKEN])
      expect(
        acls
          .filter((a) => a.ugid === ugid)
          .map((a) => a.path)
          .sort(),
      ).toEqual(
        ["/pool/agent-factory", "/sdn/zones/agents", "/storage/local", "/storage/local-lvm"].sort(),
      );
    expect(acls.every((a) => a.propagate === 1)).toBe(true);
  });

  test("no role reaches beyond VMs, the two storages and SDN use", () => {
    const all = Object.values(ROLES).flat();
    for (const p of all)
      expect(p).toMatch(/^(VM\.|Pool\.Audit$|Datastore\.(AllocateSpace|Audit)$|SDN\.Use$)/);
    expect(ROLES.AgentFactoryWorker).not.toContain("Datastore.AllocateSpace");
    expect(all).not.toContain("Permissions.Modify");
    expect(all).not.toContain("Sys.Modify");
  });

  test("names each kind of drift", () => {
    const s = goodState();
    s.roles = s.roles.filter((r) => r.roleid !== "AgentFactorySDN");
    s.roles = s.roles.map((r) =>
      r.roleid === "AgentFactoryWorker" ? { ...r, privs: `${r.privs},Sys.Modify` } : r,
    );
    s.acls = s.acls.filter((a) => !(a.ugid === TOKEN && a.path === "/storage/local"));
    s.acls.push({ path: "/", ugid: TOKEN, roleid: "PVEAdmin", propagate: 1 });
    s.acls = s.acls.map((a) =>
      a.ugid === CFG.user && a.path === "/sdn/zones/agents" ? { ...a, propagate: 0 } : a,
    );
    s.pool?.members.push({ id: "storage/pve1/local-lvm", type: "storage" });
    if (s.user?.tokens) {
      (s.user.tokens[CFG.token] as { privsep?: number }).privsep = 0;
      s.user.tokens.old = { privsep: 1 };
    }
    const p = accessProblems(CFG, s);
    expect(p).toContain("role AgentFactorySDN does not exist");
    expect(p.find((x) => x.startsWith("role AgentFactoryWorker has"))).toContain("Sys.Modify");
    expect(p).toContain(`missing ACL: AgentFactoryImportRead on /storage/local for ${TOKEN}`);
    expect(p).toContain(`extra ACL: PVEAdmin on / for ${TOKEN}`);
    expect(p).toContain(
      `ACL AgentFactorySDN on /sdn/zones/agents for ${CFG.user} does not propagate`,
    );
    expect(p.find((x) => x.includes("holds storage storage/pve1/local-lvm"))).toBeDefined();
    expect(p.find((x) => x.includes("no privilege separation"))).toBeDefined();
    expect(p.find((x) => x.includes("another token, old"))).toBeDefined();
  });

  test("a missing user, token or pool is named", () => {
    const s = goodState();
    s.pool = null;
    s.user = null;
    expect(accessProblems(CFG, s)).toEqual(
      expect.arrayContaining([
        "pool agent-factory does not exist",
        "user agent-factory@pve does not exist",
      ]),
    );
    const t = goodState();
    t.user = { enable: 0, tokens: {} };
    expect(accessProblems(CFG, t)).toEqual(
      expect.arrayContaining([
        "user agent-factory@pve is disabled",
        `token ${TOKEN} does not exist`,
      ]),
    );
  });

  test("an expiry on the user or the token is drift", () => {
    const s = goodState();
    if (s.user) s.user.expire = 1893456000;
    if (s.user?.tokens) (s.user.tokens[CFG.token] as { expire?: number }).expire = 1;
    const p = accessProblems(CFG, s);
    expect(p).toContain(`user ${CFG.user} expires (1893456000); it must not`);
    expect(p).toContain(`token ${TOKEN} expires (1); it must not`);
  });

  test("any ACL on a pool VM is drift, whoever holds it", () => {
    const s = goodState();
    s.acls.push({
      path: "/vms/9103",
      ugid: "someone@pve",
      roleid: "AgentFactoryWorker",
      propagate: 0,
    });
    s.acls.push({ path: "/vms/150", ugid: "someone@pve", roleid: "PVEVMUser", propagate: 1 });
    expect(accessProblems(CFG, s)).toEqual([
      "ACL AgentFactoryWorker on /vms/9103, a pool VM, for someone@pve: nothing grants rights on factory VMs",
    ]);
  });

  test("other principals' ACLs are none of its business", () => {
    const s = goodState();
    s.acls.push({ path: "/", ugid: "root@pam", roleid: "Administrator", propagate: 1 });
    expect(accessProblems(CFG, s)).toEqual([]);
  });
});

describe("applyCommands", () => {
  test("nothing to do on the wanted state", () => {
    expect(applyCommands(CFG, goodState())).toEqual([]);
  });

  test("repairs every drift accessProblems reports, except credentials", () => {
    const s = goodState();
    s.roles = s.roles
      .filter((r) => r.roleid !== "AgentFactorySDN")
      .map((r) =>
        r.roleid === "AgentFactoryWorker"
          ? { ...r, privs: `${r.privs},Datastore.AllocateSpace,Datastore.Audit` }
          : r,
      );
    s.acls = s.acls.filter((a) => a.path !== "/storage/local");
    s.acls.push({ path: "/", ugid: TOKEN, roleid: "PVEAdmin", propagate: 1 });
    s.acls = s.acls.map((a) => (a.path === "/sdn/zones/agents" ? { ...a, propagate: 0 } : a));
    s.pool?.members.push({ id: "storage/pve1/local-lvm", type: "storage" });
    if (s.user) s.user.enable = 0;
    expect(accessProblems(CFG, s).length).toBeGreaterThan(5);
    const cmds = applyCommands(CFG, s);
    expect(cmds).toContainEqual([
      "pveum",
      "acl",
      "delete",
      "/",
      "--roles",
      "PVEAdmin",
      "--tokens",
      TOKEN,
    ]);
    expect(cmds).toContainEqual([
      "pveum",
      "pool",
      "modify",
      "agent-factory",
      "--storage",
      "local-lvm",
      "--delete",
      "1",
    ]);
    expect(accessProblems(CFG, simulate(s, cmds))).toEqual([]);
  });

  test("builds everything from nothing in two rounds: the token's ACLs wait for the token", () => {
    const s: AccessState = { roles: [], acls: [], user: null, pool: null };
    const after = simulate(s, applyCommands(CFG, s));
    const p = accessProblems(CFG, after);
    expect(p).toContain(`token ${TOKEN} does not exist`);
    expect(
      p.every((x) => x === `token ${TOKEN} does not exist` || x.endsWith(`for ${TOKEN}`)),
    ).toBe(true);
    // The token script runs here; then the second round grants its ACLs.
    if (after.user) after.user.tokens = { [CFG.token]: { privsep: 1 } };
    expect(accessProblems(CFG, simulate(after, applyCommands(CFG, after)))).toEqual([]);
  });

  test("a rotation (token removed, its ACLs dropped) repairs the same way", () => {
    const s = goodState();
    s.user = { enable: 1, tokens: {} };
    s.acls = s.acls.filter((a) => a.ugid !== TOKEN);
    expect(() => simulate(s, applyCommands(CFG, s))).not.toThrow();
  });

  test("clears an expiry on the user and on the token", () => {
    const s = goodState();
    if (s.user) s.user.expire = 1893456000;
    if (s.user?.tokens) (s.user.tokens[CFG.token] as { expire?: number }).expire = 1893456000;
    expect(applyCommands(CFG, s)).toEqual([
      ["pveum", "user", "modify", CFG.user, "--expire", "0"],
      ["pveum", "user", "token", "modify", CFG.user, CFG.token, "--expire", "0"],
    ]);
  });

  test("never removes a token: an extra one is reported, not deleted", () => {
    const s = goodState();
    if (s.user?.tokens) s.user.tokens.old = { privsep: 1 };
    expect(applyCommands(CFG, s).filter((c) => c.includes("remove"))).toEqual([]);
  });

  test("turns privilege separation back on", () => {
    const s = goodState();
    if (s.user?.tokens) (s.user.tokens[CFG.token] as { privsep?: number }).privsep = 0;
    expect(applyCommands(CFG, s)).toEqual([
      ["pveum", "user", "token", "modify", CFG.user, CFG.token, "--privsep", "1"],
    ]);
  });
});

describe("isMissing", () => {
  test("only pvesh's own answer for that id", () => {
    expect(isMissing("user", "agent-factory@pve", "No such user ('agent-factory@pve')\n")).toBe(
      true,
    );
    expect(isMissing("pool", "agent-factory", "pool 'agent-factory' does not exist")).toBe(true);
    expect(isMissing("pool", "agent-factory", "pool 'other' does not exist")).toBe(false);
    expect(
      isMissing("user", "agent-factory@pve", "ipcc_send_rec[1] failed: Connection refused"),
    ).toBe(false);
    expect(isMissing("user", "agent-factory@pve", "")).toBe(false);
  });
});

const HASH = "a".repeat(64);
describe("secretProblems", () => {
  test("640 root:dispatcher, one line, and the token's current secret is clean", () => {
    expect(
      secretProblems(CFG, `640 root ${SECRET_GROUP} format=ok sha=${HASH}\n`, `${HASH}\n`),
    ).toEqual([]);
  });
  test("mode, owner, shape and a stale secret are each named", () => {
    expect(secretProblems(CFG, `644 root dispatcher format=ok sha=${HASH}`, HASH)[0]).toContain(
      "want 640 root:dispatcher",
    );
    expect(
      secretProblems(CFG, `640 dispatcher dispatcher format=ok sha=${HASH}`, HASH),
    ).toHaveLength(1);
    expect(secretProblems(CFG, "640 root dispatcher format=bad sha=none", HASH)[0]).toContain(
      "not exactly one line",
    );
    expect(
      secretProblems(CFG, `640 root dispatcher format=ok sha=${"b".repeat(64)}`, HASH)[0],
    ).toContain("holds a different secret");
  });
  test("an answer it cannot read is a problem, never clean", () => {
    expect(secretProblems(CFG, "", HASH)[0]).toContain("could not read it (no answer)");
    expect(secretProblems(CFG, "stat: cannot stat: No such file", HASH)[0]).toContain(
      "could not read it",
    );
    expect(secretProblems(CFG, "640 root dispatcher format=ok", HASH)[0]).toContain(
      "could not read it",
    );
    expect(secretProblems(CFG, `640 root dispatcher format=ok sha=${HASH}`, "")[0]).toContain(
      "could not read agent-factory@pve!dispatcher's secret on the node",
    );
    expect(
      secretProblems(
        CFG,
        `640 root dispatcher format=ok sha=${HASH}`,
        "exit 0: sh: sha256sum: not found",
      )[0],
    ).toContain("sha256sum: not found");
  });
});

describe("permissionProblems", () => {
  const exact = () => {
    const p: Record<string, Record<string, number>> = {};
    for (const a of wantAcls(CFG).filter((x) => x.ugid === TOKEN))
      p[a.path] = Object.fromEntries((ROLES[a.roleid] ?? []).map((x) => [x, 1]));
    p["/vms/9103"] = Object.fromEntries((ROLES.AgentFactoryWorker ?? []).map((x) => [x, 1]));
    return p;
  };
  test("the configured rights, as Proxmox reported them on 2026-12-12, are clean", () => {
    expect(permissionProblems(CFG, exact(), [9103])).toEqual([]);
  });
  test("a path outside what config grants, or a privilege beyond a role, is named", () => {
    const p = exact();
    p["/nodes/pve1"] = { "Sys.Console": 1 };
    (p["/storage/local-lvm"] as Record<string, number>)["Datastore.Allocate"] = 1;
    p["/vms/150"] = { "VM.Audit": 1 };
    expect(permissionProblems(CFG, p, [9103]).sort()).toEqual([
      "the token holds Datastore.Allocate on /storage/local-lvm beyond its role",
      "the token holds Sys.Console on /nodes/pve1, outside what config grants",
      "the token holds VM.Audit on /vms/150, outside what config grants",
    ]);
  });
  test("a pool VM with only some of the worker role's rights is named", () => {
    const p = exact();
    delete (p["/vms/9103"] as Record<string, number>)["VM.PowerMgmt"];
    expect(permissionProblems(CFG, p, [9103])).toEqual([
      "the token lacks VM.PowerMgmt on /vms/9103",
    ]);
  });
  test("a missing grant on a configured path is named; a pool VM made since is not", () => {
    const p = exact();
    delete p["/sdn/zones/agents"];
    expect(permissionProblems(CFG, p, [9103, 9250])).toEqual([
      "the token lacks SDN.Use on /sdn/zones/agents",
    ]);
  });
});

describe("proofTargetProblems", () => {
  const D = { node: "pve1", ctid: 130 };
  const live = [
    { vmid: 130, node: "pve1", type: "lxc" },
    { vmid: 150, node: "pve3", type: "qemu" },
    { vmid: 9103, node: "pve1", type: "qemu", pool: "agent-factory" },
  ];
  test("targets that exist outside the pool are clean", () => {
    expect(proofTargetProblems(CFG, D, live)).toEqual([]);
  });
  test("a target that is gone, moved, of the wrong kind or in the pool is named", () => {
    expect(
      proofTargetProblems(
        CFG,
        D,
        live.filter((r) => r.vmid !== 150),
      )[0],
    ).toContain("proof_outside VM pve3/150 is not a qemu guest on pve3");
    expect(proofTargetProblems(CFG, { node: "pve2", ctid: 130 }, live)[0]).toContain(
      "the dispatcher container pve2/130",
    );
    const inPool = live.map((r) => (r.vmid === 150 ? { ...r, pool: "agent-factory" } : r));
    expect(proofTargetProblems(CFG, D, inPool)).toEqual([
      "proof_outside VM pve3/150 is in pool agent-factory",
    ]);
  });
});

/**
 * The token script and the secret check, run for real against fake pveum
 * and pct on PATH; the script is fed on bash's stdin, as access.ts sends it.
 * pct exec runs its command locally against a temp dir.
 */
describe("createTokenScript, secretCheckArgs and tokenHashArgs", () => {
  const UUID = "11111111-2222-3333-4444-555555555555";

  function sandbox(opts: {
    answer?: string;
    pctFails?: boolean;
    /** How token add fails: after creating the token, or without creating it. */
    addFails?: "committed" | "refused";
    /** The token is already there. */
    exists?: boolean;
    /** token add takes this many seconds after creating the token. */
    addSeconds?: number;
    lockHeld?: boolean;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "af-token-"));
    const secret = join(dir, "proxmox-token");
    const cfg = { ...CFG, secretFile: secret };
    const log = join(dir, "pveum.log");
    const answer = opts.answer ?? JSON.stringify({ "full-tokenid": TOKEN, info: {}, value: UUID });
    writeFileSync(join(dir, "answer.json"), answer);
    const exe = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    // pveum reads nothing from stdin; if it did, it would eat the script.
    // $token exists while Proxmox would have the token.
    const token = join(dir, "token-exists");
    if (opts.exists) writeFileSync(token, "");
    exe(
      "pveum",
      `echo "$*" >> ${log}
case "$3" in
  list) if [ -e ${token} ]; then echo '[{"comment":"x","expire":0,"privsep":1,"tokenid":"${CFG.token}"}]'; else echo '[]'; fi ;;
  add) [ -e ${token} ] && { echo "Token already exists." >&2; exit 255; }
    ${opts.addFails === "refused" ? 'echo "no quorum" >&2; exit 5' : ""}
    touch ${token}; ${opts.addSeconds ? `sleep ${opts.addSeconds};` : ""} cat ${join(dir, "answer.json")}
    ${opts.addFails === "committed" ? "exit 5" : ""} ;;
  remove) [ -e ${token} ] || { echo "no such token" >&2; exit 255; }; rm ${token} ;;
esac`,
    );
    exe("flock", opts.lockHeld ? "exit 1" : "exit 0");
    const lock = join(dir, "lock");
    const hasToken = () => existsSync(token);
    // A failing pct leaves a temp file behind, as a write that died after cat would.
    exe(
      "pct",
      `if [ "$4" = sh ] && ${opts.pctFails ? "true" : "false"}; then cat > ${secret}.tmp; exit 9; fi\nshift 3\n"$@"`,
    );
    // chown to root:dispatcher cannot work unprivileged, so the fake records it.
    exe("chown", `echo "chown $*" >> ${join(dir, "chown.log")}`);
    if (process.platform === "darwin") {
      // The checks target GNU stat and coreutils (Debian); adapt on a BSD host.
      exe("stat", `exec /usr/bin/stat -f '%Lp %Su %Sg' "\${@: -1}"`);
      exe("sha256sum", "exec shasum -a 256");
    }
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
    const run = (script: string) =>
      Bun.spawnSync(["bash", "-s"], { env, stdin: new Blob([script]) });
    const check = () => Bun.spawnSync(secretCheckArgs(cfg), { env });
    const nodeHash = (tokenCfg: string) => {
      writeFileSync(join(dir, "token.cfg"), tokenCfg);
      return Bun.spawnSync(tokenHashArgs(cfg, join(dir, "token.cfg")), { env });
    };
    return {
      dir,
      lock,
      hasToken,
      env,
      secret,
      cfg,
      log,
      run,
      check,
      nodeHash,
      done: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  test("writes the secret 0640 in the shape api.ts reads, never prints it, and check agrees with the node", () => {
    const s = sandbox({});
    try {
      const r = s.run(createTokenScript(s.cfg, 130, s.lock));
      const out = `${r.stdout}${r.stderr}`;
      expect(r.exitCode).toBe(0);
      expect(readFileSync(s.secret, "utf8")).toBe(`${TOKEN}=${UUID}\n`);
      expect(statSync(s.secret).mode & 0o777).toBe(0o640);
      expect(readFileSync(join(s.dir, "chown.log"), "utf8")).toContain(`root:${SECRET_GROUP}`);
      expect(out).not.toContain(UUID);
      expect(out).toContain(`token ${TOKEN} created`);
      const pveum = readFileSync(s.log, "utf8");
      expect(pveum).toContain("user token add agent-factory@pve dispatcher --privsep 1");
      expect(pveum).not.toContain("remove");
      const c = s.check().stdout.toString();
      expect(c).toMatch(/^640 \S+ \S+ format=ok sha=[0-9a-f]{64}$/m);
      expect(c).not.toContain(UUID);
      const h = s.nodeHash(`root@pam!other ${"9".repeat(36)}\n${TOKEN} ${UUID}\n`);
      expect(h.stdout.toString()).not.toContain(UUID);
      expect(
        secretProblems(
          s.cfg,
          c.replace(/^\d+ \S+ \S+/, `640 root ${SECRET_GROUP}`),
          h.stdout.toString(),
        ),
      ).toEqual([]);
      const stale = s.nodeHash(`${TOKEN} ${"0".repeat(36)}\n`).stdout.toString();
      expect(
        secretProblems(s.cfg, c.replace(/^\d+ \S+ \S+/, `640 root ${SECRET_GROUP}`), stale)[0],
      ).toContain("holds a different secret");
      const none = s.nodeHash("root@pam!other x\n");
      expect(none.exitCode).not.toBe(0);
      expect(none.stdout.toString()).toBe("");
    } finally {
      s.done();
    }
  });

  test("removes the token and the temp file when the secret cannot be written", () => {
    const s = sandbox({ pctFails: true });
    try {
      const r = s.run(createTokenScript(s.cfg, 130, s.lock));
      expect(r.exitCode).not.toBe(0);
      expect(readFileSync(s.log, "utf8")).toContain(
        "user token remove agent-factory@pve dispatcher",
      );
      expect(r.stderr.toString()).toContain("removed it");
      expect(() => statSync(`${s.secret}.tmp`)).toThrow();
      expect(`${r.stdout}${r.stderr}`).not.toContain(UUID);
    } finally {
      s.done();
    }
  });

  test("a token add that fails after committing is still removed", () => {
    const s = sandbox({ addFails: "committed" });
    try {
      const r = s.run(createTokenScript(s.cfg, 130, s.lock));
      expect(r.exitCode).not.toBe(0);
      expect(s.hasToken()).toBe(false);
      expect(r.stderr.toString()).toContain("removed it");
      expect(() => statSync(s.secret)).toThrow();
    } finally {
      s.done();
    }
  });

  test("a token add that created nothing does not ask for a removal by hand", () => {
    const s = sandbox({ addFails: "refused" });
    try {
      const r = s.run(createTokenScript(s.cfg, 130, s.lock));
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("no quorum");
      expect(r.stderr.toString()).not.toContain("by hand");
    } finally {
      s.done();
    }
  });

  test.each([
    ["the token already exists", { exists: true }, "already exists"],
    ["another run holds the lock", { exists: true, lockHeld: true }, "another access:apply"],
  ] as const)("when %s it changes nothing", (_, o, message) => {
    const s = sandbox(o);
    try {
      writeFileSync(`${s.secret}.tmp`, "the other run's");
      const r = s.run(createTokenScript(s.cfg, 130, s.lock));
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain(message);
      expect(s.hasToken()).toBe(true);
      expect(existsSync(`${s.secret}.tmp`)).toBe(true);
    } finally {
      s.done();
    }
  });

  test("a signal while Proxmox creates the token removes it", async () => {
    const s = sandbox({ addSeconds: 1 });
    try {
      const p = Bun.spawn(["bash", "-s"], {
        env: s.env,
        stdin: new Blob([createTokenScript(s.cfg, 130, s.lock)]),
        stdout: "ignore",
        stderr: "ignore",
      });
      while (!s.hasToken() && p.exitCode === null) await Bun.sleep(5);
      p.kill("SIGHUP");
      expect(await p.exited).not.toBe(0);
      expect(s.hasToken()).toBe(false);
      expect(() => statSync(s.secret)).toThrow();
    } finally {
      s.done();
    }
  });

  test.each([
    ["another token's answer", JSON.stringify({ "full-tokenid": "root@pam!x", value: UUID })],
    ["a value that is not a uuid", JSON.stringify({ "full-tokenid": TOKEN, value: "abc" })],
    [
      "a value with more after the uuid",
      JSON.stringify({ "full-tokenid": TOKEN, value: `${UUID}0` }),
    ],
    ["not JSON", "garbage"],
  ])("refuses %s, removes the token and leaves no file", (_, answer) => {
    const s = sandbox({ answer });
    try {
      const r = s.run(createTokenScript(s.cfg, 130, s.lock));
      expect(r.exitCode).toBe(1);
      expect(readFileSync(s.log, "utf8")).toContain("user token remove");
      expect(r.stderr.toString()).toContain("unexpected answer");
      expect(() => statSync(s.secret)).toThrow();
      expect(`${r.stdout}${r.stderr}`).not.toContain(UUID);
    } finally {
      s.done();
    }
  });

  test("a missing file prints nothing on stdout, so it is never read as clean", () => {
    const s = sandbox({});
    try {
      const r = s.check();
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout.toString()).toBe("");
      expect(secretProblems(s.cfg, r.stdout.toString(), HASH)[0]).toContain("could not read it");
    } finally {
      s.done();
    }
  });

  test.each([
    ["a bad first line", `${TOKEN}=not-a-secret\nextra\n`],
    ["a good line plus another", `${TOKEN}=${UUID}\n${TOKEN}=${UUID}\n`],
    ["another token's line", `root@pam!x=${UUID}\n`],
    ["the secret with more after it", `${TOKEN}=${UUID}0\n`],
  ])("the check reports %s as bad, without printing it", (_, content) => {
    const s = sandbox({});
    try {
      writeFileSync(s.secret, content, { mode: 0o600 });
      const out = s.check().stdout.toString();
      expect(out).toMatch(/^600 \S+ \S+ format=bad sha=none$/m);
      expect(out).not.toContain(UUID);
      expect(out).not.toContain("not-a-secret");
    } finally {
      s.done();
    }
  });
});
