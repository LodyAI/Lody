// Node-only entrypoint: re-exports the shared (browser-safe) helpers and overrides
// `deriveRepoIdFromLocalProjectPath` to use `node:crypto` instead of the pure-JS SHA-256
// fallback. CLI/Node consumers should import from here so the digest path skips the
// browser shim. Browser code imports directly from `@lody/shared`.
import { createHash } from 'node:crypto';

import type { RepoId } from '..';

export {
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

const LOCAL_REPO_ID_PREFIX = 'local---';
const GITLAB_REPO_ID_PREFIX = 'gitlab---';

function sanitizeGitLabHostSlug(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const slug = parsed.hostname
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    return slug || 'host';
  } catch {
    return 'host';
  }
}

export function deriveRepoIdFromGitLabRepo(ref: {
  baseUrl: string;
  repoPath: string;
}): RepoId {
  const normalizedBase = ref.baseUrl.trim().replace(/\/+$/g, '').toLowerCase();
  const normalizedPath = ref.repoPath
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  if (!normalizedBase || !normalizedPath) {
    throw new Error('Invalid GitLab repository reference: empty baseUrl or repoPath');
  }
  const slug = sanitizeGitLabHostSlug(normalizedBase);
  const hash = createHash('sha256')
    .update(`${normalizedBase}|${normalizedPath}`)
    .digest('hex')
    .slice(0, 12);
  return `${GITLAB_REPO_ID_PREFIX}${slug}---${hash}` as RepoId;
}

function normalizeLocalProjectPathForRepoId(p: string): string {
  const normalized = p.trim().replace(/\\/g, '/');
  if (normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) {
    return normalized;
  }
  return normalized.replace(/\/+$/g, '');
}

export function deriveRepoIdFromLocalProjectPath(absolutePath: string): RepoId {
  const normalized = normalizeLocalProjectPathForRepoId(absolutePath);
  if (!normalized) {
    throw new Error('Invalid local project path: empty value');
  }
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `${LOCAL_REPO_ID_PREFIX}${hash}` as RepoId;
}
