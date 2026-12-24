import { RepoRpcError, type RoomKey, type SubscriptionHandle } from '@loro-dev/loro-repo-client';
import { Identity, StoreError, type ParentRef } from '@loro-dev/roost';
import {
  forgetNativeRoostStream,
  isNativeNamespaceCloudSynced,
  isNativeNamespaceReceiveHalted,
  nativeNamespaceRemote,
  nativeRoomEncryption,
  nativeWriteOptions,
  onNativeNamespaceReceiveHalt,
  onNativeNamespaceWipe,
  recordNativeRoostStream,
  withNativeWriter,
  type NativeRoostBatchWrite,
  type NativeRoostBatchWriteOp,
  type NativeRoostFieldSelector,
  type NativeRoostParentRef,
  type NativeRoostPathSegment,
  type NativeRoostOwner,
  type NativeRoostRepoClient,
  type NativeRoostV04Query,
} from './native-repo';

export type NativeRoostUpdateRef = { turnId: Uint8Array; seq: bigint };
export type NativeRoostHeader = {
  turnId: Uint8Array;
  owner: Uint8Array;
  parents: ParentRef[];
  nextSeq: bigint;
  sealed: Uint8Array | null;
  hashVerified: boolean;
  bodyVerified: boolean;
};
export type NativeRoostTurn = NativeRoostHeader & { contentJson: string };
export type NativeRoostReadResult<T> =
  | { kind: 'found'; turn: T }
  | { kind: 'notFound'; turnId: Uint8Array }
  | { kind: 'incomplete'; turnId: Uint8Array; prefix: T | null };
export type NativeRoostPath = ({ key: string } | { index: bigint })[];
export type NativeRoostFieldSelectorInput = {
  path: NativeRoostPath;
  jsonPath?: NativeRoostPath;
  info?: boolean;
};
export type NativeRoostFieldReadResult =
  | { state: 'missing' }
  | { state: 'ready'; contentJson: string };
export type NativeRoostContentOp =
  | { kind: 'set'; path: NativeRoostPath; contentJson: string }
  | { kind: 'remove'; path: NativeRoostPath }
  | { kind: 'appendText'; path: NativeRoostPath; text: string }
  | {
      kind: 'spliceText';
      path: NativeRoostPath;
      index: bigint;
      delete: bigint;
      text: string;
    }
  | {
      kind: 'spliceArray';
      path: NativeRoostPath;
      index: bigint;
      delete: bigint;
      valuesJson: string;
    };
export type NativeRoostWrite =
  | { kind: 'create'; parents: ParentRef[]; contentJson: string }
  | {
      kind: 'createOnce';
      key: Uint8Array;
      parents: ParentRef[];
      contentJson: string;
    }
  | {
      kind: 'edit';
      turnId: Uint8Array;
      expectedNextSeq: bigint;
      ops: NativeRoostContentOp[];
    }
  | {
      kind: 'editOnce';
      key: Uint8Array;
      expectedNextSeq: bigint;
      ops: NativeRoostContentOp[];
    }
  | { kind: 'seal'; turnId: Uint8Array; expectedNextSeq: bigint }
  | { kind: 'sealOnce'; key: Uint8Array; expectedNextSeq: bigint };
export type NativeRoostStreamIndexKey = { table: string; key: Uint8Array };
export type NativeRoostStreamIndexEntry = NativeRoostStreamIndexKey & { value: Uint8Array | null };
export type NativeRoostStreamIndexPut = NativeRoostStreamIndexKey & {
  value: Uint8Array;
  onceKey?: Uint8Array;
  emitEvent?: boolean;
};
export type NativeRoostEventRecord = {
  cursor: bigint;
  event:
    | { kind: 'changed'; update: NativeRoostUpdateRef; origin: 'local' | 'remote' }
    | { kind: 'indexChanged'; table: string; key: Uint8Array }
    | { kind: 'rejected'; digest: Uint8Array; reason: string };
};
export type NativeRoostRequestOptions = { signal?: AbortSignal };
export type NativeRoostStreamCommitMetadata = { before: bigint; value: Uint8Array };
export type NativeRoostCommitMetadataPage = {
  through: bigint;
  records: (NativeRoostStreamCommitMetadata & { through: bigint })[];
};
export type NativeRoostPurgeOptions = {
  keepIndexTables?: string[];
  forgetRemotes?: Uint8Array[];
};
export type NativeRoostPurgeReport = {
  spacesDropped: bigint;
  syncScopesCleared: bigint;
  scrubbed: boolean;
};

const MAX_TURNS_BATCH = 256;
const MAX_INDEX_READ_KEYS = 1001;
const MAX_EVENTS_PAGE = 256;
const MAX_HEADERS_PAGE = 256;
const MAX_INDEX_SCAN_PAGE = 1001;
const MAX_COMMIT_META_PAGE = 256;
const DEFAULT_SYNC_TIMEOUT_MS = 10_000;
const SUB_RETRY_FIRST_MS = 100;
const SUB_RETRY_MAX_MS = 2_000;

const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));
const toB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const fromB64 = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'base64'));

export const roostRoomKey = (id: string): RoomKey => ({ kind: 'roost_stream', id });

/**
 * Returns whether a `blockedRooms` entry affects this connection's view of `streamId`.
 * Open-direction blocks affect every reader; seal-direction blocks attributed to a
 * different shared-host writer do not block this connection's own writer.
 */
export function isLocalRoostRoomBlocked(
  blocked: {
    readonly room: { readonly kind: string; readonly id: string };
    readonly direction: 'open' | 'seal';
    readonly writer?: string | null;
  },
  streamId: string,
  localWriter: string | undefined
): boolean {
  if (blocked.room.kind !== 'roost_stream' || blocked.room.id !== streamId) {
    return false;
  }
  if (
    blocked.direction === 'seal' &&
    typeof localWriter === 'string' &&
    localWriter.length > 0 &&
    typeof blocked.writer === 'string' &&
    blocked.writer.length > 0 &&
    blocked.writer !== localWriter
  ) {
    return false;
  }
  return true;
}

function isRepoRpcErrorLike(
  error: unknown
): error is Error & { readonly code: string; readonly detail?: unknown } {
  return (
    error instanceof RepoRpcError ||
    (error instanceof Error &&
      error.name === 'RepoRpcError' &&
      typeof (error as { code?: unknown }).code === 'string')
  );
}

function translateRoostError(error: unknown): never {
  if (isRepoRpcErrorLike(error)) {
    const text = `${error.message} ${typeof error.detail === 'string' ? error.detail : ''}`;
    if (text.includes('roost:stale')) throw new StoreError('stale', error.message);
    if (text.includes('roost:conflict')) throw new StoreError('conflict', error.message);
    if (text.includes('roost:sealed')) throw new StoreError('sealed', error.message);
    if (text.includes('roost:pending')) throw new StoreError('pending', error.message);
    if (text.includes('roost:unauthorized')) throw new StoreError('unauthorized', error.message);
    if (text.includes('roost:invalid') || error.code === 'invalid_patch') {
      throw new StoreError('invalid', error.message);
    }
  }
  throw error;
}

const isRoomNotFound = (error: unknown): boolean =>
  isRepoRpcErrorLike(error) && error.code === 'room_not_found';

