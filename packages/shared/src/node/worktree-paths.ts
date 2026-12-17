// Node-only entrypoint: re-exports the shared (browser-safe) helpers and injects
// `node:crypto` SHA-256 instead of the pure-JS browser fallback.
import { createHash } from 'node:crypto';

import type { ProjectRef, RepoId } from '..';
import {
  deriveWorktreeRepoId as deriveWorktreeRepoIdShared,
  formatGitLabRepoId,
  formatLocalRepoId,
} from '../worktree-paths';

export {
  assertSafeRepoId,
  GITLAB_REPO_ID_RE,
  LOCAL_REPO_ID_RE,
  parseGitHubRepo,
  deriveRepoIdFromGitHubRepo,
  getDefaultSessionWorkdirFromDotlodyPath,
  getLodyDotlodyPath,
  getLodyReposBaseDir,
  getLodyReposBaseDirFromDotlodyPath,
  getWorktreeHostPath,
  getWorktreeHostPathFromDotlodyPath,
  getWorktreeRelativePath,
  isGitLabRepoId,
  isLocalRepoId,
} from '../worktree-paths';
export type { RepoId, SessionId } from '..';

const nodeSha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

export function deriveRepoIdFromGitLabRepo(ref: {
  baseUrl: string;
  repoPath: string;
}): RepoId {
  return formatGitLabRepoId(ref, nodeSha256Hex);
}

export function deriveRepoIdFromLocalProjectPath(absolutePath: string): RepoId {
  return formatLocalRepoId(absolutePath, nodeSha256Hex);
}

export function deriveWorktreeRepoId(input: {
  project?: ProjectRef | null;
  localProjectRootPath?: string | null;
  repoFullName?: string | null;
}): RepoId | null {
  return deriveWorktreeRepoIdShared(input, nodeSha256Hex);
}
