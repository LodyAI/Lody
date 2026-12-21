import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { GitHubPullRequestCommit, GitHubPullRequestFile } from '@lody/shared';
import { resolvePrCompareRange, type PrCommitSelection } from '@/lib/github-pr-diff';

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

export function usePrDiffController({
  enabled,
  visible,
  requestKey,
  baseRef,
  baseSha,
  headSha,
  selection,
  externalError,
  loadChanges,
  loadFileContent,
}: UsePrDiffControllerInput): UsePrDiffResult {
  const [state, setState] = useState<PrDiffState>('idle');
  const [commits, setCommits] = useState<GitHubPullRequestCommit[]>([]);
  const [files, setFiles] = useState<GitHubPullRequestFile[]>([]);
  const [mergeBaseSha, setMergeBaseSha] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [contentByPath, setContentByPath] = useState<Map<string, PrFileContent>>(() => new Map());

  const requestKeyRef = useRef(requestKey);
  const loadedKeyRef = useRef<string | null>(null);
  const contentByPathRef = useRef(contentByPath);
  const changesInFlightRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const fileInFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const loadChangesRef = useRef(loadChanges);
  loadChangesRef.current = loadChanges;
  const loadFileContentRef = useRef(loadFileContent);
  loadFileContentRef.current = loadFileContent;

  useLayoutEffect(() => {
    requestKeyRef.current = requestKey;
  }, [requestKey]);

  useLayoutEffect(() => {
    contentByPathRef.current = contentByPath;
  }, [contentByPath]);

  useEffect(() => {
    return () => {
      requestKeyRef.current = '';
      loadedKeyRef.current = null;
      changesInFlightRef.current = null;
      fileInFlightRef.current.clear();
    };
  }, []);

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

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const targetKey = requestKey;
    if (changesInFlightRef.current?.key === targetKey) {
      return await changesInFlightRef.current.promise;
    }

    setState('loading');
    setError(null);
    setFiles([]);
    setMergeBaseSha(null);
    const empty = new Map<string, PrFileContent>();
    contentByPathRef.current = empty;
    setContentByPath(empty);
    fileInFlightRef.current.clear();

    let work!: Promise<void>;
    work = (async () => {
      try {
        const result = await loadChangesRef.current();
        if (requestKeyRef.current !== targetKey) return;
        setCommits(result.commits);
        setFiles(result.files);
        setMergeBaseSha(result.mergeBaseSha);
        loadedKeyRef.current = targetKey;
        setState('ready');
      } catch (caught) {
        if (requestKeyRef.current !== targetKey) return;
        loadedKeyRef.current = null;
        setError(caught instanceof Error ? caught : new Error(String(caught)));
        setState('error');
      } finally {
        if (changesInFlightRef.current?.promise === work) {
          changesInFlightRef.current = null;
        }
      }
    })();

    changesInFlightRef.current = { key: targetKey, promise: work };
    await work;
  }, [enabled, requestKey]);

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
    if (loadedKeyRef.current === requestKey) return;
    void refresh();
  }, [enabled, visible, requestKey, refresh]);

  const loadFile = useCallback(
    async (file: GitHubPullRequestFile) => {
      if (!enabled) return;
      const effectiveBaseSha = mergeBaseSha ?? range?.from ?? baseSha;
      const effectiveHeadSha = range?.to ?? headSha;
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
      const inflight = fileInFlightRef.current.get(file.path);
      if (inflight) return inflight;

      const targetKey = requestKey;
      const writeEntry = (entry: PrFileContent) => {
        const next = new Map(contentByPathRef.current);
        next.set(file.path, entry);
        contentByPathRef.current = next;
        setContentByPath(next);
      };
      writeEntry({ status: 'loading' });

      let work!: Promise<void>;
      work = (async () => {
        try {
          const nextEntry = await loadFileContentRef.current({
            file,
            baseSha: effectiveBaseSha,
            headSha: effectiveHeadSha,
          });
          if (requestKeyRef.current !== targetKey) return;
          writeEntry(nextEntry);
        } catch {
          if (requestKeyRef.current !== targetKey) return;
          writeEntry({ status: 'unavailable', reason: 'error' });
        } finally {
          if (fileInFlightRef.current.get(file.path) === work) {
            fileInFlightRef.current.delete(file.path);
          }
        }
      })();

      fileInFlightRef.current.set(file.path, work);
      await work;
    },
    [baseSha, enabled, headSha, mergeBaseSha, range?.from, range?.to, requestKey]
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
