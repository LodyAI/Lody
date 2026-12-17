import {
  type CodeCollabOpenDiffManifestRequest,
  type CodeCollabOpenDiffManifestResponse,
  type CodeCollabReadBlobResponse,
  type CodeCollabDiffBlobKey,
  type CodeCollabDiffManifestEntry,
  CODE_COLLAB_DIFF_BLOB_LIMITS,
  FILE_DOWNLOAD_MAX_BYTES,
  isBinaryImagePath,
  type FileDownloadResponse,
} from '@lody/shared';
import { collectFileDownload, type FileDownloadRange } from './file-download';
import { getMediaMimeTypeForPath } from './video-file-preview';
import { isPdfFilePath } from './pdf-file-preview';
import { getOfficePreviewKind, MAX_OFFICE_PREVIEW_BYTES } from './session-file-office-source';
import { DiffBlobCache } from './diff-blob-cache';
import i18next from 'i18next';
import { readDiffBlob, manifestEntryToDiff, DiffBlobReadError } from './diff-blob-client';
import type { LocalFilePreviewResource } from '@lody/shared/local-file-preview';
import { createLocalPagedFileSource } from './paged-file-source';
import {
  CODE_COLLAB_V2_TEXT_LIMITS,
  CODE_COLLAB_LIMITS,
  codeCollabAllChangesValuesEqual,
  type CodeCollabAllChangesScope,
  type CodeCollabFileSourceState,
  type CodeCollabRole,
  type CodeCollabV2AllChangesState,
  type CodeCollabV2CheckPathsOk,
  type CodeCollabV2DiffSnapshot,
  type CodeCollabV2EncodedTextPayload,
  type CodeCollabV2Error,
  type CodeCollabV2FileDigest,
  type CodeCollabV2FileTreeState,
  type CodeCollabV2FileTreeValue,
  type CodeCollabV2ListDirEntry,
  type CodeCollabV2ListDirOk,
  type CodeCollabV2LspUnsupported,
  type CodeCollabV2OpenAllChangesDiffResponse,
  type CodeCollabV2OpenCurrentDiffResponse,
  type CodeCollabV2OpenTextOk,
  type CodeCollabV2OpenTurnDiffResponse,
  type CodeCollabV2RefreshTextResponse,
  type CodeCollabV2SaveTextResponse,
  type CodeCollabV2SearchFilesOk,
  type CodeCollabV2TextFormat,
  type FilePreviewV3Digest,
  type FilePreviewV3ErrorCode,
  type FilePreviewV3Response,
  type FileDiff,
  type SessionId,
} from '@lody/shared';
import { SaveTextConflictError, SaveTextTransientError } from './code-collab-save-errors';
import type {
  SessionFileAllChangesDiffEntry,
  SessionFileAllChangesDiffResult,
  SessionFileChangedFilesResult,
  SessionFileChangeEntry,
  SessionFileDiffResult,
  SessionFileOpenResult,
  SessionFileProvider,
  SessionFileProviderEntry,
  SessionFilePreviewOptions,
  SessionFileSnapshot,
  SessionFileProviderState,
} from './session-file-provider';

const CODE_COLLAB_V2_UNAVAILABLE_MESSAGE = 'Code Collab v2 file browsing is unavailable.';
export const CODE_COLLAB_OPEN_TEXT_CACHE_MAX_BYTES = 75 * 1024 * 1024;

function binaryPreviewBudget(path: string): number | undefined {
  if (getOfficePreviewKind(path)) return MAX_OFFICE_PREVIEW_BYTES;
  if (isBinaryImagePath(path) || isPdfFilePath(path) || getMediaMimeTypeForPath(path))
    return FILE_DOWNLOAD_MAX_BYTES;
  return undefined;
}

export type ParsedFileMetadataSnapshot = {
  readonly files: readonly SessionFileProviderEntry[];
  readonly sourceState?: CodeCollabFileSourceState;
  readonly updatedAtMs?: number;
};

export type CodeCollabSessionFileProviderRuntime = {
  readonly sessionId: SessionId;
  diffBlobTransportOptions?(): Promise<{ supported: boolean; scope: string; persist: boolean }>;
  openDiffManifest?(
    request: Omit<CodeCollabOpenDiffManifestRequest, 'sessionId'>
  ): Promise<CodeCollabOpenDiffManifestResponse | CodeCollabV2Error | null>;
  readDiffBlob?(
    key: CodeCollabDiffBlobKey,
    offset: number,
    length: number,
    path: string
  ): Promise<CodeCollabReadBlobResponse | CodeCollabV2Error | null>;
  readFileChunk?(path: string, range: FileDownloadRange): Promise<FileDownloadResponse>;
  /**
   * File Preview v3 — the read path behind `openFile`. Always resolves; a
   * transport failure arrives as `status: 'error'`.
   */
  previewFile(
    path: string,
    knownDigest?: FilePreviewV3Digest
  ): Promise<FilePreviewV3Response | LocalFilePreviewResource | null>;
  /** Retained for `saveText`'s digest bookkeeping and older provider callers. */
  openText(path: string): Promise<CodeCollabV2OpenTextOk | CodeCollabV2Error | null>;
  refreshText(
    path: string,
    digest: CodeCollabV2FileDigest
  ): Promise<CodeCollabV2RefreshTextResponse | CodeCollabV2Error | null>;
  saveText(
    path: string,
    baseDigest: CodeCollabV2FileDigest,
    text: CodeCollabV2EncodedTextPayload,
    format?: CodeCollabV2TextFormat
  ): Promise<CodeCollabV2SaveTextResponse | CodeCollabV2Error | null>;
  openCurrentDiff(
    path: string,
    scope?: CodeCollabAllChangesScope
  ): Promise<CodeCollabV2OpenCurrentDiffResponse | CodeCollabV2Error | null>;
  openAllChangesDiff(
    focusPath?: string,
    scope?: CodeCollabAllChangesScope
  ): Promise<CodeCollabV2OpenAllChangesDiffResponse | CodeCollabV2Error | null>;
  openTurnDiff(
    path: string,
    turnId: string
  ): Promise<CodeCollabV2OpenTurnDiffResponse | CodeCollabV2Error | null>;
  initDirectory(path: string): Promise<{ readonly status: 'ok' } | CodeCollabV2Error | null>;
  /**
   * Present as one cohesive capability bundle when the target machine advertises
   * `codeCollabOnDemandQueries`. Absence means legacy Flock-backed browsing only.
   */
  readonly onDemandQueries?: {
    searchFiles(
      query: string,
      limit?: number
    ): Promise<CodeCollabV2SearchFilesOk | CodeCollabV2Error | null>;
    listDir(
      path: string,
      options?: { readonly cursor?: string; readonly limit?: number }
    ): Promise<CodeCollabV2ListDirOk | CodeCollabV2Error | null>;
    checkPaths(
      paths: readonly string[]
    ): Promise<CodeCollabV2CheckPathsOk | CodeCollabV2Error | null>;
  };
  lspDefinition(
    path: string,
    position: { readonly line: number; readonly character: number }
  ): Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null>;
  lspReferences(
    path: string,
    position: { readonly line: number; readonly character: number }
  ): Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null>;
};

export type CodeCollabSessionFileProviderCache = {
  getFiles(): readonly SessionFileProviderEntry[] | null;
  setFiles(files: readonly SessionFileProviderEntry[]): void;
  getMetadata(): ParsedFileMetadataSnapshot | null;
  setMetadata(metadata: ParsedFileMetadataSnapshot): void;
  clear(): void;
};

export function createCodeCollabSessionFileProviderMemoryCache(): CodeCollabSessionFileProviderCache {
  let files: readonly SessionFileProviderEntry[] | null = null;
  let metadata: ParsedFileMetadataSnapshot | null = null;
  return {
    getFiles: () => files,
    setFiles: (nextFiles) => {
      files = [...nextFiles];
    },
    getMetadata: () => metadata,
    setMetadata: (nextMetadata) => {
      metadata = nextMetadata;
      files = [...nextMetadata.files];
    },
    clear: () => {
      files = null;
      metadata = null;
    },
  };
}

