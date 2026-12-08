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
  nativeWriterState,
  nativeRepoDataDir,
  readNativeMetaWriteBackMarker,
  type LegacyFlockBundle,
  type NativeRepoHostLauncher,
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
import { nativeCloudPendingUpload } from '@lody/shared/node/native-cloud-workspace';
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
  const pending = await (encrypted ? nativeEncryptedPendingUpload : nativeCloudPendingUpload)(
    dataDir,
    workspaceId,
    connectCliNativeRepo
  );
  if (pending === 0) return { pending, detail: '' };
  const { client } = await connectCliNativeRepo();
  const statuses = await client.getRemoteStatus(workspaceId).catch(() => []);
  const detail = statuses
    .map((status) => {
      const blocked = status.blockedRooms
        .map(
          (room) => `${room.room.kind}:${opaqueRoomId(room.room.id)} ${room.direction} ${room.kind}`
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

let cliSearchDropSwept: Promise<void> | undefined;

/** This installation's engine: one per platform, shared with the desktop. */
const connectCliNativeRepo = async () => {
  const connection = await connectNativeRepo({
    launcher: cliNativeRepoHostLauncher,
    dataDir: nativeRepoDataDir(getCliPlatformKind()),
  });
  const sweep = (cliSearchDropSwept ??= finishPendingConversationSearchDrops(
    connection.client,
    connection.dataDir
  ).then(
    (allSucceeded) => {
      if (!allSucceeded && cliSearchDropSwept === sweep) cliSearchDropSwept = undefined;
    },
    () => {
      if (cliSearchDropSwept === sweep) cliSearchDropSwept = undefined;
    }
  ));
  await sweep;
  return connection;
};

/**
 * Finishes the native wipe of a member-removed workspace, which never attaches
 * again. Connects only when this workspace's pending-wipe marker exists.
 */
export async function finishPendingNativeWipe(workspaceId: string) {
  const dataDir = nativeRepoDataDir(getCliPlatformKind());
  const pendingWipe = nativePendingWipeMarker(dataDir, workspaceId);
  if (!(await pendingWipe.read())) return;
  const { client } = await connectCliNativeRepo();
  const identities = nativeLocalIdentities(dataDir, workspaceId);
  await finishNativeWipe({ client, workspaceId, pendingWipe, identities });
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
    if (!args[4]) recordNativeNamespace(args[0], 'none');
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
   */
  remote?: {
    kind?: 'encrypted' | 'cloud';
    attachNativeEngine(client: RepoClient, dataDir: string): Promise<void>;
    confirmed: ReturnType<typeof legacyConfirmedVersions>;
  }
): Promise<{
  meta: NativeWorkspaceMeta;
  flockDocs: ExternalFlockDocsAdapter;
  docs: ExternalDocsAdapter;
}> {
  const isEncrypted = remote !== undefined && (remote.kind ?? 'encrypted') === 'encrypted';
  if (remote && !remote.confirmed.known()) throw new LegacyConfirmationUnavailableError();
  const { client, dataDir } = await connectCliNativeRepo();
  if (remote) await remote.attachNativeEngine(client, dataDir);
  if (
    isEncrypted &&
    nativeWriterState(client, workspaceId) === 'pending' &&
    !(await isLegacyRoomPublished(client, workspaceId, META_ROOM, CLI_SOURCE))
  )
    throw new NativeMigrationDeferredError('keys_not_installed');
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
  await writeFile(nativeMetaWriteBackMarker(path.dirname(legacyDbPath)), workspaceId);
  const remoteLabel = isEncrypted
    ? ' (encrypted, synced from the content bucket)'
    : remote
      ? ' (cloud, synced from Loro Streams)'
      : '';
  logger.info(
    `[${workspaceId}] Native Workspace Meta${remoteLabel}: ` +
      `legacy CLI sources ${results.join(', ')}; ${rendererDocsImported} renderer-only documents imported`
  );
  return nativeAdapters(
    client,
    workspaceId,
    { source: CLI_SOURCE, load: loadLegacyDoc },
    importsToday
  );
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
  legacyStorage: StorageAdapter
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
  const existing = existingNativeRepoConnection(nativeDir);
  const connection = existing
    ? await existing
    : await connectNativeRepo({ dataDir: nativeDir, launcher: cliNativeRepoHostLauncher });
  try {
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
    return true;
  } finally {
    if (!existing) await connection.close();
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
  if (isCloud) {
    if (!existsSync(nativeRepoDataDir('cloud'))) return;
    const pending = existsSync(marker)
      ? 1
      : await (encrypted ? nativeEncryptedPendingUpload : nativeCloudPendingUpload)(
          nativeRepoDataDir('cloud'),
          workspaceId,
          connectCliNativeRepo
        );
    if (pending === 0 && !(await hasNativeShortcutRooms(workspaceId))) return;
  } else {
    if (encrypted) return;
    const owner = await readNativeMetaWriteBackMarker(repoDir);
    if (owner === null) return;
    if (owner !== workspaceId) throw new Error('native_meta_write_back_marker_mismatch');
    const dataDir = nativeRepoDataDir();
    const data = await stat(dataDir).catch((error: unknown) => {
      throw new Error('native_meta_write_back_data_unavailable', { cause: error });
    });
    if (!data.isDirectory()) throw new Error('native_meta_write_back_data_unavailable');
  }
  const connection = await connectCliNativeRepo();
  try {
    const { client } = connection;
    const written = await mergeNativeRoomsIntoLegacyRepo(
      client,
      workspaceId,
      legacyRepo,
      legacyStorage,
      { createMissingFlockRooms: !isCloud, onlyBehind: isCloud }
    );
    const handoffs = await writeNativeShortcutHandoffs(
      client,
      workspaceId,
      nativeShortcutHandoffDir(isCloud ? 'cloud' : 'local')
    );
    await clearMigrationMarkers(client, workspaceId);
    forgetRecordedShortcutRooms(client, workspaceId);
    await rm(marker, { force: true });
    logger.info(
      `[${workspaceId}] Native Workspace Meta written back to the legacy replica (${written} documents, ${handoffs.length} Prompt Shortcut handoffs)`
    );
  } finally {
    await connection.close();
  }
}

async function hasNativeShortcutRooms(workspaceId: string) {
  const connection = await connectCliNativeRepo();
  try {
    return (await listNativeShortcutRooms(connection.client, workspaceId)).length > 0;
  } finally {
    await connection.close();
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
