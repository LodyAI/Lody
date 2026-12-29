import { Result } from 'effect';
import { bytesEqual } from '../foundation/cbor';
import { LedgerError, type LedgerErrorCode } from './errors';
import { isCheckpointPosition } from './records';
import { internalViewState, type LedgerView } from './replay';
import { checkpointStateDigest, tablesOf } from './snapshot-codec';
import {
  decodeSnapshotManifestV7,
  encodeSnapshotV7,
  snapshotChunkLength,
  snapshotManifestV7,
  verifySnapshotChunkV7,
  type SnapshotManifestV7,
} from './state-v7';

type Res<A> = Result.Result<A, LedgerError>;
const fail = (code: LedgerErrorCode): Res<never> => Result.fail(new LedgerError({ code }));

/** Download budget on an email invitation's first use, without an authenticated anchor (formats-v1 §7.2). */
export const EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES = 33_554_432;

/** Download budget `B = (p + 1) * 4,096 B` for an authenticated checkpoint position `p = 129 * k`, `k >= 1`. */
export function snapshotDownloadBudget(checkpointPosition: number): Res<number> {
  return Number.isSafeInteger(checkpointPosition) &&
    checkpointPosition > 0 &&
    isCheckpointPosition(checkpointPosition)
    ? Result.succeed((checkpointPosition + 1) * 4096)
    : fail('canonical');
}

/** What a host stores before it accepts the tag 13 checkpoint at `checkpointPosition`. */
export interface SnapshotArchive {
  readonly checkpointPosition: number;
  /** 32 bytes; the address of the manifest and chunks. */
  readonly stateDigest: Uint8Array<ArrayBuffer>;
  readonly snapshotBytes: Uint8Array<ArrayBuffer>;
  /** Canonical CBOR `SnapshotManifestV7`. */
  readonly manifestBytes: Uint8Array<ArrayBuffer>;
  /** Contiguous slices; all but the last are exactly 2 MiB. */
  readonly chunks: readonly Uint8Array<ArrayBuffer>[];
}

/**
 * Builds the v7 snapshot, its manifest and chunks for the checkpoint due after a
 * genuine view (formats-v1 §7.1–§7.2): `view.length` must be a checkpoint position
 * `129 * k`, `k >= 1`, and the digest is the one that checkpoint must carry. A host
 * builds and persists this before accepting the checkpoint; it grants nothing.
 */
export function buildSnapshotArchive(view: LedgerView): Res<SnapshotArchive> {
  return Result.gen(function* () {
    const state = internalViewState(view);
    if (!state) return yield* fail('unauthorized');
    const checkpointPosition = view.length;
    if (checkpointPosition < 1 || !isCheckpointPosition(checkpointPosition))
      return yield* fail('canonical');
    const stateDigest = (yield* checkpointStateDigest(state)).toBytes();
    const snapshotBytes = yield* encodeSnapshotV7(yield* tablesOf(state));
    const chunked = yield* snapshotManifestV7(snapshotBytes, stateDigest);
    return Object.freeze({
      checkpointPosition,
      stateDigest: new Uint8Array(stateDigest),
      snapshotBytes,
      manifestBytes: chunked.manifestBytes,
      chunks: chunked.chunks,
    });
  });
}

/**
 * Decodes a raw manifest body under download budget `B` (formats-v1 §7.2 steps 1–2): more
 * than `64 + ceil(B / 2 MiB) * 32` bytes is `oversize` before decoding, then every manifest
 * rule applies (`upgrade-required` above version 7). Readers cap the HTTP body at
 * {@link maxSnapshotManifestBytes} while receiving it.
 */
export function decodeSnapshotManifest(bytes: Uint8Array, budget: number): Res<SnapshotManifestV7> {
  if (!Number.isSafeInteger(budget) || budget < 1) return fail('canonical');
  return decodeSnapshotManifestV7(bytes, budget);
}