function convertPath(path: NativeRoostPath): NativeRoostPathSegment[] {
  return path.map((segment) => ('key' in segment ? segment.key : Number(segment.index)));
}

function convertParents(parents: readonly ParentRef[]): NativeRoostParentRef[] {
  return parents.map((parent) => ({
    id: bytesToHex(parent.id),
    hashHex: bytesToHex(parent.hash),
  }));
}

function convertFieldSelector(selector: NativeRoostFieldSelectorInput): NativeRoostFieldSelector {
  return {
    path: convertPath(selector.path),
    ...(selector.jsonPath ? { json_path: convertPath(selector.jsonPath) } : {}),
    ...(selector.info !== undefined ? { info: selector.info } : {}),
  };
}

function convertContentOp(op: NativeRoostContentOp): NativeRoostBatchWriteOp {
  switch (op.kind) {
    case 'set':
      return { op: 'set', path: convertPath(op.path), valueJson: op.contentJson };
    case 'remove':
      return { op: 'remove', path: convertPath(op.path) };
    case 'appendText':
      return { op: 'append_text', path: convertPath(op.path), text: op.text };
    case 'spliceText':
      return {
        op: 'splice_text',
        path: convertPath(op.path),
        index: Number(op.index),
        delete: Number(op.delete),
        text: op.text,
      };
    case 'spliceArray':
      return {
        op: 'splice_array',
        path: convertPath(op.path),
        index: Number(op.index),
        delete: Number(op.delete),
        valuesJson: op.valuesJson,
      };
  }
}

function convertWrite(write: NativeRoostWrite): NativeRoostBatchWrite {
  switch (write.kind) {
    case 'create':
      return {
        kind: 'create',
        parents: convertParents(write.parents),
        contentJson: write.contentJson,
      };
    case 'createOnce':
      return {
        kind: 'create_once',
        key: write.key,
        parents: convertParents(write.parents),
        contentJson: write.contentJson,
      };
    case 'edit':
      return {
        kind: 'edit',
        turnIdHex: bytesToHex(write.turnId),
        expectedNextSeq: Number(write.expectedNextSeq),
        ops: write.ops.map(convertContentOp),
      };
    case 'editOnce':
      return {
        kind: 'edit_once',
        key: write.key,
        expectedNextSeq: Number(write.expectedNextSeq),
        ops: write.ops.map(convertContentOp),
      };
    case 'seal':
      return {
        kind: 'seal',
        turnIdHex: bytesToHex(write.turnId),
        expectedNextSeq: Number(write.expectedNextSeq),
      };
    case 'sealOnce':
      return {
        kind: 'seal_once',
        key: write.key,
        expectedNextSeq: Number(write.expectedNextSeq),
      };
  }
}

type RawParent = { readonly id: string; readonly hash: string };
type RawHeader = {
  readonly turn_id: string;
  readonly owner: string;
  readonly parents: readonly RawParent[];
  readonly next_seq: string;
  readonly sealed: boolean;
  readonly sealed_hash: string | null;
  readonly hash_verified: boolean;
  readonly body_verified: boolean;
};
type RawTurn = RawHeader & { readonly content_json: string };
type RawHeaderResult =
  | { readonly status: 'found'; readonly header: RawHeader }
  | { readonly status: 'not_found'; readonly turn_id: string }
  | { readonly status: 'incomplete'; readonly turn_id: string; readonly header: RawHeader | null };
type RawTurnResult =
  | { readonly status: 'found'; readonly turn: RawTurn }
  | { readonly status: 'not_found'; readonly turn_id: string }
  | { readonly status: 'incomplete'; readonly turn_id: string; readonly turn: RawTurn | null };
type RawFieldResult =
  | { readonly state: 'missing' }
  | { readonly state: 'ready'; readonly content_json: string };
type RawEventRecord = {
  readonly cursor: string;
  readonly change:
    | {
        readonly kind: 'changed';
        readonly turn_id: string;
        readonly seq: string;
        readonly origin: 'local' | 'remote';
      }
    | { readonly kind: 'index_changed'; readonly table: string; readonly key_b64: string }
    | { readonly kind: 'rejected'; readonly digest: string; readonly reason: string };
};

function parseHeader(raw: RawHeader): NativeRoostHeader {
  return {
    turnId: hexToBytes(raw.turn_id),
    owner: hexToBytes(raw.owner),
    parents: raw.parents.map((parent) => ({
      id: hexToBytes(parent.id),
      hash: hexToBytes(parent.hash),
    })),
    nextSeq: BigInt(raw.next_seq),
    sealed: raw.sealed_hash ? hexToBytes(raw.sealed_hash) : null,
    hashVerified: raw.hash_verified,
    bodyVerified: raw.body_verified,
  };
}

function parseTurn(raw: RawTurn): NativeRoostTurn {
  return {
    ...parseHeader(raw),
    contentJson: raw.content_json,
  };
}

function parseHeaderResult(raw: RawHeaderResult): NativeRoostReadResult<NativeRoostHeader> {
  if (raw.status === 'found') return { kind: 'found', turn: parseHeader(raw.header) };
  if (raw.status === 'not_found') return { kind: 'notFound', turnId: hexToBytes(raw.turn_id) };
  return {
    kind: 'incomplete',
    turnId: hexToBytes(raw.turn_id),
    prefix: raw.header ? parseHeader(raw.header) : null,
  };
}

function parseTurnResult(raw: RawTurnResult): NativeRoostReadResult<NativeRoostTurn> {
  if (raw.status === 'found') return { kind: 'found', turn: parseTurn(raw.turn) };
  if (raw.status === 'not_found') return { kind: 'notFound', turnId: hexToBytes(raw.turn_id) };
  return {
    kind: 'incomplete',
    turnId: hexToBytes(raw.turn_id),
    prefix: raw.turn ? parseTurn(raw.turn) : null,
  };
}

function parseFieldResult(raw: RawFieldResult): NativeRoostFieldReadResult {
  if (raw.state === 'missing') return { state: 'missing' };
  return { state: 'ready', contentJson: raw.content_json };
}

function unwrapQueryData<T>(value: unknown): T {
  const envelope = value as { readonly data?: T } | null | undefined;
  if (!envelope || typeof envelope !== 'object' || !('data' in envelope)) {
    throw new Error('Invalid native Roost query response envelope');
  }
  return envelope.data as T;
}

function unsupportedExplicitSync(method: string): never {
  throw new Error(
    `Native loro-repo engine owns Roost sync; explicit JS sync method "${method}" is unavailable`
  );
}

/**
 * The owner that wire v1 derived from a stored Ed25519 seed. Hosts keep that seed on disk so their
 * earlier turns stay theirs and an older build can still open the same data.
 */
export const nativeRoostOwnerFromLegacySeed = (seed: Uint8Array): NativeRoostOwner => ({
  ownerId: Identity.fromLegacySeed(seed).owner(),
});

export class RepoRoostNodeStream {
  readonly fieldReads = true;
  readonly exclusiveBatches = true;
  private readonly room: RoomKey;

  constructor(
    private readonly client: NativeRoostRepoClient,
    private readonly namespace: string,
    readonly streamId: string,
    private readonly writerOwner: NativeRoostOwner,
    private readonly closeSignal: AbortSignal,
    private readonly ensureRoom: (forceRecreate?: boolean) => Promise<void>,
    private readonly isClosedOrHalted: () => 'closed' | 'halted' | null,
    private readonly trackOp: <T>(work: () => Promise<T>) => Promise<T>,
    private readonly onBeforePurge: () => Promise<void>,
    private readonly onPurged: () => void
  ) {
    this.room = roostRoomKey(streamId);
  }

