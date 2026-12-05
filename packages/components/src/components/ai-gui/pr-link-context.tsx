'use client';

import { createContext, useContext, useMemo } from 'react';
import { normalizeRepoPathSegments, parsePullRequestUrl, type GitHostKind } from '@lody/shared';

export interface PrLinkTarget {
  provider?: GitHostKind;
  baseUrl?: string;
  repoFullName: string;
  prNumber: number;
}

export interface PrLinkContextValue {
  /** Callback to invoke when the user clicks a supported PR/MR link. */
  onOpenPrTab: (target: PrLinkTarget) => void;
  /** Optional predicate to skip intercepting links whose provider isn't available in-app. */
  canOpenPrTab?: (target: PrLinkTarget) => boolean;
}

const PrLinkContext = createContext<PrLinkContextValue | null>(null);

/**
 * Parse a GitHub pull request URL (`https://github.com/<owner>/<repo>/pull/<number>`,
 * optionally `http:`, `www.github.com`, sub-pages like `/files` or `/commits`,
 * query parameters, or fragments).
 */
export function parseGitHubPrLinkTarget(href: string | undefined): PrLinkTarget | null {
  if (!href) return null;
  let parsed: URL;
  try {
    parsed = new URL(href.trim());
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 4) return null;
  const [owner, repo, section, rawNumber] = segments;
  if (!owner || !repo) return null;
  const normalizedRepo = normalizeRepoPathSegments(`${owner}/${repo}`);
  if (!normalizedRepo || normalizedRepo.length !== 2) return null;
  if (section?.toLowerCase() !== 'pull') return null;
  if (!rawNumber || !/^\d+$/.test(rawNumber)) return null;
  const prNumber = Number(rawNumber);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;

  return {
    repoFullName: normalizedRepo.join('/'),
    prNumber,
  };
}

/**
 * Parse a GitHub pull request or GitLab merge request URL (including
 * self-hosted GitLab instances and nested subgroups) into a `PrLinkTarget`.
 */
export function parsePrLinkTarget(href: string | undefined): PrLinkTarget | null {
  const github = parseGitHubPrLinkTarget(href);
  if (github) return github;
  if (!href) return null;
  const parsed = parsePullRequestUrl(href.trim());
  if (!parsed || parsed.provider !== 'gitlab') return null;
  return {
    provider: 'gitlab',
    baseUrl: parsed.baseUrl,
    repoFullName: parsed.repoFullName,
    prNumber: parsed.number,
  };
}

export function PrLinkProvider({
  onOpenPrTab,
  canOpenPrTab,
  children,
}: {
  onOpenPrTab?: (target: PrLinkTarget) => void;
  canOpenPrTab?: (target: PrLinkTarget) => boolean;
  children: React.ReactNode;
}) {
  const value = useMemo<PrLinkContextValue | null>(() => {
    if (!onOpenPrTab) return null;
    return { onOpenPrTab, canOpenPrTab };
  }, [canOpenPrTab, onOpenPrTab]);
  return <PrLinkContext.Provider value={value}>{children}</PrLinkContext.Provider>;
}

/**
 * Returns a handler for the supplied href when it points at a supported GitHub
 * PR or GitLab MR URL and an enclosing `PrLinkProvider` can open the in-app
 * panel; otherwise returns `null`.
 */
export function usePrLinkInterceptor(href: string | undefined): (() => void) | null {
  const ctx = useContext(PrLinkContext);
  const target = parsePrLinkTarget(href);
  const provider = target?.provider;
  const baseUrl = target?.baseUrl;
  const repoFullName = target?.repoFullName;
  const prNumber = target?.prNumber;
  return useMemo(() => {
    if (!ctx || !repoFullName || prNumber == null) return null;
    const resolvedTarget: PrLinkTarget = {
      ...(provider ? { provider } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      repoFullName,
      prNumber,
    };
    if (ctx.canOpenPrTab && !ctx.canOpenPrTab(resolvedTarget)) return null;
    return () => ctx.onOpenPrTab(resolvedTarget);
  }, [baseUrl, ctx, prNumber, provider, repoFullName]);
}
