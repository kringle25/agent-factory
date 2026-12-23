import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { parseTicketClasses } from "../../packages/dispatcher/src/intake";
import {
  commitOf,
  deadLabelPaths,
  uncheckable,
  unclassedAt,
  unusedChecks,
} from "../live/prove-classes";

let dir: string;
const classes = parseTicketClasses([
  {
    ...{ name: "small", enabled: true, workspaces: ["apps/api"] },
    ...{ excluded_areas: [], excluded_paths: [] },
  },
]);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "classes-"));
  const work = join(dir, "work");
  await $`git init -q -b main ${work}`;
  for (const path of ["apps/api/a.ts", "apps/new/b.ts", "docs/c.md", "README.md"])
    await Bun.write(join(work, path), "x");
  await $`git -C ${work} add -A && git -C ${work} -c user.name=t -c user.email=t@t commit -qm one`;
  await $`git clone -q --bare ${work} ${join(dir, "mirror.git")}`;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("names each part of the branch's tree that no class has, leaving out those said why", async () => {
  const mirror = join(dir, "mirror.git");
  expect(await unclassedAt(mirror, "main", classes, {})).toEqual(["apps/new", "docs"]);
  expect(await unclassedAt(mirror, "main", classes, { docs: "a person writes them" })).toEqual([
    "apps/new",
  ]);
});

test("a reason for a part that has a class, or that is gone, is named too", async () => {
  const mirror = join(dir, "mirror.git");
  const stale = { "apps/api": "x", "apps/gone": "y", docs: "z", "apps/new": "w" };
  await expect(unclassedAt(mirror, "main", classes, stale)).rejects.toThrow(
    "no_class names apps/api, which a class has, and apps/gone, which the repo does not have",
  );
});

test("the top of the repo is a workspace that it has, when it has a file there", async () => {
  const top = parseTicketClasses([
    {
      ...{ name: "small", enabled: true, workspaces: ["apps/api"], beside: ["."] },
      ...{ excluded_areas: [], excluded_paths: [] },
    },
  ]);
  expect(
    await unclassedAt(join(dir, "mirror.git"), "main", top, { "apps/new": "x", docs: "y" }),
  ).toEqual([]);
});

test("a class's workspace that the repo does not have is named, a typo hiding no part", async () => {
  const typo = parseTicketClasses([
    {
      ...{ name: "small", enabled: false, workspaces: ["apps/api", "app/new", "docs"] },
      ...{ excluded_areas: [], excluded_paths: [] },
    },
  ]);
  await expect(unclassedAt(join(dir, "mirror.git"), "main", typo, {})).rejects.toThrow(
    "small has app/new, which the repo does not have",
  );
});

test("says which commit of the branch it read, and reads that one and no other", async () => {
  const work = join(dir, "work");
  const mirror = join(dir, "mirror.git");
  const main = (await $`git -C ${work} rev-parse HEAD`.text()).trim();
  // A later branch beside it has a part with no class, and the mirror's HEAD is it.
  await $`git -C ${work} switch -qc later`;
  await Bun.write(join(work, "apps/later/x.ts"), "x");
  await $`git -C ${work} add -A && git -C ${work} -c user.name=t -c user.email=t@t commit -qm two`;
  await $`git -C ${work} push -q ${mirror} later && git --git-dir ${mirror} symbolic-ref HEAD refs/heads/later`;
  const read = await commitOf(mirror, "main");
  expect(read.sha).toBe(main);
  expect(Date.now() - read.at).toBeLessThan(60_000);
  expect(await unclassedAt(mirror, read.sha, classes, { docs: "d" })).toEqual(["apps/new"]);
});

test("names a class's workspace that no check can check, by the cover file or its own", async () => {
  const work = join(dir, "work");
  const mirror = join(dir, "mirror.git");
  await Bun.write(
    join(work, "scripts/run-tests.sh"),
    '# usage: --filter "apps/new"\nALL=(\n  "packages/x" # one (of two)\n)\nLANE=("apps/api:mock-isolated" "apps/api")\n[ "$ws" = "apps/new" ]\n',
  );
  await $`git -C ${work} add -A && git -C ${work} -c user.name=t -c user.email=t@t commit -qm cover`;
  await $`git -C ${work} push -q ${mirror} main`;
  const sha = (await commitOf(mirror, "main")).sha;
  const wide = parseTicketClasses([
    {
      ...{ name: "small", enabled: false, workspaces: ["apps/api", "apps/new", "docs"] },
      ...{ excluded_areas: [], excluded_paths: [] },
    },
  ]);
  const cover = { checksCover: "scripts/run-tests.sh", workspaceChecks: { docs: [] } };
  expect(await uncheckable(mirror, sha, wide, cover)).toEqual(["small: apps/new"]);
  expect(await uncheckable(mirror, sha, wide, { ...cover, workspaceChecks: {} })).toEqual([
    "small: apps/new",
    "small: docs",
  ]);
  // Without a cover file, the target's checks are taken to cover all.
  expect(
    await uncheckable(mirror, sha, wide, { checksCover: null, workspaceChecks: { docs: [] } }),
  ).toEqual([]);
  await expect(
    uncheckable(mirror, sha, wide, { ...cover, checksCover: "scripts/none.sh" }),
  ).rejects.toThrow("scripts/none.sh");
});

test("names a workspace's own checks that no class has, a typo that would go unused", () => {
  const classes = parseTicketClasses([
    {
      ...{ name: "small", enabled: false, workspaces: ["apps/api", "docs"] },
      ...{ excluded_areas: [], excluded_paths: [] },
    },
  ]);
  expect(unusedChecks(classes, { docs: [], doc: [] })).toEqual(["doc"]);
  expect(unusedChecks(classes, undefined)).toEqual([]);
});

test("a label's pattern that no file matches any more is named", async () => {
  const mirror = join(dir, "mirror.git");
  const globs = ["apps/api/*.ts", "apps/gone/**"];
  expect(await deadLabelPaths(mirror, "main", { "needs-x": globs })).toEqual([
    "needs-x: apps/gone/**",
  ]);
  await expect(deadLabelPaths(join(dir, "none.git"), "main", {})).rejects.toThrow();
});

test("a mirror that is not there fails, and is not read as a repo with nothing in it", async () => {
  await expect(unclassedAt(join(dir, "none.git"), "main", classes, {})).rejects.toThrow();
});
