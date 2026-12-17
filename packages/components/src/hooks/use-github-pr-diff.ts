import { useCallback } from 'react';
import {
  githubCompareCommits,
  githubFetchFileBytesAtCommit,
  githubFetchPullRequestCommits,
  GitHubFileNotFoundError,
  GitHubFileTooLargeError,
  type GitHubPullRequestFile,
  type GitHubReadRequestOptions,
} from '@lody/shared';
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
}): UseGitHubPrDiffResult {
  const identity = useGitHubPrIdentity({
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    visible: input.visible,
  });
  const { runRead: withGitHubTokenRetry } = identity;
  const enabled = Boolean(
    identity.readReady && input.repoFullName && input.prNumber && input.baseRef && input.headSha
  );
  const requestKey = JSON.stringify([
    identity.publicRead,
    identity.repositoryId,
    identity.repoFullName,
    input.prNumber,
    input.baseRef,
    input.baseSha,
    input.headSha,
    input.selection,
  ]);

  const loadChanges = useCallback(async () => {
    const options: GitHubReadRequestOptions = { cache: 'reload' };
    const commits = await withGitHubTokenRetry(
      input.workspaceId!,
      identity.repoFullName!,
      (token) =>
        githubFetchPullRequestCommits(token, identity.repoFullName!, input.prNumber!, options),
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
      identity.repoFullName!,
      (token) =>
        githubCompareCommits(
          token,
          identity.repoFullName!,
          nextRange.from,
          nextRange.to,
          options
        ),
      identity.repositoryId
    );
    return {
      commits,
      files: comparison.files,
      mergeBaseSha: comparison.mergeBaseSha,
    };
  }, [
    identity.repoFullName,
    identity.repositoryId,
    input.baseRef,
    input.baseSha,
    input.headSha,
    input.prNumber,
    input.selection,
    input.workspaceId,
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
      if (!identity.repoFullName || !input.workspaceId) {
        return { status: 'unavailable', reason: 'error' };
      }
      try {
        const read = (token: string, ref: string, readPath: string) =>
          githubFetchFileBytesAtCommit(token, identity.repoFullName!, readPath, ref);
        const result = await withGitHubTokenRetry(
          input.workspaceId,
          identity.repoFullName,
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
    [identity.repoFullName, identity.repositoryId, input.workspaceId, withGitHubTokenRetry]
  );

  return usePrDiffController({
    enabled,
    visible: input.visible,
    requestKey,
    baseRef: input.baseRef,
    baseSha: input.baseSha,
    headSha: input.headSha,
    selection: input.selection,
    externalError: identity.error,
    loadChanges,
    loadFileContent,
  });
}
