import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  DEFAULT_GITLAB_BASE_URL,
  normalizeGitHostBaseUrl,
  type GitHubPullRequestCommit,
  type GitHubPullRequestFile,
  type GitLabRepoRef,
  type MachineId,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { resolvePrCompareRange, type PrCommitSelection } from '@/lib/github-pr-diff';
import type {
  GitHubPrDiffState,
  GitHubPrFileContent,
  UseGitHubPrDiffResult,
} from './use-github-pr-diff';

export function useGitLabMrDiff(input: {
  machineId?: MachineId | null;
  baseUrl?: string | null;
  repoPath?: string | null;
  mrNumber?: number | null;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  selection: PrCommitSelection;
  enabled?: boolean;
  visible?: boolean;
}): UseGitHubPrDiffResult {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const normalizedBaseUrl =
    normalizeGitHostBaseUrl(input.baseUrl ?? DEFAULT_GITLAB_BASE_URL) ?? DEFAULT_GITLAB_BASE_URL;
  const normalizedRepoPath = input.repoPath?.trim() ?? '';
  const enabled = Boolean(
    (input.enabled ?? true) &&
    runtime &&
    input.machineId &&
    normalizedRepoPath &&
    input.mrNumber &&
    input.headSha
  );

  const remoteRepo: GitLabRepoRef | null =
    enabled && normalizedRepoPath
      ? { provider: 'gitlab', baseUrl: normalizedBaseUrl, repoPath: normalizedRepoPath }
      : null;

  const [state, setState] = useState<GitHubPrDiffState>('idle');
  const [commits, setCommits] = useState<GitHubPullRequestCommit[]>([]);
  const [files, setFiles] = useState<GitHubPullRequestFile[]>([]);
  const [mergeBaseSha, setMergeBaseSha] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [contentByPath, setContentByPath] = useState<Map<string, GitHubPrFileContent>>(new Map());

  const requestKey = JSON.stringify([
    input.machineId,
    normalizedBaseUrl,
    normalizedRepoPath,
    input.mrNumber,
    input.baseSha,
    input.headSha,
    input.selection,
  ]);
  const requestKeyRef = useRef(requestKey);
  const inFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  useLayoutEffect(() => {
    requestKeyRef.current = requestKey;
  }, [requestKey]);

  const range = useMemo(() => {
    if (!input.baseRef || !input.headSha) return null;
    return resolvePrCompareRange({
      baseRef: input.baseRef,
      baseSha: input.baseSha,
      headSha: input.headSha,
      commits,
      selection: input.selection,
    });
  }, [commits, input.baseRef, input.baseSha, input.headSha, input.selection]);

  const refresh = useCallback(async () => {
    if (!enabled || !runtime || !input.machineId || !remoteRepo || !input.mrNumber) return;
    const targetKey = requestKey;
    setState('loading');
    setError(null);
    setContentByPath(new Map());
    inFlightRef.current.clear();

    try {
      const res = await runtime.requestMachineGitHostControl(input.machineId, {
        action: 'mr-get-changes',
        remoteRepo,
        mrNumber: input.mrNumber,
        selection: input.selection,
      });
      if (requestKeyRef.current !== targetKey) return;
      if (!res.ok) {
        throw new Error(res.error);
      }
      if (!res.mrChanges) {
        throw new Error('Machine returned an empty GitLab changes payload.');
      }
      setCommits(res.mrChanges.commits);
      setFiles(res.mrChanges.files);
      setMergeBaseSha(res.mrChanges.mergeBaseSha);
      setState('ready');
    } catch (err) {
      if (requestKeyRef.current !== targetKey) return;
      setError(err instanceof Error ? err : new Error(String(err)));
      setState('error');
    }
  }, [enabled, input.machineId, input.mrNumber, input.selection, remoteRepo, requestKey, runtime]);

  useEffect(() => {
    if (!enabled) {
      setState('idle');
      setCommits([]);
      setFiles([]);
      setMergeBaseSha(null);
      setError(null);
      setContentByPath(new Map());
      inFlightRef.current.clear();
      return;
    }
    if (input.visible === false) return;
    void refresh();
  }, [enabled, input.visible, refresh]);

  const loadFile = useCallback(
    async (file: GitHubPullRequestFile) => {
      if (!enabled || !runtime || !input.machineId || !remoteRepo) return;
      const baseSha = mergeBaseSha ?? range?.from ?? input.baseSha;
      const headSha = range?.to ?? input.headSha;
      if (!baseSha || !headSha) return;

      const existing = contentByPath.get(file.path);
      if (existing && (existing.status === 'ready' || existing.status === 'loading')) return;
      const inflight = inFlightRef.current.get(file.path);
      if (inflight) return inflight;

      const targetKey = requestKey;
      setContentByPath((prev) => {
        const next = new Map(prev);
        next.set(file.path, { status: 'loading' });
        return next;
      });

      const work = (async () => {
        try {
          const res = await runtime.requestMachineGitHostControl(input.machineId!, {
            action: 'mr-get-file-content',
            remoteRepo,
            path: file.path,
            previousPath: file.previousPath ?? null,
            baseSha,
            headSha,
            status: file.status,
          });
          if (requestKeyRef.current !== targetKey) return;
          if (!res.ok || !res.mrFileContent) {
            setContentByPath((prev) => {
              const next = new Map(prev);
              next.set(file.path, { status: 'unavailable', reason: 'error' });
              return next;
            });
            return;
          }
          const payload = res.mrFileContent;
          setContentByPath((prev) => {
            const next = new Map(prev);
            if (payload.status === 'ready') {
              next.set(file.path, {
                status: 'ready',
                oldText: payload.oldText,
                newText: payload.newText,
              });
            } else {
              next.set(file.path, {
                status: 'unavailable',
                reason: payload.reason,
              });
            }
            return next;
          });
        } catch {
          if (requestKeyRef.current !== targetKey) return;
          setContentByPath((prev) => {
            const next = new Map(prev);
            next.set(file.path, { status: 'unavailable', reason: 'error' });
            return next;
          });
        } finally {
          inFlightRef.current.delete(file.path);
        }
      })();

      inFlightRef.current.set(file.path, work);
      await work;
    },
    [
      contentByPath,
      enabled,
      input.baseSha,
      input.headSha,
      input.machineId,
      mergeBaseSha,
      range?.from,
      range?.to,
      remoteRepo,
      requestKey,
      runtime,
    ]
  );

  return {
    state,
    commits,
    files,
    range,
    mergeBaseSha,
    error,
    contentByPath,
    refresh,
    loadFile,
  };
}
