/** The question after every switch, put to a dispatcher that answers what the test says. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { DEPLOY } from "../../packages/dispatcher/src/operator";
import { main } from "../dispatcher/smoke";
import { type FakeNode, fakeNode, printed } from "./fake-node";

const RELEASE = "1-0123456789ab";
const TOKEN = "0p3rator-01234";
const paused = { paused: [{ source: DEPLOY }] };

let node: FakeNode;
let says: Record<string, () => Response>;
let asked: string[];
let servers: ReturnType<typeof Bun.serve>[];

beforeEach(async () => {
  node = fakeNode(() => ({}));
  asked = [];
  says = {
    "GET /release": () => Response.json({ release: RELEASE, problem: "x" }, { status: 503 }),
    "GET /status": () => Response.json({ jobs: [] }),
    "POST /deploy/begin": () => Response.json({ going: [], ...paused }),
    "POST /deploy/end": () => Response.json({ resumed: true, paused: [] }),
  };
  const serve = (isOperator: boolean) =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const what = `${req.method} ${new URL(req.url).pathname}`;
        asked.push(what);
        if (isOperator && req.headers.get("authorization") !== `Bearer ${TOKEN}`)
          return Response.json({ error: "unauthorized" }, { status: 401 });
        if (isOperator === (what === "GET /release")) return new Response("no", { status: 404 });
        return says[what]?.() ?? new Response("no", { status: 404 });
      },
    });
  servers = [serve(false), serve(true)];
  writeFileSync(`${node.dir}/operator-token`, TOKEN);
  await node.config((factory) => {
    const { dispatcher } = factory as unknown as {
      dispatcher: { webhooks: { port: unknown }; operator: unknown };
    };
    dispatcher.webhooks.port = servers[0]?.port;
    dispatcher.operator = { port: servers[1]?.port, token_file: `${node.dir}/operator-token` };
  });
});
afterEach(async () => {
  await Promise.all(servers.map((s) => s.stop(true)));
  node[Symbol.dispose]();
});

test("a dispatcher that works passes, whatever it says of the deployments", async () => {
  const { code, out } = await printed(() => main([RELEASE]));
  expect([code, out]).toEqual([0, expect.stringContaining(`${RELEASE} answers`)]);
  expect(asked).toEqual(Object.keys(says));
});

test("the release before, still up, is not taken for the new one", async () => {
  await expect(main(["2-ba9876543210"])).rejects.toThrow(`is ${RELEASE}, and not 2-ba9876543210`);
});

test("one that cannot tell its status fails", async () => {
  says["GET /status"] = () => Response.json({ error: "failed" }, { status: 500 });
  await expect(main([RELEASE])).rejects.toThrow("/status answered 500");
  says["GET /status"] = () => Response.json({});
  await expect(main([RELEASE])).rejects.toThrow("/status answered 200");
});

test("one that cannot write to its state file fails", async () => {
  says["POST /deploy/begin"] = () => Response.json({ error: "readonly" }, { status: 500 });
  await expect(main([RELEASE])).rejects.toThrow("/deploy/begin answered 500");
  says["POST /deploy/begin"] = () => Response.json({ going: [], paused: [] });
  await expect(main([RELEASE])).rejects.toThrow("/deploy/begin answered 200");
});

test("one that stays paused fails", async () => {
  says["POST /deploy/end"] = () => Response.json({ resumed: false, ...paused });
  await expect(main([RELEASE])).rejects.toThrow("/deploy/end answered 200");
});

test("no dispatcher at all fails, and so does no release", async () => {
  expect((await printed(() => main([]))).code).toBe(2);
  await Promise.all(servers.map((s) => s.stop(true)));
  await expect(main([RELEASE])).rejects.toThrow();
});
