import { parseTodayLink, type TodayLink } from './session-link';

/** Longest chain of cross-day moves a link follows. */
export const TODAY_REDIRECT_MAX_HOPS = 8;

export type TodayRedirectLookup = (
  link: TodayLink & { focus: string }
) => Promise<{ exists: boolean; redirect?: string }>;

/**
 * Follow a node link through the `redirects` maps of the pages it moved away
 * from (.agents/docs/today-rich-nodes.md §2). Returns the link where the node
 * lives now with `moved`, or null when it is gone, the chain loops, or it is
 * longer than `TODAY_REDIRECT_MAX_HOPS`.
 */
export async function followTodayRedirects(
  start: TodayLink,
  lookup: TodayRedirectLookup
): Promise<{ link: TodayLink; moved: boolean } | null> {
  if (start.focus === undefined || start.focus === 'day') return { link: start, moved: false };
  let current = start as TodayLink & { focus: string };
  const seen = new Set<string>();
  for (let hop = 0; hop <= TODAY_REDIRECT_MAX_HOPS; hop += 1) {
    const key = `${current.userId}/${current.date}/${current.focus}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const found = await lookup(current);
    if (found.exists) return { link: current, moved: hop > 0 };
    const next = found.redirect ? parseTodayLink(found.redirect) : null;
    if (!next || next.focus === undefined || next.focus === 'day') return null;
    if (next.workspaceId !== start.workspaceId) return null;
    current = next as TodayLink & { focus: string };
  }
  return null;
}
