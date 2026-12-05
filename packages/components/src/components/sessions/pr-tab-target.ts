import {
  DEFAULT_GITLAB_BASE_URL,
  getSessionPullRequestLegacyFields,
  normalizeGitHostBaseUrl,
  normalizeRepoPathSegments,
  parsePullRequestUrl,
  type GitHostKind,
  type SessionPullRequestMeta,
  type SessionPullRequestView,
} from '@lody/shared';

export interface ActivePrTab {
  provider: GitHostKind;
  /** Canonical base URL for GitLab instances (e.g. `https://gitlab.com` or `https://git.corp.internal`). */
  baseUrl?: string;
  repoFullName: string;
  prNumber: number;
  headCommitSha?: string;
  /** True when this PR/MR is already associated with the current session. */
  isAssociated: boolean;
  /** True when this PR/MR is the session's current primary work PR/MR. */
  isCurrentWorkPr: boolean;
}

export interface SelectedPrTab {
  provider?: GitHostKind;
  baseUrl?: string;
  repoFullName: string;
  prNumber: number;
  headCommitSha?: string;
}

export function parsePrRepoSearchParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const segments = normalizeRepoPathSegments(value.trim());
  return segments ? segments.join('/') : undefined;
}

export function parsePrBaseUrlSearchParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return normalizeGitHostBaseUrl(value.trim()) ?? undefined;
}

function normalizeOptionalBaseUrl(baseUrl?: string | null): string | undefined {
  if (!baseUrl) return undefined;
  return normalizeGitHostBaseUrl(baseUrl) ?? undefined;
}

function inferProviderAndBaseUrlFromMeta(meta?: SessionPullRequestMeta | null): {
  provider?: GitHostKind;
  baseUrl?: string;
} {
  if (!meta) return {};
  const parsed = meta.url ? parsePullRequestUrl(meta.url) : null;
  const provider: GitHostKind | undefined = parsed?.provider;
  const baseUrl =
    provider === 'gitlab'
      ? (normalizeOptionalBaseUrl(parsed?.baseUrl) ?? DEFAULT_GITLAB_BASE_URL)
      : undefined;
  return { provider, baseUrl };
}

export function matchesPrTabUrl(
  tab: Pick<ActivePrTab, 'repoFullName' | 'prNumber'> & {
    provider?: GitHostKind;
    baseUrl?: string;
  },
  urlPrNumber: number | undefined,
  urlPrRepo: string | undefined,
  urlPrBaseUrl?: string
): boolean {
  if (urlPrNumber == null || tab.prNumber !== urlPrNumber) return false;
  if (urlPrRepo && tab.repoFullName.toLowerCase() !== urlPrRepo.toLowerCase()) return false;
  if (urlPrBaseUrl) {
    const normalizedUrlBase = normalizeOptionalBaseUrl(urlPrBaseUrl);
    const tabBase = normalizeOptionalBaseUrl(tab.baseUrl);
    if (normalizedUrlBase && tabBase && normalizedUrlBase !== tabBase) return false;
    if (normalizedUrlBase && !tabBase && (tab.provider ?? 'github') === 'github') return false;
  }
  return true;
}

