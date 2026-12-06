import {
  checkpointStateDigest,
  verifiedSnapshotState,
  proposalOf,
  noteOf,
  stateDigestOf,
  encodeRetainedState,
  decodeRetainedState,
  type SnapshotTrust,
} from './snapshot-codec';
import { Chunk, Effect, HashMap, HashSet, Option, Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  genesisHash,
  recordHash,
  signingPublicKey,
  epochNumber,
  signature as parseSignature,
  type SigningPublicKey,
  type GenesisHash,
  type RecordHash,
} from '../foundation/bytes';
import { bytesEqual, copyBytes } from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import { verifyComposite, verifyCompositeSync } from '../crypto/composite-signature';
import { deviceIdOf } from '../crypto/device-keys';
import { LedgerError } from './errors';
import {
  activeDevice,
  applyOperation,
  CONTENT_WRITER_KINDS,
  cloneState,
  historicalByTransport,
  stateGet,
  hashAt,
  genesisState,
  inspectState,
  type InternalState,
  deviceIdHex,
  type DeviceIdHex,
  type LedgerState,
  type HistoricalContentAuthor,
  type EpochHistoryPacket,
} from './policy';
import {
  RECORD_SIGNATURE_CONTEXT,
  decodeRecord,
  fail,
  decodeRecordBody,
  fixedPositionHolds,
  INITIAL_CAPABILITIES,
  hashRecordBody,
  CHECKPOINT_INTERVAL,
  isEpochPublication,
} from './records';

