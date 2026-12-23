// Runs shellcheck over every file that is named or starts as a shell script, so
// a new one is checked by being there.
// --selftest proves the check can fail.
import { $ } from "bun";

const SHELL = /^#!\s*(\S*\/env\s+(-S\s+)?|\S*\/)(ba|da|k|z)?sh\b/;

async function shellScripts(): Promise<string[]> {
  const paths = (await $`git ls-files -z --cached --others --exclude-standard`.text())
    .split("\0")
    .filter(Boolean);
  const found: string[] = [];
  for (const path of paths) {
    const file = Bun.file(path);
    // A deleted one that is not staged yet is still listed.
    if (!(await file.exists())) continue;
    if (path.endsWith(".sh") || SHELL.test(await file.slice(0, 64).text())) found.push(path);
  }
  return found;
}

async function selftest(): Promise<number> {
  const firsts = ["#!/bin/sh\n", "#!/usr/bin/env -S bash -eu\n", "#!/usr/bin/env bun\n", "# sh\n"];
  const told = firsts.map((l) => SHELL.test(l)).join();
  const bad = await $`echo 'echo $1' | shellcheck -s sh -`.quiet().nothrow();
  if (told !== "true,true,false,false" || bad.exitCode !== 1) {
    console.error("check-shell selftest FAILED:", { told, exit: bad.exitCode });
    return 1;
  }
  console.log("check-shell selftest ok");
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--selftest")) return selftest();
  const scripts = await shellScripts();
  if (scripts.length === 0) {
    console.error("check-shell: no shell script found; refusing to report a pass");
    return 1;
  }
  const { exitCode, stdout, stderr } = await $`shellcheck ${scripts}`.quiet().nothrow();
  if (exitCode !== 0) {
    console.error(`${stdout}${stderr}`.trim());
    return 1;
  }
  console.log(`check-shell: ${scripts.length} scripts are clean`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
