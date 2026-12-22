import { projectGroupDirectory } from '@/session/worktree/project-worktrees';
import { hasReclaimedFiles } from '@/session/worktree/worktree-reclaim';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type LocalProjectId,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  deriveRepoIdFromLocalProjectPath,
  deriveWorktreeRepoId,
  getWorktreeHostPathFromDotlodyPath,
} from '@lody/shared/node/worktree-paths';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';

export type TerminalSessionMetaLookup =
  | { type: 'found'; meta: SessionMeta }
  | { type: 'deleted' }
  | { type: 'missing' };

export type TerminalWorkdirResolverOptions = {
  sessionId: SessionId;
  machineId: MachineId;
  lookupSessionMeta: (sessionId: SessionId) => Promise<TerminalSessionMetaLookup>;
  resolveLocalProjectRootPath: (localProjectId: LocalProjectId) => Promise<string | null>;
  isDirectory?: (path: string) => boolean;
  homeDir?: string;
};

function defaultIsDirectory(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function requireExistingDirectory(
  filePath: string,
  isDirectory: (path: string) => boolean
): string {
  if (!isDirectory(filePath)) {
    throw new Error(`workdir_unavailable:path_not_found:${filePath}`);
  }
  return filePath;
}

/** A Lody-managed worktree; a reclaimed one is recreated by the conversation's next turn. */
function requireWorktreeDirectory(
  worktreePath: string,
  isDirectory: (path: string) => boolean
): string {
  if (!isDirectory(worktreePath) && hasReclaimedFiles(worktreePath)) {
    throw new Error(`workdir_unavailable:workspace_reclaimed:${worktreePath}`);
  }
  return requireExistingDirectory(worktreePath, isDirectory);
}

function resolveDefaultChatWorkdir(
  sessionId: SessionId,
  homeDir: string,
  isDirectory: (path: string) => boolean
): string {
  const workdir = path.join(getLodyDataDir(undefined, homeDir), 'chats', sessionId);
  fs.mkdirSync(workdir, { recursive: true });
  return requireExistingDirectory(workdir, isDirectory);
}

async function resolveTerminalWorkdirForSession(
  sessionId: SessionId,
  options: TerminalWorkdirResolverOptions,
  seen: Set<SessionId>
): Promise<string> {
  if (seen.has(sessionId)) {
    throw new Error(`session_parent_cycle:${sessionId}`);
  }
  seen.add(sessionId);

  const lookup = await options.lookupSessionMeta(sessionId);
  if (lookup.type === 'missing') {
    throw new Error(`session_not_found:${sessionId}`);
  }
  if (lookup.type === 'deleted') {
    throw new Error(`session_deleted:${sessionId}`);
  }

  const meta = lookup.meta;
  if (meta.isArchived) {
    throw new Error(`session_archived:${sessionId}`);
  }
  if (meta.machineId !== options.machineId) {
    throw new Error(`session_machine_mismatch:${sessionId}:${meta.machineId}`);
  }
  if (meta.parentSessionId) {
    return await resolveTerminalWorkdirForSession(meta.parentSessionId, options, seen);
  }

  const isDirectory = options.isDirectory ?? defaultIsDirectory;
  const homeDir = options.homeDir ?? os.homedir();
  const project = meta.project;
  if (meta.projectRun)
    return requireExistingDirectory(
      path.join(projectGroupDirectory(meta.projectRun), 'worktrees', sessionId),
      isDirectory
    );

  if (project?.kind === 'local') {
    const rootPath = await options.resolveLocalProjectRootPath(project.localProjectId);
    if (!rootPath) {
      throw new Error(`workdir_unavailable:local_project_not_found:${project.localProjectId}`);
    }
    if (meta.isWorktree || project.useWorktree === true) {
      const repoId = deriveRepoIdFromLocalProjectPath(rootPath);
      return requireWorktreeDirectory(
        getWorktreeHostPathFromDotlodyPath(repoId, sessionId, getLodyDataDir(undefined, homeDir)),
        isDirectory
      );
    }
    return requireExistingDirectory(rootPath, isDirectory);
  }

  const managedRepoId = deriveWorktreeRepoId({
    project,
    repoFullName: meta.repoFullName,
  });
  if (managedRepoId) {
    return requireWorktreeDirectory(
      getWorktreeHostPathFromDotlodyPath(
        managedRepoId,
        sessionId,
        getLodyDataDir(undefined, homeDir)
      ),
      isDirectory
    );
  }

  return resolveDefaultChatWorkdir(sessionId, homeDir, isDirectory);
}

export async function resolveTerminalWorkdirFromMetadata(
  options: TerminalWorkdirResolverOptions
): Promise<string> {
  return await resolveTerminalWorkdirForSession(options.sessionId, options, new Set());
}