/** A ledger tip (head at a length), independently obtained as an expected endpoint. Not a tag 13 checkpoint, nor proof of global freshness. */
export interface LedgerTip {
  readonly head: RecordHash;
  readonly length: number;
}
declare const verified: unique symbol;
/** A genuine, library-verified ledger view: genesis, head, length and the state it proves. Only this library constructs views. */
export interface LedgerView {
  readonly [verified]: true;
  readonly genesis: GenesisHash;
  readonly head: RecordHash;
  readonly length: number;
  readonly verification: 'full-history' | 'endorsed-snapshot';
  /** First record position for which this view carries a verified hash. */
  readonly historyStart: number;
  inspectState(): LedgerState;
  /** Verified current/historical classification of a deviceId (lowercase hex), for an exact local refusal. */
  classifyDevice?: (
    deviceIdHex: DeviceIdHex
  ) => 'active' | 'revoked' | 'member-removed' | 'unknown';
}
// Derived interval lookup is cached per immutable genuine state, so ordinary
// history recovery does not repeatedly scan every epoch publication.
const abandonmentRanges = new WeakMap<InternalState, readonly (readonly [number, number])[]>();
function abandonedAt(state: InternalState, epoch: number): boolean {
  let ranges = abandonmentRanges.get(state);
  if (!ranges) {
    const merged: [number, number][] = [];
    const links = [...state.historyPackets]
      .flatMap(([, row]) =>
        row.baseEpoch === undefined ? [] : [[row.baseEpoch + 1, row.epoch - 1] as [number, number]]
      )
      .sort(([a], [b]) => a - b);
    for (const [start, end] of links) {
      const last = merged.at(-1);
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    ranges = merged;
    abandonmentRanges.set(state, ranges);
  }
  let left = 0,
    right = ranges.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    const [start, end] = ranges[middle]!;
    if (epoch < start) right = middle;
    else if (epoch > end) left = middle + 1;
    else return true;
  }
  return false;
}
// Closure-backed objects have no reflective constructor or exposed live state.
const states = new WeakMap<object, InternalState>();
/** Internal-only read access to a genuine view's persistent state without Map copies. */
export function internalViewState(view: LedgerView): Readonly<InternalState> | undefined {
  return states.get(view);
}
function viewOf(state: InternalState): LedgerView {
  const view: LedgerView = Object.freeze(
    Object.assign(Object.create(null), {
      genesis: state.genesis,
      head: hashAt(state, state.hashes.length - 1)!,
      length: state.hashesOffset + state.hashes.length,
      verification: state.verification,
      historyStart: state.hashesOffset,
      inspectState: () => inspectState(state),
      classifyDevice: (deviceIdHex: DeviceIdHex) => {
        const device = activeDevice(state, deviceIdHex);
        if (device)
          return HashMap.has(state.members, keyId(device.membershipId.toBytes()))
            ? 'active'
            : 'member-removed';
        const historical = stateGet(state.deviceHistory, deviceIdHex);
        if (!historical) return 'unknown';
        return HashMap.has(state.members, keyId(historical.membershipId.toBytes()))
          ? 'revoked'
          : 'member-removed';
      },
    })
  );
  states.set(view, state);
  return view;
}
const positioned = (position: number, bytes: Uint8Array) => (error: LedgerError) => {
  const body = error.code === 'upgrade-required' ? decodeRecordBody(bytes) : undefined;
  return new LedgerError({
    code: error.code,
    position,
    ...(body ? { head: hashRecordBody(body).toBytes() } : {}),
  });
};
function replay(
  initial: InternalState | undefined,
  anchor: GenesisHash,
  records: readonly Uint8Array[],
  checkpoint: LedgerTip
) {
  return Result.gen(function* () {
    if (
      !Number.isSafeInteger(checkpoint.length) ||
      checkpoint.length < 1 ||
      checkpoint.length !==
        (initial ? initial.hashesOffset + initial.hashes.length : 0) + records.length
    )
      return yield* fail('checkpoint-mismatch');
    let state = initial;
    for (const bytes of records) {
      const position = state ? state.hashesOffset + state.hashes.length : 0;
      const step = Result.gen(function* () {
        const record = yield* decodeRecord(bytes);
        const hash = hashRecordBody(record.bodyBytes);
        const body = record.body;
        let controlKey: Uint8Array;
        if (!state) {
          if (body.type !== 'genesis') return yield* fail('genesis-mismatch');
          if (!bytesEqual(hash.toBytes(), anchor.toBytes())) return yield* fail('wrong-anchor');
          controlKey = body.keyBundle.controlPublicKey;
        } else {
          if (body.type !== 'ordinary') return yield* fail('genesis-mismatch');
          if (!body.previousHash.equals(hashAt(state, state.hashes.length - 1)!))
            return yield* fail('wrong-parent');
          if (!fixedPositionHolds(position, body.operation))
            return yield* fail('invalid-operation');
          const signer = activeDevice(state, keyId(body.signer.toBytes()));
          if (!signer) return yield* fail('unauthorized');
          controlKey = signer.keyBundle.controlPublicKey;
        }
        yield* Result.mapError(
          verifyCompositeSync(
            controlKey,
            RECORD_SIGNATURE_CONTEXT,
            record.bodyBytes,
            record.signature.toBytes()
          ),
          (error) =>
            new LedgerError({
              code: error._tag === 'NativeSignatureError' ? 'native-unavailable' : error.code,
            })
        );
        if (body.type === 'genesis') return genesisState(body, anchor, hash);
        if (!state) return yield* fail('genesis-mismatch');
        if (body.operation.type === 'checkpoint') {
          if (body.operation.parentPosition !== position - 1)
            return yield* fail('invalid-operation');
          const digest = yield* checkpointStateDigest(state);
          if (!digest.equals(body.operation.stateDigest))
            return yield* fail('state-digest-mismatch');
        }
        yield* applyAuthorizedOrdinary(state, body);
        if (isEpochPublication(body.operation))
          state.epochPublications = HashMap.set(
            state.epochPublications ?? HashMap.empty(),
            body.operation.epoch,
            copyBytes(record.recordBytes)
          );
        state.hashes = Chunk.append(state.hashes, hash);
        return state;
      });
      state = yield* Result.mapError(step, positioned(position, bytes));
    }
    if (!state) return yield* fail('genesis-mismatch');
    if (!hashAt(state, state.hashes.length - 1)!.equals(checkpoint.head))
      return yield* fail('checkpoint-mismatch');
    return viewOf(state);
  });
}
/** Internal only: parsed body and private clone; not an authority constructor.
 * Possession evidence is verified off the ledger before admission (formats-v1 §5). */
