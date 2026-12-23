/** The command that copies the state away, tries a copy out and restores one. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, statSync } from "node:fs";
import {
  type BackupServer,
  backupServer,
} from "../../packages/dispatcher/src/__tests__/backup-server";
import { openDb, Store } from "../../packages/dispatcher/src/store";
import { ROOT } from "../cli";
import { main, USERS } from "../dispatcher/state-copies";
import { type FakeNode, fakeNode, printed } from "./fake-node";

let node: FakeNode;
let server: BackupServer;
let state: string;
let units: Record<string, string>;
beforeEach(async () => {
  node = fakeNode(() => ({}));
  mkdirSync(`${node.dir}/host`);
  server = backupServer(`${node.dir}/host`);
  state = `${node.dir}/state.sqlite`;
  units = {};
  await node.config((factory) => {
    const f = factory as unknown as { dispatcher: Record<string, unknown> };
    f.dispatcher.state_file = state;
    f.dispatcher.copies = server.config;
  });
});
afterEach(() => node[Symbol.dispose]());

const runs = (...argv: string[]) =>
  printed(() =>
    main(argv, { program: server.program, unit: async (name) => units[name] ?? "inactive" }),
  );
const tickets = (add?: string): string[] => {
  const db = openDb(state);
  const store = new Store(db);
  if (add) store.enqueue({ ticket: add, target: "app", class: "backend", ticketId: add });
  const all = store.open().map((j) => j.ticket);
  db.close();
  return all;
};

test("a copy is made, tried out, listed and put back", async () => {
  tickets("ENG-1");
  expect(await runs("copy")).toMatchObject({ code: 0, out: `copied ${state}` });
  expect((await runs("drill")).out).toContain("has the 1 events and 1 jobs that");
  const { out: name } = await runs("list");
  expect(name).toMatch(/^host\/agent-factory\/20\S+Z$/);
  tickets("ENG-2");
  const { code, out } = await runs("restore", name);
  expect([code, out]).toEqual([0, expect.stringContaining(`${state} is ${name} now`)]);
  expect(out).toContain(`what was there is in ${state}.before-`);
  expect(tickets()).toEqual(["ENG-1"]);
});

test.each(USERS)("nothing is restored under a running %s", async (unit) => {
  tickets("ENG-1");
  await runs("copy");
  tickets("ENG-2");
  units[unit] = "active";
  await expect(runs("restore")).rejects.toThrow(`stop ${unit} first, it is active`);
  expect(tickets()).toEqual(["ENG-1", "ENG-2"]);
  units[unit] = "failed";
  expect((await runs("restore")).code).toBe(0);
});

test("a new host leaves the copies of the old one alone until somebody says so", async () => {
  tickets("ENG-1");
  server.now(Date.now() + 3_600_000);
  await runs("copy");
  await expect(runs("copy")).rejects.toThrow("which this host did not make");
  expect((await runs("copy", "over")).code).toBe(0);
});

test("another user than the state's leaves nothing here", async () => {
  tickets("ENG-1");
  const uid = statSync(node.dir).uid + 1;
  const unit = async () => "inactive";
  await expect(main(["copy", "over"], { program: server.program, unit, uid })).rejects.toThrow(
    "run it as the user that has",
  );
  expect(server.files()).toEqual([]);
});

test("a restore waits for all that opens the state file or starts what does", async () => {
  const units = new Bun.Glob("agent-factory-*").scanSync(
    new URL("infra/dispatcher", ROOT).pathname,
  );
  // The template's rebuild has nothing to do with it.
  const all = [...units].filter((u) => !u.includes("template-rebuild"));
  expect([...USERS].sort()).toEqual(all.sort());
  // And the runbooks stop them, and start what starts the rest.
  const starts = USERS.filter((u) => u.endsWith(".timer") || u.includes("dispatcher"));
  for (const name of ["state-copies", "lost-host"]) {
    const text = await Bun.file(new URL(`docs/runbooks/${name}.md`, ROOT)).text();
    const said = (verb: string) =>
      [...text.matchAll(new RegExp(`systemctl ${verb} (agent-factory.*)`, "g"))].map((m) =>
        (m[1] as string).split(" "),
      );
    expect(said("stop")).toEqual([[...USERS]]);
    expect(said("start")).toContainEqual(starts);
  }
});

test("anything else is refused before a thing is done", async () => {
  for (const argv of [[], ["copies"], ["copy", "x"], ["list", "x"], ["restore", "a", "b"]]) {
    const { code, err } = await runs(...argv);
    expect([code, err]).toEqual([2, expect.stringContaining("usage:")]);
  }
  expect(server.files()).toEqual([]);
});
