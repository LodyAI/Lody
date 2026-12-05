import { Cause, Effect, Result } from 'effect';
import { joinFromAnchor, type LedgerJoin } from '@lody/e2ee-core';
import {
  Bytes,
  decodeCbor,
  decodeRecord,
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
const DEFAULT_SUFFIX_BUDGET = { maxRecords: 16384, maxBytes: 32 * 1024 * 1024 } as const;
const MAX_ADMISSION_SEARCH_WINDOWS = 256;
const MAX_SUFFIX_PAGES = 256;

/** Whether a failure (or its bounded cause chain) indicates a checkpoint snapshot or first-use suffix budget refusal. */
export function isSnapshotBudgetExceeded(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 8 || value === null || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof PersonalHostError && value.code === 'snapshot-budget-exceeded')
      return true;
    if ('code' in value) {
      const code = (value as { code: unknown }).code;
      if (code === 'oversize' || code === 'read-too-large' || code === 'snapshot-budget-exceeded')
        return true;
    }
    if (Cause.isCause(value)) {
      for (const reason of value.reasons) {
        const inner = Cause.isFailReason(reason)
          ? reason.error
          : Cause.isDieReason(reason)
            ? reason.defect
            : undefined;
        if (visit(inner, depth + 1)) return true;
      }
      return false;
    }
    if ('cause' in value) return visit((value as { cause: unknown }).cause, depth + 1);
    return false;
  };
  return visit(error, 0);
}

const mapJoinFailure = (error: unknown): PersonalHostError => {
  if (error instanceof PersonalHostError) return error;
  if (isSnapshotBudgetExceeded(error)) return fail('snapshot-budget-exceeded', error);
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (code === 'upgrade-required') return fail('upgrade-required', error);
    if (
      code === 'checkpoint-mismatch' ||
      code === 'wrong-parent' ||
      code === 'canonical' ||
      code === 'invalid-signature'
    )
      return fail('conflict', error);
  }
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
 * {@link LedgerJoinSource}. Maps budget refusals to `snapshot-budget-exceeded`.
 */
export const joinWorkspaceFromAnchor = Effect.fnUntraced(function* (input: {
  readonly anchor: JoinAnchor;
  readonly admissionPositionHint?: number;
}): Effect.fn.Return<LedgerJoin, PersonalHostError, LedgerJoinSource> {
  const joined = yield* joinFromAnchor(
    input.anchor,
    input.admissionPositionHint === undefined
      ? {}
      : { admissionPositionHint: input.admissionPositionHint }
  ).pipe(Effect.mapError(mapJoinFailure));

  const source = yield* LedgerJoinSource;
  const suffixLimit = joined.suffixBudget ?? DEFAULT_SUFFIX_BUDGET;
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

  for (let pageIndex = 0; pageIndex < MAX_SUFFIX_PAGES; pageIndex++) {
    const page = yield* source.readRecords(view.length, 129).pipe(Effect.mapError(mapJoinFailure));
    if (page.records.length === 0) {
      if (page.tip.length > view.length) return yield* fail('conflict');
      break;
    }
    const pageBytes = page.records.reduce((sum, rec) => sum + rec.byteLength, 0);
    if (
      totalRecords + page.records.length > suffixLimit.maxRecords ||
      totalBytes + pageBytes > suffixLimit.maxBytes
    ) {
      return yield* fail(
        input.anchor.kind === 'first-use' ? 'snapshot-budget-exceeded' : 'invalid-input'
      );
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
    if (view.length >= page.tip.length) break;
  }

  const origin = attachSuffix(joined.origin, appended, lastOffset);
  return {
    origin,
    view,
    ...(joined.suffixBudget ? { suffixBudget: joined.suffixBudget } : {}),
  };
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
  const source = yield* LedgerJoinSource;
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
  let windowStart = LATEST_CHECKPOINT(first.tip.length);
  for (let w = 0; w < MAX_ADMISSION_SEARCH_WINDOWS && windowStart >= 0; w++) {
    const windowLimit = Math.min(129, first.tip.length - windowStart);
    if (windowLimit < 1) break;
    let offset = 0;
    while (offset < windowLimit) {
      const page = yield* source
        .readRecords(windowStart + offset, windowLimit - offset)
        .pipe(Effect.mapError(mapJoinFailure));
      if (page.records.length === 0) break;
      for (let i = 0; i < page.records.length; i++) {
        const record = page.records[i]!;
        if (hashRecordBytes(record).equals(input.admissionRecordHash)) {
          admissionPositionHint = windowStart + offset + i;
          admissionRecord = new Uint8Array(record);
          break;
        }
      }
      if (admissionPositionHint !== undefined) break;
      offset += page.records.length;
    }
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
  });
  return {
    ...joined,
    genesisRecord: new Uint8Array(genesisRecord),
    admissionRecord,
  };
});

