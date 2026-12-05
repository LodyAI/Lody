import { StreamsClient } from '@loro-dev/streams-client';
import { e2eeSnapshotChunkPath, e2eeSnapshotManifestPath } from '@lody/cloud-api';
import { Data, Effect, Layer, Result } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import { LedgerJoinSource, LedgerLogError } from '@lody/e2ee-core/services';
import { makeLedgerStreamReader } from '@lody/e2ee-core/adapters/loro-streams';
import {
  decodeSnapshotManifest,
  hashRecordBytes,
  makeSnapshotDownload,
  maxSnapshotManifestBytes,
} from '@lody/e2ee-core/protocol';
import { readBoundedBody } from './bounded-body';

/** The `cause` of a join-source `LedgerLogError`: the route status and its JSON `code`, or a
 * client-side refusal (`encoded`, `missing-length`, `oversize`, `truncated`, or a core code). */
export class LabJoinSourceRefusal extends Data.TaggedError('LabJoinSourceRefusal')<{
  readonly status: number | null;
  readonly code: string;
}> {}
const refused = (status: number | null, code: string) =>
  new LedgerLogError({ cause: new LabJoinSourceRefusal({ status, code }) });
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const offsetToken = /^[0-9]{20}$/;

/**
 * `LedgerJoinSource` over the Lab host: the Lab serves history only as the Durable Streams
 * control stream, so `readRecords` reads it whole and slices positions, and `readSnapshot`
 * streams the cloud-api snapshot routes under the budget with core's manifest and chunk checks.
 * `nextOffset` is the Riverrun byte offset after the last returned record (20-digit decimal,
 * each record framed as `u32be` length plus bytes); the feed verifies the continuation, so a
 * wrong locator only fails the read. `fetch` carries the caller's credential to `baseUrl`.
 */