export function applyAuthorizedOrdinary(
  state: InternalState,
  body: Extract<import('./records').RecordBody, { type: 'ordinary' }>
): Result.Result<void, LedgerError> {
  return applyOperation(state, body, deviceIdOf);
}
/** Full audit from a caller-pinned genesis and expected endpoint; no URL-derived trust. */
export function verifyLedger(input: {
  readonly anchor: GenesisHash;
  readonly records: readonly Uint8Array[];
  readonly checkpoint: LedgerTip;
}): Result.Result<LedgerView, LedgerError> {
  return Result.gen(function* () {
    // Revalidate/copy trusted bytes at the boundary as well.
    const anchor = yield* Result.mapError(
      genesisHash(input.anchor.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    return yield* replay(undefined, anchor, input.records, input.checkpoint);
  });
}
/** Full audit for I/O workflows. Same strict replay kernel, bounded owned input
 * and cooperative batches; no worker-selected state, trust shortcut or verifier. */
const auditLedgerEffect = Effect.fnUntraced(function* (
  input: {
    readonly anchor: GenesisHash;
    readonly records: readonly Uint8Array[];
    readonly checkpoint: LedgerTip;
  },
  initial?: LedgerView
) {
  if (initial) yield* Effect.fromResult(requireLedgerContinuation(initial, initial));
  const anchor = yield* Effect.fromResult(
    Result.mapError(
      genesisHash(input.anchor.toBytes()),
      (error) => new LedgerError({ code: error.code })
    )
  );
  const head = yield* Effect.fromResult(
    Result.mapError(
      recordHash(input.checkpoint.head.toBytes()),
      (error) => new LedgerError({ code: error.code })
    )
  );
  const length = input.checkpoint.length,
    source = input.records;
  if (!Array.isArray(source) || source.length > 1_000_000)
    return yield* new LedgerError({ code: 'oversize' });
  const count = source.length;
  if (!Number.isSafeInteger(length) || length < 1 || length !== (initial?.length ?? 0) + count)
    return yield* new LedgerError({ code: 'checkpoint-mismatch' });
  const records: Uint8Array[] = [];
  let size = 0;
  for (let index = 0; index < count; index++) {
    const row = source[index];
    if (!(row instanceof Uint8Array) || row.length > 8192)
      return yield* new LedgerError({ code: 'oversize' });
    size += row.length;
    if (size > 64 * 1024 * 1024) return yield* new LedgerError({ code: 'oversize' });
    records.push(new Uint8Array(row));
  }
  if (source.length !== count) return yield* new LedgerError({ code: 'canonical' });
  let view: LedgerView | undefined = initial;
  for (let start = 0; start < count; start += 32) {
    yield* Effect.yieldNow;
    const batch = records.slice(start, start + 32);
    const known = view ? states.get(view) : undefined;
    for (const bytes of batch) {
      const parsed = decodeRecord(bytes);
      if (Result.isFailure(parsed)) continue;
      const body = parsed.success.body;
      const controlKey =
        body.type === 'genesis'
          ? body.keyBundle.controlPublicKey
          : known && activeDevice(known, keyId(body.signer.toBytes()))?.keyBundle.controlPublicKey;
      if (!controlKey) continue;
      yield* verifyComposite(
        controlKey,
        RECORD_SIGNATURE_CONTEXT,
        parsed.success.bodyBytes,
        parsed.success.signature.toBytes()
      ).pipe(Effect.catch(() => Effect.void));
    }
    const end = start + batch.length;
    const lastBody = end === count ? undefined : decodeRecordBody(batch[batch.length - 1]!);
    const point = {
      head: lastBody ? hashRecordBody(lastBody) : head,
      length: (initial?.length ?? 0) + end,
    };
    view = yield* Effect.fromResult(
      view
        ? extendLedger(view, batch, point)
        : verifyLedger({ anchor, records: batch, checkpoint: point })
    );
  }
  if (!view || !view.head.equals(head))
    return yield* new LedgerError({ code: 'checkpoint-mismatch' });
  return view;
});
/** Effect form of `verifyLedger` that verifies signatures cooperatively. */
export const verifyLedgerEffect = (input: {
  readonly anchor: GenesisHash;
  readonly records: readonly Uint8Array[];
  readonly checkpoint: LedgerTip;
}) => auditLedgerEffect(input);
/** Effect form of `extendLedger` that verifies signatures cooperatively. */
export const extendLedgerEffect = (
  view: LedgerView,
  records: readonly Uint8Array[],
  checkpoint: LedgerTip
) =>
  Effect.suspend(() =>
    states.has(view)
      ? auditLedgerEffect({ anchor: view.genesis, records, checkpoint }, view)
      : Effect.fail(new LedgerError({ code: 'unauthorized' }))
  );
/** All-or-nothing: failed suffix leaves the preceding verified view unchanged. */
export function extendLedger(
  view: LedgerView,
  records: readonly Uint8Array[],
  checkpoint: LedgerTip
): Result.Result<LedgerView, LedgerError> {
  const state = states.get(view);
  return state
    ? replay(cloneState(state), state.genesis, records, checkpoint)
    : fail('unauthorized');
}

/** A party's own verified state at one position, to restore later. Not a snapshot: it is evidence for nobody else. */
export interface RetainedLedgerState {
  readonly bytes: Uint8Array;
  readonly genesis: GenesisHash;
  readonly head: RecordHash;
  readonly length: number;
  /** The digest this position's comparison note carries; store it with the bytes and pass it to restore to detect corruption. */
  readonly stateDigest: RecordHash;
}
/** Canonical state of a genuine view, for its holder's own storage. */
export function exportVerifiedState(
  view: LedgerView,
  budget?: number
): Result.Result<RetainedLedgerState, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  return Result.map(encodeRetainedState(state, budget), ({ bytes, stateDigest }) =>
    Object.freeze({
      bytes,
      genesis: view.genesis,
      head: view.head,
      length: view.length,
      stateDigest,
    })
  );
}
/**
 * Resume from bytes the caller itself exported and stored. Decodes without any
 * signature or curve-point recheck. When `stateDigest` (the exported one) is
 * supplied, the digest is recomputed from the bytes (one SHA-256) after they decode
 * and a mismatch fails with `state-digest-mismatch`; this detects corrupted or
 * swapped storage, not a forger who can rewrite both. Bytes of another format
 * version fail with `unknown-version`: rebuild them by full replay. Never accept
 * another party's bytes here: use endorsed snapshots.
 */
export function restoreVerifiedState(input: {
  readonly bytes: Uint8Array;
  readonly genesis: GenesisHash;
  readonly head: RecordHash;
  readonly length: number;
  readonly stateDigest?: RecordHash | undefined;
  readonly budget?: number | undefined;
}): Result.Result<LedgerView, LedgerError> {
  return Result.map(decodeRetainedState(input.bytes, input), viewOf);
}

/** What a device may do with document content at a verified view. */
export interface ContentPermissions {
  /** Host admission: active personal/machine device of a non-Guest member. */
  readonly mayWriteDocument: boolean;
  /** Current seal permission; a pending manual rotation is advisory. */
  readonly maySealNewContent: boolean;
}
/** Current permissions at this caller-selected verified endpoint, not freshness proof. */
export function contentPermissions(
  view: LedgerView,
  device: SigningPublicKey
): Result.Result<ContentPermissions, LedgerError> {
  return Result.gen(function* () {
    const state = states.get(view);
    if (!state) return yield* fail('unauthorized');
    const key = yield* Result.mapError(
      signingPublicKey(device.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    const active = stateGet(state.devices, keyId(key.toBytes()));
    const member = active && stateGet(state.members, keyId(active.membershipId.toBytes()));
    const mayWriteDocument = !!(
      active &&
      CONTENT_WRITER_KINDS.has(active.kind) &&
      member &&
      member.role !== 'guest'
    );
    return Object.freeze({
      mayWriteDocument,
      maySealNewContent: mayWriteDocument,
    });
  });
}
/** Exact signed publication actually verified in this view's retained history. */
export function epochPublicationRecord(
  view: LedgerView,
  epoch: number
): Result.Result<Uint8Array, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const row = state.epochPublications && stateGet(state.epochPublications, epoch);
  return row ? Result.succeed(copyBytes(row)) : fail('unauthorized');
}
/** Owns a detached packet copy. Signed publication is not authenticated decryption. */
export function epochHistoryPacket(
  view: LedgerView,
  epoch: number
): Result.Result<EpochHistoryPacket, LedgerError> {
  return Result.gen(function* () {
    const state = states.get(view);
    if (!state) return yield* fail('unauthorized');
    const number = yield* Result.mapError(
      epochNumber(epoch),
      (error) => new LedgerError({ code: error.code })
    );
    const row = stateGet(state.historyPackets, number);
    return row
      ? Object.freeze({
          ...row,
          packet: copyBytes(row.packet),
          abandoned: abandonedAt(state, number),
        })
      : yield* fail('unauthorized');
  });
}

/** Verified-prefix relation only; no claim about the globally latest ledger. */
export function requireLedgerContinuation(
  previous: LedgerView,
  next: LedgerView
): Result.Result<void, LedgerError> {
  const before = states.get(previous),
    after = states.get(next);
  if (!before || !after) return fail('unauthorized');
  if (!bytesEqual(before.genesis.toBytes(), after.genesis.toBytes()))
    return fail('genesis-mismatch');
  const position = before.hashesOffset + before.hashes.length - 1;
  const index = position - after.hashesOffset;
  const head = index >= 0 ? hashAt(after, index) : undefined;
  return head && bytesEqual(head.toBytes(), hashAt(before, before.hashes.length - 1)!.toBytes())
    ? Result.succeed(undefined)
    : fail('checkpoint-mismatch');
}

/** Check unsigned-body policy/proofs against this exact verified parent; no state is published. */
export function authorizeUnsignedRecord(
  view: LedgerView,
  body: Extract<import('./records').RecordBody, { type: 'ordinary' }>
): Result.Result<void, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  if (!bytesEqual(body.previousHash.toBytes(), view.head.toBytes())) return fail('wrong-parent');
  const position = view.length;
  if (!fixedPositionHolds(position, body.operation)) return fail('invalid-operation');
  if (body.operation.type === 'checkpoint') {
    if (body.operation.parentPosition !== position - 1) return fail('invalid-operation');
    const digest = checkpointStateDigest(state);
    if (Result.isFailure(digest)) return Result.fail(digest.failure);
    if (!digest.success.equals(body.operation.stateDigest)) return fail('state-digest-mismatch');
  }
  return applyAuthorizedOrdinary(cloneState(state), body);
}

/**
 * The authority check of `authorizeUnsignedRecord` as if the writer prefix due at this
 * view (the position-1 `[9, [1, 2]]` or a checkpoint) were already appended: no fixed-position
 * rule, and position 1 sees capabilities 1 and 2. For read-only eligibility checks
 * (previews, listings) whose caller appends the prefix before actually signing.
 */
export function authorizeAfterDuePrefix(
  view: LedgerView,
  body: Extract<import('./records').RecordBody, { type: 'ordinary' }>
): Result.Result<void, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  if (!bytesEqual(body.previousHash.toBytes(), view.head.toBytes())) return fail('wrong-parent');
  if (body.operation.type === 'checkpoint') return fail('invalid-operation');
  const next = cloneState(state);
  if (view.length === 1)
    next.capabilities = HashSet.union(
      next.capabilities,
      HashSet.fromIterable(INITIAL_CAPABILITIES)
    );
  return applyAuthorizedOrdinary(next, body);
}

