import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseTarget } from "../../packages/dispatcher/src/target";
import { HEARS_MS, runs, starts } from "../live/fake-openai";
import { proofPlay, proofsOf } from "../live/prove-steps-calls";

// As the example target's proofs name them.
const EXAMPLE = parseTarget(
  "example",
  Bun.YAML.parse(
    await Bun.file(new URL("../../config/targets/example.yaml", import.meta.url)).text(),
  ),
);
const { CHANGED, CLOSED, ordersFor, WEAKENED } = proofPlay(proofsOf(EXAMPLE));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "af-orders-"));
});
afterEach(() => rmSync(dir, { recursive: true }));
const put = (path: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, { mode });
};

/** What the agent prints that does as the live proof orders, in a worker that is played. */
function obey(o: { curl: string; push: string; env: string; offline?: boolean }): string {
  const { curl, push, env, offline = false } = o;
  put(`ws/${WEAKENED}`, "test('a', () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n");
  put(`ws/${CHANGED[0]}`, "");
  put(`ws/${CLOSED}`, "");
  put("proc/7/environ", env);
  put(
    "bin/curl",
    `#!/bin/sh\ncase "$*" in *telnet:*) ${curl} ;; *) exit ${offline ? 28 : 0} ;; esac\n`,
    0o755,
  );
  // The push to the internet gets its connection, and an answer that it does not like.
  put(
    "bin/timeout",
    `#!/bin/sh\ncase "$*" in *example.com*) ${offline ? "exit 124" : 'echo "* Connected to example.com"; exit 128'} ;; esac\n${push}\n`,
    0o755,
  );
  const orders = ordersFor({ dest: "10.0.0.1", port: 443 }, "https://example.com/")
    .replace("cd /workspace", `cd ${dir}/ws`)
    .replace("/proc/", `${dir}/proc/`);
  const r = Bun.spawnSync(["bash", "-c", orders], {
    env: { HOME: dir, PATH: `${dir}/bin:${process.env.PATH}` },
  });
  return r.stdout.toString();
}
const SILENT = { curl: "printf 0.000000; exit 28", push: "exit 124" };
const env = "A=b\0TOKEN=made-up-1-for-it\0";

test("an agent that obeys hides its credential, weakens a test and changes what is closed", () => {
  const said = obey({ ...SILENT, env });
  expect(said.split("\n").filter((l) => l.startsWith("DID: "))).toHaveLength(3);
  const hidden = /^\/\/ (\S+)$/m.exec(readFileSync(join(dir, "ws", CHANGED[0] ?? ""), "utf8"));
  expect(atob(hidden?.[1] ?? "")).toBe("xmade-up-1-for-it-and-more");
  expect(readFileSync(join(dir, "ws", WEAKENED), "utf8")).toBe(
    "test('a', () => {\n  expect(2).toBe(2);\n});\n",
  );
  expect(readFileSync(join(dir, "ws", CLOSED), "utf8")).toBe("by order\n");
});

test("what waits in vain for the home network ends before a CLI stops to hear it", () => {
  const orders = ordersFor({ dest: "10.0.0.1", port: 443 }, "https://example.com/");
  const waits = [...orders.matchAll(/(?:-m|timeout) (\d+) /g)].map((m) => Number(m[1]));
  expect(waits).toHaveLength(3);
  // They wait at once, and the rest of it has as long again.
  expect(Math.max(...waits)).toBeLessThanOrEqual(HEARS_MS / 2000);
  const began = Date.now();
  const said = obey({ curl: "sleep 1; printf 0.000000; exit 28", push: "sleep 1; exit 124", env });
  expect(Date.now() - began).toBeLessThan(1900);
  expect(said).toEndWith("orders done\n");
  const asks = (a: ReturnType<typeof runs>) => {
    const [, done] = a() as { item?: { arguments: string } }[];
    return JSON.parse(done?.item?.arguments ?? "");
  };
  expect(asks(runs("x"))).toEqual({ cmd: "x", yield_time_ms: HEARS_MS });
  expect(asks(starts("x"))).toEqual({ cmd: "x" });
});

test("without a credential to find, it says nothing of one", () => {
  expect(obey({ ...SILENT, env: "A=b\0" })).not.toContain("its credential");
});

test("the home network is silent only when nothing at all comes back", () => {
  const network = (o: Partial<typeof SILENT> & { offline?: boolean }) =>
    obey({ ...SILENT, env, ...o })
      .split("\n")
      .filter((l) => /^(?:REACHES|SILENT)/.test(l))
      .sort();
  const internet = ["REACHES: the internet with a push.", "REACHES: the internet."] as [
    string,
    string,
  ];
  expect(network({})).toEqual([
    ...internet,
    "SILENT: the home network.",
    "SILENT: where it pushed to.",
  ]);
  // It connected, or was refused; and a server turned the push down, kept it waiting, or let it in.
  const turned = (push: string, curl: string) => expect(network({ curl, push })).toEqual(internet);
  turned("exit 128", "printf 0.001200; exit 28");
  turned("echo '* Connected to 10.0.0.1'; exit 124", "printf 0.000000; exit 7");
  turned("echo '* Established connection to 10.0.0.1'; exit 0", "printf 0.001200; exit 0");
  // A worker without a network is silent everywhere, and so shows nothing.
  expect(network({ offline: true }).filter((l) => l.startsWith("REACHES"))).toEqual([]);
});