export const labJoinSource = (input: {
  readonly baseUrl: string;
  readonly genesis: Bytes.GenesisHash;
  readonly fetch: typeof fetch;
}) =>
  Layer.effect(
    LedgerJoinSource,
    Effect.gen(function* () {
      const origin = new URL(input.baseUrl).origin,
        workspace = hex(input.genesis.toBytes()),
        transport = input.fetch;
      const sdk = new StreamsClient({
        url: `${origin}/ds/${workspace}/control`,
        fetch: transport,
        retry: { maxAttempts: 1 },
      });
      const reader = yield* makeLedgerStreamReader({ read: sdk.read.bind(sdk) });
      const offsets: number[] = [0];
      let knownTip: { readonly head: Bytes.RecordHash; readonly length: number } | null = null;
      const readWindow = (fromIndex: number, limit: number) =>
        Effect.gen(function* () {
          const slice: Uint8Array[] = [];
          const startIndex = Math.min(fromIndex, offsets.length - 1);
          let index = startIndex;
          let byteOffset = offsets[startIndex]!;
          let sliceEndByte: number | null = null;
          let lastHash: Bytes.RecordHash | null = null;
          let offset = startIndex === 0 ? '-1' : String(byteOffset).padStart(20, '0');
          const wantEnd = fromIndex + limit;
          const needTipScan = fromIndex === 0 && knownTip === null;
          for (let pages = 0; pages < 4096; pages++) {
            const page = yield* reader.readAfter(offset);
            for (const record of page.records) {
              byteOffset += 4 + record.length;
              if (index >= fromIndex && index < wantEnd) {
                slice.push(record);
                sliceEndByte = byteOffset;
              }
              lastHash = hashRecordBytes(record);
              index++;
              if (index >= offsets.length) offsets.push(byteOffset);
              if (!needTipScan && index >= wantEnd) break;
            }
            offset = page.nextOffset;
            if (page.upToDate && lastHash && index >= (knownTip?.length ?? 0)) {
              knownTip = { head: lastHash, length: index };
            }
            const reachedWindow = !needTipScan && index >= wantEnd;
            if (page.upToDate || reachedWindow) {
              const tip =
                knownTip && knownTip.length >= index
                  ? knownTip
                  : index > 0 && lastHash
                    ? { head: lastHash, length: index }
                    : null;
              if (!tip || (!reachedWindow && !offsetToken.test(offset)))
                return yield* refused(null, 'invalid-offset');
              const after = sliceEndByte ?? byteOffset;
              return {
                records: slice,
                tip,
                nextOffset: String(after).padStart(20, '0'),
              };
            }
          }
          return yield* refused(null, 'read-too-large');
        }).pipe(
          Effect.mapError((error) =>
            error instanceof LedgerLogError ? error : refused(null, error.code)
          )
        );
      const fetchBody = (path: string, maxBytes: number) =>
        Effect.tryPromise({
          try: async (signal) => {
            const response = await transport(new URL(path, origin), {
              method: 'GET',
              redirect: 'error',
              signal,
            });
            if (response.status !== 200) {
              const body = response.body && (await readBoundedBody(response.body, 1024));
              let code = String(response.status);
              try {
                const value: unknown = body && JSON.parse(new TextDecoder().decode(body));
                const candidate = (value as { code?: unknown } | undefined)?.code;
                if (typeof candidate === 'string' && /^[a-z0-9_-]{1,64}$/.test(candidate))
                  code = candidate;
              } catch {
                code = String(response.status);
              }
              throw refused(response.status, code);
            }
            const encoding = response.headers.get('content-encoding');
            const length = response.headers.get('content-length');
            const declared =
              length !== null && /^(0|[1-9][0-9]{0,15})$/.test(length) ? Number(length) : -1;
            const fail = (code: string) => {
              void response.body?.cancel().catch(() => undefined);
              return refused(200, code);
            };
            if (encoding !== null && encoding.trim().toLowerCase() !== 'identity')
              throw fail('encoded');
            if (declared < 0) throw fail('missing-length');
            if (declared > maxBytes) throw fail('oversize');
            const bytes = response.body
              ? await readBoundedBody(response.body, declared)
              : new Uint8Array();
            if (bytes === undefined) throw refused(200, 'oversize');
            if (bytes.length !== declared) throw refused(200, 'truncated');
            return bytes;
          },
          catch: (error) =>
            error instanceof LedgerLogError ? error : refused(null, 'unavailable'),
        });
      return LedgerJoinSource.of({
        readRecords: (fromIndex, limit) =>
          Effect.gen(function* () {
            if (
              !Number.isSafeInteger(fromIndex) ||
              fromIndex < 0 ||
              !Number.isSafeInteger(limit) ||
              limit < 1 ||
              limit > 129
            )
              return yield* refused(null, 'invalid-request');
            return yield* readWindow(fromIndex, limit);
          }),
        readSnapshot: (stateDigest, budget) =>
          Effect.gen(function* () {
            const digest = stateDigest.toBytes(),
              digestHex = hex(digest);
            const step = <A>(result: Result.Result<A, { readonly code: string }>) =>
              Effect.fromResult(Result.mapError(result, (error) => refused(null, error.code)));
            const manifest = yield* step(
              decodeSnapshotManifest(
                yield* fetchBody(
                  e2eeSnapshotManifestPath(workspace, digestHex),
                  maxSnapshotManifestBytes(budget)
                ),
                budget
              )
            );
            const download = yield* step(makeSnapshotDownload(manifest, digest, budget));
            for (let index = 0; index < manifest.totalChunks; index++) {
              const expected = download.chunkLength(index);
              if (download.remaining() < expected) return yield* refused(null, 'oversize');
              const chunk = yield* fetchBody(
                e2eeSnapshotChunkPath(workspace, digestHex, index),
                expected
              );
              yield* step(download.charge(chunk.length));
              yield* step(download.accept(index, chunk));
            }
            return yield* step(download.complete());
          }),
      });
    })
  );