  private assertOpen(): void {
    const state = this.isClosedOrHalted();
    if (state === 'closed') {
      throw new StoreError(
        'closed',
        `Native Roost adapter is closed for namespace ${this.namespace}`
      );
    }
    if (state === 'halted') {
      throw new StoreError(
        'closed',
        `Native Roost namespace ${this.namespace} is halted for receive`
      );
    }
  }

  private async runWithRoom<T>(
    options: NativeRoostRequestOptions | undefined,
    operation: () => Promise<T>
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    this.assertOpen();
    await this.ensureRoom(false);
    options?.signal?.throwIfAborted();
    this.assertOpen();
    try {
      return await operation();
    } catch (error) {
      if (isRoomNotFound(error)) {
        this.assertOpen();
        await this.ensureRoom(true);
        options?.signal?.throwIfAborted();
        this.assertOpen();
        try {
          return await operation();
        } catch (retryError) {
          translateRoostError(retryError);
        }
      }
      translateRoostError(error);
    }
  }

  private async query<T>(
    query: NativeRoostV04Query,
    options?: NativeRoostRequestOptions
  ): Promise<T> {
    const response = await this.runWithRoom(options, () =>
      this.trackOp(() => this.client.roostRead(this.namespace, this.room, query))
    );
    return unwrapQueryData<T>(response.value);
  }

  sync(): never {
    unsupportedExplicitSync('sync');
  }

  async create(
    parents: ParentRef[],
    contentJson: string,
    options?: NativeRoostRequestOptions
  ): Promise<{ updates: NativeRoostUpdateRef[] }> {
    const res = await this.writeBatch([{ kind: 'create', parents, contentJson }], options);
    return { updates: res.updates };
  }

