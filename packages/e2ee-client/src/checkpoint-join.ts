import { Cause, Effect, Result } from 'effect';
import { joinFromAnchor, type LedgerJoin, type LedgerView } from '@lody/e2ee-core';
import {
  Bytes,
  decodeCbor,
  decodeRecord,
  deviceByTransportKey,
  encodeCbor,
  extendLedgerEffect,
  hashRecordBytes,
  verifyCheckpointJoin,
  verifyLedgerEffect,
  type CborValue,
  type JoinAnchor,
} from '@lody/e2ee-core/protocol';
import { LedgerJoinSource } from '@lody/e2ee-core/services';
import { toHex } from './bytes';
import { fail, PersonalHostError } from './errors';

const LATEST_CHECKPOINT = (length: number) => Math.floor((length - 1) / 129) * 129;
const MAX_FIRST_USE_REANCHORS = 2;
const MAX_ADMISSION_FORWARD_WINDOWS = 16;
const MAX_ADMISSION_SEARCH_WINDOWS = 16_384;
const MAX_AUTHENTICATED_SUFFIX_PAGES = 16_384;
const CHUNK_PAGE_MAX = 1_500_000;
const MAX_CACHED_JOIN_RECORDS = 4_096;

interface CachingJoinSourceHandle {
  readonly source: LedgerJoinSource['Service'];
  readonly latestTip: () =>
    | { readonly head: Bytes.RecordHash; readonly length: number }
    | undefined;
  readonly clear: () => void;
}

const CACHING_JOIN_SOURCES = new WeakMap<LedgerJoinSource['Service'], CachingJoinSourceHandle>();

const makeCachingJoinSource = (base: LedgerJoinSource['Service']): CachingJoinSourceHandle => {
  const existing = CACHING_JOIN_SOURCES.get(base);
  if (existing) return existing;

  const recordsByIndex = new Map<number, Uint8Array>();
  const offsetsByEnd = new Map<number, string>();
  let latestTip: { readonly head: Bytes.RecordHash; readonly length: number } | undefined;

  const remember = (
    fromIndex: number,
    records: readonly Uint8Array[],
    nextOffset: string,
    tip: { readonly head: Bytes.RecordHash; readonly length: number }
  ) => {
    if (!latestTip || tip.length >= latestTip.length) {
      latestTip = tip;
    }
    if (records.length > 0) {
      const end = fromIndex + records.length;
      if (recordsByIndex.size + records.length <= MAX_CACHED_JOIN_RECORDS) {
        for (let i = 0; i < records.length; i++) {
          recordsByIndex.set(fromIndex + i, new Uint8Array(records[i]!));
        }
      }
      if (nextOffset.length > 0) {
        offsetsByEnd.set(end, nextOffset);
      }
    }
  };

  const source: LedgerJoinSource['Service'] = {
    readSnapshot: (digest, budget) => base.readSnapshot(digest, budget),
    readRecords: (fromIndex, limit) => {
      if (latestTip && limit > 0 && fromIndex >= 0 && fromIndex < latestTip.length) {
        const targetEnd = Math.min(fromIndex + limit, latestTip.length);
        const cachedOffset = offsetsByEnd.get(targetEnd);
        if (cachedOffset !== undefined && cachedOffset.length > 0) {
          const cached: Uint8Array[] = [];
          let complete = true;
          for (let i = fromIndex; i < targetEnd; i++) {
            const rec = recordsByIndex.get(i);
            if (!rec) {
              complete = false;
              break;
            }
            cached.push(new Uint8Array(rec));
          }
          if (complete) {
            return Effect.succeed({
              records: cached,
              nextOffset: cachedOffset,
              tip: latestTip,
            });
          }
        }
      }
      return base.readRecords(fromIndex, limit).pipe(
        Effect.tap((page) =>
          Effect.sync(() => {
            remember(fromIndex, page.records, page.nextOffset, page.tip);
          })
        )
      );
    },
  };

  const handle: CachingJoinSourceHandle = {
    source,
    latestTip: () => latestTip,
    clear: () => {
      recordsByIndex.clear();
      offsetsByEnd.clear();
      latestTip = undefined;
    },
  };
  CACHING_JOIN_SOURCES.set(source, handle);
  return handle;
};

