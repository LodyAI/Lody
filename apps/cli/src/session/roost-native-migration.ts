import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';
import { RepoRpcError, type RoomKey, type RepoClient } from '@loro-dev/loro-repo-client';
import type { LoroRepo } from 'loro-repo';
import { decodeJson } from '@loro-dev/roost';
import { toApplicationJson } from '@loro-dev/roost/lody-history';
import { RoostNativeClient } from '@loro-dev/roost-node';
import {
  getLoroSessionHistoryStreamId,
  getSessionIdFromRoomId,
  isSessionDocRoomId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { isLocalWorkspaceId } from '@lody/shared/platform-kind';
import { NativeMigrationDeferredError } from '@lody/shared/native-legacy-backlog';
import {
  isLegacyRoomPublished,
  isNativeRoostRepoClient,
  listNativeRoostStreamIds,
  nativeLocalImportOptions,
  nativeRoomEncryption,
  nativeWriteOptions,
  nativeWriterState,
  recordNativeRoostStream,
  withNativeWriter,
  type NativeRoostRepoClient,
} from '@lody/shared/node/native-repo';
import {
  ROOST_HISTORY_GENERATION_NEXT_KEY,
  RoostHistoryGeneration,
} from './roost-history-generation';
import { loadRoostOwnerLegacy } from './roost-writer-identity';

const MAX_EXPORT_UPDATES_PAGE = 4096;
const MAX_HEADERS_PAGE = 256;
const MAX_IMPORT_CHUNK_BYTES = 4 * 1024 * 1024;

const roostRoom = (id: string): RoomKey => ({ kind: 'roost_stream', id });
const toB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const fromB64 = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'base64'));
const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const hexToBytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'hex'));

const isRoomNotFound = (error: unknown): boolean =>
  (error instanceof RepoRpcError ||
    (error instanceof Error &&
      error.name === 'RepoRpcError' &&
      typeof (error as Error & { code?: unknown }).code === 'string')) &&
  (error as Error & { code: string }).code === 'room_not_found';

function parseRoostSpaceStreamId(spaceName: string): string | null {
  const sep = spaceName.indexOf(':');
  if (sep <= 0) return null;
  const len = Number(spaceName.slice(0, sep));
  if (!Number.isInteger(len) || len <= 0) return null;
  const start = sep + 1;
  const end = start + len;
  if (end >= spaceName.length || spaceName[end] !== ':') return null;
  return spaceName.slice(start, end);
}

/**
 * Enumerates every Roost stream id belonging to `workspaceId` stored in a legacy
 * `roost-history.sqlite3` database (including rotated `:generation:` streams).
 */
export function discoverLegacyRoostStreamIds(roostDbPath: string, workspaceId: string): string[] {
  if (!existsSync(roostDbPath)) return [];
  const prefix = `${workspaceId}:sh:`;
  const db = new Database(roostDbPath, { readonly: true, fileMustExist: true });
  try {
    const hasSpaces = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'roost_spaces'")
      .get();
    if (!hasSpaces) return [];
    const rows = db.prepare('SELECT name FROM roost_spaces').all() as Array<{ name: string }>;
    const ids = new Set<string>();
    for (const row of rows) {
      const streamId = parseRoostSpaceStreamId(row.name);
      if (streamId && streamId.startsWith(prefix)) ids.add(streamId);
    }
    return [...ids].sort();
  } finally {
    db.close();
  }
}

function isExportBatchSizeError(error: unknown): boolean {
  if (isRoomNotFound(error)) return false;
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (
    error &&
    typeof error === 'object' &&
    'detail' in error &&
    typeof (error as { detail?: unknown }).detail === 'string'
  ) {
    parts.push((error as { detail: string }).detail);
  }
  const text = parts.join(' ');
  return /frame budget|frame.*(?:too large|out of bounds|exceeds)|exceeds.*(?:budget|limit|max|size)|batch.*(?:too large|exceeds|limit)|maxQueuedBytes/i.test(
    text
  );
}

const LEGACY_ROOST_HOST_SIZE_ERROR_CODES = new Set(['invalid', 'messageLimit', 'unknownOutcome']);