declare const verifiedTrust: unique symbol;
/** Snapshot qualification derived from a genuine view at the same position. */
export interface VerifiedViewSnapshotTrust {
  readonly [verifiedTrust]: true;
  readonly source: 'verified-view';
}
const snapshotPins = new WeakMap<object, { view: LedgerView; facts: SnapshotTrust }>();
/** Same-position role facts from an actual view, never a caller-supplied role object. */
export function snapshotTrustFromView(
  view: LedgerView,
  endorser: SigningPublicKey,
  headSignature: import('../foundation/bytes').Signature
): Result.Result<VerifiedViewSnapshotTrust, LedgerError> {
  return Result.gen(function* () {
    const state = states.get(view);
    if (!state) return yield* fail('unauthorized');
    const key = yield* Result.mapError(
      signingPublicKey(endorser.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    yield* proposalOf(state, key);
    const device = stateGet(state.devices, keyId(key.toBytes()))!,
      member = stateGet(state.members, keyId(device.membershipId.toBytes()))!;
    const role = member.role;
    if (role !== 'owner' && role !== 'admin') return yield* fail('unauthorized');
    const token = Object.freeze(
      Object.assign(Object.create(null), { source: 'verified-view' as const })
    ) as VerifiedViewSnapshotTrust;
    const ownedSignature = yield* Result.mapError(
      parseSignature(headSignature.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    snapshotPins.set(token, {
      view,
      facts: {
        source: 'external-confirmation',
        genesis: view.genesis,
        head: view.head,
        length: view.length,
        endorser: key,
        membershipId: device.membershipId,
        role,
        kind: 'personal',
        headSignature: ownedSignature,
      },
    });
    return token;
  });
}
/**
 * External full role/position confirmation or registered same-position view; never infer trust from disk.
 * `budget` is the receiver's download budget in bytes (larger snapshots fail `oversize`); there is
 * no fixed total, since formats-v1 §7.2's 2 MiB limits each chunk, not the snapshot.
 */
export function verifyLedgerSnapshot(input: {
  readonly snapshot: Uint8Array;
  readonly trust: SnapshotTrust | VerifiedViewSnapshotTrust;
  readonly budget?: number | undefined;
}): Result.Result<LedgerView, LedgerError> {
  return Result.gen(function* () {
    if (!input?.trust) return yield* fail('unauthorized');
    if (input.trust.source === 'verified-view') {
      const pin = snapshotPins.get(input.trust);
      if (!pin) return yield* fail('unauthorized');
      const state = yield* verifiedSnapshotState(input.snapshot, pin.facts, input.budget);
      const expected = yield* proposalOf(states.get(pin.view)!, pin.facts.endorser),
        actual = yield* proposalOf(state, pin.facts.endorser);
      if (!bytesEqual(expected.bodyBytes, actual.bodyBytes))
        return yield* fail('checkpoint-mismatch');
      return pin.view;
    }
    return viewOf(yield* verifiedSnapshotState(input.snapshot, input.trust, input.budget));
  });
}
/** Canonical snapshot body and signing bytes of a genuine view, for `signer` to endorse. */
export function prepareLedgerSnapshot(view: LedgerView, signer: SigningPublicKey) {
  const state = states.get(view);
  return state ? proposalOf(state, signer) : fail('unauthorized');
}
/** The tuple two devices compare out of band to detect a forked ledger. */
export function comparisonNote(view: LedgerView, signer: SigningPublicKey) {
  const state = states.get(view);
  return state ? noteOf(state, signer) : fail('unauthorized');
}
/**
 * The comparison digest of a genuine view without naming a note signer, for a
 * reader that holds no device in this ledger. Equal to its comparison notes' digest.
 */
export function ledgerStateDigest(view: LedgerView) {
  const state = states.get(view);
  return state ? stateDigestOf(state) : fail('unauthorized');
}
/** Who authored historical content: the device's member instance and user at admission. */
export type HistoricalContentIdentity = HistoricalContentAuthor & { readonly kind: 'member' };
/**
 * Every source (full replay, a qualified endorsed snapshot, retained state) carries
 * the full device history, so any device this ledger ever admitted has an author.
 */
export function historicalContentIdentity(
  view: LedgerView,
  device: SigningPublicKey
): Result.Result<HistoricalContentIdentity, LedgerError> {
  return Result.gen(function* () {
    const state = states.get(view);
    if (!state) return yield* fail('unauthorized');
    const key = yield* Result.mapError(
      signingPublicKey(device.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    const record = historicalByTransport(state, key.toBytes());
    if (!record) return yield* fail('unauthorized');
    return Object.freeze({
      kind: 'member' as const,
      device: key,
      deviceId: record.deviceId,
      actor: stateGet(state.membershipUsers, keyId(record.membershipId.toBytes()))!,
      memberInstance: record.membershipId,
    });
  });
}

/** Internal admission-kind lookup over genuine retained history; this grants no current or historical permission. */
export function historicalDeviceKind(view: LedgerView, device: SigningPublicKey) {
  return Result.map(
    historicalContentIdentity(view, device),
    (author) => stateGet(states.get(view)!.deviceHistory, keyId(author.deviceId.toBytes()))!.kind
  );
}

/** Only actually retained verified hashes, never an inspection object or invented pre-snapshot entry. */
export function hasVerifiedRecordHash(
  view: LedgerView,
  hash: RecordHash
): Result.Result<boolean, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  return Result.gen(function* () {
    const owned = yield* Result.mapError(
      importHash(hash),
      (error) => new LedgerError({ code: error.code })
    );
    return Chunk.some(state.hashes, (known) => known.equals(owned));
  });
}
function importHash(hash: RecordHash) {
  return recordHash(hash.toBytes());
}

/** The ledger length ending at the verified record with `hash`, or `null` when the view does not hold it. */
export function verifiedRecordLength(
  view: LedgerView,
  hash: RecordHash
): Result.Result<number | null, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  return Result.map(
    Result.mapError(importHash(hash), (error) => new LedgerError({ code: error.code })),
    (owned) => {
      const index = Chunk.findFirstIndex(state.hashes, (known) => known.equals(owned));
      return Option.isSome(index) ? state.hashesOffset + index.value + 1 : null;
    }
  );
}

/** Whether a genuine view contains the tip (head at that length) in its verified history. */
export function hasVerifiedTip(
  view: LedgerView,
  point: LedgerTip
): Result.Result<boolean, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  return Result.gen(function* () {
    if (!Number.isSafeInteger(point.length) || point.length < 1)
      return yield* fail('checkpoint-mismatch');
    const owned = yield* Result.mapError(
      recordHash(point.head.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    const index = point.length - 1 - state.hashesOffset;
    const known = index >= 0 ? hashAt(state, index) : undefined;
    return !!known && known.equals(owned);
  });
}

/**
 * The Ed25519 transport key of the device a record names by deviceId, from
 * this view's current or historical devices. Envelopes and other device
 * objects still carry that key until they move to deviceIds; this maps a
 * record signer to it and grants nothing by itself. A restored state keeps only
 * the digest of a retired device's key, so this can fail for a retired device:
 * when the key is already in hand, check it with {@link deviceHasTransportKey}.
 */
export function deviceTransportKey(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId
): Result.Result<SigningPublicKey, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const record = stateGet(state.deviceHistory, keyId(deviceId.toBytes()));
  return record?.transportPublicKey
    ? Result.succeed(record.transportPublicKey)
    : fail('unauthorized');
}

/**
 * The deviceId of the current or historical device whose Ed25519 transport key
 * is `key`, as lowercase hex, or `undefined` when this view never admitted it.
 * Device objects still signed with the transport key resolve their signer here
 * before looking it up by deviceId; this grants nothing by itself.
 */
export function deviceIdOfTransportKey(
  view: LedgerView,
  key: SigningPublicKey | Uint8Array
): DeviceIdHex | undefined {
  const state = states.get(view);
  if (!state) return undefined;
  const record = historicalByTransport(state, key instanceof Uint8Array ? key : key.toBytes());
  return record ? deviceIdHex(record.deviceId) : undefined;
}

/**
 * Whether `key` is the Ed25519 transport key of the device a record names by
 * deviceId, current or historical. Compares the component digest every state
 * source retains (formats-v1 §3.3), so the answer is the same after a retained
 * or snapshot restore that kept only the digest of a retired device's key.
 * Grants nothing by itself.
 */
export function deviceHasTransportKey(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId,
  key: SigningPublicKey
): Result.Result<boolean, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const record = stateGet(state.deviceHistory, keyId(deviceId.toBytes()));
  return Result.succeed(
    !!record && bytesEqual(sha256(key.toBytes()), record.digests.transport.toBytes())
  );
}
/** Admission identity of a device a record names by deviceId, current or historical; grants nothing. */
export function historicalDeviceIdentity(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId
): Result.Result<
  {
    readonly deviceId: import('../foundation/bytes').DeviceId;
    readonly kind: import('./records').DeviceKind;
    readonly actor: import('../foundation/bytes').UserId;
    readonly memberInstance: import('../foundation/bytes').MembershipId;
  },
  LedgerError
> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const record = stateGet(state.deviceHistory, keyId(deviceId.toBytes()));
  if (!record) return fail('unauthorized');
  return Result.succeed(
    Object.freeze({
      deviceId: record.deviceId,
      kind: record.kind,
      actor: stateGet(state.membershipUsers, keyId(record.membershipId.toBytes()))!,
      memberInstance: record.membershipId,
    })
  );
}

/**
 * The registered 97-byte device P-384 signing key of a device this view ever admitted,
 * by deviceId (current or historical), for verifying its device signatures (formats-v1 §11.2).
 * Grants nothing; `unauthorized` when the view never admitted the device.
 */
export function historicalDeviceSigningKey(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId
): Result.Result<Uint8Array<ArrayBuffer>, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const record = stateGet(state.deviceHistory, keyId(deviceId.toBytes()));
  return record ? Result.succeed(new Uint8Array(record.signingPublicKey)) : fail('unauthorized');
}
/** {@link contentPermissions} of the current device with this deviceId. */
export function deviceContentPermissions(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId
): Result.Result<ContentPermissions, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const active = activeDevice(state, keyId(deviceId.toBytes()));
  const member = active && stateGet(state.members, keyId(active.membershipId.toBytes()));
  const mayWriteDocument = !!(
    active &&
    CONTENT_WRITER_KINDS.has(active.kind) &&
    member &&
    member.role !== 'guest'
  );
  return Result.succeed(Object.freeze({ mayWriteDocument, maySealNewContent: mayWriteDocument }));
}

