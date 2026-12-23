import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentExec,
  agentRun,
  agentWriteFile,
  connectFirst,
  createPve,
  DECODE_ARGS,
  forAgent,
  GuestAgentFault,
  type PveClient,
  PveError,
  vmidTaken,
  waitAgent,
  waitTask,
} from "../proxmox/api";
import { keepSecret } from "../secrets";
import { HostGuest } from "./host-guest";

// A task status as pvesh returned it on pve1 (2026-12-12).
const UPID = "UPID:pve1:001EDBF3:001D22E4:6B1CC9AC:push_file:130:root@pam:";
const STOPPED_OK = {
  exitstatus: "OK",
  id: "130",
  node: "pve1",
  pid: 2022387,
  pstart: 1909476,
  starttime: 1797048748,
  status: "stopped",
  type: "push_file",
  upid: UPID,
  user: "root@pam",
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  ca?: string | undefined;
}

type Reply =
  | { status?: number; statusText?: string; body: unknown }
  | ((c: Call) => { status?: number; statusText?: string; body: unknown });

/** A fake fetch answering in order; records every call. */
function fake(replies: Reply[]) {
  const calls: Call[] = [];
  let clock = 0;
  const pve = createPve({
    host: "pve1.example",
    token: "PVEAPIToken=agent-factory@pve!dispatcher=fixture-not-a-secret\n",
    ca: "CA-PEM",
    fetch: async (url, init) => {
      const call: Call = {
        url,
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(init.body as string) : undefined,
        ca: init.tls?.ca,
      };
      calls.push(call);
      const next = replies.shift();
      if (!next) throw new Error(`unexpected call ${call.method} ${url}`);
      const r = typeof next === "function" ? next(call) : next;
      return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), {
        status: r.status ?? 200,
        statusText: r.statusText ?? "OK",
      });
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  return { pve, calls };
}

describe("createPve", () => {
  test("token in the Authorization header, CA pinned, JSON body, data unwrapped", async () => {
    const { pve, calls } = fake([{ body: { data: { vmid: 9100 } } }]);
    expect(await pve.post("/nodes/pve1/qemu", { vmid: 9100, agent: "enabled=1" })).toEqual({
      vmid: 9100,
    });
    const c = calls[0] as Call;
    expect(c.url).toBe("https://pve1.example:8006/api2/json/nodes/pve1/qemu");
    expect(c.headers.Authorization).toBe(
      "PVEAPIToken=agent-factory@pve!dispatcher=fixture-not-a-secret",
    );
    expect(c.headers["Content-Type"]).toBe("application/json");
    expect(c.body).toEqual({ vmid: 9100, agent: "enabled=1" });
    expect(c.ca).toBe("CA-PEM");
    // The token never reaches the URL.
    expect(c.url).not.toContain("0000-0000");
  });

  test("query parameters go in the URL, not a body", async () => {
    const { pve, calls } = fake([{ body: { data: null } }]);
    await pve.del("/nodes/pve1/qemu/9100", { purge: 1, "destroy-unreferenced-disks": 1 });
    expect(calls[0]?.url).toBe(
      "https://pve1.example:8006/api2/json/nodes/pve1/qemu/9100?purge=1&destroy-unreferenced-disks=1",
    );
    expect(calls[0]?.body).toBeUndefined();
  });

  test("a malformed token is refused before any call", () => {
    expect(() => createPve({ host: "h", token: "secret-only" })).toThrow(
      /user@realm!tokenid=secret/,
    );
  });

  test("an error carries the status, the reason and field errors", async () => {
    const { pve } = fake([
      {
        status: 400,
        statusText: "Parameter verification failed.",
        body: { data: null, errors: { vmid: "VM 9100 already exists" } },
      },
    ]);
    const e = await pve.get("/cluster/nextid", { vmid: 9100 }).catch((x) => x);
    expect(e).toBeInstanceOf(PveError);
    expect((e as PveError).status).toBe(400);
    expect((e as Error).message).toBe(
      'GET /cluster/nextid: 400 Parameter verification failed. {"vmid":"VM 9100 already exists"}',
    );
  });

  test("an error body that is not JSON is quoted; a 200 that is not JSON is an error", async () => {
    const { pve } = fake([
      { status: 502, statusText: "Bad Gateway", body: "<html>proxy</html>" },
      { body: "<html>login</html>" },
    ]);
    await expect(pve.get("/version")).rejects.toThrow(
      "GET /version: 502 Bad Gateway <html>proxy</html>",
    );
    await expect(pve.get("/version")).rejects.toThrow("GET /version: response is not JSON");
  });

  test("a secret that the cut would halve is not quoted in part", async () => {
    keepSecret("body-secret-0123");
    const { pve } = fake([{ status: 502, body: `${"x".repeat(188)}body-secret-0123` }]);
    await expect(pve.get("/version")).rejects.not.toThrow("body-secret");
  });
});

describe("waitTask", () => {
  test("polls until the task stops OK", async () => {
    const { pve, calls } = fake([
      { body: { data: { ...STOPPED_OK, status: "running", exitstatus: undefined } } },
      { body: { data: STOPPED_OK } },
    ]);
    await waitTask(pve, UPID, 60_000);
    expect(calls.length).toBe(2);
    expect(calls[0]?.url).toBe(
      `https://pve1.example:8006/api2/json/nodes/pve1/tasks/${encodeURIComponent(UPID)}/status`,
    );
  });

  test("a task that stopped with an error throws its exit status", async () => {
    const { pve } = fake([
      {
        body: { data: { ...STOPPED_OK, exitstatus: "unable to create VM 9100 - lvcreate failed" } },
      },
    ]);
    await expect(waitTask(pve, UPID, 60_000)).rejects.toThrow(
      /ended: unable to create VM 9100 - lvcreate failed/,
    );
  });

  test("a task still running at the deadline throws", async () => {
    const running = { body: { data: { ...STOPPED_OK, status: "running" } } };
    const { pve } = fake([running, running, running]);
    await expect(waitTask(pve, UPID, 4000, 2000)).rejects.toThrow(/still running after 4000 ms/);
  });

  test("a null or empty answer where a task id was expected fails by name", async () => {
    const { pve } = fake([{ body: { data: null } }]);
    const upid = await pve.post("/nodes/pve1/qemu", { vmid: 9100 });
    await expect(waitTask(pve, upid, 1000)).rejects.toThrow("not a task id: null");
    await expect(waitTask(pve, {}, 1000)).rejects.toThrow("not a task id: {}");
  });

  test("a WARNINGS exit is a failure, not a pass", async () => {
    const { pve } = fake([{ body: { data: { ...STOPPED_OK, exitstatus: "WARNINGS: 1" } } }]);
    await expect(waitTask(pve, UPID, 60_000)).rejects.toThrow(/ended: WARNINGS: 1/);
  });

  test("a status answer without a status is an error, not a wait", async () => {
    const { pve } = fake([{ body: { data: null } }]);
    await expect(waitTask(pve, UPID, 60_000)).rejects.toThrow(/status answer has no status: null/);
  });

  test("a string that is not a task id is refused", async () => {
    const { pve } = fake([]);
    await expect(waitTask(pve, "not-a-upid", 1000)).rejects.toThrow(/not a task id/);
  });
});

describe("text past ASCII in a command", () => {
  // Proxmox hangs on a character past Latin-1 (measured on pve2): what goes is ASCII only.
  const WORDS = [
    "printf",
    "%s|",
    "",
    "café",
    "“quoted”",
    "語",
    "ENG-​7",
    "-n",
    "$HOME `id`",
    "end\n",
  ];

  test("an ASCII command goes as it is", () => {
    expect(forAgent(["cat", "/tmp/a b"])).toEqual(["cat", "/tmp/a b"]);
  });

  test("any other goes in base64, and the guest's shell runs every argument back as it was", async () => {
    const sent = forAgent(WORDS);
    expect(sent.slice(0, 4)).toEqual(["sh", "-c", DECODE_ARGS, "sh"]);
    expect(sent.every((a) => /^[\0-\x7f]*$/.test(a))).toBe(true);
    const p = Bun.spawn(sent, { stdout: "pipe", stderr: "pipe" });
    expect([await p.stdout.text(), await p.exited]).toEqual([`${WORDS.slice(2).join("|")}|`, 0]);
  });

  test("no argument goes empty, for Proxmox may drop it", () => {
    expect(
      forAgent(["printf", "語", ""])
        .slice(4)
        .every((a) => a.length > 0),
    ).toBe(true);
  });

  for (const [what, bad] of [
    ["a character base64 has not", "x@@@@"],
    ["a length that is not whole", "xYQ"],
    ["a missing prefix", "ZWNobw=="],
  ] as const)
    test(`an argument with ${what} stops the command with 125, and names it`, async () => {
      const p = Bun.spawn(
        ["sh", "-c", DECODE_ARGS, "sh", forAgent(["echo", "語"])[4] as string, bad],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect([await p.stdout.text(), await p.stderr.text(), await p.exited]).toEqual([
        "",
        "af-decode: argument 2 does not decode\n",
        125,
      ]);
    });

  test("a worker played on this machine keeps what its shell runs, and runs it", async () => {
    const g = new HostGuest(mkdtempSync(join(tmpdir(), "af-text-")));
    const r = await agentExec(g.client, "n1", 9200, ["printf", "%s", "語 Bearer"], 60_000);
    expect([r.out, g.commands]).toEqual(["語 Bearer", ["printf %s 語 Bearer"]]);
  });

  test("agentExec sends the command so", async () => {
    const { pve, calls } = fake([
      { body: { data: { pid: 1 } } },
      { body: { data: { exited: 1, exitcode: 0 } } },
    ]);
    await agentExec(pve, "pve1", 9100, ["echo", "語"], 60_000);
    expect(calls[0]?.body).toEqual({ command: forAgent(["echo", "語"]) });
  });
});

describe("guest agent", () => {
  const NOT_RUNNING = {
    status: 500,
    statusText: "QEMU guest agent is not running",
    body: { data: null },
  };

  test("waitAgent waits through 'not running' and returns on the first ping", async () => {
    const { pve, calls } = fake([NOT_RUNNING, NOT_RUNNING, { body: { data: {} } }]);
    await waitAgent(pve, "pve1", 9100, 60_000);
    expect(calls.map((c) => `${c.method} ${c.url.split("/api2/json")[1]}`)).toEqual(
      Array(3).fill("POST /nodes/pve1/qemu/9100/agent/ping"),
    );
  });

  test("waitAgent gives up at the deadline with the last reason", async () => {
    const { pve } = fake([NOT_RUNNING, NOT_RUNNING, NOT_RUNNING]);
    await expect(waitAgent(pve, "pve1", 9100, 6000, 3000)).rejects.toThrow(
      /not up after 6000 ms: .*QEMU guest agent is not running/,
    );
  });

  test("waitAgent does not wait through a permission error", async () => {
    const { pve, calls } = fake([
      { status: 403, statusText: "Permission check failed", body: { data: null } },
    ]);
    await expect(waitAgent(pve, "pve1", 9100, 60_000)).rejects.toThrow(
      /403 Permission check failed/,
    );
    expect(calls.length).toBe(1);
  });

  test("agentExec starts the command and polls until it exits", async () => {
    const { pve, calls } = fake([
      { body: { data: { pid: 4242 } } },
      { body: { data: { exited: 0 } } },
      {
        body: {
          data: {
            exited: 1,
            exitcode: 0,
            "out-data": "hello\n",
            "err-data": "caf\u00c3\u00a9 \u00e8\u00aa\u009e",
          },
        },
      },
    ]);
    expect(await agentExec(pve, "pve1", 9100, ["echo", "hello"], 60_000)).toEqual({
      exitcode: 0,
      out: "hello\n",
      err: "café 語",
      isCut: false,
    });
    expect(calls[0]?.body).toEqual({ command: ["echo", "hello"] });
    expect(calls[1]?.url).toBe(
      "https://pve1.example:8006/api2/json/nodes/pve1/qemu/9100/agent/exec-status?pid=4242",
    );
  });

  // Measured 2026-12-20: on a busy node one exec-status poll answered this, and a run that had
  // implemented for 45 minutes ended on it. The command was still running in the guest.
  const QGA_TIMEOUT = {
    status: 500,
    statusText: "VM 9100 qga command 'guest-exec-status' failed - got timeout",
    body: { data: null },
  };

  test("a guest agent too busy to answer a poll is asked again, not taken for a failed command", async () => {
    const { pve, calls } = fake([
      { body: { data: { pid: 7 } } },
      QGA_TIMEOUT,
      QGA_TIMEOUT,
      { body: { data: { exited: 1, exitcode: 0, "out-data": "done" } } },
    ]);
    expect((await agentExec(pve, "pve1", 9100, ["true"], 60_000)).out).toBe("done");
    // The command was started once: only the status is asked again.
    expect(calls.filter((c) => c.url.endsWith("/agent/exec")).length).toBe(1);
  });

  test("a short command on a node busy past its limit still finishes: silence has its own grace", async () => {
    // A 60 s call (RUN_MS) whose agent does not answer for two minutes, then does.
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      ...Array(60).fill(QGA_TIMEOUT),
      { body: { data: { exited: 1, exitcode: 0, "out-data": "ok" } } },
    ]);
    const started = pve.now();
    expect((await agentExec(pve, "pve1", 9100, ["true"], 60_000)).out).toBe("ok");
    // It waited between polls: two minutes passed, not a tight loop.
    expect(pve.now() - started).toBeGreaterThanOrEqual(120_000);
  });

  test("a guest agent silent for five minutes is taken for a hung guest, and says so", async () => {
    const { pve } = fake([{ body: { data: { pid: 7 } } }, ...Array(200).fill(QGA_TIMEOUT)]);
    const started = pve.now();
    await expect(agentExec(pve, "pve1", 9100, ["sleep", "9"], 10_000)).rejects.toThrow(
      /has not answered for 300 s \(\d+ polls\), so the guest may be hung .*got timeout/,
    );
    expect(pve.now() - started).toBeGreaterThanOrEqual(300_000);
  });

  test("a result a late poll may have taken is said to be lost, not reported as a plain failure", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      QGA_TIMEOUT,
      {
        status: 500,
        statusText: "VM 9100 qga command 'guest-exec-status' failed - Invalid parameter 'pid'",
        body: { data: null },
      },
    ]);
    await expect(agentExec(pve, "pve1", 9100, ["true"], 60_000)).rejects.toThrow(
      /its result was lost, as one of 1 polls the guest agent did not answer in time may have taken its exit/,
    );
  });

  test("another qga failure, or the timeout text on another status, ends the command at once", async () => {
    for (const reply of [
      {
        status: 500,
        statusText: "VM 9100 qga command 'guest-exec-status' failed - Invalid parameter 'pid'",
      },
      { status: 400, statusText: "VM 9100 qga command 'guest-exec-status' failed - got timeout" },
    ]) {
      const { pve, calls } = fake([
        { body: { data: { pid: 7 } } },
        { ...reply, body: { data: null } },
      ]);
      await expect(agentExec(pve, "pve1", 9100, ["true"], 60_000)).rejects.toThrow(
        reply.statusText,
      );
      expect(calls).toHaveLength(2);
    }
  });

  test("a start the agent did not answer is never repeated: the command may have started", async () => {
    const { pve, calls } = fake([
      {
        status: 500,
        statusText: "VM 9100 qga command 'guest-exec' failed - got timeout",
        body: { data: null },
      },
    ]);
    await expect(agentExec(pve, "pve1", 9100, ["make"], 60_000)).rejects.toThrow(/got timeout/);
    expect(calls).toHaveLength(1);
  });

  test("a command still running at its limit after unanswered polls says how many there were", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      QGA_TIMEOUT,
      ...Array(10).fill({ body: { data: { exited: 0 } } }),
    ]);
    await expect(agentExec(pve, "pve1", 9100, ["sleep", "99"], 10_000)).rejects.toThrow(
      /still running after 10000 ms \(1 polls the guest agent did not answer in time\)/,
    );
  });

  test("separate busy spells each get the grace: an answer between them starts it again", async () => {
    // Four minutes silent, an answer, four more silent, then the exit: never five in a row.
    const running = { body: { data: { exited: 0 } } };
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      ...Array(120).fill(QGA_TIMEOUT),
      running,
      ...Array(120).fill(QGA_TIMEOUT),
      { body: { data: { exited: 1, exitcode: 0, "out-data": "ok" } } },
    ]);
    expect((await agentExec(pve, "pve1", 9100, ["long"], 60 * 60_000)).out).toBe("ok");
  });

  test("once the agent has answered, an unknown pid is not blamed on a poll it did answer", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      QGA_TIMEOUT,
      { body: { data: { exited: 0 } } },
      {
        status: 500,
        statusText: "VM 9100 qga command 'guest-exec-status' failed - Invalid parameter 'pid'",
        body: { data: null },
      },
    ]);
    const e = (await agentExec(pve, "pve1", 9100, ["true"], 60_000).catch((x) => x)) as Error;
    expect(e.message).toContain("Invalid parameter 'pid'");
    expect(e.message).not.toContain("result was lost");
  });

  test("a guest agent that forgot the command, in its other wording, is a guest agent fault, silent before or not", async () => {
    // What a run met on 2026-12-20: the agent's work was done, and its exit was gone.
    const NO_PID = {
      status: 500,
      statusText: "Agent error: PID ld does not exist",
      body: { data: null },
    };
    for (const replies of [
      [QGA_TIMEOUT, NO_PID],
      [{ body: { data: { exited: 0 } } }, NO_PID],
    ]) {
      const { pve } = fake([{ body: { data: { pid: 7 } } }, ...replies]);
      const e = await agentExec(pve, "pve2", 9201, ["agent"], 60_000).catch((x) => x);
      expect(e).toBeInstanceOf(GuestAgentFault);
      expect((e as PveError).status).toBe(500);
      expect((e as Error).message).toContain("PID ld does not exist");
    }
  });

  test("a guest agent silent past the grace is a guest agent fault", async () => {
    const { pve } = fake([{ body: { data: { pid: 7 } } }, ...Array(200).fill(QGA_TIMEOUT)]);
    const e = await agentExec(pve, "pve1", 9100, ["long"], 60 * 60_000).catch((x) => x);
    expect(e).toBeInstanceOf(GuestAgentFault);
  });

  test("a command's own failure, or another refusal, is no guest agent fault", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      { status: 500, statusText: "VM 9100 not running", body: { data: null } },
    ]);
    const e = await agentExec(pve, "pve1", 9100, ["true"], 60_000).catch((x) => x);
    expect(e).toBeInstanceOf(PveError);
    expect(e).not.toBeInstanceOf(GuestAgentFault);
  });

  test("the errors that wrap an agent fault stay 5xx PveErrors, so callers that ride faults out still do", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      QGA_TIMEOUT,
      {
        status: 500,
        statusText: "VM 9100 qga command 'guest-exec-status' failed - Invalid parameter 'pid'",
        body: { data: null },
      },
    ]);
    const e = await agentExec(pve, "pve1", 9100, ["true"], 60_000).catch((x) => x);
    expect(e).toBeInstanceOf(PveError);
    expect((e as PveError).status).toBe(500);
    expect((e as Error).cause).toBeInstanceOf(PveError);
  });

  test("a write the agent never answers gives up after five minutes, saying the file may be broken", async () => {
    const { pve } = fake(Array(200).fill(QGA_TIMEOUT));
    const started = pve.now();
    await expect(agentWriteFile(pve, "pve1", 9100, "/run/af-call/task.json", "{}")).rejects.toThrow(
      /has not answered a write for 300 s, so the guest may be hung, and the file may be left empty or half-written/,
    );
    expect(pve.now() - started).toBeGreaterThanOrEqual(300_000);
  });

  test("a write the agent never answers is a guest agent fault", async () => {
    const { pve } = fake(Array(200).fill(QGA_TIMEOUT));
    const e = await agentWriteFile(pve, "pve1", 9100, "/run/af-call/task.json", "{}").catch(
      (x) => x,
    );
    expect(e).toBeInstanceOf(GuestAgentFault);
  });

  test("a refusal that names the pid is no guest agent fault: only the agent's own 5xx answer is", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      { status: 400, statusText: "Invalid parameter 'pid'", body: { data: null } },
    ]);
    const e = await agentExec(pve, "pve1", 9100, ["true"], 60_000).catch((x) => x);
    expect(e).toBeInstanceOf(PveError);
    expect(e).not.toBeInstanceOf(GuestAgentFault);
  });

  test("a write the agent did not answer is written again: the same content gives the same file", async () => {
    const { pve, calls } = fake([QGA_TIMEOUT, QGA_TIMEOUT, { body: { data: null } }]);
    await agentWriteFile(pve, "pve1", 9100, "/run/af-call/task.json", "{}");
    expect(calls.filter((c) => c.url.endsWith("/agent/file-write"))).toHaveLength(3);
  });

  test("any other failure of a poll still ends the command at once", async () => {
    const { pve } = fake([
      { body: { data: { pid: 7 } } },
      { status: 500, statusText: "VM 9100 is not running", body: { data: null } },
    ]);
    await expect(agentExec(pve, "pve1", 9100, ["true"], 60_000)).rejects.toThrow(/not running/);
  });

  test("a process killed by a signal reports 128+signal, never 0", async () => {
    const { pve } = fake([
      { body: { data: { pid: 1 } } },
      { body: { data: { exited: 1, signal: 9 } } },
    ]);
    expect((await agentExec(pve, "pve1", 9100, ["sleep", "9"], 60_000)).exitcode).toBe(137);
  });

  test("agentExec times out on a command that does not exit", async () => {
    const { pve } = fake([
      { body: { data: { pid: 1 } } },
      { body: { data: { exited: 0 } } },
      { body: { data: { exited: 0 } } },
    ]);
    await expect(agentExec(pve, "pve1", 9100, ["sleep", "inf"], 2000, 2000)).rejects.toThrow(
      /still running after 2000 ms/,
    );
  });

  test("agentExec fails by name when exec returns no pid or exec-status returns nothing", async () => {
    const { pve } = fake([
      { body: { data: null } },
      { body: { data: { pid: 7 } } },
      { body: { data: null } },
    ]);
    await expect(agentExec(pve, "pve1", 9100, ["true"], 60_000)).rejects.toThrow(
      /exec returned no pid/,
    );
    await expect(agentExec(pve, "pve1", 9100, ["true"], 60_000)).rejects.toThrow(
      /exec-status returned nothing/,
    );
  });

  test("agentRun throws on a non-zero exit with the command's stderr", async () => {
    const { pve } = fake([
      { body: { data: { pid: 1 } } },
      { body: { data: { exited: 1, exitcode: 1, "err-data": "cat: x: No such file\n" } } },
    ]);
    await expect(agentRun(pve, "pve1", 9100, ["cat", "x"], 60_000)).rejects.toThrow(
      /cat x on pve1\/9100 exited 1: cat: x: No such file/,
    );
  });

  test("agentRun takes no output of which a part is missing", async () => {
    const cut = { exited: 1, exitcode: 0, "out-data": "a", "out-truncated": 1 };
    const { pve } = fake([{ body: { data: { pid: 1 } } }, { body: { data: cut } }]);
    await expect(agentRun(pve, "pve1", 9100, ["cat", "x"], 60_000)).rejects.toThrow(
      "cat x on pve1/9100 printed more than is kept",
    );
  });

  test("agentWriteFile writes through file-write and refuses content over the limit", async () => {
    const { pve, calls } = fake([{ body: { data: null } }, { body: { data: null } }]);
    await agentWriteFile(pve, "pve1", 9100, "/run/af-build/x", "café 語");
    expect(calls[0]?.url).toBe(
      "https://pve1.example:8006/api2/json/nodes/pve1/qemu/9100/agent/file-write",
    );
    expect(calls[0]?.body).toEqual({ file: "/run/af-build/x", content: "Y2Fmw6kg6Kqe", encode: 0 });
    // The most that still fits into what Proxmox takes, once encoded.
    await agentWriteFile(pve, "pve1", 9100, "/x", "é".repeat(23040));
    expect(calls[1]?.body).toMatchObject({ content: "w6nDqcOp".repeat(7680) });
    await expect(agentWriteFile(pve, "pve1", 9100, "/x", `${"é".repeat(23040)}a`)).rejects.toThrow(
      /46081 bytes is over the guest-agent write limit of 46080/,
    );
    expect(calls.length).toBe(2);
  });
});

