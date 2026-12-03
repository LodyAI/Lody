import {
  deleteWorkspaceMemberGitIdentityFromFlock,
  getWorkspaceFlockDocId,
  readWorkspaceMemberGitIdentityFromFlock,
  writeWorkspaceMemberGitIdentityToFlock,
  type MemberGitIdentityPreference,
  type WorkspaceFlockReadableFlock,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import { commitWorkspaceFlockChange, type McpCatalogWriteResult } from './workspace-mcp-store';

export type GitIdentityWriteResult = McpCatalogWriteResult;

type WorkspaceGitIdentityRepo = {
  openFlockDoc(docId: string): Promise<{
    flock: WorkspaceFlockWritableFlock;
    syncOnce(): Promise<unknown>;
  }>;
  flush(): Promise<void>;
};

type WorkspaceGitIdentityReadableRepo = {
  openFlockDoc(docId: string): Promise<{ flock: WorkspaceFlockReadableFlock }>;
};

export async function syncWorkspaceGitIdentityCatalog(
  syncer: {
    syncFlockDocOrThrow(
      docId: string,
      options: { timeoutMs: number; reason: string }
    ): Promise<void>;
  },
  workspaceId: WorkspaceId
): Promise<void> {
  await syncer.syncFlockDocOrThrow(getWorkspaceFlockDocId(workspaceId), {
    timeoutMs: 10_000,
    reason: 'git-identity-read',
  });
}

export async function readWorkspaceMemberGitIdentity(
  repo: WorkspaceGitIdentityReadableRepo,
  workspaceId: WorkspaceId,
  userId: string
): Promise<MemberGitIdentityPreference | undefined> {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return undefined;
  const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  return readWorkspaceMemberGitIdentityFromFlock(handle.flock, normalizedUserId);
}

export async function upsertWorkspaceMemberGitIdentity(
  repo: WorkspaceGitIdentityRepo,
  workspaceId: WorkspaceId,
  userId: string,
  preference: MemberGitIdentityPreference,
  options: { sync?: boolean } = {}
): Promise<GitIdentityWriteResult> {
  return commitWorkspaceFlockChange(repo, workspaceId, options, (flock) =>
    writeWorkspaceMemberGitIdentityToFlock(flock, userId, preference)
  );
}

export async function deleteWorkspaceMemberGitIdentity(
  repo: WorkspaceGitIdentityRepo,
  workspaceId: WorkspaceId,
  userId: string,
  options: { sync?: boolean } = {}
): Promise<GitIdentityWriteResult> {
  return commitWorkspaceFlockChange(repo, workspaceId, options, (flock) =>
    deleteWorkspaceMemberGitIdentityFromFlock(flock, userId)
  );
}
