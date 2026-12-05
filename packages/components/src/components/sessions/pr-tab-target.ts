import {
  DEFAULT_GITLAB_BASE_URL,
  getSessionPullRequestLegacyFields,
  machineSupportsGitHostMrControl,
  normalizeGitHostBaseUrl,
  normalizeRepoPathSegments,
  parsePullRequestUrl,
  type GitHostKind,
  type MachineId,
  type SessionPullRequestMeta,
  type SessionPullRequestView,
} from '@lody/shared';

export type PrTarget =
  | {
      provider: 'github';
      repoFullName: string;
      prNumber: number;
    }
  | {
      provider: 'gitlab';
      /** Canonical base URL for GitLab instances (e.g. `https://gitlab.com` or `https://git.corp.internal`). */
      baseUrl: string;
      repoFullName: string;
      prNumber: number;
    };

export type SelectedPrTab = PrTarget & {
  headCommitSha?: string;
};

export type ActivePrTab = SelectedPrTab & {
  /** True when this PR/MR is already associated with the current session. */
  isAssociated: boolean;
  /** True when this PR/MR is the session's current primary work PR/MR. */
  isCurrentWorkPr: boolean;
};

export function normalizePrTarget(input: {
  provider?: GitHostKind;
  baseUrl?: string | null;
  repoFullName: string;
  prNumber: number;
}): PrTarget {
  const normalizedBase = normalizeOptionalBaseUrl(input.baseUrl);
  if (input.provider === 'gitlab' || (!input.provider && normalizedBase)) {
    return {
      provider: 'gitlab',
      baseUrl: normalizedBase ?? DEFAULT_GITLAB_BASE_URL,
      repoFullName: input.repoFullName,
      prNumber: input.prNumber,
    };
  }
  return {
    provider: 'github',
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
  };
}

export function prTabKey(target: PrTarget): string {
  if (target.provider === 'gitlab') {
    return `gitlab|${target.baseUrl.toLowerCase()}|${target.repoFullName.toLowerCase()}|${target.prNumber}`;
  }
  return `github|${target.repoFullName.toLowerCase()}|${target.prNumber}`;
}

export function prTargetToSearchParams(target: PrTarget): {
  pr: number;
  prRepo: string;
  prBaseUrl?: string;
} {
  return {
    pr: target.prNumber,
    prRepo: target.repoFullName,
    ...(target.provider === 'gitlab' ? { prBaseUrl: target.baseUrl } : {}),
  };
}

export function prViewToSelectedTab(view: SessionPullRequestView): SelectedPrTab | null {
  if (!view.repoFullName || view.number == null) return null;
  const headCommitSha = getSessionPullRequestLegacyFields(view.pr).headCommitSha;
  if (view.provider === 'gitlab') {
    const baseUrl =
      normalizeOptionalBaseUrl(parsePullRequestUrl(view.url)?.baseUrl) ?? DEFAULT_GITLAB_BASE_URL;
    return {
      provider: 'gitlab',
      baseUrl,
      repoFullName: view.repoFullName,
      prNumber: view.number,
      ...(headCommitSha ? { headCommitSha } : {}),
    };
  }
  return {
    provider: 'github',
    repoFullName: view.repoFullName,
    prNumber: view.number,
    ...(headCommitSha ? { headCommitSha } : {}),
  };
}

export function canMachineHandleGitLabMrRpc(
  machineId: MachineId | null | undefined,
  onlineStatus: string | undefined,
  machine: Parameters<typeof machineSupportsGitHostMrControl>[0]
): boolean {
  return Boolean(
    machineId && onlineStatus !== 'offline' && machineSupportsGitHostMrControl(machine)
  );
}

export function canOpenPrTargetInApp(
  target: Pick<PrTarget, 'provider'>,
  caps: { hasHostedGitHub: boolean; canUseGitLabMrRpc: boolean }
): boolean {
  return target.provider === 'gitlab' ? caps.canUseGitLabMrRpc : caps.hasHostedGitHub;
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
  tab: PrTarget,
  urlPrNumber: number | undefined,
  urlPrRepo: string | undefined,
  urlPrBaseUrl?: string
): boolean {
  if (urlPrNumber == null || tab.prNumber !== urlPrNumber) return false;
  if (urlPrRepo && tab.repoFullName.toLowerCase() !== urlPrRepo.toLowerCase()) return false;
  const normalizedUrlBase = normalizeOptionalBaseUrl(urlPrBaseUrl);
  if (normalizedUrlBase) {
    if (tab.provider === 'github') return false;
    const tabBase = normalizeOptionalBaseUrl(tab.baseUrl) ?? DEFAULT_GITLAB_BASE_URL;
    if (normalizedUrlBase !== tabBase) return false;
  } else if (urlPrRepo && tab.provider === 'gitlab') {
    // An explicit `prRepo` without `prBaseUrl` identifies a GitHub PR, not a GitLab MR.
    return false;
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
    const baseMeta = {
      repoFullName: canonicalRepo,
      prNumber,
      headCommitSha: resolvedHeadSha,
      isAssociated: Boolean(associatedMatch || isCurrentWorkPr),
      isCurrentWorkPr,
    };
    if (provider === 'gitlab') {
      return {
        provider: 'gitlab',
        baseUrl: normalizedExplicitBase ?? inferredFromMeta.baseUrl ?? DEFAULT_GITLAB_BASE_URL,
        ...baseMeta,
      };
    }
    return {
      provider: 'github',
      ...baseMeta,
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
      selectedPrTab.provider === 'gitlab' ? selectedPrTab.baseUrl : undefined
    );
  }

  if (urlPrNumber != null) {
    if (urlPrRepo) {
      return buildPrTab(
        urlPrRepo,
        urlPrNumber,
        undefined,
        urlPrBaseUrl ? 'gitlab' : 'github',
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
      selectedPrTab.provider === 'gitlab' ? selectedPrTab.baseUrl : undefined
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