  async createOnce(
    key: Uint8Array,
    parents: ParentRef[],
    contentJson: string,
    options?: NativeRoostRequestOptions & { expectedEventCursor?: bigint }
  ): Promise<{ turnId: Uint8Array; created: boolean }> {
    const res = await this.writeBatchRaw([{ kind: 'createOnce', key, parents, contentJson }], {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.expectedEventCursor !== undefined
        ? { expectedEventCursor: options.expectedEventCursor }
        : {}),
    });
    const once = res.onceResults?.[0];
    if (once && once.turnIdHex.length === 32) {
      return { turnId: hexToBytes(once.turnIdHex), created: once.created };
    }
    const created = res.updates.find((update) => update.seq === 0n);
    if (created) return { turnId: created.turnId, created: true };
    throw new Error('Native Roost createOnce replay did not resolve an existing turn id');
  }

  async edit(
    turnId: Uint8Array,
    expectedNextSeq: bigint,
    ops: NativeRoostContentOp[],
    options?: NativeRoostRequestOptions
  ): Promise<{ updates: NativeRoostUpdateRef[] }> {
    const res = await this.writeBatch([{ kind: 'edit', turnId, expectedNextSeq, ops }], options);
    return { updates: res.updates };
  }

  async seal(
    turnId: Uint8Array,
    expectedNextSeq: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<{ updates: NativeRoostUpdateRef[] }> {
    const res = await this.writeBatch([{ kind: 'seal', turnId, expectedNextSeq }], options);
    return { updates: res.updates };
  }

  private async writeBatchRaw(
    writes: NativeRoostWrite[],
    options?: NativeRoostRequestOptions & {
      requireLocalInterval?: boolean;
      indexPuts?: NativeRoostStreamIndexPut[];
      expectedEventCursor?: bigint;
      expectedIndexes?: NativeRoostStreamIndexEntry[];
      receiptChecks?: NativeRoostStreamIndexEntry[];
      commitMetadata?: { scope: Uint8Array; value: Uint8Array };
      derivedIndexes?: {
        through: bigint;
        indexPuts: Array<NativeRoostStreamIndexKey & { value: Uint8Array }>;
      };
    }
  ) {
    const convertedWrites = writes.map(convertWrite);
    const hasTurnWrites = convertedWrites.length > 0;
    const writeSignal = options?.signal
      ? AbortSignal.any([this.closeSignal, options.signal])
      : this.closeSignal;
    const executeWrite = () =>
      this.trackOp(() => {
        this.assertOpen();
        const writerOpt = hasTurnWrites ? nativeWriteOptions(this.client, this.namespace) : {};
        return this.client.roostWriteBatch(
          this.namespace,
          this.room,
          this.writerOwner,
          convertedWrites,
          {
            ...(options?.indexPuts?.length ? { indexPuts: options.indexPuts } : {}),
            ...(options?.expectedEventCursor !== undefined
              ? { expectedEventCursor: options.expectedEventCursor.toString() }
              : {}),
            ...(options?.expectedIndexes?.length
              ? { expectedIndexes: options.expectedIndexes }
              : {}),
            ...(options?.receiptChecks?.length ? { receiptChecks: options.receiptChecks } : {}),
            ...(options?.commitMetadata ? { commitMetadata: options.commitMetadata } : {}),
            ...(options?.derivedIndexes
              ? {
                  derivedIndexes: {
                    through: options.derivedIndexes.through.toString(),
                    puts: options.derivedIndexes.indexPuts,
                  },
                }
              : {}),
            ...(options?.requireLocalInterval ? { exclusive: true } : {}),
            ...writerOpt,
          }
        );
      });
    const result = await this.runWithRoom(options, () =>
      hasTurnWrites
        ? withNativeWriter(this.client, this.namespace, executeWrite, { signal: writeSignal })
        : executeWrite()
    );
    return {
      updates: result.updates.map((update) => ({
        turnId: hexToBytes(update.turnIdHex),
        seq: BigInt(update.seq),
      })),
      before: BigInt(result.before),
      through: BigInt(result.through),
      metadataAttached: result.metadataAttached,
      derivedIndexesApplied: result.derivedIndexesApplied,
      replayed: result.replayed,
      onceResults: result.onceResults,
    };
  }

  async writeBatch(
    writes: NativeRoostWrite[],
    options?: NativeRoostRequestOptions & {
      requireLocalInterval?: boolean;
      indexPuts?: NativeRoostStreamIndexPut[];
      expectedEventCursor?: bigint;
      expectedIndexes?: NativeRoostStreamIndexEntry[];
      receiptChecks?: NativeRoostStreamIndexEntry[];
      commitMetadata?: { scope: Uint8Array; value: Uint8Array };
      derivedIndexes?: {
        through: bigint;
        indexPuts: Array<NativeRoostStreamIndexKey & { value: Uint8Array }>;
      };
    }
  ) {
    const { onceResults: _onceResults, ...rest } = await this.writeBatchRaw(writes, options);
    return rest;
  }

  async readCommitMetadata(
    scope: Uint8Array,
    cursor: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostStreamCommitMetadata | null> {
    const data = await this.query<
      | { readonly found: false }
      | { readonly found: true; readonly before: string; readonly value_b64: string }
    >(
      {
        kind: 'commit_metadata',
        scope_b64: toB64(scope),
        cursor: cursor.toString(),
      },
      options
    );
    if (!data.found) return null;
    return { before: BigInt(data.before), value: fromB64(data.value_b64) };
  }

  async commitMetadataAfter(
    scope: Uint8Array,
    after: bigint,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostCommitMetadataPage> {
    const requested = Number(limit);
    if (!Number.isFinite(requested) || requested <= 0) {
      return { through: after, records: [] };
    }
    const scopeB64 = toB64(scope);
    const records: NativeRoostCommitMetadataPage['records'] = [];
    let cursor = after;
    let through = after;
    while (records.length < requested) {
      const pageLimit = Math.min(MAX_COMMIT_META_PAGE, requested - records.length);
      const data = await this.query<{
        readonly through: string;
        readonly records: ReadonlyArray<{
          readonly through: string;
          readonly before: string;
          readonly value_b64: string;
        }>;
      }>(
        {
          kind: 'commit_metadata_after',
          scope_b64: scopeB64,
          after: cursor.toString(),
          limit: pageLimit,
        },
        options
      );
      through = BigInt(data.through);
      for (const record of data.records) {
        records.push({
          through: BigInt(record.through),
          before: BigInt(record.before),
          value: fromB64(record.value_b64),
        });
      }
      if (data.records.length < pageLimit || data.records.length === 0) break;
      const nextCursor = records.at(-1)!.through;
      if (nextCursor <= cursor) break;
      cursor = nextCursor;
    }
    return { through, records };
  }

  async annotateCommit(
    scope: Uint8Array,
    through: bigint,
    metadata: NativeRoostStreamCommitMetadata,
    options?: NativeRoostRequestOptions & { ifAbsent?: boolean }
  ): Promise<NativeRoostStreamCommitMetadata> {
    const result = await this.runWithRoom(options, () =>
      this.trackOp(() =>
        this.client.roostAnnotateCommit(
          this.namespace,
          this.room,
          scope,
          through.toString(),
          metadata.before.toString(),
          metadata.value,
          options?.ifAbsent !== undefined ? { ifAbsent: options.ifAbsent } : undefined
        )
      )
    );
    return { before: BigInt(result.before), value: result.value };
  }

  async readIndex(
    keys: NativeRoostStreamIndexKey[],
    options?: NativeRoostRequestOptions
  ): Promise<(Uint8Array | null)[]> {
    if (keys.length === 0) return [];
    const results: (Uint8Array | null)[] = [];
    for (let offset = 0; offset < keys.length; offset += MAX_INDEX_READ_KEYS) {
      const slice = keys.slice(offset, offset + MAX_INDEX_READ_KEYS);
      const data = await this.query<{ readonly values_b64: readonly (string | null)[] }>(
        {
          kind: 'index_read',
          keys: slice.map((entry) => ({ table: entry.table, key_b64: toB64(entry.key) })),
        },
        options
      );
      for (const value of data.values_b64) {
        results.push(value === null ? null : fromB64(value));
      }
    }
    return results;
  }

  async compareAndWriteIndex(
    expected: NativeRoostStreamIndexEntry[],
    changes: NativeRoostStreamIndexEntry[],
    options?: NativeRoostRequestOptions & { eventKeys?: NativeRoostStreamIndexKey[] }
  ): Promise<boolean> {
    const result = await this.runWithRoom(options, () =>
      this.trackOp(() =>
        this.client.roostCompareAndWriteIndex(
          this.namespace,
          this.room,
          expected,
          changes,
          options?.eventKeys?.length ? { eventKeys: options.eventKeys } : undefined
        )
      )
    );
    return result.committed;
  }

  async scanIndex(
    table: string,
    start: Uint8Array,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<{ key: Uint8Array; value: Uint8Array }[]> {
    const requested = Number(limit);
    if (!Number.isFinite(requested) || requested <= 0) return [];
    const out: { key: Uint8Array; value: Uint8Array }[] = [];
    let cursor = start;
    while (out.length < requested) {
      const pageLimit = Math.min(MAX_INDEX_SCAN_PAGE, requested - out.length);
      const data = await this.query<{
        readonly rows: ReadonlyArray<{ readonly key_b64: string; readonly value_b64: string }>;
      }>(
        {
          kind: 'index_scan',
          table,
          start_b64: toB64(cursor),
          reverse: false,
          limit: pageLimit,
        },
        options
      );
      for (const row of data.rows) {
        out.push({ key: fromB64(row.key_b64), value: fromB64(row.value_b64) });
      }
      if (data.rows.length < pageLimit || data.rows.length === 0) break;
      const lastKey = out.at(-1)!.key;
      const nextCursor = new Uint8Array(lastKey.length + 1);
      nextCursor.set(lastKey, 0);
      nextCursor[lastKey.length] = 0;
      cursor = nextCursor;
    }
    return out;
  }

  async scanIndexReverse(
    table: string,
    end: Uint8Array | null,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<{ key: Uint8Array; value: Uint8Array }[]> {
    const requested = Number(limit);
    if (!Number.isFinite(requested) || requested <= 0) return [];
    const out: { key: Uint8Array; value: Uint8Array }[] = [];
    let cursor = end;
    while (out.length < requested) {
      const pageLimit = Math.min(MAX_INDEX_SCAN_PAGE, requested - out.length);
      const data = await this.query<{
        readonly rows: ReadonlyArray<{ readonly key_b64: string; readonly value_b64: string }>;
      }>(
        {
          kind: 'index_scan',
          table,
          ...(cursor !== null ? { end_b64: toB64(cursor) } : {}),
          reverse: true,
          limit: pageLimit,
        },
        options
      );
      for (const row of data.rows) {
        out.push({ key: fromB64(row.key_b64), value: fromB64(row.value_b64) });
      }
      if (data.rows.length < pageLimit || data.rows.length === 0) break;
      cursor = out.at(-1)!.key;
    }
    return out;
  }

  async readTurn(
    turnId: Uint8Array,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostReadResult<NativeRoostTurn>> {
    const [result] = await this.readTurns([turnId], options);
    return result ?? { kind: 'notFound', turnId };
  }

  async readTurns(
    turnIds: Uint8Array[],
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostReadResult<NativeRoostTurn>[]> {
    if (turnIds.length === 0) return [];
    const out: NativeRoostReadResult<NativeRoostTurn>[] = [];
    for (let offset = 0; offset < turnIds.length; offset += MAX_TURNS_BATCH) {
      const slice = turnIds.slice(offset, offset + MAX_TURNS_BATCH);
      const data = await this.query<{ readonly turns: readonly RawTurnResult[] }>(
        {
          kind: 'turns',
          turn_ids: slice.map(bytesToHex),
        },
        options
      );
      for (const item of data.turns) out.push(parseTurnResult(item));
    }
    return out;
  }

  async readTurnHeader(
    turnId: Uint8Array,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostReadResult<NativeRoostHeader>> {
    const data = await this.query<RawHeaderResult>(
      {
        kind: 'header',
        turn_id: bytesToHex(turnId),
      },
      options
    );
    return parseHeaderResult(data);
  }

  async latestTurnHeaders(
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostHeader[]> {
    const target = Number(limit);
    if (!Number.isFinite(target) || target <= 0) return [];
    const out: NativeRoostHeader[] = [];
    let before: string | undefined;
    while (out.length < target) {
      const pageLimit = Math.min(MAX_HEADERS_PAGE, target - out.length);
      const data = await this.query<{ readonly headers: readonly RawHeaderResult[] }>(
        {
          kind: 'headers',
          ...(before ? { before } : {}),
          limit: pageLimit,
        },
        options
      );
      for (const item of data.headers) {
        if (item.status === 'found') out.push(parseHeader(item.header));
      }
      const lastRaw = data.headers.at(-1);
      if (data.headers.length < pageLimit || !lastRaw) break;
      const nextBefore = lastRaw.status === 'found' ? lastRaw.header.turn_id : lastRaw.turn_id;
      if (nextBefore === before) break;
      before = nextBefore;
    }
    return out;
  }

  async turnHeadersBefore(
    before: Uint8Array,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostHeader[]> {
    const target = Number(limit);
    if (!Number.isFinite(target) || target <= 0) return [];
    const out: NativeRoostHeader[] = [];
    let cursor = bytesToHex(before);
    while (out.length < target) {
      const pageLimit = Math.min(MAX_HEADERS_PAGE, target - out.length);
      const data = await this.query<{ readonly headers: readonly RawHeaderResult[] }>(
        {
          kind: 'headers',
          before: cursor,
          limit: pageLimit,
        },
        options
      );
      for (const item of data.headers) {
        if (item.status === 'found') out.push(parseHeader(item.header));
      }
      const lastRaw = data.headers.at(-1);
      if (data.headers.length < pageLimit || !lastRaw) break;
      const nextCursor = lastRaw.status === 'found' ? lastRaw.header.turn_id : lastRaw.turn_id;
      if (nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return out;
  }

  async turnHeadersAfter(
    after: Uint8Array | null,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostReadResult<NativeRoostHeader>[]> {
    const target = Number(limit);
    if (!Number.isFinite(target) || target <= 0) return [];
    const out: NativeRoostReadResult<NativeRoostHeader>[] = [];
    let cursor = after ? bytesToHex(after) : '00000000000000000000000000000000';
    while (out.length < target) {
      const pageLimit = Math.min(MAX_HEADERS_PAGE, target - out.length);
      const data = await this.query<{ readonly headers: readonly RawHeaderResult[] }>(
        {
          kind: 'headers',
          after: cursor,
          limit: pageLimit,
        },
        options
      );
      const parsed = data.headers.map(parseHeaderResult);
      out.push(...parsed);
      if (parsed.length < pageLimit || parsed.length === 0) break;
      const last = parsed.at(-1)!;
      const nextCursor = bytesToHex(last.kind === 'found' ? last.turn.turnId : last.turnId);
      if (nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return out;
  }

  async readCreateFields(
    turnId: Uint8Array,
    selectors: NativeRoostFieldSelectorInput[],
    omitDigestKeys?: string[],
    options?: NativeRoostRequestOptions
  ) {
    const data = await this.query<{
      readonly fields: readonly RawFieldResult[];
      readonly owner: string;
      readonly digest: string;
      readonly filtered_digest: string;
    }>(
      {
        kind: 'create_fields',
        turn_id: bytesToHex(turnId),
        selectors: selectors.map(convertFieldSelector),
        ...(omitDigestKeys?.length ? { omit_digest_keys: omitDigestKeys } : {}),
      },
      options
    );
    return {
      fields: data.fields.map(parseFieldResult),
      owner: hexToBytes(data.owner),
      digest: hexToBytes(data.digest),
      filteredDigest: hexToBytes(data.filtered_digest),
    };
  }

  async readFields(
    turnId: Uint8Array,
    selectors: NativeRoostFieldSelectorInput[],
    options?: NativeRoostRequestOptions
  ): Promise<{ fields: NativeRoostFieldReadResult[]; nextSeq: bigint }> {
    const data = await this.query<{
      readonly fields: readonly RawFieldResult[];
      readonly next_seq: string;
    }>(
      {
        kind: 'fields',
        turn_id: bytesToHex(turnId),
        selectors: selectors.map(convertFieldSelector),
      },
      options
    );
    return {
      fields: data.fields.map(parseFieldResult),
      nextSeq: BigInt(data.next_seq),
    };
  }

  async readValue(
    turnId: Uint8Array,
    path: NativeRoostPath,
    options?: NativeRoostRequestOptions
  ): Promise<{ contentJson: string; nextSeq: bigint }> {
    const data = await this.query<{ readonly value_json: string; readonly next_seq: string }>(
      {
        kind: 'value',
        turn_id: bytesToHex(turnId),
        path: convertPath(path),
        raw_json: true,
      },
      options
    );
    return {
      contentJson: data.value_json,
      nextSeq: BigInt(data.next_seq),
    };
  }

  async readText(
    turnId: Uint8Array,
    path: NativeRoostPath,
    start: bigint,
    end: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<{ text: string; nextSeq: bigint }> {
    const data = await this.query<{ readonly text: string; readonly next_seq: string }>(
      {
        kind: 'text',
        turn_id: bytesToHex(turnId),
        path: convertPath(path),
        start: Number(start),
        end: Number(end),
        raw_json: true,
      },
      options
    );
    return {
      text: data.text,
      nextSeq: BigInt(data.next_seq),
    };
  }

  verification(): Promise<'notRetrieved' | 'provisional' | 'selfVerified' | 'ancestorsVerified'> {
    unsupportedExplicitSync('verification');
  }

  async eventsAfter(
    after: bigint,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostEventRecord[]> {
    const target = Number(limit);
    if (!Number.isFinite(target) || target <= 0) return [];
    const out: NativeRoostEventRecord[] = [];
    let cursor = after;
    while (out.length < target) {
      const pageLimit = Math.min(MAX_EVENTS_PAGE, target - out.length);
      const data = await this.query<{
        readonly events: readonly RawEventRecord[];
        readonly next_cursor: string;
        readonly has_more: boolean;
      }>(
        {
          kind: 'events',
          after: cursor.toString(),
          limit: pageLimit,
        },
        options
      );
      for (const record of data.events) {
        const change = record.change;
        out.push({
          cursor: BigInt(record.cursor),
          event:
            change.kind === 'changed'
              ? {
                  kind: 'changed',
                  update: { turnId: hexToBytes(change.turn_id), seq: BigInt(change.seq) },
                  origin: change.origin,
                }
              : change.kind === 'index_changed'
                ? {
                    kind: 'indexChanged',
                    table: change.table,
                    key: fromB64(change.key_b64),
                  }
                : {
                    kind: 'rejected',
                    digest: hexToBytes(change.digest),
                    reason: change.reason,
                  },
        });
      }
      const nextCursor = BigInt(data.next_cursor);
      if (!data.has_more || data.events.length === 0 || nextCursor <= cursor) break;
      cursor = nextCursor;
    }
    return out;
  }

  importBatch(): Promise<never> {
    unsupportedExplicitSync('importBatch');
  }

  importPartialBatch(): Promise<never> {
    unsupportedExplicitSync('importPartialBatch');
  }

  exportTurns(): Promise<never> {
    unsupportedExplicitSync('exportTurns');
  }

  async exportUpdates(
    turnId: Uint8Array,
    fromSeq: bigint,
    limit: bigint,
    options?: NativeRoostRequestOptions
  ): Promise<Uint8Array> {
    const requested = Number(limit);
    if (!Number.isFinite(requested) || requested <= 0) {
      return new Uint8Array();
    }
    const data = await this.query<{ readonly batch_b64: string }>(
      {
        kind: 'export_updates',
        turn_id: bytesToHex(turnId),
        from: fromSeq.toString(),
        limit: Math.min(4096, requested),
      },
      options
    );
    return fromB64(data.batch_b64);
  }

  async purge(
    _purgeOptions?: NativeRoostPurgeOptions,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostPurgeReport> {
    options?.signal?.throwIfAborted();
    this.assertOpen();
    await this.onBeforePurge();
    await this.trackOp(async () => {
      this.assertOpen();
      try {
        await this.client.deleteRoom(this.namespace, this.room);
      } catch (error) {
        if (!isRoomNotFound(error)) translateRoostError(error);
      }
      if (!this.isClosedOrHalted()) {
        await forgetNativeRoostStream(this.client, this.namespace, this.streamId, {
          shouldAbort: () => Boolean(this.isClosedOrHalted()),
        }).catch(() => undefined);
      }
    });
    this.onPurged();
    return { spacesDropped: 1n, syncScopesCleared: 1n, scrubbed: true };
  }

  pendingTurns(): Promise<never> {
    unsupportedExplicitSync('pendingTurns');
  }

  missingDependencies(): Promise<never> {
    unsupportedExplicitSync('missingDependencies');
  }

  pullPendingBatch(): Promise<never> {
    unsupportedExplicitSync('pullPendingBatch');
  }

  confirmPendingBatch(): Promise<never> {
    unsupportedExplicitSync('confirmPendingBatch');
  }

  importRemoteBatch(): Promise<never> {
    unsupportedExplicitSync('importRemoteBatch');
  }

  resetSyncState(): Promise<never> {
    unsupportedExplicitSync('resetSyncState');
  }
}

type ManagedStreamSubscription = {
  readonly streamId: string;
  readonly releaseHandle: () => Promise<void>;
  readonly resume: (reset: boolean) => void;
  readonly dispose: () => void;
  readonly disposeAsync: () => Promise<void>;
};

export interface RepoRoostNativeClientOptions {
  /**
   * Whether this namespace expects cloud/E2EE sync. When omitted, reads
   * `isNativeNamespaceCloudSynced(client, namespace)` dynamically.
   */
  readonly expectsCloudSync?: boolean | (() => boolean);
}

export class RepoRoostNativeClient {
  readonly owner: Uint8Array;
  private readonly closeController = new AbortController();
  private readonly streams = new Map<string, RepoRoostNodeStream>();
  private readonly ensuredRooms = new Set<string>();
  private readonly ensuringRooms = new Map<string, Promise<void>>();
  private readonly inFlightEnsures = new Map<string, Set<Promise<void>>>();
  private readonly inFlightOps = new Set<Promise<unknown>>();
  private readonly pendingTeardownsByStream = new Map<string, Set<Promise<void>>>();
  private readonly streamGenerations = new Map<string, number>();
  private readonly activeSubscriptions = new Set<ManagedStreamSubscription>();
  private readonly subscriptionsByStream = new Map<string, Set<ManagedStreamSubscription>>();
  private readonly offHalt: () => void;
  private readonly offWipe: () => void;
  private readonly offConnState: () => void;
  private closed = false;
  private closingPromise: Promise<void> | undefined;

  constructor(
    readonly repoClient: NativeRoostRepoClient,
    readonly namespace: string,
    private readonly writerOwner: NativeRoostOwner,
    private readonly options?: RepoRoostNativeClientOptions
  ) {
    this.owner = Identity.fromOwner(writerOwner.ownerId).owner();
    this.offHalt = onNativeNamespaceReceiveHalt(this.repoClient, this.namespace, async (halted) => {
      if (this.closed) return;
      if (halted) {
        await Promise.allSettled([...this.activeSubscriptions].map((sub) => sub.releaseHandle()));
      } else {
        for (const sub of [...this.activeSubscriptions]) sub.resume(true);
      }
    });
    this.offWipe = onNativeNamespaceWipe(this.repoClient, this.namespace, async () => {
      await this.closeAsync();
    });
    this.offConnState = this.repoClient.onConnectionStateChange((state) => {
      if (this.closed || state !== 'connected') return;
      if (isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) return;
      for (const sub of [...this.activeSubscriptions]) sub.resume(false);
    });
  }

  isCloudSynced(): boolean {
    const configured = this.options?.expectsCloudSync;
    if (typeof configured === 'function') return configured();
    if (typeof configured === 'boolean') return configured;
    return isNativeNamespaceCloudSynced(this.repoClient, this.namespace);
  }

  isClosed(): boolean {
    return this.closed;
  }

  get closeSignal(): AbortSignal {
    return this.closeController.signal;
  }

  activeSubscriptionCount(): number {
    return this.activeSubscriptions.size;
  }

  private closedOrHaltedState(): 'closed' | 'halted' | null {
    if (this.closed) return 'closed';
    if (isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) return 'halted';
    return null;
  }

  private streamGeneration(streamId: string): number {
    return this.streamGenerations.get(streamId) ?? 0;
  }

  private bumpStreamGeneration(streamId: string): number {
    const next = this.streamGeneration(streamId) + 1;
    this.streamGenerations.set(streamId, next);
    this.ensuredRooms.delete(streamId);
    this.ensuringRooms.delete(streamId);
    return next;
  }

  private trackOp<T>(work: () => Promise<T>): Promise<T> {
    const blocked = this.closedOrHaltedState();
    if (blocked) {
      return Promise.reject(
        new StoreError('closed', `Native Roost namespace ${this.namespace} is ${blocked}`)
      );
    }
    const op = Promise.resolve().then(work);
    this.inFlightOps.add(op);
    const cleanup = () => {
      this.inFlightOps.delete(op);
    };
    void op.then(cleanup, cleanup);
    return op;
  }

  private async disposeStreamSubscriptions(streamId: string): Promise<void> {
    const subs = this.subscriptionsByStream.get(streamId);
    const pendingTeardowns = [...(this.pendingTeardownsByStream.get(streamId) ?? [])];
    const tasks: Promise<unknown>[] = [...pendingTeardowns];
    if (subs && subs.size > 0) {
      for (const sub of [...subs]) tasks.push(sub.disposeAsync());
    }
    if (tasks.length > 0) await Promise.allSettled(tasks);
  }

  ensureRoom(streamId: string, forceRecreate = false): Promise<void> {
    const blocked = this.closedOrHaltedState();
    if (blocked) {
      return Promise.reject(
        new StoreError('closed', `Native Roost namespace ${this.namespace} is ${blocked}`)
      );
    }
    if (forceRecreate) this.bumpStreamGeneration(streamId);
    if (this.ensuredRooms.has(streamId)) return Promise.resolve();
    const existing = this.ensuringRooms.get(streamId);
    if (existing) return existing;
    const gen = this.streamGeneration(streamId);
    const room = roostRoomKey(streamId);
    const encryption = nativeRoomEncryption(this.repoClient, this.namespace);
    const pending = this.trackOp(async () => {
      await this.repoClient.createRoom(this.namespace, room, encryption);
      const afterCreate = this.closedOrHaltedState();
      if (afterCreate) {
        throw new StoreError(
          'closed',
          `Native Roost namespace ${this.namespace} is ${afterCreate}`
        );
      }
      if (this.streamGeneration(streamId) !== gen) return;
      await recordNativeRoostStream(this.repoClient, this.namespace, streamId, 'native', {
        shouldAbort: () => Boolean(this.closedOrHaltedState()),
      });
      const afterRecord = this.closedOrHaltedState();
      if (afterRecord) {
        throw new StoreError(
          'closed',
          `Native Roost namespace ${this.namespace} is ${afterRecord}`
        );
      }
      if (this.streamGeneration(streamId) !== gen) return;
      this.ensuredRooms.add(streamId);
    }).finally(() => {
      if (this.ensuringRooms.get(streamId) === pending) {
        this.ensuringRooms.delete(streamId);
      }
      const tracked = this.inFlightEnsures.get(streamId);
      if (tracked) {
        tracked.delete(pending);
        if (tracked.size === 0) this.inFlightEnsures.delete(streamId);
      }
    });
    this.ensuringRooms.set(streamId, pending);
    let tracked = this.inFlightEnsures.get(streamId);
    if (!tracked) {
      tracked = new Set();
      this.inFlightEnsures.set(streamId, tracked);
    }
    tracked.add(pending);
    return pending;
  }

  stream(id: string): RepoRoostNodeStream {
    let stream = this.streams.get(id);
    if (!stream) {
      stream = new RepoRoostNodeStream(
        this.repoClient,
        this.namespace,
        id,
        this.writerOwner,
        this.closeController.signal,
        (force) => this.ensureRoom(id, force),
        () => this.closedOrHaltedState(),
        (work) => this.trackOp(work),
        async () => {
          const pendingEnsures = [...(this.inFlightEnsures.get(id) ?? [])];
          this.bumpStreamGeneration(id);
          await this.disposeStreamSubscriptions(id);
          if (pendingEnsures.length > 0) await Promise.allSettled(pendingEnsures);
        },
        () => {
          this.bumpStreamGeneration(id);
          this.streams.delete(id);
        }
      );
      this.streams.set(id, stream);
    }
    return stream;
  }

  onChanges(
    streamId: string,
    listener: (cursor: bigint | null, indexChange: boolean) => void,
    options?: {
      readonly indexKeys?: NativeRoostStreamIndexKey[];
      readonly onInitialOpen?: (
        result:
          | { readonly ok: true; readonly cursor: bigint | null }
          | { readonly ok: false; readonly error: unknown }
      ) => void;
    }
  ): () => void {
    if (this.closed) {
      options?.onInitialOpen?.({
        ok: false,
        error: new StoreError('closed', `Native Roost namespace ${this.namespace} is closed`),
      });
      return () => {};
    }

    let disposed = false;
    let handle: SubscriptionHandle | undefined;
    let opening = false;
    let openGen = 0;
    let reportedInitial = false;
    const reportInitial = (
      result:
        | { readonly ok: true; readonly cursor: bigint | null }
        | { readonly ok: false; readonly error: unknown }
    ) => {
      if (reportedInitial) return;
      reportedInitial = true;
      options?.onInitialOpen?.(result);
    };
    const pendingOpens = new Set<Promise<void>>();
    const pendingReleases = new Set<Promise<unknown>>();
    let lastCursor: bigint | undefined;
    let needsReset = false;
    let retryDelay = SUB_RETRY_FIRST_MS;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const clearRetry = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const parseEventCursor = (value: unknown): bigint | null => {
      const rawCursor = (value as { readonly event_cursor?: string } | null | undefined)
        ?.event_cursor;
      return rawCursor !== undefined ? BigInt(rawCursor) : null;
    };

    const releaseHandle = async () => {
      openGen += 1;
      opening = false;
      clearRetry();
      reportInitial({
        ok: false,
        error:
          !disposed &&
          !this.closed &&
          isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)
            ? new Error('e2ee_upgrade_required')
            : new StoreError(
                'closed',
                `Native Roost observation interrupted for ${this.namespace}`
              ),
      });
      const inFlight = [...pendingOpens];
      const current = handle;
      handle = undefined;
      if (current) {
        const releasing = current
          .release()
          .catch(() => undefined)
          .finally(() => {
            pendingReleases.delete(releasing);
          });
        pendingReleases.add(releasing);
      }
      if (pendingReleases.size > 0) await Promise.allSettled([...pendingReleases]);
      if (inFlight.length > 0) await Promise.allSettled(inFlight);
    };

    const scheduleRetry = () => {
      if (disposed || this.closed || retryTimer !== undefined) return;
      if (isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) return;
      const delay = retryDelay;
      retryDelay = Math.min(retryDelay * 2, SUB_RETRY_MAX_MS);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        open();
      }, delay);
      retryTimer.unref?.();
    };

    const open = () => {
      if (disposed || this.closed) {
        reportInitial({
          ok: false,
          error: new StoreError('closed', `Native Roost namespace ${this.namespace} is closed`),
        });
        return;
      }
      if (handle || opening) return;
      if (isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) {
        reportInitial({
          ok: false,
          error: new Error('e2ee_upgrade_required'),
        });
        return;
      }
      clearRetry();
      opening = true;
      const myGen = ++openGen;
      const runOpen = this.ensureRoom(streamId)
        .then(async () => {
          if (disposed || this.closed) {
            reportInitial({
              ok: false,
              error: new StoreError('closed', `Native Roost namespace ${this.namespace} is closed`),
            });
            return;
          }
          if (isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) {
            reportInitial({
              ok: false,
              error: new Error('e2ee_upgrade_required'),
            });
            return;
          }
          if (myGen !== openGen) {
            reportInitial({
              ok: false,
              error: new StoreError('closed', `Native Roost namespace ${this.namespace} is closed`),
            });
            return;
          }
          const opened = await this.trackOp(() =>
            this.repoClient.roostSubscribe(
              this.namespace,
              roostRoomKey(streamId),
              { kind: 'changes' },
              (value, info) => {
                if (disposed || this.closed || myGen !== openGen) return;
                if (isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) return;
                const parsedCursor = parseEventCursor(value);
                if (info.resetReason) {
                  lastCursor = parsedCursor ?? undefined;
                  listener(null, true);
                  return;
                }
                if (
                  parsedCursor !== null &&
                  lastCursor !== undefined &&
                  parsedCursor === lastCursor
                ) {
                  return;
                }
                if (parsedCursor !== null) lastCursor = parsedCursor;
                listener(parsedCursor, true);
              }
            )
          );
          if (
            disposed ||
            this.closed ||
            myGen !== openGen ||
            isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)
          ) {
            await opened.release().catch(() => undefined);
            reportInitial({
              ok: false,
              error:
                !disposed &&
                !this.closed &&
                isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)
                  ? new Error('e2ee_upgrade_required')
                  : new StoreError('closed', `Native Roost namespace ${this.namespace} is closed`),
            });
            return;
          }
          handle = opened;
          retryDelay = SUB_RETRY_FIRST_MS;
          const initialCursor = parseEventCursor(opened.currentValue);
          const wasInitial = !reportedInitial;
          if (needsReset) {
            needsReset = false;
            lastCursor = initialCursor ?? undefined;
            reportInitial({ ok: true, cursor: initialCursor });
            listener(null, true);
          } else if (lastCursor === undefined && initialCursor !== null) {
            lastCursor = initialCursor;
            reportInitial({ ok: true, cursor: initialCursor });
            if (!options?.onInitialOpen && initialCursor > 0n) {
              listener(initialCursor, true);
            }
          } else if (wasInitial) {
            reportInitial({ ok: true, cursor: initialCursor });
          }
        })
        .catch((error: unknown) => {
          reportInitial({
            ok: false,
            error:
              !disposed &&
              !this.closed &&
              isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)
                ? new Error('e2ee_upgrade_required')
                : error,
          });
          if (isRoomNotFound(error)) this.ensuredRooms.delete(streamId);
          if (myGen !== openGen || disposed || this.closed) return;
          needsReset = true;
          scheduleRetry();
        })
        .finally(() => {
          if (myGen === openGen) opening = false;
          pendingOpens.delete(runOpen);
        });
      pendingOpens.add(runOpen);
    };

    let disposingPromise: Promise<void> | undefined;
    const disposeAsync = (): Promise<void> => {
      if (disposingPromise) return disposingPromise;
      disposed = true;
      this.activeSubscriptions.delete(managed);
      const set = this.subscriptionsByStream.get(streamId);
      if (set) {
        set.delete(managed);
        if (set.size === 0) this.subscriptionsByStream.delete(streamId);
      }
      const teardown = releaseHandle().finally(() => {
        this.inFlightOps.delete(teardown);
        const pending = this.pendingTeardownsByStream.get(streamId);
        if (pending) {
          pending.delete(teardown);
          if (pending.size === 0) this.pendingTeardownsByStream.delete(streamId);
        }
      });
      this.inFlightOps.add(teardown);
      let pending = this.pendingTeardownsByStream.get(streamId);
      if (!pending) {
        pending = new Set();
        this.pendingTeardownsByStream.set(streamId, pending);
      }
      pending.add(teardown);
      disposingPromise = teardown;
      return teardown;
    };

    const managed: ManagedStreamSubscription = {
      streamId,
      releaseHandle,
      resume: (reset) => {
        if (reset) needsReset = true;
        if (!handle && !opening) open();
      },
      dispose: () => {
        void disposeAsync();
      },
      disposeAsync,
    };
    this.activeSubscriptions.add(managed);
    let perStream = this.subscriptionsByStream.get(streamId);
    if (!perStream) {
      perStream = new Set();
      this.subscriptionsByStream.set(streamId, perStream);
    }
    perStream.add(managed);

    open();
    return managed.dispose;
  }

  async syncStream(
    streamId: string,
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly pullOnly?: boolean;
    }
  ): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (this.closed || isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) {
      return false;
    }
    try {
      await this.ensureRoom(streamId);
    } catch {
      return false;
    }
    if (this.closed || isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) {
      return false;
    }
    const remoteId = nativeNamespaceRemote(this.repoClient, this.namespace);
    if (!remoteId) {
      return !this.isCloudSynced();
    }
    const pullOnly = options?.pullOnly ?? false;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
    const localWriter = nativeWriteOptions(this.repoClient, this.namespace).writer;
    const syncAbortSignal = options?.signal
      ? AbortSignal.any([this.closeController.signal, options.signal])
      : this.closeController.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<false>((resolve) => {
      if (syncAbortSignal.aborted) {
        resolve(false);
        return;
      }
      onAbort = () => resolve(false);
      syncAbortSignal.addEventListener('abort', onAbort, { once: true });
    });
    const syncOnce = async (): Promise<boolean> => {
      let report;
      try {
        report = await this.trackOp(() =>
          this.repoClient.syncRooms(this.namespace, [roostRoomKey(streamId)], remoteId, {
            pullOnly,
          })
        );
      } catch (error) {
        if (isRoomNotFound(error) && !this.closedOrHaltedState()) {
          await this.ensureRoom(streamId, true);
          if (this.closedOrHaltedState()) return false;
          report = await this.trackOp(() =>
            this.repoClient.syncRooms(this.namespace, [roostRoomKey(streamId)], remoteId, {
              pullOnly,
            })
          );
        } else {
          return false;
        }
      }
      if (this.closed || isNativeNamespaceReceiveHalted(this.repoClient, this.namespace)) {
        return false;
      }
      if (pullOnly && report.blockedRooms > 0) {
        return false;
      }
      const statuses = await this.trackOp(() =>
        this.repoClient.getRemoteStatus(this.namespace, remoteId)
      ).catch(() => undefined);
      if (!statuses || statuses.length === 0) return false;
      if (pullOnly) {
        for (const status of statuses) {
          if (status.paused || status.health === 'paused') return false;
          if (
            status.blockedRooms.some(
              (blocked) =>
                blocked.room.kind === 'roost_stream' &&
                blocked.room.id === streamId &&
                blocked.direction === 'open'
            )
          ) {
            return false;
          }
        }
        return !this.closed && !isNativeNamespaceReceiveHalted(this.repoClient, this.namespace);
      }
      const admissibleHealth = new Set(['idle', 'catching_up', 'current', 'protection_blocked']);
      let totalBlockedEntries = 0;
      for (const status of statuses) {
        if (status.paused || !admissibleHealth.has(status.health)) {
          return false;
        }
        totalBlockedEntries += status.blockedRooms.length;
        if (status.health === 'protection_blocked' && status.blockedRooms.length === 0) {
          return false;
        }
        if (
          status.blockedRooms.some((blocked) =>
            isLocalRoostRoomBlocked(blocked, streamId, localWriter)
          )
        ) {
          return false;
        }
      }
      if (report.blockedRooms > 0 && totalBlockedEntries === 0) {
        return false;
      }
      return !this.closed && !isNativeNamespaceReceiveHalted(this.repoClient, this.namespace);
    };
    const syncPromise = syncOnce().catch(() => false);
    const timeoutPromise = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return await Promise.race([syncPromise, timeoutPromise, abortPromise]).finally(() => {
      clearTimeout(timer);
      if (onAbort) syncAbortSignal.removeEventListener('abort', onAbort);
    });
  }

  async purgeStream(
    streamId: string,
    options?: NativeRoostRequestOptions
  ): Promise<NativeRoostPurgeReport> {
    return await this.stream(streamId).purge(undefined, options);
  }

  closeAsync(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closed = true;
    if (!this.closeController.signal.aborted) {
      this.closeController.abort(
        new StoreError('closed', `Native Roost adapter is closed for namespace ${this.namespace}`)
      );
    }
    const subs = [...this.activeSubscriptions];
    const pendingEnsures: Promise<void>[] = [];
    for (const tracked of this.inFlightEnsures.values()) {
      for (const ensure of tracked) pendingEnsures.push(ensure);
    }
    this.activeSubscriptions.clear();
    this.subscriptionsByStream.clear();
    this.ensuredRooms.clear();
    this.ensuringRooms.clear();
    this.inFlightEnsures.clear();
    this.streamGenerations.clear();
    this.streams.clear();
    this.closingPromise = (async () => {
      await Promise.allSettled([
        ...pendingEnsures,
        ...subs.map((sub) => sub.releaseHandle()),
        ...this.inFlightOps,
      ]);
      while (this.inFlightOps.size > 0) {
        await Promise.allSettled([...this.inFlightOps]);
      }
      this.pendingTeardownsByStream.clear();
      this.offHalt();
      this.offWipe();
      this.offConnState();
    })();
    return this.closingPromise;
  }

  close(): void {
    void this.closeAsync();
  }
}
