/**
 * Text a person reads on a ticket, made from what an agent or a check wrote: folded away where
 * it is long, and kept from breaking the comment around it or reaching out from it.
 *
 * A fold is the tracker's collapsible section: a line `>>> Title`, the text, a line `>>>`
 * (Linear's markdown; `intake.ts` reads tickets by the same rule).
 */

const FOLD = ">>>";

/**
 * Text from an agent, safe to put in a comment: a line that would open or close a fold is
 * escaped, an image is shown as a link (a viewer's client would fetch it, with what its address
 * carries), and an @name names nobody (it would notify that person).
 */
export function tame(text: string): string {
  return text
    .replace(/^(\s*)>>>/gm, "$1\\>>>")
    .replace(/!\[/g, "[")
    .replace(/(^|[^\w`])@(?=\w)/g, "$1@​");
}

/**
 * A fence that `text` opens and never closes, closed: a fold after it would be swallowed. A
 * fence in a list item or a quote counts too (`- ` or `> ` before it).
 */
export function closeFences(text: string): string {
  const fences = text.match(/^\s*(?:[-*>]\s+)?```/gm)?.length ?? 0;
  return fences % 2 === 1 ? `${text}\n\`\`\`` : text;
}

/** The start of `text`, at most `max` UTF-16 units, as `.length` counts, without splitting a letter. */
function headUnits(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** A fold with this title around `body`, which is tamed and has its fences closed. */
export const fold = (title: string, body: string): string =>
  `${FOLD} ${title}\n\n${closeFences(tame(body))}\n\n${FOLD}`;

/** `text` as a quote, line by line, tamed. */
export const quote = (text: string): string =>
  closeFences(tame(text))
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

/**
 * The end of `text` as a quote, at most `max` UTF-16 units as it is shown: the `> ` before each
 * line and what taming adds count, so many short lines cannot make it longer than that.
 */
export function quoteTail(text: string, max: number): string {
  const lines = closeFences(tame(text.trim())).split("\n");
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = `> ${lines[i]}`;
    if (used + line.length + 1 > max - 8) {
      // The line it stops at is cut from its end when nothing is kept yet.
      if (kept.length === 0) {
        const chars = Array.from(lines[i] as string);
        let end = "";
        for (let j = chars.length - 1; j >= 0; j--) {
          const ch = chars[j] as string;
          if (end.length + ch.length > max - 12) break;
          end = ch + end;
        }
        kept.unshift(`> ${end}`);
      }
      kept.unshift("> ...");
      break;
    }
    kept.unshift(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

/**
 * As many of `items` as fit in `room` characters, as a list; what does not fit is counted.
 * A line after an item's first is indented, so it stays in its item.
 */
export function listIn(items: readonly string[], room: number): string {
  const lines: string[] = [];
  let used = 0;
  for (const [i, item] of items.entries()) {
    const left = items.length - i - 1;
    const more = left > 0 ? `\n- and ${left} more, which did not fit here` : "";
    const line = `- ${closeFences(tame(item)).split("\n").join("\n  ")}`;
    if (used + line.length + 1 + more.length > room) {
      const rest = items.length - i;
      if (lines.length > 0) lines.push(`- and ${rest} more, which did not fit here`);
      else {
        // Not even the first fits: it is cut, and still said, for it is what a person acts on.
        const cut = headUnits(tame(item).replace(/\n/g, " "), Math.max(0, room - 80));
        lines.push(`- ${cut} ... (cut to fit)`);
        if (rest > 1) lines.push(`- and ${rest - 1} more, which did not fit here`);
      }
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return closeFences(lines.join("\n"));
}
