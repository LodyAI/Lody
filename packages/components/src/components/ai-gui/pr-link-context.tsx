'use client';

import { createContext, useContext, useMemo } from 'react';
import { parsePullRequestUrl } from '@lody/shared';
import type { PrTarget } from '@/components/sessions/pr-tab-target';

export type PrLinkTarget = PrTarget;

export interface PrLinkContextValue {
  /** Callback to invoke when the user clicks a supported PR/MR link. */
  onOpenPrTab: (target: PrLinkTarget) => void;
  /** Optional predicate to skip intercepting primary clicks (e.g. provider unavailable or user prefers browser). */
  canOpenPrTab?: (target: PrLinkTarget) => boolean;
  /** Optional predicate for explicit "Open in PR panel" actions that bypass the default link destination preference. */
  canForceOpenPrTab?: (target: PrLinkTarget) => boolean;
}

const PrLinkContext = createContext<PrLinkContextValue | null>(null);

/**
 * Parse a GitHub pull request or GitLab merge request URL (including
 * `http:`, `www.github.com`, self-hosted GitLab instances, and nested subgroups)
 * into a discriminated `PrLinkTarget`.
 */
export function parsePrLinkTarget(href: string | undefined): PrLinkTarget | null {
  if (!href) return null;
  const parsed = parsePullRequestUrl(href.trim(), [], { allowLooseGitHub: true });
  if (!parsed) return null;
  if (parsed.provider === 'gitlab') {
    return {
      provider: 'gitlab',
      baseUrl: parsed.baseUrl,
      repoFullName: parsed.repoFullName,
      prNumber: parsed.number,
    };
  }
  return {
    provider: 'github',
    repoFullName: parsed.repoFullName,
    prNumber: parsed.number,
  };
}

export function PrLinkProvider({
  onOpenPrTab,
  canOpenPrTab,
  canForceOpenPrTab,
  children,
}: {
  onOpenPrTab?: (target: PrLinkTarget) => void;
  canOpenPrTab?: (target: PrLinkTarget) => boolean;
  canForceOpenPrTab?: (target: PrLinkTarget) => boolean;
  children: React.ReactNode;
}) {
  const value = useMemo<PrLinkContextValue | null>(() => {
    if (!onOpenPrTab) return null;
    return { onOpenPrTab, canOpenPrTab, canForceOpenPrTab };
  }, [canForceOpenPrTab, canOpenPrTab, onOpenPrTab]);
  return <PrLinkContext.Provider value={value}>{children}</PrLinkContext.Provider>;
}

/**
 * Returns a handler for the supplied href when it points at a supported GitHub
 * PR or GitLab MR URL and an enclosing `PrLinkProvider` should intercept primary
 * clicks to open the in-app panel; otherwise returns `null`.
 */
export function usePrLinkInterceptor(href: string | undefined): (() => void) | null {
  const ctx = useContext(PrLinkContext);
  const target = parsePrLinkTarget(href);
  const provider = target?.provider;
  const baseUrl = target?.provider === 'gitlab' ? target.baseUrl : undefined;
  const repoFullName = target?.repoFullName;
  const prNumber = target?.prNumber;
  return useMemo(() => {
    if (!ctx || !provider || !repoFullName || prNumber == null) return null;
    const resolvedTarget: PrLinkTarget =
      provider === 'gitlab'
        ? { provider: 'gitlab', baseUrl: baseUrl!, repoFullName, prNumber }
        : { provider: 'github', repoFullName, prNumber };
    if (ctx.canOpenPrTab && !ctx.canOpenPrTab(resolvedTarget)) return null;
    return () => ctx.onOpenPrTab(resolvedTarget);
  }, [baseUrl, ctx, prNumber, provider, repoFullName]);
}

/**
 * Returns an explicit "Open in PR panel" handler regardless of the user's default
 * PR link open destination, as long as the provider can open in-app.
 */
export function usePrLinkPanelOpener(href: string | undefined): (() => void) | null {
  const ctx = useContext(PrLinkContext);
  const target = parsePrLinkTarget(href);
  const provider = target?.provider;
  const baseUrl = target?.provider === 'gitlab' ? target.baseUrl : undefined;
  const repoFullName = target?.repoFullName;
  const prNumber = target?.prNumber;
  return useMemo(() => {
    if (!ctx || !provider || !repoFullName || prNumber == null) return null;
    const resolvedTarget: PrLinkTarget =
      provider === 'gitlab'
        ? { provider: 'gitlab', baseUrl: baseUrl!, repoFullName, prNumber }
        : { provider: 'github', repoFullName, prNumber };
    const canOpen = ctx.canForceOpenPrTab ?? ctx.canOpenPrTab;
    if (canOpen && !canOpen(resolvedTarget)) return null;
    return () => ctx.onOpenPrTab(resolvedTarget);
  }, [baseUrl, ctx, prNumber, provider, repoFullName]);
}
