import {
  encodeSessionFilePath,
  getCodeCollabV3CapabilityKey,
  machineSupportsCodeCollabV3Feature,
  MAIN_SESSION_FILE_ROOT_ID,
  type CodeCollabFileKind,
  type CodeCollabFileSourceState,
  type CodeCollabV3Feature,
  type CodeCollabV3Plane,
  type SessionId,
} from '@lody/shared';
import {
  CODE_COLLAB_V3_DEFAULT_LIMIT,
  CODE_COLLAB_V3_MAX_CHECK_PATHS,
  CODE_COLLAB_V3_MAX_LIMIT,
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CODE_COLLAB_V3_MAX_PATH_UTF8_BYTES,
  CODE_COLLAB_V3_MAX_QUERY_UTF8_BYTES,
  CodeCollabV3ContextResponseSchema,
  CodeCollabV3RelativePathSchema,
  codeCollabV3Utf8ByteLength,
  exceedsCodeCollabV3MessageLimit,
  measureCodeCollabV3MessageBytes,
  safeParseCodeCollabV3DiffReadResponseForRequest,
  safeParseCodeCollabV3DiffResponseForRequest,
  safeParseCodeCollabV3QueryResponseForRequest,
  safeParseCodeCollabV3ReadResponseForRequest,
  safeParseCodeCollabV3SaveResponseForRequest,
  type CodeCollabV3Consistency,
  type CodeCollabV3ContextOk,
  type CodeCollabV3ContextRequest,
  type CodeCollabV3ContextResponse,
  type CodeCollabV3Coverage,
  type CodeCollabV3DiffEntry,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3DiffReadResponse,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3DiffResponse,
  type CodeCollabV3ErrorCode,
  type CodeCollabV3ErrorResponse,
  type CodeCollabV3LocalCapabilities,
  type CodeCollabV3QueryCheckEntry,
  type CodeCollabV3QueryDirEntry,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3QueryResponse,
  type CodeCollabV3ReadRequest,
  type CodeCollabV3ReadResponse,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3SaveResponse,
} from '@lody/shared/code-collab-v3';
import {
  mergeMultiRootSearchResults,
  type MultiRootPathCheckResult,
  type MultiRootSearchBucketHit,
} from './code-collab-on-demand';
import {
  toSessionFileDisplayPath,
  toSessionFileRequestPath,
  type SessionFileRootMounts,
} from './session-file-root-mounts';
import type {
  SessionFileAllChangesDiffEntry,
  SessionFileChangeEntry,
  SessionFileDiffResult,
} from './session-file-provider';

export {
  CODE_COLLAB_V3_DEFAULT_LIMIT,
  CODE_COLLAB_V3_MAX_CHECK_PATHS,
  CODE_COLLAB_V3_MAX_LIMIT,
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CODE_COLLAB_V3_MAX_PATH_UTF8_BYTES,
  CODE_COLLAB_V3_MAX_QUERY_UTF8_BYTES,
  type CodeCollabV3Consistency,
  type CodeCollabV3ContextOk,
  type CodeCollabV3Coverage,
  type CodeCollabV3ErrorCode,
};

export const CODE_COLLAB_V3_MAX_CHECK_JSON_BATCH_BYTES = Math.min(
  96 * 1024,
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES
);
export const CODE_COLLAB_V3_MAX_CHECK_CURSOR_PAGES = 8;
export const CODE_COLLAB_V3_MAX_CONCURRENT_RPCS = 4;
export const CODE_COLLAB_V3_MAX_EMPTY_SEARCH_HOPS = 4;

export type CodeCollabV3RootId = CodeCollabV3QueryRequest['rootId'];
export type CodeCollabV3CapabilityKey = keyof CodeCollabV3LocalCapabilities;

export type CodeCollabV3RpcTransport = {
  readonly requestContext: (
    params: CodeCollabV3ContextRequest
  ) => Promise<CodeCollabV3ContextResponse | null>;
  readonly query: (params: CodeCollabV3QueryRequest) => Promise<CodeCollabV3QueryResponse | null>;
  readonly read?: (params: CodeCollabV3ReadRequest) => Promise<CodeCollabV3ReadResponse | null>;
  readonly diff: (params: CodeCollabV3DiffRequest) => Promise<CodeCollabV3DiffResponse | null>;
  readonly diffRead?: (
    params: CodeCollabV3DiffReadRequest
  ) => Promise<CodeCollabV3DiffReadResponse | null>;
  readonly save?: (params: CodeCollabV3SaveRequest) => Promise<CodeCollabV3SaveResponse | null>;
};

export type CodeCollabV3DirEntry = Extract<CodeCollabV3QueryDirEntry, { readonly name: string }>;

export type CodeCollabV3DirPageResult =
  | {
      readonly status: 'ok';
      readonly rootId: CodeCollabV3RootId;
      readonly rootPath: string;
      readonly revision: string;
      readonly entries: readonly CodeCollabV3DirEntry[];
      readonly nextCursor: string | null;
      readonly coverage: CodeCollabV3Coverage;
      readonly limitedReason?: string;
      readonly consistency: CodeCollabV3Consistency;
    }
  | { readonly status: 'unchanged'; readonly revision: string }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode }
  | null;

export type CodeCollabV3SearchHitEntry = {
  readonly rootId: CodeCollabV3RootId;
  readonly relativePath: string;
  readonly displayPath: string;
  readonly score: number;
};

export type CodeCollabV3SearchResult =
  | {
      readonly status: 'ok';
      readonly paths: readonly string[];
      readonly entries: readonly CodeCollabV3SearchHitEntry[];
      readonly provisional: boolean;
      readonly hasMore: boolean;
      readonly cursorsByRoot: Readonly<Record<string, string>>;
      readonly rankedComparable: boolean;
      readonly rankProfile?: string;
      readonly coverage: CodeCollabV3Coverage;
      readonly limitedReason?: string;
    }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode }
  | null;

export type CodeCollabV3DiffListEntry = {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: 'ok' | 'binary' | 'missing' | 'too_large' | 'unavailable';
  readonly add?: number;
  readonly del?: number;
  readonly version?: string;
  readonly comparisonId: string;
  readonly rootId: CodeCollabV3RootId;
};

export type CodeCollabV3RootDiffSnapshot = {
  readonly rootId: CodeCollabV3RootId;
  readonly revision: string;
  readonly comparisonId: string;
  readonly base?: string;
  readonly nextCursor: string | null;
  readonly coverage: CodeCollabV3Coverage;
  readonly limitedReason?: string;
  readonly consistency: CodeCollabV3Consistency;
  readonly entries: readonly CodeCollabV3DiffListEntry[];
  readonly hasItemTooLarge: boolean;
};

export type CodeCollabV3MultiRootDiffPageResult =
  | { readonly status: 'unchanged' }
  | {
      readonly status: 'ok';
      readonly base?: string;
      readonly entries: readonly CodeCollabV3DiffListEntry[];
      readonly perRoot: ReadonlyMap<CodeCollabV3RootId, CodeCollabV3RootDiffSnapshot>;
      readonly hasMore: boolean;
      readonly isComplete: boolean;
      readonly coverage: CodeCollabV3Coverage;
      readonly limitedReason?: string;
      readonly hasPartialRootFailure: boolean;
    }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode }
  | null;

