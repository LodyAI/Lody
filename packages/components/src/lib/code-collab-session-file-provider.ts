import { parsePatchFiles } from '@pierre/diffs';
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
  SessionFileChangedFilesPagingState,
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
import type {
  FileWorkspaceDirectoryPagingState,
  FileWorkspaceSearchPagingState,
} from './file-workspace-provider';
import type { SessionFileRootMounts } from './session-file-root-mounts';
import {
  areSameV3Context,
  checkV3MultiRootSessionPaths,
  CODE_COLLAB_V3_MAX_CONCURRENT_RPCS,
  CodeCollabV3ContextClient,
  compareUtf8Bytes,
  fetchV3MultiRootDiffPage,
  queryV3DirPage,
  runWithConcurrency,
  searchV3MultiRootSessionFiles,
  v3DiffEntryToAllChangesEntry,
  v3DiffEntryToChangeEntry,
  type CodeCollabV3Consistency,
  type CodeCollabV3Coverage,
  type CodeCollabV3DiffListEntry,
  type CodeCollabV3DirEntry,
  type CodeCollabV3RootDiffSnapshot,
  type CodeCollabV3RootId,
  type CodeCollabV3SearchHitEntry,
} from './code-collab-v3';
import {
  batchOpenV3DiffFiles,
  createV3PagedFileSource,
  decodeV3Utf8Strict,
  locateV3FileLine,
  openV3DiffFile,
  openV3File,
  previewV3File,
  readV3ConflictDiskText,
  readV3DiffDescriptorBytes,
  resolveV3FileTarget,
  saveV3Text,
  validateV3PatchSegment,
  type V3LocateLineResult,
} from './code-collab-v3-content';
import {
  CodeCollabV3RelativePathSchema,
  type CodeCollabV3DiffFileDetail,
  type CodeCollabV3DiffPatchSegmentDescriptor,
  type CodeCollabV3ErrorCode,
  type CodeCollabV3SaveConflictDiskRef,
  type CodeCollabV3SaveConflictDiskState,
  type CodeCollabV3SaveConflictReason,
  type CodeCollabV3Sha256Digest,
} from '@lody/shared/code-collab-v3';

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
  /**
   * Local Code Collab v3 capability bundle (`v3-context` + `v3-query` + `v3-diff`).
   * Present only after a trusted local handshake succeeds.
   */
  readonly v3?: {
    readonly client: CodeCollabV3ContextClient;
    readonly mounts: SessionFileRootMounts;
  };
};

type V3DirState = {
  readonly dirKey: NormalizedDirKey;
  readonly rootId: CodeCollabV3RootId;
  readonly revision: string;
  readonly nextCursor: string | null;
  readonly coverage: CodeCollabV3Coverage;
  readonly limitedReason?: string;
  readonly consistency: CodeCollabV3Consistency;
  readonly entries: readonly SessionFileProviderEntry[];
  readonly loadingMore: boolean;
  readonly error?: string;
};

type V3DiffScopeState = {
  readonly perRoot: ReadonlyMap<CodeCollabV3RootId, CodeCollabV3RootDiffSnapshot>;
  readonly entries: readonly CodeCollabV3DiffListEntry[];
  readonly base?: string;
  readonly hasMore: boolean;
  readonly isComplete: boolean;
  readonly coverage: CodeCollabV3Coverage;
  readonly limitedReason?: string;
  readonly hasPartialRootFailure: boolean;
  readonly loadingMore: boolean;
  readonly error?: string;
};

