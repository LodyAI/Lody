import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { META_ROOM, RepoRpcError, type RepoClient } from '@loro-dev/loro-repo-client';
import { Flock } from '@loro-dev/flock-wasm';
import {
  isNativeMigrationDeferred,
  LegacyConfirmationUnavailableError,
  NativeMigrationDeferredError,
  unconfirmedDoc,
  unconfirmedFlock,
  type ConfirmedVersion,
  type legacyConfirmedVersions,
} from '@lody/shared/native-legacy-backlog';
import {
  ExternalMetadataNotCommittedError,
  type ExternalDocsAdapter,
  type ExternalFlockDocsAdapter,
  type LoroRepo,
  type StorageAdapter,
} from 'loro-repo';
import {
  isNativeDocId,
  isNativeFileIndexFlockDocId,
  isNativeFlockDocId,
  isNativePreviewCommentDocId,
  isNativeShortcutDocId,
  isNativeShortcutFlockDocId,
  isNativeTodayDocId,
  ownedLegacyFlockDocIds,
} from '@lody/shared/native-workspace-meta-ipc';
import {
  forgetRecordedShortcutRooms,
  listNativeShortcutRooms,
  nativeShortcutHandoffDir,
  writeNativeShortcutHandoffs,
} from '@lody/shared/node/native-shortcut-handoff';
import {
  connectNativeRepo,
  clearMigrationMarkers,
  existingNativeRepoConnection,
  importLegacyRoom,
  isLegacyRoomPublished,
  isNativeEncryptedWorkspaceEnabled,
  nativeMetaWriteBackMarker,
  nativeSupportsRoost,
  nativeWriterState,
  nativeRepoDataDir,
  readNativeMetaWriteBackMarker,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceEncryption,
  type LegacyFlockBundle,
  type NativeRepoHostLauncher,
  type NativeRoostRepoClient,
} from '@lody/shared/node/native-repo';
import { isNativeWorkspaceMetaEnabled } from '@lody/shared/node/installation-profile';
import { finishPendingConversationSearchDrops } from '@lody/shared/node/native-conversation-search';
import { createNativeFlockDocs } from '@lody/shared/node/native-flock-docs';
import {
  finishNativeWipe,
  nativeEncryptedPendingUpload,
  nativeLocalIdentities,
  nativePendingWipeMarker,
} from '@lody/shared/node/native-encrypted-workspace';
import {
  markNativeCloudRemoteUnconfigured,
  nativeCloudPendingUpload,
} from '@lody/shared/node/native-cloud-workspace';
import {
  createNativeDocs,
  createNativeRemoteHistoryPort,
  importLegacyDoc,
  listNativeDocIds,
  nativeRoutesTodayPages,
} from '@lody/shared/node/native-docs';
import {
  createRemoteLoroHistoryReader,
  readRemoteHistoryTranscript,
  readRemoteLatestGoal,
  readSessionHistory,
  shareObservation,
} from '@lody/shared/session-data';
import {
  CODE_COLLAB_FILE_INDEX_FLOCK_TTL_MS,
  type MessageQueueItem,
  type SessionHistoryInput,
} from '@lody/shared';
import {
  createNativeWorkspaceMeta,
  type NativeWorkspaceMeta,
} from '@lody/shared/node/native-workspace-meta';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import {
  assertLegacyRoostMigrationReady,
  exportNativeRoostStreamsToLegacy,
  importLegacyRoostStreams,
} from '@/session/roost-native-migration';
import { defaultRoostDatabasePath } from '@/session/roost-node-session';
import type { Logger } from '@/utils/logger';
import {
  collectNativeEngineDiagnostics,
  recordNativeEvent,
  recordNativeNamespace,
} from '@lody/shared/node/native-diagnostics';
import { nativeEngineSwitchFromEnv } from '@lody/shared/node/native-engine-switch';

const HOST_ENTRY = 'native-repo-host.js';
const CLI_SOURCE = 'cli-sqlite';