export type CodeCollabSessionFileProviderOptions = {
  readonly runtime?: CodeCollabSessionFileProviderRuntime;
  readonly role?: CodeCollabRole;
  readonly sourceState?: CodeCollabFileSourceState;
  readonly files?: readonly SessionFileProviderEntry[];
  readonly filesByPath?: ReadonlyMap<string, SessionFileProviderEntry>;
  readonly fileTree?: CodeCollabV2FileTreeState;
  readonly allChanges?: CodeCollabV2AllChangesState;
  readonly generations?: Readonly<Record<string, string>>;
  readonly updatedAtMs?: number;
  readonly historicalTurnId?: string;
  readonly cache?: CodeCollabSessionFileProviderCache;
  readonly textState?: CodeCollabSessionFileProviderTextState;
  readonly message?: string;
};

export type CodeCollabSessionFileProviderSnapshotUpdate = {
  readonly files: readonly SessionFileProviderEntry[];
  readonly filesByPath?: ReadonlyMap<string, SessionFileProviderEntry>;
  readonly allChanges: CodeCollabV2AllChangesState;
  readonly generations?: Readonly<Record<string, string>>;
  readonly updatedAtMs?: number;
};

export type CodeCollabSessionOpenTextCacheEntry = {
  readonly digest: CodeCollabV2FileDigest;
  readonly text: string;
  readonly rawBytes?: number;
  readonly format?: CodeCollabV2TextFormat;
  /**
   * Every cache key this entry is stored under, when there is more than one.
   * Set by `openFile` when the machine resolved a different on-disk spelling
   * than the request; `saveText` refreshes all of them, so a later
   * `checkTextChanged` under either spelling sees the post-save digest instead
   * of reporting our own save as an external change.
   */
  readonly cacheKeys?: readonly string[];
};

type SaveConflictCacheEntry = {
  readonly path: string;
  readonly userText: string;
  readonly diskDigest?: CodeCollabV2FileDigest;
  readonly diskText?: string;
  readonly format?: CodeCollabV2TextFormat;
};

export type CodeCollabSessionFileProviderTextState = {
  readonly diffBlobCache: DiffBlobCache;
  readonly openCache: CodeCollabSessionOpenTextCache;
  readonly conflictCache: Map<string, SaveConflictCacheEntry>;
  readonly textSubscribers: Map<string, Set<(text: string) => void>>;
};

export type CodeCollabSessionFileProviderTextStateOptions = {
  readonly maxOpenTextCacheBytes?: number;
};

export class CodeCollabSessionOpenTextCache {
  private readonly entries = new Map<string, CodeCollabSessionOpenTextCacheEntry>();
  private readonly bytesByPath = new Map<string, number>();
  private totalBytes = 0;

  constructor(readonly maxBytes: number = CODE_COLLAB_OPEN_TEXT_CACHE_MAX_BYTES) {}

  get byteSize(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get(path: string): CodeCollabSessionOpenTextCacheEntry | undefined {
    const entry = this.entries.get(path);
    if (!entry) return undefined;
    this.entries.delete(path);
    this.entries.set(path, entry);
    return entry;
  }

  set(path: string, entry: CodeCollabSessionOpenTextCacheEntry): void {
    this.delete(path);
    const bytes = estimateOpenCacheEntryBytes(entry);
    if (bytes > this.maxBytes) return;
    this.entries.set(path, entry);
    this.bytesByPath.set(path, bytes);
    this.totalBytes += bytes;
    this.evictOldestEntries();
  }

  delete(path: string): boolean {
    const existed = this.entries.delete(path);
    if (!existed) return false;
    this.totalBytes -= this.bytesByPath.get(path) ?? 0;
    this.bytesByPath.delete(path);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.bytesByPath.clear();
    this.totalBytes = 0;
  }

  private evictOldestEntries(): void {
    while (this.totalBytes > this.maxBytes) {
      const oldestPath = this.entries.keys().next().value as string | undefined;
      if (oldestPath === undefined) break;
      this.delete(oldestPath);
    }
  }
}

export function createCodeCollabSessionFileProviderTextState(
  options: CodeCollabSessionFileProviderTextStateOptions = {}
): CodeCollabSessionFileProviderTextState {
  return {
    diffBlobCache: new DiffBlobCache(),
    openCache: new CodeCollabSessionOpenTextCache(options.maxOpenTextCacheBytes),
    conflictCache: new Map<string, SaveConflictCacheEntry>(),
    textSubscribers: new Map<string, Set<(text: string) => void>>(),
  };
}

export type CodeCollabTextChangeCheckResult =
  | {
      readonly status: 'up_to_date';
      readonly path: string;
      readonly digest: CodeCollabV2FileDigest;
    }
  | {
      readonly status: 'changed';
      readonly path: string;
      readonly digest?: CodeCollabV2FileDigest;
      readonly reason?: CodeCollabV2Error['code'];
      readonly message?: string;
    }
  | {
      readonly status: 'unavailable';
      readonly path: string;
      readonly reason: CodeCollabV2Error['code'] | 'not_open' | 'metadata_only' | 'transient_io';
      readonly message?: string;
    };

const sharedTextEncoder = new TextEncoder();

function getUtf8ByteLength(text: string): number {
  return sharedTextEncoder.encode(text).byteLength;
}

function estimateOpenCacheEntryBytes(entry: CodeCollabSessionOpenTextCacheEntry): number {
  return entry.rawBytes ?? getUtf8ByteLength(entry.text);
}

export class CodeCollabSessionFileProvider implements SessionFileProvider {
  readonly kind = 'code-collab';
  // The first negotiated blob read needs a signal. If negotiation selects the
  // legacy RPC, the hook retains its valid in-flight result even after abort.
  private blobReadsSupported = true;
  get supportsCancellableDiffReads(): boolean {
    return (
      Boolean(this.runtime?.openDiffManifest && this.runtime?.readDiffBlob) &&
      this.blobReadsSupported
    );
  }
  readonly supportsHistoricalDiffs: boolean;
  get supportsOnDemandQueries(): boolean {
    return this.runtime?.onDemandQueries !== undefined;
  }
  private readonly runtime?: CodeCollabSessionFileProviderRuntime;
  private readonly diffBlobCache: DiffBlobCache;
  private readonly diffCacheEpoch: number;
  private readonly diffManifestEntries = new Map<string, CodeCollabDiffManifestEntry>();
  private readonly role: CodeCollabRole;
  private readonly sourceState: CodeCollabFileSourceState;
  private readonly message?: string;
  private readonly cache?: CodeCollabSessionFileProviderCache;
  private indexedFiles: readonly SessionFileProviderEntry[];
  private effectiveFiles: readonly SessionFileProviderEntry[];
  private filesByPath: ReadonlyMap<string, SessionFileProviderEntry>;
  private allChanges: CodeCollabV2AllChangesState;
  private generations?: Readonly<Record<string, string>>;
  private readonly onDemandDirEntries = new Map<
    NormalizedDirKey,
    readonly SessionFileProviderEntry[]
  >();
  private readonly fileSubscribers = new Set<
    (files: readonly SessionFileProviderEntry[]) => void
  >();
  private branchChangeFiles?: readonly SessionFileChangeEntry[];
  private branchChangesRequest = 0;
  private readonly changedFileSubscribers = new Set<() => void>();
  private readonly openCache: CodeCollabSessionOpenTextCache;
  private readonly conflictCache: Map<string, SaveConflictCacheEntry>;
  private readonly textSubscribers: Map<string, Set<(text: string) => void>>;

  constructor(options: CodeCollabSessionFileProviderOptions = {}) {
    this.runtime = options.runtime;
    this.supportsHistoricalDiffs = options.runtime !== undefined;
    this.role = options.role ?? 'read';
    this.sourceState =
      options.sourceState ?? resolveCodeCollabSessionFileProviderSourceState(this.role);
    this.message = options.message;
    this.cache = options.cache;
    this.indexedFiles =
      options.files ??
      codeCollabFileTreeToSessionFileEntries(options.fileTree ?? {}, this.sourceState);
    this.effectiveFiles = this.indexedFiles;
    this.filesByPath = options.filesByPath ?? buildEntriesByPathMap(this.indexedFiles);
    this.allChanges = options.allChanges ?? {};
    this.generations = options.generations;
    const textState = options.textState ?? createCodeCollabSessionFileProviderTextState();
    this.diffBlobCache = textState.diffBlobCache;
    this.diffCacheEpoch = this.diffBlobCache.epoch;
    this.openCache = textState.openCache;
    this.conflictCache = textState.conflictCache;
    this.textSubscribers = textState.textSubscribers;
    this.cache?.setMetadata({
      files: this.effectiveFiles,
      sourceState: this.sourceState,
      updatedAtMs: options.updatedAtMs,
    });
  }