/**
 * Verify a composite control signature (formats-v1 §2.3) that a current device of this
 * genuine view made over `message` under the object domain `ctx`, using the control key
 * the ledger admitted for that deviceId. A retired or unknown device is `unauthorized`;
 * a wrong signature or key fails with the validation code. Grants nothing by itself.
 */
export function verifyDeviceControlSignature(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId,
  ctx: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
): Result.Result<void, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  const device = activeDevice(state, keyId(deviceId.toBytes()));
  if (!device) return fail('unauthorized');
  return Result.mapError(
    verifyCompositeSync(device.keyBundle.controlPublicKey, ctx, message, signature),
    (error) =>
      new LedgerError({
        code: error._tag === 'NativeSignatureError' ? 'native-unavailable' : error.code,
      })
  );
}

/**
 * The latest checkpoint this view verified and still holds: the highest position `0` or
 * `129·k` below its length whose record hash it retained, with that hash (the genesis
 * hash at position `0`). Member invitations carry it (formats-v1 §18.1); it grants nothing.
 */
export function latestVerifiedCheckpoint(
  view: LedgerView
): Result.Result<{ readonly position: number; readonly hash: RecordHash }, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  for (
    let position = Math.floor((view.length - 1) / CHECKPOINT_INTERVAL) * CHECKPOINT_INTERVAL;
    position > 0;
    position -= CHECKPOINT_INTERVAL
  ) {
    const hash =
      position >= state.hashesOffset ? hashAt(state, position - state.hashesOffset) : undefined;
    if (hash)
      return Result.succeed({ position, hash: Result.getOrThrow(recordHash(hash.toBytes())) });
  }
  return Result.succeed({
    position: 0,
    hash: Result.getOrThrow(recordHash(view.genesis.toBytes())),
  });
}

