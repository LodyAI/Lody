import { createHash } from 'node:crypto';
import {
  resolveMemoryRepoScope,
  type MemoryStorageDeleteOptions,
  type MemoryStorageEntry,
  type MemoryStorageErrorCode,
  type MemoryStorageMoveOptions,
  type MemoryStorageReadResult,
  type MemoryStorageRepoRef,
  type MemoryStorageSearchHit,
  type MemoryStorageSearchOptions,
  type MemoryStorageStatus,
  type MemoryStorageWriteOptions,
  type MemoryStorageWriteResult,
} from '@lody/cloud-api';
import type { CloudMemoryStoragePort } from '@lody/platform';
import {
  DEFAULT_MEMORY_INDEX_CONTENT,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  MEMORY_SOUL_FILE,
  MachineMemoryRepoRequestSchema,
  MemoryRepoErrorCodeSchema,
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
const VALID_ERROR_CODES = new Set<string>(MemoryRepoErrorCodeSchema.options);

function isMemoryStorageErrorCode(value: unknown): value is MemoryStorageErrorCode {
  return typeof value === 'string' && VALID_ERROR_CODES.has(value);
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function readOptionalNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeMemoryError(error: unknown): MemoryRepoError {
  if (error instanceof MemoryRepoError) return error;
  if (error && typeof error === 'object') {
    const record = error as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      name?: unknown;
      currentRevision?: unknown;
      revision?: unknown;
    };
    const revision =
      readOptionalNonNegativeInt(record.currentRevision) ??
      readOptionalNonNegativeInt(record.revision);
    if (isMemoryStorageErrorCode(record.code)) {
      return new MemoryRepoError(record.code, formatErrorMessage(error), revision);
    }
    const status = typeof record.status === 'number' ? record.status : record.statusCode;
    if (record.name === 'ConflictError' || status === 409) {
      return new MemoryRepoError('conflict', formatErrorMessage(error), revision);
    }
    if (status === 404) {
      return new MemoryRepoError('not_found', formatErrorMessage(error), revision);
    }
    if (status === 403) {
      return new MemoryRepoError('access_denied', formatErrorMessage(error), revision);
    }
    if (status === 413) {
      return new MemoryRepoError('payload_too_large', formatErrorMessage(error), revision);
    }
  }
  return new MemoryRepoError('unavailable', formatErrorMessage(error));
}

function assertValidRelativePath(rawPath: string): string {
  const validated = validateMemoryRelativePath(rawPath);
  if (!validated.ok) {
    throw new MemoryRepoError('invalid_path', validated.error);
  }
  return validated.path;
}

function assertValidPrefix(rawPrefix?: string): string {
  const validated = validateMemoryPrefix(rawPrefix);
  if (!validated.ok) {
    throw new MemoryRepoError('invalid_path', validated.error);
  }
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
  private readonly activeMigrations = new Set<string>();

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

    const existing = await this.withFlockReadStrict((flock) => readMemoryReposFromFlock(flock));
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
      const backend = cloudMemory.openRepo(this.buildCloudRepoRef(doc));
      const starterFiles: Array<readonly [string, string]> = [
        [MEMORY_SOUL_FILE, soulContent],
        [MEMORY_INDEX_FILE, indexContent],
        ...extraFiles.entries(),
      ];
      for (const [relPath, content] of starterFiles) {
        await this.runBackendOp(() =>
          backend.write(
            relPath,
            content,
            { mode: 'replace', actor: { kind: 'user', requesterUserId: ownerUserId } },
            signal
          )
        );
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

    await this.withFlockWrite((flock) => {
      if (readMemoryRepoFromFlock(flock, doc.id)) {
        throw new MemoryRepoError('already_exists', `Memory repository already exists: ${doc.id}`);
      }
      writeMemoryRepoToFlock(flock, doc);
    });
    return doc;
  }

  /** Updates metadata on an existing Lody Memory repository. Restricted to its owner. */
  async updateRepo(
    input: UpdateMemoryRepoInput,
    requesterUserId: string,
    signal?: AbortSignal
  ): Promise<MemoryRepoDoc> {
    if (!isValidMemoryRepoId(input.memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${input.memoryId}`);
    }
    this.assertNotMigrating(input.memoryId);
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

    const existing = await this.withFlockReadStrict((flock) =>
      readMemoryRepoFromFlock(flock, input.memoryId)
    );
    if (!existing) {
      throw new MemoryRepoError('not_found', `Memory repository not found: ${input.memoryId}`);
    }
    if (existing.ownerUserId !== requesterUserId) {
      throw new MemoryRepoError(
        'access_denied',
        'Only the repository owner can update this memory repository'
      );
    }
    const nextVisibility = input.visibility ?? existing.visibility;
    const nextArchived =
      input.isArchived !== undefined ? (input.isArchived ? true : undefined) : existing.isArchived;

    if (existing.storage.kind === 'cloud') {
      const fromScope = resolveMemoryRepoScope(existing);
      const toScope = resolveMemoryRepoScope({
        visibility: nextVisibility,
        isArchived: nextArchived,
      });
      if (fromScope !== toScope) {
        if (typeof this.cloudMemory?.moveRepoScope !== 'function') {
          throw new MemoryRepoError(
            'unavailable',
            'Cloud memory storage does not support visibility or archive scope changes'
          );
        }
        const moveRepoScope = this.cloudMemory.moveRepoScope.bind(this.cloudMemory);
        await this.runBackendOp(() =>
          moveRepoScope(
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
      }
    }

    return await this.withFlockWrite((flock) => {
      const doc = readMemoryRepoFromFlock(flock, input.memoryId);
      if (!doc) {
        throw new MemoryRepoError('not_found', `Memory repository not found: ${input.memoryId}`);
      }
      if (doc.ownerUserId !== requesterUserId) {
        throw new MemoryRepoError(
          'access_denied',
          'Only the repository owner can update this memory repository'
        );
      }
      const nextDescription =
        input.description !== undefined ? input.description.trim() || undefined : doc.description;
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
    const doc = await this.requireAccessibleDoc(memoryId, requesterUserId);
    const historyOptions = {
      ...(relPath !== undefined ? { path: relPath } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    };
    if (doc.storage.kind === 'cloud') {
      const backend = this.resolveBackendOrThrow(doc);
      if (typeof backend.listHistory !== 'function') return [];
      return await this.runBackendOp(() => backend.listHistory!(historyOptions, signal));
    }
    if (doc.storage.machineId !== this.machineId) {
      throw new MemoryRepoError('unavailable', 'Memory repository is stored on another machine');
    }
    const local = this.openLocalBackend(doc.id);
    return await this.runBackendOp(() => local.listHistory(historyOptions, signal));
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
    this.assertNotMigrating(memoryId);
    const relPath = options?.path !== undefined ? assertValidRelativePath(options.path) : undefined;
    const doc = await this.requireAccessibleDoc(memoryId, requesterUserId);
    if (doc.storage.kind === 'cloud') {
      const backend = this.resolveBackendOrThrow(doc);
      if (typeof backend.revertCommit !== 'function') {
        throw new MemoryRepoError(
          'unavailable',
          'Snapshot restore is not supported by this cloud memory backend'
        );
      }
      return await this.runBackendOp(() =>
        backend.revertCommit!(
          sha,
          {
            ...(relPath !== undefined ? { path: relPath } : {}),
            actor: { kind: 'user', requesterUserId },
          },
          signal
        )
      );
    }
    if (doc.storage.machineId !== this.machineId) {
      throw new MemoryRepoError('unavailable', 'Memory repository is stored on another machine');
    }
    const local = this.openLocalBackend(doc.id);
    return await this.runBackendOp(() =>
      local.revertCommit(sha, relPath !== undefined ? { path: relPath } : undefined, signal)
    );
  }

  /** Permanently deletes a repository row (including archived repos), optionally removing local files first. */
  async deleteRepo(
    memoryId: MemoryRepoId,
    requesterUserId: string,
    options?: { readonly deleteLocalFiles?: boolean },
    signal?: AbortSignal
  ): Promise<{ readonly deleted: true }> {
    if (!isValidMemoryRepoId(memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${memoryId}`);
    }
    this.assertNotMigrating(memoryId);
    const doc = await this.withFlockReadStrict((flock) => readMemoryRepoFromFlock(flock, memoryId));
    if (!doc) {
      throw new MemoryRepoError('not_found', `Memory repository not found: ${memoryId}`);
    }
    if (doc.ownerUserId !== requesterUserId) {
      throw new MemoryRepoError(
        'access_denied',
        'Only the repository owner can delete this memory repository'
      );
    }
    if (doc.storage.kind === 'cloud') {
      if (typeof this.cloudMemory?.deleteRepo !== 'function') {
        throw new MemoryRepoError(
          'unavailable',
          'Cloud memory storage is unavailable; cannot delete cloud repository'
        );
      }
      const deleteCloudRepo = this.cloudMemory.deleteRepo.bind(this.cloudMemory);
      await this.runBackendOp(() => deleteCloudRepo(this.buildCloudRepoRef(doc), signal));
    } else if (options?.deleteLocalFiles === true && doc.storage.kind === 'local') {
      if (doc.storage.machineId !== this.machineId) {
        throw new MemoryRepoError(
          'unavailable',
          'Connect to the host machine to delete local files'
        );
      }
      await this.runBackendOp(() => this.openLocalBackend(doc.id).removeLocalDirectory(signal));
    }
    await this.withFlockWrite((flock) => {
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
    return { deleted: true };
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
    this.assertNotMigrating(memoryId);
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
    this.assertNotMigrating(memoryId);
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
    this.assertNotMigrating(memoryId);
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
      if (signal?.aborted) {
        throw new MemoryRepoError('unavailable', 'Memory search aborted');
      }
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
        if (signal?.aborted) {
          throw new MemoryRepoError('unavailable', 'Memory search aborted');
        }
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
    if (this.activeMigrations.has(memoryId)) {
      throw new MemoryRepoError(
        'conflict',
        `A storage migration is already in progress for memory repository: ${memoryId}`
      );
    }
    this.activeMigrations.add(memoryId);
    try {
      const doc = await this.withFlockReadStrict((flock) =>
        readMemoryRepoFromFlock(flock, memoryId)
      );
      if (!doc) {
        throw new MemoryRepoError('not_found', `Memory repository not found: ${memoryId}`);
      }
      if (doc.ownerUserId !== requesterUserId) {
        throw new MemoryRepoError(
          'access_denied',
          'Only the repository owner can migrate this memory repository'
        );
      }
      if (
        (targetKind === 'cloud' && doc.storage.kind === 'cloud') ||
        (targetKind === 'local' &&
          doc.storage.kind === 'local' &&
          doc.storage.machineId === this.machineId)
      ) {
        return { repo: doc, migratedFiles: 0 };
      }

      const source = this.resolveBackendOrThrow(doc);
      const entries = await this.runBackendOp(() => source.list(undefined, signal));
      const filesToCopy: Array<{
        readonly path: string;
        readonly content: string;
        readonly sizeBytes: number;
        readonly sha256: string;
        readonly revision: number;
        readonly tags?: readonly string[];
        readonly description?: string;
      }> = [];
      for (const entry of entries) {
        if (entry.kind !== 'file') continue;
        // Excludes `.git/`, `.history/`, traversal, and non-content scratch entries.
        const validated = validateMemoryRelativePath(entry.path);
        if (!validated.ok) continue;
        const file = await this.runBackendOp(() => source.read(validated.path, signal));
        filesToCopy.push({
          path: validated.path,
          content: file.content,
          sizeBytes: Buffer.byteLength(file.content, 'utf8'),
          sha256: file.sha256 ?? createHash('sha256').update(file.content, 'utf8').digest('hex'),
          revision: file.revision,
          ...(file.tags ? { tags: file.tags } : {}),
          ...(file.description !== undefined ? { description: file.description } : {}),
        });
      }

      const sourcePathSet = new Set(filesToCopy.map((file) => file.path));
      if (!sourcePathSet.has(MEMORY_INDEX_FILE)) {
        throw new MemoryRepoError(
          'not_found',
          'Source memory repository is missing MEMORY.md and cannot be migrated'
        );
      }

      let destination: MemoryRepoBackend;
      if (targetKind === 'cloud') {
        const cloudMemory = await this.requireProvisionedCloud(signal);
        destination = cloudMemory.openRepo(this.buildCloudRepoRef(doc));
      } else {
        const localDestination = this.openLocalBackend(doc.id);
        // Inspect existing destination content before initializing so stale leftover files
        // from an earlier round-trip migration are caught before overwriting anything.
        const existingLocalEntries = await this.runBackendOp(() =>
          localDestination.list(undefined, signal)
        );
        const unexpectedLocal = existingLocalEntries
          .filter((entry) => entry.kind === 'file')
          .map((entry) => validateMemoryRelativePath(entry.path))
          .filter(
            (res): res is { ok: true; path: string } => res.ok && !sourcePathSet.has(res.path)
          )
          .map((res) => res.path);
        if (unexpectedLocal.length > 0) {
          throw new MemoryRepoError(
            'conflict',
            `Destination already contains files absent from source (${unexpectedLocal.slice(0, 3).join(', ')})`
          );
        }
        await localDestination.ensureInitialized(undefined, signal);
        destination = localDestination;
      }

      if (targetKind === 'cloud') {
        const existingCloudEntries = await this.runBackendOp(() =>
          destination.list(undefined, signal)
        );
        const unexpectedCloud = existingCloudEntries
          .filter((entry) => entry.kind === 'file')
          .map((entry) => validateMemoryRelativePath(entry.path))
          .filter(
            (res): res is { ok: true; path: string } => res.ok && !sourcePathSet.has(res.path)
          )
          .map((res) => res.path);
        if (unexpectedCloud.length > 0) {
          throw new MemoryRepoError(
            'conflict',
            `Destination already contains files absent from source (${unexpectedCloud.slice(0, 3).join(', ')})`
          );
        }
      }

      for (const file of filesToCopy) {
        await this.runBackendOp(() =>
          destination.write(
            file.path,
            file.content,
            {
              mode: 'replace',
              ...(file.tags ? { tags: file.tags } : {}),
              ...(file.description !== undefined ? { description: file.description } : {}),
              actor: { kind: 'user', requesterUserId },
            },
            signal
          )
        );
      }

      // Confirm source did not change while migrating before cutting over Flock.
      const sourceEntriesAfter = await this.runBackendOp(() => source.list(undefined, signal));
      const sourcePathsAfter = new Set(
        sourceEntriesAfter
          .filter((entry) => entry.kind === 'file')
          .map((entry) => validateMemoryRelativePath(entry.path))
          .filter((res): res is { ok: true; path: string } => res.ok)
          .map((res) => res.path)
      );
      if (
        sourcePathsAfter.size !== sourcePathSet.size ||
        [...sourcePathSet].some((path) => !sourcePathsAfter.has(path))
      ) {
        throw new MemoryRepoError(
          'conflict',
          'Source memory repository changed during migration; retry'
        );
      }
      for (const file of filesToCopy) {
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
      }

      // Confirm destination file set and every file's size & content SHA-256 match source.
      const dstEntriesAfter = await this.runBackendOp(() => destination.list(undefined, signal));
      const dstPathsAfter = new Set(
        dstEntriesAfter
          .filter((entry) => entry.kind === 'file')
          .map((entry) => validateMemoryRelativePath(entry.path))
          .filter((res): res is { ok: true; path: string } => res.ok)
          .map((res) => res.path)
      );
      if (
        dstPathsAfter.size !== sourcePathSet.size ||
        [...sourcePathSet].some((path) => !dstPathsAfter.has(path))
      ) {
        throw new MemoryRepoError(
          'conflict',
          'Destination file set does not match source after migration'
        );
      }
      for (const file of filesToCopy) {
        const dstStat = await this.runBackendOp(() => destination.stat(file.path, signal));
        if (!dstStat || dstStat.kind !== 'file' || dstStat.sizeBytes !== file.sizeBytes) {
          throw new MemoryRepoError(
            'unavailable',
            `Migration verification failed for ${file.path}: expected ${file.sizeBytes} bytes`
          );
        }
        const dstSha =
          dstStat.sha256 ??
          (await this.runBackendOp(() => destination.read(file.path, signal))).sha256;
        if (dstSha !== file.sha256) {
          throw new MemoryRepoError(
            'unavailable',
            `Migration checksum verification failed for ${file.path}`
          );
        }
      }

      const updatedDoc = await this.withFlockWrite((flock) => {
        const latest = readMemoryRepoFromFlock(flock, doc.id);
        if (!latest) {
          throw new MemoryRepoError('not_found', `Memory repository not found: ${doc.id}`);
        }
        if (latest.ownerUserId !== requesterUserId) {
          throw new MemoryRepoError(
            'access_denied',
            'Only the repository owner can migrate this memory repository'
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

      return { repo: updatedDoc, migratedFiles: filesToCopy.length };
    } finally {
      this.activeMigrations.delete(memoryId);
    }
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
        if (error instanceof MemoryRepoError && error.code === 'not_found') {
          return undefined;
        }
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
      return {
        type: 'machine/memory-repo',
        ok: false,
        errorCode: 'access_denied',
        error: 'Memory repository workspace mismatch',
      };
    }
    const parsed = MachineMemoryRepoRequestSchema.safeParse(request);
    if (!parsed.success) {
      return {
        type: 'machine/memory-repo',
        ok: false,
        errorCode: 'invalid_path',
        error: parsed.error.issues[0]?.message ?? 'Invalid memory repository request',
      };
    }
    const verified = parsed.data;
    try {
      switch (verified.action) {
        case 'cloudStatus':
          return {
            type: 'machine/memory-repo',
            ok: true,
            cloudStatus: await this.getCloudStatus(signal),
          };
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
          return {
            type: 'machine/memory-repo',
            ok: true,
            repo,
            migratedFiles,
          };
        }
        case 'listFiles': {
          const entries = await this.listFiles(
            verified.memoryId,
            requesterUserId,
            verified.prefix,
            signal
          );
          return {
            type: 'machine/memory-repo',
            ok: true,
            entries: [...entries],
          };
        }
        case 'readFile':
          return {
            type: 'machine/memory-repo',
            ok: true,
            file: await this.readFile(verified.memoryId, requesterUserId, verified.path, signal),
          };
        case 'writeFile':
          return {
            type: 'machine/memory-repo',
            ok: true,
            writeResult: await this.writeFile(
              verified.memoryId,
              requesterUserId,
              verified.path,
              verified.content,
              {
                ...(verified.mode !== undefined ? { mode: verified.mode } : {}),
                ...(verified.expectedRevision !== undefined
                  ? { expectedRevision: verified.expectedRevision }
                  : {}),
                ...(verified.tags !== undefined ? { tags: verified.tags } : {}),
                ...(verified.description !== undefined
                  ? { description: verified.description }
                  : {}),
              },
              signal
            ),
          };
        case 'moveFile':
          return {
            type: 'machine/memory-repo',
            ok: true,
            writeResult: await this.moveFile(
              verified.memoryId,
              requesterUserId,
              verified.fromPath,
              verified.toPath,
              {
                ...(verified.overwrite !== undefined ? { overwrite: verified.overwrite } : {}),
                ...(verified.expectedRevision !== undefined
                  ? { expectedRevision: verified.expectedRevision }
                  : {}),
              },
              signal
            ),
          };
        case 'deleteFile': {
          const { deleted } = await this.deleteFile(
            verified.memoryId,
            requesterUserId,
            verified.path,
            {
              ...(verified.expectedRevision !== undefined
                ? { expectedRevision: verified.expectedRevision }
                : {}),
            },
            signal
          );
          return {
            type: 'machine/memory-repo',
            ok: true,
            deleted,
          };
        }
        case 'search': {
          const hits = await this.search(
            verified.memoryId,
            requesterUserId,
            {
              query: verified.query,
              ...(verified.prefix !== undefined ? { prefix: verified.prefix } : {}),
              ...(verified.limit !== undefined ? { limit: verified.limit } : {}),
            },
            signal
          );
          return {
            type: 'machine/memory-repo',
            ok: true,
            hits: [...hits],
          };
        }
        case 'searchAll':
          return {
            type: 'machine/memory-repo',
            ok: true,
            hits: await this.searchAll(requesterUserId, verified.query, verified.limit, signal),
          };
        case 'getRepoInfo': {
          const { repo, localPath } = await this.getRepoInfo(verified.memoryId, requesterUserId);
          return {
            type: 'machine/memory-repo',
            ok: true,
            repo,
            ...(localPath !== undefined ? { localPath } : {}),
          };
        }
        case 'listHistory': {
          const commits = await this.listHistory(
            verified.memoryId,
            requesterUserId,
            {
              ...(verified.path !== undefined ? { path: verified.path } : {}),
              ...(verified.limit !== undefined ? { limit: verified.limit } : {}),
            },
            signal
          );
          return {
            type: 'machine/memory-repo',
            ok: true,
            commits: [...commits],
          };
        }
        case 'revertCommit': {
          const { restoredFiles } = await this.revertCommit(
            verified.memoryId,
            requesterUserId,
            verified.sha,
            verified.path !== undefined ? { path: verified.path } : undefined,
            signal
          );
          return {
            type: 'machine/memory-repo',
            ok: true,
            restoredFiles,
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
          return {
            type: 'machine/memory-repo',
            ok: true,
            deleted,
          };
        }
      }
    } catch (error) {
      const normalized = normalizeMemoryError(error);
      return {
        type: 'machine/memory-repo',
        ok: false,
        errorCode: normalized.code,
        error: normalized.message,
        ...(normalized.currentRevision !== undefined
          ? { revision: normalized.currentRevision }
          : {}),
      };
    }
  }

  private openLocalBackend(memoryId: MemoryRepoId): LocalFsMemoryBackend {
    return new LocalFsMemoryBackend({
      repoDir: getMemoryRepoDir(memoryId, this.dataDir),
      now: this.now,
      runGit: this.runGit,
      logger: this.logger,
    });
  }

  private assertNotMigrating(memoryId: MemoryRepoId): void {
    if (this.activeMigrations.has(memoryId)) {
      throw new MemoryRepoError(
        'conflict',
        `Memory repository is currently migrating: ${memoryId}`
      );
    }
  }

  private buildCloudRepoRef(
    doc: Pick<MemoryRepoDoc, 'id' | 'ownerUserId' | 'visibility' | 'isArchived'>
  ): MemoryStorageRepoRef & { readonly workspaceId: WorkspaceId } {
    return {
      workspaceId: this.workspaceId,
      memoryId: doc.id,
      ownerUserId: doc.ownerUserId,
      scope: resolveMemoryRepoScope(doc),
    };
  }

  private tryResolveBackend(doc: MemoryRepoDoc): MemoryRepoBackend | null {
    if (doc.storage.kind === 'local') {
      if (doc.storage.machineId !== this.machineId) return null;
      return this.openLocalBackend(doc.id);
    }
    if (!this.cloudMemory) return null;
    return this.cloudMemory.openRepo(this.buildCloudRepoRef(doc));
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
    return this.cloudMemory.openRepo(this.buildCloudRepoRef(doc));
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
    const doc = await this.withFlockReadStrict((flock) => readMemoryRepoFromFlock(flock, memoryId));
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
      throw normalizeMemoryError(error);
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

  private async withFlockReadStrict<T>(fn: (flock: WorkspaceFlockReadableFlock) => T): Promise<T> {
    if (typeof this.repo.openFlockDoc !== 'function') {
      throw new MemoryRepoError('unavailable', 'Workspace Flock repository unavailable');
    }
    try {
      const handle = await this.repo.openFlockDoc(getWorkspaceFlockDocId(this.workspaceId));
      return fn(handle.flock);
    } catch (error) {
      reportIfWasmFault(error);
      throw normalizeMemoryError(error);
    }
  }

  private async withFlockWrite<T>(fn: (flock: WorkspaceFlockWritableFlock) => T): Promise<T> {
    if (typeof this.repo.openFlockDoc !== 'function') {
      throw new MemoryRepoError('unavailable', 'Workspace Flock repository unavailable');
    }
    try {
      const handle = await this.repo.openFlockDoc(getWorkspaceFlockDocId(this.workspaceId));
      return fn(handle.flock);
    } catch (error) {
      reportIfWasmFault(error);
      throw normalizeMemoryError(error);
    }
  }
}
