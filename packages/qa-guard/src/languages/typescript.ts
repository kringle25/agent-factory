/** JavaScript and TypeScript, read with oxc (`assertions.ts`): the guard's first language. */
import { weakerScript } from "../assertions";
import type { Language } from "./language";

export const typescript: Language = {
  name: "typescript",
  // What the guard has always read as a script: oxc picks its grammar from these, case and all.
  matches: (path) => /\.[cm]?[jt]sx?$/.test(path),
  claims: (path) => /\.[cm]?[jt]sx?$/i.test(path),
  weaker: weakerScript,
};
