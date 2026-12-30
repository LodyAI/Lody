import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import type { GitHubPullRequestCommit, GitHubPullRequestFile } from '@lody/shared';
import { userAtom } from '@/atoms';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { resolvePrCompareRange, type PrCommitSelection } from '@/lib/github-pr-diff';
import { subscribeGitHubWorkspaceInvalidation } from '@/lib/github-token';
import { MACHINE_RPC_DEFAULT_GC_TIME_MS } from '@/lib/query-client';

const PR_DIFF_CHANGES_STALE_TIME_MS = 30_000;
const PR_DIFF_FILE_ERROR_SENTINEL = 'pr-diff-file-error';
const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

function resolvePrDiffFileStaleTime(baseSha: string, headSha: string): number {
  return FULL_COMMIT_SHA_RE.test(baseSha) && FULL_COMMIT_SHA_RE.test(headSha)
    ? Infinity
    : PR_DIFF_CHANGES_STALE_TIME_MS;
}

export type PrDiffState = 'idle' | 'loading' | 'ready' | 'error';
export type PrFileContent =
  | { status: 'loading' }
  | { status: 'ready'; oldText: string; newText: string }
  | { status: 'unavailable'; reason: 'binary' | 'large' | 'missing' | 'error' };

export interface UsePrDiffResult {
  state: PrDiffState;
  commits: GitHubPullRequestCommit[];
  files: GitHubPullRequestFile[];
  range: ReturnType<typeof resolvePrCompareRange> | null;
  mergeBaseSha: string | null;
  error: Error | null;
  contentByPath: ReadonlyMap<string, PrFileContent>;
  refresh: () => Promise<void>;
  loadFile: (file: GitHubPullRequestFile) => Promise<void>;
}

export interface PrDiffChangesPayload {
  commits: GitHubPullRequestCommit[];
  files: GitHubPullRequestFile[];
  mergeBaseSha: string | null;
}

export interface UsePrDiffControllerInput {
  enabled: boolean;
  visible?: boolean;
  requestKey: string;
  workspaceId?: string | null;
  userId?: string | null;
  scopeKey?: string;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  selection: PrCommitSelection;
  externalError?: Error | null;
  loadChanges: () => Promise<PrDiffChangesPayload>;
  loadFileContent: (input: {
    file: GitHubPullRequestFile;
    baseSha: string;
    headSha: string;
  }) => Promise<PrFileContent>;
}

function prDiffChangesQueryKey(workspaceId: string, userId: string, scopeKey: string) {
  return ['pr-diff', workspaceId, userId, scopeKey, 'changes'] as const;
}

function prDiffFileQueryKey(
  workspaceId: string,
  userId: string,
  scopeKey: string,
  baseSha: string,
  headSha: string,
  path: string,
  status: GitHubPullRequestFile['status'],
  previousPath: string
) {
  return [
    'pr-diff',
    workspaceId,
    userId,
    scopeKey,
    'file',
    baseSha,
    headSha,
    path,
    status,
    previousPath,
  ] as const;
}

function readFreshCachedPrDiffFile(
  queryClient: QueryClient,
  queryKey: ReturnType<typeof prDiffFileQueryKey>,
  staleTime: number
): PrFileContent | null {
  const queryState = queryClient.getQueryState<PrFileContent>(queryKey);
  if (!queryState?.data) return null;
  if (staleTime === Infinity) return queryState.data;
  return Date.now() - queryState.dataUpdatedAt < staleTime ? queryState.data : null;
}

