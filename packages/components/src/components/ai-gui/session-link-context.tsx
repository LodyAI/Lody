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

const BOT_INBOX_LINK_ID_RE = /^[A-Za-z0-9_.:-]{2,128}$/;

/**
 * Recognizes Bot Inbox card links (`inbox:<cardId>` or `?inbox=<cardId>`).
 */
export function parseBotInboxLinkHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('inbox:')) {
    const id = trimmed.slice('inbox:'.length).trim();
    return BOT_INBOX_LINK_ID_RE.test(id) ? id : null;
  }
  const queryMatch = trimmed.match(/(?:\?|&)inbox=([A-Za-z0-9_.:-]{2,128})(?:&|#|$)/);
  if (queryMatch?.[1] && BOT_INBOX_LINK_ID_RE.test(queryMatch[1])) {
    return queryMatch[1];
  }
  return null;
}

export interface BotInboxLinkBridge {
  readonly openInboxCard: (cardId: string) => void;
  readonly isHandled?: (cardId: string) => boolean;
}

const BotInboxLinkContext = createContext<BotInboxLinkBridge | null>(null);

export function BotInboxLinkProvider({
  bridge,
  children,
}: {
  bridge?: BotInboxLinkBridge | null;
  children: ReactNode;
}) {
  return (
    <BotInboxLinkContext.Provider value={bridge ?? null}>{children}</BotInboxLinkContext.Provider>
  );
}

export function useBotInboxLinkBridge(): BotInboxLinkBridge | null {
  return useContext(BotInboxLinkContext);
}

/**
 * Enables live in-workspace resource navigation (sessions, app actions, Today).
 * False outside a live workspace (share pages, settings), where chips render inert.
 */
const ResourceLinksEnabledContext = createContext<boolean>(false);
const SessionLinkOverrideContext = createContext<
  ((target: SessionNavigationTarget & Pick<SessionLink, 'workspaceId'>) => void) | null
>(null);

export function SessionLinkProvider({
  enabled,
  onNavigate,
  children,
}: {
  enabled: boolean;
  onNavigate?: (target: SessionNavigationTarget & Pick<SessionLink, 'workspaceId'>) => void;
  children: ReactNode;
}) {
  // A conversation embedded in a host page keeps that page's navigation.
  const inherited = useContext(SessionLinkOverrideContext);
  // Resource links always select their exact target, including in this workspace.
  // Ordinary related-session navigation may instead restore the last active tab.
  return (
    <ResourceLinksEnabledContext.Provider value={enabled}>
      <SessionLinkOverrideContext.Provider value={enabled ? (onNavigate ?? inherited) : null}>
        {children}
      </SessionLinkOverrideContext.Provider>
    </ResourceLinksEnabledContext.Provider>
  );
}

export function useSessionLinkNavigator():
  | ((target: SessionNavigationTarget & Pick<SessionLink, 'workspaceId'>) => void)
  | null {
  const enabled = useContext(ResourceLinksEnabledContext);
  const override = useContext(SessionLinkOverrideContext);
  return enabled ? (override ?? openSessionDeepLink) : null;
}

export function useAppActionLinkNavigator(): ((target: AppActionLink) => void) | null {
  return useContext(ResourceLinksEnabledContext) ? openAppActionDeepLink : null;
}

export function useTodayLinkNavigator(): ((target: TodayLink) => void) | null {
  return useContext(ResourceLinksEnabledContext) ? openTodayDeepLink : null;
}

export type ExternalLinkHandler = (href: string, label?: string) => boolean;

const ExternalLinkHandlerContext = createContext<ExternalLinkHandler | null>(null);

/**
 * Allows host shells (e.g. a split-pane Bot workspace) to intercept external
 * markdown link clicks into an in-app tab before falling back to a new browser tab.
 */
export function ExternalLinkHandlerProvider({
  handler,
  children,
}: {
  handler?: ExternalLinkHandler | null;
  children: ReactNode;
}) {
  return (
    <ExternalLinkHandlerContext.Provider value={handler ?? null}>
      {children}
    </ExternalLinkHandlerContext.Provider>
  );
}

export function useExternalLinkHandler(): ExternalLinkHandler | null {
  return useContext(ExternalLinkHandlerContext);
}