type V3SearchState = {
  readonly query: string;
  readonly hits: readonly CodeCollabV3SearchHitEntry[];
  readonly paths: readonly string[];
  readonly cursorsByRoot: Readonly<Record<string, string>>;
  readonly rankedComparable: boolean;
  readonly rankProfile?: string;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly coverage: CodeCollabV3Coverage;
  readonly limitedReason?: string;
  readonly error?: string;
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
  /** Opaque v3 file version bound to `(rootId, path)` when opened via Code Collab v3. */
  readonly v3Version?: string;
  readonly v3RootId?: CodeCollabV3RootId;
  /** Transport plane used when opened via v3 (`local`, `e2ee`, `streams`). */
  readonly v3Plane?: import('@lody/shared').CodeCollabV3Plane;
  /** True if v3 Save was available when this entry was opened or saved (blocks legacy fallback). */
  readonly v3HadSave?: boolean;
  /** True when the server returned or verified `file.digest` for this cached baseline. */
  readonly v3DigestVerified?: boolean;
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
  readonly v3RootId?: CodeCollabV3RootId;
  readonly v3Plane?: import('@lody/shared').CodeCollabV3Plane;
  readonly v3HadSave?: boolean;
  readonly v3DiskVersion?: string;
  readonly v3DiskRef?: CodeCollabV3SaveConflictDiskRef;
  readonly v3DiskState?: CodeCollabV3SaveConflictDiskState;
  readonly v3Reason?: CodeCollabV3SaveConflictReason;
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
  private static nextInstanceId = 0;
  readonly kind = 'code-collab';
  readonly instanceId = `code-collab:${++CodeCollabSessionFileProvider.nextInstanceId}`;
  // The first negotiated blob read needs a signal. If negotiation selects the
  // legacy RPC, the hook retains its valid in-flight result even after abort.
  private blobReadsSupported = true;
  get supportsCancellableDiffReads(): boolean {
    return (
      this.supportsV3Diff ||
      (Boolean(this.runtime?.openDiffManifest && this.runtime?.readDiffBlob) &&
        this.blobReadsSupported)
    );
  }
  readonly supportsHistoricalDiffs: boolean;
  get supportsV3Browse(): boolean {
    return Boolean(this.v3Runtime?.client.hasFeature('browse'));
  }
  get supportsV3DiffList(): boolean {
    return Boolean(this.v3Runtime?.client.hasFeature('diffList'));
  }
  get supportsV3Files(): boolean {
    return Boolean(this.v3Runtime?.client.hasFeature('files'));
  }
  get supportsV3Diff(): boolean {
    return Boolean(this.v3Runtime?.client.hasFeature('diff'));
  }
  get supportsV3Save(): boolean {
    const client = this.v3Runtime?.client;
    return Boolean(
      client?.hasFeature('save') &&
      (client.getPlane() === 'local' || this.role === 'write' || this.role === 'host')
    );
  }
  get supportsOnDemandQueries(): boolean {
    return this.supportsV3Browse || this.runtime?.onDemandQueries !== undefined;
  }
  private readonly initialRuntime?: CodeCollabSessionFileProviderRuntime;
  private get runtime(): CodeCollabSessionFileProviderRuntime | undefined {
    // An old tab may still hold this provider after the login or target changed.
    // Detaching its Streams context must not enable the legacy RPC methods.
    if (this.initialRuntime?.v3?.client.getPlane() === 'streams' && !this.v3Runtime)
      return undefined;
    return this.initialRuntime;
  }
  private v3Runtime?: CodeCollabSessionFileProviderRuntime['v3'];
  private readonly v3DiffDetailCache = new Map<
    string,
    {
      readonly comparisonId: string;
      readonly contextEpoch: number;
      readonly detail: CodeCollabV3DiffFileDetail;
      readonly inlinePatchText?: string;
      readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
    }
  >();
  private readonly v3DiffDetailInflights = new Map<
    string,
    Promise<{
      readonly comparisonId: string;
      readonly contextEpoch: number;
      readonly detail: CodeCollabV3DiffFileDetail;
      readonly inlinePatchText?: string;
      readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
    } | null>
  >();
  /**
   * Paths whose last v3 save returned `unknown` or `content_matches`: never auto-retry
   * or downgrade to legacy `save-text` until the user explicitly reloads/reopens the file.
   */
  private readonly v3UnknownSavePaths = new Set<string>();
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
  private readonly v2DirPages = new Map<
    NormalizedDirKey,
    {
      cursor?: string;
      truncated: boolean;
      loading: boolean;
      error?: string;
    }
  >();
  private readonly v3DirStates = new Map<NormalizedDirKey, V3DirState>();
  private readonly v3DirInflights = new Map<NormalizedDirKey, Promise<void>>();
  private readonly v3CurrentDiffStates = new Map<CodeCollabAllChangesScope, V3DiffScopeState>();
  private readonly v3DiffInflights = new Map<
    CodeCollabAllChangesScope,
    {
      promise: Promise<SessionFileAllChangesDiffResult>;
      mode: 'initial' | 'revalidate' | 'load_more';
      signal?: AbortSignal;
    }
  >();
  private v3SearchState: V3SearchState | null = null;
  private v3SearchRequest = 0;
  private v3BranchSignature: string | undefined;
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
    this.initialRuntime = options.runtime;
    this.v3Runtime = options.runtime?.v3;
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

  updateV3Runtime(nextV3Runtime: CodeCollabSessionFileProviderRuntime['v3'] | undefined): void {
    const prevCtx = this.v3Runtime?.client.getContext() ?? null;
    const nextCtx = nextV3Runtime?.client.getContext() ?? null;
    const sameClient = this.v3Runtime?.client === nextV3Runtime?.client;
    const sameMounts = this.v3Runtime?.mounts === nextV3Runtime?.mounts;
    const sameContext = areSameV3Context(prevCtx, nextCtx);
    if (sameClient && sameMounts && sameContext) return;
    this.v3Runtime = nextV3Runtime;
    if (!sameContext || !sameClient || !sameMounts) {
      this.resetV3Caches();
    }
  }

  resetV3Caches(options?: { readonly clearOpenContent?: boolean }): void {
    const hadDirs = this.v3DirStates.size > 0 || this.v2DirPages.size > 0;
    for (const dirKey of this.v2DirPages.keys()) this.onDemandDirEntries.delete(dirKey);
    this.v2DirPages.clear();
    const hadDiffs = this.v3CurrentDiffStates.size > 0 || this.v3BranchSignature !== undefined;
    for (const dirKey of this.v3DirStates.keys()) {
      this.onDemandDirEntries.delete(dirKey);
    }
    this.v3DirStates.clear();
    this.v3DirInflights.clear();
    this.v3CurrentDiffStates.clear();
    this.v3DiffInflights.clear();
    this.v3DiffDetailCache.clear();
    this.v3DiffDetailInflights.clear();
    this.v3SearchState = null;
    this.v3BranchSignature = undefined;
    if (options?.clearOpenContent) {
      this.openCache.clear();
      this.conflictCache.clear();
      this.v3UnknownSavePaths.clear();
    }
    if (hadDiffs) this.branchChangeFiles = undefined;
    if (hadDirs) {
      this.rebuildEffectiveFiles();
      for (const subscriber of this.fileSubscribers) {
        subscriber(this.effectiveFiles);
      }
    }
    if (hadDiffs) {
      for (const listener of this.changedFileSubscribers) {
        listener();
      }
    }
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
        this.v2DirPages.delete(dirKey);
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

  getCachedFiles(): readonly SessionFileProviderEntry[] | null {
    if (
      this.effectiveFiles.length === 0 &&
      this.supportsOnDemandQueries &&
      this.v3DirStates.size === 0 &&
      this.onDemandDirEntries.size === 0
    ) {
      return null;
    }
    return this.effectiveFiles;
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
    if (this.supportsV3Browse && this.v3Runtime) {
      const startV3Runtime = this.v3Runtime;
      const request = ++this.v3SearchRequest;
      this.v3SearchState = null;
      const response = await searchV3MultiRootSessionFiles({
        client: startV3Runtime.client,
        sessionId: this.runtime!.sessionId,
        query,
        mounts: startV3Runtime.mounts,
      });
      if (this.v3Runtime !== startV3Runtime || !this.supportsV3Browse) return [];
      if (!response) {
        throw new Error('Code Collab file search request timed out.');
      }
      if (response.status === 'error') {
        throw new Error(response.code);
      }
      if (request === this.v3SearchRequest) {
        this.v3SearchState = {
          query,
          hits: response.entries,
          paths: response.paths,
          cursorsByRoot: response.cursorsByRoot,
          rankedComparable: response.rankedComparable,
          ...(response.rankProfile === undefined ? {} : { rankProfile: response.rankProfile }),
          hasMore: response.hasMore,
          loadingMore: false,
          coverage: response.coverage,
          ...(response.limitedReason === undefined
            ? {}
            : { limitedReason: response.limitedReason }),
        };
      }
      return response.paths.map(
        (filePath) => this.filesByPath.get(filePath) ?? textEntry(filePath, this.sourceState)
      );
    }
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

  async loadMoreSearchFiles(
    query: string,
    reopenedAfterMismatch = false
  ): Promise<readonly SessionFileProviderEntry[]> {
    if (!this.supportsV3Browse || !this.v3Runtime) {
      return await this.searchFiles(query);
    }
    const prev = this.v3SearchState;
    if (!prev || prev.query !== query) {
      return await this.searchFiles(query);
    }
    if (!prev.hasMore || Object.keys(prev.cursorsByRoot).length === 0) {
      return prev.paths.map(
        (filePath) => this.filesByPath.get(filePath) ?? textEntry(filePath, this.sourceState)
      );
    }

    const startV3Runtime = this.v3Runtime;
    const startEpoch = startV3Runtime.client.getContextEpoch();
    const request = ++this.v3SearchRequest;
    this.v3SearchState = { ...prev, loadingMore: true, error: undefined };
    const response = await searchV3MultiRootSessionFiles({
      client: startV3Runtime.client,
      sessionId: this.runtime!.sessionId,
      query,
      mounts: startV3Runtime.mounts,
      cursors: prev.cursorsByRoot,
    });

    if (request !== this.v3SearchRequest || this.v3Runtime !== startV3Runtime) return [];
    const contextChanged = startEpoch !== startV3Runtime.client.getContextEpoch();
    if (
      (response?.status === 'error' && response.code === 'context_mismatch') ||
      (contextChanged && !reopenedAfterMismatch)
    ) {
      this.resetV3Caches();
      if (!reopenedAfterMismatch && this.supportsV3Browse && this.v3Runtime) {
        return await this.searchFiles(query);
      }
    }

    if (this.v3Runtime !== startV3Runtime || !this.supportsV3Browse) {
      return [];
    }
    if (!response) {
      this.v3SearchState = {
        ...prev,
        loadingMore: false,
        error: 'Code Collab file search request timed out.',
      };
      throw new Error('Code Collab file search request timed out.');
    }
    if (response.status === 'error') {
      if (response.code === 'stale') return await this.searchFiles(query);
      if (response.code === 'permission_denied') {
        this.v3SearchState = null;
        throw new Error(response.code);
      }
      this.v3SearchState = { ...prev, loadingMore: false, error: response.code };
      throw new Error(response.code);
    }

    const comparableRanked =
      prev.rankedComparable &&
      response.rankedComparable &&
      prev.rankProfile !== undefined &&
      prev.rankProfile === response.rankProfile;
    const hitByDisplay = new Map<string, CodeCollabV3SearchHitEntry>();
    for (const hit of prev.hits) hitByDisplay.set(hit.displayPath, hit);
    for (const hit of response.entries) {
      if (!hitByDisplay.has(hit.displayPath)) hitByDisplay.set(hit.displayPath, hit);
    }
    const mergedHits = [...hitByDisplay.values()];
    if (comparableRanked) {
      mergedHits.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        const rootDiff = compareUtf8Bytes(left.rootId, right.rootId);
        if (rootDiff !== 0) return rootDiff;
        return compareUtf8Bytes(left.relativePath, right.relativePath);
      });
    }
    const mergedPaths = mergedHits.map((hit) => hit.displayPath);
    const coverage: CodeCollabV3Coverage =
      prev.coverage === 'limited' || response.coverage === 'limited'
        ? 'limited'
        : response.hasMore
          ? 'partial'
          : 'complete';

    this.v3SearchState = {
      query,
      hits: mergedHits,
      paths: mergedPaths,
      cursorsByRoot: response.cursorsByRoot,
      rankedComparable: comparableRanked,
      ...(comparableRanked && prev.rankProfile !== undefined
        ? { rankProfile: prev.rankProfile }
        : {}),
      hasMore: response.hasMore,
      loadingMore: false,
      coverage,
      ...((response.limitedReason ?? prev.limitedReason)
        ? { limitedReason: response.limitedReason ?? prev.limitedReason }
        : {}),
    };
    return mergedPaths.map(
      (filePath) => this.filesByPath.get(filePath) ?? textEntry(filePath, this.sourceState)
    );
  }

  getSearchPagingState(query: string): FileWorkspaceSearchPagingState | null {
    if (!this.supportsV3Browse) return null;
    const state = this.v3SearchState;
    if (!state || state.query !== query) return null;
    return {
      query: state.query,
      hasMore: state.hasMore,
      loadingMore: state.loadingMore,
      coverage: state.coverage,
      ...(state.limitedReason === undefined ? {} : { limitedReason: state.limitedReason }),
      ...(state.error === undefined ? {} : { error: state.error }),
    };
  }

  async checkPaths(paths: readonly string[]): Promise<{
    readonly existing: readonly string[];
    readonly directories?: readonly string[];
  } | null> {
    if (paths.length === 0) return { existing: [] };
    if (this.supportsV3Browse && this.v3Runtime) {
      const result = await checkV3MultiRootSessionPaths({
        client: this.v3Runtime.client,
        sessionId: this.runtime!.sessionId,
        paths,
        mounts: this.v3Runtime.mounts,
      });
      if (!result.anyOk) return null;
      return {
        existing: result.existing,
        ...(result.directories.length > 0 ? { directories: result.directories } : {}),
      };
    }
    if (!this.runtime?.onDemandQueries) return null;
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
    const resolvedPath = this.resolvePath(path);
    if (this.canUseV3FileRead(resolvedPath) && this.v3Runtime && this.runtime) {
      const startV3 = this.v3Runtime;
      const startEpoch = startV3.client.getContextEpoch();
      const result = await openV3File({
        client: startV3.client,
        sessionId: this.runtime.sessionId,
        filePath: resolvedPath,
        mounts: startV3.mounts,
        requireDigest: false,
        maxBytes: FILE_DOWNLOAD_MAX_BYTES,
        signal,
      });
      signal?.throwIfAborted();
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('files')
      ) {
        return null;
      }
      if (result?.status === 'ok') return result.bytes;
      if (result?.status === 'error' && result.code === 'permission_denied') {
        this.resetV3Caches({ clearOpenContent: true });
      }
      return null;
    }
    const read = this.runtime?.readFileChunk;
    if (!read) return null;
    const result = await collectFileDownload((range) => read(resolvedPath, range), { signal });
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
    if (this.canUseV3FileRead(path)) {
      return await this.openV3SessionFile(
        path,
        indexed,
        cached,
        options?.previewSignal,
        options?.fullEdit === true
      );
    }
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
    if (this.supportsV3Browse && this.v3Runtime) {
      await this.loadV3DirectoryPage(dirPath, { mode: 'initial' });
      return;
    }
    if (this.runtime.onDemandQueries) {
      return this.loadV2DirectoryPage(dirPath, false);
    }
    const response = await this.runtime.initDirectory(dirPath);
    if (!response) {
      throw new Error('Code Collab directory request timed out.');
    }
    if (isCodeCollabV2Error(response)) {
      throw new Error(response.message ?? response.code);
    }
  }

  private async loadV2DirectoryPage(
    dirPath: string,
    append: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    const queries = this.runtime?.onDemandQueries;
    if (!queries || signal?.aborted || this.supportsV3Browse) return;
    const key = normalizeDirectoryKey(dirPath);
    const previous = this.v2DirPages.get(key);
    const cursor = append ? previous?.cursor : undefined;
    if (previous?.loading || (append && !cursor)) return;
    const pending = {
      truncated: previous?.truncated ?? false,
      cursor: previous?.cursor,
      loading: true,
    };
    this.v2DirPages.set(key, pending);
    const current = () =>
      this.v2DirPages.get(key) === pending && !this.supportsV3Browse && !signal?.aborted;
    try {
      const result = await queries.listDir(dirPath || '.', {
        limit: 128,
        ...(cursor ? { cursor } : {}),
      });
      if (!current()) return;
      if (!result) throw new Error('Code Collab directory request timed out.');
      if (isCodeCollabV2Error(result)) throw new Error(result.message ?? result.code);
      if (cursor && result.nextCursor === cursor)
        throw new Error('Directory cursor did not advance.');
      const entries = new Map<string, SessionFileProviderEntry>();
      const old = this.onDemandDirEntries.get(key) ?? [];
      if (append) for (const item of old) entries.set(item.path, item);
      for (const entry of result.entries) {
        const item = listDirEntryToSessionFileEntry(key, entry, this.sourceState);
        entries.set(item.path, item);
      }
      const next = [...entries.values()];
      if (!append) this.pruneDeletedOnDemandEntries(old, next);
      this.onDemandDirEntries.set(key, next);
      this.v2DirPages.set(key, {
        cursor: result.nextCursor,
        truncated: result.truncated,
        loading: false,
      });
      this.rebuildEffectiveFiles();
    } catch (error) {
      if (!current()) return;
      if (!append || !previous) throw error;
      this.v2DirPages.set(key, {
        ...previous,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (this.v2DirPages.get(key) === pending) {
        if (previous) this.v2DirPages.set(key, previous);
        else this.v2DirPages.delete(key);
      } else if (this.v2DirPages.has(key) && !this.supportsV3Browse) {
        for (const subscriber of this.fileSubscribers) subscriber(this.effectiveFiles);
      }
    }
  }

  async loadMoreDirectory(directoryId: string): Promise<void> {
    const dirPath = this.resolvePath(directoryId);
    if (!this.supportsV3Browse) return this.loadV2DirectoryPage(dirPath, true);
    await this.loadV3DirectoryPage(dirPath, { mode: 'load_more' });
  }

  getDirectoryPagingState(directoryId: string): FileWorkspaceDirectoryPagingState | null {
    const dirKey = normalizeDirectoryKey(this.resolvePath(directoryId));
    if (!this.supportsV3Browse) {
      const page = this.v2DirPages.get(dirKey);
      return page
        ? {
            hasMore: !!page.cursor,
            loadingMore: page.loading,
            coverage: page.cursor ? 'partial' : page.truncated ? 'limited' : 'complete',
            ...(page.error ? { error: page.error } : {}),
          }
        : null;
    }
    const state = this.v3DirStates.get(dirKey);
    if (!state) return null;
    return {
      hasMore: state.nextCursor !== null,
      loadingMore: state.loadingMore,
      coverage: state.coverage,
      ...(state.limitedReason === undefined ? {} : { limitedReason: state.limitedReason }),
      ...(state.error === undefined ? {} : { error: state.error }),
    };
  }

  async refreshVisibleDirectories(
    expandedDirectoryIds: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) return;
    const useV3 = this.supportsV3Browse;
    const pages = useV3 ? this.v3DirStates : this.v2DirPages;
    const keysToRefresh = new Set<string>();
    if (pages.has(normalizeDirectoryKey(''))) {
      keysToRefresh.add('');
    }
    for (const dirId of expandedDirectoryIds) {
      const dirKey = normalizeDirectoryKey(this.resolvePath(dirId));
      if (pages.has(dirKey)) {
        keysToRefresh.add(dirKey);
      }
    }
    if (keysToRefresh.size === 0) return;
    await runWithConcurrency(
      [...keysToRefresh],
      CODE_COLLAB_V3_MAX_CONCURRENT_RPCS,
      async (dirPath) => {
        if (useV3) await this.loadV3DirectoryPage(dirPath, { mode: 'revalidate', signal });
        else if (pages.has(normalizeDirectoryKey(dirPath)))
          await this.loadV2DirectoryPage(dirPath, false, signal);
      },
      signal
    );
  }

  private async loadV3DirectoryPage(
    dirPath: string,
    options: {
      readonly mode: 'initial' | 'revalidate' | 'load_more';
      readonly signal?: AbortSignal;
      readonly reopenedAfterMismatch?: boolean;
    }
  ): Promise<void> {
    if (!this.runtime || !this.v3Runtime) return;
    const startV3Runtime = this.v3Runtime;
    const startCtx = startV3Runtime.client.getContext();
    const startEpoch = startV3Runtime.client.getContextEpoch();
    if (!startCtx || !startV3Runtime.client.hasFeature('browse')) return;
    const dirKey = normalizeDirectoryKey(dirPath);
    const existingInflight = this.v3DirInflights.get(dirKey);
    if (existingInflight) {
      await existingInflight;
      if (options.mode === 'initial' || options.mode === 'revalidate') return;
    }

    const run = async () => {
      const prev = this.v3DirStates.get(dirKey);
      if (options.mode === 'load_more' && (!prev || prev.nextCursor === null)) return;
      if (options.mode === 'load_more' && prev) {
        this.v3DirStates.set(dirKey, { ...prev, loadingMore: true, error: undefined });
        for (const subscriber of this.fileSubscribers) {
          subscriber(this.effectiveFiles);
        }
      }

      const cursor = options.mode === 'load_more' ? (prev?.nextCursor ?? undefined) : undefined;
      const ifRevision =
        options.mode === 'revalidate' && prev && cursor === undefined ? prev.revision : undefined;

      const response = await queryV3DirPage({
        client: startV3Runtime.client,
        sessionId: this.runtime!.sessionId,
        dirPath: dirKey,
        mounts: startV3Runtime.mounts,
        ...(cursor === undefined ? {} : { cursor }),
        ...(ifRevision === undefined ? {} : { ifRevision }),
        signal: options.signal,
      });

      if (this.v3Runtime !== startV3Runtime) {
        return;
      }
      const contextSwitched =
        startEpoch !== startV3Runtime.client.getContextEpoch() ||
        (response?.status === 'error' && response.code === 'context_mismatch');
      if (contextSwitched && options.mode !== 'initial' && !options.reopenedAfterMismatch) {
        // Never keep old-instance pages or cursors across host restart; reset and reopen page 1.
        this.resetV3Caches();
        this.v3DirInflights.delete(dirKey);
        if (this.supportsV3Browse && this.v3Runtime === startV3Runtime) {
          await this.loadV3DirectoryPage(dirPath, {
            mode: 'initial',
            signal: options.signal,
            reopenedAfterMismatch: true,
          });
        }
        return;
      }
      if (!this.supportsV3Browse) {
        return;
      }

      if (options.signal?.aborted) {
        if (options.mode === 'load_more' && prev) {
          this.v3DirStates.set(dirKey, { ...prev, loadingMore: false });
          for (const subscriber of this.fileSubscribers) {
            subscriber(this.effectiveFiles);
          }
        }
        return;
      }

      if (!response) {
        const message = 'Code Collab directory request timed out.';
        if (options.mode === 'load_more' && prev) {
          this.v3DirStates.set(dirKey, { ...prev, loadingMore: false, error: message });
          for (const subscriber of this.fileSubscribers) {
            subscriber(this.effectiveFiles);
          }
          return;
        }
        if (options.mode === 'initial') throw new Error(message);
        return;
      }

      if (response.status === 'unchanged') {
        if (prev) {
          this.v3DirStates.set(dirKey, {
            ...prev,
            revision: response.revision,
            loadingMore: false,
            error: undefined,
          });
        }
        return;
      }

      if (response.status === 'error') {
        if (response.code === 'permission_denied') {
          this.resetV3Caches();
          throw new Error(response.code);
        }
        if (response.code === 'stale' && options.mode !== 'initial') {
          this.v3DirInflights.delete(dirKey);
          await this.loadV3DirectoryPage(dirPath, { mode: 'initial', signal: options.signal });
          return;
        }
        const message = response.code;
        if (options.mode === 'load_more' && prev) {
          this.v3DirStates.set(dirKey, { ...prev, loadingMore: false, error: message });
          for (const subscriber of this.fileSubscribers) {
            subscriber(this.effectiveFiles);
          }
          return;
        }
        if (options.mode === 'initial') throw new Error(message);
        return;
      }

      const mapped = response.entries.map((entry: CodeCollabV3DirEntry) =>
        listDirEntryToSessionFileEntry(dirKey, entry, this.sourceState)
      );
      let nextEntries: readonly SessionFileProviderEntry[];
      if (options.mode === 'load_more' && prev) {
        const byPath = new Map<string, SessionFileProviderEntry>();
        for (const item of prev.entries) byPath.set(item.path, item);
        for (const item of mapped) {
          if (!byPath.has(item.path)) byPath.set(item.path, item);
        }
        nextEntries = [...byPath.values()];
      } else {
        nextEntries = mapped;
      }

      this.v3DirStates.set(dirKey, {
        dirKey,
        rootId: response.rootId,
        revision: response.revision,
        nextCursor: response.nextCursor,
        coverage: response.coverage,
        ...(response.limitedReason === undefined ? {} : { limitedReason: response.limitedReason }),
        consistency: response.consistency,
        entries: nextEntries,
        loadingMore: false,
      });
      this.onDemandDirEntries.set(dirKey, nextEntries);
      this.rebuildEffectiveFiles();
      for (const subscriber of this.fileSubscribers) {
        subscriber(this.effectiveFiles);
      }
    };

    const promise = run().finally(() => {
      if (this.v3DirInflights.get(dirKey) === promise) {
        this.v3DirInflights.delete(dirKey);
      }
    });
    this.v3DirInflights.set(dirKey, promise);
    await promise;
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

    if (this.canUseV3FileRead(path)) {
      return await this.checkV3TextChanged(path, cached);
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
    if (this.v3UnknownSavePaths.has(path)) {
      throw new SaveTextTransientError(
        'Save outcome is unknown after reconnect. Refresh the file to verify disk state before saving again.'
      );
    }
    if (!cached) {
      return unavailable(entry, 'metadata-only', 'Open the file before saving it.');
    }
    if (cached.v3Version !== undefined || cached.v3Plane !== undefined) {
      if (cached.v3Plane && this.v3Runtime && cached.v3Plane !== this.v3Runtime.client.getPlane()) {
        return unavailable(entry, 'transient-io', 'Code Collab context changed.');
      }
      if (this.supportsV3Save && this.v3Runtime && cached.v3Version !== undefined) {
        return await this.saveV3SessionText(path, entry, cached, text);
      }
      const startV3 = this.v3Runtime;
      if (
        !startV3 ||
        this.supportsV3Save ||
        cached.v3HadSave === true ||
        cached.v3Plane !== 'e2ee' ||
        startV3.client.getPlane() !== 'e2ee' ||
        !this.supportsV3Files
      ) {
        return unavailable(entry, 'metadata-only', 'Code Collab v3 save is unavailable.');
      }
      if (!/^sha256:[0-9a-f]{64}$/u.test(cached.digest)) {
        return unavailable(entry, 'transient-io', 'Missing verified SHA-256 base digest.');
      }
      const startEpoch = startV3.client.getContextEpoch();
      const target = resolveV3FileTarget(path, startV3.mounts);
      const startRootId = target.rootId;
      if (cached.v3RootId !== undefined && cached.v3RootId !== startRootId) {
        return unavailable(entry, 'transient-io', 'Code Collab root changed.');
      }
      const isE2eeLegacyWriteValid = (): boolean =>
        this.v3Runtime === startV3 &&
        startV3.client.getPlane() === 'e2ee' &&
        startV3.client.getContextEpoch() === startEpoch &&
        startV3.client.hasFeature('files') &&
        !this.supportsV3Save &&
        resolveV3FileTarget(path, startV3.mounts).rootId === startRootId;

      if (cached.v3DigestVerified === false) {
        const verifyRes = await startV3.client.runQuery('files', (ctx) => ({
          sessionId: this.runtime!.sessionId,
          rootId: startRootId,
          hostInstance: ctx.hostInstance,
          capabilityGeneration: ctx.capabilityGeneration,
          kind: 'file',
          path: target.path,
          knownDigest: cached.digest as CodeCollabV3Sha256Digest,
          requireDigest: true,
        }));
        if (!isE2eeLegacyWriteValid()) {
          return unavailable(entry, 'transient-io', 'Code Collab context changed.');
        }
        if (!verifyRes) {
          throw new SaveTextTransientError('Unable to verify file digest before saving.');
        }
        if (verifyRes.status === 'error') {
          if (verifyRes.code === 'permission_denied') {
            this.resetV3Caches({ clearOpenContent: true });
            return unavailable(entry, 'permission-denied', verifyRes.code);
          }
          return unavailable(
            entry,
            this.v3ErrorCodeToContentReason(verifyRes.code),
            verifyRes.code
          );
        }
        if ('file' in verifyRes && verifyRes.file.digest !== cached.digest) {
          const conflictId = crypto.randomUUID();
          this.conflictCache.set(conflictId, {
            path,
            userText: text,
            ...(verifyRes.file.digest === undefined ? {} : { diskDigest: verifyRes.file.digest }),
            ...(cached.format === undefined ? {} : { format: cached.format }),
            v3RootId: startRootId,
            v3Plane: 'e2ee',
            v3HadSave: false,
            v3DiskRef: {
              handle: verifyRes.file.handle,
              version: verifyRes.file.version,
              rawBytes: verifyRes.file.rawBytes,
              kind: verifyRes.file.kind,
              ...(verifyRes.file.format === undefined ? {} : { format: verifyRes.file.format }),
              ...(verifyRes.file.digest === undefined ? {} : { digest: verifyRes.file.digest }),
              blockBytes: verifyRes.file.blockBytes,
            },
            v3DiskVersion: verifyRes.file.version,
            v3DiskState: 'readable_text',
            v3Reason: 'digest_mismatch',
          });
          throw new SaveTextConflictError('digest_mismatch', conflictId);
        }
      }

      if (!isE2eeLegacyWriteValid()) {
        return unavailable(entry, 'transient-io', 'Code Collab context changed.');
      }
      const payload = await encodeTextPayload(text);
      if (!isE2eeLegacyWriteValid()) {
        return unavailable(entry, 'transient-io', 'Code Collab context changed.');
      }
      const response = await this.runtime.saveText(path, cached.digest, payload, cached.format);
      if (!isE2eeLegacyWriteValid()) {
        return unavailable(entry, 'transient-io', 'Code Collab context changed.');
      }
      if (!response) {
        throw new SaveTextTransientError('Code Collab save timed out.');
      }
      if (isCodeCollabV2Error(response)) {
        if (response.retryable) {
          throw new SaveTextTransientError(response.message ?? response.code);
        }
        if (response.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
        }
        return codeCollabErrorToOpenResult(entry, response);
      }
      if (response.status === 'conflict') {
        const diskText = response.diskText ? await decodeTextPayload(response.diskText) : undefined;
        if (!isE2eeLegacyWriteValid()) {
          return unavailable(entry, 'transient-io', 'Code Collab context changed.');
        }
        const conflictId = crypto.randomUUID();
        this.conflictCache.set(conflictId, {
          path,
          userText: text,
          diskDigest: response.diskDigest,
          diskText,
          format: cached.format,
          v3RootId: startRootId,
          v3Plane: 'e2ee',
          v3HadSave: false,
        });
        throw new SaveTextConflictError(response.reason, conflictId);
      }
      // Clear stale v3Version after legacy save so a future v3-save can never send a pre-save version.
      const savedEntry: CodeCollabSessionOpenTextCacheEntry = {
        digest: response.digest,
        text,
        rawBytes: payload.rawBytes,
        format: cached.format,
        v3Plane: 'e2ee',
        v3HadSave: false,
        v3RootId: startRootId,
        v3DigestVerified: true,
        ...(cached.cacheKeys === undefined ? {} : { cacheKeys: cached.cacheKeys }),
      };
      for (const key of cached.cacheKeys ?? [path]) {
        this.openCache.set(key, savedEntry);
      }
      this.emitText(path, text);
      this.notifyV3AfterSave();
      return {
        status: 'ready',
        entry,
        snapshot: { kind: 'text', text, eol: cached.format?.eol },
      };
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
    this.notifyV3AfterSave();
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
    if (conflict.v3RootId) {
      const current = this.v3Runtime;
      if (
        !current ||
        !this.supportsV3Files ||
        current.client.getPlane() !== conflict.v3Plane ||
        resolveV3FileTarget(conflict.path, current.mounts).rootId !== conflict.v3RootId
      ) {
        throw new Error('Code Collab context changed.');
      }
      await this.resolveV3SaveConflict(params.conflictId, conflict, params.resolution);
      return;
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
    this.notifyV3AfterSave();
  }

  private v3ErrorCodeToContentReason(
    code: CodeCollabV3ErrorCode | 'decode_error'
  ): import('@lody/shared').CodeCollabContentUnavailableReason {
    switch (code) {
      case 'permission_denied':
        return 'permission-denied';
      case 'not_found':
      case 'file_not_found':
        return 'deleted';
      case 'too_large':
      case 'quota_exceeded':
        return 'text-too-large';
      case 'binary_file':
      case 'unsupported_binary':
      case 'invalid_utf8':
      case 'invalid_encoding':
      case 'unsupported_encoding':
        return 'unsupported-encoding';
      case 'turn_unavailable':
        return 'metadata-only';
      default:
        return 'transient-io';
    }
  }

  private hasPendingConflictForPath(path: string): boolean {
    for (const conflict of this.conflictCache.values()) {
      if (conflict.path === path) return true;
    }
    return false;
  }

  private async openV3SessionFile(
    path: string,
    indexed: SessionFileProviderEntry,
    cached: CodeCollabSessionOpenTextCacheEntry | undefined,
    signal?: AbortSignal,
    fullEdit = false
  ): Promise<SessionFileOpenResult> {
    const startV3 = this.v3Runtime;
    const runtime = this.runtime;
    if (!startV3 || !runtime) {
      return unavailable(
        indexed,
        'metadata-only',
        this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE
      );
    }
    const startEpoch = startV3.client.getContextEpoch();
    const knownDigest =
      cached?.digest && /^sha256:[0-9a-f]{64}$/u.test(cached.digest)
        ? (cached.digest as CodeCollabV3Sha256Digest)
        : undefined;

    if (!fullEdit) {
      const preview = await previewV3File({
        client: startV3.client,
        sessionId: runtime.sessionId,
        filePath: path,
        mounts: startV3.mounts,
        ...(knownDigest === undefined ? {} : { knownDigest }),
        signal,
      });
      signal?.throwIfAborted();
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('files')
      ) {
        return unavailable(indexed, 'transient-io', 'Code Collab context changed.');
      }
      if (!preview) {
        return unavailable(indexed, 'transient-io', 'Code Collab v3 file request timed out.');
      }
      const evictAliases = () => {
        for (const alias of this.openCache.get(path)?.cacheKeys ?? [path]) {
          this.openCache.delete(alias);
        }
      };

      if (preview.status === 'error') {
        if (preview.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
        }
        const budget = binaryPreviewBudget(path);
        if (preview.code === 'too_large' && signal && budget !== undefined) {
          const fullBinary = await openV3File({
            client: startV3.client,
            sessionId: runtime.sessionId,
            filePath: path,
            mounts: startV3.mounts,
            requireDigest: false,
            maxBytes: budget,
            signal,
          });
          signal.throwIfAborted();
          if (
            this.v3Runtime !== startV3 ||
            startV3.client.getContextEpoch() !== startEpoch ||
            !startV3.client.hasFeature('files')
          ) {
            return unavailable(indexed, 'transient-io', 'Code Collab context changed.');
          }
          if (fullBinary?.status === 'ok' && fullBinary.file.kind === 'binary') {
            evictAliases();
            return {
              status: 'ready',
              entry: {
                ...indexed,
                path,
                fileId: path,
                kind: 'binary',
                sizeBytes: fullBinary.file.rawBytes,
                readonly: true,
              },
              snapshot: { kind: 'binary', bytes: fullBinary.bytes },
            };
          }
          if (fullBinary?.status === 'error') {
            if (fullBinary.code === 'permission_denied') {
              this.resetV3Caches({ clearOpenContent: true });
            }
            if (fullBinary.code === 'too_large') {
              return unavailable(indexed, 'blob-too-large', 'Binary preview exceeds budget.');
            }
            return unavailable(
              indexed,
              this.v3ErrorCodeToContentReason(fullBinary.code),
              fullBinary.code
            );
          }
          return unavailable(indexed, 'transient-io', 'Code Collab v3 file request timed out.');
        }
        return unavailable(
          indexed,
          preview.code === 'too_large' && budget !== undefined
            ? 'blob-too-large'
            : this.v3ErrorCodeToContentReason(preview.code),
          preview.code
        );
      }
      if (preview.status === 'unchanged') {
        // Never adopt a new baseline for a dirty/conflicted or unknown-save draft.
        if (cached && !this.hasPendingConflictForPath(path) && !this.v3UnknownSavePaths.has(path)) {
          const updated: CodeCollabSessionOpenTextCacheEntry = {
            ...cached,
            v3Version: preview.version,
          };
          for (const key of cached.cacheKeys ?? [path]) {
            this.openCache.set(key, updated);
          }
        }
        return {
          status: 'ready',
          entry: indexed,
          snapshot: {
            kind: 'text',
            text: cached?.text ?? '',
            eol: cached?.format?.eol,
          },
        };
      }
      if (preview.status === 'paged') {
        // A truncated/paged preview must never be saved as full text.
        evictAliases();
        if (preview.file.kind === 'binary') {
          const budget = binaryPreviewBudget(path);
          if (budget !== undefined && preview.file.rawBytes <= budget) {
            const fullBinary = await openV3File({
              client: startV3.client,
              sessionId: runtime.sessionId,
              filePath: path,
              mounts: startV3.mounts,
              requireDigest: false,
              maxBytes: budget,
              signal,
            });
            signal?.throwIfAborted();
            if (
              this.v3Runtime !== startV3 ||
              startV3.client.getContextEpoch() !== startEpoch ||
              !startV3.client.hasFeature('files')
            ) {
              return unavailable(indexed, 'transient-io', 'Code Collab context changed.');
            }
            if (fullBinary?.status === 'ok' && fullBinary.file.kind === 'binary') {
              return {
                status: 'ready',
                entry: {
                  ...indexed,
                  path,
                  fileId: path,
                  kind: 'binary',
                  sizeBytes: fullBinary.file.rawBytes,
                  readonly: true,
                },
                snapshot: { kind: 'binary', bytes: fullBinary.bytes },
              };
            }
            if (fullBinary?.status === 'error' && fullBinary.code === 'permission_denied') {
              this.resetV3Caches({ clearOpenContent: true });
              return unavailable(indexed, 'permission-denied', fullBinary.code);
            }
          }
          return unavailable(indexed, 'blob-too-large', 'Binary preview exceeds budget.');
        }
        const source = createV3PagedFileSource({
          client: startV3.client,
          sessionId: runtime.sessionId,
          rootId: preview.rootId,
          filePath: path,
          mounts: startV3.mounts,
          file: preview.file,
          initialBytes: preview.initialBytes,
          contextEpoch: preview.contextEpoch,
        });
        return {
          status: 'ready',
          entry: {
            ...indexed,
            path,
            fileId: path,
            kind: 'text',
            sizeBytes: preview.file.rawBytes,
            readonly: true,
          },
          snapshot: { kind: 'paged-text', source },
        };
      }

      // preview.status === 'complete'
      if (preview.file.kind === 'binary') {
        this.openCache.delete(path);
        return {
          status: 'ready',
          entry: {
            ...indexed,
            path,
            fileId: path,
            kind: 'binary',
            sizeBytes: preview.file.rawBytes,
            readonly: true,
          },
          snapshot: { kind: 'binary', bytes: preview.bytes },
        };
      }

      const text = preview.text ?? '';
      const format = preview.file.format;
      const digest = (preview.file.digest ?? preview.computedDigest) as CodeCollabV2FileDigest;
      this.v3UnknownSavePaths.delete(path);
      this.openCache.set(path, {
        digest,
        text,
        rawBytes: preview.file.rawBytes,
        ...(format === undefined ? {} : { format }),
        v3Version: preview.file.version,
        v3RootId: preview.rootId,
        v3Plane: startV3.client.getPlane(),
        v3HadSave: this.supportsV3Save,
        v3DigestVerified: preview.digestVerified,
      });
      return {
        status: 'ready',
        entry: {
          ...indexed,
          path,
          fileId: path,
          kind: 'text',
          sizeBytes: preview.file.rawBytes,
          ...(startV3.client.getPlane() === 'streams' ? { readonly: !this.supportsV3Save } : {}),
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

    // Explicit full-edit open: require verified digest and load full file.
    const result = await openV3File({
      client: startV3.client,
      sessionId: runtime.sessionId,
      filePath: path,
      mounts: startV3.mounts,
      ...(knownDigest === undefined ? {} : { knownDigest }),
      requireDigest: true,
      signal,
    });
    signal?.throwIfAborted();
    if (
      this.v3Runtime !== startV3 ||
      startV3.client.getContextEpoch() !== startEpoch ||
      !startV3.client.hasFeature('files')
    ) {
      return unavailable(indexed, 'transient-io', 'Code Collab context changed.');
    }
    if (!result) {
      return unavailable(indexed, 'transient-io', 'Code Collab v3 file request timed out.');
    }
    if (result.status === 'error') {
      if (result.code === 'permission_denied') {
        this.resetV3Caches({ clearOpenContent: true });
      }
      return unavailable(indexed, this.v3ErrorCodeToContentReason(result.code), result.code);
    }
    if (result.status === 'unchanged') {
      if (cached && !this.hasPendingConflictForPath(path) && !this.v3UnknownSavePaths.has(path)) {
        const updated: CodeCollabSessionOpenTextCacheEntry = {
          ...cached,
          v3Version: result.version,
          v3DigestVerified: true,
        };
        for (const key of cached.cacheKeys ?? [path]) {
          this.openCache.set(key, updated);
        }
      }
      return {
        status: 'ready',
        entry: indexed,
        snapshot: {
          kind: 'text',
          text: cached?.text ?? '',
          eol: cached?.format?.eol,
        },
      };
    }

    if (result.file.kind === 'binary') {
      this.openCache.delete(path);
      return {
        status: 'ready',
        entry: {
          ...indexed,
          path,
          fileId: path,
          kind: 'binary',
          sizeBytes: result.file.rawBytes,
          readonly: true,
        },
        snapshot: { kind: 'binary', bytes: result.bytes },
      };
    }

    const text = result.text ?? '';
    const format = result.file.format;
    const digest = (result.digest ?? result.file.digest) as CodeCollabV2FileDigest;
    this.v3UnknownSavePaths.delete(path);
    this.openCache.set(path, {
      digest,
      text,
      rawBytes: result.file.rawBytes,
      ...(format === undefined ? {} : { format }),
      v3Version: result.file.version,
      v3RootId: result.rootId,
      v3Plane: startV3.client.getPlane(),
      v3HadSave: this.supportsV3Save,
      v3DigestVerified: true,
    });
    return {
      status: 'ready',
      entry: {
        ...indexed,
        path,
        fileId: path,
        kind: 'text',
        sizeBytes: result.file.rawBytes,
        readonly: startV3.client.getPlane() === 'streams' && !this.supportsV3Save,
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

  private canUseV3FileRead(path: string): boolean {
    if (!this.supportsV3Files || !this.v3Runtime) return false;
    const trimmed = path.trim();
    // `CodeCollabV3RelativePathSchema` rejects absolute/drive/UNC/backslash paths;
    // keep the explicit `~` guard because `~` is a valid POSIX segment name.
    if (!trimmed || /^~(?:[\\/]|$)/u.test(trimmed)) return false;
    const target = resolveV3FileTarget(trimmed, this.v3Runtime.mounts);
    return CodeCollabV3RelativePathSchema.safeParse(target.path).success;
  }

  async locateFileLine(
    pathOrFileId: string,
    line: number,
    signal?: AbortSignal
  ): Promise<V3LocateLineResult> {
    const v3 = this.v3Runtime;
    if (!this.runtime || !v3) return null;
    const path = this.resolvePath(pathOrFileId);
    if (!this.canUseV3FileRead(path)) return null;
    return await locateV3FileLine({
      client: v3.client,
      sessionId: this.runtime.sessionId,
      filePath: path,
      mounts: v3.mounts,
      line,
      signal,
    });
  }

  private async checkV3TextChanged(
    path: string,
    cached: CodeCollabSessionOpenTextCacheEntry
  ): Promise<CodeCollabTextChangeCheckResult> {
    const startV3 = this.v3Runtime;
    const runtime = this.runtime;
    if (!startV3 || !runtime) {
      return {
        status: 'unavailable',
        path,
        reason: 'metadata_only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    if (!/^sha256:[0-9a-f]{64}$/u.test(cached.digest)) {
      return {
        status: 'unavailable',
        path,
        reason: 'transient_io',
        message: 'Invalid cached digest.',
      };
    }
    const target = resolveV3FileTarget(path, startV3.mounts);
    const res = await startV3.client.runQuery('files', (ctx) => ({
      sessionId: runtime.sessionId,
      rootId: target.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      kind: 'file',
      path: target.path,
      knownDigest: cached.digest as CodeCollabV3Sha256Digest,
      requireDigest: true,
    }));
    if (!res) {
      return { status: 'unavailable', path, reason: 'transient_io', message: 'Request timed out.' };
    }
    if (res.status === 'error') {
      if (res.code === 'permission_denied') {
        this.resetV3Caches({ clearOpenContent: true });
        return { status: 'unavailable', path, reason: 'permission_denied', message: res.code };
      }
      if (res.code === 'not_found' || res.code === 'file_not_found') {
        return { status: 'changed', path, reason: 'file_not_found', message: res.code };
      }
      return { status: 'unavailable', path, reason: 'transient_io', message: res.code };
    }
    if (res.status === 'unchanged') {
      return { status: 'up_to_date', path, digest: cached.digest };
    }
    if ('file' in res) {
      return {
        status: 'changed',
        path,
        ...(res.file.digest === undefined ? {} : { digest: res.file.digest }),
      };
    }
    return { status: 'unavailable', path, reason: 'transient_io' };
  }

  private async saveV3SessionText(
    path: string,
    entry: SessionFileProviderEntry,
    cached: CodeCollabSessionOpenTextCacheEntry,
    text: string
  ): Promise<SessionFileOpenResult> {
    const startV3 = this.v3Runtime;
    const runtime = this.runtime;
    if (!startV3 || !runtime || !cached.v3Version) {
      return unavailable(entry, 'metadata-only', 'Open the file before saving it.');
    }
    if (!/^sha256:[0-9a-f]{64}$/u.test(cached.digest)) {
      return unavailable(entry, 'transient-io', 'Missing verified SHA-256 base digest.');
    }
    if (cached.v3RootId && resolveV3FileTarget(path, startV3.mounts).rootId !== cached.v3RootId) {
      return unavailable(entry, 'transient-io', 'Code Collab root changed.');
    }
    const startEpoch = startV3.client.getContextEpoch();
    let baseVersion = cached.v3Version;
    const baseDigest = cached.digest as CodeCollabV3Sha256Digest;
    if (cached.v3DigestVerified === false) {
      const target = resolveV3FileTarget(path, startV3.mounts);
      const verifyRes = await startV3.client.runQuery('files', (ctx) => ({
        sessionId: runtime.sessionId,
        rootId: target.rootId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        kind: 'file',
        path: target.path,
        knownDigest: baseDigest,
        requireDigest: true,
      }));
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('save')
      ) {
        return unavailable(entry, 'transient-io', 'Code Collab context changed.');
      }
      if (!verifyRes) {
        throw new SaveTextTransientError('Unable to verify file digest before saving.');
      }
      if (verifyRes.status === 'error') {
        if (verifyRes.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
          return unavailable(entry, 'permission-denied', verifyRes.code);
        }
        return unavailable(entry, this.v3ErrorCodeToContentReason(verifyRes.code), verifyRes.code);
      }
      if (verifyRes.status === 'unchanged' && 'version' in verifyRes) {
        baseVersion = verifyRes.version;
      } else if ('file' in verifyRes) {
        if (verifyRes.file.digest !== baseDigest) {
          const conflictId = crypto.randomUUID();
          this.conflictCache.set(conflictId, {
            path,
            userText: text,
            ...(verifyRes.file.digest === undefined ? {} : { diskDigest: verifyRes.file.digest }),
            ...(cached.format === undefined ? {} : { format: cached.format }),
            v3RootId: target.rootId,
            v3Plane: startV3.client.getPlane(),
            v3HadSave: true,
            v3DiskRef: {
              handle: verifyRes.file.handle,
              version: verifyRes.file.version,
              rawBytes: verifyRes.file.rawBytes,
              kind: verifyRes.file.kind,
              ...(verifyRes.file.format === undefined ? {} : { format: verifyRes.file.format }),
              ...(verifyRes.file.digest === undefined ? {} : { digest: verifyRes.file.digest }),
              blockBytes: verifyRes.file.blockBytes,
            },
            v3DiskVersion: verifyRes.file.version,
            v3DiskState: 'readable_text',
            v3Reason: 'digest_mismatch',
          });
          throw new SaveTextConflictError('digest_mismatch', conflictId);
        }
        baseVersion = verifyRes.file.version;
      }
    }
    const format: CodeCollabV2TextFormat = cached.format ?? { encoding: 'utf8' };
    const result = await saveV3Text({
      client: startV3.client,
      sessionId: runtime.sessionId,
      filePath: path,
      mounts: startV3.mounts,
      baseVersion,
      baseDigest,
      text,
      format,
    });
    if (
      this.v3Runtime !== startV3 ||
      (startV3.client.getPlane() !== 'local' &&
        (startEpoch !== startV3.client.getContextEpoch() || !this.supportsV3Save))
    ) {
      return unavailable(entry, 'transient-io', 'Code Collab context changed.');
    }
    if (!result) {
      throw new SaveTextTransientError('Code Collab v3 save timed out.');
    }
    if (result.status === 'conflict') {
      const target = resolveV3FileTarget(path, startV3.mounts);
      const conflictId = crypto.randomUUID();
      this.conflictCache.set(conflictId, {
        path,
        userText: text,
        ...(result.conflict.diskDigest === undefined
          ? {}
          : { diskDigest: result.conflict.diskDigest }),
        format,
        v3RootId: target.rootId,
        v3Plane: startV3.client.getPlane(),
        v3HadSave: true,
        ...(result.conflict.diskRef === undefined
          ? {}
          : { v3DiskRef: result.conflict.diskRef, v3DiskVersion: result.conflict.diskRef.version }),
        v3DiskState: result.conflict.diskState,
        v3Reason: result.conflict.reason,
      });
      throw new SaveTextConflictError(result.conflict.reason, conflictId);
    }
    if (result.status === 'unknown' || result.status === 'content_matches') {
      this.v3UnknownSavePaths.add(path);
      throw new SaveTextTransientError(
        result.status === 'content_matches'
          ? 'Disk content matches your draft, but the save receipt could not be confirmed. Refresh to verify.'
          : 'Save outcome is unknown after reconnect. Your draft is preserved; refresh to check disk state.'
      );
    }
    if (result.status === 'error') {
      if (result.code === 'permission_denied') {
        this.resetV3Caches({ clearOpenContent: true });
        return unavailable(entry, 'permission-denied', result.code);
      }
      if (
        result.code === 'busy' ||
        result.code === 'unavailable' ||
        result.code === 'upload_expired' ||
        result.code === 'context_mismatch'
      ) {
        throw new SaveTextTransientError(result.code);
      }
      return unavailable(entry, this.v3ErrorCodeToContentReason(result.code), result.code);
    }

    if (result.status !== 'ok') {
      throw new SaveTextTransientError(`Unexpected save status: ${result.status}`);
    }

    if (!startV3.client.hasFeature('save')) {
      return unavailable(entry, 'permission-denied', 'permission_denied');
    }

    this.v3UnknownSavePaths.delete(path);
    const savedEntry: CodeCollabSessionOpenTextCacheEntry = {
      digest: result.receipt.digest,
      text,
      rawBytes: result.receipt.rawBytes,
      format,
      v3Version: result.receipt.version,
      v3Plane: startV3.client.getPlane(),
      v3HadSave: true,
      v3DigestVerified: true,
      ...(cached.v3RootId === undefined ? {} : { v3RootId: cached.v3RootId }),
      ...(cached.cacheKeys === undefined ? {} : { cacheKeys: cached.cacheKeys }),
    };
    for (const key of cached.cacheKeys ?? [path]) {
      this.openCache.set(key, savedEntry);
    }
    this.emitText(path, text);
    this.notifyV3AfterSave();
    return {
      status: 'ready',
      entry,
      snapshot: { kind: 'text', text, eol: format.eol },
    };
  }

  private async resolveV3SaveConflict(
    conflictId: string,
    conflict: SaveConflictCacheEntry,
    resolution: 'override' | 'discard' | 'load_with_conflicts'
  ): Promise<void> {
    const startV3 = this.v3Runtime;
    const runtime = this.runtime;
    if (!startV3 || !runtime || !conflict.v3RootId) {
      throw new Error('Conflict state is no longer available.');
    }
    const startEpoch = startV3.client.getContextEpoch();

    const loadDiskTextOnDemand = async (): Promise<{
      readonly text: string;
      readonly version: string;
      readonly digest: CodeCollabV3Sha256Digest;
    }> => {
      if (conflict.v3DiskRef) {
        const readRes = await readV3ConflictDiskText({
          client: startV3.client,
          sessionId: runtime.sessionId,
          rootId: conflict.v3RootId!,
          diskRef: conflict.v3DiskRef,
          expectedEpoch: startEpoch,
        });
        if (
          this.v3Runtime !== startV3 ||
          startV3.client.getContextEpoch() !== startEpoch ||
          !startV3.client.hasFeature('files')
        ) {
          throw new Error('Code Collab context changed.');
        }
        if (readRes?.status === 'ok') {
          return { text: readRes.text, version: readRes.version, digest: readRes.digest };
        }
        if (readRes?.status === 'error') {
          if (readRes.code === 'permission_denied') {
            this.resetV3Caches({ clearOpenContent: true });
          }
          throw new Error(`Unable to read disk version: ${readRes.code}`);
        }
        // `stale` (disk changed again from B -> C): re-open current file to get verified C.
      }
      const reopened = await openV3File({
        client: startV3.client,
        sessionId: runtime.sessionId,
        filePath: conflict.path,
        mounts: startV3.mounts,
        requireDigest: true,
      });
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('files')
      ) {
        throw new Error('Code Collab context changed.');
      }
      if (!reopened || reopened.status !== 'ok' || reopened.file.kind !== 'text') {
        throw new Error('Latest disk version is unavailable for comparison.');
      }
      return {
        text: reopened.text ?? '',
        version: reopened.file.version,
        digest: (reopened.digest ?? reopened.file.digest)!,
      };
    };

    if (resolution === 'discard') {
      const disk = await loadDiskTextOnDemand();
      if (this.v3Runtime !== startV3 || startV3.client.getContextEpoch() !== startEpoch) {
        throw new Error('Code Collab context changed.');
      }
      this.v3UnknownSavePaths.delete(conflict.path);
      this.openCache.set(conflict.path, {
        digest: disk.digest,
        text: disk.text,
        rawBytes: getUtf8ByteLength(disk.text),
        ...(conflict.format === undefined ? {} : { format: conflict.format }),
        v3Version: disk.version,
        v3RootId: conflict.v3RootId,
        v3Plane: startV3.client.getPlane(),
        v3HadSave: conflict.v3HadSave === true || this.supportsV3Save,
        v3DigestVerified: true,
      });
      this.emitText(conflict.path, disk.text);
      this.conflictCache.delete(conflictId);
      return;
    }

    if (resolution === 'load_with_conflicts') {
      const disk = await loadDiskTextOnDemand();
      if (this.v3Runtime !== startV3 || startV3.client.getContextEpoch() !== startEpoch) {
        throw new Error('Code Collab context changed.');
      }
      const mergedText = buildConflictMarkerText(disk.text, conflict.userText);
      this.v3UnknownSavePaths.delete(conflict.path);
      this.openCache.set(conflict.path, {
        digest: disk.digest,
        text: mergedText,
        rawBytes: getUtf8ByteLength(mergedText),
        ...(conflict.format === undefined ? {} : { format: conflict.format }),
        v3Version: disk.version,
        v3RootId: conflict.v3RootId,
        v3Plane: startV3.client.getPlane(),
        v3HadSave: conflict.v3HadSave === true || this.supportsV3Save,
        v3DigestVerified: true,
      });
      this.emitText(conflict.path, mergedText);
      this.conflictCache.delete(conflictId);
      return;
    }

    // `override`: use v3 Save when supported; otherwise allow explicit conditional legacy
    // `save-text` ONLY for negotiated E2EE read-only Files using the confirmed diskDigest.
    if (!this.supportsV3Save) {
      if (
        conflict.v3Plane !== 'e2ee' ||
        conflict.v3HadSave === true ||
        startV3.client.getPlane() !== 'e2ee' ||
        !this.supportsV3Files
      ) {
        throw new Error('Code Collab v3 save is not available.');
      }
      if (!conflict.diskDigest || !/^sha256:[0-9a-f]{64}$/u.test(conflict.diskDigest)) {
        throw new Error('Conflict cannot be overridden without a verified disk digest.');
      }
      if (resolveV3FileTarget(conflict.path, startV3.mounts).rootId !== conflict.v3RootId) {
        throw new Error('Code Collab root changed.');
      }
      const isOverrideValid = (): boolean =>
        this.v3Runtime === startV3 &&
        startV3.client.getPlane() === 'e2ee' &&
        startV3.client.getContextEpoch() === startEpoch &&
        startV3.client.hasFeature('files') &&
        !this.supportsV3Save &&
        resolveV3FileTarget(conflict.path, startV3.mounts).rootId === conflict.v3RootId;

      if (!isOverrideValid()) {
        throw new Error('Code Collab context changed.');
      }
      const payload = await encodeTextPayload(conflict.userText);
      if (!isOverrideValid()) {
        throw new Error('Code Collab context changed.');
      }
      const response = await runtime.saveText(
        conflict.path,
        conflict.diskDigest,
        payload,
        conflict.format
      );
      if (!isOverrideValid()) {
        throw new Error('Code Collab context changed.');
      }
      if (!response) {
        throw new SaveTextTransientError('Conflict override timed out.');
      }
      if (isCodeCollabV2Error(response)) {
        if (response.retryable) {
          throw new SaveTextTransientError(response.message ?? response.code);
        }
        if (response.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
        }
        throw new Error(response.message ?? response.code);
      }
      if (response.status === 'conflict') {
        const diskText = response.diskText ? await decodeTextPayload(response.diskText) : undefined;
        if (!isOverrideValid()) {
          throw new Error('Code Collab context changed.');
        }
        const nextConflictId = crypto.randomUUID();
        this.conflictCache.delete(conflictId);
        this.conflictCache.set(nextConflictId, {
          path: conflict.path,
          userText: conflict.userText,
          diskDigest: response.diskDigest,
          diskText,
          format: conflict.format,
          v3RootId: conflict.v3RootId,
          v3Plane: 'e2ee',
          v3HadSave: false,
        });
        throw new SaveTextConflictError(response.reason, nextConflictId);
      }
      // Clear stale v3Version after legacy override so future v3-save never sends pre-save version.
      this.v3UnknownSavePaths.delete(conflict.path);
      this.openCache.set(conflict.path, {
        digest: response.digest,
        text: conflict.userText,
        rawBytes: payload.rawBytes,
        ...(conflict.format === undefined ? {} : { format: conflict.format }),
        v3Plane: 'e2ee',
        v3HadSave: false,
        v3RootId: conflict.v3RootId,
        v3DigestVerified: true,
      });
      this.emitText(conflict.path, conflict.userText);
      this.conflictCache.delete(conflictId);
      this.notifyV3AfterSave();
      return;
    }
    if (
      !conflict.v3DiskVersion ||
      !conflict.diskDigest ||
      !/^sha256:[0-9a-f]{64}$/u.test(conflict.diskDigest)
    ) {
      throw new Error('Conflict cannot be overridden without a verified disk version and digest.');
    }
    const format: CodeCollabV2TextFormat = conflict.format ?? { encoding: 'utf8' };
    const res = await saveV3Text({
      client: startV3.client,
      sessionId: runtime.sessionId,
      filePath: conflict.path,
      mounts: startV3.mounts,
      baseVersion: conflict.v3DiskVersion,
      baseDigest: conflict.diskDigest as CodeCollabV3Sha256Digest,
      text: conflict.userText,
      format,
    });
    if (
      this.v3Runtime !== startV3 ||
      (startV3.client.getPlane() !== 'local' &&
        (startEpoch !== startV3.client.getContextEpoch() || !this.supportsV3Save))
    ) {
      throw new Error('Code Collab context changed.');
    }
    if (!res) {
      throw new SaveTextTransientError('Conflict override timed out.');
    }
    if (res.status === 'unknown' || res.status === 'content_matches') {
      this.v3UnknownSavePaths.add(conflict.path);
      throw new SaveTextTransientError(
        res.status === 'content_matches'
          ? 'Disk content matches your draft, but the save receipt could not be confirmed. Refresh to verify.'
          : 'Save outcome is unknown after reconnect. Refresh to check disk state.'
      );
    }
    if (res.status === 'conflict') {
      const nextConflictId = crypto.randomUUID();
      this.conflictCache.delete(conflictId);
      this.conflictCache.set(nextConflictId, {
        path: conflict.path,
        userText: conflict.userText,
        ...(res.conflict.diskDigest === undefined ? {} : { diskDigest: res.conflict.diskDigest }),
        format,
        v3RootId: conflict.v3RootId,
        v3Plane: startV3.client.getPlane(),
        v3HadSave: true,
        ...(res.conflict.diskRef === undefined
          ? {}
          : { v3DiskRef: res.conflict.diskRef, v3DiskVersion: res.conflict.diskRef.version }),
        v3DiskState: res.conflict.diskState,
        v3Reason: res.conflict.reason,
      });
      throw new SaveTextConflictError(res.conflict.reason, nextConflictId);
    }
    if (res.status !== 'ok') {
      throw new Error(`Conflict resolution failed (${res.status}).`);
    }
    this.v3UnknownSavePaths.delete(conflict.path);
    this.openCache.set(conflict.path, {
      digest: res.receipt.digest,
      text: conflict.userText,
      rawBytes: res.receipt.rawBytes,
      format,
      v3Version: res.receipt.version,
      v3Plane: startV3.client.getPlane(),
      v3HadSave: true,
      v3RootId: conflict.v3RootId,
      v3DigestVerified: true,
    });
    this.emitText(conflict.path, conflict.userText);
    this.conflictCache.delete(conflictId);
    this.notifyV3AfterSave();
  }

  private v3DiffDetailKey(
    rootId: CodeCollabV3RootId,
    comparisonId: string,
    sourceKey: string,
    displayPath: string
  ): string {
    return JSON.stringify([rootId, comparisonId, sourceKey, displayPath]);
  }

  private appendPatchSegmentText(existingPatch: string, nextSegmentPatch: string): string {
    const base = existingPatch.endsWith('\n') ? existingPatch : `${existingPatch}\n`;
    const lines = nextSegmentPatch.split('\n');
    let startIdx = 0;
    if (lines[0]?.startsWith('diff --git ') || lines[0]?.startsWith('--- ')) {
      while (startIdx < lines.length && !lines[startIdx]!.startsWith('@@ ')) {
        startIdx += 1;
      }
      if (startIdx >= lines.length) startIdx = 0;
    }
    return `${base}${lines.slice(startIdx).join('\n')}`;
  }

  /**
   * Prefetches diff file descriptors for 1..16 visible viewport paths in one
   * comparison using `code-collab/v3-diff(comparisonId, paths)` and registers
   * shared inflight promises synchronously so concurrent `getDiff` calls share
   * the same batch RPC without double-firing.
   */
  async prefetchViewportDiffs(
    paths: readonly string[],
    options?: {
      readonly turnId?: string;
      readonly scope?: CodeCollabAllChangesScope;
      readonly allChangesScope?: CodeCollabAllChangesScope;
      readonly signal?: AbortSignal;
    }
  ): Promise<void> {
    const startV3 = this.v3Runtime;
    const runtime = this.runtime;
    if (!this.supportsV3Diff || !startV3 || !runtime || paths.length === 0) return;
    const startEpoch = startV3.client.getContextEpoch();
    const resolvedScope = options?.scope ?? options?.allChangesScope;
    const scopeKey: CodeCollabAllChangesScope = resolvedScope ?? 'branch';
    const sourceKey =
      options?.turnId !== undefined ? `turn:${options.turnId}` : `current:${scopeKey}`;
    const source =
      options?.turnId !== undefined
        ? ({ kind: 'turn', turnId: options.turnId } as const)
        : resolvedScope === undefined
          ? ({ kind: 'current' } as const)
          : ({ kind: 'current', scope: resolvedScope } as const);

    const byRoot = new Map<
      CodeCollabV3RootId,
      Array<{ displayPath: string; relativePath: string; cacheKey: string }>
    >();
    const seenPaths = new Set<string>();
    for (const rawPath of paths) {
      const displayPath = this.resolvePath(rawPath);
      if (seenPaths.has(displayPath)) continue;
      seenPaths.add(displayPath);
      const target = resolveV3FileTarget(displayPath, startV3.mounts);
      const comparisonId =
        options?.turnId === undefined
          ? this.v3CurrentDiffStates.get(scopeKey)?.perRoot.get(target.rootId)?.comparisonId
          : undefined;
      if (!comparisonId) continue;
      const cacheKey = this.v3DiffDetailKey(target.rootId, comparisonId, sourceKey, displayPath);
      if (this.v3DiffDetailCache.has(cacheKey) || this.v3DiffDetailInflights.has(cacheKey)) {
        continue;
      }
      const list = byRoot.get(target.rootId) ?? [];
      list.push({ displayPath, relativePath: target.path, cacheKey });
      byRoot.set(target.rootId, list);
    }

    const rootBatchPromises: Promise<void>[] = [];
    for (const [rootId, items] of byRoot) {
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('diff')
      ) {
        return;
      }
      const comparisonId =
        options?.turnId === undefined
          ? this.v3CurrentDiffStates.get(scopeKey)?.perRoot.get(rootId)?.comparisonId
          : undefined;
      if (!comparisonId) continue;

      const batchPromise = (async () => {
        const batchRes = await batchOpenV3DiffFiles({
          client: startV3.client,
          sessionId: runtime.sessionId,
          rootId,
          source,
          comparisonId,
          relativePaths: items.map((item) => item.relativePath),
          signal: options?.signal,
        });
        const currentComparisonId =
          options?.turnId === undefined
            ? this.v3CurrentDiffStates.get(scopeKey)?.perRoot.get(rootId)?.comparisonId
            : comparisonId;
        if (
          this.v3Runtime !== startV3 ||
          startV3.client.getContextEpoch() !== startEpoch ||
          !startV3.client.hasFeature('diff') ||
          currentComparisonId !== comparisonId ||
          !batchRes
        ) {
          return new Map<
            string,
            {
              readonly comparisonId: string;
              readonly contextEpoch: number;
              readonly detail: CodeCollabV3DiffFileDetail;
              readonly inlinePatchText?: string;
              readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
            }
          >();
        }
        if (batchRes.status === 'error') {
          if (batchRes.code === 'permission_denied') {
            this.resetV3Caches({ clearOpenContent: true });
          }
          return new Map();
        }
        const byCacheKey = new Map<
          string,
          {
            readonly comparisonId: string;
            readonly contextEpoch: number;
            readonly detail: CodeCollabV3DiffFileDetail;
            readonly inlinePatchText?: string;
            readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
          }
        >();
        const itemByRel = new Map(items.map((item) => [item.relativePath, item]));
        for (const entry of batchRes.entries) {
          const item = itemByRel.get(entry.detail.path);
          if (!item) continue;
          const cachedValue = {
            comparisonId: batchRes.comparisonId,
            contextEpoch: startEpoch,
            detail: entry.detail,
            ...(entry.inlinePatchText === undefined
              ? {}
              : { inlinePatchText: entry.inlinePatchText }),
            ...(entry.inlineSideBytes === undefined
              ? {}
              : { inlineSideBytes: entry.inlineSideBytes }),
          };
          byCacheKey.set(item.cacheKey, cachedValue);
          this.v3DiffDetailCache.delete(item.cacheKey);
          this.v3DiffDetailCache.set(item.cacheKey, cachedValue);
          while (this.v3DiffDetailCache.size > 128) {
            const oldest = this.v3DiffDetailCache.keys().next().value;
            if (oldest === undefined) break;
            this.v3DiffDetailCache.delete(oldest);
          }
        }
        return byCacheKey;
      })();

      // Register inflight promises synchronously before awaiting so concurrent getDiff shares this batch.
      for (const item of items) {
        const perPathPromise = batchPromise
          .then((byCacheKey) => byCacheKey.get(item.cacheKey) ?? null)
          .catch(() => null)
          .finally(() => {
            if (this.v3DiffDetailInflights.get(item.cacheKey) === perPathPromise) {
              this.v3DiffDetailInflights.delete(item.cacheKey);
            }
          });
        this.v3DiffDetailInflights.set(item.cacheKey, perPathPromise);
      }
      rootBatchPromises.push(batchPromise.then(() => undefined));
    }

    await Promise.all(rootBatchPromises);
  }

  private async getV3Diff(
    path: string,
    turnId: string | undefined,
    scope: CodeCollabAllChangesScope | undefined,
    signal?: AbortSignal
  ): Promise<SessionFileDiffResult> {
    const startV3 = this.v3Runtime;
    const runtime = this.runtime;
    if (!startV3 || !runtime) {
      return {
        status: 'unavailable',
        path,
        reason: 'metadata-only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    const startEpoch = startV3.client.getContextEpoch();
    const scopeKey: CodeCollabAllChangesScope = scope ?? 'branch';
    const sourceKey = turnId !== undefined ? `turn:${turnId}` : `current:${scopeKey}`;
    const target = resolveV3FileTarget(path, startV3.mounts);
    const source =
      turnId !== undefined
        ? ({ kind: 'turn', turnId } as const)
        : scope === undefined
          ? ({ kind: 'current' } as const)
          : ({ kind: 'current', scope } as const);

    let comparisonId =
      turnId === undefined
        ? this.v3CurrentDiffStates.get(scopeKey)?.perRoot.get(target.rootId)?.comparisonId
        : undefined;
    let detail: CodeCollabV3DiffFileDetail | undefined;
    let inlinePatchText: string | undefined;
    let inlineSideBytes: Readonly<{ base?: Uint8Array; head?: Uint8Array }> | undefined;

    if (comparisonId !== undefined) {
      const detailCacheKey = this.v3DiffDetailKey(target.rootId, comparisonId, sourceKey, path);
      let cachedDetail = this.v3DiffDetailCache.get(detailCacheKey);
      if (cachedDetail) {
        this.v3DiffDetailCache.delete(detailCacheKey);
        if (
          cachedDetail.comparisonId !== comparisonId ||
          cachedDetail.contextEpoch !== startEpoch
        ) {
          cachedDetail = undefined;
        }
      }
      if (!cachedDetail) {
        const inflight = this.v3DiffDetailInflights.get(detailCacheKey);
        if (inflight) {
          const resolved = await inflight;
          signal?.throwIfAborted();
          if (
            resolved &&
            resolved.comparisonId === comparisonId &&
            resolved.contextEpoch === startEpoch &&
            this.v3Runtime === startV3 &&
            startV3.client.getContextEpoch() === startEpoch
          ) {
            this.v3DiffDetailCache.delete(detailCacheKey);
            cachedDetail = resolved;
          }
        }
      }
      if (cachedDetail) {
        comparisonId = cachedDetail.comparisonId;
        detail = cachedDetail.detail;
        inlinePatchText = cachedDetail.inlinePatchText;
        inlineSideBytes = cachedDetail.inlineSideBytes;
      }
    }

    if (!detail) {
      let opened = await openV3DiffFile({
        client: startV3.client,
        sessionId: runtime.sessionId,
        rootId: target.rootId,
        relativePath: target.path,
        source,
        ...(comparisonId === undefined ? {} : { comparisonId }),
        signal,
      });
      if (opened?.status === 'error' && opened.code === 'stale' && comparisonId !== undefined) {
        opened = await openV3DiffFile({
          client: startV3.client,
          sessionId: runtime.sessionId,
          rootId: target.rootId,
          relativePath: target.path,
          source,
          signal,
        });
      }
      signal?.throwIfAborted();
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('diff')
      ) {
        return {
          status: 'unavailable',
          path,
          reason: 'transient-io',
          messageCode: 'context-changed',
          message: 'Context changed.',
        };
      }
      if (!opened) {
        return {
          status: 'unavailable',
          path,
          reason: 'transient-io',
          messageCode: 'request-timed-out',
          message: 'Diff request timed out.',
        };
      }
      if (opened.status === 'error') {
        if (opened.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
        }
        return {
          status: 'unavailable',
          path,
          reason: this.v3ErrorCodeToContentReason(opened.code),
          message: opened.code,
        };
      }
      comparisonId = opened.comparisonId;
      detail = opened.detail;
      inlinePatchText = opened.inlinePatchText;
      inlineSideBytes = opened.inlineSideBytes;
    }

    const activeComparisonId = comparisonId!;
    const activeDetail = detail;
    const expectedBaseDigest = activeDetail.base?.digest ?? null;
    const expectedHeadDigest = activeDetail.head?.digest ?? null;
    const contentKey = JSON.stringify([expectedBaseDigest, expectedHeadDigest]);

    if (activeDetail.status === 'unavailable') {
      return {
        status: 'unavailable',
        path,
        reason: 'transient-io',
        messageCode: 'diff-unavailable',
        message: 'Diff is unavailable.',
      };
    }
    if (activeDetail.status === 'not_changed' || activeDetail.status === 'missing') {
      return {
        status: 'unavailable',
        path,
        reason: 'metadata-only',
        messageCode: 'no-changed-content',
        message: 'No changed content is available.',
      };
    }
    if (activeDetail.status === 'binary' || activeDetail.status === 'too_large') {
      const snap: SessionFileSnapshot =
        activeDetail.status === 'binary'
          ? { kind: 'binary' }
          : { kind: 'unavailable', reason: 'text-too-large' };
      return { status: 'ready', path, oldSnapshot: snap, newSnapshot: snap };
    }

    const readSideText = async (
      side: 'base' | 'head',
      readSignal?: AbortSignal
    ): Promise<string> => {
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('diff')
      ) {
        throw new Error('context_mismatch');
      }
      const preloaded = side === 'base' ? inlineSideBytes?.base : inlineSideBytes?.head;
      if (preloaded) return decodeV3Utf8Strict(preloaded);
      const descriptor = side === 'base' ? activeDetail.base : activeDetail.head;
      if (!descriptor) return '';
      const bytesRes = await readV3DiffDescriptorBytes({
        client: startV3.client,
        sessionId: runtime.sessionId,
        rootId: target.rootId,
        comparisonId: activeComparisonId,
        descriptor,
        expectedEpoch: startEpoch,
        signal: readSignal ?? signal,
      });
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('diff')
      ) {
        throw new Error('context_mismatch');
      }
      if (!bytesRes) throw new Error('Diff read timed out.');
      if (bytesRes.status === 'error') {
        if (bytesRes.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
        }
        throw new Error(bytesRes.code);
      }
      return decodeV3Utf8Strict(bytesRes.bytes);
    };

    const makeLoadDiffFiles = () => async (_diff: unknown, loadSignal?: AbortSignal) => {
      const [oldContents, newContents] = await Promise.all([
        readSideText('base', loadSignal),
        readSideText('head', loadSignal),
      ]);
      loadSignal?.throwIfAborted();
      return {
        oldFile: {
          name: path,
          contents: oldContents,
          cacheKey: activeDetail.base ? `${activeDetail.base.digest}:${path}` : undefined,
        },
        newFile: {
          name: path,
          contents: newContents,
          cacheKey: activeDetail.head ? `${activeDetail.head.digest}:${path}` : undefined,
        },
      };
    };

    const loadFullComparison = async (loadSignal?: AbortSignal): Promise<SessionFileDiffResult> => {
      try {
        const [oldSnapshot, newSnapshot] = await Promise.all([
          activeDetail.base
            ? readSideText('base', loadSignal).then((text): SessionFileSnapshot => ({
                kind: 'text',
                text,
              }))
            : Promise.resolve<SessionFileSnapshot>({ kind: 'unavailable', reason: 'deleted' }),
          activeDetail.head
            ? readSideText('head', loadSignal).then((text): SessionFileSnapshot => ({
                kind: 'text',
                text,
              }))
            : Promise.resolve<SessionFileSnapshot>({ kind: 'unavailable', reason: 'deleted' }),
        ]);
        return { status: 'ready', path, contentKey, oldSnapshot, newSnapshot };
      } catch (error) {
        return {
          status: 'unavailable',
          path,
          reason: 'transient-io',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    };

    // If host explicitly reported patch unavailable / over budget and no inline side bytes exist,
    // surface the error cleanly instead of silently truncating or auto-fetching giant blobs.
    if (
      inlinePatchText === undefined &&
      (activeDetail.patch?.status === 'unavailable' || activeDetail.patch?.status === 'too_large')
    ) {
      if (!inlineSideBytes?.base && !inlineSideBytes?.head) {
        return {
          status: 'unavailable',
          path,
          reason: activeDetail.patch.status === 'too_large' ? 'text-too-large' : 'transient-io',
          messageCode:
            activeDetail.patch.status === 'too_large' ? 'diff-too-large' : 'diff-unavailable',
          message:
            activeDetail.patch.status === 'too_large'
              ? 'Diff patch exceeds size budget.'
              : 'Diff patch is unavailable.',
        };
      }
    }

    // Load ONLY segment 0 on first open (verified inlinePatch or segments[0]); never auto-fetch all segments.
    let patchText = inlinePatchText;
    const allInitialSegments = activeDetail.patch?.segments ?? [];
    let remainingSegments: CodeCollabV3DiffPatchSegmentDescriptor[] = [];
    let firstSegmentContinued = activeDetail.inlinePatch?.segment.continued === true;

    if (patchText !== undefined) {
      remainingSegments =
        allInitialSegments[0]?.segmentIndex === 0
          ? allInitialSegments.slice(1)
          : allInitialSegments.slice(0);
    } else if (activeDetail.patch?.status === 'available' && allInitialSegments.length > 0) {
      const seg0 = allInitialSegments[0]!;
      const seg0Check = validateV3PatchSegment(seg0, {
        expectedIndex: 0,
        expectedPath: activeDetail.path,
        expectedComparisonId: activeComparisonId,
      });
      if (!seg0Check.ok) {
        return {
          status: 'unavailable',
          path,
          reason: this.v3ErrorCodeToContentReason(seg0Check.code),
          messageCode: 'invalid-diff-data',
          message: `Invalid diff patch segment 0 (${seg0Check.code}).`,
        };
      }
      const segBytes = await readV3DiffDescriptorBytes({
        client: startV3.client,
        sessionId: runtime.sessionId,
        rootId: target.rootId,
        comparisonId: activeComparisonId,
        descriptor: seg0,
        expectedEpoch: startEpoch,
        signal,
      });
      if (
        this.v3Runtime !== startV3 ||
        startV3.client.getContextEpoch() !== startEpoch ||
        !startV3.client.hasFeature('diff')
      ) {
        return {
          status: 'unavailable',
          path,
          reason: 'transient-io',
          messageCode: 'context-changed',
          message: 'Context changed.',
        };
      }
      if (!segBytes) {
        return {
          status: 'unavailable',
          path,
          reason: 'transient-io',
          messageCode: 'request-timed-out',
          message: 'Diff patch read timed out.',
        };
      }
      if (segBytes.status === 'error') {
        if (segBytes.code === 'permission_denied') {
          this.resetV3Caches({ clearOpenContent: true });
        }
        return {
          status: 'unavailable',
          path,
          reason: this.v3ErrorCodeToContentReason(segBytes.code),
          message: segBytes.code,
        };
      }
      patchText = decodeV3Utf8Strict(segBytes.bytes);
      firstSegmentContinued = seg0.continued === true;
      remainingSegments = allInitialSegments.slice(1);
    }

    if (patchText !== undefined) {
      let combinedPatchText = patchText;
      let loadedSegments = 1;
      let nextPatchCursor: string | null = activeDetail.patch?.nextCursor ?? null;
      let lastContinued = firstSegmentContinued;

      const buildParsedResult = (
        currentFileDiff: NonNullable<ReturnType<typeof parsePatchFiles>[0]>['files'][number]
      ): SessionFileDiffResult => {
        const hasMore = remainingSegments.length > 0 || nextPatchCursor !== null || lastContinued;
        const loadMore = async (loadSignal?: AbortSignal): Promise<SessionFileDiffResult> => {
          if (
            this.v3Runtime !== startV3 ||
            startV3.client.getContextEpoch() !== startEpoch ||
            !startV3.client.hasFeature('diff')
          ) {
            return {
              status: 'unavailable',
              path,
              reason: 'transient-io',
              messageCode: 'context-changed',
              message: 'Diff context changed. Reload to continue.',
            };
          }
          if (remainingSegments.length === 0) {
            if (nextPatchCursor === null) {
              return {
                status: 'unavailable',
                path,
                reason: 'transient-io',
                messageCode: 'diff-unavailable',
                message: 'Remaining diff patch segments are unavailable.',
              };
            }
            const cursorToFetch = nextPatchCursor;
            const cont = await openV3DiffFile({
              client: startV3.client,
              sessionId: runtime.sessionId,
              rootId: target.rootId,
              relativePath: target.path,
              source,
              comparisonId: activeComparisonId,
              cursor: cursorToFetch,
              inlineBudgetBytes: 0,
              signal: loadSignal,
            });
            loadSignal?.throwIfAborted();
            if (
              this.v3Runtime !== startV3 ||
              startV3.client.getContextEpoch() !== startEpoch ||
              !startV3.client.hasFeature('diff')
            ) {
              return {
                status: 'unavailable',
                path,
                reason: 'transient-io',
                messageCode: 'context-changed',
                message: 'Diff context changed. Reload to continue.',
              };
            }
            if (!cont) {
              return {
                status: 'unavailable',
                path,
                reason: 'transient-io',
                messageCode: 'request-timed-out',
                message: 'Diff continuation timed out.',
              };
            }
            if (cont.status === 'error') {
              if (cont.code === 'permission_denied') {
                this.resetV3Caches({ clearOpenContent: true });
              }
              return {
                status: 'unavailable',
                path,
                reason: this.v3ErrorCodeToContentReason(cont.code),
                message: cont.code,
              };
            }
            // Cross-page integrity: never mix comparisonId, path, or base/head versions.
            if (
              cont.comparisonId !== activeComparisonId ||
              cont.detail.path !== activeDetail.path ||
              (cont.detail.base?.digest ?? null) !== expectedBaseDigest ||
              (cont.detail.head?.digest ?? null) !== expectedHeadDigest
            ) {
              return {
                status: 'unavailable',
                path,
                reason: 'transient-io',
                messageCode: 'changed-across-pages',
                message: 'Diff changed across pages. Reload to view updated changes.',
              };
            }
            if (
              cont.detail.patch?.status !== 'available' ||
              !cont.detail.patch.segments ||
              cont.detail.patch.segments.length === 0
            ) {
              return {
                status: 'unavailable',
                path,
                reason:
                  cont.detail.patch?.status === 'too_large' ? 'text-too-large' : 'transient-io',
                messageCode:
                  cont.detail.patch?.status === 'too_large' ? 'diff-too-large' : 'diff-unavailable',
                message:
                  cont.detail.patch?.status === 'too_large'
                    ? 'Diff continuation exceeds budget.'
                    : 'Diff continuation is unavailable.',
              };
            }
            const nextCursor = cont.detail.patch.nextCursor ?? null;
            if (nextCursor === cursorToFetch) {
              return {
                status: 'unavailable',
                path,
                reason: 'transient-io',
                messageCode: 'invalid-diff-data',
                message: 'Diff continuation cursor did not advance.',
              };
            }
            remainingSegments = [...cont.detail.patch.segments];
            nextPatchCursor = nextCursor;
          }

          const nextSeg = remainingSegments[0]!;
          const segCheck = validateV3PatchSegment(nextSeg, {
            expectedIndex: loadedSegments,
            expectedPath: activeDetail.path,
            expectedComparisonId: activeComparisonId,
          });
          if (!segCheck.ok) {
            return {
              status: 'unavailable',
              path,
              reason: this.v3ErrorCodeToContentReason(segCheck.code),
              messageCode: 'invalid-diff-data',
              message: `Invalid diff patch segment ${loadedSegments} (${segCheck.code}).`,
            };
          }
          const segBytes = await readV3DiffDescriptorBytes({
            client: startV3.client,
            sessionId: runtime.sessionId,
            rootId: target.rootId,
            comparisonId: activeComparisonId,
            descriptor: nextSeg,
            expectedEpoch: startEpoch,
            signal: loadSignal,
          });
          loadSignal?.throwIfAborted();
          if (
            this.v3Runtime !== startV3 ||
            startV3.client.getContextEpoch() !== startEpoch ||
            !startV3.client.hasFeature('diff')
          ) {
            return {
              status: 'unavailable',
              path,
              reason: 'transient-io',
              messageCode: 'context-changed',
              message: 'Diff context changed. Reload to continue.',
            };
          }
          if (!segBytes) {
            return {
              status: 'unavailable',
              path,
              reason: 'transient-io',
              messageCode: 'request-timed-out',
              message: 'Diff segment read timed out.',
            };
          }
          if (segBytes.status === 'error') {
            if (segBytes.code === 'permission_denied') {
              this.resetV3Caches({ clearOpenContent: true });
            }
            return {
              status: 'unavailable',
              path,
              reason: this.v3ErrorCodeToContentReason(segBytes.code),
              message: segBytes.code,
            };
          }
          remainingSegments.shift();
          const segText = decodeV3Utf8Strict(segBytes.bytes);
          combinedPatchText = this.appendPatchSegmentText(combinedPatchText, segText);
          loadedSegments += 1;
          lastContinued = nextSeg.continued === true;

          const mergedDiff = parsePatchFiles(
            combinedPatchText,
            `${contentKey}:${path}:seg-${loadedSegments}`,
            true
          )[0]?.files[0];
          if (!mergedDiff) {
            return {
              status: 'unavailable',
              path,
              reason: 'transient-io',
              messageCode: 'invalid-diff-data',
              message: 'Unable to parse continued diff patch.',
            };
          }
          return buildParsedResult(mergedDiff);
        };

        return {
          status: 'ready-parsed',
          path,
          contentKey: `${contentKey}:seg-${loadedSegments}`,
          fileDiff: currentFileDiff,
          oldTextLength: activeDetail.base?.rawBytes ?? 0,
          newTextLength: activeDetail.head?.rawBytes ?? 0,
          loadDiffFiles: makeLoadDiffFiles(),
          ...(hasMore
            ? {
                patchContinuation: {
                  hasMore: true,
                  loadedSegments,
                  loadMore,
                  loadFullComparison,
                },
              }
            : {}),
        };
      };

      const fileDiff = parsePatchFiles(combinedPatchText, `${contentKey}:${path}:seg-1`, true)[0]
        ?.files[0];
      if (fileDiff) {
        return buildParsedResult(fileDiff);
      }
    }

    // Fall back to reading base/head sides via v3 diff-read.
    try {
      const [oldSnapshot, newSnapshot] = await Promise.all([
        activeDetail.base
          ? readSideText('base', signal).then((text): SessionFileSnapshot => ({
              kind: 'text',
              text,
            }))
          : Promise.resolve<SessionFileSnapshot>({ kind: 'unavailable', reason: 'deleted' }),
        activeDetail.head
          ? readSideText('head', signal).then((text): SessionFileSnapshot => ({
              kind: 'text',
              text,
            }))
          : Promise.resolve<SessionFileSnapshot>({ kind: 'unavailable', reason: 'deleted' }),
      ]);
      return {
        status: 'ready',
        path,
        contentKey,
        oldSnapshot,
        newSnapshot,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        status: 'unavailable',
        path,
        reason: msg === 'permission_denied' ? 'permission-denied' : 'transient-io',
        message: msg,
      };
    }
  }

  private notifyV3AfterSave(): void {
    if (!this.supportsV3DiffList || this.changedFileSubscribers.size === 0) return;
    if (this.v3CurrentDiffStates.size === 0) return;
    void this.refreshChangedFiles().catch(() => undefined);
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
    if (this.supportsV3Diff && this.v3Runtime) {
      return await this.getV3Diff(path, turnId, options?.allChangesScope, options?.signal);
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
        messageCode: 'request-timed-out',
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
        messageCode: 'request-timed-out',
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

  async listChangedFiles(turnId?: string): Promise<SessionFileChangedFilesResult> {
    if (turnId !== undefined) {
      if (this.supportsV3DiffList && this.v3Runtime && this.runtime) {
        const start = this.v3Runtime;
        const { sessionId } = this.runtime;
        const epoch = start.client.getContextEpoch();
        const isCurrent = () =>
          this.v3Runtime === start &&
          this.supportsV3DiffList &&
          start.client.getContextEpoch() === epoch;
        const unavailable = { status: 'unavailable', reason: 'transient-io' } as const;
        const readPage = async (
          existingRoots?: ReadonlyMap<CodeCollabV3RootId, CodeCollabV3RootDiffSnapshot>,
          signal?: AbortSignal
        ): Promise<SessionFileChangedFilesResult> => {
          signal?.throwIfAborted();
          if (!isCurrent()) return unavailable;
          const res = await fetchV3MultiRootDiffPage({
            client: start.client,
            sessionId,
            source: { kind: 'turn', turnId },
            mounts: start.mounts,
            mode: existingRoots ? 'load_more' : 'initial',
            ...(existingRoots ? { existingRoots } : {}),
            ...(signal ? { signal } : {}),
          });
          signal?.throwIfAborted();
          if (res?.status === 'error') {
            return {
              status: 'unavailable',
              reason:
                res.code === 'permission_denied'
                  ? 'permission-denied'
                  : res.code === 'turn_unavailable'
                    ? 'metadata-only'
                    : 'transient-io',
              message: res.code,
            };
          }
          if (!isCurrent() || res?.status !== 'ok') return unavailable;
          return {
            status: 'ready',
            coverage: res.coverage,
            files: res.entries.map((entry) => v3DiffEntryToChangeEntry(entry, this.sourceState)),
            ...(res.hasMore
              ? { loadMore: (nextSignal?: AbortSignal) => readPage(res.perRoot, nextSignal) }
              : {}),
          };
        };
        return readPage();
      }
      return { status: 'ready', files: [] };
    }
    const v3BranchState = this.supportsV3DiffList
      ? this.v3CurrentDiffStates.get('branch')
      : undefined;
    if (v3BranchState) {
      return {
        status: 'ready',
        files: v3BranchState.entries.map((entry) =>
          v3DiffEntryToChangeEntry(entry, this.sourceState)
        ),
      };
    }
    if (this.supportsV3DiffList) return { status: 'ready', files: [] };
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
    if (this.supportsV3DiffList && this.v3Runtime) {
      const existing = this.v3CurrentDiffStates.get('branch');
      const result = await this.readV3CurrentDiff(
        undefined,
        existing ? 'revalidate' : 'initial',
        signal
      );
      signal?.throwIfAborted();
      if (result.status === 'unavailable') return result;
      return this.listChangedFiles();
    }
    const result = await this.getAllChangesDiff(undefined, undefined, signal);
    signal?.throwIfAborted();
    if (result.status === 'unavailable') return result;
    return this.listChangedFiles();
  }

  async loadMoreChangedFiles(signal?: AbortSignal): Promise<SessionFileChangedFilesResult> {
    if (!this.supportsV3DiffList || !this.v3Runtime) {
      return this.listChangedFiles();
    }
    const result = await this.readV3CurrentDiff(undefined, 'load_more', signal);
    signal?.throwIfAborted();
    if (result.status === 'unavailable') return result;
    return this.listChangedFiles();
  }

  getChangedFilesPagingState(): SessionFileChangedFilesPagingState | null {
    return this.getAllChangesPagingState('branch');
  }

  getAllChangesPagingState(
    scope?: CodeCollabAllChangesScope
  ): SessionFileChangedFilesPagingState | null {
    if (!this.supportsV3DiffList) return null;
    const state = this.v3CurrentDiffStates.get(scope ?? 'branch');
    if (!state) return null;
    return {
      hasMore: state.hasMore,
      loadingMore: state.loadingMore,
      isComplete: state.isComplete,
      coverage: state.coverage,
      ...(state.limitedReason === undefined ? {} : { limitedReason: state.limitedReason }),
      ...(state.error === undefined ? {} : { error: state.error }),
    };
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
    if (this.supportsV3DiffList && this.v3Runtime) {
      const mode = this.v3CurrentDiffStates.has(scope ?? 'branch') ? 'revalidate' : 'initial';
      return await this.readV3CurrentDiff(scope, mode, signal, branchRequest);
    }
    const result = await this.readAllChangesDiff(focusPath, scope, signal);
    if (result.status === 'ready' && !signal?.aborted && branchRequest !== undefined)
      this.publishBranchChanges(result.entries, branchRequest);
    return result;
  }

  async loadMoreAllChangesDiff(
    scope?: CodeCollabAllChangesScope,
    signal?: AbortSignal
  ): Promise<SessionFileAllChangesDiffResult> {
    if (!this.supportsV3DiffList || !this.v3Runtime) {
      return await this.getAllChangesDiff(undefined, scope, signal);
    }
    const branchRequest =
      scope === undefined || scope === 'branch' ? ++this.branchChangesRequest : undefined;
    return await this.readV3CurrentDiff(scope, 'load_more', signal, branchRequest);
  }

  private async readV3CurrentDiff(
    scope: CodeCollabAllChangesScope | undefined,
    mode: 'initial' | 'revalidate' | 'load_more',
    signal?: AbortSignal,
    branchRequest?: number,
    reopenedAfterMismatch = false
  ): Promise<SessionFileAllChangesDiffResult> {
    if (!this.runtime || !this.v3Runtime) {
      return {
        status: 'unavailable',
        reason: 'metadata-only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    const startV3Runtime = this.v3Runtime;
    const startCtx = startV3Runtime.client.getContext();
    const startEpoch = startV3Runtime.client.getContextEpoch();
    if (!startCtx || !startV3Runtime.client.hasFeature('diffList')) {
      return {
        status: 'unavailable',
        reason: 'metadata-only',
        message: this.message ?? CODE_COLLAB_V2_UNAVAILABLE_MESSAGE,
      };
    }
    const scopeKey: CodeCollabAllChangesScope = scope ?? 'branch';
    const existingInflight = this.v3DiffInflights.get(scopeKey);
    if (existingInflight) {
      // Keep one writer per comparison. A cancelled panel cannot cancel another
      // panel's read, and a late continuation must never overwrite a refresh.
      const result = await existingInflight.promise;
      if (
        signal?.aborted ||
        this.v3Runtime !== startV3Runtime ||
        (result.status === 'unavailable' && result.reason === 'permission-denied') ||
        (existingInflight.mode === mode && !existingInflight.signal?.aborted)
      )
        return result;
      return await this.readV3CurrentDiff(
        scope,
        mode,
        signal,
        branchRequest,
        reopenedAfterMismatch
      );
    }

    const run = async (): Promise<SessionFileAllChangesDiffResult> => {
      const existing = this.v3CurrentDiffStates.get(scopeKey);
      if (mode === 'load_more' && (!existing || !existing.hasMore)) {
        return {
          status: 'ready',
          base: existing?.base ?? 'diff-store',
          entries: (existing?.entries ?? []).map(v3DiffEntryToAllChangesEntry),
          truncated: existing ? !existing.isComplete : false,
        };
      }
      if (mode === 'load_more' && existing) {
        this.v3CurrentDiffStates.set(scopeKey, {
          ...existing,
          loadingMore: true,
          error: undefined,
        });
        if (scopeKey === 'branch') {
          for (const listener of this.changedFileSubscribers) listener();
        }
      }

      const source =
        scope === undefined
          ? ({ kind: 'current' } as const)
          : ({ kind: 'current', scope } as const);
      const response = await fetchV3MultiRootDiffPage({
        client: startV3Runtime.client,
        sessionId: this.runtime!.sessionId,
        source,
        mounts: startV3Runtime.mounts,
        ...(existing ? { existingRoots: existing.perRoot } : {}),
        mode,
        signal,
      });

      if (this.v3Runtime !== startV3Runtime) {
        return {
          status: 'unavailable',
          reason: 'transient-io',
          messageCode: 'context-changed',
          message: 'Code Collab diff context changed.',
        };
      }
      const contextSwitched =
        startEpoch !== startV3Runtime.client.getContextEpoch() ||
        (response?.status === 'error' && response.code === 'context_mismatch');
      if (contextSwitched && mode !== 'initial' && !reopenedAfterMismatch) {
        this.resetV3Caches();
        this.v3DiffInflights.delete(scopeKey);
        if (this.supportsV3DiffList && this.v3Runtime === startV3Runtime) {
          return await this.readV3CurrentDiff(scope, 'initial', signal, branchRequest, true);
        }
      }
      if (!this.supportsV3DiffList) {
        return {
          status: 'unavailable',
          reason: 'transient-io',
          messageCode: 'context-changed',
          message: 'Code Collab diff context changed.',
        };
      }

      if (signal?.aborted) {
        if (mode === 'load_more' && existing) {
          this.v3CurrentDiffStates.set(scopeKey, { ...existing, loadingMore: false });
        }
        return {
          status: 'unavailable',
          reason: 'transient-io',
          messageCode: 'request-aborted',
          message: 'Diff request aborted.',
        };
      }

      if (!response) {
        const message = 'Code Collab All Changes diff request timed out.';
        if (mode === 'load_more' && existing) {
          this.v3CurrentDiffStates.set(scopeKey, {
            ...existing,
            loadingMore: false,
            error: message,
          });
          if (scopeKey === 'branch') {
            for (const listener of this.changedFileSubscribers) listener();
          }
        }
        return {
          status: 'unavailable',
          reason: 'transient-io',
          messageCode: 'request-timed-out',
          message,
        };
      }

      if (response.status === 'unchanged') {
        if (existing) {
          this.v3CurrentDiffStates.set(scopeKey, {
            ...existing,
            loadingMore: false,
            error: undefined,
          });
        }
        return {
          status: 'ready',
          base: existing?.base ?? 'diff-store',
          entries: (existing?.entries ?? []).map(v3DiffEntryToAllChangesEntry),
          truncated: existing ? !existing.isComplete : false,
        };
      }

      if (response.status === 'error') {
        if (response.code === 'stale' && mode === 'load_more') {
          this.v3DiffInflights.delete(scopeKey);
          return await this.readV3CurrentDiff(scope, 'initial', signal, branchRequest);
        }
        if (response.code === 'permission_denied') {
          this.resetV3Caches();
        } else if (mode === 'load_more' && existing) {
          this.v3CurrentDiffStates.set(scopeKey, {
            ...existing,
            loadingMore: false,
            error: response.code,
          });
          if (scopeKey === 'branch') {
            for (const listener of this.changedFileSubscribers) listener();
          }
        }
        return {
          status: 'unavailable',
          reason:
            response.code === 'permission_denied'
              ? 'permission-denied'
              : response.code === 'unavailable' && scope === 'uncommitted'
                ? 'metadata-only'
                : 'transient-io',
          message: response.code,
        };
      }

      const nextState: V3DiffScopeState = {
        perRoot: response.perRoot,
        entries: response.entries,
        ...(response.base === undefined ? {} : { base: response.base }),
        hasMore: response.hasMore,
        isComplete: response.isComplete,
        coverage: response.coverage,
        ...(response.limitedReason === undefined ? {} : { limitedReason: response.limitedReason }),
        hasPartialRootFailure: response.hasPartialRootFailure,
        loadingMore: false,
      };
      this.v3CurrentDiffStates.set(scopeKey, nextState);

      const mappedEntries = nextState.entries.map(v3DiffEntryToAllChangesEntry);
      if (scopeKey === 'branch') {
        const signature = JSON.stringify([
          nextState.isComplete,
          nextState.hasMore,
          nextState.coverage,
          nextState.entries.map((entry) => [
            entry.path,
            entry.status,
            entry.add,
            entry.del,
            entry.comparisonId,
            entry.version,
          ]),
        ]);
        const activeBranchRequest = branchRequest ?? ++this.branchChangesRequest;
        if (nextState.isComplete) {
          const previousBranchFiles = this.branchChangeFiles;
          this.publishBranchChanges(mappedEntries, activeBranchRequest);
          // Same add/del counts can still carry a different version or comparisonId.
          if (
            this.v3BranchSignature !== signature &&
            JSON.stringify(previousBranchFiles) === JSON.stringify(this.branchChangeFiles)
          ) {
            this.v3BranchSignature = signature;
            for (const listener of this.changedFileSubscribers) listener();
          } else {
            this.v3BranchSignature = signature;
          }
        } else {
          this.branchChangeFiles = undefined;
          if (this.v3BranchSignature !== signature) {
            this.v3BranchSignature = signature;
            for (const listener of this.changedFileSubscribers) listener();
          }
        }
      }

      return {
        status: 'ready',
        base: nextState.base ?? 'diff-store',
        entries: mappedEntries,
        truncated: !nextState.isComplete,
      };
    };

    const promise = run().finally(() => {
      if (this.v3DiffInflights.get(scopeKey)?.promise === promise) {
        this.v3DiffInflights.delete(scopeKey);
      }
    });
    this.v3DiffInflights.set(scopeKey, { promise, mode, signal });
    return await promise;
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
        messageCode: 'request-timed-out',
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
