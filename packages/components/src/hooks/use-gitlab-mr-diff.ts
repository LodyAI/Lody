import { useCallback, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import {
  DEFAULT_GITLAB_BASE_URL,
  normalizeGitHostBaseUrl,
  type GitHubPullRequestFile,
  type GitLabRepoRef,
  type MachineId,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import type { PrCommitSelection } from '@/lib/github-pr-diff';
import {
  usePrDiffController,
  type PrFileContent,
  type UsePrDiffResult,
} from './use-pr-diff-controller';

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
}): UsePrDiffResult {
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

  const remoteRepo = useMemo<GitLabRepoRef | null>(
    () =>
      enabled && normalizedRepoPath
        ? { provider: 'gitlab', baseUrl: normalizedBaseUrl, repoPath: normalizedRepoPath }
        : null,
    [enabled, normalizedBaseUrl, normalizedRepoPath]
  );

  const requestKey = JSON.stringify([
    input.machineId,
    normalizedBaseUrl,
    normalizedRepoPath,
    input.mrNumber,
    input.baseSha,
    input.headSha,
    input.selection,
  ]);

  const loadChanges = useCallback(async () => {
    const res = await runtime!.requestMachineGitHostControl(input.machineId!, {
      action: 'mr-get-changes',
      remoteRepo: remoteRepo!,
      mrNumber: input.mrNumber!,
      selection: input.selection,
    });
    if (!res.ok) {
      throw new Error(res.error);
    }
    if (!res.mrChanges) {
      throw new Error('Machine returned an empty GitLab changes payload.');
    }
    return res.mrChanges;
  }, [input.machineId, input.mrNumber, input.selection, remoteRepo, runtime]);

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
      const res = await runtime!.requestMachineGitHostControl(input.machineId!, {
        action: 'mr-get-file-content',
        remoteRepo: remoteRepo!,
        path: file.path,
        previousPath: file.previousPath ?? null,
        baseSha,
        headSha,
        status: file.status,
      });
      if (!res.ok || !res.mrFileContent) {
        return { status: 'unavailable', reason: 'error' };
      }
      return res.mrFileContent.status === 'ready'
        ? {
            status: 'ready',
            oldText: res.mrFileContent.oldText,
            newText: res.mrFileContent.newText,
          }
        : {
            status: 'unavailable',
            reason: res.mrFileContent.reason,
          };
    },
    [input.machineId, remoteRepo, runtime]
  );

  return usePrDiffController({
    enabled,
    visible: input.visible,
    requestKey,
    baseRef: input.baseRef,
    baseSha: input.baseSha,
    headSha: input.headSha,
    selection: input.selection,
    loadChanges,
    loadFileContent,
  });
}