const utf8Encoder = new TextEncoder();

/** Slices `value` to at most `maxBytes` UTF-8 bytes without splitting codepoints. */
export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return '';
  if (codeCollabV3Utf8ByteLength(value) <= maxBytes) return value;
  let bytesUsed = 0;
  let result = '';
  for (const ch of value) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytesUsed + chBytes > maxBytes) break;
    bytesUsed += chBytes;
    result += ch;
  }
  return result;
}

export function compareUtf8Bytes(left: string, right: string): number {
  if (left === right) return 0;
  const a = utf8Encoder.encode(left);
  const b = utf8Encoder.encode(right);
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i += 1) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.byteLength - b.byteLength;
}

export function areSameV3Context(
  left: CodeCollabV3ContextOk | null | undefined,
  right: CodeCollabV3ContextOk | null | undefined
): boolean {
  if (!left || !right) return left === right;
  if (
    left.hostInstance !== right.hostInstance ||
    left.capabilityGeneration !== right.capabilityGeneration
  ) {
    return false;
  }
  const leftKeys = Object.keys(left.capabilities);
  const rightKeys = Object.keys(right.capabilities);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left.capabilities[key] !== right.capabilities[key]) return false;
  }
  return true;
}

/**
 * Runs work across items with a hard ceiling on concurrent in-flight promises,
 * preserving `Promise.allSettled`-compatible output order.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  if (items.length === 0) return results;
  let nextIndex = 0;
  const concurrency = Math.max(1, Math.min(maxConcurrency, items.length));

  const runner = async (): Promise<void> => {
    while (!signal?.aborted) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      try {
        const value = await worker(items[idx]!, idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runner()));
  for (let i = 0; i < results.length; i += 1) {
    if (results[i] === undefined) {
      results[i] = { status: 'rejected', reason: new DOMException('Aborted', 'AbortError') };
    }
  }
  return results;
}

function isAbortError(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function isItemTooLargeEntry(
  entry: unknown
): entry is { readonly error: 'item_too_large'; readonly itemId: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'error' in entry &&
    entry.error === 'item_too_large'
  );
}

function isDirEntry(entry: unknown): entry is CodeCollabV3DirEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'name' in entry &&
    typeof entry.name === 'string' &&
    'kind' in entry &&
    (entry.kind === 'dir' ||
      entry.kind === 'file' ||
      entry.kind === 'symlink' ||
      entry.kind === 'special')
  );
}

function isSearchEntry(entry: unknown): entry is { readonly path: string; readonly score: number } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'path' in entry &&
    typeof entry.path === 'string' &&
    'score' in entry &&
    typeof entry.score === 'number'
  );
}

function isCheckEntry(
  entry: unknown
): entry is Extract<CodeCollabV3QueryCheckEntry, { readonly index: number }> {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'index' in entry &&
    typeof entry.index === 'number' &&
    'kind' in entry &&
    (entry.kind === 'file' ||
      entry.kind === 'dir' ||
      entry.kind === 'missing' ||
      entry.kind === 'unavailable')
  );
}

function isDiffEntry(
  entry: unknown
): entry is Extract<CodeCollabV3DiffEntry, { readonly path: string }> {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'path' in entry &&
    typeof entry.path === 'string' &&
    'status' in entry &&
    typeof entry.status === 'string'
  );
}

function extractInlineContextFromMismatch(
  res: CodeCollabV3ErrorResponse
): CodeCollabV3ContextOk | null {
  if (
    res.code !== 'context_mismatch' ||
    res.hostInstance === undefined ||
    res.capabilityGeneration === undefined ||
    res.capabilities === undefined
  ) {
    return null;
  }
  const candidate = {
    status: 'ok' as const,
    hostInstance: res.hostInstance,
    capabilityGeneration: res.capabilityGeneration,
    capabilities: res.capabilities,
  };
  const parsed = CodeCollabV3ContextResponseSchema.safeParse(candidate);
  return parsed.success && parsed.data.status === 'ok' ? parsed.data : null;
}

/**
 * Holds the negotiated Local v3 handshake context for one session provider,
 * coalescing concurrent `context_mismatch` refreshes, validating contexts before
 * dispatch and after receipt, and allowing at most one retry per read call.
 */
export class CodeCollabV3ContextClient {
  private context: CodeCollabV3ContextOk | null;
  private contextEpoch = 0;
  private inflightRefresh: Promise<CodeCollabV3ContextOk | null> | null = null;
  private readonly plane: CodeCollabV3Plane;
  private readonly sessionId: SessionId;
  private readonly transport: CodeCollabV3RpcTransport;
  private readonly onContextChanged?: (next: CodeCollabV3ContextOk | null) => void;

  constructor(options: {
    readonly plane?: CodeCollabV3Plane;
    readonly sessionId: SessionId;
    readonly transport: CodeCollabV3RpcTransport;
    readonly initialContext?: CodeCollabV3ContextOk | null;
    readonly onContextChanged?: (next: CodeCollabV3ContextOk | null) => void;
  }) {
    this.plane = options.plane ?? 'local';
    this.sessionId = options.sessionId;
    this.transport = options.transport;
    this.context = options.initialContext ?? null;
    this.onContextChanged = options.onContextChanged;
  }

  getPlane(): CodeCollabV3Plane {
    return this.plane;
  }

  getContext(): CodeCollabV3ContextOk | null {
    return this.context;
  }

  getContextEpoch(): number {
    return this.contextEpoch;
  }

  setContext(next: CodeCollabV3ContextOk | null): void {
    if (areSameV3Context(this.context, next)) return;
    this.context = next;
    this.contextEpoch += 1;
  }

  hasFeature(feature: CodeCollabV3Feature): boolean {
    if (!this.context) return false;
    if (this.plane !== 'local') {
      if (feature === 'files' && !this.transport.read) return false;
      if (feature === 'diff' && !this.transport.diffRead) return false;
      if (feature === 'save' && !this.transport.save) return false;
    }
    return machineSupportsCodeCollabV3Feature(
      { protocolCapabilities: this.context.capabilities },
      this.plane,
      feature
    );
  }

  hasCapability(capability: CodeCollabV3CapabilityKey): boolean {
    if (!this.context) return false;
    if (this.context.capabilities[capability] === 1) return true;
    const browseKey = getCodeCollabV3CapabilityKey(this.plane, 'browse');
    if (capability === browseKey) return this.hasFeature('browse');
    const diffListKey = getCodeCollabV3CapabilityKey(this.plane, 'diffList');
    if (capability === diffListKey) return this.hasFeature('diffList');
    return false;
  }