/** Encode a verified checkpoint/genesis join origin into binary chunks (chunk 0 = CBOR metadata, followed by optional snapshot and suffix records). */
export function encodeCheckpointOrigin(origin: LedgerJoin['origin']): readonly Uint8Array[] {
  const utf8 = (value: string) => new TextEncoder().encode(value);
  const encodeSuffixMeta = (suffix?: {
    readonly records: readonly Uint8Array[];
    readonly offset: string;
  }): CborValue => (suffix ? ([utf8(suffix.offset), suffix.records.length] as CborValue[]) : null);
  const encodeBudget = (budget?: {
    readonly maxRecords: number;
    readonly maxBytes: number;
  }): CborValue => (budget ? ([budget.maxRecords, budget.maxBytes] as CborValue[]) : null);
  if (origin.kind === 'genesis') {
    const suffixRecords = origin.suffix?.records.map((r) => new Uint8Array(r)) ?? [];
    const payload: CborValue[] = [
      1,
      0,
      new Uint8Array(origin.record),
      encodeSuffixMeta(origin.suffix),
      encodeBudget(origin.suffixBudget),
    ];
    const meta = Result.getOrThrow(encodeCbor(payload));
    return [meta, ...suffixRecords];
  }
  const { join, offset, suffix, suffixBudget } = origin.checkpoint;
  const suffixRecords = suffix?.records.map((r) => new Uint8Array(r)) ?? [];
  const anchorState: CborValue = join.anchorState
    ? ([
        join.anchorState.position,
        join.anchorState.head.toBytes(),
        join.anchorState.stateDigest.toBytes(),
      ] as CborValue[])
    : null;
  const payload: CborValue[] = [
    1,
    1,
    join.position,
    new Uint8Array(join.checkpointRecord),
    join.checkpointHash ? join.checkpointHash.toBytes() : null,
    anchorState,
    join.budget,
    utf8(offset),
    encodeSuffixMeta(suffix),
    encodeBudget(suffixBudget),
  ];
  const meta = Result.getOrThrow(encodeCbor(payload));
  return [meta, new Uint8Array(join.snapshot), ...suffixRecords];
}

/** Decode and cryptographically re-verify a stored checkpoint/genesis join origin. */
export const decodeCheckpointOrigin = Effect.fnUntraced(function* (
  genesis: Bytes.GenesisHash,
  chunks: readonly Uint8Array[]
): Effect.fn.Return<LedgerJoin, PersonalHostError> {
  if (chunks.length < 1) return yield* fail('corrupt');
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
    return {
      offset,
      records: chunks.slice(startChunk).map((r) => new Uint8Array(r)),
    };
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

  if (arr[0] !== 1) return yield* fail('corrupt');
  if (arr[1] === 0) {
    if (arr.length !== 5 || !(arr[2] instanceof Uint8Array)) return yield* fail('corrupt');
    const record = new Uint8Array(arr[2]);
    const suffix = parseSuffixMeta(arr[3], 1);
    const suffixBudget = parseBudget(arr[4]);
    if (suffix === null || suffixBudget === null) return yield* fail('corrupt');
    let view = yield* verifyLedgerEffect({
      anchor: genesis,
      records: [record],
      checkpoint: { head: hashRecordBytes(record), length: 1 },
    }).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
    if (suffix && suffix.records.length > 0) {
      view = yield* extendLedgerEffect(view, suffix.records, {
        head: hashRecordBytes(suffix.records.at(-1)!),
        length: 1 + suffix.records.length,
      }).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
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
    const offset = decodeUtf8(arr[7]);
    if (
      arr.length !== 10 ||
      chunks.length < 2 ||
      typeof arr[2] !== 'number' ||
      !Number.isSafeInteger(arr[2]) ||
      !(arr[3] instanceof Uint8Array) ||
      typeof arr[6] !== 'number' ||
      !Number.isSafeInteger(arr[6]) ||
      offset === null
    )
      return yield* fail('corrupt');
    const position = arr[2];
    const checkpointRecord = new Uint8Array(arr[3]);
    const checkpointHash =
      arr[4] === null
        ? undefined
        : arr[4] instanceof Uint8Array
          ? Result.getOrUndefined(Bytes.recordHash(arr[4]))
          : null;
    if (checkpointHash === null) return yield* fail('corrupt');
    let anchorState:
      | {
          readonly position: number;
          readonly head: Bytes.RecordHash;
          readonly stateDigest: Bytes.StateDigest;
        }
      | undefined;
    if (arr[5] !== null) {
      if (
        !Array.isArray(arr[5]) ||
        arr[5].length !== 3 ||
        typeof arr[5][0] !== 'number' ||
        !(arr[5][1] instanceof Uint8Array) ||
        !(arr[5][2] instanceof Uint8Array)
      )
        return yield* fail('corrupt');
      const head = Result.getOrUndefined(Bytes.recordHash(arr[5][1]));
      const stateDigest = Result.getOrUndefined(Bytes.stateDigest(arr[5][2]));
      if (!head || !stateDigest) return yield* fail('corrupt');
      anchorState = { position: arr[5][0], head, stateDigest };
    }
    const budget = arr[6];
    const suffix = parseSuffixMeta(arr[8], 2);
    const suffixBudget = parseBudget(arr[9]);
    if (suffix === null || suffixBudget === null) return yield* fail('corrupt');
    const snapshot = new Uint8Array(chunks[1]!);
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
      view = yield* extendLedgerEffect(view, suffix.records, {
        head: hashRecordBytes(suffix.records.at(-1)!),
        length: view.length + suffix.records.length,
      }).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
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
  if (count < 1 || count > 20_000) return fail('corrupt');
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
