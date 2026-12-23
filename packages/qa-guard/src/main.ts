/**
 * The guard as a process of its own: what `guard` takes comes in as JSON, the
 * violations go out as JSON. A file can be nested so deep that the parser takes
 * the whole process down, and then this one dies and not the dispatcher.
 */
import { guard } from "./index";
import { parseLanguages } from "./languages";

export async function answer(asked: string): Promise<string> {
  const { changes, limits, target } = JSON.parse(asked);
  if (!target || typeof target !== "object") throw new Error("the guard was asked with no target");
  // The languages decide which files are judged at all. The config reader fills in the default;
  // here a missing list, a string or an unknown name is refused, never taken for one.
  if (target.languages === undefined) throw new Error("target.languages is missing");
  const languages = parseLanguages(target.languages);
  return JSON.stringify(await guard(changes, limits, { ...target, languages }));
}

if (import.meta.main) await Bun.write(Bun.stdout, await answer(await Bun.stdin.text()));