function isLegacyRoostExportSizeError(error: unknown): boolean {
  if (isExportBatchSizeError(error)) return true;
  if (error instanceof Error && 'code' in error) {
    const code = (error as Error & { code?: unknown }).code;
    if (
      typeof code === 'string' &&
      LEGACY_ROOST_HOST_SIZE_ERROR_CODES.has(code) &&
      (error.name === 'RoostHostError' || error.message === code)
    ) {
      return true;
    }
  }
  return false;
}

export async function exportLegacyTurnUpdatesAdaptive(
  legacyStream: ReturnType<RoostNativeClient['stream']>,
  turnId: Uint8Array,
  nextSeq: bigint
): Promise<Uint8Array[]> {
  const batches: Uint8Array[] = [];
  let fromSeq = 0n;
  let pageLimit = BigInt(MAX_EXPORT_UPDATES_PAGE);
  while (fromSeq < nextSeq) {
    const remaining = nextSeq - fromSeq;
    let limit = remaining < pageLimit ? remaining : pageLimit;
    for (;;) {
      try {
        const batch = await legacyStream.exportUpdates(turnId, fromSeq, limit);
        if (batch.byteLength > MAX_IMPORT_CHUNK_BYTES && limit > 1n) {
          limit = limit / 2n;
          if (limit < 1n) limit = 1n;
          continue;
        }
        if (batch.byteLength > 0) batches.push(batch);
        fromSeq += limit;
        const grown = limit * 2n;
        const cap = BigInt(MAX_EXPORT_UPDATES_PAGE);
        pageLimit = grown > cap ? cap : grown;
        break;
      } catch (error) {
        if (limit > 1n && isLegacyRoostExportSizeError(error)) {
          limit = limit / 2n;
          if (limit < 1n) limit = 1n;
          continue;
        }
        throw error;
      }
    }
  }
  return batches;
}

