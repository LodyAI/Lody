'use client';

import { createContext, useContext, type ReactNode } from 'react';
import {
  openAppActionDeepLink,
  openSessionDeepLink,
  openTodayDeepLink,
} from '@/lib/session-deep-link';
import {
  parseAppActionLink,
  parseSessionLink,
  type AppActionLink,
  type SessionLink,
  type TodayLink,
} from '@lody/shared/session-link';
import type { SessionId } from '@lody/shared';
import type { SessionNavigationTarget } from '@/lib/session-navigation';

/**
 * Recognize current resource links and historical session:// references.
 */
export function parseSessionLinkHref(href: string): SessionId | null {
  return (parseSessionLink(href)?.sessionId as SessionId | undefined) ?? null;
}

export function parseAppActionLinkHref(href: string): AppActionLink | null {
  if (!href.includes('://')) return null;
  return parseAppActionLink(href);
}

/**
 * Enables live in-workspace resource navigation (sessions, app actions, Today).
 * False outside a live workspace (share pages, settings), where chips render inert.
 */
const ResourceLinksEnabledContext = createContext<boolean>(false);

export function SessionLinkProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  // Resource links always select their exact target, including in this workspace.
  // Ordinary related-session navigation may instead restore the last active tab.
  return (
    <ResourceLinksEnabledContext.Provider value={enabled}>
      {children}
    </ResourceLinksEnabledContext.Provider>
  );
}

export function useSessionLinkNavigator():
  | ((target: SessionNavigationTarget & Pick<SessionLink, 'workspaceId'>) => void)
  | null {
  return useContext(ResourceLinksEnabledContext) ? openSessionDeepLink : null;
}

export function useAppActionLinkNavigator(): ((target: AppActionLink) => void) | null {
  return useContext(ResourceLinksEnabledContext) ? openAppActionDeepLink : null;
}

export function useTodayLinkNavigator(): ((target: TodayLink) => void) | null {
  return useContext(ResourceLinksEnabledContext) ? openTodayDeepLink : null;
}
