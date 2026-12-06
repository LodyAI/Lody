import { Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { bytesEqual, decodeRetainedCbor, MAX_RETAINED_STATE_BYTES } from '../foundation/cbor';
import { LedgerError, type LedgerErrorCode } from './errors';
import { decodeRecord, hashRecordBytes, isCheckpointPosition, isEpochPublication } from './records';
import { exportVerifiedState, extendLedger, restoreVerifiedState, type LedgerView } from './replay';
import { decodeSnapshotV7, encodeRetainedStateV7, type RetainedEpochPublication } from './state-v7';

type Res<A> = Result.Result<A, LedgerError>;
const fail = (code: LedgerErrorCode): Res<never> => Result.fail(new LedgerError({ code }));
const lift = <A>(result: Result.Result<A, { readonly code: LedgerErrorCode }>) =>
  Result.mapError(result, (error) => new LedgerError({ code: error.code }));

/**
 * Where a joining device's trust starts (specs/e2ee/snapshot-join.md). Each entry path
 * authenticates one of these outside the server; nothing inside a snapshot selects it.
 *
 * - `genesis`: the anchor chain starts at genesis (no checkpoint yet, or recovery device R).
 * - `checkpoint`: a checkpoint `position = 129·k` and its record hash, pinned by machine
 *   pairing, same-machine pairing, a member link or an email invitation's recovery anchor.
 * - `admission`: account pairing's MAC-bound admission record hash; the device walks back to
 *   the nearest checkpoint with {@link resolveAdmissionAnchor}.
 * - `first-use`: an email invitation's first use, trusting the server's latest checkpoint
 *   under the fixed first-use budget until a safety-code comparison.
 */
export type JoinAnchor =
  | { readonly kind: 'genesis'; readonly genesis: Bytes.GenesisHash }
  | {
      readonly kind: 'checkpoint';
      readonly genesis: Bytes.GenesisHash;
      readonly position: number;
      readonly checkpointHash: Bytes.RecordHash;
    }
  | {
      readonly kind: 'admission';
      readonly genesis: Bytes.GenesisHash;
      readonly admissionRecordHash: Bytes.RecordHash;
    }
  | { readonly kind: 'first-use'; readonly genesis: Bytes.GenesisHash };

/**
 * Authenticates contiguous records backward from an already authenticated record hash: the
 * last record must hash to `endHash` and each record's `previousHash` must be the hash of the
 * record before it. Returns their hashes in order. Positions before an anchor are trusted
 * only through this chain; forward verification still decides their authority.
 */
export function authenticateBackwardChain(
  records: readonly Uint8Array[],
  endHash: Bytes.RecordHash
): Res<readonly Bytes.RecordHash[]> {
  return Result.gen(function* () {
    if (records.length < 1) return yield* fail('canonical');
    const hashes = records.map((record) =>
      record instanceof Uint8Array ? hashRecordBytes(record) : undefined
    );
    if (hashes.some((hash) => hash === undefined)) return yield* fail('canonical');
    const owned = hashes as Bytes.RecordHash[];
    if (!owned.at(-1)!.equals(endHash)) return yield* fail('checkpoint-mismatch');
    for (let i = records.length - 1; i > 0; i--) {
      const body = (yield* decodeRecord(records[i])).body;
      if (body.type !== 'ordinary' || !body.previousHash.equals(owned[i - 1]!))
        return yield* fail('wrong-parent');
    }
    return owned;
  });
}

/** The checkpoint an account-pairing join starts from; see {@link resolveAdmissionAnchor}. */
export interface ResolvedAdmissionAnchor {
  readonly position: number;
  readonly checkpointHash: Bytes.RecordHash;
  /** The checkpoint record itself (or genesis at position 0). */
  readonly checkpointRecord: Uint8Array;
  /** The records after it, ending with the admission record; verify them forward. */
  readonly suffix: readonly Uint8Array[];
}

/**
 * Account pairing (snapshot-join.md): `records` are the records from position `start` through
 * the admission record, fetched with any untrusted locator. They are authenticated backward from
 * the MAC-bound `admissionRecordHash`; `start` must be the nearest checkpoint at or before the
 * admission's parent (or genesis at 0), which then becomes the join's checkpoint anchor.
 */
export function resolveAdmissionAnchor(input: {
  readonly admissionRecordHash: Bytes.RecordHash;
  readonly start: number;
  readonly records: readonly Uint8Array[];
}): Res<ResolvedAdmissionAnchor> {
  return Result.gen(function* () {
    const { start, records } = input;
    if (!Number.isSafeInteger(start) || start < 0 || (start > 0 && !isCheckpointPosition(start)))
      return yield* fail('canonical');
    const admission = start + records.length - 1;
    if (records.length < 2 || Math.floor((admission - 1) / 129) * 129 !== start)
      return yield* fail('canonical');
    const hashes = yield* authenticateBackwardChain(records, input.admissionRecordHash);
    const first = (yield* decodeRecord(records[0])).body;
    const anchored =
      start === 0
        ? first.type === 'genesis'
        : first.type === 'ordinary' &&
          first.operation.type === 'checkpoint' &&
          first.operation.parentPosition === start - 1;
    if (!anchored) return yield* fail('canonical');
    return Object.freeze({
      position: start,
      checkpointHash: hashes[0]!,
      checkpointRecord: new Uint8Array(records[0]!),
      suffix: records.slice(1).map((record) => new Uint8Array(record)),
    });
  });
}

/**
 * The point a device joined from, retained with its state (formats-v1 §8.1 `joinAnchor`): the
 * snapshot's position `p - 1`, head and `stateDigest`. A rejoin after a local storage format
 * change fetches the checkpoint at `position + 1` and its snapshot by this digest.
 */
export interface JoinAnchorState {
  readonly position: number;
  readonly head: Bytes.RecordHash;
  readonly stateDigest: Bytes.StateDigest;
}

/**
 * The join anchor of a genuine view, read from this device's own retained export: `null` for a
 * full-history view (its anchor chain starts at genesis), `unauthorized` for an unknown view.
 */
export function joinAnchorOf(view: LedgerView): Res<JoinAnchorState | null> {
  return Result.gen(function* () {
    const exported = yield* exportVerifiedState(view);
    const root = decodeRetainedCbor(
      exported.bytes,
      Math.max(MAX_RETAINED_STATE_BYTES, exported.bytes.byteLength)
    );
    if (Result.isFailure(root) || !Array.isArray(root.success)) return yield* fail('canonical');
    const fields = root.success as readonly unknown[];
    if (fields[2] === 0) return null;
    const anchor = fields[3];
    if (!Array.isArray(anchor) || anchor.length !== 3) return yield* fail('canonical');
    const [position, head, stateDigest] = anchor as unknown[];
    if (typeof position !== 'number' || !Number.isSafeInteger(position))
      return yield* fail('canonical');
    return Object.freeze({
      position,
      head: yield* lift(Bytes.recordHash(head)),
      stateDigest: yield* lift(Bytes.stateDigest(stateDigest)),
    });
  });
}

/** What {@link verifyCheckpointJoin} verifies; the anchor's facts come from the entry path. */
export interface CheckpointJoinInput {
  readonly genesis: Bytes.GenesisHash;
  /** Checkpoint position `129·k`, `k >= 1`. */
  readonly position: number;
  /** The tag 13 record at `position`. */
  readonly checkpointRecord: Uint8Array;
  /** Its out-of-band authenticated hash; omitted only on an email invitation's first use or a rejoin. */
  readonly checkpointHash?: Bytes.RecordHash | undefined;
  /**
   * A retained {@link JoinAnchorState} this device verified before (a rejoin after a local
   * format change): the checkpoint must follow exactly that head and carry that digest.
   */
  readonly anchorState?: JoinAnchorState | undefined;
  /** `SnapshotV7` bytes the checkpoint's `stateDigest` must match. */
  readonly snapshot: Uint8Array;
  /** The download budget the snapshot was fetched under. */
  readonly budget: number;
  /**
   * Optional records at positions `position - preAnchor.length .. position - 1`, authenticated
   * backward from the checkpoint's `previousHash` and retained (hashes and epoch publications).
   */
  readonly preAnchor?: readonly Uint8Array[] | undefined;
}

/**
 * Builds a checkpoint-join view (formats-v1 §4.7, §7–§8): the checkpoint record must match its
 * authenticated hash, the snapshot must decode under the budget with every §7.1 rule and the
 * checkpoint's `stateDigest`, and the checkpoint record is then verified forward (signature,
 * parent and recomputed digest) on top of the restored state. The view's length is
 * `position + 1` and its history starts at the anchor; nothing before it is invented.
 */
export function verifyCheckpointJoin(input: CheckpointJoinInput): Res<LedgerView> {
  return Result.gen(function* () {
    const position = input.position;
    if (!Number.isSafeInteger(position) || !isCheckpointPosition(position))
      return yield* fail('canonical');
    const genesis = yield* lift(Bytes.genesisHash(input.genesis.toBytes()));
    if (!(input.checkpointRecord instanceof Uint8Array)) return yield* fail('canonical');
    const record = new Uint8Array(input.checkpointRecord);
    const recordHash = hashRecordBytes(record);
    if (input.checkpointHash !== undefined && !recordHash.equals(input.checkpointHash))
      return yield* fail('checkpoint-mismatch');
    const body = (yield* decodeRecord(record)).body;
    if (
      body.type !== 'ordinary' ||
      body.operation.type !== 'checkpoint' ||
      body.operation.parentPosition !== position - 1
    )
      return yield* fail('checkpoint-mismatch');
    const stateDigest = body.operation.stateDigest.toBytes();
    const pinned = input.anchorState;
    if (
      pinned !== undefined &&
      (pinned.position !== position - 1 ||
        !pinned.head.equals(body.previousHash) ||
        !bytesEqual(pinned.stateDigest.toBytes(), stateDigest))
    )
      return yield* fail('checkpoint-mismatch');
    const decoded = yield* decodeSnapshotV7(input.snapshot, {
      expectedStateDigest: stateDigest,
      budget: input.budget,
    });
    const tables = decoded.tables;
    if (
      tables.position !== position - 1 ||
      !bytesEqual(tables.head, body.previousHash.toBytes()) ||
      !bytesEqual(tables.genesis, genesis.toBytes())
    )
      return yield* fail('checkpoint-mismatch');
    const preAnchor = (input.preAnchor ?? []).map((row) => new Uint8Array(row));
    const hashes =
      preAnchor.length > 0
        ? yield* authenticateBackwardChain(preAnchor, body.previousHash)
        : [body.previousHash];
    if (hashes.length > position) return yield* fail('canonical');
    const epochPublications: RetainedEpochPublication[] = [];
    for (const row of preAnchor) {
      const decodedRow = (yield* decodeRecord(row)).body;
      if (decodedRow.type === 'ordinary' && isEpochPublication(decodedRow.operation))
        epochPublications.push({ epoch: decodedRow.operation.epoch, record: row });
    }
    const retained = yield* encodeRetainedStateV7({
      tables,
      source: {
        kind: 'checkpoint-join',
        anchorPosition: position - 1,
        anchorHead: body.previousHash.toBytes(),
        anchorStateDigest: stateDigest,
      },
      hashesOffset: position - hashes.length,
      hashes: hashes.map((hash) => hash.toBytes()),
      epochPublications: epochPublications.sort((a, b) => a.epoch - b.epoch),
    });
    const before = yield* restoreVerifiedState({
      bytes: retained,
      genesis,
      head: body.previousHash,
      length: position,
      stateDigest: yield* lift(Bytes.recordHash(stateDigest)),
    });
    return yield* extendLedger(before, [record], { head: recordHash, length: position + 1 });
  });
}