const findErrorCode = (error: unknown, codes: ReadonlySet<string>): string | null => {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): string | null => {
    if (depth > 8 || value === null || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    if (value instanceof PersonalHostError && codes.has(value.code)) return value.code;
    if ('code' in value) {
      const code = (value as { code: unknown }).code;
      if (typeof code === 'string' && codes.has(code)) return code;
    }
    if (Cause.isCause(value)) {
      for (const reason of value.reasons) {
        const inner = Cause.isFailReason(reason)
          ? reason.error
          : Cause.isDieReason(reason)
            ? reason.defect
            : undefined;
        const found = visit(inner, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if ('cause' in value) return visit((value as { cause: unknown }).cause, depth + 1);
    return null;
  };
  return visit(error, 0);
};

const BUDGET_CODES = new Set(['oversize', 'read-too-large', 'snapshot-budget-exceeded']);
const UPGRADE_CODES = new Set(['upgrade-required']);
const CONFLICT_CODES = new Set([
  'checkpoint-mismatch',
  'wrong-parent',
  'canonical',
  'invalid-signature',
]);

/** Whether a failure (or its bounded cause chain) indicates a checkpoint snapshot or first-use suffix budget refusal. */
export function isSnapshotBudgetExceeded(error: unknown): boolean {
  return findErrorCode(error, BUDGET_CODES) !== null;
}

const mapJoinFailure = (error: unknown): PersonalHostError => {
  if (error instanceof PersonalHostError) return error;
  if (findErrorCode(error, UPGRADE_CODES) !== null) return fail('upgrade-required', error);
  if (isSnapshotBudgetExceeded(error)) return fail('snapshot-budget-exceeded', error);
  if (findErrorCode(error, CONFLICT_CODES) !== null) return fail('conflict', error);
  return fail('network', error);
};

const attachSuffix = (
  origin: LedgerJoin['origin'],
  extra: readonly Uint8Array[],
  offset: string
): LedgerJoin['origin'] => {
  if (extra.length === 0) return origin;
  if (origin.kind === 'checkpoint') {
    const prior = origin.checkpoint.suffix?.records ?? [];
    return {
      kind: 'checkpoint',
      checkpoint: {
        ...origin.checkpoint,
        suffix: { records: [...prior, ...extra], offset },
      },
    };
  }
  const prior = origin.suffix?.records ?? [];
  return {
    kind: 'genesis',
    record: origin.record,
    suffix: { records: [...prior, ...extra], offset },
    ...(origin.suffixBudget ? { suffixBudget: origin.suffixBudget } : {}),
  };
};

/**
 * Join a workspace from an authenticated anchor and catch up its verified suffix over
 * {@link LedgerJoinSource}. Maps budget refusals to `snapshot-budget-exceeded` and
 * newer-version halts to `upgrade-required`.
 */
export function replayedMemberAdmission(
  joined: LedgerJoin,
  expected: {
    readonly requestId: Bytes.RequestId;
    readonly userId: Bytes.UserId;
    readonly controlPublicKey: Uint8Array;
    readonly signingPublicKey: Uint8Array;
    readonly encryptionPublicKey: Uint8Array;
    readonly transportPublicKey: Uint8Array;
  }
): boolean {
  const suffix =
    joined.origin.kind === 'genesis'
      ? (joined.origin.suffix?.records ?? [])
      : (joined.origin.checkpoint.suffix?.records ?? []);
  const transportKey = Bytes.signingPublicKey(expected.transportPublicKey);
  if (Result.isFailure(transportKey)) return false;
  const own = deviceByTransportKey(joined.view.inspectState(), transportKey.success);
  if (!own || own.kind !== 'personal') return false;
  const expectedRequestIdHex = toHex(expected.requestId.toBytes());
  const expectedControlHex = toHex(expected.controlPublicKey);
  const expectedSigningHex = toHex(expected.signingPublicKey);
  const expectedEncryptionHex = toHex(expected.encryptionPublicKey);
  const expectedTransportHex = toHex(expected.transportPublicKey);
  for (const raw of suffix) {
    const decoded = decodeRecord(raw);
    if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary') continue;
    const op = decoded.success.body.operation;
    if (op.type === 'checkpoint') return false;
    if (op.type !== 'admitMember') continue;
    if (
      toHex(op.request.requestId.toBytes()) === expectedRequestIdHex &&
      op.request.userId.equals(expected.userId) &&
      op.membershipId.equals(own.membershipId) &&
      toHex(op.request.keyBundle.controlPublicKey) === expectedControlHex &&
      toHex(op.request.keyBundle.signingPublicKey) === expectedSigningHex &&
      toHex(op.request.keyBundle.encryptionPublicKey) === expectedEncryptionHex &&
      toHex(op.request.keyBundle.transportPublicKey) === expectedTransportHex
    ) {
      return true;
    }
  }
  return false;
}

export const joinWorkspaceFromAnchor = Effect.fnUntraced(function* (input: {
  readonly anchor: JoinAnchor;
  readonly admissionPositionHint?: number;
}): Effect.fn.Return<LedgerJoin, PersonalHostError, LedgerJoinSource> {
  const cached = makeCachingJoinSource(yield* LedgerJoinSource);
  const source = cached.source;
  const maxAttempts = input.anchor.kind === 'first-use' ? MAX_FIRST_USE_REANCHORS + 1 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const joined = yield* joinFromAnchor(
      input.anchor,
      input.admissionPositionHint === undefined
        ? {}
        : { admissionPositionHint: input.admissionPositionHint }
    ).pipe(Effect.provideService(LedgerJoinSource, source), Effect.mapError(mapJoinFailure));

    const suffixBudget = joined.suffixBudget;
    const initialCheckpoint = LATEST_CHECKPOINT(joined.view.length);
    const initialSuffix =
      joined.origin.kind === 'checkpoint'
        ? (joined.origin.checkpoint.suffix?.records ?? [])
        : (joined.origin.suffix?.records ?? []);
    let view = joined.view;
    let totalRecords = initialSuffix.length;
    let totalBytes = initialSuffix.reduce((sum, rec) => sum + rec.byteLength, 0);
    const appended: Uint8Array[] = [];
    let lastOffset =
      joined.origin.kind === 'checkpoint'
        ? (joined.origin.checkpoint.suffix?.offset ?? joined.origin.checkpoint.offset)
        : (joined.origin.suffix?.offset ?? '');
    const observedTip = cached.latestTip();
    let lastTipLength = Math.max(view.length, observedTip?.length ?? view.length);
    let caughtUp =
      observedTip !== undefined &&
      view.length === observedTip.length &&
      view.head.equals(observedTip.head);
    let shouldReanchor = false;
    const canReanchor = (tipLength: number) =>
      input.anchor.kind === 'first-use' &&
      attempt + 1 < maxAttempts &&
      LATEST_CHECKPOINT(tipLength) > initialCheckpoint;

    const maxPages = suffixBudget ? 129 : MAX_AUTHENTICATED_SUFFIX_PAGES;
    for (let pageIndex = 0; !caughtUp && pageIndex < maxPages; pageIndex++) {
      let requestLimit = 129;
      if (suffixBudget) {
        const remaining = suffixBudget.maxRecords - totalRecords;
        if (remaining <= 0) {
          if (lastTipLength > view.length) {
            if (canReanchor(lastTipLength)) {
              shouldReanchor = true;
              break;
            }
            return yield* fail('snapshot-budget-exceeded');
          }
          const probe = yield* source
            .readRecords(view.length, 1)
            .pipe(Effect.mapError(mapJoinFailure));
          if (probe.records.length > 0 || probe.tip.length > view.length) {
            if (canReanchor(probe.tip.length)) {
              shouldReanchor = true;
              break;
            }
            return yield* fail('snapshot-budget-exceeded');
          }
          caughtUp = true;
          break;
        }
        requestLimit = Math.min(129, remaining);
      }
      const page = yield* source
        .readRecords(view.length, requestLimit)
        .pipe(Effect.mapError(mapJoinFailure));
      if (page.records.length > requestLimit)
        return yield* fail(suffixBudget ? 'snapshot-budget-exceeded' : 'conflict');
      lastTipLength = Math.max(lastTipLength, page.tip.length);
      if (page.records.length === 0) {
        if (page.tip.length !== view.length || !page.tip.head.equals(view.head))
          return yield* fail('conflict');
        caughtUp = true;
        break;
      }
      const pageBytes = page.records.reduce((sum, rec) => sum + rec.byteLength, 0);
      if (
        suffixBudget &&
        (totalRecords + page.records.length > suffixBudget.maxRecords ||
          totalBytes + pageBytes > suffixBudget.maxBytes ||
          totalRecords + (page.tip.length - view.length) > suffixBudget.maxRecords)
      ) {
        if (canReanchor(lastTipLength)) {
          shouldReanchor = true;
          break;
        }
        return yield* fail('snapshot-budget-exceeded');
      }
      const nextLength = view.length + page.records.length;
      const last = page.records.at(-1)!;
      view = yield* extendLedgerEffect(view, page.records, {
        head: hashRecordBytes(last),
        length: nextLength,
      }).pipe(Effect.mapError(mapJoinFailure));
      for (const rec of page.records) appended.push(new Uint8Array(rec));
      totalRecords += page.records.length;
      totalBytes += pageBytes;
      lastOffset = page.nextOffset;
      if (view.length >= page.tip.length) {
        if (page.tip.length === view.length && !page.tip.head.equals(view.head))
          return yield* fail('conflict');
        caughtUp = true;
        break;
      }
      if (suffixBudget && totalRecords >= suffixBudget.maxRecords) {
        if (canReanchor(lastTipLength)) {
          shouldReanchor = true;
          break;
        }
        return yield* fail('snapshot-budget-exceeded');
      }
    }

    if (shouldReanchor) {
      cached.clear();
      continue;
    }

    if (!caughtUp || view.length < lastTipLength) {
      return yield* fail(suffixBudget ? 'snapshot-budget-exceeded' : 'invalid-input');
    }

    const origin = attachSuffix(joined.origin, appended, lastOffset);
    return {
      origin,
      view,
      ...(joined.suffixBudget ? { suffixBudget: joined.suffixBudget } : {}),
    };
  }

  return yield* fail('snapshot-budget-exceeded');
});

/**
 * Account pairing (specs/e2ee/snapshot-join.md): locate the MAC-bound `admissionRecordHash`
 * using untrusted positional reads, authenticate backward to the nearest checkpoint, verify
 * its snapshot, and catch up the suffix.
 */
export const joinWorkspaceFromAdmission = Effect.fnUntraced(function* (input: {
  readonly genesis: Bytes.GenesisHash;
  readonly admissionRecordHash: Bytes.RecordHash;
}): Effect.fn.Return<
  LedgerJoin & { readonly genesisRecord: Uint8Array; readonly admissionRecord: Uint8Array },
  PersonalHostError,
  LedgerJoinSource
> {
  const cached = makeCachingJoinSource(yield* LedgerJoinSource);
  const source = cached.source;
  const first = yield* source.readRecords(0, 1).pipe(Effect.mapError(mapJoinFailure));
  const genesisRecord = first.records[0];
  if (
    !genesisRecord ||
    toHex(hashRecordBytes(genesisRecord).toBytes()) !== toHex(input.genesis.toBytes())
  )
    return yield* fail('conflict');
  if (!Number.isSafeInteger(first.tip.length) || first.tip.length < 1)
    return yield* fail('conflict');

  let admissionPositionHint: number | undefined;
  let admissionRecord: Uint8Array | undefined;
  let knownTipLength = first.tip.length;
  const scanRange = (rangeStart: number, rangeEnd: number) =>
    Effect.gen(function* () {
      let cursor = rangeStart;
      while (cursor < rangeEnd) {
        const page = yield* source
          .readRecords(cursor, Math.min(129, rangeEnd - cursor))
          .pipe(Effect.mapError(mapJoinFailure));
        if (page.tip.length > knownTipLength) knownTipLength = page.tip.length;
        if (page.records.length === 0) break;
        for (let i = 0; i < page.records.length; i++) {
          const record = page.records[i]!;
          if (hashRecordBytes(record).equals(input.admissionRecordHash)) {
            admissionPositionHint = cursor + i;
            admissionRecord = new Uint8Array(record);
            return;
          }
        }
        cursor += page.records.length;
      }
    });

  const initialWindowStart = LATEST_CHECKPOINT(first.tip.length);
  yield* scanRange(initialWindowStart, first.tip.length);

  // If the ledger grew concurrently after `first`, probe forward before scanning back to genesis.
  let forwardCursor = first.tip.length;
  for (
    let fw = 0;
    admissionPositionHint === undefined &&
    fw < MAX_ADMISSION_FORWARD_WINDOWS &&
    forwardCursor < knownTipLength;
    fw++
  ) {
    const nextEnd = Math.min(knownTipLength, forwardCursor + 129);
    yield* scanRange(forwardCursor, nextEnd);
    forwardCursor = nextEnd;
  }

  let windowStart = initialWindowStart - 129;
  for (
    let w = 0;
    admissionPositionHint === undefined && w < MAX_ADMISSION_SEARCH_WINDOWS && windowStart >= 0;
    w++
  ) {
    yield* scanRange(windowStart, windowStart + 129);
    if (admissionPositionHint !== undefined) break;
    if (windowStart === 0) break;
    windowStart -= 129;
  }
  if (admissionPositionHint === undefined || !admissionRecord) return yield* fail('conflict');

  const decoded = decodeRecord(admissionRecord);
  if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary')
    return yield* fail('conflict');

  const joined = yield* joinWorkspaceFromAnchor({
    anchor: {
      kind: 'admission',
      genesis: input.genesis,
      admissionRecordHash: input.admissionRecordHash,
    },
    admissionPositionHint,
  }).pipe(Effect.provideService(LedgerJoinSource, source));
  return {
    ...joined,
    genesisRecord: new Uint8Array(genesisRecord),
    admissionRecord,
  };
});

const sliceBytes = (bytes: Uint8Array, maxPage: number): Uint8Array[] => {
  if (bytes.byteLength === 0) return [new Uint8Array()];
  const out: Uint8Array[] = [];
  for (let pos = 0; pos < bytes.byteLength; pos += maxPage) {
    out.push(new Uint8Array(bytes.subarray(pos, Math.min(bytes.byteLength, pos + maxPage))));
  }
  return out;
};

const packRecords = (records: readonly Uint8Array[], maxPage: number): Uint8Array[] => {
  if (records.length === 0) return [];
  const pages: Uint8Array[] = [];
  let batch: Uint8Array[] = [];
  let batchBytes = 4;
  const flush = () => {
    if (batch.length === 0) return;
    const out = new Uint8Array(batchBytes);
    const view = new DataView(out.buffer, out.byteOffset, batchBytes);
    view.setUint32(0, batch.length, false);
    let pos = 4;
    for (const rec of batch) {
      view.setUint32(pos, rec.byteLength, false);
      pos += 4;
      out.set(rec, pos);
      pos += rec.byteLength;
    }
    pages.push(out);
    batch = [];
    batchBytes = 4;
  };
  for (const rec of records) {
    const entryBytes = 4 + rec.byteLength;
    if (batch.length > 0 && batchBytes + entryBytes > maxPage) flush();
    batch.push(rec);
    batchBytes += entryBytes;
    if (batchBytes >= maxPage) flush();
  }
  flush();
  return pages;
};

const unpackRecords = (pages: readonly Uint8Array[]): Uint8Array[] | null => {
  const records: Uint8Array[] = [];
  for (const page of pages) {
    if (page.byteLength < 4) return null;
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const count = view.getUint32(0, false);
    let pos = 4;
    for (let i = 0; i < count; i++) {
      if (pos + 4 > page.byteLength) return null;
      const len = view.getUint32(pos, false);
      pos += 4;
      if (pos + len > page.byteLength) return null;
      records.push(new Uint8Array(page.subarray(pos, pos + len)));
      pos += len;
    }
    if (pos !== page.byteLength) return null;
  }
  return records;
};

const concatBytes = (slices: readonly Uint8Array[]): Uint8Array => {
  const total = slices.reduce((sum, s) => sum + s.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const s of slices) {
    out.set(s, pos);
    pos += s.byteLength;
  }
  return out;
};

/** Encode a verified checkpoint/genesis join origin into <= 1.5 MiB binary pages so large genesis records, snapshots and suffixes fit within IndexedDB page caps. */
export function encodeCheckpointOrigin(origin: LedgerJoin['origin']): readonly Uint8Array[] {
  const utf8 = (value: string) => new TextEncoder().encode(value);
  const encodeBudget = (budget?: {
    readonly maxRecords: number;
    readonly maxBytes: number;
  }): CborValue => (budget ? ([budget.maxRecords, budget.maxBytes] as CborValue[]) : null);
  if (origin.kind === 'genesis') {
    const suffixPages = origin.suffix ? packRecords(origin.suffix.records, CHUNK_PAGE_MAX) : [];
    const suffixMeta: CborValue = origin.suffix
      ? ([utf8(origin.suffix.offset), suffixPages.length] as CborValue[])
      : null;
    const payload: CborValue[] = [2, 0, suffixMeta, encodeBudget(origin.suffixBudget)];
    const meta = Result.getOrThrow(encodeCbor(payload));
    return [meta, new Uint8Array(origin.record), ...suffixPages];
  }
  const { join, offset, suffix, suffixBudget } = origin.checkpoint;
  const snapshotPages = sliceBytes(join.snapshot, CHUNK_PAGE_MAX);
  const suffixPages = suffix ? packRecords(suffix.records, CHUNK_PAGE_MAX) : [];
  const suffixMeta: CborValue = suffix
    ? ([utf8(suffix.offset), suffixPages.length] as CborValue[])
    : null;
  const anchorState: CborValue = join.anchorState
    ? ([
        join.anchorState.position,
        join.anchorState.head.toBytes(),
        join.anchorState.stateDigest.toBytes(),
      ] as CborValue[])
    : null;
  const payload: CborValue[] = [
    2,
    1,
    join.position,
    join.checkpointHash ? join.checkpointHash.toBytes() : null,
    anchorState,
    join.budget,
    utf8(offset),
    snapshotPages.length,
    suffixMeta,
    encodeBudget(suffixBudget),
  ];
  const meta = Result.getOrThrow(encodeCbor(payload));
  return [meta, new Uint8Array(join.checkpointRecord), ...snapshotPages, ...suffixPages];
}

const MAX_EXTEND_BATCH_BYTES = 32 * 1024 * 1024;

export const extendLedgerChunked = Effect.fnUntraced(function* (
  initial: LedgerView,
  records: readonly Uint8Array[],
  maxBatchBytes = MAX_EXTEND_BATCH_BYTES
): Effect.fn.Return<LedgerView, PersonalHostError> {
  let view = initial;
  let start = 0;
  while (start < records.length) {
    let end = start;
    let bytes = 0;
    while (end < records.length) {
      const nextBytes = records[end]!.byteLength;
      if (end > start && bytes + nextBytes > maxBatchBytes) break;
      bytes += nextBytes;
      end++;
    }
    const batch = records.slice(start, end);
    view = yield* extendLedgerEffect(view, batch, {
      head: hashRecordBytes(batch.at(-1)!),
      length: view.length + batch.length,
    }).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
    start = end;
  }
  return view;
});

/** Decode and cryptographically re-verify a stored checkpoint/genesis join origin. */
export const decodeCheckpointOrigin = Effect.fnUntraced(function* (
  genesis: Bytes.GenesisHash,
  chunks: readonly Uint8Array[]
): Effect.fn.Return<LedgerJoin, PersonalHostError> {
  if (chunks.length < 2) return yield* fail('corrupt');
  const decoded = decodeCbor(chunks[0]!);
  if (Result.isFailure(decoded) || !Array.isArray(decoded.success)) return yield* fail('corrupt');
  const arr = decoded.success;
  const decodeUtf8 = (value: unknown): string | null => {
    if (!(value instanceof Uint8Array)) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(value);
    } catch {
      return null;
    }
  };
  const parseSuffixMeta = (value: unknown, startChunk: number) => {
    if (value === null) return chunks.length === startChunk ? undefined : null;
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[1] !== 'number' ||
      !Number.isSafeInteger(value[1]) ||
      value[1] < 0 ||
      chunks.length !== startChunk + value[1]
    )
      return null;
    const offset = decodeUtf8(value[0]);
    if (offset === null) return null;
    const records = unpackRecords(chunks.slice(startChunk));
    if (records === null) return null;
    return { offset, records };
  };
  const parseBudget = (value: unknown) => {
    if (value === null) return undefined;
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[0] !== 'number' ||
      typeof value[1] !== 'number' ||
      !Number.isSafeInteger(value[0]) ||
      !Number.isSafeInteger(value[1]) ||
      value[0] < 0 ||
      value[1] < 0
    )
      return null;
    return { maxRecords: value[0], maxBytes: value[1] };
  };

  if (arr[0] !== 2) return yield* fail('corrupt');
  if (arr[1] === 0) {
    if (arr.length !== 4) return yield* fail('corrupt');
    const record = new Uint8Array(chunks[1]!);
    const suffix = parseSuffixMeta(arr[2], 2);
    const suffixBudget = parseBudget(arr[3]);
    if (suffix === null || suffixBudget === null) return yield* fail('corrupt');
    let view = yield* verifyLedgerEffect({
      anchor: genesis,
      records: [record],
      checkpoint: { head: hashRecordBytes(record), length: 1 },
    }).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
    if (suffix && suffix.records.length > 0) {
      view = yield* extendLedgerChunked(view, suffix.records);
    }
    return {
      origin: {
        kind: 'genesis',
        record,
        ...(suffix ? { suffix } : {}),
        ...(suffixBudget ? { suffixBudget } : {}),
      },
      view,
      ...(suffixBudget ? { suffixBudget } : {}),
    };
  }
  if (arr[1] === 1) {
    const offset = decodeUtf8(arr[6]);
    const snapshotPageCount = arr[7];
    if (
      arr.length !== 10 ||
      typeof arr[2] !== 'number' ||
      !Number.isSafeInteger(arr[2]) ||
      typeof arr[5] !== 'number' ||
      !Number.isSafeInteger(arr[5]) ||
      offset === null ||
      typeof snapshotPageCount !== 'number' ||
      !Number.isSafeInteger(snapshotPageCount) ||
      snapshotPageCount < 1 ||
      chunks.length < 2 + snapshotPageCount
    )
      return yield* fail('corrupt');
    const position = arr[2];
    const checkpointRecord = new Uint8Array(chunks[1]!);
    const checkpointHash =
      arr[3] === null
        ? undefined
        : arr[3] instanceof Uint8Array
          ? Result.getOrUndefined(Bytes.recordHash(arr[3]))
          : null;
    if (checkpointHash === null) return yield* fail('corrupt');
    let anchorState:
      | {
          readonly position: number;
          readonly head: Bytes.RecordHash;
          readonly stateDigest: Bytes.StateDigest;
        }
      | undefined;
    if (arr[4] !== null) {
      if (
        !Array.isArray(arr[4]) ||
        arr[4].length !== 3 ||
        typeof arr[4][0] !== 'number' ||
        !(arr[4][1] instanceof Uint8Array) ||
        !(arr[4][2] instanceof Uint8Array)
      )
        return yield* fail('corrupt');
      const head = Result.getOrUndefined(Bytes.recordHash(arr[4][1]));
      const stateDigest = Result.getOrUndefined(Bytes.stateDigest(arr[4][2]));
      if (!head || !stateDigest) return yield* fail('corrupt');
      anchorState = { position: arr[4][0], head, stateDigest };
    }
    const budget = arr[5];
    const suffix = parseSuffixMeta(arr[8], 2 + snapshotPageCount);
    const suffixBudget = parseBudget(arr[9]);
    if (suffix === null || suffixBudget === null) return yield* fail('corrupt');
    const snapshot = concatBytes(chunks.slice(2, 2 + snapshotPageCount));
    const join = {
      genesis,
      position,
      checkpointRecord,
      ...(checkpointHash ? { checkpointHash } : {}),
      ...(anchorState ? { anchorState } : {}),
      snapshot,
      budget,
    };
    let view = yield* Effect.fromResult(verifyCheckpointJoin(join)).pipe(
      Effect.mapError((cause) => fail('corrupt', cause))
    );
    if (suffix && suffix.records.length > 0) {
      view = yield* extendLedgerChunked(view, suffix.records);
    }
    return {
      origin: {
        kind: 'checkpoint',
        checkpoint: {
          join,
          offset,
          ...(suffix ? { suffix } : {}),
          ...(suffixBudget ? { suffixBudget } : {}),
        },
      },
      view,
      ...(suffixBudget ? { suffixBudget } : {}),
    };
  }
  return yield* fail('corrupt');
});