  private satisfiesRequirement(
    ctx: CodeCollabV3ContextOk | null,
    requirement: CodeCollabV3Feature | CodeCollabV3CapabilityKey
  ): boolean {
    if (!ctx) return false;
    if (
      requirement === 'browse' ||
      requirement === 'diffList' ||
      requirement === 'files' ||
      requirement === 'diff' ||
      requirement === 'save'
    ) {
      return machineSupportsCodeCollabV3Feature(
        { protocolCapabilities: ctx.capabilities },
        this.plane,
        requirement
      );
    }
    if (ctx.capabilities[requirement] === 1) return true;
    if (requirement === getCodeCollabV3CapabilityKey(this.plane, 'browse')) {
      return machineSupportsCodeCollabV3Feature(
        { protocolCapabilities: ctx.capabilities },
        this.plane,
        'browse'
      );
    }
    if (requirement === getCodeCollabV3CapabilityKey(this.plane, 'diffList')) {
      return machineSupportsCodeCollabV3Feature(
        { protocolCapabilities: ctx.capabilities },
        this.plane,
        'diffList'
      );
    }
    return false;
  }

  private adoptContext(
    next: CodeCollabV3ContextOk | null,
    expectedEpoch?: number
  ): CodeCollabV3ContextOk | null {
    if (expectedEpoch !== undefined && this.contextEpoch !== expectedEpoch) {
      return this.context;
    }
    this.context = next;
    this.contextEpoch += 1;
    this.onContextChanged?.(next);
    return next;
  }

  async refreshContext(
    staleInstance?: string,
    staleGeneration?: number
  ): Promise<CodeCollabV3ContextOk | null> {
    if (
      this.context &&
      staleInstance !== undefined &&
      staleGeneration !== undefined &&
      (this.context.hostInstance !== staleInstance ||
        this.context.capabilityGeneration !== staleGeneration)
    ) {
      return this.context;
    }
    if (!this.inflightRefresh) {
      const startEpoch = this.contextEpoch;
      this.inflightRefresh = (async () => {
        const raw = await this.transport.requestContext({ sessionId: this.sessionId });
        if (!raw) {
          return this.adoptContext(null, startEpoch);
        }
        const parsed = CodeCollabV3ContextResponseSchema.safeParse(raw);
        if (!parsed.success || parsed.data.status !== 'ok') {
          return this.adoptContext(null, startEpoch);
        }
        return this.adoptContext(parsed.data, startEpoch);
      })().finally(() => {
        this.inflightRefresh = null;
      });
    }
    return await this.inflightRefresh;
  }

  async runQuery(
    capability: CodeCollabV3Feature | CodeCollabV3CapabilityKey,
    buildParams: (ctx: CodeCollabV3ContextOk) => CodeCollabV3QueryRequest,
    signal?: AbortSignal
  ): Promise<CodeCollabV3QueryResponse | null> {
    return await this.runWithContextRetry(
      capability,
      buildParams,
      async (params) => {
        const raw = await this.transport.query(params);
        if (!raw) return null;
        const parsed = safeParseCodeCollabV3QueryResponseForRequest(params, raw);
        return parsed.success ? parsed.data : null;
      },
      signal
    );
  }

  async runRead(
    buildParams: (ctx: CodeCollabV3ContextOk) => CodeCollabV3ReadRequest,
    signal?: AbortSignal
  ): Promise<CodeCollabV3ReadResponse | null> {
    if (!this.transport.read) return null;
    const readFn = this.transport.read;
    return await this.runWithContextRetry(
      'files',
      buildParams,
      async (params) => {
        const raw = await readFn(params);
        if (!raw) return null;
        const parsed = safeParseCodeCollabV3ReadResponseForRequest(params, raw);
        return parsed.success ? parsed.data : null;
      },
      signal
    );
  }

  async runDiff(
    capability: CodeCollabV3Feature | CodeCollabV3CapabilityKey,
    buildParams: (ctx: CodeCollabV3ContextOk) => CodeCollabV3DiffRequest,
    signal?: AbortSignal
  ): Promise<CodeCollabV3DiffResponse | null> {
    return await this.runWithContextRetry(
      capability,
      buildParams,
      async (params) => {
        const raw = await this.transport.diff(params);
        if (!raw) return null;
        const parsed = safeParseCodeCollabV3DiffResponseForRequest(params, raw);
        return parsed.success ? parsed.data : null;
      },
      signal
    );
  }

  async runDiffRead(
    buildParams: (ctx: CodeCollabV3ContextOk) => CodeCollabV3DiffReadRequest,
    signal?: AbortSignal
  ): Promise<CodeCollabV3DiffReadResponse | null> {
    if (!this.transport.diffRead) return null;
    const diffReadFn = this.transport.diffRead;
    return await this.runWithContextRetry(
      'diff',
      buildParams,
      async (params) => {
        const raw = await diffReadFn(params);
        if (!raw) return null;
        const parsed = safeParseCodeCollabV3DiffReadResponseForRequest(params, raw);
        return parsed.success ? parsed.data : null;
      },
      signal
    );
  }

  /**
   * Executes one save RPC without auto-retrying writes on `context_mismatch`.
   * On `context_mismatch`, adopts the refreshed context and returns the error so
   * the save orchestrator can reconcile via `status(saveId)`.
   */
  async runSave(
    buildParams: (ctx: CodeCollabV3ContextOk) => CodeCollabV3SaveRequest,
    signal?: AbortSignal
  ): Promise<CodeCollabV3SaveResponse | null> {
    if (!this.transport.save || isAbortError(signal)) return null;
    const sentCtx = this.context;
    const sentEpoch = this.contextEpoch;
    if (!this.satisfiesRequirement(sentCtx, 'save')) return null;

    const params = buildParams(sentCtx!);
    if (exceedsCodeCollabV3MessageLimit(params)) {
      return { status: 'error', code: 'invalid_request' };
    }
    const raw = await this.transport.save(params);
    if (this.plane !== 'local' && sentEpoch !== this.contextEpoch)
      return { status: 'error', code: 'permission_denied' };
    if (isAbortError(signal)) return null;
    if (!raw) return null;
    const parsed = safeParseCodeCollabV3SaveResponseForRequest(params, raw);
    if (!parsed.success) return null;
    const response = parsed.data;
    if (response.status === 'error' && response.code === 'context_mismatch') {
      const inlineNext = extractInlineContextFromMismatch(response);
      if (inlineNext) {
        this.adoptContext(inlineNext, sentEpoch);
      } else {
        await this.refreshContext(sentCtx!.hostInstance, sentCtx!.capabilityGeneration);
      }
      return response;
    }
    return response;
  }

