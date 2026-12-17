import {
  useLegacyWorkspaceMutation,
  useLegacyWorkspaceQuery,
} from '@/hooks/use-legacy-workspace-query';
import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from './use-github-workspace';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { withGitHubTokenRetry, withGitHubOperationTokenRetry } from '@/lib/github-token';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useAuthenticatedConvex } from './use-authenticated-convex';

const HOSTED_UNLINKED_ERROR_CODES = new Set([
  'repo_not_linked',
  'installation_not_found',
  'repo_not_authorized',
]);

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
}: {
  workspaceId?: string | null;
  sessionId?: string;
  repoFullName?: string | null;
  prNumber?: number | null;
  enabled?: boolean;
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const { isAuthenticated } = useAuthenticatedConvex();
  const requestedRepoFullName = repoFullName?.trim() || null;
  const legacyStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const legacyQueriesEnabled = legacyStatus === 'allowed';
  const encryptedGithubMode = legacyStatus === 'blocked';
  const githubStatus = useGithubWorkspaceStatus(workspaceId);
  const hasBaseInputs = Boolean(
    enabled && workspaceId && requestedRepoFullName && prNumber && prNumber > 0
  );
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
  const [publicRepository, setPublicRepository] = useState<{ key: string; id: number } | null>(
    null
  );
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
      !serverVersions?.identityPending &&
      (!sessionId ||
        (typeof linkedRepositoryId === 'number' && Boolean(serverVersions?.repoFullName)))
    : encryptedGithubMode &&
      hasBaseInputs &&
      !isHostedAccessDenied &&
      typeof linkedRepositoryId === 'number' &&
      Boolean(resolvedRepoFullName);
  const unresolved = legacyQueriesEnabled
    ? hasInputs && !ready && (isHostedAccessDenied || serverVersions !== undefined)
    : encryptedGithubMode &&
      hasBaseInputs &&
      !ready &&
      (isHostedAccessDenied ||
        githubStatus === 'blocked' ||
        (githubStatus === 'allowed' && workspaceRepos !== undefined));
  useEffect(() => {
    if (!unresolved || !visible || !requestedRepoFullName) return undefined;
    const controller = new AbortController();
    const probeKey = `${key}:${publicAttempt}`;
    void (async () => {
      try {
        // A name is enough to browse public content, never to acquire credentials.
        // Refuse redirects so a renamed/replaced association cannot silently retarget.
        if (!/^[\w.-]+\/[\w.-]+$/.test(requestedRepoFullName)) return;
        const response = await fetch(`https://api.github.com/repos/${requestedRepoFullName}`, {
          headers: { Accept: 'application/vnd.github+json' },
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        if (!response.ok) return;
        const repository = (await response.json()) as {
          id?: number;
          private?: boolean;
          full_name?: string;
        };
        if (
          repository.private !== false ||
          !Number.isSafeInteger(repository.id) ||
          repository.id! <= 0 ||
          repository.full_name?.toLowerCase() !== requestedRepoFullName.toLowerCase() ||
          (linkedRepositoryId !== undefined && repository.id !== linkedRepositoryId)
        )
          return;
        if (!controller.signal.aborted) setPublicRepository({ key, id: repository.id! });
      } catch {
        // Private, missing, rate-limited and unreachable repositories retain the identity error.
      } finally {
        if (!controller.signal.aborted) setPublicProbeDoneKey(probeKey);
      }
    })();
    return () => controller.abort();
  }, [key, linkedRepositoryId, publicAttempt, requestedRepoFullName, unresolved, visible]);
  const publicRead =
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
  const error = useMemo(() => {
    if (!unresolved || publicRead) return null;
    if (isHostedAccessDenied) {
      return publicProbeSettled ? hostedAccessDenied.error : null;
    }
    if (encryptedGithubMode && !publicProbeSettled) {
      return null;
    }
    return new Error(
      t(
        'sessions.prTab.repositoryIdentityUnresolved',
        'Cannot verify this session’s repository identity. GitHub operations are paused. Ask a workspace administrator to check Settings > Projects > GitHub connection, the active GitHub App installation, repository access and the original PR association. Background association stops after 6 failed attempts; after fixing access, restart this machine’s Lody background agent and retry. Signing in again does not repair a missing repository link.'
      )
    );
  }, [
    encryptedGithubMode,
    hostedAccessDenied,
    isHostedAccessDenied,
    publicProbeSettled,
    publicRead,
    t,
    unresolved,
  ]);
  return {
    serverVersions,
    repositoryId,
    repoFullName: publicRead
      ? requestedRepoFullName
      : (resolvedRepoFullName ?? requestedRepoFullName),
    ready,
    readReady: ready || publicRead,
    publicRead,
    runRead,
    runOperation,
    error,
    retry,
  };
}