/** The emitted sibling entry; chunked modules resolve it from their parent. */
function cliNativeRepoHostLauncher(): NativeRepoHostLauncher {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const entry = [here, path.dirname(here)]
    .map((dir) => path.join(dir, HOST_ENTRY))
    .find((candidate) => existsSync(candidate));
  if (!entry) throw new Error(`native_repo_host_missing: ${HOST_ENTRY} is not built`);
  return { command: getCliNodeExecutable(), args: [entry] };
}

/**
 * Local and plaintext cloud workspaces (phase 2 of
 * specs/native-engine-cloud-e2ee.md) with `LODY_NATIVE_WORKSPACE_META=1`, or
 * cloud encrypted workspaces (phase 1) with both switches on. The OSS desktop
 * runs on the `local` platform and makes no cloud requests.
 */
export const usesNativeWorkspaceMeta = (encrypted: boolean) =>
  isNativeWorkspaceMetaEnabled() &&
  (encrypted
    ? getCliPlatformKind() === 'cloud' && isNativeEncryptedWorkspaceEnabled()
    : getCliPlatformKind() === 'local' || getCliPlatformKind() === 'cloud');

/**
 * Whether one workspace runs on the native engine: the switches. A cloud
 * workspace (encrypted or plaintext) switched off with rows its namespace never
 * uploaded runs legacy too: the start-up write-back
 * (`writeBackNativeWorkspaceMeta`) carries them into the legacy replica, which
 * uploads them. They stay in the namespace until then.
 */
export async function usesNativeWorkspaceMetaFor(
  workspaceId: string,
  encrypted: boolean,
  logger: Logger
): Promise<boolean> {
  if (usesNativeWorkspaceMeta(encrypted)) return true;
  if (getCliPlatformKind() === 'cloud') {
    const backlog = await nativeCloudBacklog(workspaceId, encrypted).catch(() => undefined);
    if (backlog && backlog.pending > 0)
      logger.warn(
        `[${workspaceId}] Native engine switch is off with ${backlog.pending} rows not uploaded; ` +
          `writing them back to the legacy replica (${backlog.detail})`
      );
  }
  return false;
}

/** What a cloud namespace has not uploaded and why: counts, health and blocked rooms. */
async function nativeCloudBacklog(workspaceId: string, encrypted: boolean) {
  const dataDir = nativeRepoDataDir('cloud');
  if (!existsSync(dataDir)) return undefined;
  const release = acquireNativeConnectionLease(dataDir);
  try {
    const connect = () => connectCliNativeRepo(dataDir);
    const pending = await (encrypted ? nativeEncryptedPendingUpload : nativeCloudPendingUpload)(
      dataDir,
      workspaceId,
      connect
    );
    if (pending === 0) return { pending, detail: '' };
    const { client } = await connect();
    const statuses = await client.getRemoteStatus(workspaceId).catch(() => []);
    const detail = statuses
      .map((status) => {
        const blocked = status.blockedRooms
          .map(
            (room) =>
              `${room.room.kind}:${opaqueRoomId(room.room.id)} ${room.direction} ${room.kind}`
          )
          .join(', ');
        return (
          `remote ${status.remoteId}: health=${String(status.health)} pending=${status.pendingOutbox} ` +
          `unsealed=${status.unsealedOutbox} sealed=${status.sealedOutbox}` +
          (status.lastError ? ` lastError=${redactUrls(status.lastError).slice(0, 300)}` : '') +
          (blocked ? ` blocked=[${blocked}]` : '')
        );
      })
      .join('; ');
    return { pending, detail };
  } finally {
    await release(true);
  }
}

