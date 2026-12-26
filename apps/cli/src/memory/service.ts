import { createHash } from 'node:crypto';
import {
  resolveMemoryRepoScope,
  type MemoryStorageDeleteOptions,
  type MemoryStorageEntry,
  type MemoryStorageMoveOptions,
  type MemoryStorageReadResult,
  type MemoryStorageSearchHit,
  type MemoryStorageSearchOptions,
  type MemoryStorageStatus,
  type MemoryStorageWriteOptions,
  type MemoryStorageWriteResult,
} from '@lody/cloud-api';
import {
  executeMemoryContentAction,
  memoryErrorResponse,
  normalizeMemoryError as normalizePlatformMemoryError,
  toCloudMemoryRepoRef,
  type CloudMemoryStoragePort,
} from '@lody/platform';
import {
  DEFAULT_MEMORY_INDEX_CONTENT,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  MEMORY_SOUL_FILE,
  MachineMemoryRepoRequestSchema,
  buildDefaultSoulMarkdown,
  createMemoryRepoDoc,
  createMemoryRepoId,
  deleteMemoryRepoFromFlock,
  getWorkspaceFlockDocId,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  isValidMemoryRepoId,
  readMemoryRepoFromFlock,
  readMemoryReposFromFlock,
  validateMemoryPrefix,
  validateMemoryRelativePath,
  writeMemoryRepoToFlock,
  type MachineId,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MemoryBinding,
  type MemoryRepoCommit,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type WorkspaceFlockReadableFlock,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { LocalFsMemoryBackend, getMemoryRepoDir } from './local-backend';
import {
  MemoryRepoError,
  type LocalGitRunner,
  type MemoryRepoBackend,
  type MemoryRepoBootstrapContext,
  type MemoryRepoFlockRepoLike,
  type MemoryRepoInfo,
  type MemoryRepoMigrateResult,
  type MemoryRepoRevertResult,
  type MemoryRepoServiceOptions,
} from './types';

/** Input payload for creating a new Lody Memory repository. */
export type CreateMemoryRepoInput = Omit<
  Extract<MachineMemoryRepoRequest, { action: 'createRepo' }>,
  'action' | 'workspaceId'
>;

/** Input payload for updating metadata of an existing Lody Memory repository. */
export type UpdateMemoryRepoInput = Omit<
  Extract<MachineMemoryRepoRequest, { action: 'updateRepo' }>,
  'action' | 'workspaceId'
>;

const DEFAULT_SEARCH_ALL_LIMIT = 30;
const MAX_SEARCH_ALL_LIMIT = 100;
const SCOPE_ROLLBACK_TIMEOUT_MS = 15_000;
const MIGRATION_IO_CONCURRENCY = 4;

async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError: unknown = null;
  let hasError = false;

  const runWorker = async () => {
    while (!hasError) {
      if (signal?.aborted) {
        hasError = true;
        firstError = new MemoryRepoError('unavailable', 'Memory operation aborted');
        return;
      }
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        out[index] = await worker(items[index]!);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (hasError) throw firstError;
  return out;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toMemoryRepoError(error: unknown): MemoryRepoError {
  if (error instanceof MemoryRepoError) return error;
  const normalized = normalizePlatformMemoryError(error);
  return new MemoryRepoError(normalized.code, normalized.message, normalized.currentRevision);
}

function assertValidRelativePath(rawPath: string): string {
  const validated = validateMemoryRelativePath(rawPath);
  if (!validated.ok) throw new MemoryRepoError('invalid_path', validated.error);
  return validated.path;
}

function assertValidPrefix(rawPrefix?: string): string {
  const validated = validateMemoryPrefix(rawPrefix);
  if (!validated.ok) throw new MemoryRepoError('invalid_path', validated.error);
  return validated.prefix;
}

function assertWithinMaxBytes(content: string, relPath: string): void {
  if (Buffer.byteLength(content, 'utf8') > MEMORY_FILE_MAX_BYTES) {
    throw new MemoryRepoError(
      'payload_too_large',
      `Memory file ${relPath} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
    );
  }
}

function assertNotAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) {
    throw new MemoryRepoError('unavailable', message);
  }
}

function readOwnedDocOrThrow(
  flock: WorkspaceFlockReadableFlock,
  memoryId: MemoryRepoId,
  requesterUserId: string,
  actionVerb: string
): MemoryRepoDoc {
  const doc = readMemoryRepoFromFlock(flock, memoryId);
  if (!doc) {
    throw new MemoryRepoError('not_found', `Memory repository not found: ${memoryId}`);
  }
  if (doc.ownerUserId !== requesterUserId) {
    throw new MemoryRepoError(
      'access_denied',
      `Only the repository owner can ${actionVerb} this memory repository`
    );
  }
  return doc;
}

/** Coordinates Workspace Flock catalog metadata, access control, and storage backends for Lody Memory. */
export class MemoryRepoService {
  private readonly repo: MemoryRepoFlockRepoLike;
  private readonly workspaceId: WorkspaceId;
  private readonly machineId: MachineId;
  private readonly userId: string;
  private readonly cloudMemory: CloudMemoryStoragePort | null;
  private readonly dataDir?: string;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly runGit?: LocalGitRunner;
  /** Per-repository guard serializing control ops (`updateRepo`, `deleteRepo`, `migrateStorage`) against mutations. */
  private readonly activeControlOps = new Set<string>();

  constructor(options: MemoryRepoServiceOptions) {
    this.repo = options.repo;
    this.workspaceId = options.workspaceId;
    this.machineId = options.machineId;
    this.userId = options.userId;
    this.cloudMemory = options.cloudMemory ?? null;
    this.dataDir = options.dataDir;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.runGit = options.runGit;
  }

  /** Reports whether optional cloud memory storage is available and provisioned for this workspace. */
  async getCloudStatus(signal?: AbortSignal): Promise<MemoryStorageStatus> {
    if (!this.cloudMemory) {
      return { available: false, provisioned: false, reason: 'unavailable' };
    }
    const cloudMemory = this.cloudMemory;
    return await this.runBackendOp(() => cloudMemory.getStatus(this.workspaceId, signal));
  }

  /** Reads a single `MemoryRepoDoc` from the Workspace Flock, returning `null` when absent or unreadable. */
  async getRepoDoc(memoryId: MemoryRepoId): Promise<MemoryRepoDoc | null> {
    if (!isValidMemoryRepoId(memoryId)) return null;
    return await this.withFlockRead(
      (flock) => readMemoryRepoFromFlock(flock, memoryId) ?? null,
      null
    );
  }

  /** Lists every `MemoryRepoDoc` registered in the Workspace Flock, returning `[]` when unreadable. */
  async listRepoDocs(): Promise<MemoryRepoDoc[]> {
    return await this.withFlockRead((flock) => readMemoryReposFromFlock(flock), []);
  }

  /** Creates a new Lody Memory repository, initializes starter files, and persists its Flock record. */
  async createRepo(
    input: CreateMemoryRepoInput,
    requesterUserId: string,
    signal?: AbortSignal
  ): Promise<MemoryRepoDoc> {
    const ownerUserId = requesterUserId.trim();
    if (!ownerUserId) {
      throw new MemoryRepoError('access_denied', 'Requester user ID is required');
    }
    const name = input.name.trim();
    if (!name || name.length > 120) {
      throw new MemoryRepoError(
        'invalid_path',
        'Memory repository name must be 1 to 120 characters'
      );
    }
    if (input.description !== undefined && input.description.length > 500) {
      throw new MemoryRepoError(
        'invalid_path',
        'Memory repository description exceeds 500 characters'
      );
    }
    if (input.id !== undefined && !isValidMemoryRepoId(input.id)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${input.id}`);
    }

    const extraFiles = new Map<string, string>();
    if (input.initialFiles) {
      for (const [rawPath, content] of Object.entries(input.initialFiles)) {
        const relPath = assertValidRelativePath(rawPath);
        assertWithinMaxBytes(content, relPath);
        extraFiles.set(relPath, content);
      }
    }
    const soulContent =
      input.initialSoul !== undefined
        ? input.initialSoul
        : (extraFiles.get(MEMORY_SOUL_FILE) ?? buildDefaultSoulMarkdown({ name }));
    const indexContent =
      input.initialIndex !== undefined
        ? input.initialIndex
        : (extraFiles.get(MEMORY_INDEX_FILE) ?? DEFAULT_MEMORY_INDEX_CONTENT);
    assertWithinMaxBytes(soulContent, MEMORY_SOUL_FILE);
    assertWithinMaxBytes(indexContent, MEMORY_INDEX_FILE);
    extraFiles.delete(MEMORY_SOUL_FILE);
    extraFiles.delete(MEMORY_INDEX_FILE);

    const existing = await this.withFlockStrict((flock) => readMemoryReposFromFlock(flock));
    const existingIds = new Set(existing.map((entry) => entry.id));
    if (input.id !== undefined && existingIds.has(input.id)) {
      throw new MemoryRepoError('already_exists', `Memory repository already exists: ${input.id}`);
    }
    const id = input.id ?? createMemoryRepoId(name, existingIds);

    const storageKind = input.storageKind ?? 'local';
    const timestamp = this.now();
    let doc: MemoryRepoDoc;
    try {
      doc = createMemoryRepoDoc({
        id,
        name,
        description: input.description,
        ownerUserId,
        visibility: input.visibility ?? 'private',
        storage:
          storageKind === 'cloud'
            ? { kind: 'cloud' }
            : { kind: 'local', machineId: this.machineId },
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 1,
      });
    } catch (error) {
      throw new MemoryRepoError('invalid_path', formatErrorMessage(error));
    }

    if (storageKind === 'cloud') {
      const cloudMemory = await this.requireProvisionedCloud(signal);
      const backend = cloudMemory.openRepo(toCloudMemoryRepoRef(this.workspaceId, doc));
      const starterFiles: Array<readonly [string, string]> = [
        [MEMORY_SOUL_FILE, soulContent],
        [MEMORY_INDEX_FILE, indexContent],
        ...extraFiles.entries(),
      ];
      if (backend.writeBatch) {
        await this.runBackendOp(() =>
          backend.writeBatch!(
            starterFiles.map(([relPath, content]) => ({ path: relPath, content })),
            { snapshotMessage: 'Initialize memory repository' },
            signal
          )
        );
      } else {
        for (const [relPath, content] of starterFiles) {
          await this.runBackendOp(() =>
            backend.write(relPath, content, { mode: 'replace' }, signal)
          );
        }
      }
    } else {
      const backend = this.openLocalBackend(doc.id);
      await backend.ensureInitialized(
        {
          soul: soulContent,
          index: indexContent,
          files: Object.fromEntries(extraFiles),
        },
        signal
      );
    }

    await this.withFlockStrict((flock) => {
      if (readMemoryRepoFromFlock(flock, doc.id)) {
        throw new MemoryRepoError('already_exists', `Memory repository already exists: ${doc.id}`);
      }
      writeMemoryRepoToFlock(flock, doc);
    });
    return doc;
  }

  /**
   * Updates metadata on an existing Lody Memory repository. Restricted to its owner.
   *
   * When a cloud repository changes CloudFS namespace (`private` <-> `shared`), the remote
   * prefix move is compensated if committing the updated Flock record fails or detects drift.
   */
  async updateRepo(
    input: UpdateMemoryRepoInput,
    requesterUserId: string,
    signal?: AbortSignal
  ): Promise<MemoryRepoDoc> {
    if (!isValidMemoryRepoId(input.memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${input.memoryId}`);
    }
    if (input.name !== undefined) {
      const trimmedName = input.name.trim();
      if (!trimmedName || trimmedName.length > 120) {
        throw new MemoryRepoError(
          'invalid_path',
          'Memory repository name must be 1 to 120 characters'
        );
      }
    }
    if (input.description !== undefined && input.description.length > 500) {
      throw new MemoryRepoError(
        'invalid_path',
        'Memory repository description exceeds 500 characters'
      );
    }

    return await this.withControlOpLock(input.memoryId, async () => {
      const existing = await this.withFlockStrict((flock) =>
        readOwnedDocOrThrow(flock, input.memoryId, requesterUserId, 'update')
      );
      const nextVisibility = input.visibility ?? existing.visibility;
      const nextArchived =
        input.isArchived !== undefined
          ? input.isArchived
            ? true
            : undefined
          : existing.isArchived;

      let movedScope: {
        readonly fromScope: 'private' | 'shared';
        readonly toScope: 'private' | 'shared';
      } | null = null;

      if (existing.storage.kind === 'cloud') {
        const fromScope = resolveMemoryRepoScope(existing);
        const toScope = resolveMemoryRepoScope({
          visibility: nextVisibility,
          isArchived: nextArchived,
        });
        if (fromScope !== toScope) {
          if (!this.cloudMemory) {
            throw new MemoryRepoError(
              'unavailable',
              'Cloud memory storage is unavailable; cannot change repository scope'
            );
          }
          const cloudMemory = this.cloudMemory;
          await this.runBackendOp(() =>
            cloudMemory.moveRepoScope(
              {
                workspaceId: this.workspaceId,
                memoryId: existing.id,
                ownerUserId: existing.ownerUserId,
                fromScope,
                toScope,
              },
              signal
            )
          );
          movedScope = { fromScope, toScope };
        }
      }

      try {
        return await this.withFlockStrict((flock) => {
          const doc = readOwnedDocOrThrow(flock, input.memoryId, requesterUserId, 'update');
          if (
            movedScope &&
            (doc.storage.kind !== 'cloud' || resolveMemoryRepoScope(doc) !== movedScope.fromScope)
          ) {
            throw new MemoryRepoError(
              'conflict',
              'Memory repository metadata changed concurrently; retry'
            );
          }
          const nextDescription =
            input.description !== undefined
              ? input.description.trim() || undefined
              : doc.description;
          const updated = createMemoryRepoDoc({
            id: doc.id,
            name: input.name !== undefined ? input.name.trim() : doc.name,
            description: nextDescription,
            ownerUserId: doc.ownerUserId,
            visibility: nextVisibility,
            storage: doc.storage,
            isArchived: nextArchived,
            createdAt: doc.createdAt,
            updatedAt: this.now(),
            revision: doc.revision + 1,
          });
          writeMemoryRepoToFlock(flock, updated);
          return updated;
        });
      } catch (flockError) {
        if (movedScope && this.cloudMemory) {
          try {
            await this.cloudMemory.moveRepoScope(
              {
                workspaceId: this.workspaceId,
                memoryId: existing.id,
                ownerUserId: existing.ownerUserId,
                fromScope: movedScope.toScope,
                toScope: movedScope.fromScope,
              },
              AbortSignal.timeout(SCOPE_ROLLBACK_TIMEOUT_MS)
            );
          } catch (rollbackError) {
            throw new MemoryRepoError(
              'unavailable',
              `Failed to persist repository update (${formatErrorMessage(flockError)}); rolling back cloud scope move also failed (${formatErrorMessage(rollbackError)})`
            );
          }
        }
        throw flockError;
      }
    });
  }

  /** Returns repository metadata plus its local directory path when hosted on this machine. */
  async getRepoInfo(memoryId: MemoryRepoId, requesterUserId: string): Promise<MemoryRepoInfo> {
    const doc = await this.requireAccessibleDoc(memoryId, requesterUserId);
    return {
      repo: doc,
      ...(doc.storage.kind === 'local' && doc.storage.machineId === this.machineId
        ? { localPath: this.openLocalBackend(doc.id).getLocalPath() }
        : {}),
    };
  }

  /** Lists commit/snapshot history for a local or cloud repository. */
  async listHistory(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    options?: { readonly path?: string; readonly limit?: number },
    signal?: AbortSignal
  ): Promise<readonly MemoryRepoCommit[]> {
    const relPath = options?.path !== undefined ? assertValidRelativePath(options.path) : undefined;
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    const historyOptions = {
      ...(relPath !== undefined ? { path: relPath } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    };
    return await this.runBackendOp(() => backend.listHistory(historyOptions, signal));
  }

  /** Restores a file or whole memory repository from `sha` via a new forward commit/snapshot. */
  async revertCommit(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    sha: string,
    options?: { readonly path?: string },
    signal?: AbortSignal
  ): Promise<MemoryRepoRevertResult> {
    if (!MEMORY_REPO_COMMIT_ID_PATTERN.test(sha)) {
      throw new MemoryRepoError('invalid_path', `Invalid commit identifier: ${sha}`);
    }
    this.assertNotBusy(memoryId);
    const relPath = options?.path !== undefined ? assertValidRelativePath(options.path) : undefined;
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() =>
      backend.revertCommit(sha, relPath !== undefined ? { path: relPath } : undefined, signal)
    );
  }

  /** Permanently deletes a repository row (including archived repos), removing backing storage first. */
  async deleteRepo(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    options?: { readonly deleteLocalFiles?: boolean },
    signal?: AbortSignal
  ): Promise<{ readonly deleted: true }> {
    if (!isValidMemoryRepoId(memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${memoryId}`);
    }
    return await this.withControlOpLock(memoryId, async () => {
      const doc = await this.withFlockStrict((flock) =>
        readOwnedDocOrThrow(flock, memoryId, requesterUserId, 'delete')
      );
      if (doc.storage.kind === 'cloud') {
        if (!this.cloudMemory) {
          throw new MemoryRepoError(
            'unavailable',
            'Cloud memory storage is unavailable; cannot delete cloud repository'
          );
        }
        const cloudMemory = this.cloudMemory;
        await this.runBackendOp(() =>
          cloudMemory.deleteRepo(toCloudMemoryRepoRef(this.workspaceId, doc), signal)
        );
      } else if (options?.deleteLocalFiles === true) {
        if (doc.storage.machineId !== this.machineId) {
          throw new MemoryRepoError(
            'unavailable',
            'Connect to the host machine to delete local files'
          );
        }
        await this.runBackendOp(() => this.openLocalBackend(doc.id).removeLocalDirectory(signal));
      }
      await this.withFlockStrict((flock) => {
        const latest = readMemoryRepoFromFlock(flock, doc.id);
        if (!latest) return;
        if (latest.ownerUserId !== requesterUserId) {
          throw new MemoryRepoError(
            'access_denied',
            'Only the repository owner can delete this memory repository'
          );
        }
        deleteMemoryRepoFromFlock(flock, doc.id);
      });
      return { deleted: true as const };
    });
  }

  async listFiles(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    prefix?: string,
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageEntry[]> {
    const normalizedPrefix = assertValidPrefix(prefix);
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() => backend.list(normalizedPrefix || undefined, signal));
  }

  async readFile(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    filePath: string,
    signal?: AbortSignal
  ): Promise<MemoryStorageReadResult> {
    const relPath = assertValidRelativePath(filePath);
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() => backend.read(relPath, signal));
  }

  async writeFile(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    filePath: string,
    content: string,
    options?: MemoryStorageWriteOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageWriteResult> {
    this.assertNotBusy(memoryId);
    const relPath = assertValidRelativePath(filePath);
    assertWithinMaxBytes(content, relPath);
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() => backend.write(relPath, content, options, signal));
  }

  async moveFile(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    fromPath: string,
    toPath: string,
    options?: MemoryStorageMoveOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageWriteResult> {
    this.assertNotBusy(memoryId);
    const fromRel = assertValidRelativePath(fromPath);
    const toRel = assertValidRelativePath(toPath);
    if (fromRel === MEMORY_INDEX_FILE) {
      throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be moved');
    }
    if (fromRel === toRel) {
      throw new MemoryRepoError('invalid_path', 'Source and destination paths must differ');
    }
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() => backend.move(fromRel, toRel, options, signal));
  }

  async deleteFile(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    filePath: string,
    options?: MemoryStorageDeleteOptions,
    signal?: AbortSignal
  ): Promise<{ readonly deleted: boolean }> {
    this.assertNotBusy(memoryId);
    const relPath = assertValidRelativePath(filePath);
    if (relPath === MEMORY_INDEX_FILE) {
      throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be deleted');
    }
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() => backend.delete(relPath, options, signal));
  }

  async search(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    options: MemoryStorageSearchOptions,
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageSearchHit[]> {
    const normalizedPrefix = assertValidPrefix(options.prefix);
    const backend = await this.requireAccessibleBackend(memoryId, requesterUserId);
    return await this.runBackendOp(() =>
      backend.search(
        {
          query: options.query,
          ...(normalizedPrefix ? { prefix: normalizedPrefix } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        },
        signal
      )
    );
  }

  /** Searches across every accessible, reachable repository in this workspace, sorted by score. */
  async searchAll(
    requesterUserId: string,
    query: string,
    limit?: number,
    signal?: AbortSignal
  ): Promise<MemoryStorageSearchHit[]> {
    if (!requesterUserId || !query.trim()) return [];
    const cappedLimit = Math.min(
      MAX_SEARCH_ALL_LIMIT,
      Math.max(1, Math.floor(limit ?? DEFAULT_SEARCH_ALL_LIMIT))
    );
    const docs = (await this.listRepoDocs()).filter((doc) =>
      isMemoryRepoAccessibleToUser(doc, requesterUserId)
    );
    const hits: MemoryStorageSearchHit[] = [];
    for (const doc of docs) {
      assertNotAborted(signal, 'Memory search aborted');
      const backend = this.tryResolveBackend(doc);
      if (!backend) continue;
      try {
        const repoHits = await this.runBackendOp(() =>
          backend.search({ query, limit: cappedLimit }, signal)
        );
        for (const hit of repoHits) {
          hits.push({ ...hit, memoryId: doc.id });
        }
      } catch (error) {
        assertNotAborted(signal, 'Memory search aborted');
        this.logger.debug(
          `[memory] skipping unreachable repository ${doc.id} during searchAll: ${formatErrorMessage(error)}`
        );
      }
    }
    hits.sort(
      (left, right) =>
        (right.score ?? 0) - (left.score ?? 0) ||
        compareCodeUnits(left.memoryId ?? '', right.memoryId ?? '') ||
        compareCodeUnits(left.path, right.path) ||
        (left.line ?? 0) - (right.line ?? 0)
    );
    return hits.slice(0, cappedLimit);
  }

  /** Copies validated content files between local and cloud backends while preserving `memoryId`. */
  async migrateStorage(
    memoryId: MemoryRepoId,
    targetKind: 'local' | 'cloud',
    requesterUserId: string,
    signal?: AbortSignal
  ): Promise<MemoryRepoMigrateResult> {
    if (!isValidMemoryRepoId(memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${memoryId}`);
    }
    return await this.withControlOpLock(memoryId, async () => {
      const doc = await this.withFlockStrict((flock) =>
        readOwnedDocOrThrow(flock, memoryId, requesterUserId, 'migrate')
      );
      if (
        (targetKind === 'cloud' && doc.storage.kind === 'cloud') ||
        (targetKind === 'local' &&
          doc.storage.kind === 'local' &&
          doc.storage.machineId === this.machineId)
      ) {
        return { repo: doc, migratedFiles: 0 };
      }

      const source = this.resolveBackendOrThrow(doc);
      const sourcePathSet = await this.listValidatedContentPaths(source, signal);
      if (!sourcePathSet.has(MEMORY_INDEX_FILE)) {
        throw new MemoryRepoError(
          'not_found',
          'Source memory repository is missing MEMORY.md and cannot be migrated'
        );
      }

      const sourcePathsList = [...sourcePathSet];
      const filesToCopy = await runBounded(
        sourcePathsList,
        MIGRATION_IO_CONCURRENCY,
        async (relPath) => {
          assertNotAborted(signal, 'Memory storage migration aborted');
          const file = await this.runBackendOp(() => source.read(relPath, signal));
          return {
            path: relPath,
            content: file.content,
            sizeBytes: Buffer.byteLength(file.content, 'utf8'),
            sha256: file.sha256 ?? createHash('sha256').update(file.content, 'utf8').digest('hex'),
            revision: file.revision,
            ...(file.tags ? { tags: file.tags } : {}),
            ...(file.description !== undefined ? { description: file.description } : {}),
          };
        },
        signal
      );

      let destination: MemoryRepoBackend;
      if (targetKind === 'cloud') {
        const cloudMemory = await this.requireProvisionedCloud(signal);
        destination = cloudMemory.openRepo(toCloudMemoryRepoRef(this.workspaceId, doc));
        await this.assertNoUnexpectedDestinationFiles(destination, sourcePathSet, signal);
      } else {
        const localDestination = this.openLocalBackend(doc.id);
        // Inspect existing destination content before initializing so leftover files from a
        // previous round-trip migration are caught before overwriting anything.
        await this.assertNoUnexpectedDestinationFiles(localDestination, sourcePathSet, signal);
        await localDestination.ensureInitialized(undefined, signal);
        destination = localDestination;
      }

      if (destination.writeBatch) {
        await this.runBackendOp(() =>
          destination.writeBatch!(
            filesToCopy.map((file) => ({
              path: file.path,
              content: file.content,
              ...(file.tags ? { tags: file.tags } : {}),
              ...(file.description !== undefined ? { description: file.description } : {}),
            })),
            {
              snapshotMessage:
                targetKind === 'cloud'
                  ? 'Migrate memory repository to cloud'
                  : 'Migrate memory repository to local',
            },
            signal
          )
        );
      } else {
        for (const file of filesToCopy) {
          assertNotAborted(signal, 'Memory storage migration aborted');
          await this.runBackendOp(() =>
            destination.write(
              file.path,
              file.content,
              {
                mode: 'replace',
                ...(file.tags ? { tags: file.tags } : {}),
                ...(file.description !== undefined ? { description: file.description } : {}),
              },
              signal
            )
          );
        }
      }

      // Confirm source did not change while migrating and destination matches source exactly.
      const [sourcePathsAfter, dstPathsAfter] = await Promise.all([
        this.listValidatedContentPaths(source, signal),
        this.listValidatedContentPaths(destination, signal),
      ]);
      if (
        sourcePathsAfter.size !== sourcePathSet.size ||
        sourcePathsList.some((p) => !sourcePathsAfter.has(p))
      ) {
        throw new MemoryRepoError(
          'conflict',
          'Source memory repository changed during migration; retry'
        );
      }
      if (
        dstPathsAfter.size !== sourcePathSet.size ||
        sourcePathsList.some((p) => !dstPathsAfter.has(p))
      ) {
        throw new MemoryRepoError(
          'conflict',
          'Destination file set does not match source after migration'
        );
      }

      await Promise.all([
        runBounded(
          filesToCopy,
          MIGRATION_IO_CONCURRENCY,
          async (file) => {
            assertNotAborted(signal, 'Memory storage migration aborted');
            const srcStat = await this.runBackendOp(() => source.stat(file.path, signal));
            if (
              !srcStat ||
              srcStat.kind !== 'file' ||
              srcStat.sizeBytes !== file.sizeBytes ||
              srcStat.revision !== file.revision ||
              (srcStat.sha256 !== undefined && srcStat.sha256 !== file.sha256)
            ) {
              throw new MemoryRepoError(
                'conflict',
                `Source file ${file.path} changed during migration; retry`
              );
            }
          },
          signal
        ),
        runBounded(
          filesToCopy,
          MIGRATION_IO_CONCURRENCY,
          async (file) => {
            assertNotAborted(signal, 'Memory storage migration aborted');
            const dstRead = await this.runBackendOp(() => destination.read(file.path, signal));
            if (dstRead.sizeBytes !== file.sizeBytes) {
              throw new MemoryRepoError(
                'unavailable',
                `Migration verification failed for ${file.path}: expected ${file.sizeBytes} bytes`
              );
            }
            const dstSha =
              dstRead.sha256 ?? createHash('sha256').update(dstRead.content, 'utf8').digest('hex');
            if (dstSha !== file.sha256) {
              throw new MemoryRepoError(
                'unavailable',
                `Migration checksum verification failed for ${file.path}`
              );
            }
          },
          signal
        ),
      ]);

      // Before cutting over Cloud -> Local, revoke shared-prefix visibility if the repo was workspace-shared.
      let quarantinedSharedCloud = false;
      if (targetKind === 'local' && this.cloudMemory && resolveMemoryRepoScope(doc) === 'shared') {
        const cloudMemory = this.cloudMemory;
        await this.runBackendOp(() =>
          cloudMemory.moveRepoScope(
            {
              workspaceId: this.workspaceId,
              memoryId: doc.id,
              ownerUserId: doc.ownerUserId,
              fromScope: 'shared',
              toScope: 'private',
            },
            signal
          )
        );
        quarantinedSharedCloud = true;
      }

      let updatedDoc: MemoryRepoDoc;
      try {
        updatedDoc = await this.withFlockStrict((flock) => {
          const latest = readOwnedDocOrThrow(flock, doc.id, requesterUserId, 'migrate');
          if (
            latest.revision !== doc.revision ||
            latest.storage.kind !== doc.storage.kind ||
            latest.visibility !== doc.visibility ||
            latest.isArchived !== doc.isArchived
          ) {
            throw new MemoryRepoError(
              'conflict',
              'Memory repository metadata changed during migration; retry'
            );
          }
          const next = createMemoryRepoDoc({
            id: latest.id,
            name: latest.name,
            description: latest.description,
            ownerUserId: latest.ownerUserId,
            visibility: latest.visibility,
            storage:
              targetKind === 'cloud'
                ? { kind: 'cloud' }
                : { kind: 'local', machineId: this.machineId },
            isArchived: latest.isArchived,
            createdAt: latest.createdAt,
            updatedAt: this.now(),
            revision: latest.revision + 1,
          });
          writeMemoryRepoToFlock(flock, next);
          return next;
        });
      } catch (commitError) {
        if (quarantinedSharedCloud && this.cloudMemory) {
          try {
            await this.cloudMemory.moveRepoScope(
              {
                workspaceId: this.workspaceId,
                memoryId: doc.id,
                ownerUserId: doc.ownerUserId,
                fromScope: 'private',
                toScope: 'shared',
              },
              AbortSignal.timeout(SCOPE_ROLLBACK_TIMEOUT_MS)
            );
          } catch (rollbackError) {
            this.logger.warn(
              { err: rollbackError, memoryId: doc.id },
              'Failed to roll back cloud memory scope after Cloud -> Local cutover failure'
            );
          }
        }
        throw commitError;
      }

      // After cutting over Cloud -> Local, remove the old cloud copy so stale data and permissions do not persist.
      if (targetKind === 'local' && this.cloudMemory) {
        const cloudMemory = this.cloudMemory;
        const oldCloudRef = {
          workspaceId: this.workspaceId,
          memoryId: doc.id,
          ownerUserId: doc.ownerUserId,
          scope: quarantinedSharedCloud ? ('private' as const) : resolveMemoryRepoScope(doc),
        };
        try {
          await cloudMemory.deleteRepo(oldCloudRef, AbortSignal.timeout(SCOPE_ROLLBACK_TIMEOUT_MS));
        } catch (cleanupError) {
          this.logger.warn(
            { err: cleanupError, memoryId: doc.id },
            'Cloud -> Local cutover succeeded but failed to delete old cloud copy'
          );
        }
      }

      return { repo: updatedDoc, migratedFiles: filesToCopy.length };
    });
  }

  /** Reads `SOUL.md` and `MEMORY.md` for session bootstrap, returning `null` when unbound or unreachable. */
  async readBootstrapContext(
    binding: MemoryBinding | null | undefined,
    requesterUserId: string,
    signal?: AbortSignal
  ): Promise<MemoryRepoBootstrapContext | null> {
    if (!isLodyMemoryBinding(binding)) return null;
    const doc = await this.getRepoDoc(binding.memoryId);
    if (!doc || !isMemoryRepoAccessibleToUser(doc, requesterUserId)) return null;
    const backend = this.tryResolveBackend(doc);
    if (!backend) {
      this.logger.debug(
        `[memory] bootstrap skipped for unreachable repository ${doc.id} (${doc.storage.kind})`
      );
      return null;
    }

    const readOptional = async (filePath: string): Promise<string | undefined> => {
      try {
        const file = await this.runBackendOp(() => backend.read(filePath, signal));
        const trimmed = file.content.trim();
        return trimmed.length > 0 ? trimmed : undefined;
      } catch (error) {
        if (error instanceof MemoryRepoError && error.code === 'not_found') return undefined;
        throw error;
      }
    };

    try {
      const [soulMarkdown, indexMarkdown] = await Promise.all([
        readOptional(MEMORY_SOUL_FILE),
        readOptional(MEMORY_INDEX_FILE),
      ]);
      return {
        memoryId: doc.id,
        ...(soulMarkdown !== undefined ? { soulMarkdown } : {}),
        ...(indexMarkdown !== undefined ? { indexMarkdown } : {}),
      };
    } catch (error) {
      this.logger.debug(
        `[memory] bootstrap read failed for repository ${doc.id}: ${formatErrorMessage(error)}`
      );
      return null;
    }
  }

  /** Dispatches a validated `machine/memory-repo` RPC request scoped to this workspace. */
  async handleRpc(
    request: MachineMemoryRepoRequest,
    requesterUserId: string,
    signal?: AbortSignal
  ): Promise<MachineMemoryRepoResponse> {
    if (request.workspaceId !== this.workspaceId) {
      return memoryErrorResponse('access_denied', 'Memory repository workspace mismatch');
    }
    const parsed = MachineMemoryRepoRequestSchema.safeParse(request);
    if (!parsed.success) {
      return memoryErrorResponse(
        'invalid_path',
        parsed.error.issues[0]?.message ?? 'Invalid memory repository request'
      );
    }
    const verified = parsed.data;
    try {
      switch (verified.action) {
        case 'createRepo':
          return {
            type: 'machine/memory-repo',
            ok: true,
            repo: await this.createRepo(
              {
                ...(verified.id !== undefined ? { id: verified.id } : {}),
                name: verified.name,
                ...(verified.description !== undefined
                  ? { description: verified.description }
                  : {}),
                ...(verified.visibility !== undefined ? { visibility: verified.visibility } : {}),
                ...(verified.storageKind !== undefined
                  ? { storageKind: verified.storageKind }
                  : {}),
                ...(verified.initialSoul !== undefined
                  ? { initialSoul: verified.initialSoul }
                  : {}),
                ...(verified.initialIndex !== undefined
                  ? { initialIndex: verified.initialIndex }
                  : {}),
                ...(verified.initialFiles !== undefined
                  ? { initialFiles: verified.initialFiles }
                  : {}),
              },
              requesterUserId,
              signal
            ),
          };
        case 'updateRepo':
          return {
            type: 'machine/memory-repo',
            ok: true,
            repo: await this.updateRepo(
              {
                memoryId: verified.memoryId,
                ...(verified.name !== undefined ? { name: verified.name } : {}),
                ...(verified.description !== undefined
                  ? { description: verified.description }
                  : {}),
                ...(verified.visibility !== undefined ? { visibility: verified.visibility } : {}),
                ...(verified.isArchived !== undefined ? { isArchived: verified.isArchived } : {}),
              },
              requesterUserId,
              signal
            ),
          };
        case 'migrateStorage': {
          const { repo, migratedFiles } = await this.migrateStorage(
            verified.memoryId,
            verified.targetKind,
            requesterUserId,
            signal
          );
          return { type: 'machine/memory-repo', ok: true, repo, migratedFiles };
        }
        case 'getRepoInfo': {
          const { repo, localPath } = await this.getRepoInfo(verified.memoryId, requesterUserId);
          return {
            type: 'machine/memory-repo',
            ok: true,
            repo,
            ...(localPath !== undefined ? { localPath } : {}),
          };
        }
        case 'deleteRepo': {
          const { deleted } = await this.deleteRepo(
            verified.memoryId,
            requesterUserId,
            verified.deleteLocalFiles !== undefined
              ? { deleteLocalFiles: verified.deleteLocalFiles }
              : undefined,
            signal
          );
          return { type: 'machine/memory-repo', ok: true, deleted };
        }
        default:
          return await executeMemoryContentAction(
            verified,
            {
              requesterUserId,
              getCloudStatus: (sig) => this.getCloudStatus(sig),
              getRepoDoc: (id) =>
                this.withFlockStrict((flock) => readMemoryRepoFromFlock(flock, id) ?? null),
              listAccessibleRepos: () => this.listRepoDocs(),
              resolveBackend: (doc, action) =>
                action === 'searchAll'
                  ? this.tryResolveBackend(doc)
                  : this.resolveBackendOrThrow(doc),
              assertWritable: (id) => this.assertNotBusy(id),
              onSearchRepoError: (doc, error) => {
                this.logger.debug(
                  `[memory] skipping unreachable repository ${doc.id} during searchAll: ${formatErrorMessage(error)}`
                );
              },
            },
            signal
          );
      }
    } catch (error) {
      const normalized = toMemoryRepoError(error);
      return memoryErrorResponse(normalized.code, normalized.message, normalized.currentRevision);
    }
  }

  private openLocalBackend(memoryId: MemoryRepoId): LocalFsMemoryBackend {
    return new LocalFsMemoryBackend({
      repoDir: getMemoryRepoDir(this.workspaceId, memoryId, this.dataDir),
      now: this.now,
      runGit: this.runGit,
      logger: this.logger,
    });
  }

  private assertNotBusy(memoryId: MemoryRepoId): void {
    if (this.activeControlOps.has(memoryId)) {
      throw new MemoryRepoError(
        'conflict',
        `A control operation is already in progress for memory repository: ${memoryId}`
      );
    }
  }

  private async withControlOpLock<T>(memoryId: MemoryRepoId, fn: () => Promise<T>): Promise<T> {
    this.assertNotBusy(memoryId);
    this.activeControlOps.add(memoryId);
    try {
      return await fn();
    } finally {
      this.activeControlOps.delete(memoryId);
    }
  }

  private async listValidatedContentPaths(
    backend: MemoryRepoBackend,
    signal?: AbortSignal
  ): Promise<Set<string>> {
    const entries = await this.runBackendOp(() => backend.list(undefined, signal));
    const paths = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== 'file') continue;
      // Excludes `.git/`, `.history/`, traversal, and non-content scratch entries.
      const validated = validateMemoryRelativePath(entry.path);
      if (validated.ok) paths.add(validated.path);
    }
    return paths;
  }

  private async assertNoUnexpectedDestinationFiles(
    destination: MemoryRepoBackend,
    sourcePathSet: ReadonlySet<string>,
    signal?: AbortSignal
  ): Promise<void> {
    const existing = await this.listValidatedContentPaths(destination, signal);
    const unexpected = [...existing].filter((p) => !sourcePathSet.has(p));
    if (unexpected.length > 0) {
      throw new MemoryRepoError(
        'conflict',
        `Destination already contains files absent from source (${unexpected.slice(0, 3).join(', ')})`
      );
    }
  }

  private tryResolveBackend(doc: MemoryRepoDoc): MemoryRepoBackend | null {
    if (doc.storage.kind === 'local') {
      if (doc.storage.machineId !== this.machineId) return null;
      return this.openLocalBackend(doc.id);
    }
    if (!this.cloudMemory) return null;
    return this.cloudMemory.openRepo(toCloudMemoryRepoRef(this.workspaceId, doc));
  }

  private resolveBackendOrThrow(doc: MemoryRepoDoc): MemoryRepoBackend {
    if (doc.storage.kind === 'local') {
      if (doc.storage.machineId !== this.machineId) {
        throw new MemoryRepoError('unavailable', 'Memory repository is stored on another machine');
      }
      return this.openLocalBackend(doc.id);
    }
    if (!this.cloudMemory) {
      throw new MemoryRepoError('unavailable', 'Cloud memory storage is unavailable');
    }
    return this.cloudMemory.openRepo(toCloudMemoryRepoRef(this.workspaceId, doc));
  }

  private async requireProvisionedCloud(signal?: AbortSignal): Promise<CloudMemoryStoragePort> {
    if (!this.cloudMemory) {
      throw new MemoryRepoError('unavailable', 'Cloud memory storage is unavailable');
    }
    const cloudMemory = this.cloudMemory;
    const status = await this.runBackendOp(() =>
      cloudMemory.ensureProvisioned(this.workspaceId, signal)
    );
    if (!status.available || !status.provisioned) {
      throw new MemoryRepoError(
        'unavailable',
        status.reason || 'Cloud memory storage is not provisioned'
      );
    }
    return cloudMemory;
  }

  private async requireAccessibleDoc(
    memoryId: MemoryRepoId,
    requesterUserId: string
  ): Promise<MemoryRepoDoc> {
    if (!isValidMemoryRepoId(memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${memoryId}`);
    }
    const doc = await this.withFlockStrict((flock) => readMemoryRepoFromFlock(flock, memoryId));
    if (!doc) {
      throw new MemoryRepoError('not_found', `Memory repository not found: ${memoryId}`);
    }
    if (!isMemoryRepoAccessibleToUser(doc, requesterUserId)) {
      throw new MemoryRepoError('access_denied', `Access denied to memory repository: ${memoryId}`);
    }
    return doc;
  }

  private async requireAccessibleBackend(
    memoryId: MemoryRepoId,
    requesterUserId: string
  ): Promise<MemoryRepoBackend> {
    const doc = await this.requireAccessibleDoc(memoryId, requesterUserId);
    return this.resolveBackendOrThrow(doc);
  }

  private async runBackendOp<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      throw toMemoryRepoError(error);
    }
  }

  private async withFlockRead<T>(
    fn: (flock: WorkspaceFlockReadableFlock) => T,
    fallback: T
  ): Promise<T> {
    if (typeof this.repo.openFlockDoc !== 'function') return fallback;
    try {
      const handle = await this.repo.openFlockDoc(getWorkspaceFlockDocId(this.workspaceId));
      return fn(handle.flock);
    } catch (error) {
      reportIfWasmFault(error);
      return fallback;
    }
  }

  private async withFlockStrict<T>(fn: (flock: WorkspaceFlockWritableFlock) => T): Promise<T> {
    if (typeof this.repo.openFlockDoc !== 'function') {
      throw new MemoryRepoError('unavailable', 'Workspace Flock repository unavailable');
    }
    try {
      const handle = await this.repo.openFlockDoc(getWorkspaceFlockDocId(this.workspaceId));
      return fn(handle.flock);
    } catch (error) {
      reportIfWasmFault(error);
      throw toMemoryRepoError(error);
    }
  }
}