function readCachedFilesForChanges(
  queryClient: QueryClient | undefined,
  params: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly scopeKey: string;
    readonly baseRef?: string;
    readonly baseSha?: string;
    readonly headSha?: string;
    readonly selection: PrCommitSelection;
    readonly changes: PrDiffChangesPayload;
  }
): Map<string, PrFileContent> {
  const map = new Map<string, PrFileContent>();
  if (!queryClient) return map;
  const computedRange =
    params.baseRef && params.headSha
      ? resolvePrCompareRange({
          baseRef: params.baseRef,
          baseSha: params.baseSha,
          headSha: params.headSha,
          commits: params.changes.commits,
          selection: params.selection,
        })
      : null;
  const effectiveBaseSha = params.changes.mergeBaseSha ?? computedRange?.from ?? params.baseSha;
  const effectiveHeadSha = computedRange?.to ?? params.headSha;
  if (!effectiveBaseSha || !effectiveHeadSha) return map;
  const staleTime = resolvePrDiffFileStaleTime(effectiveBaseSha, effectiveHeadSha);
  for (const file of params.changes.files) {
    const cached = readFreshCachedPrDiffFile(
      queryClient,
      prDiffFileQueryKey(
        params.workspaceId,
        params.userId,
        params.scopeKey,
        effectiveBaseSha,
        effectiveHeadSha,
        file.path,
        file.status,
        file.previousPath ?? ''
      ),
      staleTime
    );
    if (cached) map.set(file.path, cached);
  }
  return map;
}

