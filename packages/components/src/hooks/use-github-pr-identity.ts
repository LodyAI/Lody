import { usePlatformCapability } from '@lody/platform/react';
import {
  useLegacyWorkspaceMutation,
  useLegacyWorkspaceQuery,
} from '@/hooks/use-legacy-workspace-query';
import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from './use-github-workspace';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  GitHubRateLimitError,
  isGitHubRateLimitResponse,
  parseGitHubRateLimitResetMs,
} from '@lody/shared';
import { withGitHubTokenRetry, withGitHubOperationTokenRetry } from '@/lib/github-token';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useAuthenticatedConvex } from './use-authenticated-convex';

const HOSTED_UNLINKED_ERROR_CODES = new Set([
  'repo_not_linked',
  'installation_not_found',
  'repo_not_authorized',
]);

type PublicGitHubRepoProbeResult =
  | { status: 'public'; id: number; fullName: string }
  | { status: 'rate_limited'; resetAtMs: number | null }
  | { status: 'unavailable' };

const PUBLIC_REPO_PROBE_TTL_MS = 5 * 60 * 1000;
const PUBLIC_REPO_PROBE_CACHE_MAX_ENTRIES = 128;

const publicRepoProbeCache = new Map<
  string,
  { result: Extract<PublicGitHubRepoProbeResult, { status: 'public' }>; expiresAtMs: number }
>();
const publicRepoProbeInFlight = new Map<string, Promise<PublicGitHubRepoProbeResult>>();

export function clearPublicGitHubRepoProbeCacheForTest(): void {
  publicRepoProbeCache.clear();
  publicRepoProbeInFlight.clear();
}

function isSameGitHubApiRepoUrl(urlValue: string | undefined): boolean {
  if (!urlValue) return true;
  try {
    const parsed = new URL(urlValue);
    return (
      parsed.origin === 'https://api.github.com' &&
      /^\/(repos|repositories)\//.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

async function probePublicGitHubRepository(
  requestedRepoFullName: string,
  options: { allowRedirect: boolean; bypassCache: boolean }
): Promise<PublicGitHubRepoProbeResult> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(requestedRepoFullName)) {
    return { status: 'unavailable' };
  }
  const cacheKey = `${options.allowRedirect ? 'follow' : 'strict'}:${requestedRepoFullName.toLowerCase()}`;
  if (!options.bypassCache) {
    const cached = publicRepoProbeCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.result;
    }
    const existing = publicRepoProbeInFlight.get(cacheKey);
    if (existing) {
      return await existing;
    }
  } else {
    publicRepoProbeCache.delete(cacheKey);
  }

  const request = (async (): Promise<PublicGitHubRepoProbeResult> => {
    try {
      // A name is enough to browse public content, never to acquire credentials.
      // For associated sessions (`allowRedirect: false`), refuse redirects so a
      // renamed/replaced association cannot silently retarget. For unassociated
      // public browsing (`allowRedirect: true`), allow same-origin GitHub API
      // redirects so renamed/transferred open-source repositories still open.
      const response = await fetch(`https://api.github.com/repos/${requestedRepoFullName}`, {
        headers: { Accept: 'application/vnd.github+json' },
        credentials: 'omit',
        redirect: options.allowRedirect ? 'follow' : 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        if (isGitHubRateLimitResponse(response.status, response.headers, bodyText)) {
          return {
            status: 'rate_limited',
            resetAtMs: parseGitHubRateLimitResetMs(response.headers),
          };
        }
        return { status: 'unavailable' };
      }
      if (options.allowRedirect && !isSameGitHubApiRepoUrl(response.url)) {
        return { status: 'unavailable' };
      }
      const repository = (await response.json()) as {
        id?: number;
        private?: boolean;
        full_name?: string;
      };
      const canonicalFullName = repository.full_name?.trim();
      if (
        repository.private !== false ||
        !Number.isSafeInteger(repository.id) ||
        repository.id! <= 0 ||
        !canonicalFullName ||
        !/^[\w.-]+\/[\w.-]+$/.test(canonicalFullName) ||
        (!options.allowRedirect &&
          canonicalFullName.toLowerCase() !== requestedRepoFullName.toLowerCase())
      ) {
        return { status: 'unavailable' };
      }
      const result: Extract<PublicGitHubRepoProbeResult, { status: 'public' }> = {
        status: 'public',
        id: repository.id!,
        fullName: canonicalFullName,
      };
      publicRepoProbeCache.delete(cacheKey);
      publicRepoProbeCache.set(cacheKey, {
        result,
        expiresAtMs: Date.now() + PUBLIC_REPO_PROBE_TTL_MS,
      });
      while (publicRepoProbeCache.size > PUBLIC_REPO_PROBE_CACHE_MAX_ENTRIES) {
        const oldest = publicRepoProbeCache.keys().next().value;
        if (oldest === undefined) break;
        publicRepoProbeCache.delete(oldest);
      }
      return result;
    } catch {
      return { status: 'unavailable' };
    }
  })();

  publicRepoProbeInFlight.set(cacheKey, request);
  try {
    return await request;
  } finally {
    if (publicRepoProbeInFlight.get(cacheKey) === request) {
      publicRepoProbeInFlight.delete(cacheKey);
    }
  }
}

function isHostedUnlinkedTokenError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    HOSTED_UNLINKED_ERROR_CODES.has((error as { code: string }).code)
  );
}