/** Errors may quote request URLs; their queries can carry tokens. */
const redactUrls = (text: string) => text.replace(/\?[^\s"']*/g, '?…');

/** A short stable tag for a room id in logs; ids themselves name sessions and machines. */
const opaqueRoomId = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 12);

/**
 * The bug report's native engine section for `workspaceId`, only when this
 * process runs it on the engine (none otherwise): the switch this
 * process runs with, engine and workspace state from the connection it already
 * holds (never a new host), lifecycle counts and the host's hardening records.
 * The same v1 shape encrypted workspaces attach (`@lody/cloud-api`).
 */
export async function nativeEngineBugReportPart(workspaceId: string) {
  const dataDir = nativeRepoDataDir(getCliPlatformKind());
  const connection = await existingNativeRepoConnection(dataDir)?.catch(() => undefined);
  const diagnostics = await collectNativeEngineDiagnostics({
    switch: nativeEngineSwitchFromEnv(process.env),
    dataDir,
    workspaceId,
    ...(connection ? { client: connection.client } : {}),
  });
  if (!diagnostics.workspace.attached) return undefined;
  return {
    fileName: 'native-engine.json',
    content: JSON.stringify(diagnostics, null, 2),
    truncated: false,
  };
}

type NativeConnectionLeaseState = {
  count: number;
  ownedByLeases: boolean;
};

const nativeConnectionLeases = new Map<string, NativeConnectionLeaseState>();

/**
 * Tracks active CLI leases on the process-wide `RepoClient` per `dataDir` so
 * transient callers (`nativeCloudBacklog`, `writeBackNativeWorkspaceMeta`,
 * `finishPendingNativeWipe`, deferral recovery) close the connection when they
 * were the only users — never tearing down a shared connection held by an
 * active native workspace, concurrent fleet startup, or external
 * `connectNativeRepo` caller.
 */
function acquireNativeConnectionLease(dataDir: string): (closeOnZero: boolean) => Promise<void> {
  let state = nativeConnectionLeases.get(dataDir);
  if (!state) {
    state = { count: 0, ownedByLeases: !existingNativeRepoConnection(dataDir) };
    nativeConnectionLeases.set(dataDir, state);
  }
  state.count += 1;
  let released = false;
  return async (closeOnZero: boolean) => {
    if (released) return;
    released = true;
    const current = nativeConnectionLeases.get(dataDir);
    if (!current) return;
    if (!closeOnZero) current.ownedByLeases = false;
    current.count = Math.max(0, current.count - 1);
    if (current.count !== 0) return;
    if (!current.ownedByLeases) {
      nativeConnectionLeases.delete(dataDir);
      return;
    }
    const pending = existingNativeRepoConnection(dataDir);
    if (!pending) {
      if (nativeConnectionLeases.get(dataDir) === current && current.count === 0) {
        nativeConnectionLeases.delete(dataDir);
      }
      return;
    }
    const conn = await pending.catch(() => undefined);
    if (
      nativeConnectionLeases.get(dataDir) !== current ||
      current.count !== 0 ||
      !current.ownedByLeases
    ) {
      return;
    }
    nativeConnectionLeases.delete(dataDir);
    if (conn) {
      await conn.close().catch(() => {});
    }
  };
}

const cliSearchDropSwept = new Map<string, Promise<void>>();

/** This installation's engine: one per platform, shared with the desktop. */
const connectCliNativeRepo = async (dataDir = nativeRepoDataDir(getCliPlatformKind())) => {
  const connection = await connectNativeRepo({
    launcher: cliNativeRepoHostLauncher,
    dataDir,
  });
  let sweep = cliSearchDropSwept.get(connection.dataDir);
  if (!sweep) {
    sweep = finishPendingConversationSearchDrops(connection.client, connection.dataDir).then(
      (allSucceeded) => {
        if (!allSucceeded && cliSearchDropSwept.get(connection.dataDir) === sweep) {
          cliSearchDropSwept.delete(connection.dataDir);
        }
      },
      () => {
        if (cliSearchDropSwept.get(connection.dataDir) === sweep) {
          cliSearchDropSwept.delete(connection.dataDir);
        }
      }
    );
    cliSearchDropSwept.set(connection.dataDir, sweep);
  }
  await sweep;
  return connection;
};

/**
 * Finishes the native wipe of a member-removed or revoked workspace, including a
 * deferred workspace whose native handle was detached. Connects only when this
 * workspace's pending-wipe marker exists unless `options.force` is set.
 */
export async function finishPendingNativeWipe(
  workspaceId: string,
  dataDir = nativeRepoDataDir(getCliPlatformKind()),
  options?: { readonly force?: boolean }
) {
  const pendingWipe = nativePendingWipeMarker(dataDir, workspaceId);
  if (!options?.force && !(await pendingWipe.read())) return;
  const release = acquireNativeConnectionLease(dataDir);
  try {
    const { client } = await connectCliNativeRepo(dataDir);
    const identities = nativeLocalIdentities(dataDir, workspaceId);
    await finishNativeWipe({ client, workspaceId, pendingWipe, identities });
  } finally {
    await release(true);
  }
}

const flockRoom = (id: string) => ({ kind: 'flock' as const, id });

/**
 * Opens native Meta and the owned named Flock documents for one workspace on
 * the process-wide connection. The CLI replicas are frozen by construction: in
 * this mode their legacy copies are never opened for writing, so each export is
 * final when imported.
 */
/**
 * Opens the native Workspace Meta (see {@link openNativeWorkspaceMetaOnce}) and
 * records it for diagnostics; a failed open (legacy migration or encrypted
 * attach) is counted.
 */
export async function openNativeWorkspaceMeta(
  ...args: Parameters<typeof openNativeWorkspaceMetaOnce>
): ReturnType<typeof openNativeWorkspaceMetaOnce> {
  try {
    const opened = await openNativeWorkspaceMetaOnce(...args);
    if (!args[4]?.attachNativeEngine) recordNativeNamespace(args[0], 'none');
    return opened;
  } catch (error) {
    if (!isNativeMigrationDeferred(error)) recordNativeEvent('migrationFailure');
    throw error;
  }
}

async function openNativeWorkspaceMetaOnce(
  workspaceId: string,
  legacyStorage: StorageAdapter,
  legacyDbPath: string,
  logger: Logger,
  /**
   * A cloud workspace's remote runtime (encrypted or plaintext), attached before
   * any room is read. Its rooms sync from its Loro Streams bucket. The legacy
   * replica imports as synced up to what its remote confirmed (`confirmed`, the
   * legacy cursors' lower bounds, absent when a stream was never synced); the
   * rest is queued for upload, as the legacy client would have uploaded it next.
   * Nothing the remote already confirmed is re-uploaded or re-signed.
   *
   * `attachNativeEngine` may be omitted in offline/detached mode so cloud/E2EE
   * migration still preserves `isCloudSynced` and `enqueueOutbox` without making
   * any network requests.
   */
  remote?: {
    kind?: 'encrypted' | 'cloud';
    attachNativeEngine?: (client: RepoClient, dataDir: string) => Promise<void>;
    confirmed: ReturnType<typeof legacyConfirmedVersions>;
  },
  options?: {
    readonly isCloudSynced?: boolean;
  }
): Promise<{
  client: RepoClient;
  meta: NativeWorkspaceMeta;
  flockDocs: ExternalFlockDocsAdapter;
  docs: ExternalDocsAdapter;
  roost?: {
    readonly client: NativeRoostRepoClient;
    readonly dataDir: string;
  };
}> {
  const isEncrypted = remote !== undefined && (remote.kind ?? 'encrypted') === 'encrypted';
  const isCloudSynced = options?.isCloudSynced ?? remote !== undefined;
  if (remote && !remote.confirmed.known()) throw new LegacyConfirmationUnavailableError();
  const dataDir = nativeRepoDataDir(getCliPlatformKind());
  const releaseLease = acquireNativeConnectionLease(dataDir);
  try {
    const { client } = await connectCliNativeRepo(dataDir);
    if (remote?.attachNativeEngine) {
      await remote.attachNativeEngine(client, dataDir);
    } else if (isCloudSynced) {
      setNativeNamespaceEncryption(client, workspaceId, isEncrypted ? 'encrypted' : 'plaintext');
      setNativeNamespaceCloudSynced(client, workspaceId, true);
      if (!isEncrypted) {
        await markNativeCloudRemoteUnconfigured(client, workspaceId);
      }
    }
    if (
      isEncrypted &&
      nativeWriterState(client, workspaceId) === 'pending' &&
      !(await isLegacyRoomPublished(client, workspaceId, META_ROOM, CLI_SOURCE))
    )
      throw new NativeMigrationDeferredError('keys_not_installed');
    const roostSupported = await nativeSupportsRoost(client);
    const legacyRoostDbPath = isEncrypted
      ? path.join(path.dirname(legacyDbPath), 'roost', 'history.sqlite3')
      : defaultRoostDatabasePath();
    if (roostSupported) {
      await assertLegacyRoostMigrationReady({
        client: client as NativeRoostRepoClient,
        workspaceId,
        roostDbPath: legacyRoostDbPath,
        isCloudSynced,
        isEncrypted,
        source: CLI_SOURCE,
      });
    }
    const inventory = await legacyStorage.inventory?.();
    const stored = inventory?.flockDocIds ?? [];
    const loadLegacyDoc = async (docId: string) => {
      const legacy = await legacyStorage.loadDoc(docId);
      if (!legacy) return undefined;
      return {
        snapshot: legacy.export({ mode: 'snapshot' }),
        version: Object.fromEntries(legacy.oplogVersion().toJSON()),
        ...(remote ? { unsynced: unconfirmedDoc(legacy, await remote.confirmed.doc(docId)) } : {}),
      };
    };
    /** A legacy Flock's state beyond what its stream's remote confirmed (cloud workspaces). */
    const unsyncedFlock =
      (load: () => Promise<{ flock: Flock; confirmed?: ConfirmedVersion } | undefined>) =>
      async (): Promise<LegacyFlockBundle | undefined> => {
        const replica = remote && (await load());
        return replica
          ? (unconfirmedFlock(replica.flock, replica.confirmed) as LegacyFlockBundle)
          : undefined;
      };
    const results = [
      await importLegacyRoom(
        client,
        workspaceId,
        META_ROOM,
        CLI_SOURCE,
        async () => (await legacyStorage.loadMeta())?.exportJson() as LegacyFlockBundle | undefined,
        unsyncedFlock(async () => remote?.confirmed.meta())
      ),
    ];
    for (const id of ownedLegacyFlockDocIds(workspaceId, stored))
      results.push(
        await importLegacyRoom(
          client,
          workspaceId,
          flockRoom(id),
          CLI_SOURCE,
          async () =>
            (await legacyStorage.loadFlockDoc?.(id))?.exportJson() as LegacyFlockBundle | undefined,
          unsyncedFlock(async () => remote?.confirmed.flock(id))
        )
      );
    let rendererDocsImported = 0;
    const importsToday = !remote || (await nativeRoutesTodayPages(client));
    for (const docId of inventory?.docIds ?? [])
      if (
        (isNativePreviewCommentDocId(docId) || (importsToday && isNativeTodayDocId(docId))) &&
        (await importLegacyDoc(client, workspaceId, docId, CLI_SOURCE, () =>
          loadLegacyDoc(docId)
        )) === 'imported'
      )
        rendererDocsImported += 1;
    let roostStreamsImported = 0;
    if (roostSupported) {
      roostStreamsImported = await importLegacyRoostStreams({
        client: client as NativeRoostRepoClient,
        workspaceId,
        roostDbPath: legacyRoostDbPath,
        isCloudSynced,
        isEncrypted,
        source: CLI_SOURCE,
      });
    }
    await writeFile(nativeMetaWriteBackMarker(path.dirname(legacyDbPath)), workspaceId);
    const remoteLabel = isEncrypted
      ? ' (encrypted, synced from the content bucket)'
      : remote?.attachNativeEngine
        ? ' (cloud, synced from Loro Streams)'
        : isCloudSynced
          ? ' (cloud, offline)'
          : '';
    logger.info(
      `[${workspaceId}] Native Workspace Meta${remoteLabel}: ` +
        `legacy CLI sources ${results.join(', ')}; ${rendererDocsImported} renderer-only documents imported` +
        (roostSupported ? `; ${roostStreamsImported} Roost streams imported` : '')
    );
    const adapters = nativeAdapters(
      client,
      workspaceId,
      { source: CLI_SOURCE, load: loadLegacyDoc },
      importsToday
    );
    const baseClose = adapters.meta.close.bind(adapters.meta);
    adapters.meta.close = async () => {
      try {
        await baseClose();
      } finally {
        await releaseLease(false);
      }
    };
    return {
      client,
      ...adapters,
      ...(roostSupported ? { roost: { client: client as NativeRoostRepoClient, dataDir } } : {}),
    };
  } catch (error) {
    await releaseLease(true);
    throw error;
  }
}

function nativeAdapters(
  client: RepoClient,
  workspaceId: string,
  legacy?: Parameters<typeof createNativeDocs>[3],
  includeToday = true
) {
  const isOwnedDocId = includeToday
    ? isNativeDocId
    : (docId: string) => isNativeDocId(docId) && !isNativeTodayDocId(docId);
  return {
    meta: createNativeWorkspaceMeta(
      client,
      workspaceId,
      (reason) => new ExternalMetadataNotCommittedError(reason)
    ),
    flockDocs: createNativeFlockDocs(
      client,
      workspaceId,
      (id) => isNativeFlockDocId(workspaceId, id),
      (file) => Flock.fromFile(file).exportJson(),
      (id) =>
        isNativeFileIndexFlockDocId(workspaceId, id)
          ? CODE_COLLAB_FILE_INDEX_FLOCK_TTL_MS
          : undefined
    ),
    docs: createNativeDocs(client, workspaceId, isOwnedDocId, legacy),
  };
}

/**
 * Flag-off after native use: merge the native room (complete Flock export with
 * clocks and tombstones) back into the legacy replica, then return the source to
 * legacy ownership. Renderers receive it through the local data plane. A
 * failure keeps the marker and retries on next start.
 *
 * An encrypted workspace writes back whenever its namespace holds rows it never
 * uploaded, also when it was opened before imports left a marker: the legacy
 * replica uploads them under its own writer. A document is written back only
 * when the engine holds operations the replica lacks, so a backlog that stays in
 * the namespace costs reads, not replica growth, on later starts.
 */
async function mergeNativeRoomsIntoLegacyRepo(
  client: RepoClient,
  workspaceId: string,
  legacyRepo: LoroRepo,
  legacyStorage: StorageAdapter,
  options: { createMissingFlockRooms: boolean; onlyBehind: boolean }
): Promise<number> {
  const missingRoom = (error: unknown) => {
    if (error instanceof RepoRpcError && error.code === 'room_not_found') return undefined;
    throw error;
  };
  const meta = await client.exportFlockRaw(workspaceId, META_ROOM).catch(missingRoom);
  if (meta) {
    legacyRepo.getMeta().importFile(meta.bytes);
    await legacyRepo.persistMetaNow();
  }
  const registered = (await legacyRepo.listFlockDoc()).map((row) => row.flockDocId);
  for (const id of ownedLegacyFlockDocIds(workspaceId, registered)) {
    if (isNativeShortcutFlockDocId(workspaceId, id)) continue;
    if (options.createMissingFlockRooms)
      await client.createRoom(workspaceId, flockRoom(id), 'plaintext');
    const exported = await client.exportFlockRaw(workspaceId, flockRoom(id)).catch(missingRoom);
    if (!exported) continue;
    const handle = await legacyRepo.openFlockDoc(id);
    handle.flock.importFile(exported.bytes);
    await legacyRepo.persistFlockDocNow(id, handle.flock);
  }
  const docIds = new Set(await listNativeDocIds(client, workspaceId));
  for (const row of await legacyRepo.listDoc()) docIds.add(row.docId);
  let written = 0;
  for (const docId of docIds) {
    if (!isNativeDocId(docId) || isNativeShortcutDocId(docId)) continue;
    const room = { kind: 'loro_doc' as const, id: docId };
    if (options.onlyBehind) {
      const causal = await client.inspectDocCausal(workspaceId, room).catch(missingRoom);
      if (!causal) continue;
      const legacy = new Map<string, number>(
        (await legacyStorage.loadDoc(docId))?.oplogVersion().toJSON()
      );
      const behind = Object.entries(causal.version).some(
        ([peer, counter]) => (legacy.get(peer) ?? 0) < counter
      );
      if (!behind) continue;
    }
    const exported = await client.exportLoroRaw(workspaceId, room).catch(missingRoom);
    if (!exported) continue;
    await legacyStorage.save({ type: 'doc-update', docId, update: exported.bytes });
    written += 1;
  }
  return written;
}

/**
 * Read-only merge of an OSS source installation's native engine rooms into a
 * temporary legacy replica copy (used by `lody migrate --from-oss`). Never
 * creates rooms, clears migration markers, or deletes `native-meta-published`
 * in the source installation. Fails closed if `native-meta-published` exists
 * without the source's `native-repo/v1` directory.
 */
export async function mergeNativeSourceIntoLegacyRepo(
  sourcePath: string,
  workspaceId: string,
  legacyRepo: LoroRepo,
  legacyStorage: StorageAdapter,
  options?: { readonly roostDbPath?: string }
): Promise<boolean> {
  const repoDir = path.join(sourcePath, 'loro-repo', workspaceId);
  const owner = await readNativeMetaWriteBackMarker(repoDir);
  if (owner === null) return false;
  if (owner !== workspaceId) throw new Error('native_meta_write_back_marker_mismatch');
  const nativeDir = path.join(sourcePath, 'native-repo', 'v1');
  if (!existsSync(nativeDir)) {
    throw new Error(
      `Missing native engine data directory (${nativeDir}) for workspace ${workspaceId} with native-meta-published.`
    );
  }
  const release = acquireNativeConnectionLease(nativeDir);
  try {
    const connection = await connectNativeRepo({
      dataDir: nativeDir,
      launcher: cliNativeRepoHostLauncher,
    });
    await mergeNativeRoomsIntoLegacyRepo(
      connection.client,
      workspaceId,
      legacyRepo,
      legacyStorage,
      {
        createMissingFlockRooms: false,
        onlyBehind: false,
      }
    );
    if (options?.roostDbPath && (await nativeSupportsRoost(connection.client))) {
      await exportNativeRoostStreamsToLegacy({
        client: connection.client as NativeRoostRepoClient,
        workspaceId,
        legacyRepo,
        roostDbPath: options.roostDbPath,
      });
    }
    return true;
  } finally {
    await release(true);
  }
}

export async function writeBackNativeWorkspaceMeta(
  workspaceId: string,
  legacyRepo: LoroRepo,
  legacyStorage: StorageAdapter,
  legacyDbPath: string,
  logger: Logger,
  encrypted = false
): Promise<void> {
  const repoDir = path.dirname(legacyDbPath);
  const marker = nativeMetaWriteBackMarker(repoDir);
  const isCloud = getCliPlatformKind() === 'cloud';
  const nativeDataDir = nativeRepoDataDir(isCloud ? 'cloud' : 'local');
  if (isCloud) {
    if (!existsSync(nativeDataDir)) return;
  } else {
    if (encrypted) return;
    const owner = await readNativeMetaWriteBackMarker(repoDir);
    if (owner === null) return;
    if (owner !== workspaceId) throw new Error('native_meta_write_back_marker_mismatch');
    const data = await stat(nativeDataDir).catch((error: unknown) => {
      throw new Error('native_meta_write_back_data_unavailable', { cause: error });
    });
    if (!data.isDirectory()) throw new Error('native_meta_write_back_data_unavailable');
  }
  const release = acquireNativeConnectionLease(nativeDataDir);
  try {
    const connect = () => connectCliNativeRepo(nativeDataDir);
    if (isCloud) {
      const pending = existsSync(marker)
        ? 1
        : await (encrypted ? nativeEncryptedPendingUpload : nativeCloudPendingUpload)(
            nativeDataDir,
            workspaceId,
            connect
          );
      if (pending === 0 && !(await hasNativeShortcutRooms(workspaceId, nativeDataDir))) return;
    }
    const { client } = await connect();
    const written = await mergeNativeRoomsIntoLegacyRepo(
      client,
      workspaceId,
      legacyRepo,
      legacyStorage,
      { createMissingFlockRooms: !isCloud, onlyBehind: isCloud }
    );
    let roostWritten = 0;
    if (await nativeSupportsRoost(client)) {
      const legacyRoostDbPath = encrypted
        ? path.join(repoDir, 'roost', 'history.sqlite3')
        : defaultRoostDatabasePath();
      roostWritten = await exportNativeRoostStreamsToLegacy({
        client: client as NativeRoostRepoClient,
        workspaceId,
        legacyRepo,
        roostDbPath: legacyRoostDbPath,
      });
    }
    const handoffs = await writeNativeShortcutHandoffs(
      client,
      workspaceId,
      nativeShortcutHandoffDir(isCloud ? 'cloud' : 'local')
    );
    await clearMigrationMarkers(client, workspaceId);
    forgetRecordedShortcutRooms(client, workspaceId);
    await rm(marker, { force: true });
    logger.info(
      `[${workspaceId}] Native Workspace Meta written back to the legacy replica (${written} documents, ${roostWritten} Roost streams, ${handoffs.length} Prompt Shortcut handoffs)`
    );
  } finally {
    await release(true);
  }
}

async function hasNativeShortcutRooms(
  workspaceId: string,
  dataDir = nativeRepoDataDir(getCliPlatformKind())
) {
  const release = acquireNativeConnectionLease(dataDir);
  try {
    const { client } = await connectCliNativeRepo(dataDir);
    return (await listNativeShortcutRooms(client, workspaceId)).length > 0;
  } finally {
    await release(true);
  }
}

/**
 * Read-only access to an idle native Session without a replica: bounded history
 * reads and the queue root, served by the engine on the shared connection.
 * Nothing here writes, arms auto-seen or enters the session cache.
 */
export async function openNativeSessionReader(workspaceId: string, roomId: string) {
  const { client } = await connectCliNativeRepo();
  const port = shareObservation(createNativeRemoteHistoryPort(client, workspaceId, roomId));
  const history = createRemoteLoroHistoryReader(port);
  return {
    history,
    readHistoryDirectory: async (from: number, to: number) => history.readDirectory(from, to),
    readTurn: async (turnId: string) => history.readTurn(turnId),
    /** Every turn in one consistent read, as `SessionBackend.readHistory`. */
    readHistory: async () => {
      const all = await history.readAll();
      return readSessionHistory({ readAll: () => all }) as SessionHistoryInput[];
    },
    readHistoryTranscript: async (options: { limit?: number; reverse?: boolean }) =>
      readRemoteHistoryTranscript(port, options),
    getMessageQueue: async () => {
      const value = await port.readPath(['mq']);
      return (Array.isArray(value) ? value : []) as readonly MessageQueueItem[];
    },
    readLatestGoal: async () => readRemoteLatestGoal(port),
    /** The document's `session` metadata root, as `SessionDocument.getMetaState`. */
    getMetaState: async () =>
      (await port.readPath(['session'])) as Record<string, unknown> | undefined,
    /** Fires when a root other than `history` changes, as `SessionDocument.subscribeControl`. */
    subscribeControl: (listener: () => void) => {
      const observation = port.observePaths((event) => {
        if (event.kind === 'reset' || event.changes.some((change) => change.path[0] !== 'history'))
          listener();
      });
      return () => observation.close();
    },
  };
}