export function usePrDiffController({
  enabled,
  visible,
  requestKey,
  workspaceId: workspaceIdInput,
  userId: userIdInput,
  scopeKey: scopeKeyInput,
  baseRef,
  baseSha,
  headSha,
  selection,
  externalError,
  loadChanges,
  loadFileContent,
}: UsePrDiffControllerInput): UsePrDiffResult {
  const queryClient = useContext(QueryClientContext);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtimeWorkspaceId = useAtomValue(activeWorkspaceRuntimeAtom)?.workspaceId ?? null;
  const atomUserId = useAtomValue(userAtom)?.id ?? null;

  const workspaceId = workspaceIdInput ?? currentWorkspaceId ?? runtimeWorkspaceId ?? 'local';
  const userId = userIdInput ?? atomUserId ?? 'anon';
  const scopeKey = scopeKeyInput ?? requestKey;
  const fullTargetKey = `${workspaceId}:${userId}:${scopeKey}`;

  const [initialCache] = useState<{
    readonly targetKey: string;
    readonly changes: PrDiffChangesPayload | null;
    readonly files: Map<string, PrFileContent>;
  }>(() => {
    if (!enabled || !queryClient) {
      return { targetKey: fullTargetKey, changes: null, files: new Map() };
    }
    const cached =
      queryClient.getQueryData<PrDiffChangesPayload>(
        prDiffChangesQueryKey(workspaceId, userId, scopeKey)
      ) ?? null;
    if (!cached) {
      return { targetKey: fullTargetKey, changes: null, files: new Map() };
    }
    return {
      targetKey: fullTargetKey,
      changes: cached,
      files: readCachedFilesForChanges(queryClient, {
        workspaceId,
        userId,
        scopeKey,
        baseRef,
        baseSha,
        headSha,
        selection,
        changes: cached,
      }),
    };
  });

  const [state, setState] = useState<PrDiffState>(() => (initialCache.changes ? 'ready' : 'idle'));
  const [commits, setCommits] = useState<GitHubPullRequestCommit[]>(
    () => initialCache.changes?.commits ?? []
  );
  const [files, setFiles] = useState<GitHubPullRequestFile[]>(
    () => initialCache.changes?.files ?? []
  );
  const [mergeBaseSha, setMergeBaseSha] = useState<string | null>(
    () => initialCache.changes?.mergeBaseSha ?? null
  );
  const [error, setError] = useState<Error | null>(null);
  const [contentByPath, setContentByPath] = useState<Map<string, PrFileContent>>(
    () => initialCache.files
  );

  const targetKeyRef = useRef(fullTargetKey);
  const loadedKeyRef = useRef<string | null>(null);
  const contentByPathRef = useRef(contentByPath);
  const changesInFlightRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const fileInFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const loadChangesRef = useRef(loadChanges);
  loadChangesRef.current = loadChanges;
  const loadFileContentRef = useRef(loadFileContent);
  loadFileContentRef.current = loadFileContent;
  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;
  const scopeParamsRef = useRef({
    workspaceId,
    userId,
    scopeKey,
    baseRef,
    baseSha,
    headSha,
    selection,
  });
  scopeParamsRef.current = {
    workspaceId,
    userId,
    scopeKey,
    baseRef,
    baseSha,
    headSha,
    selection,
  };
  const mergeBaseShaRef = useRef(mergeBaseSha);
  mergeBaseShaRef.current = mergeBaseSha;

  useLayoutEffect(() => {
    if (targetKeyRef.current !== fullTargetKey) {
      fileInFlightRef.current.clear();
    }
    targetKeyRef.current = fullTargetKey;
  }, [fullTargetKey]);

  useLayoutEffect(() => {
    contentByPathRef.current = contentByPath;
  }, [contentByPath]);

  useEffect(() => {
    return () => {
      targetKeyRef.current = '';
      loadedKeyRef.current = null;
      changesInFlightRef.current = null;
      fileInFlightRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!queryClient || typeof subscribeGitHubWorkspaceInvalidation !== 'function') {
      return undefined;
    }
    return subscribeGitHubWorkspaceInvalidation((invalidatedWorkspaceId) => {
      queryClient.removeQueries({ queryKey: ['pr-diff', invalidatedWorkspaceId] });
    });
  }, [queryClient]);

  const range = useMemo(() => {
    if (!baseRef || !headSha) return null;
    return resolvePrCompareRange({
      baseRef,
      baseSha,
      headSha,
      commits,
      selection,
    });
  }, [commits, baseRef, baseSha, headSha, selection]);
  const rangeRef = useRef(range);
  rangeRef.current = range;

  const fetchChanges = useCallback(
    async (options?: { readonly force?: boolean }) => {
      if (!enabled) return;
      const force = options?.force === true;
      const targetKey = fullTargetKey;
      if (!force && changesInFlightRef.current?.key === targetKey) {
        return await changesInFlightRef.current.promise;
      }

      const client = queryClientRef.current;
      const params = scopeParamsRef.current;
      const changesKey = prDiffChangesQueryKey(params.workspaceId, params.userId, params.scopeKey);
      const cachedChanges = client?.getQueryData<PrDiffChangesPayload>(changesKey) ?? null;

      if (cachedChanges && !force) {
        const cachedFiles = readCachedFilesForChanges(client, {
          ...params,
          changes: cachedChanges,
        });
        setCommits(cachedChanges.commits);
        setFiles(cachedChanges.files);
        setMergeBaseSha(cachedChanges.mergeBaseSha);
        contentByPathRef.current = cachedFiles;
        setContentByPath(cachedFiles);
        setError(null);
        setState('ready');
      } else if (!cachedChanges) {
        setState('loading');
        setError(null);
        setFiles([]);
        setMergeBaseSha(null);
        const empty = new Map<string, PrFileContent>();
        contentByPathRef.current = empty;
        setContentByPath(empty);
        fileInFlightRef.current.clear();
      } else {
        setError(null);
      }

      let work!: Promise<void>;
      work = (async () => {
        try {
          const result = client
            ? await client.fetchQuery<PrDiffChangesPayload>({
                queryKey: changesKey,
                staleTime: force ? 0 : PR_DIFF_CHANGES_STALE_TIME_MS,
                gcTime: MACHINE_RPC_DEFAULT_GC_TIME_MS,
                retry: false,
                queryFn: () => loadChangesRef.current(),
              })
            : await loadChangesRef.current();
          if (targetKeyRef.current !== targetKey) return;
          const hydratedFiles = readCachedFilesForChanges(client, {
            ...scopeParamsRef.current,
            changes: result,
          });
          setCommits(result.commits);
          setFiles(result.files);
          setMergeBaseSha(result.mergeBaseSha);
          contentByPathRef.current = hydratedFiles;
          setContentByPath(hydratedFiles);
          setError(null);
          loadedKeyRef.current = targetKey;
          setState('ready');
        } catch (caught) {
          if (targetKeyRef.current !== targetKey) return;
          loadedKeyRef.current = null;
          setError(caught instanceof Error ? caught : new Error(String(caught)));
          if (!cachedChanges) {
            setState('error');
          }
        } finally {
          if (changesInFlightRef.current?.promise === work) {
            changesInFlightRef.current = null;
          }
        }
      })();

      changesInFlightRef.current = { key: targetKey, promise: work };
      await work;
    },
    [enabled, fullTargetKey]
  );

  const refresh = useCallback(() => fetchChanges({ force: true }), [fetchChanges]);

  useEffect(() => {
    if (!enabled) {
      setState('idle');
      setCommits([]);
      setFiles([]);
      setMergeBaseSha(null);
      setError(null);
      const empty = new Map<string, PrFileContent>();
      contentByPathRef.current = empty;
      setContentByPath(empty);
      loadedKeyRef.current = null;
      changesInFlightRef.current = null;
      fileInFlightRef.current.clear();
      return;
    }
    if (visible === false) return;
    if (loadedKeyRef.current === fullTargetKey) return;
    void fetchChanges({ force: false });
  }, [enabled, visible, fullTargetKey, fetchChanges]);

  const loadFile = useCallback(
    async (file: GitHubPullRequestFile) => {
      if (!enabled) return;
      const params = scopeParamsRef.current;
      const effectiveBaseSha = mergeBaseShaRef.current ?? rangeRef.current?.from ?? params.baseSha;
      const effectiveHeadSha = rangeRef.current?.to ?? params.headSha;
      if (!effectiveBaseSha || !effectiveHeadSha) return;

      const existing = contentByPathRef.current.get(file.path);
      if (
        existing &&
        (existing.status === 'ready' ||
          existing.status === 'loading' ||
          existing.status === 'unavailable')
      ) {
        return;
      }

      const client = queryClientRef.current;
      const staleTime = resolvePrDiffFileStaleTime(effectiveBaseSha, effectiveHeadSha);
      const fileKey = prDiffFileQueryKey(
        params.workspaceId,
        params.userId,
        params.scopeKey,
        effectiveBaseSha,
        effectiveHeadSha,
        file.path,
        file.status,
        file.previousPath ?? ''
      );
      const cachedFile = client ? readFreshCachedPrDiffFile(client, fileKey, staleTime) : null;
      const writeEntry = (entry: PrFileContent) => {
        const next = new Map(contentByPathRef.current);
        next.set(file.path, entry);
        contentByPathRef.current = next;
        setContentByPath(next);
      };
      if (cachedFile) {
        writeEntry(cachedFile);
        return;
      }

      const targetKey = fullTargetKey;
      const inFlightKey = `${targetKey}:${effectiveBaseSha}:${effectiveHeadSha}:${file.path}:${file.status}:${file.previousPath ?? ''}`;
      const inflight = fileInFlightRef.current.get(inFlightKey);
      if (inflight) return inflight;

      writeEntry({ status: 'loading' });

      let work!: Promise<void>;
      work = (async () => {
        try {
          const nextEntry = client
            ? await client.fetchQuery<PrFileContent>({
                queryKey: fileKey,
                staleTime,
                gcTime: MACHINE_RPC_DEFAULT_GC_TIME_MS,
                retry: false,
                queryFn: async () => {
                  const loaded = await loadFileContentRef.current({
                    file,
                    baseSha: effectiveBaseSha,
                    headSha: effectiveHeadSha,
                  });
                  // Never pin transient fetch errors in the immutable SHA cache.
                  if (loaded.status === 'unavailable' && loaded.reason === 'error') {
                    throw new Error(PR_DIFF_FILE_ERROR_SENTINEL);
                  }
                  return loaded;
                },
              })
            : await loadFileContentRef.current({
                file,
                baseSha: effectiveBaseSha,
                headSha: effectiveHeadSha,
              });
          if (targetKeyRef.current !== targetKey) return;
          writeEntry(nextEntry);
        } catch {
          if (targetKeyRef.current !== targetKey) return;
          writeEntry({ status: 'unavailable', reason: 'error' });
        } finally {
          if (fileInFlightRef.current.get(inFlightKey) === work) {
            fileInFlightRef.current.delete(inFlightKey);
          }
        }
      })();

      fileInFlightRef.current.set(inFlightKey, work);
      await work;
    },
    [enabled, fullTargetKey]
  );

  return {
    state: enabled ? state : 'idle',
    commits,
    files,
    range,
    mergeBaseSha,
    error: externalError ?? error,
    contentByPath,
    refresh,
    loadFile,
  };
}