  updateSnapshot(next: CodeCollabSessionFileProviderSnapshotUpdate): void {
    const filesChanged = !areProviderFileEntryListsEqual(this.indexedFiles, next.files);
    const changesChanged =
      !areAllChangesStatesEqual(this.allChanges, next.allChanges) ||
      !areOptionalStringRecordsEqual(this.generations, next.generations);
    if (!filesChanged && !changesChanged) return;

    const previousIndexedFiles = this.indexedFiles;
    this.indexedFiles = next.files;
    this.allChanges = next.allChanges;
    this.generations = next.generations;

    if (filesChanged) {
      if (this.onDemandDirEntries.size === 0) {
        this.effectiveFiles = next.files;
        this.filesByPath = next.filesByPath ?? buildEntriesByPathMap(next.files);
      } else {
        this.pruneDeletedOnDemandEntries(previousIndexedFiles, next.files);
        this.rebuildEffectiveFiles();
      }
      this.cache?.setMetadata({
        files: this.effectiveFiles,
        sourceState: this.sourceState,
        updatedAtMs: next.updatedAtMs,
      });
      for (const subscriber of this.fileSubscribers) {
        subscriber(this.effectiveFiles);
      }
    }

    if (changesChanged) {
      this.branchChangeFiles = undefined;
      for (const listener of this.changedFileSubscribers) {
        listener();
      }
    }
  }

  private pruneDeletedOnDemandEntries(
    previousIndexedFiles: readonly SessionFileProviderEntry[],
    nextIndexedFiles: readonly SessionFileProviderEntry[]
  ): void {
    const nextPaths = new Set<string>();
    for (const entry of nextIndexedFiles) {
      nextPaths.add(entry.path);
    }
    const removedPaths = new Set<string>();
    const removedDirs = new Set<NormalizedDirKey>();
    for (const prev of previousIndexedFiles) {
      if (nextPaths.has(prev.path)) continue;
      if (prev.entryType === 'lazy-directory') {
        removedDirs.add(normalizeDirectoryKey(prev.path));
      } else {
        removedPaths.add(prev.path);
      }
    }
    if (removedPaths.size === 0 && removedDirs.size === 0) return;

    for (const dirKey of [...this.onDemandDirEntries.keys()]) {
      if (
        removedDirs.has(dirKey) ||
        (dirKey !== '' &&
          [...removedDirs].some((removedDir) => dirKey.startsWith(`${removedDir}/`)))
      ) {
        this.onDemandDirEntries.delete(dirKey);
        continue;
      }
      const entries = this.onDemandDirEntries.get(dirKey);
      if (!entries) continue;
      const filtered = entries.filter((entry) => {
        if (removedPaths.has(entry.path)) return false;
        const normalizedEntry = normalizeDirectoryKey(entry.path);
        if (removedDirs.has(normalizedEntry)) return false;
        return true;
      });
      if (filtered.length !== entries.length) {
        this.onDemandDirEntries.set(dirKey, filtered);
      }
    }
  }

  private rebuildEffectiveFiles(): void {
    const merged = new Map<string, SessionFileProviderEntry>();
    for (const entry of this.indexedFiles) {
      if (
        entry.entryType === 'lazy-directory' &&
        this.onDemandDirEntries.has(normalizeDirectoryKey(entry.path))
      ) {
        continue;
      }
      merged.set(entry.path, entry);
    }
    for (const dirEntries of this.onDemandDirEntries.values()) {
      for (const entry of dirEntries) {
        if (
          entry.entryType === 'lazy-directory' &&
          this.onDemandDirEntries.has(normalizeDirectoryKey(entry.path))
        ) {
          continue;
        }
        const existing = merged.get(entry.path);
        if (!existing || existing.entryType === 'lazy-directory') {
          merged.set(entry.path, entry);
        }
      }
    }
    this.filesByPath = merged;
    this.effectiveFiles = [...merged.values()].sort((left, right) =>
      left.path.localeCompare(right.path)
    );
  }

  getState(): SessionFileProviderState {
    return {
      kind: this.kind,
      ready: this.runtime !== undefined,
      sourceState: this.runtime === undefined ? 'degraded' : this.sourceState,
      ...(this.message === undefined ? {} : { message: this.message }),
    };
  }

  async listFiles(): Promise<readonly SessionFileProviderEntry[]> {
    return this.effectiveFiles;
  }

  subscribeFiles(callback: (files: readonly SessionFileProviderEntry[]) => void): () => void {
    this.fileSubscribers.add(callback);
    callback(this.effectiveFiles);
    return () => {
      this.fileSubscribers.delete(callback);
    };
  }

  async searchFiles(query: string): Promise<readonly SessionFileProviderEntry[]> {
    if (this.runtime?.onDemandQueries) {
      const response = await this.runtime.onDemandQueries.searchFiles(query);
      if (!response) {
        throw new Error('Code Collab file search request timed out.');
      }
      if (isCodeCollabV2Error(response)) {
        throw new Error(response.message ?? response.code);
      }
      return response.paths.map(
        (filePath) => this.filesByPath.get(filePath) ?? textEntry(filePath, this.sourceState)
      );
    }
    const normalized = query.trim().toLowerCase();
    if (!normalized) return this.effectiveFiles;
    return this.effectiveFiles.filter((file) => file.path.toLowerCase().includes(normalized));
  }

  async checkPaths(paths: readonly string[]): Promise<{
    readonly existing: readonly string[];
    readonly directories?: readonly string[];
  } | null> {
    if (!this.runtime?.onDemandQueries) return null;
    if (paths.length === 0) return { existing: [] };
    const response = await this.runtime.onDemandQueries.checkPaths(paths);
    if (!response || isCodeCollabV2Error(response)) return null;
    return {
      existing: response.existing,
      ...(response.directories === undefined ? {} : { directories: response.directories }),
    };
  }

  async getFile(pathOrFileId: string): Promise<SessionFileProviderEntry | null> {
    return this.findFile(pathOrFileId);
  }

  async downloadFile(path: string, signal?: AbortSignal): Promise<Uint8Array | null> {
    const read = this.runtime?.readFileChunk;
    if (!read) return null;
    const result = await collectFileDownload((range) => read(path, range), { signal });
    return result.status === 'ok' ? result.bytes : null;
  }

