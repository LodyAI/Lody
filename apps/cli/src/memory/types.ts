import type { MemoryStorageErrorCode } from '@lody/cloud-api';
import type { CloudMemoryRepoBackend, CloudMemoryStoragePort } from '@lody/platform';
import type {
  MachineId,
  MemoryRepoDoc,
  MemoryRepoId,
  WorkspaceFlockWritableFlock,
  WorkspaceId,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';

/** Typed error raised by Lody Memory storage backends and repository services. */
export class MemoryRepoError extends Error {
  readonly code: MemoryStorageErrorCode;
  readonly currentRevision?: number;

  constructor(code: MemoryStorageErrorCode, message: string, currentRevision?: number) {
    super(message);
    this.name = 'MemoryRepoError';
    this.code = code;
    if (currentRevision !== undefined) {
      this.currentRevision = currentRevision;
    }
  }
}

/** Storage backend contract shared interchangeably by local and cloud Lody Memory repositories. */
export type MemoryRepoBackend = CloudMemoryRepoBackend;

/** Command runner invoked by `LocalFsMemoryBackend` for repository-scoped Git operations. */
export type LocalGitRunner = (input: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly signal?: AbortSignal;
}) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

/** Bootstrap Markdown files loaded from a session's bound Lody Memory repository. */
export interface MemoryRepoBootstrapContext {
  readonly memoryId: MemoryRepoId;
  readonly soulMarkdown?: string;
  readonly indexMarkdown?: string;
}

/** Result of migrating a Lody Memory repository between local and cloud storage. */
export interface MemoryRepoMigrateResult {
  readonly repo: MemoryRepoDoc;
  readonly migratedFiles: number;
}

/** Repository metadata paired with its local filesystem path when hosted on this machine. */
export interface MemoryRepoInfo {
  readonly repo: MemoryRepoDoc;
  readonly localPath?: string;
}

/** Result of restoring a single file or whole local memory repository from a prior commit. */
export interface MemoryRepoRevertResult {
  readonly restoredFiles: number;
}

/** Minimal Workspace Flock repository surface compatible with `LoroRepo`. */
export interface MemoryRepoFlockRepoLike {
  readonly openFlockDoc?: (
    docId: string
  ) => Promise<{ readonly flock: WorkspaceFlockWritableFlock }>;
}

/** Configuration for constructing a workspace-scoped `MemoryRepoService`. */
export interface MemoryRepoServiceOptions {
  readonly repo: MemoryRepoFlockRepoLike;
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly cloudMemory?: CloudMemoryStoragePort | null;
  readonly dataDir?: string;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly runGit?: LocalGitRunner;
}
