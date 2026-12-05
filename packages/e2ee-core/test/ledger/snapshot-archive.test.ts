import { Result } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Bytes from '../../src/internal/foundation/bytes';
import { verifyLedger } from '../../src/internal/ledger/replay';
import { snapshotManifestV7 } from '../../src/internal/ledger/state-v7';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import {
  EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES,
  decodeSnapshotManifestHex,
  makeSnapshotDownload,
  maxSnapshotChunkBase64Chars,
  snapshotDownloadBudget,
} from '@lody/e2ee-core/protocol';
import vector from '../ledger-v2-vector.json';

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const code = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : 'ok';
const records = vector.records.map(fromHex);
const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(vector.genesis.recordHash)));
const viewOf = (length: number) =>
  Result.getOrThrow(
    verifyLedger({
      anchor: genesis,
      records: records.slice(0, length),
      checkpoint: {
        head: Result.getOrThrow(Bytes.recordHash(fromHex(vector.recordHashes[length - 1]!))),
        length,
      },
    })
  );
const snapshot = vector.snapshotV7;
const budget = Result.getOrThrow(snapshotDownloadBudget(129));

describe('checkpoint snapshot archive (formats-v1 §7.2)', () => {
  it('builds exactly the independent snapshot, manifest and chunk for the checkpoint at 129', () => {
    const archive = Result.getOrThrow(buildSnapshotArchive(viewOf(129)));
    expect(archive.checkpointPosition).toBe(129);
    expect(toHex(archive.stateDigest)).toBe(snapshot.stateDigest);
    expect(toHex(archive.snapshotBytes)).toBe(snapshot.snapshotHex);
    expect(toHex(archive.manifestBytes)).toBe(snapshot.manifestHex);
    expect(archive.chunks.map(toHex)).toEqual([snapshot.snapshotHex]);
    expect(code(buildSnapshotArchive(viewOf(128)))).toBe('canonical');
  });

  it('derives the download budget from an authenticated checkpoint position only', () => {
    expect(budget).toBe(130 * 4096);
    expect(EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES).toBe(32 * 1024 * 1024);
    for (const position of [0, 128, 130, -129, 129.5, Number.MAX_SAFE_INTEGER + 1])
      expect(code(snapshotDownloadBudget(position)), String(position)).toBe('canonical');
  });

  it('downloads the independent snapshot through the manifest and chunk reply fields', () => {
    const manifest = Result.getOrThrow(decodeSnapshotManifestHex(snapshot.manifestHex, budget));
    const download = Result.getOrThrow(
      makeSnapshotDownload(manifest, fromHex(snapshot.stateDigest))
    );
    Result.getOrThrow(download.accept(0, base64(fromHex(snapshot.snapshotHex))));
    expect(download.received()).toBe(snapshot.totalBytes);
    expect(toHex(Result.getOrThrow(download.complete()))).toBe(snapshot.snapshotHex);
  });

  it('caps manifest hex before decoding and enforces the budget and digest', () => {
    const cap = 2 * (64 + Math.ceil(budget / 2_097_152) * 32);
    expect(code(decodeSnapshotManifestHex('z'.repeat(cap + 2), budget))).toBe('oversize');
    expect(code(decodeSnapshotManifestHex(snapshot.manifestHex.toUpperCase(), budget))).toBe(
      'canonical'
    );
    expect(code(decodeSnapshotManifestHex(snapshot.manifestHex, snapshot.totalBytes - 1))).toBe(
      'oversize'
    );
    const manifest = Result.getOrThrow(decodeSnapshotManifestHex(snapshot.manifestHex, budget));
    expect(code(makeSnapshotDownload(manifest, new Uint8Array(32)))).toBe('checkpoint-mismatch');
  });

  it('caps chunk base64 before decoding, keeps order and verifies each chunk digest', () => {
    const bytes = Uint8Array.from({ length: 5 * 1024 * 1024 + 17 }, (_, i) => (i * 31) & 0xff);
    const digest = new Uint8Array(32).fill(9);
    const built = Result.getOrThrow(snapshotManifestV7(bytes, digest));
    const download = Result.getOrThrow(makeSnapshotDownload(built.manifest, digest));
    const [first, second, last] = built.chunks.map(base64);
    expect(code(download.accept(1, second))).toBe('canonical');
    expect(code(download.accept(0, '!'.repeat(maxSnapshotChunkBase64Chars(2_097_152) + 1)))).toBe(
      'oversize'
    );
    expect(code(download.accept(0, '!!!!'))).toBe('canonical');
    expect(code(download.accept(0, last))).toBe('canonical');
    const tampered = new Uint8Array(built.chunks[0]!);
    tampered[7]! ^= 1;
    expect(code(download.accept(0, base64(tampered)))).toBe('checkpoint-mismatch');
    expect(download.next()).toBe(0);
    expect(code(download.complete())).toBe('canonical');
    for (const [index, chunk] of [first, second, last].entries())
      Result.getOrThrow(download.accept(index, chunk));
    expect(download.received()).toBe(bytes.length);
    expect(Result.getOrThrow(download.complete())).toEqual(bytes);
    expect(code(download.accept(3, last))).toBe('canonical');
  });
});
