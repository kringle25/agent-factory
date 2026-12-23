/**
 * What people ask for in their reviews of a pull request (build-spec P6.3,
 * architecture section 11). Only those whose review counts on the forge are
 * heard: what anybody else writes there reaches no agent.
 */
import type { CodeForge } from "./providers";
import { redact } from "./secrets";

export interface Asked {
  /** The reviews that ask for it. */
  reviews: number[];
  /** Who wrote them, for people. */
  by: string;
  /** What they say, with every open thread, for the agent that does it. */
  brief: string;
}

/** How much the agent is given. No review that a person writes comes near it. */
const CHARS = 60_000;

/** The changes that people ask for now, in those of their reviews that `isMeant`; null when there are none. */
export async function whatIsAsked(
  forge: Pick<CodeForge, "reviews" | "threads">,
  pull: number,
  isMeant: (review: number) => boolean,
): Promise<Asked | null> {
  const all = await forge.reviews(pull);
  const now = all.filter((r) => r.asks && isMeant(r.id));
  if (now.length === 0) return null;
  const counts = new Set(all.filter((r) => r.stands).map((r) => r.by));
  const open: string[] = [];
  // A thread may be older than the review that asks, or come with a remark that asks for nothing by itself.
  for (const review of all.filter((r) => counts.has(r.by)))
    for (const { path, line, removed, said } of await forge.threads(pull, review.id)) {
      const heard = said.filter((s) => counts.has(s.by) && s.text.trim());
      if (heard.length === 0) continue;
      const at = removed ? `line ${line} before the change` : `line ${line}`;
      const where = line > 0 ? `${path}, ${at}` : path;
      open.push([`${where}:`, ...heard.map((s) => `${s.by}: ${s.text.trim()}`)].join("\n"));
    }
  const names = [...new Set(now.map((r) => r.by))].join(", ");
  const parts = [
    ...now.map((r) => `${r.by} asks for changes${r.body.trim() ? `:\n\n${r.body.trim()}` : "."}`),
    ...(open.length > 0
      ? ["The open threads, some of which may be dealt with already:", ...open]
      : []),
  ];
  const brief = redact(parts.join("\n\n"));
  return {
    reviews: now.map((r) => r.id),
    by: names,
    brief:
      brief.length > CHARS ? `${brief.slice(0, CHARS)}\n\nThe rest is too long to show.` : brief,
  };
}
