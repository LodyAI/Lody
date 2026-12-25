import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import {
  githubCompareCommits,
  githubFetchFileBytesAtCommit,
  githubFetchPullRequestCommits,
  GitHubFileNotFoundError,
  GitHubFileTooLargeError,
  GitHubRateLimitError,
  type GitHubPullRequestFile,
  type GitHubReadRequestOptions,
  type MachineId,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { resolvePrCompareRange, type PrCommitSelection } from '@/lib/github-pr-diff';
import { useGitHubPrIdentity } from './use-github-pr-identity';
import {
  usePrDiffController,
  type PrDiffState,
  type PrFileContent,
  type UsePrDiffResult,
} from './use-pr-diff-controller';

export type GitHubPrDiffState = PrDiffState;
export type GitHubPrFileContent = PrFileContent;
export type UseGitHubPrDiffResult = UsePrDiffResult;

function decodeUtf8Text(bytes: Uint8Array): string {
  if (bytes.includes(0)) throw new Error('binary');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('binary');
  }
}

/**
 * Reconstructs hunk-level old/new text pairs from a GitHub unified diff patch.
 * Used in unauthenticated public-repo mode (saving 2 API calls per file) and as
 * a fallback when the GitHub contents endpoint hits rate limits.
 */
export function reconstructTextPairFromUnifiedPatch(
  patch: string | null | undefined
): { oldText: string; newText: string } | null {
  if (!patch || !patch.trim()) return null;
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const rawLine of patch.split('\n')) {
    if (rawLine.startsWith('@@')) {
      if (oldLines.length > 0 || newLines.length > 0) {
        oldLines.push('');
        newLines.push('');
      }
      continue;
    }
    if (rawLine.startsWith('\\ No newline at end of file')) {
      continue;
    }
    if (rawLine.startsWith('-')) {
      oldLines.push(rawLine.slice(1));
    } else if (rawLine.startsWith('+')) {
      newLines.push(rawLine.slice(1));
    } else if (rawLine.startsWith(' ')) {
      const content = rawLine.slice(1);
      oldLines.push(content);
      newLines.push(content);
    }
  }
  if (oldLines.length === 0 && newLines.length === 0) return null;
  return {
    oldText: oldLines.join('\n'),
    newText: newLines.join('\n'),
  };
}