/** Single-BLOB wrapper for SQLite storage: u32be(chunkCount) || repeat(u32be(len) || chunk). */
export function encodeCheckpointOriginBlob(origin: LedgerJoin['origin']): Uint8Array {
  const chunks = encodeCheckpointOrigin(origin);
  const totalBytes = 4 + chunks.reduce((sum, chunk) => sum + 4 + chunk.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, totalBytes);
  view.setUint32(0, chunks.length, false);
  let pos = 4;
  for (const chunk of chunks) {
    view.setUint32(pos, chunk.byteLength, false);
    pos += 4;
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/** Decode and cryptographically re-verify a single-BLOB SQLite checkpoint/genesis origin. */
export const decodeCheckpointOriginBlob = (
  genesis: Bytes.GenesisHash,
  blob: Uint8Array
): Effect.Effect<LedgerJoin, PersonalHostError> => {
  if (!(blob instanceof Uint8Array) || blob.byteLength < 4) return fail('corrupt');
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = view.getUint32(0, false);
  if (count < 2 || count > 20_000) return fail('corrupt');
  const chunks: Uint8Array[] = [];
  let pos = 4;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > blob.byteLength) return fail('corrupt');
    const len = view.getUint32(pos, false);
    pos += 4;
    if (pos + len > blob.byteLength) return fail('corrupt');
    chunks.push(blob.subarray(pos, pos + len));
    pos += len;
  }
  if (pos !== blob.byteLength) return fail('corrupt');
  return decodeCheckpointOrigin(genesis, chunks);
};