  /**
   * Open a file for preview through File Preview v3.
   *
   * The file index is only a hint here: it tells us whether the path is a lazy
   * directory, and it seeds the entry shown while loading. It is deliberately NOT
   * a gate any more — a binary file, or a path the index has never seen (an
   * agent-produced temporary file, for instance), still goes to the machine,
   * which is the only authority on what the file actually is. The machine
   * answers with a plain read; it never activates Code Collab for a preview.
   */
  async openFile(
    pathOrFileId: string,
    options?: SessionFilePreviewOptions
  ): Promise<SessionFileOpenResult> {
    const path = this.resolvePath(pathOrFileId);
    const indexed = this.findFile(pathOrFileId) ?? textEntry(path, this.sourceState);
    if (!this.runtime) {
      return unavailable(
        indexed,
        'metadata-only',
        this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE
      );
    }
    if (indexed.entryType === 'lazy-directory') {
      return unavailable(indexed, 'metadata-only', 'Open the directory to load its children.');
    }

    const cached = this.openCache.get(path);
    const response = await this.runtime.previewFile(path, cached?.digest);
    options?.previewSignal.throwIfAborted();
    if (!response) {
      return unavailable(indexed, 'transient-io', 'File preview request timed out.');
    }
    if (response.status === 'resolved-link') {
      return unavailable(
        indexed,
        'transient-io',
        'Expected file content, received link candidates.'
      );
    }
    // Only complete text can back save conflicts. Drop every previous alias
    // when any spelling now resolves to binary or paged content.
    const readonlyPreview = (
      reported: string,
      sizeBytes: number,
      snapshot: Extract<SessionFileSnapshot, { kind: 'binary' | 'paged-text' }>
    ): SessionFileOpenResult => {
      for (const key of [path, reported]) {
        for (const alias of this.openCache.get(key)?.cacheKeys ?? [key])
          this.openCache.delete(alias);
      }
      return {
        status: 'ready',
        entry: {
          ...indexed,
          path: reported,
          fileId: reported,
          kind: snapshot.kind === 'binary' ? 'binary' : 'text',
          sizeBytes,
          readonly: true,
        },
        snapshot,
      };
    };

    if (response.status === 'error') {
      const read = this.runtime.readFileChunk;
      const signal = options?.previewSignal;
      const maxBytes = binaryPreviewBudget(path);
      if (
        response.code === 'too_large' &&
        signal &&
        read &&
        maxBytes &&
        (response.sizeBytes === undefined || response.sizeBytes <= maxBytes)
      ) {
        const result = await collectFileDownload((range) => read(path, range), {
          signal,
          maxBytes,
        });
        signal.throwIfAborted();
        if (result.status === 'ok') {
          return readonlyPreview(response.path ?? path, result.bytes.length, {
            kind: 'binary',
            bytes: result.bytes,
          });
        }
        if (result.code === 'paid_plan_required') {
          return {
            status: 'unavailable',
            entry: indexed,
            reason: 'blob-too-large',
            paidPreviewLimitBytes: maxBytes,
            message: response.message ?? response.code,
          };
        }
      }
      return unavailable(
        indexed,
        filePreviewErrorCodeToUnavailableReason(response.code),
        response.message ?? response.code
      );
    }
    if (response.status === 'resource') {
      return readonlyPreview(
        response.path,
        response.sizeBytes,
        response.kind === 'text'
          ? {
              kind: 'paged-text',
              source: createLocalPagedFileSource(response.url, response.sizeBytes),
            }
          : { kind: 'binary', url: response.url }
      );
    }
    if (response.status === 'unchanged') {
      return {
        status: 'ready',
        entry: { ...indexed, readonly: indexed.readonly || response.external === true },
        snapshot: {
          kind: 'text',
          text: cached?.text ?? '',
          eol: cached?.format?.eol,
        },
      };
    }

    if (response.kind === 'binary') {
      if (response.content.encoding !== 'base64') {
        return unavailable(
          indexed,
          'unsupported-encoding',
          'Binary preview arrived with a text encoding.'
        );
      }
      return readonlyPreview(response.path, response.sizeBytes, {
        kind: 'binary',
        bytes: base64ToUint8Array(response.content.data),
        ...(response.mimeType === undefined ? {} : { mimeType: response.mimeType }),
      });
    }

    const text = await decodeFilePreviewText(response);
    const format: CodeCollabV2TextFormat | undefined =
      response.format === undefined
        ? undefined
        : {
            encoding: 'utf8',
            ...(response.format.bom === undefined ? {} : { bom: response.format.bom }),
            ...(response.format.eol === undefined ? {} : { eol: response.format.eol }),
          };
    // Cache under BOTH spellings when the machine resolved a different one.
    //
    // `response.path` becomes `entry.fileId`, so it is
    // what `saveText` is later called with, and keying only by the request made
    // save report "Open the file before saving it." for a file open on screen.
    // The requested path is required too: the viewer tab keeps the spelling it
    // was opened with (`session-detail.tsx` refreshes a tab's `fileId` from the
    // file INDEX, which never learns the resolved name), so `checkTextChanged`
    // and the next `openFile` still arrive with the original. Dropping that key
    // silently disables the external-change pre-check and re-downloads the file
    // on every re-open, because no `knownDigest` can be sent.
    const cacheKeys = path === response.path ? undefined : [response.path, path];
    const cacheEntry = {
      digest: response.digest,
      text,
      rawBytes: response.content.rawBytes,
      ...(format === undefined ? {} : { format }),
      ...(cacheKeys === undefined ? {} : { cacheKeys }),
    };
    for (const key of cacheKeys ?? [response.path]) {
      this.openCache.set(key, cacheEntry);
    }
    return {
      status: 'ready',
      entry: {
        ...indexed,
        path: response.path,
        fileId: response.path,
        kind: 'text',
        sizeBytes: response.sizeBytes,
        // Preview also reads scratch roots that save-text cannot write.
        readonly: response.external === true || indexed.readonly,
        ...(format?.eol === undefined ? {} : { textEol: format.eol }),
        ...(format?.bom === undefined ? {} : { hasBom: format.bom }),
      },
      snapshot: {
        kind: 'text',
        text,
        ...(format?.eol === undefined ? {} : { eol: format.eol }),
      },
    };
  }

  async initializeDirectory(directoryId: string): Promise<void> {
    if (!this.runtime) {
      throw new Error(this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE);
    }
    const dirPath = this.resolvePath(directoryId);
    if (this.runtime.onDemandQueries) {
      const response = await this.runtime.onDemandQueries.listDir(dirPath);
      if (!response) {
        throw new Error('Code Collab directory request timed out.');
      }
      if (isCodeCollabV2Error(response)) {
        throw new Error(response.message ?? response.code);
      }
      const dirKey = normalizeDirectoryKey(dirPath);
      const mapped = response.entries.map((entry) =>
        listDirEntryToSessionFileEntry(dirKey, entry, this.sourceState)
      );
      this.onDemandDirEntries.set(dirKey, mapped);
      this.rebuildEffectiveFiles();
      for (const subscriber of this.fileSubscribers) {
        subscriber(this.effectiveFiles);
      }
      return;
    }
    const response = await this.runtime.initDirectory(dirPath);
    if (!response) {
      throw new Error('Code Collab directory request timed out.');
    }
    if (isCodeCollabV2Error(response)) {
      throw new Error(response.message ?? response.code);
    }
  }