/** Hosted identity authorizes writes; anonymous GitHub access only authorizes reads. */
export function useGitHubPrIdentity({
  workspaceId,
  sessionId,
  repoFullName,
  prNumber,
  enabled = true,
  visible = true,
  deferPublicProbe = false,
}: {
  workspaceId?: string | null;
  sessionId?: string;
  repoFullName?: string | null;
  prNumber?: number | null;
  enabled?: boolean;
  visible?: boolean;
  /** Defer the unauthenticated browser repo probe while a higher-tier fallback (e.g. machine `gh`) is in flight. */
  deferPublicProbe?: boolean;
}) {
  const { t } = useTranslation();
  const { isAuthenticated } = useAuthenticatedConvex();
  const hasHostedGitHub = usePlatformCapability('githubIntegration');
  const requestedRepoFullName = repoFullName?.trim() || null;
  const legacyStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const localOnlyMode = !hasHostedGitHub;
  const legacyQueriesEnabled = hasHostedGitHub && legacyStatus === 'allowed';
  const encryptedGithubMode = hasHostedGitHub && legacyStatus === 'blocked';
  const githubStatus = useGithubWorkspaceStatus(workspaceId);
  const hasLocalInputs = Boolean(enabled && requestedRepoFullName && prNumber && prNumber > 0);
  const hasBaseInputs = Boolean(hasLocalInputs && workspaceId);
  const hasInputs = legacyQueriesEnabled && hasBaseInputs;
  const serverVersions = useLegacyWorkspaceQuery(
    cloudOperations.github.getPrCacheVersions,
    hasInputs
      ? {
          workspaceId: workspaceId!,
          repoFullName: requestedRepoFullName!,
          prNumber: prNumber!,
          ...(sessionId ? { sessionId } : {}),
        }
      : 'skip'
  );
  const workspaceRepos = useGithubWorkspaceQuery(
    cloudOperations.github.getWorkspaceRepositories,
    encryptedGithubMode && hasBaseInputs && githubStatus === 'allowed'
      ? { workspaceId: workspaceId! }
      : 'skip'
  );
  const matchedWorkspaceRepo = useMemo(() => {
    if (!encryptedGithubMode || !requestedRepoFullName || !workspaceRepos) return null;
    const normalized = requestedRepoFullName.toLowerCase();
    return (
      workspaceRepos.find(
        (repo) =>
          repo.fullName.toLowerCase() === normalized && Number.isSafeInteger(repo.id) && repo.id > 0
      ) ?? null
    );
  }, [encryptedGithubMode, requestedRepoFullName, workspaceRepos]);
  const resolveLegacy = useLegacyWorkspaceMutation(
    cloudOperations.github.resolveLegacyPrRepositoryIdentity
  );
  const key = JSON.stringify([workspaceId, sessionId, requestedRepoFullName, prNumber]);
  const [hostedAccessDenied, setHostedAccessDenied] = useState<{
    key: string;
    error: Error;
  } | null>(null);
  const [publicRepository, setPublicRepository] = useState<{
    key: string;
    id: number;
    fullName: string;
  } | null>(null);
  const [publicProbeRateLimit, setPublicProbeRateLimit] = useState<{
    key: string;
    resetAtMs: number | null;
  } | null>(null);
  const [publicAttempt, setPublicAttempt] = useState(0);
  const [publicProbeDoneKey, setPublicProbeDoneKey] = useState<string | null>(null);
  const isHostedAccessDenied = !sessionId && hostedAccessDenied?.key === key;
  const linkedRepositoryId = legacyQueriesEnabled
    ? serverVersions?.repositoryId
    : encryptedGithubMode
      ? matchedWorkspaceRepo?.id
      : undefined;
  const resolvedRepoFullName = legacyQueriesEnabled
    ? serverVersions?.repoFullName
    : encryptedGithubMode
      ? matchedWorkspaceRepo?.fullName
      : undefined;
  const ready = legacyQueriesEnabled
    ? hasInputs &&
      !isHostedAccessDenied &&
      serverVersions !== undefined &&
      !serverVersions?.identityPending &&
      (!sessionId ||
        (typeof linkedRepositoryId === 'number' && Boolean(serverVersions?.repoFullName)))
    : encryptedGithubMode &&
      hasBaseInputs &&
      !isHostedAccessDenied &&
      typeof linkedRepositoryId === 'number' &&
      Boolean(resolvedRepoFullName);
  const unresolved = localOnlyMode
    ? hasLocalInputs
    : legacyQueriesEnabled
      ? hasInputs && !ready && (isHostedAccessDenied || serverVersions !== undefined)
      : encryptedGithubMode &&
        hasBaseInputs &&
        !ready &&
        (isHostedAccessDenied ||
          githubStatus === 'blocked' ||
          (githubStatus === 'allowed' && workspaceRepos !== undefined));
  // Anonymous public-repo probing is restricted to plaintext cloud workspaces;
  // local-only desktop and E2EE workspaces must never leak private repo names
  // to public api.github.com.
  const allowPublicProbe = legacyQueriesEnabled;
  useEffect(() => {
    if (
      !allowPublicProbe ||
      !unresolved ||
      !visible ||
      !requestedRepoFullName ||
      deferPublicProbe
    ) {
      return undefined;
    }
    let cancelled = false;
    const probeKey = `${key}:${publicAttempt}`;
    void (async () => {
      try {
        const result = await probePublicGitHubRepository(requestedRepoFullName, {
          allowRedirect: !sessionId,
          bypassCache: publicAttempt > 0,
        });
        if (cancelled) return;
        if (result.status === 'public') {
          if (linkedRepositoryId !== undefined && result.id !== linkedRepositoryId) {
            return;
          }
          setPublicProbeRateLimit(null);
          setPublicRepository({ key, id: result.id, fullName: result.fullName });
          return;
        }
        if (result.status === 'rate_limited') {
          setPublicProbeRateLimit({ key, resetAtMs: result.resetAtMs });
        }
      } finally {
        if (!cancelled) setPublicProbeDoneKey(probeKey);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    allowPublicProbe,
    deferPublicProbe,
    key,
    linkedRepositoryId,
    publicAttempt,
    requestedRepoFullName,
    sessionId,
    unresolved,
    visible,
  ]);
  const publicRead =
    allowPublicProbe &&
    unresolved &&
    publicRepository?.key === key &&
    (linkedRepositoryId === undefined || publicRepository.id === linkedRepositoryId);
  const repositoryId = publicRead ? publicRepository.id : linkedRepositoryId;
  const runRead = useCallback<typeof withGitHubTokenRetry>(
    async (workspace, repo, read, id) => {
      if (publicRead) return read('');
      if (!ready)
        throw new Error('GitHub repository identity is not ready; no operation was attempted.');
      try {
        return await withGitHubTokenRetry(workspace, repo, read, id);
      } catch (err) {
        if (!sessionId && isHostedUnlinkedTokenError(err)) {
          setHostedAccessDenied({ key, error: err });
        }
        throw err;
      }
    },
    [key, publicRead, ready, sessionId]
  );
  const runOperation = useCallback<typeof withGitHubOperationTokenRetry>(
    (workspace, repo, operation, run, id) => {
      if (operation === 'read' && publicRead) return run('');
      if (!ready)
        return Promise.reject(
          new Error('GitHub repository identity is not ready; no operation was attempted.')
        );
      return withGitHubOperationTokenRetry(workspace, repo, operation, run, id);
    },
    [publicRead, ready]
  );
  const retry = useCallback(
    async (retryPublic = true) => {
      if (retryPublic) {
        setHostedAccessDenied(null);
        setPublicProbeRateLimit(null);
        setPublicAttempt((attempt) => attempt + 1);
      }
      if (!hasInputs || !sessionId || !isAuthenticated) return;
      try {
        await resolveLegacy({
          workspaceId: workspaceId!,
          repoFullName: requestedRepoFullName!,
          prNumber: prNumber!,
          sessionId,
        });
      } catch {
        // Keep the explanatory blocked state and its Retry control. In particular,
        // a deployment gap or network failure must never release the identity gate.
      }
    },
    [
      hasInputs,
      isAuthenticated,
      prNumber,
      requestedRepoFullName,
      resolveLegacy,
      sessionId,
      workspaceId,
    ]
  );
  const attemptedKey = useRef<string | null>(null);
  useEffect(() => {
    if (
      !visible ||
      !unresolved ||
      !hasInputs ||
      !isAuthenticated ||
      !sessionId ||
      attemptedKey.current === key
    )
      return;
    attemptedKey.current = key;
    // The query subscription publishes repaired identity. Failure remains a
    // visible, retryable blocked state, never permission to fall back to a name.
    void retry(false).catch(() => {});
  }, [hasInputs, isAuthenticated, key, retry, sessionId, unresolved, visible]);
  const publicProbeSettled = publicProbeDoneKey === `${key}:${publicAttempt}`;
  const activePublicRateLimit = publicProbeRateLimit?.key === key ? publicProbeRateLimit : null;
  const error = useMemo(() => {
    if (!unresolved || publicRead || deferPublicProbe) return null;
    if (allowPublicProbe && activePublicRateLimit && publicProbeSettled) {
      return new GitHubRateLimitError({
        status: 403,
        resetAtMs: activePublicRateLimit.resetAtMs,
      });
    }
    if (isHostedAccessDenied) {
      return !allowPublicProbe || publicProbeSettled ? hostedAccessDenied.error : null;
    }
    if (localOnlyMode) {
      return new Error(
        t(
          'sessions.prTab.localGhUnavailable',
          'GitHub CLI (gh) is not signed in or cannot access this repository on this machine.'
        )
      );
    }
    return new Error(
      t(
        'sessions.prTab.repositoryIdentityUnresolved',
        'Cannot verify this session’s repository identity. GitHub operations are paused. Ask a workspace administrator to check Settings > Projects > GitHub connection, the active GitHub App installation, repository access and the original PR association. Background association stops after 6 failed attempts; after fixing access, restart this machine’s Lody background agent and retry. Signing in again does not repair a missing repository link.'
      )
    );
  }, [
    activePublicRateLimit,
    allowPublicProbe,
    deferPublicProbe,
    hostedAccessDenied,
    isHostedAccessDenied,
    localOnlyMode,
    publicProbeSettled,
    publicRead,
    t,
    unresolved,
  ]);
  return {
    serverVersions,
    repositoryId,
    repoFullName: publicRead
      ? publicRepository.fullName
      : (resolvedRepoFullName ?? requestedRepoFullName),
    ready,
    unresolved,
    readReady: ready || publicRead,
    publicRead,
    runRead,
    runOperation,
    error,
    retry,
  };
}