export function resolveActivePrTab({
  selectedPrTab,
  urlPrNumber,
  urlPrRepo,
  urlPrBaseUrl,
  latestPr,
  latestPrNumber,
  latestPrRepoFullName,
  associatedPrViews,
}: {
  selectedPrTab: SelectedPrTab | null;
  urlPrNumber?: number;
  urlPrRepo?: string;
  urlPrBaseUrl?: string;
  latestPr?: SessionPullRequestMeta | null;
  latestPrNumber?: number | null;
  latestPrRepoFullName?: string | null;
  associatedPrViews: readonly SessionPullRequestView[];
}): ActivePrTab | null {
  const buildPrTab = (
    repoFullName: string,
    prNumber: number,
    headCommitSha?: string,
    explicitProvider?: GitHostKind,
    explicitBaseUrl?: string
  ): ActivePrTab => {
    const normalizedRepo = repoFullName.toLowerCase();
    const normalizedExplicitBase = normalizeOptionalBaseUrl(explicitBaseUrl);
    const matchHost = (meta: SessionPullRequestMeta | null | undefined): boolean => {
      const inferred = inferProviderAndBaseUrlFromMeta(meta);
      if (explicitProvider && inferred.provider && inferred.provider !== explicitProvider) {
        return false;
      }
      if (normalizedExplicitBase) {
        if (inferred.provider === 'github') return false;
        if (inferred.baseUrl && inferred.baseUrl !== normalizedExplicitBase) return false;
      }
      return true;
    };

    const associatedMatch = associatedPrViews.find(
      (view) =>
        view.number === prNumber &&
        view.repoFullName?.toLowerCase() === normalizedRepo &&
        matchHost(view.pr)
    );
    const isCurrentWorkPr = Boolean(
      latestPr &&
      latestPrNumber === prNumber &&
      latestPrRepoFullName &&
      latestPrRepoFullName.toLowerCase() === normalizedRepo &&
      matchHost(latestPr)
    );
    const canonicalRepo =
      associatedMatch?.repoFullName ??
      (isCurrentWorkPr && latestPrRepoFullName ? latestPrRepoFullName : repoFullName);
    const resolvedHeadSha =
      headCommitSha ??
      (associatedMatch
        ? getSessionPullRequestLegacyFields(associatedMatch.pr).headCommitSha
        : isCurrentWorkPr && latestPr
          ? getSessionPullRequestLegacyFields(latestPr).headCommitSha
          : undefined);
    const matchedMeta = associatedMatch?.pr ?? (isCurrentWorkPr ? latestPr : null);
    const inferredFromMeta = inferProviderAndBaseUrlFromMeta(matchedMeta);
    const provider: GitHostKind =
      explicitProvider ??
      (normalizedExplicitBase ? 'gitlab' : undefined) ??
      inferredFromMeta.provider ??
      'github';
    const baseUrl =
      provider === 'gitlab'
        ? (normalizedExplicitBase ?? inferredFromMeta.baseUrl ?? DEFAULT_GITLAB_BASE_URL)
        : undefined;
    return {
      provider,
      ...(baseUrl ? { baseUrl } : {}),
      repoFullName: canonicalRepo,
      prNumber,
      headCommitSha: resolvedHeadSha,
      isAssociated: Boolean(associatedMatch || isCurrentWorkPr),
      isCurrentWorkPr,
    };
  };

  if (
    selectedPrTab &&
    (urlPrNumber == null || matchesPrTabUrl(selectedPrTab, urlPrNumber, urlPrRepo, urlPrBaseUrl))
  ) {
    return buildPrTab(
      selectedPrTab.repoFullName,
      selectedPrTab.prNumber,
      selectedPrTab.headCommitSha,
      selectedPrTab.provider,
      selectedPrTab.baseUrl
    );
  }

  if (urlPrNumber != null) {
    if (urlPrRepo) {
      return buildPrTab(
        urlPrRepo,
        urlPrNumber,
        undefined,
        urlPrBaseUrl ? 'gitlab' : undefined,
        urlPrBaseUrl
      );
    }
    if (latestPr && latestPrNumber === urlPrNumber && latestPrRepoFullName) {
      const inferred = inferProviderAndBaseUrlFromMeta(latestPr);
      return buildPrTab(
        latestPrRepoFullName,
        latestPrNumber,
        getSessionPullRequestLegacyFields(latestPr).headCommitSha,
        inferred.provider,
        urlPrBaseUrl ?? inferred.baseUrl
      );
    }
    const byNumber = associatedPrViews.find(
      (view) => view.number === urlPrNumber && view.repoFullName
    );
    if (byNumber && byNumber.repoFullName && byNumber.number != null) {
      const inferred = inferProviderAndBaseUrlFromMeta(byNumber.pr);
      return buildPrTab(
        byNumber.repoFullName,
        byNumber.number,
        getSessionPullRequestLegacyFields(byNumber.pr).headCommitSha,
        inferred.provider,
        urlPrBaseUrl ?? inferred.baseUrl
      );
    }
  }

  if (selectedPrTab) {
    return buildPrTab(
      selectedPrTab.repoFullName,
      selectedPrTab.prNumber,
      selectedPrTab.headCommitSha,
      selectedPrTab.provider,
      selectedPrTab.baseUrl
    );
  }

  if (latestPr && latestPrRepoFullName && latestPrNumber != null) {
    const inferred = inferProviderAndBaseUrlFromMeta(latestPr);
    return buildPrTab(
      latestPrRepoFullName,
      latestPrNumber,
      getSessionPullRequestLegacyFields(latestPr).headCommitSha,
      inferred.provider,
      inferred.baseUrl
    );
  }

  const fallback = associatedPrViews.find((view) => view.repoFullName && view.number != null);
  if (fallback && fallback.repoFullName && fallback.number != null) {
    const inferred = inferProviderAndBaseUrlFromMeta(fallback.pr);
    return buildPrTab(
      fallback.repoFullName,
      fallback.number,
      getSessionPullRequestLegacyFields(fallback.pr).headCommitSha,
      inferred.provider,
      inferred.baseUrl
    );
  }

  return null;
}