  async checkTextChanged(pathOrFileId: string): Promise<CodeCollabTextChangeCheckResult> {
    const path = this.resolvePath(pathOrFileId);
    if (!this.runtime) {
      return {
        status: 'unavailable',
        path,
        reason: 'metadata_only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    const cached = this.openCache.get(path);
    if (!cached) {
      return {
        status: 'unavailable',
        path,
        reason: 'not_open',
        message: 'Open the file before checking for remote changes.',
      };
    }

    const response = await this.runtime.refreshText(path, cached.digest);
    if (!response) {
      return {
        status: 'unavailable',
        path,
        reason: 'transient_io',
        message: 'Code Collab request timed out.',
      };
    }
    if (isCodeCollabV2Error(response)) {
      if (response.retryable === true) {
        return {
          status: 'unavailable',
          path,
          reason: response.code,
          message: response.message ?? response.code,
        };
      }
      return {
        status: 'changed',
        path,
        reason: response.code,
        message: response.message ?? response.code,
      };
    }
    if (response.status === 'up_to_date') {
      return { status: 'up_to_date', path, digest: cached.digest };
    }
    return {
      status: 'changed',
      path: response.path,
      digest: response.digest,
    };
  }

  async saveText(pathOrFileId: string, text: string): Promise<SessionFileOpenResult> {
    if (!this.runtime) {
      return unavailable(
        undefined,
        'metadata-only',
        this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE
      );
    }
    const path = this.resolvePath(pathOrFileId);
    const entry = this.findFile(pathOrFileId) ?? textEntry(path, this.sourceState);
    const cached = this.openCache.get(path);
    if (!cached) {
      return unavailable(entry, 'metadata-only', 'Open the file before saving it.');
    }
    const payload = await encodeTextPayload(text);
    const response = await this.runtime.saveText(path, cached.digest, payload, cached.format);
    if (!response) {
      throw new SaveTextTransientError('Code Collab save timed out.');
    }
    if (isCodeCollabV2Error(response)) {
      if (response.retryable) {
        throw new SaveTextTransientError(response.message ?? response.code);
      }
      return codeCollabErrorToOpenResult(entry, response);
    }
    if (response.status === 'conflict') {
      const diskText = response.diskText ? await decodeTextPayload(response.diskText) : undefined;
      const conflictId = crypto.randomUUID();
      this.conflictCache.set(conflictId, {
        path,
        userText: text,
        diskDigest: response.diskDigest,
        diskText,
        format: cached.format,
      });
      throw new SaveTextConflictError(response.reason, conflictId);
    }
    // Refresh EVERY key the open stored this entry under, not just the one the
    // save was addressed to. The viewer tab keeps the requested spelling while
    // `entry.fileId` carries the machine's, so after a save through the fileId a
    // `checkTextChanged` with the tab spelling would otherwise find the pre-save
    // digest and report our own save as an external change.
    const savedEntry = {
      digest: response.digest,
      text,
      rawBytes: payload.rawBytes,
      format: cached.format,
      ...(cached.cacheKeys === undefined ? {} : { cacheKeys: cached.cacheKeys }),
    };
    for (const key of cached.cacheKeys ?? [path]) {
      this.openCache.set(key, savedEntry);
    }
    this.emitText(path, text);
    return {
      status: 'ready',
      entry,
      snapshot: { kind: 'text', text, eol: cached.format?.eol },
    };
  }

  subscribeText(pathOrFileId: string, callback: (text: string) => void): () => void {
    const path = this.resolvePath(pathOrFileId);
    let subscribers = this.textSubscribers.get(path);
    if (!subscribers) {
      subscribers = new Set();
      this.textSubscribers.set(path, subscribers);
    }
    subscribers.add(callback);
    return () => {
      subscribers?.delete(callback);
      if (subscribers?.size === 0) {
        this.textSubscribers.delete(path);
      }
    };
  }

  async resolveSaveConflict(
    _pathOrFileId: string,
    params: {
      readonly conflictId: string;
      readonly resolution: 'override' | 'discard' | 'load_with_conflicts';
    }
  ): Promise<void> {
    const conflict = this.conflictCache.get(params.conflictId);
    if (!conflict || !this.runtime) {
      throw new Error('Conflict state is no longer available.');
    }
    if (params.resolution === 'discard') {
      if (conflict.diskText !== undefined) {
        this.emitText(conflict.path, conflict.diskText);
      }
      this.conflictCache.delete(params.conflictId);
      return;
    }
    if (!conflict.diskDigest) {
      throw new Error('Conflict cannot be resolved without the latest disk digest.');
    }
    if (params.resolution === 'load_with_conflicts') {
      if (conflict.diskText === undefined) {
        throw new Error('Conflict markers require the latest disk text.');
      }
      const text = buildConflictMarkerText(conflict.diskText, conflict.userText);
      this.openCache.set(conflict.path, {
        digest: conflict.diskDigest,
        text,
        rawBytes: getUtf8ByteLength(text),
        format: conflict.format,
      });
      this.emitText(conflict.path, text);
      this.conflictCache.delete(params.conflictId);
      return;
    }
    const payload = await encodeTextPayload(conflict.userText);
    const response = await this.runtime.saveText(
      conflict.path,
      conflict.diskDigest,
      payload,
      conflict.format
    );
    if (!response || isCodeCollabV2Error(response) || response.status !== 'ok') {
      throw new Error('Conflict resolution failed.');
    }
    this.openCache.set(conflict.path, {
      digest: response.digest,
      text: conflict.userText,
      rawBytes: payload.rawBytes,
      format: conflict.format,
    });
    this.emitText(conflict.path, conflict.userText);
    this.conflictCache.delete(params.conflictId);
  }

  async getDiff(
    pathOrFileId: string,
    turnId?: string,
    _fileDiff?: FileDiff,
    options?: {
      readonly allChangesScope?: CodeCollabAllChangesScope;
      readonly signal?: AbortSignal;
    }
  ): Promise<SessionFileDiffResult> {
    const path = this.resolvePath(pathOrFileId);
    if (!this.runtime) {
      return {
        status: 'unavailable',
        path,
        reason: 'metadata-only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    if (this.runtime.openDiffManifest && this.runtime.readDiffBlob) {
      let config:
        | Awaited<
            ReturnType<
              NonNullable<CodeCollabSessionFileProviderRuntime['diffBlobTransportOptions']>
            >
          >
        | undefined;
      try {
        config = await this.runtime.diffBlobTransportOptions?.();
      } catch (error) {
        return {
          status: 'unavailable',
          path,
          reason: 'transient-io',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      this.blobReadsSupported = config?.supported === true;
      if (config?.supported)
        return await this.getBlobDiff(
          path,
          turnId,
          options?.allChangesScope,
          config,
          options?.signal
        );
    }
    if (turnId) {
      return await this.getTurnDiff(path, turnId);
    }
    const response = await (options?.allChangesScope === undefined
      ? this.runtime.openCurrentDiff(path)
      : this.runtime.openCurrentDiff(path, options.allChangesScope));
    if (!response) {
      return {
        status: 'unavailable',
        path,
        reason: 'transient-io',
        message: 'Code Collab current diff request timed out.',
      };
    }
    if (isCodeCollabV2Error(response)) {
      return {
        status: 'unavailable',
        path: response.path ?? path,
        reason: errorCodeToUnavailableReason(response.code),
        message: response.message ?? response.code,
      };
    }
    if (response.status === 'unavailable') {
      return {
        status: 'unavailable',
        path: response.path,
        reason: currentDiffUnavailableReasonToContentReason(response.reason),
        message: response.message ?? response.reason,
      };
    }
    return {
      status: 'ready',
      path: response.path,
      oldSnapshot: await currentDiffSnapshotToFileWorkspaceSnapshot(response.oldSnapshot),
      newSnapshot: await currentDiffSnapshotToFileWorkspaceSnapshot(response.newSnapshot),
    };
  }

  private rememberDiffManifest(scope: string, entry: CodeCollabDiffManifestEntry): void {
    if (this.diffCacheEpoch !== this.diffBlobCache.epoch) return;
    const key = JSON.stringify([scope, entry.path]);
    this.diffManifestEntries.delete(key);
    this.diffManifestEntries.set(key, entry);
    while (this.diffManifestEntries.size > 128) {
      const oldest = this.diffManifestEntries.keys().next().value;
      if (oldest === undefined) break;
      this.diffManifestEntries.delete(oldest);
    }
  }

  private async getBlobDiff(
    path: string,
    turnId: string | undefined,
    scope: CodeCollabAllChangesScope | undefined,
    config: { scope: string; persist: boolean },
    signal?: AbortSignal
  ): Promise<SessionFileDiffResult> {
    const runtime = this.runtime;
    if (!runtime?.openDiffManifest || !runtime.readDiffBlob)
      throw new Error('Diff blob transport is unavailable.');
    const entryKey = JSON.stringify([scope ?? 'branch', path]);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        signal?.throwIfAborted();
        // A batch descriptor is consumed once. Later opens revalidate metadata;
        // Flock generations cannot prove freshness after a host watch expires.
        let entry = turnId === undefined ? this.diffManifestEntries.get(entryKey) : undefined;
        this.diffManifestEntries.delete(entryKey);
        if (!entry) {
          const manifest = await runtime.openDiffManifest({
            path,
            ...(turnId === undefined ? {} : { turnId }),
            ...(scope === undefined ? {} : { scope }),
          });
          signal?.throwIfAborted();
          if (!manifest)
            throw new DiffBlobReadError('transient_io', 'Diff manifest request timed out.');
          if (manifest.status === 'error')
            throw new DiffBlobReadError(manifest.code, manifest.message ?? 'Diff manifest failed.');
          if (manifest.status === 'unavailable')
            return {
              status: 'unavailable',
              path,
              reason: 'metadata-only',
              message: manifest.message ?? manifest.reason,
            };
          entry = manifest.entries[0];
          if (!entry) return { status: 'unavailable', path, reason: 'metadata-only' };
        }
        const selected = entry;
        return await manifestEntryToDiff(
          entry,
          async (blob, hydrationSignal) =>
            await readDiffBlob({
              blob,
              cache: this.diffBlobCache,
              signal: hydrationSignal ?? signal,
              scope: config.scope,
              persist: config.persist,
              read: async (key, offset, length) =>
                (await runtime.readDiffBlob?.(key, offset, length, selected.path)) ?? null,
            }),
          async (hydrationSignal) => {
            this.diffManifestEntries.delete(entryKey);
            const renewed = await runtime.openDiffManifest!({
              path,
              ...(turnId === undefined ? {} : { turnId }),
              ...(scope === undefined ? {} : { scope }),
            });
            hydrationSignal?.throwIfAborted();
            if (!renewed || renewed.status !== 'ok' || !renewed.entries[0])
              throw new DiffBlobReadError(
                renewed?.status === 'error' ? renewed.code : 'stale',
                'Diff manifest could not be renewed.'
              );
            return renewed.entries[0];
          }
        );
      } catch (error) {
        this.diffManifestEntries.delete(entryKey);
        if (
          error instanceof DiffBlobReadError &&
          ['stale', 'digest_mismatch'].includes(error.code) &&
          attempt === 0
        )
          continue;
        return {
          status: 'unavailable',
          path,
          reason:
            error instanceof DiffBlobReadError
              ? errorCodeToUnavailableReason(error.code)
              : 'transient-io',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return { status: 'unavailable', path, reason: 'transient-io' };
  }

  private async getBlobAllChanges(
    focusPath: string | undefined,
    scope: CodeCollabAllChangesScope | undefined,
    signal?: AbortSignal
  ): Promise<SessionFileAllChangesDiffResult> {
    const runtime = this.runtime;
    if (!runtime?.openDiffManifest) throw new Error('Diff manifest transport is unavailable.');
    const scopeKey = scope ?? 'branch';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const entries: SessionFileAllChangesDiffEntry[] = [];
        this.diffManifestEntries.clear();
        let cursor: string | undefined;
        let base: string | undefined;
        const seen = new Set<string>();
        do {
          signal?.throwIfAborted();
          const result = await runtime.openDiffManifest({
            ...(focusPath === undefined ? {} : { focusPath }),
            ...(scope === undefined ? {} : { scope }),
            ...(cursor === undefined ? {} : { cursor }),
          });
          signal?.throwIfAborted();
          if (!result)
            throw new DiffBlobReadError('transient_io', 'Diff manifest request timed out.');
          if (result.status === 'error')
            throw new DiffBlobReadError(result.code, result.message ?? 'Diff manifest failed.');
          if (result.status === 'unavailable')
            return {
              status: 'unavailable',
              reason: 'metadata-only',
              message: result.message ?? result.reason,
              ...(result.reason === 'not_a_git_worktree' || result.reason === 'no_commits'
                ? { scopeReason: result.reason }
                : {}),
            };
          base = result.base;
          for (const entry of result.entries) {
            if (entry.status === 'not_changed' || entry.status === 'missing') continue;
            if (entries.length >= CODE_COLLAB_LIMITS.maxSupportedFiles)
              throw new DiffBlobReadError(
                'too_large',
                i18next.t('sessions.changes.tooManyFiles', 'Too many changed files to load.')
              );
            // Large files request their bounded patch only when opened.
            if (
              entry.hunks !== undefined ||
              (entry.base?.rawBytes ?? 0) + (entry.head?.rawBytes ?? 0) <=
                CODE_COLLAB_DIFF_BLOB_LIMITS.remoteHunkBytes
            )
              this.rememberDiffManifest(scopeKey, entry);
            const indexedChange = this.allChanges[entry.path];
            entries.push({
              path: entry.path,
              kind:
                entry.head === null &&
                (entry.base !== null || (indexedChange !== true && indexedChange?.del === true))
                  ? 'deleted'
                  : entry.status === 'binary'
                    ? 'binary'
                    : 'text',
              ...(entry.add === undefined ? {} : { add: entry.add }),
              ...(entry.del === undefined ? {} : { del: entry.del }),
              diff:
                entry.status === 'ok'
                  ? {
                      status: 'deferred',
                      contentKey: JSON.stringify([
                        entry.base?.key ?? null,
                        entry.head?.key ?? null,
                      ]),
                    }
                  : await manifestEntryToDiff(entry, async () => {
                      throw new Error('Unexpected body read.');
                    }),
            });
          }
          cursor = result.nextCursor ?? undefined;
          if (cursor) {
            if (seen.has(cursor))
              throw new DiffBlobReadError('stale', 'Diff manifest cursor did not advance.');
            seen.add(cursor);
          }
        } while (cursor);
        return { status: 'ready', entries, base: base ?? 'diff-store', truncated: false };
      } catch (error) {
        this.diffManifestEntries.clear();
        if (error instanceof DiffBlobReadError && error.code === 'stale' && attempt === 0) continue;
        return {
          status: 'unavailable',
          reason:
            error instanceof DiffBlobReadError
              ? errorCodeToUnavailableReason(error.code)
              : 'transient-io',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return { status: 'unavailable', reason: 'transient-io' };
  }

  private async getTurnDiff(path: string, turnId: string): Promise<SessionFileDiffResult> {
    if (!this.runtime) {
      return {
        status: 'unavailable',
        path,
        reason: 'metadata-only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    const response = await this.runtime.openTurnDiff(path, turnId);
    if (!response) {
      return {
        status: 'unavailable',
        path,
        reason: 'transient-io',
        message: 'Code Collab turn diff request timed out.',
      };
    }
    if (isCodeCollabV2Error(response)) {
      return {
        status: 'unavailable',
        path: response.path ?? path,
        reason: errorCodeToUnavailableReason(response.code),
        message: response.message ?? response.code,
      };
    }
    if (response.status === 'unavailable') {
      return {
        status: 'unavailable',
        path: response.path,
        reason: turnDiffUnavailableReasonToContentReason(response.reason),
        message: response.message ?? response.reason,
      };
    }
    return {
      status: 'ready',
      path: response.path,
      oldSnapshot: await currentDiffSnapshotToFileWorkspaceSnapshot(response.oldSnapshot),
      newSnapshot: await currentDiffSnapshotToFileWorkspaceSnapshot(response.newSnapshot),
    };
  }

  async listChangedFiles(): Promise<SessionFileChangedFilesResult> {
    if (this.branchChangeFiles) return { status: 'ready', files: this.branchChangeFiles };
    return {
      status: 'ready',
      files: Object.entries(this.allChanges)
        .map(([path, value]) => {
          if (value === true) {
            return {
              path,
              fileId: path,
              kind: 'text' as const,
              sourceState: this.sourceState,
            };
          }
          return {
            path,
            fileId: path,
            kind: value.del === true ? ('deleted' as const) : ('text' as const),
            sourceState: this.sourceState,
            ...(value.diff === undefined ? {} : { add: value.diff[0], del: value.diff[1] }),
          };
        })
        .sort((left, right) => left.path.localeCompare(right.path)),
    };
  }

  async refreshChangedFiles(signal?: AbortSignal): Promise<SessionFileChangedFilesResult> {
    const result = await this.getAllChangesDiff(undefined, undefined, signal);
    signal?.throwIfAborted();
    if (result.status === 'unavailable') return result;
    return this.listChangedFiles();
  }

  subscribeChangedFiles(listener: () => void): () => void {
    this.changedFileSubscribers.add(listener);
    return () => {
      this.changedFileSubscribers.delete(listener);
    };
  }

  private publishBranchChanges(
    entries: readonly SessionFileAllChangesDiffEntry[],
    request: number
  ): void {
    if (
      (request !== this.branchChangesRequest && this.branchChangeFiles !== undefined) ||
      this.diffCacheEpoch !== this.diffBlobCache.epoch
    )
      return;
    const files = entries
      .map((entry): SessionFileChangeEntry => ({
        path: entry.path,
        fileId: entry.path,
        sourceState: this.sourceState,
        kind:
          entry.kind ??
          (entry.diff.status === 'ready' &&
          entry.diff.newSnapshot.kind === 'unavailable' &&
          entry.diff.newSnapshot.reason === 'deleted'
            ? 'deleted'
            : 'text'),
        ...(entry.add === undefined ? {} : { add: entry.add }),
        ...(entry.del === undefined ? {} : { del: entry.del }),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
    // A repeated manifest must not cause a sidebar -> panel -> manifest feedback loop.
    if (JSON.stringify(files) === JSON.stringify(this.branchChangeFiles)) return;
    this.branchChangeFiles = files;
    for (const listener of this.changedFileSubscribers) listener();
  }

  async getAllChangesDiff(
    focusPath?: string,
    scope?: CodeCollabAllChangesScope,
    signal?: AbortSignal
  ): Promise<SessionFileAllChangesDiffResult> {
    const branchRequest =
      scope === undefined || scope === 'branch' ? ++this.branchChangesRequest : undefined;
    const result = await this.readAllChangesDiff(focusPath, scope, signal);
    if (result.status === 'ready' && !signal?.aborted && branchRequest !== undefined)
      this.publishBranchChanges(result.entries, branchRequest);
    return result;
  }

  private async readAllChangesDiff(
    focusPath?: string,
    scope?: CodeCollabAllChangesScope,
    signal?: AbortSignal
  ): Promise<SessionFileAllChangesDiffResult> {
    if (!this.runtime) {
      return {
        status: 'unavailable',
        reason: 'metadata-only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    if (this.runtime.openDiffManifest && this.runtime.readDiffBlob) {
      let config:
        | Awaited<
            ReturnType<
              NonNullable<CodeCollabSessionFileProviderRuntime['diffBlobTransportOptions']>
            >
          >
        | undefined;
      try {
        config = await this.runtime.diffBlobTransportOptions?.();
      } catch (error) {
        return {
          status: 'unavailable',
          reason: 'transient-io',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      this.blobReadsSupported = config?.supported === true;
      if (config?.supported) return await this.getBlobAllChanges(focusPath, scope, signal);
    }
    const response = await (scope === undefined
      ? this.runtime.openAllChangesDiff(focusPath)
      : this.runtime.openAllChangesDiff(focusPath, scope));
    if (!response) {
      return {
        status: 'unavailable',
        reason: 'transient-io',
        message: 'Code Collab All Changes diff request timed out.',
      };
    }
    if (isCodeCollabV2Error(response)) {
      return {
        status: 'unavailable',
        reason: errorCodeToUnavailableReason(response.code),
        message: response.message ?? response.code,
      };
    }
    if (response.status === 'unavailable') {
      return {
        status: 'unavailable',
        reason: response.reason === 'transient_io' ? 'transient-io' : 'metadata-only',
        ...(response.reason === 'not_a_git_worktree' || response.reason === 'no_commits'
          ? { scopeReason: response.reason }
          : {}),
        message: response.message ?? response.reason,
      };
    }
    const entries: SessionFileAllChangesDiffEntry[] = [];
    for (const entry of response.entries) {
      const stats = {
        ...(entry.add === undefined ? {} : { add: entry.add }),
        ...(entry.del === undefined ? {} : { del: entry.del }),
      };
      if (entry.status === 'deferred') {
        entries.push({ path: entry.path, ...stats, diff: { status: 'deferred' } });
        continue;
      }
      if (entry.status === 'unavailable') {
        entries.push({
          path: entry.path,
          ...stats,
          diff: { status: 'unavailable', path: entry.path, reason: 'metadata-only' },
        });
        continue;
      }
      entries.push({
        path: entry.path,
        ...stats,
        diff: {
          status: 'ready',
          path: entry.path,
          oldSnapshot: await currentDiffSnapshotToFileWorkspaceSnapshot(entry.oldSnapshot),
          newSnapshot: await currentDiffSnapshotToFileWorkspaceSnapshot(entry.newSnapshot),
        },
      });
    }
    return { status: 'ready', base: response.base, entries, truncated: response.truncated };
  }

  async requestLspDefinition(
    pathOrFileId: string,
    position: { readonly line: number; readonly character: number }
  ): Promise<unknown> {
    return await this.runtime?.lspDefinition(this.resolvePath(pathOrFileId), position);
  }

  async requestLspReferences(
    pathOrFileId: string,
    position: { readonly line: number; readonly character: number }
  ): Promise<unknown> {
    return await this.runtime?.lspReferences(this.resolvePath(pathOrFileId), position);
  }

  private findFile(pathOrFileId: string): SessionFileProviderEntry | null {
    const direct = this.filesByPath.get(pathOrFileId);
    if (direct) return direct;
    for (const file of this.effectiveFiles) {
      if (file.fileId === pathOrFileId) return file;
    }
    return null;
  }

  private resolvePath(pathOrFileId: string): string {
    return this.findFile(pathOrFileId)?.path ?? pathOrFileId;
  }

  private emitText(path: string, text: string): void {
    for (const callback of this.textSubscribers.get(path) ?? []) {
      callback(text);
    }
  }
}

export function resolveCodeCollabSessionFileProviderSourceState(
  role: CodeCollabRole
): CodeCollabFileSourceState {
  return role === 'read' ? 'live-readonly' : 'live-collaborative';
}

export function codeCollabFileTreeToSessionFileEntries(
  fileTree: CodeCollabV2FileTreeState,
  sourceState: CodeCollabFileSourceState
): readonly SessionFileProviderEntry[] {
  return Object.entries(fileTree)
    .map(([path, value]) => codeCollabFileTreeValueToSessionFileEntry(path, value, sourceState))
    .filter((entry): entry is SessionFileProviderEntry => entry !== null)
    .sort((left, right) => left.path.localeCompare(right.path));
}

export function codeCollabFileTreeValueToSessionFileEntry(
  path: string,
  value: CodeCollabV2FileTreeValue,
  sourceState: CodeCollabFileSourceState
): SessionFileProviderEntry | null {
  if (value === true) {
    return textEntry(path, sourceState);
  }
  if (value.kind === 'lazy') {
    return {
      entryType: 'lazy-directory',
      directoryId: path,
      path,
      kind: 'special',
      sourceState,
      readonly: true,
      unavailableReason: 'metadata-only',
    };
  }
  if (value.kind === 'binary') {
    // No `unavailableReason`: since File Preview v3, binary files open. The row
    // must stay clickable (`canOpen` in `session-file-provider-view-model.ts` is
    // gated on this field), and the machine decides whether the bytes are
    // renderable.
    return {
      entryType: 'file',
      fileId: path,
      path,
      kind: 'binary',
      sourceState,
      readonly: true,
    };
  }
  if (value.kind === 'too_large') {
    return {
      entryType: 'file',
      fileId: path,
      path,
      kind: 'large',
      sourceState,
      readonly: true,
      sizeBytes: value.rawBytes,
      unavailableReason: 'text-too-large',
    };
  }
  return {
    entryType: 'file',
    fileId: path,
    path,
    kind: 'special',
    sourceState,
    readonly: true,
    unavailableReason: 'unsupported-special',
  };
}

function textEntry(path: string, sourceState: CodeCollabFileSourceState): SessionFileProviderEntry {
  return {
    entryType: 'file',
    fileId: path,
    path,
    kind: 'text',
    sourceState,
    readonly: sourceState !== 'live-collaborative',
  };
}

type NormalizedDirKey = string & { readonly __brand: 'NormalizedDirKey' };

function normalizeDirectoryKey(dirPath: string): NormalizedDirKey {
  const trimmed = dirPath.trim().replace(/^\/+|\/+$/gu, '');
  return (trimmed === '.' ? '' : trimmed) as NormalizedDirKey;
}

function listDirEntryToSessionFileEntry(
  parentDirKey: NormalizedDirKey,
  entry: CodeCollabV2ListDirEntry,
  sourceState: CodeCollabFileSourceState
): SessionFileProviderEntry {
  const childPath = parentDirKey ? `${parentDirKey}/${entry.name}` : entry.name;
  if (entry.kind === 'dir') {
    return {
      entryType: 'lazy-directory',
      directoryId: childPath,
      path: childPath,
      kind: 'special',
      sourceState,
      readonly: true,
      unavailableReason: 'metadata-only',
    };
  }
  if (entry.kind === 'file') {
    return textEntry(childPath, sourceState);
  }
  return {
    entryType: 'file',
    fileId: childPath,
    path: childPath,
    kind: entry.kind === 'symlink' ? 'symlink' : 'special',
    sourceState,
    readonly: true,
    unavailableReason: 'unsupported-special',
  };
}

function buildEntriesByPathMap(
  files: readonly SessionFileProviderEntry[]
): ReadonlyMap<string, SessionFileProviderEntry> {
  const map = new Map<string, SessionFileProviderEntry>();
  for (const entry of files) map.set(entry.path, entry);
  return map;
}

function areProviderFileEntryListsEqual(
  left: readonly SessionFileProviderEntry[],
  right: readonly SessionFileProviderEntry[]
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a !== b &&
      (a.path !== b.path ||
        a.entryType !== b.entryType ||
        a.kind !== b.kind ||
        a.directoryId !== b.directoryId ||
        a.readonly !== b.readonly ||
        a.sizeBytes !== b.sizeBytes ||
        a.unavailableReason !== b.unavailableReason)
    ) {
      return false;
    }
  }
  return true;
}

function areAllChangesStatesEqual(
  left: CodeCollabV2AllChangesState,
  right: CodeCollabV2AllChangesState
): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!codeCollabAllChangesValuesEqual(left[key], right[key])) return false;
  }
  return true;
}

function areOptionalStringRecordsEqual(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function unavailable(
  entry: SessionFileProviderEntry | undefined,
  reason: SessionFileOpenResult extends infer TResult
    ? TResult extends { status: 'unavailable'; reason: infer TReason }
      ? TReason
      : never
    : never,
  message?: string
): SessionFileOpenResult {
  return {
    status: 'unavailable',
    ...(entry === undefined ? {} : { entry }),
    reason,
    ...(message === undefined ? {} : { message }),
  };
}

function codeCollabErrorToOpenResult(
  entry: SessionFileProviderEntry,
  error: CodeCollabV2Error
): SessionFileOpenResult {
  return unavailable(entry, errorCodeToUnavailableReason(error.code), error.message ?? error.code);
}

type SessionFileUnavailableReason = SessionFileOpenResult extends infer TResult
  ? TResult extends { status: 'unavailable'; reason: infer TReason }
    ? TReason
    : never
  : never;

function filePreviewErrorCodeToUnavailableReason(
  code: FilePreviewV3ErrorCode
): SessionFileUnavailableReason {
  switch (code) {
    case 'permission_denied':
      return 'permission-denied';
    case 'too_large':
      return 'text-too-large';
    case 'file_not_found':
      return 'deleted';
    case 'decode_error':
      return 'unsupported-encoding';
    case 'not_a_file':
      return 'unsupported-special';
    // `path_not_allowed` deliberately maps to permission-denied rather than a new
    // reason: `session-file-error-state.tsx` inspects the message before reason
    // mapping to present restricted-path or legacy outside-workspace guidance.
    case 'path_not_allowed':
    case 'invalid_path':
      return 'permission-denied';
    case 'unsupported_protocol':
    case 'session_not_found':
    case 'workspace_root_unavailable':
      return 'metadata-only';
    case 'machine_offline':
    case 'transient_io':
      return 'transient-io';
  }
  const exhaustive: never = code;
  throw new Error(`Unsupported file preview error code: ${String(exhaustive)}`);
}

export async function decodeFilePreviewText(
  response: Extract<FilePreviewV3Response, { status: 'ok' }>
): Promise<string> {
  const content = response.content;
  if (content.encoding === 'utf8-plain') {
    return content.text;
  }
  if (content.encoding !== 'utf8-gzip-base64') {
    throw new Error('File preview text payload has a binary encoding.');
  }
  const compressed = base64ToUint8Array(content.data);
  if (compressed.byteLength !== content.compressedBytes) {
    throw new Error('File preview compressed payload size mismatch.');
  }
  const bytes = await gzipDecode(compressed);
  if (bytes.byteLength !== content.rawBytes) {
    throw new Error('File preview payload size mismatch.');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function errorCodeToUnavailableReason(
  code: string
): SessionFileOpenResult extends infer TResult
  ? TResult extends { status: 'unavailable'; reason: infer TReason }
    ? TReason
    : never
  : never {
  switch (code) {
    case 'permission_denied':
      return 'permission-denied';
    case 'too_large':
      return 'text-too-large';
    case 'unsupported_binary':
    case 'unsupported_skipped':
    case 'lsp_not_wired':
      return 'unsupported-special';
    case 'file_not_found':
      return 'deleted';
    case 'path_conflict':
      return 'path-collision';
    case 'decode_error':
      return 'unsupported-encoding';
    default:
      return 'transient-io';
  }
}

function currentDiffUnavailableReasonToContentReason(
  reason: Extract<CodeCollabV2OpenCurrentDiffResponse, { status: 'unavailable' }>['reason']
): SessionFileDiffResult extends infer TResult
  ? TResult extends { status: 'unavailable'; reason: infer TReason }
    ? TReason
    : never
  : never {
  switch (reason) {
    case 'base_unavailable':
    case 'not_changed':
    case 'not_a_git_worktree':
    case 'no_commits':
      return 'metadata-only';
    case 'unsupported_binary':
      return 'unsupported-special';
    case 'transient_io':
      return 'transient-io';
  }
  const exhaustive: never = reason;
  throw new Error(`Unsupported current diff unavailable reason: ${String(exhaustive)}`);
}

function turnDiffUnavailableReasonToContentReason(
  reason: Extract<CodeCollabV2OpenTurnDiffResponse, { status: 'unavailable' }>['reason']
): SessionFileDiffResult extends infer TResult
  ? TResult extends { status: 'unavailable'; reason: infer TReason }
    ? TReason
    : never
  : never {
  switch (reason) {
    case 'turn_unavailable':
    case 'not_changed':
      return 'metadata-only';
    case 'transient_io':
      return 'transient-io';
  }
  const exhaustive: never = reason;
  throw new Error(`Unsupported turn diff unavailable reason: ${String(exhaustive)}`);
}

async function currentDiffSnapshotToFileWorkspaceSnapshot(
  snapshot: CodeCollabV2DiffSnapshot
): Promise<SessionFileSnapshot> {
  switch (snapshot.kind) {
    case 'text':
      return {
        kind: 'text',
        text: await decodeTextPayload(snapshot.text),
        eol: snapshot.format?.eol,
      };
    case 'missing':
      return { kind: 'unavailable', reason: 'deleted' };
    case 'binary':
      return { kind: 'binary' };
    case 'too_large':
      return { kind: 'unavailable', reason: 'text-too-large' };
  }
  const exhaustive: never = snapshot;
  throw new Error(`Unsupported Code Collab v2 diff snapshot: ${String(exhaustive)}`);
}

function buildConflictMarkerText(diskText: string, userText: string): string {
  return [
    '<<<<<<< disk',
    trimTrailingLineBreaks(diskText),
    '=======',
    trimTrailingLineBreaks(userText),
    '>>>>>>> local edits',
    '',
  ].join('\n');
}

function trimTrailingLineBreaks(text: string): string {
  return text.replace(/(?:\r\n|\r|\n)+$/u, '');
}

function isCodeCollabV2Error(value: unknown): value is CodeCollabV2Error {
  return (
    typeof value === 'object' && value !== null && 'status' in value && value.status === 'error'
  );
}

async function decodeTextPayload(payload: CodeCollabV2EncodedTextPayload): Promise<string> {
  if (payload.encoding === 'plain') {
    const bytes = new TextEncoder().encode(payload.text);
    if (bytes.byteLength !== payload.rawBytes) {
      throw new Error('Code Collab text payload size mismatch.');
    }
    return payload.text;
  }
  const compressed = base64ToUint8Array(payload.data);
  if (compressed.byteLength !== payload.compressedBytes) {
    throw new Error('Code Collab compressed payload size mismatch.');
  }
  const bytes = await gzipDecode(compressed);
  if (bytes.byteLength !== payload.rawBytes) {
    throw new Error('Code Collab text payload size mismatch.');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function encodeTextPayload(text: string): Promise<CodeCollabV2EncodedTextPayload> {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= CODE_COLLAB_V2_TEXT_LIMITS.plainTextBytes) {
    return { encoding: 'plain', text, rawBytes: bytes.byteLength };
  }
  const compressed = await gzipEncode(bytes);
  if (compressed.byteLength > CODE_COLLAB_V2_TEXT_LIMITS.maxCompressedBytes) {
    throw new SaveTextTransientError('File is too large to save through Code Collab.');
  }
  return {
    encoding: 'gzip-base64',
    data: uint8ArrayToBase64(compressed),
    rawBytes: bytes.byteLength,
    compressedBytes: compressed.byteLength,
  };
}

async function gzipEncode(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([copyToArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gzipDecode(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([copyToArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