/** In-order, resumable chunk intake for one manifest; see {@link makeSnapshotDownload}. */
export interface SnapshotDownload {
  /** Index of the next chunk to fetch; equals the manifest's chunk count when complete. */
  readonly next: () => number;
  /** Exact raw length of chunk `index`, the most a reader may receive for it. */
  readonly chunkLength: (index: number) => number;
  /** Network bytes charged so far, including chunks that were rejected or aborted. */
  readonly consumed: () => number;
  /** Bytes of accepted chunks, never above the manifest's `totalBytes`. */
  readonly retained: () => number;
  /** Bytes still chargeable; a reader fetches chunk `next()` only when this covers its length. */
  readonly remaining: () => number;
  /**
   * Charges `bytes` received from the network as they arrive; `oversize` once the total would
   * exceed this attempt's transfer cap (`min(3 * B, max(3 * totalBytes, 4 MiB))`), after which
   * the reader must abort. Snapshot size is checked separately (`totalBytes <= B`).
   */
  readonly charge: (bytes: number) => Res<void>;
  /**
   * Accepts the raw body of chunk `index` (formats-v1 §7.2 step 3): only `next()`, its exact
   * length and its manifest digest (`checkpoint-mismatch`). A rejected chunk leaves the
   * retained chunks unchanged.
   */
  readonly accept: (index: number, chunk: Uint8Array) => Res<void>;
  /** The reassembled snapshot bytes once every chunk is accepted; decode and digest-check them before storing. */
  readonly complete: () => Res<Uint8Array<ArrayBuffer>>;
}

const SNAPSHOT_TRANSFER_RETRY_MULTIPLIER = 3;
const SNAPSHOT_MIN_TRANSFER_CAP_BYTES = 4 * 1024 * 1024;
const MAX_SAFE_TRIPLE_INPUT = Math.floor(
  Number.MAX_SAFE_INTEGER / SNAPSHOT_TRANSFER_RETRY_MULTIPLIER
);

/**
 * Starts a bounded snapshot download for a manifest decoded under budget `B`, after requiring
 * `manifest.totalBytes <= B` and its `stateDigest` to match the verified checkpoint. Network
 * transfer bytes are capped separately at `min(3 * B, max(3 * totalBytes, 4 MiB))` so transient
 * chunk retries succeed without allowing unbounded downloads.
 */
export function makeSnapshotDownload(
  manifest: SnapshotManifestV7,
  expectedStateDigest: Uint8Array,
  budget: number
): Res<SnapshotDownload> {
  if (!Number.isSafeInteger(budget) || budget < manifest.totalBytes) return fail('oversize');
  if (!bytesEqual(manifest.stateDigest, expectedStateDigest)) return fail('checkpoint-mismatch');
  const maxTransferByBudget =
    budget <= MAX_SAFE_TRIPLE_INPUT
      ? budget * SNAPSHOT_TRANSFER_RETRY_MULTIPLIER
      : Number.MAX_SAFE_INTEGER;
  const maxTransferByManifest =
    manifest.totalBytes <= MAX_SAFE_TRIPLE_INPUT
      ? manifest.totalBytes * SNAPSHOT_TRANSFER_RETRY_MULTIPLIER
      : Number.MAX_SAFE_INTEGER;
  const limit = Math.min(
    maxTransferByBudget,
    Math.max(maxTransferByManifest, SNAPSHOT_MIN_TRANSFER_CAP_BYTES)
  );
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let consumed = 0,
    retained = 0;
  return Result.succeed(
    Object.freeze({
      next: () => chunks.length,
      chunkLength: (index: number) => snapshotChunkLength(manifest, index),
      consumed: () => consumed,
      retained: () => retained,
      remaining: () => Math.max(0, limit - consumed),
      charge: (bytes: number) => {
        if (!Number.isSafeInteger(bytes) || bytes < 0) return fail('canonical');
        consumed = Math.min(consumed + bytes, limit + 1);
        return consumed > limit ? fail('oversize') : Result.void;
      },
      accept: (index: number, chunk: Uint8Array) =>
        Result.gen(function* () {
          if (index !== chunks.length || index >= manifest.totalChunks)
            return yield* fail('canonical');
          if (!(chunk instanceof Uint8Array)) return yield* fail('canonical');
          if (retained + chunk.length > manifest.totalBytes) return yield* fail('oversize');
          yield* verifySnapshotChunkV7(manifest, index, chunk);
          chunks.push(new Uint8Array(chunk));
          retained += chunk.length;
        }),
      complete: () => {
        if (chunks.length !== manifest.totalChunks || retained !== manifest.totalBytes)
          return fail('canonical');
        const out = new Uint8Array(retained);
        let at = 0;
        for (const chunk of chunks) {
          out.set(chunk, at);
          at += chunk.length;
        }
        return Result.succeed(out);
      },
    })
  );
}

export { maxSnapshotManifestBytes } from './state-v7';