async function* exportNativeTurnUpdatesAdaptive(
  client: NativeRoostRepoClient,
  workspaceId: string,
  room: RoomKey,
  turnIdHex: string,
  nextSeq: bigint
): AsyncGenerator<Uint8Array> {
  let fromSeq = 0n;
  let pageLimit = MAX_EXPORT_UPDATES_PAGE;
  while (fromSeq < nextSeq) {
    const remaining = nextSeq - fromSeq;
    let limit = remaining > BigInt(pageLimit) ? pageLimit : Number(remaining);
    for (;;) {
      try {
        const batchResp = await client.roostRead(workspaceId, room, {
          kind: 'export_updates',
          turn_id: turnIdHex,
          from: fromSeq.toString(),
          limit,
        });
        const batchData = unwrapQueryData<{ readonly batch_b64: string }>(batchResp.value);
        const bytes = fromB64(batchData.batch_b64);
        if (bytes.byteLength > MAX_IMPORT_CHUNK_BYTES && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        if (bytes.byteLength > 0) yield bytes;
        fromSeq += BigInt(limit);
        pageLimit = Math.min(MAX_EXPORT_UPDATES_PAGE, limit * 2);
        break;
      } catch (error) {
        if (limit > 1 && isExportBatchSizeError(error)) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        throw error;
      }
    }
  }
}

async function importRoostBatchesChunked(
  client: NativeRoostRepoClient,
  workspaceId: string,
  room: RoomKey,
  batches: readonly Uint8Array[],
  enqueueOutbox: boolean,
  isEncrypted = false
): Promise<void> {
  if (batches.length === 0) return;
  let chunk: Uint8Array[] = [];
  let chunkBytes = 0;
  const flush = async () => {
    if (chunk.length === 0) return;
    const toSend = chunk;
    chunk = [];
    chunkBytes = 0;
    if (enqueueOutbox) {
      if (isEncrypted && !nativeWriteOptions(client, workspaceId).writer) {
        throw new Error(
          'native_roost_migration_writer_missing: encrypted Roost import requires a bound writer'
        );
      }
      await withNativeWriter(client, workspaceId, () =>
        client.importRoomState(workspaceId, room, {
          updates: toSend,
          ...nativeLocalImportOptions(client, workspaceId),
          enqueueOutbox: true,
        })
      );
    } else {
      await client.importRoomState(workspaceId, room, {
        updates: toSend,
        enqueueOutbox: false,
      });
    }
  };
  for (const batch of batches) {
    if (chunk.length > 0 && chunkBytes + batch.byteLength > MAX_IMPORT_CHUNK_BYTES) {
      await flush();
    }
    chunk.push(batch);
    chunkBytes += batch.byteLength;
    if (chunkBytes >= MAX_IMPORT_CHUNK_BYTES) {
      await flush();
    }
  }
  await flush();
}

function isRoutableRoostStreamId(workspaceId: string, streamId: string): boolean {
  const prefix = `${workspaceId}:sh:`;
  if (!streamId.startsWith(prefix)) return false;
  const rest = streamId.slice(prefix.length);
  return rest.length > 0 && !rest.includes(':');
}

type RawHeader = {
  readonly turn_id: string;
  readonly next_seq: string;
};
type RawHeaderResult =
  | { readonly status: 'found'; readonly header: RawHeader }
  | { readonly status: 'not_found'; readonly turn_id: string }
  | { readonly status: 'incomplete'; readonly turn_id: string; readonly header: RawHeader | null };

function unwrapQueryData<T>(value: unknown): T {
  const envelope = value as { readonly data?: T } | null | undefined;
  if (!envelope || typeof envelope !== 'object' || !('data' in envelope)) {
    throw new Error('Invalid native Roost query response envelope');
  }
  return envelope.data as T;
}

async function assertUnpublishedStreamsReady(options: {
  readonly client: NativeRoostRepoClient;
  readonly workspaceId: string;
  readonly legacyClient: RoostNativeClient;
  readonly localOwnerHex: string;
  readonly unpublished: readonly string[];
  readonly isCloudSynced: boolean;
  readonly isEncrypted: boolean;
}): Promise<void> {
  const {
    client,
    workspaceId,
    legacyClient,
    localOwnerHex,
    unpublished,
    isCloudSynced,
    isEncrypted,
  } = options;
  if (!isEncrypted || !isCloudSynced) return;
  const writerState = nativeWriterState(client, workspaceId);
  if (writerState === 'bound') return;

  for (const streamId of unpublished) {
    if (!isRoutableRoostStreamId(workspaceId, streamId)) continue;
    const legacyStream = legacyClient.stream(streamId);
    const [nextGenPointer] = await legacyStream.readIndex([ROOST_HISTORY_GENERATION_NEXT_KEY]);
    if (nextGenPointer !== null && nextGenPointer !== undefined) continue;
    let after: Uint8Array | null = null;
    for (;;) {
      const page = await legacyStream.turnHeadersAfter(after, BigInt(MAX_HEADERS_PAGE));
      if (page.length === 0) break;
      for (const item of page) {
        const header =
          item.kind === 'found' ? item.turn : item.kind === 'incomplete' ? item.prefix : null;
        if (!header || header.nextSeq <= 0n) continue;
        if (bytesToHex(header.owner) === localOwnerHex) {
          throw new NativeMigrationDeferredError(
            writerState === 'pending' ? 'keys_not_installed' : 'writer_not_bound'
          );
        }
      }
      if (page.length < MAX_HEADERS_PAGE) break;
      const last = page.at(-1)!;
      const nextAfter = last.kind === 'found' ? last.turn.turnId : last.turnId;
      if (after && bytesToHex(nextAfter) === bytesToHex(after)) break;
      after = nextAfter;
    }
  }
}

/**
 * Read-only pre-check run before writing any `MIGRATIONS_ROOM` marker: when an
 * encrypted workspace's writer is not yet bound (`pending`, `read-only`, or
 * `retired`), verifies that no unpublished routable non-retired legacy Roost
 * stream contains local-authored turns. Throws `NativeMigrationDeferredError`
 * atomically before any room or marker is mutated.
 */
export async function assertLegacyRoostMigrationReady(options: {
  readonly client: NativeRoostRepoClient;
  readonly workspaceId: string;
  readonly roostDbPath: string;
  readonly isCloudSynced: boolean;
  readonly isEncrypted: boolean;
  readonly source: string;
}): Promise<void> {
  const { client, workspaceId, roostDbPath, isCloudSynced, isEncrypted, source } = options;
  if (!isEncrypted || !isCloudSynced) return;
  if (nativeWriterState(client, workspaceId) === 'bound') return;

  const discovered = discoverLegacyRoostStreamIds(roostDbPath, workspaceId).filter(
    (id) => !id.startsWith(`${workspaceId}:sh:ps1_`)
  );
  if (discovered.length === 0) return;

  const routableUnpublished: string[] = [];
  for (const streamId of discovered) {
    if (!isRoutableRoostStreamId(workspaceId, streamId)) continue;
    if (!(await isLegacyRoomPublished(client, workspaceId, roostRoom(streamId), source))) {
      routableUnpublished.push(streamId);
    }
  }
  if (routableUnpublished.length === 0) return;

  const owner = await loadRoostOwnerLegacy(roostDbPath);
  const localOwnerHex = bytesToHex(owner.ownerId);
  const legacyClient = new RoostNativeClient({
    dbPath: roostDbPath,
    owner: owner.ownerId,
    allowedOwners: 'any',
    maxQueuedRequests: 32,
    maxQueuedBytes: 40 * 1024 * 1024,
  });
  try {
    await legacyClient.ready;
    await assertUnpublishedStreamsReady({
      client,
      workspaceId,
      legacyClient,
      localOwnerHex,
      unpublished: routableUnpublished,
      isCloudSynced,
      isEncrypted,
    });
  } finally {
    await legacyClient.close();
  }
}

/**
 * Losslessly migrates every unpublished legacy `roost-history.sqlite3` stream for
 * `workspaceId` into the native `loro-repo` engine via `ImportRoomState` (`RST1`).
 *
 * - Preserves exact TurnIds, seals, and foreign E2EE authorship (never rewrites turns).
 * - Foreign turns and non-routed / retired streams import with `enqueueOutbox: false`.
 * - Local-authored turns on active cloud/E2EE streams import with `enqueueOutbox: true`
 *   and K1 writer binding; the engine hydrates cloud coverage before staging so already-
 *   published turns are adopted without re-upload and unconfirmed turns upload cleanly.
 * - Writes per-stream migration markers in `MIGRATIONS_ROOM` so upgrades from an older
 *   native engine automatically catch up without re-migrating already-published streams.
 */
export async function importLegacyRoostStreams(options: {
  readonly client: NativeRoostRepoClient;
  readonly workspaceId: string;
  readonly roostDbPath: string;
  readonly isCloudSynced: boolean;
  readonly isEncrypted: boolean;
  readonly source: string;
}): Promise<number> {
  const { client, workspaceId, roostDbPath, isCloudSynced, isEncrypted, source } = options;
  const discovered = discoverLegacyRoostStreamIds(roostDbPath, workspaceId).filter(
    (id) => !isEncrypted || !id.startsWith(`${workspaceId}:sh:ps1_`)
  );
  if (discovered.length === 0) return 0;

  const unpublished: string[] = [];
  for (const streamId of discovered) {
    const published = await isLegacyRoomPublished(client, workspaceId, roostRoom(streamId), source);
    if (!published) unpublished.push(streamId);
  }
  if (unpublished.length === 0) return 0;

  const owner = await loadRoostOwnerLegacy(roostDbPath);
  const localOwnerHex = bytesToHex(owner.ownerId);
  const legacyClient = new RoostNativeClient({
    dbPath: roostDbPath,
    owner: owner.ownerId,
    allowedOwners: 'any',
    maxQueuedRequests: 32,
    maxQueuedBytes: 40 * 1024 * 1024,
  });
  try {
    await legacyClient.ready;
    await assertUnpublishedStreamsReady({
      client,
      workspaceId,
      legacyClient,
      localOwnerHex,
      unpublished,
      isCloudSynced,
      isEncrypted,
    });
    const encryption = nativeRoomEncryption(client, workspaceId);
    let importedCount = 0;

    for (const streamId of unpublished) {
      const legacyStream = legacyClient.stream(streamId);
      const [nextGenPointer] = await legacyStream.readIndex([ROOST_HISTORY_GENERATION_NEXT_KEY]);
      const isRetired = nextGenPointer !== null && nextGenPointer !== undefined;
      const routable = isRoutableRoostStreamId(workspaceId, streamId);
      const canSyncToCloud = isCloudSynced && routable && !isRetired;

      const localOnlyBatches: Uint8Array[] = [];
      const cloudCandidateBatches: Uint8Array[] = [];
      let after: Uint8Array | null = null;
      for (;;) {
        const page = await legacyStream.turnHeadersAfter(after, BigInt(MAX_HEADERS_PAGE));
        if (page.length === 0) break;
        for (const item of page) {
          const header =
            item.kind === 'found' ? item.turn : item.kind === 'incomplete' ? item.prefix : null;
          if (!header || header.nextSeq <= 0n) continue;
          const isLocalAuthored = bytesToHex(header.owner) === localOwnerHex;
          const needsOutbox = canSyncToCloud && isLocalAuthored;
          if (needsOutbox && isEncrypted) {
            const writerState = nativeWriterState(client, workspaceId);
            if (writerState === 'pending') {
              throw new NativeMigrationDeferredError('keys_not_installed');
            }
            if (writerState !== 'bound') {
              throw new NativeMigrationDeferredError('writer_not_bound');
            }
          }
          const target = needsOutbox ? cloudCandidateBatches : localOnlyBatches;
          const turnBatches = await exportLegacyTurnUpdatesAdaptive(
            legacyStream,
            header.turnId,
            header.nextSeq
          );
          for (const batch of turnBatches) target.push(batch);
        }
        if (page.length < MAX_HEADERS_PAGE) break;
        const last = page.at(-1)!;
        const nextAfter = last.kind === 'found' ? last.turn.turnId : last.turnId;
        if (after && bytesToHex(nextAfter) === bytesToHex(after)) break;
        after = nextAfter;
      }

      const room = roostRoom(streamId);
      if (
        localOnlyBatches.length > 0 ||
        cloudCandidateBatches.length > 0 ||
        (nextGenPointer !== null && nextGenPointer !== undefined)
      ) {
        await client.createRoom(workspaceId, room, encryption);
        await importRoostBatchesChunked(client, workspaceId, room, localOnlyBatches, false, false);
        await importRoostBatchesChunked(
          client,
          workspaceId,
          room,
          cloudCandidateBatches,
          true,
          isEncrypted
        );
        if (nextGenPointer !== null && nextGenPointer !== undefined) {
          const current = unwrapQueryData<{ readonly values_b64: readonly (string | null)[] }>(
            (
              await client.roostRead(workspaceId, room, {
                kind: 'index_read',
                keys: [
                  {
                    table: ROOST_HISTORY_GENERATION_NEXT_KEY.table,
                    key_b64: toB64(ROOST_HISTORY_GENERATION_NEXT_KEY.key),
                  },
                ],
              })
            ).value
          ).values_b64[0];
          if (current === null || current === undefined) {
            await client.roostCompareAndWriteIndex(
              workspaceId,
              room,
              [
                {
                  table: ROOST_HISTORY_GENERATION_NEXT_KEY.table,
                  key: ROOST_HISTORY_GENERATION_NEXT_KEY.key,
                  value: null,
                },
              ],
              [
                {
                  table: ROOST_HISTORY_GENERATION_NEXT_KEY.table,
                  key: ROOST_HISTORY_GENERATION_NEXT_KEY.key,
                  value: nextGenPointer,
                },
              ]
            );
          }
        }
        importedCount += 1;
      }

      await recordNativeRoostStream(client, workspaceId, streamId, source);
    }

    return importedCount;
  } finally {
    await legacyClient.close();
  }
}

async function* nativeRoostHeaderPages(
  client: NativeRoostRepoClient,
  workspaceId: string,
  room: RoomKey
): AsyncGenerator<readonly RawHeaderResult[]> {
  let after = '00000000000000000000000000000000';
  for (;;) {
    const response = await client.roostRead(workspaceId, room, {
      kind: 'headers',
      after,
      limit: MAX_HEADERS_PAGE,
    });
    const { headers } = unwrapQueryData<{ readonly headers: readonly RawHeaderResult[] }>(
      response.value
    );
    yield headers;
    if (headers.length < MAX_HEADERS_PAGE) break;
    const last = headers.at(-1);
    if (!last) break;
    const next = last.status === 'found' ? last.header.turn_id : last.turn_id;
    if (next <= after) throw new Error('Roost history page did not advance');
    after = next;
  }
}

async function* nativeRoostBatches(
  client: NativeRoostRepoClient,
  workspaceId: string,
  room: RoomKey
): AsyncGenerator<Uint8Array> {
  for await (const headers of nativeRoostHeaderPages(client, workspaceId, room)) {
    for (const item of headers) {
      if (item.status === 'not_found' || !item.header) continue;
      const { turn_id, next_seq } = item.header;
      yield* exportNativeTurnUpdatesAdaptive(client, workspaceId, room, turn_id, BigInt(next_seq));
    }
  }
}

async function retiredTurnMatches(
  client: NativeRoostRepoClient,
  workspaceId: string,
  room: RoomKey,
  ancestor: ReturnType<RoostNativeClient['stream']>,
  turnIdHex: string,
  turnIdBytes: Uint8Array,
  nextSeq: bigint
): Promise<boolean> {
  let fromSeq = 0n;
  let pageLimit = MAX_EXPORT_UPDATES_PAGE;
  while (fromSeq < nextSeq) {
    const remaining = nextSeq - fromSeq;
    let limit = remaining > BigInt(pageLimit) ? pageLimit : Number(remaining);
    for (;;) {
      try {
        const batchResp = await client.roostRead(workspaceId, room, {
          kind: 'export_updates',
          turn_id: turnIdHex,
          from: fromSeq.toString(),
          limit,
        });
        const rustBytes = fromB64(
          unwrapQueryData<{ readonly batch_b64: string }>(batchResp.value).batch_b64
        );
        if (rustBytes.byteLength > MAX_IMPORT_CHUNK_BYTES && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        const ancestorBytes = await ancestor.exportUpdates(turnIdBytes, fromSeq, BigInt(limit));
        if (ancestorBytes.byteLength > MAX_IMPORT_CHUNK_BYTES && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        if (!Buffer.from(rustBytes).equals(ancestorBytes)) return false;
        fromSeq += BigInt(limit);
        pageLimit = Math.min(MAX_EXPORT_UPDATES_PAGE, limit * 2);
        break;
      } catch (error) {
        if (limit > 1 && (isExportBatchSizeError(error) || isLegacyRoostExportSizeError(error))) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        throw error;
      }
    }
  }
  return true;
}

async function importLegacyBatch(
  stream: ReturnType<RoostNativeClient['stream']>,
  bytes: Uint8Array
): Promise<void> {
  const report = await stream.importPartialBatch(bytes);
  const rejected = report.statuses.find((status) => status.kind === 'rejected');
  if (rejected?.kind === 'rejected') {
    throw new Error(`Legacy Roost write-back rejected a frame: ${rejected.reason}`);
  }
}

/**
 * Rust stores the active generation under the root id. Resolve the current
 * generation in the Node store before importing its original frames. Retries
 * preserve the same turn ids and sequence numbers, never creating a new input.
 * Duplicate stream ids are skipped within a single call. When `onStreamError`
 * is provided, per-stream failures are reported and remaining streams continue;
 * otherwise the first failure throws.
 */
export async function mergeRustRoostIntoLegacy(options: {
  readonly client: RepoClient;
  readonly workspaceId: string;
  readonly roostDbPath: string;
  readonly streamIds: Iterable<string>;
  readonly onStreamError?: (streamId: string, error: unknown) => void;
  readonly onHistory?: (streamId: string) => void;
}): Promise<number> {
  const { client, workspaceId, roostDbPath, onStreamError } = options;
  if (!isLocalWorkspaceId(workspaceId)) throw new Error('Expected a local workspace');
  const prefix = `${workspaceId}:sh:`;
  const seen = new Set<string>();
  let imported = 0;
  let legacy: RoostNativeClient | undefined;
  let ownerId: Uint8Array | undefined;
  try {
    for (const streamId of options.streamIds) {
      if (seen.has(streamId)) continue;
      seen.add(streamId);
      if (!isNativeRoostRepoClient(client)) throw new Error('Missing native Roost support');
      if (!isRoutableRoostStreamId(workspaceId, streamId)) {
        const error = new Error('Invalid local session history stream');
        if (!onStreamError) throw error;
        onStreamError(streamId, error);
        continue;
      }
      if (!legacy || !ownerId) {
        await mkdir(path.dirname(roostDbPath), { recursive: true });
        ownerId = (await loadRoostOwnerLegacy(roostDbPath)).ownerId;
        legacy = new RoostNativeClient({
          dbPath: roostDbPath,
          owner: ownerId,
          allowedOwners: 'any',
          maxQueuedRequests: 32,
          maxQueuedBytes: 40 * 1024 * 1024,
        });
        await legacy.ready;
      }
      const legacyClient = legacy;
      const localOwner = ownerId;
      try {
        const generation = new RoostHistoryGeneration(
          legacyClient,
          localOwner,
          streamId.slice(prefix.length),
          workspaceId as WorkspaceId
        );
        await generation.resolve();
        const stream = legacyClient.stream(generation.observationStream);
        const room = roostRoom(streamId);
        let hasHistory = false;
        if (generation.generationStreams.length <= 1) {
          for await (const batch of nativeRoostBatches(client, workspaceId, room)) {
            await importLegacyBatch(stream, batch);
            hasHistory = true;
          }
        } else {
          const ancestors = generation.generationStreams
            .slice(0, -1)
            .map((id) => legacyClient.stream(id));
          let hasNewTurn = false;
          for await (const headers of nativeRoostHeaderPages(client, workspaceId, room)) {
            for (const item of headers) {
              if (item.status === 'not_found') continue;
              const turnIdHex = item.status === 'found' ? item.header.turn_id : item.turn_id;
              const turnIdBytes = hexToBytes(turnIdHex);
              const rustNextSeq = item.header ? BigInt(item.header.next_seq) : null;
              let matchedRetired = false;
              for (const ancestor of ancestors) {
                const hdr = await ancestor.readTurnHeader(turnIdBytes);
                if (hdr.kind === 'notFound') continue;
                if (
                  item.status !== 'found' ||
                  rustNextSeq === null ||
                  hdr.kind !== 'found' ||
                  hdr.turn.nextSeq !== rustNextSeq ||
                  !(await retiredTurnMatches(
                    client,
                    workspaceId,
                    room,
                    ancestor,
                    turnIdHex,
                    turnIdBytes,
                    rustNextSeq
                  ))
                ) {
                  throw new Error(`Rust Roost turn ${turnIdHex} diverges from retired generation`);
                }
                matchedRetired = true;
              }
              if (!matchedRetired && rustNextSeq !== null && rustNextSeq > 0n) {
                hasNewTurn = true;
              }
            }
          }
          if (hasNewTurn) {
            for await (const headers of nativeRoostHeaderPages(client, workspaceId, room)) {
              for (const item of headers) {
                if (item.status === 'not_found' || !item.header) continue;
                const { turn_id, next_seq } = item.header;
                const nextSeq = BigInt(next_seq);
                if (nextSeq <= 0n) continue;
                const turnIdBytes = hexToBytes(turn_id);
                let isRetired = false;
                for (const ancestor of ancestors) {
                  const hdr = await ancestor.readTurnHeader(turnIdBytes);
                  if (hdr.kind === 'notFound') continue;
                  if (hdr.kind !== 'found' || hdr.turn.nextSeq !== nextSeq) {
                    throw new Error(`Rust Roost turn ${turn_id} diverges from retired generation`);
                  }
                  isRetired = true;
                }
                if (isRetired) continue;
                for await (const batch of exportNativeTurnUpdatesAdaptive(
                  client,
                  workspaceId,
                  room,
                  turn_id,
                  nextSeq
                )) {
                  await importLegacyBatch(stream, batch);
                  hasHistory = true;
                }
              }
            }
          }
        }
        if (hasHistory) options.onHistory?.(streamId);
        imported += 1;
      } catch (error) {
        if (!onStreamError) throw error;
        onStreamError(streamId, error);
      }
    }
    return imported;
  } finally {
    await legacy?.close();
  }
}

/**
 * Losslessly writes every native `roost_stream` room belonging to `workspaceId` back
 * into a legacy `roost-history.sqlite3` database (preserving exact TurnIds, signatures,
 * foreign authorship, and `lody_history_generation_v1['next']` generation chains).
 *
 * Read-only against the native engine: never creates rooms or mutates markers.
 */
export async function exportNativeRoostStreamsToLegacy(
  options: {
    readonly client: NativeRoostRepoClient;
    readonly workspaceId: string;
    readonly roostDbPath: string;
  } & (
    | { readonly legacyRepo: LoroRepo; readonly privateOnly?: false }
    | { readonly privateOnly: true }
  )
): Promise<number> {
  const { client, workspaceId, roostDbPath } = options;
  const queue: string[] = [];
  const seen = new Set<string>();
  const enqueue = (streamId: string) => {
    if (options.privateOnly && !streamId.startsWith(workspaceId + ':sh:ps1_')) return;
    if (!seen.has(streamId)) {
      seen.add(streamId);
      queue.push(streamId);
    }
  };

  for (const streamId of await listNativeRoostStreamIds(client, workspaceId)) {
    enqueue(streamId);
  }
  for (const row of options.privateOnly ? [] : await options.legacyRepo.listDoc()) {
    if (row.deleted || !isSessionDocRoomId(row.docId)) continue;
    const meta = row.meta as Partial<SessionMeta> | undefined;
    if (meta?.historyBackend !== 'roost') continue;
    const sessionId = getSessionIdFromRoomId(row.docId);
    if (sessionId) enqueue(getLoroSessionHistoryStreamId(workspaceId as WorkspaceId, sessionId));
  }

  if (queue.length === 0) return 0;

  type ExportedStream = {
    readonly streamId: string;
    readonly batches: Uint8Array[];
    readonly nextGenPointer: Uint8Array | null;
  };
  const exported: ExportedStream[] = [];

  for (let idx = 0; idx < queue.length; idx += 1) {
    const streamId = queue[idx]!;
    const room = roostRoom(streamId);
    const batches: Uint8Array[] = [];
    try {
      for await (const batch of nativeRoostBatches(client, workspaceId, room)) batches.push(batch);
    } catch (error) {
      if (isRoomNotFound(error) && batches.length === 0) continue;
      throw error;
    }

    let nextGenPointer: Uint8Array | null = null;
    const indexResp = await client.roostRead(workspaceId, room, {
      kind: 'index_read',
      keys: [
        {
          table: ROOST_HISTORY_GENERATION_NEXT_KEY.table,
          key_b64: toB64(ROOST_HISTORY_GENERATION_NEXT_KEY.key),
        },
      ],
    });
    const rawPointer = unwrapQueryData<{ readonly values_b64: readonly (string | null)[] }>(
      indexResp.value
    ).values_b64[0];
    if (typeof rawPointer === 'string') {
      nextGenPointer = fromB64(rawPointer);
      // Discover rotated child generation stream id from activation turn if present.
      if (nextGenPointer.byteLength === 16) {
        const turnResp = await client.roostRead(workspaceId, room, {
          kind: 'turns',
          turn_ids: [bytesToHex(nextGenPointer)],
        });
        const turnItem = unwrapQueryData<{
          readonly turns: ReadonlyArray<
            | { readonly status: 'found'; readonly turn: { readonly content_json: string } }
            | { readonly status: 'not_found' | 'incomplete' }
          >;
        }>(turnResp.value).turns[0];
        if (turnItem?.status === 'found') {
          try {
            const decoded = toApplicationJson(
              decodeJson(new TextEncoder().encode(turnItem.turn.content_json))
            );
            if (
              decoded &&
              typeof decoded === 'object' &&
              !Array.isArray(decoded) &&
              typeof (decoded as { next?: unknown }).next === 'string'
            ) {
              enqueue((decoded as { next: string }).next);
            }
          } catch {
            // Malformed activation JSON does not block exporting raw turns.
          }
        }
      }
    }

    if (batches.length > 0 || nextGenPointer !== null) {
      exported.push({ streamId, batches, nextGenPointer });
    }
  }

  if (exported.length === 0) return 0;

  await mkdir(path.dirname(roostDbPath), { recursive: true });
  const owner = await loadRoostOwnerLegacy(roostDbPath);
  const legacyClient = new RoostNativeClient({
    dbPath: roostDbPath,
    owner: owner.ownerId,
    allowedOwners: 'any',
    maxQueuedRequests: 32,
    maxQueuedBytes: 40 * 1024 * 1024,
  });
  try {
    await legacyClient.ready;
    for (const item of exported) {
      const legacyStream = legacyClient.stream(item.streamId);
      for (const batch of item.batches) await importLegacyBatch(legacyStream, batch);
      if (item.nextGenPointer !== null) {
        const [existing] = await legacyStream.readIndex([ROOST_HISTORY_GENERATION_NEXT_KEY]);
        if (existing === null || existing === undefined) {
          await legacyStream.compareAndWriteIndex(
            [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: null }],
            [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: item.nextGenPointer }]
          );
        }
      }
    }
    return exported.length;
  } finally {
    await legacyClient.close();
  }
}
