import type {
  GitLabRepoRef,
  LocalProjectId,
  MachineId,
  SessionMeta,
  SessionToCreate,
} from '@lody/shared';
import {
  resolveProjectGitHubRepo,
  resolveProjectRemoteRepo,
  resolveProjectRepoLabel,
} from '@lody/shared';

function normalizeRepoFullName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export type SessionRepoIdentity =
  | { provider: 'github'; fullName: string }
  | { provider: 'gitlab'; fullName: string; baseUrl?: string };

export type SessionRepoNavigationTarget =
  | { provider: 'github'; repoFullName: string }
  | { provider: 'gitlab'; remoteRepo: GitLabRepoRef; machineId?: MachineId | null };

/**
 * Single-pass derivation of a session's remote repository path and host.
 * Prefers `session.project` (GitHub, GitLab, or local linked remote) and falls
 * back to legacy top-level `repoFullName` (always GitHub).
 */
export function resolveSessionRepoIdentity(
  project: SessionMeta['project'],
  legacyRepoFullName?: string | null
): SessionRepoIdentity | null {
  const remote = resolveProjectRemoteRepo(project);
  if (remote) {
    return remote.provider === 'gitlab'
      ? { provider: 'gitlab', fullName: remote.repoPath, baseUrl: remote.baseUrl }
      : { provider: 'github', fullName: remote.repoPath };
  }
  const legacy = normalizeRepoFullName(legacyRepoFullName);
  return legacy ? { fullName: legacy, provider: 'github' } : null;
}

export type LinkedWorkspaceGitHubRepo = {
  fullName?: string | null;
  repoFullName?: string | null;
  private?: boolean;
};

export function resolveLinkedWorkspaceGitHubRepo(
  repoFullName: string | null | undefined,
  repositories: Iterable<LinkedWorkspaceGitHubRepo> | null | undefined
): { fullName: string; isPublic?: boolean } | null {
  const trimmed = normalizeRepoFullName(repoFullName);
  if (!trimmed || !repositories) return null;
  const needle = trimmed.toLowerCase();
  for (const repo of repositories) {
    const candidate = normalizeRepoFullName(repo.fullName ?? repo.repoFullName);
    if (!candidate || candidate.toLowerCase() !== needle) continue;
    return {
      fullName: candidate,
      ...(typeof repo.private === 'boolean' ? { isPublic: !repo.private } : {}),
    };
  }
  return null;
}

export function resolveSessionRepoFullName(
  session: Pick<SessionMeta, 'project' | 'repoFullName'>
): string {
  return normalizeRepoFullName(resolveProjectGitHubRepo(session.project) ?? session.repoFullName);
}

export function resolveSessionCreateRepoFullName(
  session: Pick<SessionToCreate, 'project' | 'repoFullName'>
): string {
  return normalizeRepoFullName(resolveProjectGitHubRepo(session.project) ?? session.repoFullName);
}

export function getSessionProjectAnalytics(input: {
  project?: SessionMeta['project'];
  repoFullName?: string | null;
}): {
  project_kind: 'github' | 'gitlab' | 'local' | 'chat';
  repo_full_name: string | null;
  local_project_id: LocalProjectId | null;
} {
  const repoLabel = resolveProjectRepoLabel(input.project, input.repoFullName) ?? null;
  const projectKind =
    input.project?.kind === 'local'
      ? 'local'
      : input.project?.kind === 'gitlab'
        ? 'gitlab'
        : input.project?.kind === 'github' || repoLabel
          ? 'github'
          : 'chat';
  return {
    project_kind: projectKind,
    repo_full_name: repoLabel,
    local_project_id: input.project?.kind === 'local' ? input.project.localProjectId : null,
  };
}