  private async runWithContextRetry<
    TReq,
    TRes extends { readonly status: string; readonly code?: CodeCollabV3ErrorCode },
  >(
    capability: CodeCollabV3Feature | CodeCollabV3CapabilityKey,
    buildParams: (ctx: CodeCollabV3ContextOk) => TReq,
    invoke: (params: TReq) => Promise<TRes | null>,
    signal?: AbortSignal
  ): Promise<TRes | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isAbortError(signal)) return null;
      const sentCtx = this.context;
      const sentEpoch = this.contextEpoch;
      if (!sentCtx || !this.satisfiesRequirement(sentCtx, capability)) return null;

      const params = buildParams(sentCtx);
      if (exceedsCodeCollabV3MessageLimit(params)) {
        return { status: 'error', code: 'invalid_request' } as TRes;
      }

      const stateful = params as {
        readonly cursor?: unknown;
        readonly ifRevision?: unknown;
        readonly handle?: unknown;
        readonly comparisonId?: unknown;
        readonly seekCursor?: unknown;
      };
      const isStatefulContinuation =
        typeof stateful.cursor === 'string' ||
        typeof stateful.ifRevision === 'string' ||
        typeof stateful.handle === 'string' ||
        typeof stateful.comparisonId === 'string' ||
        typeof stateful.seekCursor === 'string';

      const response = await invoke(params);
      if (isAbortError(signal)) return null;

      if (this.contextEpoch !== sentEpoch || !areSameV3Context(this.context, sentCtx)) {
        if (isStatefulContinuation) {
          return this.satisfiesRequirement(this.context, capability)
            ? ({ status: 'error', code: 'context_mismatch' } as TRes)
            : null;
        }
        if (attempt === 0 && this.satisfiesRequirement(this.context, capability)) {
          continue;
        }
        return null;
      }

      if (!response) return null;
      if (response.status === 'error' && response.code === 'context_mismatch') {
        if (attempt > 0) return response;
        const inlineNext = extractInlineContextFromMismatch(
          response as unknown as CodeCollabV3ErrorResponse
        );
        const refreshed = inlineNext
          ? this.adoptContext(inlineNext, sentEpoch)
          : await this.refreshContext(sentCtx.hostInstance, sentCtx.capabilityGeneration);
        if (isAbortError(signal)) return null;
        if (isStatefulContinuation) {
          return response;
        }
        if (!this.satisfiesRequirement(refreshed, capability)) {
          return response;
        }
        continue;
      }
      return response;
    }
    return null;
  }
}

export function resolveV3DirTarget(
  dirPath: string,
  mounts: SessionFileRootMounts
): { readonly rootId: CodeCollabV3RootId; readonly path: string } {
  const normalized = dirPath
    .replace(/\\/gu, '/')
    .trim()
    .replace(/^\/+|\/+$/gu, '');
  if (!normalized || normalized === '.') {
    return { rootId: MAIN_SESSION_FILE_ROOT_ID, path: '' };
  }
  const clean = normalized.replace(/^\.\//u, '');
  for (const mount of mounts) {
    const mountClean = mount.mountPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
    if (clean === mountClean) {
      return { rootId: mount.rootId as CodeCollabV3RootId, path: '' };
    }
  }
  const routed = toSessionFileRequestPath(clean, mounts);
  return {
    rootId: (routed.rootId ?? MAIN_SESSION_FILE_ROOT_ID) as CodeCollabV3RootId,
    path: routed.path === '.' ? '' : routed.path,
  };
}

function injectMountSubdirsForMainDir(
  mainDirPath: string,
  entries: readonly CodeCollabV3DirEntry[],
  mounts: SessionFileRootMounts
): readonly CodeCollabV3DirEntry[] {
  if (mounts.length === 0) return entries;
  const prefix = mainDirPath ? `${mainDirPath}/` : '';
  const existingNames = new Set(entries.map((entry) => entry.name));
  const extraNames: string[] = [];
  for (const mount of mounts) {
    const mountClean = mount.mountPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
    if (!mountClean.startsWith(prefix)) continue;
    const remainder = mountClean.slice(prefix.length);
    const firstSegment = remainder.split('/')[0];
    if (firstSegment && !existingNames.has(firstSegment)) {
      existingNames.add(firstSegment);
      extraNames.push(firstSegment);
    }
  }
  if (extraNames.length === 0) return entries;
  return [...extraNames.map((name) => ({ name, kind: 'dir' as const })), ...entries];
}

export async function queryV3DirPage(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly dirPath: string;
  readonly mounts: SessionFileRootMounts;
  readonly cursor?: string;
  readonly ifRevision?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}): Promise<CodeCollabV3DirPageResult> {
  const target = resolveV3DirTarget(input.dirPath, input.mounts);
  const limit = Math.min(
    Math.max(1, input.limit ?? CODE_COLLAB_V3_DEFAULT_LIMIT),
    CODE_COLLAB_V3_MAX_LIMIT
  );
  const send = async (useIfRevision: string | undefined) =>
    await input.client.runQuery(
      'browse',
      (ctx) => ({
        sessionId: input.sessionId,
        rootId: target.rootId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        kind: 'dir',
        path: target.path,
        limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.cursor === undefined && useIfRevision !== undefined
          ? { ifRevision: useIfRevision }
          : {}),
      }),
      input.signal
    );

  let response = await send(input.ifRevision);
  if (
    response?.status === 'error' &&
    response.code === 'stale' &&
    input.cursor === undefined &&
    input.ifRevision !== undefined
  ) {
    response = await send(undefined);
  }
  if (!response) return null;
  if (response.status === 'unchanged') {
    if (!('revision' in response)) return null;
    return { status: 'unchanged', revision: response.revision };
  }
  if (response.status === 'error') {
    return { status: 'error', code: response.code };
  }
  if (!('entries' in response)) return null;

  let hasItemTooLarge = false;
  const parsed: CodeCollabV3DirEntry[] = [];
  for (const raw of response.entries) {
    if (isItemTooLargeEntry(raw)) {
      hasItemTooLarge = true;
      continue;
    }
    if (isDirEntry(raw)) {
      parsed.push({ name: raw.name, kind: raw.kind });
    }
  }
  const entries =
    target.rootId === MAIN_SESSION_FILE_ROOT_ID && input.cursor === undefined
      ? injectMountSubdirsForMainDir(target.path, parsed, input.mounts)
      : parsed;
  const coverage: CodeCollabV3Coverage =
    response.coverage === 'complete' && !hasItemTooLarge
      ? 'complete'
      : hasItemTooLarge && response.coverage !== 'partial'
        ? 'limited'
        : response.coverage;
  const limitedReason = response.limitedReason ?? (hasItemTooLarge ? 'item_too_large' : undefined);

  return {
    status: 'ok',
    rootId: target.rootId,
    rootPath: target.path,
    revision: response.revision,
    entries,
    nextCursor: response.nextCursor,
    coverage,
    ...(limitedReason === undefined ? {} : { limitedReason }),
    consistency: response.consistency,
  };
}