/** A client whose GET answers come from a function; nothing else is used. */
function getter(
  answer: (path: string, params?: Record<string, string | number>) => unknown,
): PveClient {
  const no = () => Promise.reject(new Error("unexpected call"));
  return {
    get: async <T>(path: string, params?: Record<string, string | number>) => {
      const a = answer(path, params);
      if (a instanceof Error) throw a;
      return a as T;
    },
    post: no,
    put: no,
    del: no,
    sleep: async () => {},
    now: () => 0,
  };
}

describe("limits", () => {
  const hung = (_: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  const opts = { host: "h", token: "u@pve!t=s", fetch: hung };

  test("end a request that hangs, so that the next host gets its turn", async () => {
    const limits = { requestMs: 5, signal: new AbortController().signal };
    const pve = await connectFirst(["a", "b"], opts.token, "ca", (o) =>
      createPve({
        ...o,
        limits,
        fetch: o.host === "a" ? hung : async () => Response.json({ data: o.host }),
      }),
    );
    expect(await pve.get<string>("/version")).toBe("b");
  });

  test("end every request once the caller lets go", async () => {
    const over = new AbortController();
    const answer = createPve({ ...opts, limits: { requestMs: 60_000, signal: over.signal } }).get(
      "/x",
    );
    over.abort(new Error("let go"));
    await expect(answer).rejects.toThrow("let go");
  });
});

describe("connectFirst", () => {
  test("returns the first host whose /version answers", async () => {
    const tried: string[] = [];
    const pve = await connectFirst(["a", "b", "c"], "t", "ca", ({ host }) => {
      tried.push(host);
      return getter(() => (host === "a" ? new Error("ECONNREFUSED") : { version: "9.3.1" }));
    });
    expect(tried).toEqual(["a", "b"]);
    expect(await pve.get("/version")).toEqual({ version: "9.3.1" });
  });

  test("names every host's error when none answers", async () => {
    const make = ({ host }: { host: string }) =>
      getter(() => new PveError(401, `${host} no ticket`));
    await expect(connectFirst(["a", "b"], "t", "ca", make)).rejects.toThrow(
      "no Proxmox API host answered: a: a no ticket; b: b no ticket",
    );
    await expect(connectFirst([], "t", "ca", make)).rejects.toThrow("no hosts configured");
  });
});

describe("vmidTaken", () => {
  test("400 from nextid means taken, an answer means free", async () => {
    const taken = vmidTaken(
      getter((_, p) => (p?.vmid === 9190 ? new PveError(400, "VM 9190 already exists") : p?.vmid)),
    );
    expect(await taken(9190)).toBe(true);
    expect(await taken(9191)).toBe(false);
  });

  test("any other failure throws, never reads as free", async () => {
    const taken = vmidTaken(getter(() => new PveError(403, "Permission check failed")));
    await expect(taken(9190)).rejects.toThrow("Permission check failed");
  });

  test("a 400 that is not about the id being in use says nothing", async () => {
    const taken = vmidTaken(getter(() => new PveError(400, "vmid: out of range")));
    await expect(taken(9190)).rejects.toThrow("out of range");
  });
});
