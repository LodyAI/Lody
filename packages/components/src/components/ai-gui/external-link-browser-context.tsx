'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import {
  isQuickTunnelViewerUrl,
  parseBrowserAddress,
  PREVIEW_ACCESS_TOKEN_QUERY_PARAM,
  type BrowserAddress,
} from '@lody/shared';
import { isElectronRenderer } from '@/lib/electron';

export type BuiltInBrowserLinkTarget = {
  readonly logicalUrl: string;
  readonly engine: BrowserAddress['engine'];
  /** Exact `host` (hostname + explicit port) shown in the menu so Markdown link text cannot spoof it. */
  readonly displayHost: string;
};

export type BuiltInBrowserLinkCapabilities = {
  readonly isElectron: boolean;
  readonly canOpenManagedPreview: boolean;
};

export interface ExternalLinkBrowserContextValue {
  readonly onOpenUrl?: (url: string) => void;
  readonly isElectron: boolean;
  readonly canOpenManagedPreview: boolean;
}

const ExternalLinkBrowserContext = createContext<ExternalLinkBrowserContextValue | null>(null);

const EXPLICIT_HTTP_SCHEME_PATTERN = /^https?:\/\//i;

function parseExplicitHttpUrl(
  href: string | undefined
): { readonly trimmed: string; readonly url: URL } | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!EXPLICIT_HTTP_SCHEME_PATTERN.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || !url.host) return null;
    return { trimmed, url };
  } catch {
    return null;
  }
}

function isQuickTunnelHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return normalized === 'trycloudflare.com' || normalized.endsWith('.trycloudflare.com');
}

function resolveBuiltInBrowserFromParsed(
  trimmed: string,
  url: URL,
  capabilities: BuiltInBrowserLinkCapabilities
): BuiltInBrowserLinkTarget | null {
  let parsed: BrowserAddress;
  try {
    parsed = parseBrowserAddress(trimmed);
  } catch {
    return null;
  }

  if (parsed.targetClass === 'private-lan') return null;

  if (
    isQuickTunnelHost(url.hostname) ||
    isQuickTunnelViewerUrl(parsed.logicalUrl) ||
    url.searchParams.has(PREVIEW_ACCESS_TOKEN_QUERY_PARAM)
  ) {
    return null;
  }

  if (parsed.engine === 'public-web' && !capabilities.isElectron) {
    return null;
  }
  if (parsed.engine === 'managed-preview' && !capabilities.canOpenManagedPreview) {
    return null;
  }

  return {
    logicalUrl: parsed.logicalUrl,
    engine: parsed.engine,
    displayHost: url.host,
  };
}

/**
 * Classifies a rendered chat `href` for the "Open in Lody Browser" action.
 *
 * Security boundaries enforced here (in addition to `SessionBrowserPanel`'s
 * `fromPage: true` guard):
 * - Explicit `http(s)://` only; rejects non-HTTP(S) schemes, credentials, and
 *   prohibited targets (`0.0.0.0`, link-local/cloud metadata, CGNAT, etc.).
 * - Never exposes `private-lan` destinations from chat prose (address bar only).
 * - Never opens Quick Tunnel (`*.trycloudflare.com`) or `__lody_preview_token`
 *   URLs in the persistent public-browser partition.
 * - Gates `public-web` strictly on the Electron desktop engine (never falls
 *   back to an iframe on Web/mobile) and `loopback` on `canOpenManagedPreview`.
 */
export function resolveBuiltInBrowserLinkTarget(
  href: string | undefined,
  capabilities: BuiltInBrowserLinkCapabilities
): BuiltInBrowserLinkTarget | null {
  const explicit = parseExplicitHttpUrl(href);
  if (!explicit) return null;
  return resolveBuiltInBrowserFromParsed(explicit.trimmed, explicit.url, capabilities);
}

export function ExternalLinkBrowserProvider({
  onOpenUrl,
  isElectron = isElectronRenderer(),
  canOpenManagedPreview = false,
  children,
}: {
  readonly onOpenUrl?: (url: string) => void;
  readonly isElectron?: boolean;
  readonly canOpenManagedPreview?: boolean;
  readonly children: ReactNode;
}) {
  const value = useMemo<ExternalLinkBrowserContextValue | null>(() => {
    // On desktop Electron, every chat web link gets the unified custom context
    // menu (matching AgentFileLink). On Web, only activate when the session can
    // actually open a target in Lody Browser so ordinary links keep the host
    // browser's native link menu.
    if (!isElectron && (!onOpenUrl || !canOpenManagedPreview)) return null;
    return { onOpenUrl, isElectron, canOpenManagedPreview };
  }, [canOpenManagedPreview, isElectron, onOpenUrl]);

  return (
    <ExternalLinkBrowserContext.Provider value={value}>
      {children}
    </ExternalLinkBrowserContext.Provider>
  );
}

export type ExternalLinkContextMenuState = {
  readonly url: string;
  readonly displayHost: string;
  /** Present only when this link may safely open in Lody Browser. */
  readonly openInBuiltInBrowser: (() => void) | null;
};

/**
 * Resolves the custom context menu model for a rendered chat web link, or
 * `null` when the surface should keep the default anchor behavior.
 */
export function useExternalLinkContextMenu(
  href: string | undefined
): ExternalLinkContextMenuState | null {
  const ctx = useContext(ExternalLinkBrowserContext);
  return useMemo(() => {
    if (!ctx) return null;
    const explicit = parseExplicitHttpUrl(href);
    if (!explicit) return null;

    const { onOpenUrl } = ctx;
    const builtInTarget = onOpenUrl
      ? resolveBuiltInBrowserFromParsed(explicit.trimmed, explicit.url, {
          isElectron: ctx.isElectron,
          canOpenManagedPreview: ctx.canOpenManagedPreview,
        })
      : null;

    if (!ctx.isElectron && !builtInTarget) return null;

    return {
      url: explicit.url.toString(),
      displayHost: explicit.url.host,
      openInBuiltInBrowser:
        builtInTarget && onOpenUrl ? () => onOpenUrl(builtInTarget.logicalUrl) : null,
    };
  }, [ctx, href]);
}
