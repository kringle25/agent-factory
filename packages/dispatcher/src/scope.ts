/**
 * Where the work on a ticket may go. A ticket names where its writer expects it.
 * Where it has to go shows when it is planned: a field of a request is in the
 * description of the API too, and a type in the package that everybody shares.
 * That one more place has to change may even show in the review alone. So the code
 * of every class is open all the time, but for what is sensitive: that is open
 * file by file, where the plan has it. What a person has to read with care is
 * then not refused but marked, by the labels of the class that takes it all.
 */
import { isInWorkspace, type TicketLimits } from "@agent-factory/qa-guard";
import { leavesOut, narrowest, type TicketClass, type TicketSpec } from "./intake";

type Named = Pick<TicketSpec, "workspaces" | "invariants" | "unlockPaths">;

const has = (c: TicketClass, w: string) => c.workspaces.includes(w) || c.beside.includes(w);

/** The workspaces that these files are in, of all that agents work in. */
export function workspacesOf(classes: readonly TicketClass[], files: readonly string[]): string[] {
  const all = classes.filter((c) => c.enabled).flatMap((c) => [...c.workspaces, ...c.beside]);
  return [...new Set(all)].filter((w) => files.some((f) => isInWorkspace(f, w)));
}

/**
 * The class that takes work in all of these workspaces, on these files and the
 * code of these rules: the ticket's own if it does, else the narrowest. How many
 * workspaces it takes at once is about tickets as they are written, and not
 * asked here. Null when no class takes it all.
 */
export function classThatTakes(
  classes: readonly TicketClass[],
  own: TicketClass,
  { workspaces, files, invariants }: Record<"workspaces" | "files" | "invariants", string[]>,
): TicketClass | null {
  const takes = (c: TicketClass) =>
    workspaces.every((w) => has(c, w)) &&
    !files.some((f) => leavesOut(c, f)) &&
    !invariants.some((id) => c.excludedAreas.includes(id.split(".")[0] as string));
  return [own, ...classes.filter((c) => c.enabled).toSorted(narrowest)].find(takes) ?? null;
}

/**
 * What the guard holds work on a ticket to, when its plan has these files. They
 * are open if some class takes them all, and nothing else that is sensitive is
 * open with them: the ticket's own class goes on saying what is left out in its
 * workspaces, and in the others the narrowest class whose work no person has to
 * look at. Where each class asks for that look, all is sensitive.
 */
export function limitsFor(
  classes: readonly TicketClass[],
  own: TicketClass,
  { workspaces, invariants, unlockPaths }: Named,
  planned: readonly string[],
): TicketLimits {
  const its = [...new Set([...workspaces, ...workspacesOf(classes, planned)])];
  const cls = classThatTakes(classes, own, { workspaces: its, files: [...planned], invariants });
  const { beside } = cls ?? own;
  const on = classes.filter((c) => c.enabled).toSorted(narrowest);
  const all = [...new Set([...workspaces, ...beside, ...on.flatMap((c) => c.workspaces)])];
  const plain = on.filter((c) => c.prLabels.length === 0);
  const opened = all
    .filter((w) => !workspaces.includes(w) && !beside.includes(w))
    .map((w) => {
      // Where only a class with labels works, its code is open as well, and its labels mark the
      // pull request: an agent changes anything in the repo that a ticket needs.
      const c = plain.find((p) => p.workspaces.includes(w));
      if (c) return [w, c.excludedPaths] as const;
      // What is sensitive anywhere stays so there: such a file opens where the plan names it.
      // Every plain class counts, so no order of them and no class without exclusions opens it.
      const labelled = on.filter((p) => has(p, w));
      const sensitive = [
        ...plain.flatMap((p) => p.excludedPaths),
        ...labelled.flatMap((p) => p.excludedPaths),
      ];
      return [w, labelled.length > 0 ? [...new Set(sensitive)] : [`${w}/**`]] as const;
    });
  return {
    ...{ workspaces: all, beside, opened: Object.fromEntries(opened) },
    ...{ excludedPaths: own.excludedPaths, unlockPaths: [...unlockPaths] },
    planned: cls ? [...planned] : [],
  };
}