/** The `stateDigest` a checkpoint appended after this view's head must carry (formats-v1 §4.7, §6). */
export function checkpointDigestOfView(
  view: LedgerView
): Result.Result<import('../foundation/bytes').StateDigest, LedgerError> {
  const state = states.get(view);
  return state ? checkpointStateDigest(state) : fail('unauthorized');
}

/** Classification of a signed `(position, claimedHead)` ledger claim against a verified view. */
export type LedgerClaimClassification =
  | { readonly status: 'match'; readonly localHead: RecordHash }
  | { readonly status: 'unknown'; readonly reason: 'behind' | 'before-anchor' }
  | { readonly status: 'conflict'; readonly localHead: RecordHash };

/**
 * Classify a peer's `(position, claimedHead)` ledger claim against this verified view:
 * `match` if `position` is locally verified with the same hash, `unknown` if this view is
 * behind (`position >= view.length`) or joined from a later checkpoint (`position < hashesOffset`),
 * or `conflict` with the local hash if `position` is verified with a different hash.
 *
 * Callers halting on a historical `conflict` (`position < view.length - 1`) must first
 * re-verify the `previousHash` chain over persisted records (formats-v1 §8.2).
 */
export function classifyLedgerClaim(
  view: LedgerView,
  position: number,
  claimedHead: RecordHash
): Result.Result<LedgerClaimClassification, LedgerError> {
  const state = states.get(view);
  if (!state) return fail('unauthorized');
  if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0)
    return fail('canonical');
  if (position >= view.length) return Result.succeed({ status: 'unknown', reason: 'behind' });
  if (position === 0) {
    const localHead = Result.getOrThrow(recordHash(view.genesis.toBytes()));
    return Result.succeed(
      localHead.equals(claimedHead)
        ? { status: 'match', localHead }
        : { status: 'conflict', localHead }
    );
  }
  if (position < state.hashesOffset)
    return Result.succeed({ status: 'unknown', reason: 'before-anchor' });
  const hash = hashAt(state, position - state.hashesOffset);
  if (!hash) return Result.succeed({ status: 'unknown', reason: 'before-anchor' });
  const localHead = Result.getOrThrow(recordHash(hash.toBytes()));
  return Result.succeed(
    localHead.equals(claimedHead)
      ? { status: 'match', localHead }
      : { status: 'conflict', localHead }
  );
}
