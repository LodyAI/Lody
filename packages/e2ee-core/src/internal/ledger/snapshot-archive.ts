import { Result } from 'effect';
import { bytesEqual } from '../foundation/cbor';
import { LedgerError, type LedgerErrorCode } from './errors';
import { isCheckpointPosition } from './records';
import { internalViewState, type LedgerView } from './replay';
import { checkpointStateDigest, tablesOf } from './snapshot-codec';
import {
  decodeSnapshotManifestV7,
  encodeSnapshotV7,
  maxSnapshotManifestBytes,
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
 * Decodes a `manifestHex` reply field under download budget `B`: the encoded length is
 * capped at `2 * (64 + ceil(B / 2 MiB) * 32)` characters before any decoding (`oversize`),
 * then strict lowercase hex and every manifest rule of formats-v1 §7.2 step 2 apply.
 */
export function decodeSnapshotManifestHex(
  manifestHex: unknown,
  budget: number
): Res<SnapshotManifestV7> {
  if (!Number.isSafeInteger(budget) || budget < 1) return fail('canonical');
  if (typeof manifestHex !== 'string') return fail('canonical');
  if (manifestHex.length > 2 * maxSnapshotManifestBytes(budget)) return fail('oversize');
  if (!/^(?:[0-9a-f]{2})+$/.test(manifestHex)) return fail('canonical');
  return decodeSnapshotManifestV7(
    Uint8Array.from(manifestHex.match(/../g)!, (byte) => parseInt(byte, 16)),
    budget
  );
}

/** Largest RFC 4648 base64 encoding of a chunk of `bytes` raw bytes. */
export const maxSnapshotChunkBase64Chars = (bytes: number) => 4 * Math.ceil(bytes / 3);

function decodeBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined;
  try {
    const binary = atob(text);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** In-order, resumable chunk intake for one manifest; see {@link makeSnapshotDownload}. */
export interface SnapshotDownload {
  /** Index of the next chunk to fetch; equals the manifest's chunk count when complete. */
  readonly next: () => number;
  /** Raw bytes accepted so far, never above the manifest's `totalBytes`. */
  readonly received: () => number;
  /**
   * Accepts the `chunkBase64` field for chunk `index` (formats-v1 §7.2 step 3): the encoded
   * length is capped before decoding (`oversize`), then strict base64, the exact length for
   * that index and its manifest digest (`checkpoint-mismatch`). Only `next()` is accepted;
   * a rejected chunk leaves the download unchanged so it can be fetched again.
   */
  readonly accept: (index: number, chunkBase64: unknown) => Res<void>;
  /** The reassembled snapshot bytes once every chunk is accepted; decode and digest-check them before storing. */
  readonly complete: () => Res<Uint8Array<ArrayBuffer>>;
}

/**
 * Starts a bounded snapshot download for a manifest already decoded under the client's
 * budget, after requiring its `stateDigest` to be the one the verified checkpoint carries.
 */
export function makeSnapshotDownload(
  manifest: SnapshotManifestV7,
  expectedStateDigest: Uint8Array
): Res<SnapshotDownload> {
  if (!bytesEqual(manifest.stateDigest, expectedStateDigest)) return fail('checkpoint-mismatch');
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let received = 0;
  return Result.succeed(
    Object.freeze({
      next: () => chunks.length,
      received: () => received,
      accept: (index: number, chunkBase64: unknown) =>
        Result.gen(function* () {
          if (index !== chunks.length || index >= manifest.totalChunks)
            return yield* fail('canonical');
          if (typeof chunkBase64 !== 'string') return yield* fail('canonical');
          const length = snapshotChunkLength(manifest, index);
          if (chunkBase64.length > maxSnapshotChunkBase64Chars(length))
            return yield* fail('oversize');
          const chunk = decodeBase64(chunkBase64);
          if (!chunk) return yield* fail('canonical');
          if (received + chunk.length > manifest.totalBytes) return yield* fail('oversize');
          yield* verifySnapshotChunkV7(manifest, index, chunk);
          chunks.push(chunk);
          received += chunk.length;
        }),
      complete: () => {
        if (chunks.length !== manifest.totalChunks || received !== manifest.totalBytes)
          return fail('canonical');
        const out = new Uint8Array(received);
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