export function useGitHubPrDiff(input: {
  workspaceId?: string | null;
  sessionId?: string;
  repoFullName?: string | null;
  prNumber?: number | null;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  selection: PrCommitSelection;
  visible?: boolean;
  /** When set, route diff reads through this machine's local `gh` RPC (v4) instead of Cloud/anonymous APIs. */
  machineFallbackMachineId?: MachineId | null;
}): UseGitHubPrDiffResult {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const useMachineGh = Boolean(input.machineFallbackMachineId && runtime);
  const identity = useGitHubPrIdentity({
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    enabled: !useMachineGh,
    visible: input.visible,
  });
  const { runRead: withGitHubTokenRetry } = identity;
  const effectiveRepoFullName = useMachineGh
    ? input.repoFullName?.trim() || null
    : identity.repoFullName;
  const enabled = Boolean(
    (useMachineGh || identity.readReady) &&
    effectiveRepoFullName &&
    input.prNumber &&
    input.baseRef &&
    input.headSha
  );
  const requestKey = JSON.stringify([
    useMachineGh ? `machine:${input.machineFallbackMachineId}` : identity.publicRead,
    identity.repositoryId,
    effectiveRepoFullName,
    input.prNumber,
    input.baseRef,
    input.baseSha,
    input.headSha,
    input.selection,
  ]);

  const loadChanges = useCallback(async () => {
    if (useMachineGh && input.machineFallbackMachineId && runtime) {
      const res = await runtime.requestMachineGitHostControl(input.machineFallbackMachineId, {
        action: 'github-pr-get-changes',
        repoFullName: effectiveRepoFullName!,
        prNumber: input.prNumber!,
        baseRef: input.baseRef!,
        ...(input.baseSha ? { baseSha: input.baseSha } : {}),
        headSha: input.headSha!,
        selection: input.selection,
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      if (!res.mrChanges) {
        throw new Error('Machine returned an empty GitHub changes payload.');
      }
      return res.mrChanges;
    }
    const options: GitHubReadRequestOptions = { cache: 'reload' };
    const commits = await withGitHubTokenRetry(
      input.workspaceId!,
      effectiveRepoFullName!,
      (token) =>
        githubFetchPullRequestCommits(token, effectiveRepoFullName!, input.prNumber!, options),
      identity.repositoryId
    );
    const nextRange = resolvePrCompareRange({
      baseRef: input.baseRef!,
      baseSha: input.baseSha,
      headSha: input.headSha!,
      commits,
      selection: input.selection,
    });
    const comparison = await withGitHubTokenRetry(
      input.workspaceId!,
      effectiveRepoFullName!,
      (token) =>
        githubCompareCommits(token, effectiveRepoFullName!, nextRange.from, nextRange.to, options),
      identity.repositoryId
    );
    return {
      commits,
      files: comparison.files,
      mergeBaseSha: comparison.mergeBaseSha,
    };
  }, [
    effectiveRepoFullName,
    identity.repositoryId,
    input.baseRef,
    input.baseSha,
    input.headSha,
    input.machineFallbackMachineId,
    input.prNumber,
    input.selection,
    input.workspaceId,
    runtime,
    useMachineGh,
    withGitHubTokenRetry,
  ]);

  const loadFileContent = useCallback(
    async ({
      file,
      baseSha,
      headSha,
    }: {
      file: GitHubPullRequestFile;
      baseSha: string;
      headSha: string;
    }): Promise<PrFileContent> => {
      if (!effectiveRepoFullName) {
        return { status: 'unavailable', reason: 'error' };
      }
      if (useMachineGh && input.machineFallbackMachineId && runtime) {
        const res = await runtime.requestMachineGitHostControl(input.machineFallbackMachineId, {
          action: 'github-pr-get-file-content',
          repoFullName: effectiveRepoFullName,
          path: file.path,
          previousPath: file.previousPath ?? null,
          baseSha,
          headSha,
          status: file.status,
        });
        if (res.ok && res.mrFileContent) {
          if (res.mrFileContent.status === 'ready') {
            return {
              status: 'ready',
              oldText: res.mrFileContent.oldText,
              newText: res.mrFileContent.newText,
            };
          }
          if (res.mrFileContent.reason === 'error') {
            const fromPatch = reconstructTextPairFromUnifiedPatch(file.patch);
            if (fromPatch) return { status: 'ready', ...fromPatch };
          }
          return { status: 'unavailable', reason: res.mrFileContent.reason };
        }
        const fromPatch = reconstructTextPairFromUnifiedPatch(file.patch);
        if (fromPatch) return { status: 'ready', ...fromPatch };
        return { status: 'unavailable', reason: 'error' };
      }
      if (!input.workspaceId) {
        return { status: 'unavailable', reason: 'error' };
      }
      if (identity.publicRead) {
        const fromPatch = reconstructTextPairFromUnifiedPatch(file.patch);
        if (fromPatch) {
          return { status: 'ready', ...fromPatch };
        }
      }
      try {
        const read = (token: string, ref: string, readPath: string) =>
          githubFetchFileBytesAtCommit(token, effectiveRepoFullName, readPath, ref);
        const result = await withGitHubTokenRetry(
          input.workspaceId,
          effectiveRepoFullName,
          async (token) => {
            const [oldBytes, newBytes] = await Promise.all([
              file.status === 'added'
                ? Promise.resolve(new Uint8Array())
                : read(token, baseSha, file.previousPath ?? file.path),
              file.status === 'removed'
                ? Promise.resolve(new Uint8Array())
                : read(token, headSha, file.path),
            ]);
            return { oldText: decodeUtf8Text(oldBytes), newText: decodeUtf8Text(newBytes) };
          },
          identity.repositoryId
        );
        return { status: 'ready', ...result };
      } catch (caught) {
        if (caught instanceof GitHubRateLimitError) {
          const fromPatch = reconstructTextPairFromUnifiedPatch(file.patch);
          if (fromPatch) {
            return { status: 'ready', ...fromPatch };
          }
        }
        const reason =
          caught instanceof GitHubFileTooLargeError
            ? 'large'
            : caught instanceof GitHubFileNotFoundError
              ? 'missing'
              : caught instanceof Error && caught.message === 'binary'
                ? 'binary'
                : 'error';
        return { status: 'unavailable', reason };
      }
    },
    [
      effectiveRepoFullName,
      identity.publicRead,
      identity.repositoryId,
      input.machineFallbackMachineId,
      input.workspaceId,
      runtime,
      useMachineGh,
      withGitHubTokenRetry,
    ]
  );

  return usePrDiffController({
    enabled,
    visible: input.visible,
    requestKey,
    baseRef: input.baseRef,
    baseSha: input.baseSha,
    headSha: input.headSha,
    selection: input.selection,
    externalError: useMachineGh ? null : identity.error,
    loadChanges,
    loadFileContent,
  });
}