export async function searchV3MultiRootSessionFiles(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly query: string;
  readonly mounts: SessionFileRootMounts;
  readonly limit?: number;
  readonly cursors?: Readonly<Record<string, string>>;
  readonly maxEmptyPageHops?: number;
  readonly signal?: AbortSignal;
}): Promise<CodeCollabV3SearchResult> {
  const limit = Math.min(
    Math.max(1, input.limit ?? CODE_COLLAB_V3_DEFAULT_LIMIT),
    CODE_COLLAB_V3_MAX_LIMIT
  );
  const maxEmptyPageHops = Math.max(
    0,
    input.maxEmptyPageHops ?? CODE_COLLAB_V3_MAX_EMPTY_SEARCH_HOPS
  );
  const boundedQuery = truncateUtf8Bytes(
    input.query.replace(/\0/gu, ''),
    CODE_COLLAB_V3_MAX_QUERY_UTF8_BYTES
  );
  const allRootIds: CodeCollabV3RootId[] = [
    MAIN_SESSION_FILE_ROOT_ID,
    ...input.mounts.map((mount) => mount.rootId as CodeCollabV3RootId),
  ];

  const isContinuation = input.cursors !== undefined;
  const rootLimit = Math.max(1, Math.floor(limit / allRootIds.length));
  let rootsThisHop: Array<{ readonly rootId: CodeCollabV3RootId; readonly cursor?: string }> =
    input.cursors !== undefined
      ? allRootIds
          .filter((rootId) => {
            const c = input.cursors?.[rootId];
            return typeof c === 'string' && c.length > 0;
          })
          .map((rootId) => ({ rootId, cursor: input.cursors![rootId]! }))
      : allRootIds.map((rootId) => ({ rootId }));

  if (rootsThisHop.length === 0) {
    return {
      status: 'ok',
      paths: [],
      entries: [],
      provisional: false,
      hasMore: false,
      cursorsByRoot: {},
      rankedComparable: true,
      coverage: 'complete',
    };
  }

  const nextCursorByRoot: Record<string, string> = {};
  const seenCursorsByRoot = new Map<CodeCollabV3RootId, Set<string>>();
  for (const item of rootsThisHop) {
    if (item.cursor !== undefined) {
      nextCursorByRoot[item.rootId] = item.cursor;
      seenCursorsByRoot.set(item.rootId, new Set([item.cursor]));
    }
  }

  const rootHits = new Map<CodeCollabV3RootId, CodeCollabV3SearchHitEntry[]>();
  const rootFallbackBuckets = new Map<CodeCollabV3RootId, MultiRootSearchBucketHit[]>();
  let anyRootAttempted = false;
  let anyRootSucceeded = false;
  let allRootsOk = true;
  let allRanked = true;
  const rankProfiles = new Set<string>();
  let anyLimited = false;
  let limitedReason: string | undefined;
  let firstError: CodeCollabV3ErrorCode | null = null;
  let firstRejection: unknown = undefined;
  let hasRejection = false;
  let hitCount = 0;

  for (let hop = 0; ; hop += 1) {
    const hopItems = rootsThisHop;
    anyRootAttempted = true;
    const settled = await runWithConcurrency(
      hopItems,
      CODE_COLLAB_V3_MAX_CONCURRENT_RPCS,
      async ({ rootId, cursor }) =>
        await input.client.runQuery(
          'browse',
          (ctx) => ({
            sessionId: input.sessionId,
            rootId,
            hostInstance: ctx.hostInstance,
            capabilityGeneration: ctx.capabilityGeneration,
            kind: 'search',
            q: boundedQuery,
            limit: rootLimit,
            ...(cursor === undefined ? {} : { cursor }),
          }),
          input.signal
        ),
      input.signal
    );
    if (isAbortError(input.signal)) return null;

    let abortAsContextMismatch = false;
    for (let i = 0; i < hopItems.length; i += 1) {
      const { rootId, cursor } = hopItems[i]!;
      const outcome = settled[i]!;
      if (outcome.status === 'rejected') {
        allRootsOk = false;
        delete nextCursorByRoot[rootId];
        if (!hasRejection) {
          hasRejection = true;
          firstRejection = outcome.reason;
        }
        continue;
      }
      const res = outcome.value;
      if (!res) {
        allRootsOk = false;
        delete nextCursorByRoot[rootId];
        continue;
      }
      if (res.status === 'error') {
        if (isContinuation && (res.code === 'permission_denied' || res.code === 'stale')) {
          return { status: 'error', code: res.code };
        }
        if (res.code === 'context_mismatch' && (isContinuation || cursor !== undefined)) {
          abortAsContextMismatch = true;
          break;
        }
        allRootsOk = false;
        firstError ??= res.code;
        delete nextCursorByRoot[rootId];
        continue;
      }
      if (res.status !== 'ok' || !('entries' in res)) {
        allRootsOk = false;
        delete nextCursorByRoot[rootId];
        continue;
      }

      anyRootSucceeded = true;
      const order = 'order' in res ? res.order : undefined;
      const rankProfile = 'rankProfile' in res ? res.rankProfile : undefined;
      if (order !== 'ranked' || typeof rankProfile !== 'string' || rankProfile.length === 0) {
        allRanked = false;
      } else {
        rankProfiles.add(rankProfile);
      }

      if (res.coverage === 'limited') {
        anyLimited = true;
        limitedReason ??= res.limitedReason;
      }

      let seenCursors = seenCursorsByRoot.get(rootId);
      if (!seenCursors) {
        seenCursors = new Set<string>();
        seenCursorsByRoot.set(rootId, seenCursors);
      }
      if (res.nextCursor && !seenCursors.has(res.nextCursor)) {
        seenCursors.add(res.nextCursor);
        nextCursorByRoot[rootId] = res.nextCursor;
      } else {
        delete nextCursorByRoot[rootId];
      }

      const hits = rootHits.get(rootId) ?? [];
      const fallbackHits = rootFallbackBuckets.get(rootId) ?? [];
      for (const raw of res.entries) {
        if (isItemTooLargeEntry(raw)) {
          anyLimited = true;
          limitedReason ??= 'item_too_large';
          continue;
        }
        if (!isSearchEntry(raw)) continue;
        const displayPath =
          rootId === MAIN_SESSION_FILE_ROOT_ID
            ? raw.path
            : toSessionFileDisplayPath(
                encodeSessionFilePath({ rootId, relativePath: raw.path }),
                input.mounts
              );
        hits.push({ rootId, relativePath: raw.path, displayPath, score: raw.score });
        fallbackHits.push({ displayPath, relativePath: raw.path });
        hitCount += 1;
      }
      rootHits.set(rootId, hits);
      rootFallbackBuckets.set(rootId, fallbackHits);
    }

    if (abortAsContextMismatch) {
      return { status: 'error', code: 'context_mismatch' };
    }

    const pendingRootIds = Object.keys(nextCursorByRoot) as CodeCollabV3RootId[];
    if (hitCount > 0 || pendingRootIds.length === 0 || hop >= maxEmptyPageHops) {
      break;
    }
    rootsThisHop = pendingRootIds.map((rootId) => ({
      rootId,
      cursor: nextCursorByRoot[rootId]!,
    }));
  }

  if (!anyRootSucceeded && anyRootAttempted) {
    if (firstError) return { status: 'error', code: firstError };
    if (hasRejection) throw firstRejection;
    return null;
  }

  const orderedRoots = allRootIds.filter((rootId) => rootHits.has(rootId));
  const comparableRanked = allRootsOk && allRanked && rankProfiles.size === 1;
  let mergedEntries: CodeCollabV3SearchHitEntry[];
  let mergedPaths: string[];

  if (comparableRanked) {
    const flat = orderedRoots.flatMap((rootId) => rootHits.get(rootId)!);
    flat.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const rootDiff = compareUtf8Bytes(left.rootId, right.rootId);
      if (rootDiff !== 0) return rootDiff;
      return compareUtf8Bytes(left.relativePath, right.relativePath);
    });
    const seen = new Set<string>();
    mergedEntries = [];
    mergedPaths = [];
    for (const hit of flat) {
      if (seen.has(hit.displayPath)) continue;
      seen.add(hit.displayPath);
      mergedEntries.push(hit);
      mergedPaths.push(hit.displayPath);
    }
  } else {
    const buckets = orderedRoots.map((rootId) => rootFallbackBuckets.get(rootId)!);
    mergedPaths = mergeMultiRootSearchResults(buckets, boundedQuery, hitCount);
    const hitByPath = new Map<string, CodeCollabV3SearchHitEntry>();
    for (const rootId of orderedRoots) {
      for (const hit of rootHits.get(rootId)!) {
        if (!hitByPath.has(hit.displayPath)) hitByPath.set(hit.displayPath, hit);
      }
    }
    mergedEntries = mergedPaths
      .map((p) => hitByPath.get(p))
      .filter((entry): entry is CodeCollabV3SearchHitEntry => entry !== undefined);
  }

  const hasMore = Object.keys(nextCursorByRoot).length > 0;
  const provisional = !comparableRanked || hasMore || anyLimited;
  const coverage: CodeCollabV3Coverage =
    anyLimited || !allRootsOk ? 'limited' : hasMore ? 'partial' : 'complete';
  const rankProfile = comparableRanked ? rankProfiles.values().next().value : undefined;

  return {
    status: 'ok',
    paths: mergedPaths,
    entries: mergedEntries,
    provisional,
    hasMore,
    cursorsByRoot: nextCursorByRoot,
    rankedComparable: comparableRanked,
    ...(rankProfile === undefined ? {} : { rankProfile }),
    coverage,
    ...(limitedReason === undefined ? {} : { limitedReason }),
  };
}

