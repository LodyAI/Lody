import { StreamsClient } from '@loro-dev/streams-client';
import { e2eeSnapshotChunkPath, e2eeSnapshotManifestPath } from '@lody/cloud-api';
import { Data, Deferred, Effect, Layer, Result } from 'effect';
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
      const hashes: Bytes.RecordHash[] = [];
      type ActiveLabDownload =
        | {
            readonly exhausted: false;
            readonly manifest: ReturnType<typeof decodeSnapshotManifest> extends Result.Result<
              infer M,
              unknown
            >
              ? M
              : never;
            readonly download: ReturnType<typeof makeSnapshotDownload> extends Result.Result<
              infer D,
              unknown
            >
              ? D
              : never;
            readonly budget: number;
          }
        | { readonly exhausted: true; readonly consumed: number; readonly budget: number };
      const snapshotDownloads = new Map<string, ActiveLabDownload>();
      const snapshotInFlight = new Map<
        string,
        {
          minBudget: number;
          readonly onTighten: Set<() => void>;
          readonly done: Deferred.Deferred<Uint8Array, LedgerLogError>;
        }
      >();
      const readWindow = (fromIndex: number, limit: number) =>
        Effect.gen(function* () {
          const slice: Uint8Array[] = [];
          const startIndex = Math.min(fromIndex, offsets.length - 1);
          let index = startIndex;
          let byteOffset = offsets[startIndex]!;
          let sliceEndByte: number | null = null;
          let offset = startIndex === 0 ? '-1' : String(byteOffset).padStart(20, '0');
          const wantEnd = fromIndex + limit;
          for (let pages = 0; pages < 4096; pages++) {
            const page = yield* reader.readAfter(offset);
            for (const record of page.records) {
              byteOffset += 4 + record.length;
              if (index >= fromIndex && index < wantEnd) {
                slice.push(record);
                sliceEndByte = byteOffset;
              }
              if (index >= hashes.length) {
                hashes.push(hashRecordBytes(record));
                offsets.push(byteOffset);
              }
              index++;
              if (index >= wantEnd && index < offsets.length - 1) break;
            }
            offset = page.nextOffset;
            if (index >= wantEnd && index < offsets.length - 1) {
              index = offsets.length - 1;
              byteOffset = offsets[index]!;
              offset = String(byteOffset).padStart(20, '0');
              continue;
            }
            if (page.upToDate) {
              const tipHead = hashes[index - 1];
              if (index === 0 || !tipHead || !offsetToken.test(offset))
                return yield* refused(null, 'invalid-offset');
              const after = sliceEndByte ?? byteOffset;
              return {
                records: slice,
                tip: { head: tipHead, length: index },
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
      const fetchBody = (
        path: string,
        maxBytes: number | (() => number),
        options?: {
          readonly exactLength?: boolean;
          readonly onChunk?: (byteLength: number) => void;
          readonly watchCap?: (notify: () => void) => () => void;
        }
      ) =>
        Effect.tryPromise({
          try: async (signal) => {
            const cap = () => (typeof maxBytes === 'function' ? maxBytes() : maxBytes);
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
            const limit = cap();
            if (declared > limit) throw fail('oversize');
            if (options?.exactLength && declared !== limit) throw fail('truncated');
            const bytes = response.body
              ? await readBoundedBody(
                  response.body,
                  () => {
                    const current = cap();
                    return declared > current ? -1 : Math.min(declared, current);
                  },
                  options?.onChunk,
                  options?.watchCap
                )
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
            const running = snapshotInFlight.get(digestHex);
            if (running) {
              if (budget < running.minBudget) {
                running.minBudget = budget;
                for (const notify of running.onTighten) notify();
              }
              const bytes = yield* Deferred.await(running.done);
              if (bytes.byteLength > budget) return yield* refused(null, 'oversize');
              return bytes;
            }
            const done = Deferred.makeUnsafe<Uint8Array, LedgerLogError>();
            const entry = { minBudget: budget, onTighten: new Set<() => void>(), done };
            snapshotInFlight.set(digestHex, entry);
            const step = <A>(result: Result.Result<A, { readonly code: string }>) =>
              Effect.fromResult(Result.mapError(result, (error) => refused(null, error.code)));
            const currentCap = () => Math.min(budget, entry.minBudget);
            const watchCap = (notify: () => void) => {
              entry.onTighten.add(notify);
              return () => {
                entry.onTighten.delete(notify);
              };
            };
            const work = Effect.gen(function* () {
              let active = snapshotDownloads.get(digestHex);
              if (active?.exhausted) {
                if (currentCap() <= active.budget) return yield* refused(null, 'oversize');
                const manifestBytes = yield* fetchBody(
                  e2eeSnapshotManifestPath(workspace, digestHex),
                  () => maxSnapshotManifestBytes(currentCap()),
                  { watchCap }
                );
                const manifestCap = currentCap();
                if (manifestBytes.length > maxSnapshotManifestBytes(manifestCap))
                  return yield* refused(null, 'oversize');
                const manifest = yield* step(decodeSnapshotManifest(manifestBytes, manifestCap));
                const download = yield* step(makeSnapshotDownload(manifest, digest, manifestCap));
                if (active.consumed > 0) yield* step(download.charge(active.consumed));
                active = { exhausted: false, manifest, download, budget: manifestCap };
                snapshotDownloads.set(digestHex, active);
              } else if (!active) {
                const manifestBytes = yield* fetchBody(
                  e2eeSnapshotManifestPath(workspace, digestHex),
                  () => maxSnapshotManifestBytes(currentCap()),
                  { watchCap }
                );
                const manifestCap = currentCap();
                if (manifestBytes.length > maxSnapshotManifestBytes(manifestCap))
                  return yield* refused(null, 'oversize');
                const manifest = yield* step(decodeSnapshotManifest(manifestBytes, manifestCap));
                const download = yield* step(makeSnapshotDownload(manifest, digest, manifestCap));
                active = { exhausted: false, manifest, download, budget: manifestCap };
                snapshotDownloads.set(digestHex, active);
              }
              const { manifest, download } = active;
              const markExhaustedIfNeeded = () => {
                const nextIndex = download.next();
                if (
                  nextIndex < manifest.totalChunks &&
                  download.remaining() < download.chunkLength(nextIndex)
                ) {
                  snapshotDownloads.set(digestHex, {
                    exhausted: true,
                    consumed: download.consumed(),
                    budget: active.budget,
                  });
                }
              };
              while (download.next() < manifest.totalChunks) {
                const cap = currentCap();
                const index = download.next();
                const expected = download.chunkLength(index);
                if (
                  manifest.totalBytes > cap ||
                  download.consumed() + expected > cap ||
                  download.remaining() < expected
                ) {
                  markExhaustedIfNeeded();
                  return yield* refused(null, 'oversize');
                }
                const fetched = yield* Effect.result(
                  fetchBody(e2eeSnapshotChunkPath(workspace, digestHex, index), expected, {
                    exactLength: true,
                    onChunk: (byteLength) => {
                      const charged = download.charge(byteLength);
                      if (Result.isFailure(charged)) throw refused(null, charged.failure.code);
                    },
                  })
                );
                if (Result.isFailure(fetched)) {
                  markExhaustedIfNeeded();
                  return yield* fetched.failure;
                }
                const accepted = yield* Effect.result(
                  step(download.accept(index, fetched.success))
                );
                if (Result.isFailure(accepted)) {
                  markExhaustedIfNeeded();
                  return yield* accepted.failure;
                }
              }
              if (manifest.totalBytes > Math.min(budget, entry.minBudget))
                return yield* refused(null, 'oversize');
              const completed = yield* step(download.complete());
              snapshotDownloads.delete(digestHex);
              return completed;
            });
            return yield* work.pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  snapshotInFlight.delete(digestHex);
                  Deferred.doneUnsafe(done, exit);
                })
              )
            );
          }),
      });
    })
  );
