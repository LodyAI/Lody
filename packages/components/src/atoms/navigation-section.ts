import { atom } from 'jotai';
import { atomWithStorage, createJSONStorage } from 'jotai/utils';
import { windowStorage } from '@/lib/desktop-window';

/** The list beside the navigation rail: the user's Bots, or their conversations. */
export type NavigationSection = 'bot' | 'session';

/**
 * The list last chosen in this window. Pages that belong to neither list (Today,
 * pull requests, schedules) keep it, so a list stays at hand to drag from.
 */
export const navigationSectionAtom = atomWithStorage<NavigationSection>(
  'lody-navigation-section',
  'session',
  createJSONStorage<NavigationSection>(windowStorage),
  { getOnInit: true }
);

/** Where each list was left, per workspace slug, for the life of the window. */
export const navigationPlacesAtom = atom<
  Readonly<Record<string, Partial<Record<NavigationSection, string>>>>
>({});

/** The list a page belongs to; null for a page that belongs to neither. */
export function resolveNavigationSection(args: {
  pathname: string;
  workspaceSlug: string | null | undefined;
  selectedSessionId: string | null;
  botHostedSessions: ReadonlyMap<string, string>;
}): NavigationSection | null {
  const { pathname, workspaceSlug, selectedSessionId, botHostedSessions } = args;
  if (!workspaceSlug) return null;
  const root = `/${workspaceSlug}`;
  if (pathname.startsWith(`${root}/bots/`)) return 'bot';
  if (selectedSessionId) return botHostedSessions.has(selectedSessionId) ? 'bot' : 'session';
  return pathname === `${root}/chat` ? 'session' : null;
}