/**
 * Splits `check` request paths by count and actual JSON-serialized byte length
 * (including JSON string escaping, envelope fields, and commas), bounded below
 * `CODE_COLLAB_V3_MAX_MESSAGE_BYTES`.
 */
export function splitV3CheckPathsByJsonBytes(input: {
  readonly paths: readonly string[];
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly maxCount?: number;
  readonly maxJsonBytes?: number;
}): string[][] {
  const maxCount = input.maxCount ?? CODE_COLLAB_V3_MAX_CHECK_PATHS;
  const maxJsonBytes = input.maxJsonBytes ?? CODE_COLLAB_V3_MAX_CHECK_JSON_BATCH_BYTES;
  const envelopeOverhead = measureCodeCollabV3MessageBytes({
    sessionId: input.sessionId,
    rootId: input.rootId,
    hostInstance: '0'.repeat(32),
    capabilityGeneration: Number.MAX_SAFE_INTEGER,
    kind: 'check',
    cursor: 'x'.repeat(256),
    paths: [] as string[],
  });

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentJsonBytes = envelopeOverhead;

  for (const path of input.paths) {
    const encodedElementBytes = codeCollabV3Utf8ByteLength(JSON.stringify(path));
    const separatorBytes = current.length > 0 ? 1 : 0;
    const nextBytes = currentJsonBytes + separatorBytes + encodedElementBytes;
    if (
      current.length > 0 &&
      (current.length >= maxCount ||
        nextBytes > maxJsonBytes ||
        nextBytes > CODE_COLLAB_V3_MAX_MESSAGE_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentJsonBytes = envelopeOverhead;
    }
    current.push(path);
    currentJsonBytes += (current.length > 1 ? 1 : 0) + encodedElementBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function checkV3MultiRootSessionPaths(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly paths: readonly string[];
  readonly mounts: SessionFileRootMounts;
  readonly signal?: AbortSignal;
  readonly onRootError?: (rootId: CodeCollabV3RootId, error: unknown) => void;
}): Promise<MultiRootPathCheckResult> {
  if (input.paths.length === 0) {
    return { existing: [], directories: [], checkedMissing: [], anyOk: true, firstError: null };
  }

  const byRoot = new Map<
    CodeCollabV3RootId,
    { readonly requestPaths: string[]; readonly displayByRequest: Map<string, string[]> }
  >();
  for (const displayPath of input.paths) {
    const target =
      input.mounts.length === 0
        ? { rootId: MAIN_SESSION_FILE_ROOT_ID as CodeCollabV3RootId, path: displayPath }
        : (() => {
            const routed = toSessionFileRequestPath(displayPath, input.mounts);
            return {
              rootId: (routed.rootId ?? MAIN_SESSION_FILE_ROOT_ID) as CodeCollabV3RootId,
              path: routed.path,
            };
          })();
    if (!CodeCollabV3RelativePathSchema.safeParse(target.path).success) {
      continue;
    }
    let group = byRoot.get(target.rootId);
    if (!group) {
      group = { requestPaths: [], displayByRequest: new Map() };
      byRoot.set(target.rootId, group);
    }
    let list = group.displayByRequest.get(target.path);
    if (!list) {
      list = [];
      group.displayByRequest.set(target.path, list);
      group.requestPaths.push(target.path);
    }
    list.push(displayPath);
  }

  const existing: string[] = [];
  const directories: string[] = [];
  const checkedMissing: string[] = [];
  let anyOk = false;
  let firstErrorCode: CodeCollabV3ErrorCode | null = null;

  const runChunk = async (
    rootId: CodeCollabV3RootId,
    displayByRequest: Map<string, string[]>,
    chunk: readonly string[]
  ): Promise<void> => {
    if (isAbortError(input.signal) || chunk.length === 0) return;
    let cursor: string | undefined;
    let restartedForMismatch = false;
    const seenCursors = new Set<string>();
    for (let page = 0; page < CODE_COLLAB_V3_MAX_CHECK_CURSOR_PAGES; page += 1) {
      if (isAbortError(input.signal)) return;
      const response = await input.client.runQuery(
        'browse',
        (ctx) => ({
          sessionId: input.sessionId,
          rootId,
          hostInstance: ctx.hostInstance,
          capabilityGeneration: ctx.capabilityGeneration,
          kind: 'check',
          paths: [...chunk],
          ...(cursor === undefined ? {} : { cursor }),
        }),
        input.signal
      );
      if (!response) return;
      if (response.status === 'error') {
        if (response.code === 'context_mismatch' && cursor !== undefined && !restartedForMismatch) {
          restartedForMismatch = true;
          cursor = undefined;
          seenCursors.clear();
          page = -1;
          continue;
        }
        if (response.code === 'budget_too_small' && chunk.length > 1 && cursor === undefined) {
          const mid = Math.ceil(chunk.length / 2);
          await runChunk(rootId, displayByRequest, chunk.slice(0, mid));
          await runChunk(rootId, displayByRequest, chunk.slice(mid));
          return;
        }
        firstErrorCode ??= response.code;
        return;
      }
      if (response.status !== 'ok' || !('entries' in response)) return;
      anyOk = true;
      for (const raw of response.entries) {
        if (isItemTooLargeEntry(raw) || !isCheckEntry(raw)) continue;
        const reqPath = chunk[raw.index];
        if (reqPath === undefined) continue;
        const displayPaths = displayByRequest.get(reqPath) ?? [];
        if (raw.kind === 'file' || raw.kind === 'dir') {
          for (const displayPath of displayPaths) existing.push(displayPath);
          if (raw.kind === 'dir') {
            for (const displayPath of displayPaths) directories.push(displayPath);
          }
        } else if (raw.kind === 'missing') {
          for (const displayPath of displayPaths) checkedMissing.push(displayPath);
        }
      }
      if (!response.nextCursor || seenCursors.has(response.nextCursor)) break;
      seenCursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
  };

  type ChunkWork = {
    readonly rootId: CodeCollabV3RootId;
    readonly displayByRequest: Map<string, string[]>;
    readonly chunk: readonly string[];
  };
  const workItems: ChunkWork[] = [];
  for (const [rootId, group] of byRoot) {
    const chunks = splitV3CheckPathsByJsonBytes({
      paths: group.requestPaths,
      sessionId: input.sessionId,
      rootId,
    });
    for (const chunk of chunks) {
      workItems.push({ rootId, displayByRequest: group.displayByRequest, chunk });
    }
  }

  await runWithConcurrency(
    workItems,
    CODE_COLLAB_V3_MAX_CONCURRENT_RPCS,
    async (item) => {
      try {
        await runChunk(item.rootId, item.displayByRequest, item.chunk);
      } catch (error: unknown) {
        input.onRootError?.(item.rootId, error);
      }
    },
    input.signal
  );

  return {
    existing,
    directories,
    checkedMissing,
    anyOk,
    firstError:
      firstErrorCode === null
        ? null
        : { status: 'error', code: 'transient_io', message: firstErrorCode },
  };
}

function toDisplayDiffPath(
  rootId: CodeCollabV3RootId,
  relativePath: string,
  mounts: SessionFileRootMounts
): string {
  if (rootId === MAIN_SESSION_FILE_ROOT_ID) return relativePath;
  return toSessionFileDisplayPath(encodeSessionFilePath({ rootId, relativePath }), mounts);
}

export async function fetchV3MultiRootDiffPage(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly source: CodeCollabV3DiffRequest['source'];
  readonly mounts: SessionFileRootMounts;
  readonly existingRoots?: ReadonlyMap<CodeCollabV3RootId, CodeCollabV3RootDiffSnapshot>;
  readonly mode: 'initial' | 'revalidate' | 'load_more';
  readonly limit?: number;
  readonly signal?: AbortSignal;
}): Promise<CodeCollabV3MultiRootDiffPageResult> {
  const limit = Math.min(
    Math.max(1, input.limit ?? CODE_COLLAB_V3_DEFAULT_LIMIT),
    CODE_COLLAB_V3_MAX_LIMIT
  );
  const allRootIds: CodeCollabV3RootId[] = [
    MAIN_SESSION_FILE_ROOT_ID,
    ...input.mounts.map((mount) => mount.rootId as CodeCollabV3RootId),
  ];

  const targetRootIds =
    input.mode === 'load_more' && input.existingRoots
      ? allRootIds.filter((rootId) => {
          const prev = input.existingRoots?.get(rootId);
          return prev !== undefined && prev.nextCursor !== null;
        })
      : allRootIds;

  if (targetRootIds.length === 0 && input.mode === 'load_more' && input.existingRoots) {
    return buildCombinedDiffResult(
      input.existingRoots,
      input.existingRoots.size !== allRootIds.length
    );
  }

  const settled = await runWithConcurrency(
    targetRootIds,
    CODE_COLLAB_V3_MAX_CONCURRENT_RPCS,
    async (rootId) => {
      const prev = input.existingRoots?.get(rootId);
      const cursor = input.mode === 'load_more' ? (prev?.nextCursor ?? undefined) : undefined;
      const ifRevision =
        input.mode === 'revalidate' && cursor === undefined ? prev?.revision : undefined;
      const send = async (rev: string | undefined) =>
        await input.client.runDiff(
          'diffList',
          (ctx) => ({
            sessionId: input.sessionId,
            rootId,
            hostInstance: ctx.hostInstance,
            capabilityGeneration: ctx.capabilityGeneration,
            source: input.source,
            limit,
            ...(cursor === undefined ? {} : { cursor }),
            ...(cursor === undefined && rev !== undefined ? { ifRevision: rev } : {}),
          }),
          input.signal
        );
      let res = await send(ifRevision);
      if (
        res?.status === 'error' &&
        res.code === 'stale' &&
        cursor === undefined &&
        ifRevision !== undefined
      ) {
        res = await send(undefined);
      }
      return { rootId, res };
    },
    input.signal
  );
  if (isAbortError(input.signal)) return null;

  const nextPerRoot = new Map<CodeCollabV3RootId, CodeCollabV3RootDiffSnapshot>(
    input.mode === 'load_more' && input.existingRoots ? input.existingRoots : []
  );
  let allUnchanged = input.mode === 'revalidate' && targetRootIds.length > 0;
  let anySucceeded = false;
  let hasPartialRootFailure = false;
  let firstError: CodeCollabV3ErrorCode | null = null;
  let firstRejection: unknown = undefined;
  let hasRejection = false;

  for (let i = 0; i < targetRootIds.length; i += 1) {
    const rootId = targetRootIds[i]!;
    const outcome = settled[i]!;
    if (outcome.status === 'rejected') {
      allUnchanged = false;
      hasPartialRootFailure = true;
      if (!hasRejection) {
        hasRejection = true;
        firstRejection = outcome.reason;
      }
      continue;
    }
    const res = outcome.value.res;
    if (!res) {
      allUnchanged = false;
      hasPartialRootFailure = true;
      continue;
    }
    if (res.status === 'unchanged') {
      anySucceeded = true;
      const prev = input.existingRoots?.get(rootId);
      if (prev) {
        nextPerRoot.set(rootId, { ...prev, revision: res.revision });
      }
      continue;
    }
    allUnchanged = false;
    if (res.status === 'error') {
      if (res.code === 'context_mismatch' || (res.code === 'stale' && input.mode === 'load_more')) {
        return { status: 'error', code: res.code };
      }
      if (res.code === 'permission_denied' || res.code === 'turn_unavailable') {
        nextPerRoot.delete(rootId);
        firstError = res.code;
      }
      firstError ??= res.code;
      hasPartialRootFailure = true;
      continue;
    }

    if (res.status !== 'ok' || !('entries' in res)) {
      hasPartialRootFailure = true;
      continue;
    }

    anySucceeded = true;
    const prev = input.mode === 'load_more' ? input.existingRoots?.get(rootId) : undefined;
    if (
      prev &&
      (prev.comparisonId !== res.comparisonId ||
        prev.revision !== res.revision ||
        (res.nextCursor !== null && prev.nextCursor === res.nextCursor))
    ) {
      return { status: 'error', code: 'stale' };
    }
    const accumulatedEntries: CodeCollabV3DiffListEntry[] = prev ? [...prev.entries] : [];
    const seenPaths = new Set(accumulatedEntries.map((entry) => entry.path));
    let hasItemTooLarge = prev?.hasItemTooLarge ?? false;

    for (const raw of res.entries) {
      if (isItemTooLargeEntry(raw)) {
        hasItemTooLarge = true;
        continue;
      }
      if (!isDiffEntry(raw)) continue;
      const displayPath = toDisplayDiffPath(rootId, raw.path, input.mounts);
      if (seenPaths.has(displayPath)) continue;
      seenPaths.add(displayPath);
      const previousPath =
        raw.previousPath === undefined
          ? undefined
          : toDisplayDiffPath(rootId, raw.previousPath, input.mounts);
      accumulatedEntries.push({
        path: displayPath,
        ...(previousPath === undefined ? {} : { previousPath }),
        status: raw.status,
        ...(raw.add === undefined ? {} : { add: raw.add }),
        ...(raw.del === undefined ? {} : { del: raw.del }),
        ...(raw.version === undefined ? {} : { version: raw.version }),
        comparisonId: res.comparisonId,
        rootId,
      });
    }

    const effectiveCoverage: CodeCollabV3Coverage =
      res.coverage === 'complete' && !hasItemTooLarge
        ? 'complete'
        : hasItemTooLarge && res.coverage !== 'partial'
          ? 'limited'
          : res.coverage;

    nextPerRoot.set(rootId, {
      rootId,
      revision: res.revision,
      comparisonId: res.comparisonId,
      ...(res.base === undefined && prev?.base === undefined
        ? {}
        : { base: res.base ?? prev?.base }),
      nextCursor: res.nextCursor,
      coverage: effectiveCoverage,
      ...(res.limitedReason === undefined && prev?.limitedReason === undefined && !hasItemTooLarge
        ? {}
        : { limitedReason: res.limitedReason ?? prev?.limitedReason ?? 'item_too_large' }),
      consistency: res.consistency,
      entries: accumulatedEntries,
      hasItemTooLarge,
    });
  }

  if (allUnchanged && input.mode === 'revalidate') {
    return { status: 'unchanged' };
  }
  if (!anySucceeded && nextPerRoot.size === 0) {
    if (firstError) return { status: 'error', code: firstError };
    if (hasRejection) throw firstRejection;
    return null;
  }

  return buildCombinedDiffResult(
    nextPerRoot,
    hasPartialRootFailure || nextPerRoot.size !== allRootIds.length
  );
}

function buildCombinedDiffResult(
  perRoot: ReadonlyMap<CodeCollabV3RootId, CodeCollabV3RootDiffSnapshot>,
  hasPartialRootFailure: boolean
): Extract<CodeCollabV3MultiRootDiffPageResult, { status: 'ok' }> {
  const entries: CodeCollabV3DiffListEntry[] = [];
  let hasMore = false;
  let allComplete = !hasPartialRootFailure;
  let anyLimited = hasPartialRootFailure;
  let limitedReason: string | undefined;
  let base: string | undefined;

  for (const snapshot of perRoot.values()) {
    if (snapshot.rootId === MAIN_SESSION_FILE_ROOT_ID && snapshot.base !== undefined) {
      base = snapshot.base;
    } else if (base === undefined && snapshot.base !== undefined) {
      base = snapshot.base;
    }
    if (snapshot.nextCursor !== null) {
      hasMore = true;
      allComplete = false;
    }
    if (snapshot.coverage !== 'complete' || snapshot.hasItemTooLarge) {
      allComplete = false;
      if (snapshot.coverage === 'limited' || snapshot.hasItemTooLarge) {
        anyLimited = true;
        limitedReason ??= snapshot.limitedReason;
      }
    }
    for (const entry of snapshot.entries) {
      entries.push(entry);
    }
  }

  entries.sort((left, right) => left.path.localeCompare(right.path));
  const coverage: CodeCollabV3Coverage = anyLimited
    ? 'limited'
    : hasMore || !allComplete
      ? 'partial'
      : 'complete';

  return {
    status: 'ok',
    ...(base === undefined ? {} : { base }),
    entries,
    perRoot,
    hasMore,
    isComplete: allComplete && !hasMore,
    coverage,
    ...(limitedReason === undefined ? {} : { limitedReason }),
    hasPartialRootFailure,
  };
}

export function v3DiffEntryToChangeEntry(
  entry: CodeCollabV3DiffListEntry,
  sourceState: CodeCollabFileSourceState
): SessionFileChangeEntry {
  const kind: CodeCollabFileKind =
    entry.status === 'binary' ? 'binary' : entry.status === 'missing' ? 'deleted' : 'text';
  return {
    path: entry.path,
    fileId: entry.path,
    ...(entry.previousPath === undefined ? {} : { oldPath: entry.previousPath }),
    kind,
    sourceState,
    ...(entry.add === undefined ? {} : { add: entry.add }),
    ...(entry.del === undefined ? {} : { del: entry.del }),
  };
}

export function v3DiffEntryToAllChangesEntry(
  entry: CodeCollabV3DiffListEntry
): SessionFileAllChangesDiffEntry {
  const kind: CodeCollabFileKind =
    entry.status === 'binary' ? 'binary' : entry.status === 'missing' ? 'deleted' : 'text';
  const stats = {
    ...(entry.add === undefined ? {} : { add: entry.add }),
    ...(entry.del === undefined ? {} : { del: entry.del }),
  };
  let diff: SessionFileAllChangesDiffEntry['diff'];
  if (entry.status === 'ok') {
    diff = {
      status: 'deferred',
      ...(entry.version === undefined
        ? {}
        : { contentKey: JSON.stringify([entry.comparisonId, entry.version]) }),
    };
  } else if (entry.status === 'binary') {
    diff = {
      status: 'ready',
      path: entry.path,
      oldSnapshot: { kind: 'binary' },
      newSnapshot: { kind: 'binary' },
    } satisfies SessionFileDiffResult;
  } else if (entry.status === 'too_large') {
    diff = {
      status: 'ready',
      path: entry.path,
      oldSnapshot: { kind: 'unavailable', reason: 'text-too-large' },
      newSnapshot: { kind: 'unavailable', reason: 'text-too-large' },
    } satisfies SessionFileDiffResult;
  } else if (entry.status === 'missing') {
    diff = {
      status: 'unavailable',
      path: entry.path,
      reason: 'deleted',
      messageCode: 'file-missing',
      message: 'File was missing during diff inspection.',
    };
  } else {
    diff = {
      status: 'unavailable',
      path: entry.path,
      reason: 'metadata-only',
      messageCode: 'diff-unavailable',
      message: 'Diff is unavailable for this file.',
    };
  }
  return {
    path: entry.path,
    kind,
    ...stats,
    diff,
  };
}
