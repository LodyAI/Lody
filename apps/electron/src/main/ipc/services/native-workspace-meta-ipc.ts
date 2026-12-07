import type { WebContents } from 'electron'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import {
  connectNativeRepo,
  importLegacyRoom,
  isLegacyRoomPublished,
  isNativeEncryptedWorkspaceEnabled,
  isNativeWorkspaceMetaEnabled,
  nativeRepoDataDir,
  readLegacyBacklogProgress,
  resetLegacyBacklogProgress,
  settleLegacyBacklogItem,
  nativeRemoteReady,
  pullNativeRooms
} from '@lody/shared/node/native-repo'
import {
  finishPendingNativeWipes,
  nativeEncryptedPendingUpload,
  nativeLocalIdentities,
  nativeWriterSigningKey
} from '@lody/shared/node/native-encrypted-workspace'
import {
  commitFlockPayloads,
  observeNativeFlockDoc,
  observeNativeFlockRows
} from '@lody/shared/node/native-flock-docs'
import {
  nativeShortcutHandoffDir,
  readNativeShortcutHandoff,
  recordNativeShortcutRoom,
  removeNativeShortcutHandoff
} from '@lody/shared/node/native-shortcut-handoff'
import {
  commitDocUpdates,
  createNativeRemoteHistoryPort,
  importLegacyDoc,
  isLegacyDocPublished,
  nativeRoutesTodayPages,
  observeNativeDoc,
  createDocRoom
} from '@lody/shared/node/native-docs'
import {
  createNativeWorkspaceMeta,
  type NativeWorkspaceMeta
} from '@lody/shared/node/native-workspace-meta'
import {
  cancelConversationSearchQuery,
  dropAllConversationSearchIndices,
  ensureConversationSearchIndex,
  finishPendingConversationSearchDrops,
  queryConversationSearch,
  readConversationSearchEnabled,
  readConversationSearchStatus,
  scheduleConversationSearchDrop,
  writeConversationSearchEnabled
} from '@lody/shared/node/native-conversation-search'
import {
  authorizeSessionPatch,
  NativeConversationSearchCancelSchema,
  NativeConversationSearchQuerySchema,
  NativeConversationSearchSetEnabledSchema,
  NativeConversationSearchStatusSchema,
  NATIVE_DOC_PATHS_CHANNEL,
  NativeDocListFieldsSchema,
  NativeDocObservePathsSchema,
  NativeDocPatchSchema,
  NativeLegacyBacklogBeginSchema,
  NativeLegacyBacklogSchema,
  NativeLegacyBacklogSettleSchema,
  NativeSessionVersionSchema,
  NativeRemoteWaitSchema,
  NativeDocReadSchema,
  NATIVE_DOC_CHANNEL,
  NATIVE_FLOCK_CHANNEL,
  NativeDocCommitSchema,
  NativeDocLegacyCheckSchema,
  NativeDocLegacySchema,
  NativeDocOpenSchema,
  NATIVE_META_CHANNEL,
  NativeFlockCommitSchema,
  NativeFlockOpenSchema,
  fileIndexSessionDocId,
  isNativeFileIndexFlockDocId,
  isNativeFlockDocId,
  isNativeShortcutDocId,
  NATIVE_FILE_INDEX_CHANNEL,
  NativeFileIndexObserveSchema,
  isNativeShortcutFlockDocId,
  isNativeTodayDocId,
  NativeShortcutHandoffAckSchema,
  NativeShortcutHandoffReadSchema,
  NativeShortcutSyncSchema,
  NativeMetaCommitSchema,
  NativeMetaImportSchema,
  NativeMetaLegacyCheckSchema,
  NativeMetaOpenSchema,
  NativeMetaReleaseSchema,
  type NativeMetaCommand
} from '@lody/shared/native-workspace-meta-ipc'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import {
  isLocalPlatform,
  nativeWorkspaceMetaEnabled,
  readLocalPlatformSnapshot
} from '../../platform'
import { bundledNativeRepoHostLauncher } from '../../services/cli-service'
import {
  admitNativeEncryptedReader,
  encryptedReaderAccount,
  removeNativeEncryptedWorkspace
} from '../../services/native-encrypted-access'
import { admitNativeCloudReader, cloudReaderAccount } from '../../services/native-cloud-access'
import {
  authorizeNativeSessionAccess,
  authorizeNativeShortcutRoom,
  filterReadableNativeSessionIds,
  listReadableNativeSessionIds,
  type NativeSessionAccess
} from '../../services/native-session-read'
import { createNativeViews } from '../../services/native-views'
import { onNativeAccessLost } from '../../services/native-encrypted-workspaces'

class NotCommitted extends Error {}

/**
 * Host-controlled; renderer input cannot enable it or choose another workspace.
 * Cloud builds serve plaintext cloud workspaces behind `LODY_NATIVE_WORKSPACE_META=1`
 * (phase 2) and encrypted workspaces behind `LODY_NATIVE_E2EE=1` (phase 1).
 */
/** Encrypted workspaces kept native with the switch off until their rows upload. */
const uploading = new Set<string>()
const encryptedMode = (workspaceId?: string) =>
  !isLocalPlatform() &&
  (isNativeEncryptedWorkspaceEnabled() || (!!workspaceId && uploading.has(workspaceId)))
const enabled = (workspaceId?: string) =>
  nativeWorkspaceMetaEnabled ||
  isNativeWorkspaceMetaEnabled() ||
  (!isLocalPlatform() && !!workspaceId && uploading.has(workspaceId))

/**
 * Local: the single local workspace. Cloud: encrypted workspaces require this
 * window's E2EE reader lease (phase 1); plaintext cloud workspaces require
 * authenticated server classification and membership (phase 2). Returns the
 * access object for per-request session read/write checks.
 */
async function admit(
  workspaceId: string,
  flockDocId?: string
): Promise<NativeSessionAccess | undefined> {
  if (!enabled(workspaceId)) throw new Error('native_meta_disabled')
  if (flockDocId !== undefined && !isNativeFlockDocId(workspaceId, flockDocId))
    throw new Error('native_meta_scope_denied')
  if (!isLocalPlatform()) {
    const senderId = getIpcContext().event.sender.id
    if (encryptedMode(workspaceId)) {
      try {
        return await admitNativeEncryptedReader(senderId, workspaceId, await connect())
      } catch (error) {
        if (!isNativeWorkspaceMetaEnabled() && !nativeWorkspaceMetaEnabled) throw error
      }
    }
    if (!isNativeWorkspaceMetaEnabled() && !nativeWorkspaceMetaEnabled)
      throw new Error('native_meta_disabled')
    return admitNativeCloudReader(workspaceId, await connect())
  }
  const snapshot = await readLocalPlatformSnapshot()
  if (snapshot?.workspace.workspaceId !== workspaceId) throw new Error('native_meta_scope_denied')
  return undefined
}

/**
 * Whether the engine owns this workspace's Today pages. A cloud workspace
 * needs an engine that routes them to their streams (`route_tail`); until then
 * they stay on the legacy path, so the engine never uploads one to a wrong stream.
 */
async function ownsTodayPages(access: NativeSessionAccess | undefined) {
  if (!access) return true
  return nativeRoutesTodayPages((await connect()).client)
}

/** Admission plus, in an encrypted workspace, the session read or edit rules for `docId`. */
async function admitDoc(workspaceId: string, docId: string, mode: 'read' | 'write' = 'read') {
  const access = await admit(workspaceId)
  if (isNativeTodayDocId(docId)) {
    if (!(await ownsTodayPages(access))) throw new Error('native_today_unrouted')
    if (mode === 'write' && access && !access.mayWrite) throw new Error('native_doc_write_denied')
  }
  if (access)
    await authorizeNativeSessionAccess(
      access,
      await workspaceMeta(workspaceId),
      workspaceId,
      docId,
      mode
    )
  return access
}

/** A renderer never holds or writes a file index replica: it reads through `observeFileIndex`. */
function refuseFileIndexReplica(workspaceId: string, flockDocId: string) {
  if (isNativeFileIndexFlockDocId(workspaceId, flockDocId))
    throw new Error('native_meta_scope_denied')
}

async function authorizeShortcutRoom(
  workspaceId: string,
  access: NativeSessionAccess | undefined,
  room: { kind: 'flock' | 'loro_doc'; id: string },
  mode: 'read' | 'write'
) {
  if (
    room.kind === 'flock'
      ? !isNativeShortcutFlockDocId(workspaceId, room.id)
      : !isNativeShortcutDocId(room.id)
  )
    return
  const userId = access?.accountId ?? (await readLocalPlatformSnapshot())?.userId
  authorizeNativeShortcutRoom(access, userId, workspaceId, room, mode)
  const { client } = await connect()
  await recordNativeShortcutRoom(client, workspaceId, room)
}

/** The member a window acts for, without the engine: the handoff is read with the switch off. */
async function handoffMember(workspaceId: string) {
  if (isLocalPlatform()) {
    const snapshot = await readLocalPlatformSnapshot()
    if (snapshot?.workspace.workspaceId !== workspaceId || !snapshot.userId)
      throw new Error('native_meta_scope_denied')
    return { dir: nativeShortcutHandoffDir('local'), userId: snapshot.userId }
  }
  const userId = await encryptedReaderAccount(getIpcContext().event.sender.id, workspaceId).catch(
    () => cloudReaderAccount(workspaceId)
  )
  return { dir: nativeShortcutHandoffDir('cloud'), userId }
}

/** A renderer's replica is never raw-imported into a cloud namespace (backlog replays through main). */
function refuseCloudImport() {
  if (!isLocalPlatform()) throw new Error('native_meta_scope_denied')
}

let swept: Promise<unknown> | undefined
let searchDropSwept: Promise<void> | undefined
const nativeDataDir = () => nativeRepoDataDir(isLocalPlatform() ? 'local' : 'cloud')
const connect = async () => {
  const connection = await connectNativeRepo({
    launcher: bundledNativeRepoHostLauncher,
    dataDir: nativeDataDir()
  })
  if (!isLocalPlatform())
    await (swept ??= finishPendingNativeWipes(connection.client, connection.dataDir))
  const sweep = (searchDropSwept ??= finishPendingConversationSearchDrops(
    connection.client,
    connection.dataDir
  ).then(
    (allSucceeded) => {
      if (!allSucceeded && searchDropSwept === sweep) searchDropSwept = undefined
    },
    () => {
      if (searchDropSwept === sweep) searchDropSwept = undefined
    }
  ))
  await sweep
  return connection
}

/**
 * Persists a durable pending-drop marker and drops the local conversation search
 * index for one workspace (leave/delete workspace, access loss).
 */
export async function dropWorkspaceConversationSearch(workspaceId: string): Promise<void> {
  if (!workspaceId) return
  if (!enabled(workspaceId)) searchDropSwept = undefined
  await scheduleConversationSearchDrop(
    nativeDataDir(),
    workspaceId,
    enabled(workspaceId) ? connect : undefined
  )
}

/**
 * Persists durable pending-drop markers and drops every local conversation search
 * index on this device (sign-out, disabling search).
 */
export async function dropAllWorkspaceConversationSearch(): Promise<void> {
  if (!enabled()) searchDropSwept = undefined
  await dropAllConversationSearchIndices(nativeDataDir(), {
    ...(enabled() ? { connect } : {})
  })
}

/**
 * Durable encrypted access loss, from the E2EE removal path: every view of the
 * workspace closes and late replies are discarded, then the namespace is retired
 * or dropped.
 */
export async function removeNativeWorkspace(
  workspaceId: string,
  reason: 'member_removed' | 'device_revoked',
  revoked: {
    writer: string
    stillCurrent: (writers: readonly string[]) => Promise<boolean>
  }
) {
  await scheduleConversationSearchDrop(
    nativeDataDir(),
    workspaceId,
    enabled(workspaceId) ? connect : undefined
  )
  if (!enabled(workspaceId) || !encryptedMode(workspaceId)) return
  await removeNativeEncryptedWorkspace(workspaceId, reason, {
    ...revoked,
    connect,
    dataDir: nativeDataDir()
  })
}

/** The other identities of this installation recorded for the namespace (candidates only). */
export async function nativeLocalIdentityCandidates(workspaceId: string, writer: string) {
  if (!enabled(workspaceId) || !encryptedMode(workspaceId)) return []
  const writers = await nativeLocalIdentities(nativeDataDir(), workspaceId).list()
  return writers
    .filter((other) => other !== writer)
    .map((other) => ({ writer: other, signingPublicKey: nativeWriterSigningKey(other) }))
}

/** One shared connection and one Meta observation per workspace in main. */
const metas = new Map<string, Promise<NativeWorkspaceMeta>>()
function workspaceMeta(workspaceId: string) {
  let meta = metas.get(workspaceId)
  if (!meta) {
    meta = connect().then(({ client }) =>
      createNativeWorkspaceMeta(client, workspaceId, (reason) => new NotCommitted(reason))
    )
    metas.set(workspaceId, meta)
    meta.catch(() => metas.delete(workspaceId))
  }
  return meta
}

/** Window-owned views and the access fence. */
const views = createNativeViews<WebContents>()
onNativeAccessLost((workspaceId) => {
  views.loseAccess(workspaceId)
  metas
    .get(workspaceId)
    ?.then((meta) => meta.close())
    .catch(() => {})
  metas.delete(workspaceId)
  for (const key of remoteDocs.keys())
    if (key.startsWith(`${workspaceId}\0`)) remoteDocs.delete(key)
})
const watchedSenders = new WeakSet<WebContents>()

/** The sending window; its views are released when its document goes away. */
function viewOwner() {
  const sender = getIpcContext().event.sender
  if (!watchedSenders.has(sender)) {
    watchedSenders.add(sender)
    sender.once('destroyed', () => views.drop(sender))
    sender.on('did-start-navigation', (details, _url, inPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? inPlace)) {
        views.drop(sender)
      }
    })
  }
  return sender
}

/** Finite domain IPC: approved views and Meta commands only. */
/** One live window at a time replays a replica's legacy backlog (no turn appended twice). */
const backlogClaims = new Map<string, WebContents>()
const claimKey = (workspaceId: string, source: string) => `${workspaceId}\0${source}`
function ownBacklogClaim(workspaceId: string, source: string) {
  const holder = backlogClaims.get(claimKey(workspaceId, source))
  if (!holder || holder.isDestroyed() || holder !== getIpcContext().event.sender)
    throw new Error('native_backlog_not_claimed')
}

export class NativeWorkspaceMetaIpc extends ProductWindowIpcService {
  static override readonly groupName = 'nativeWorkspaceMeta'

  @IpcMethod()
  async available(input: unknown) {
    const { workspaceId } = NativeMetaOpenSchema.pick({ workspaceId: true }).parse(input)
    if (!enabled(workspaceId) && !isLocalPlatform() && !uploading.has(workspaceId)) {
      const pending = await nativeEncryptedPendingUpload(
        nativeRepoDataDir('cloud'),
        workspaceId,
        connect
      ).catch(() => 0)
      if (pending > 0) {
        uploading.add(workspaceId)
        console.warn('[native-meta] switch is off; the workspace stays native until it uploads', {
          pending
        })
      }
    }
    if (!enabled(workspaceId)) return false
    if (!isLocalPlatform())
      return admit(workspaceId).then(
        () => true,
        (error: unknown) => {
          console.warn('[native-meta] cloud workspace stays on the legacy path', {
            code: (error as Error | null)?.message?.slice(0, 64)
          })
          return false
        }
      )
    await admit(workspaceId)
    return true
  }

  @IpcMethod()
  async open(input: unknown) {
    const { workspaceId, observationId } = NativeMetaOpenSchema.parse(input)
    const generation = views.generation(workspaceId)
    await admit(workspaceId)
    void connect()
      .then(({ client, dataDir }) => ensureConversationSearchIndex(client, dataDir, workspaceId))
      .catch(() => {})
    const sender = viewOwner()
    return views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      limit: 16,
      start: async () => {
        const meta = await workspaceMeta(workspaceId)
        const opened = await meta.open((update) => {
          if (!sender.isDestroyed()) sender.send(NATIVE_META_CHANNEL, { observationId, update })
        })
        return { release: opened.unsubscribe, value: opened.snapshot }
      }
    })
  }

  @IpcMethod()
  async release(input: unknown) {
    const { observationId } = NativeMetaReleaseSchema.parse(input)
    views.release(getIpcContext().event.sender, observationId)
  }

  /** `notCommitted` is a proven pre-write refusal; any rejection is an unknown outcome. */
  @IpcMethod()
  async commit(input: unknown) {
    const { workspaceId, command } = NativeMetaCommitSchema.parse(input)
    return views.fenced(workspaceId, async (check) => {
      await admit(workspaceId)
      const meta = await workspaceMeta(workspaceId)
      check()
      try {
        return await meta.commit(command as NativeMetaCommand)
      } catch (error) {
        if (error instanceof NotCommitted)
          return { outcome: 'not-committed' as const, reason: error.message }
        throw error
      }
    })
  }

  /** Whether this window's legacy Meta and Flock replicas still need importing. */
  @IpcMethod()
  async needsLegacy(input: unknown) {
    const { workspaceId, source } = NativeMetaLegacyCheckSchema.parse(input)
    if (await admit(workspaceId)) return false
    const { client } = await connect()
    return !(await isLegacyRoomPublished(client, workspaceId, { kind: 'meta', id: 'meta' }, source))
  }

  @IpcMethod()
  async importLegacy(input: unknown) {
    const { workspaceId, flockDocId, source, bundle } = NativeMetaImportSchema.parse(input)
    await admit(workspaceId, flockDocId)
    refuseCloudImport()
    const { client } = await connect()
    const room =
      flockDocId === undefined
        ? { kind: 'meta' as const, id: 'meta' }
        : { kind: 'flock' as const, id: flockDocId }
    return importLegacyRoom(client, workspaceId, room, source, async () => bundle)
  }

  /** A window's register view of one owned named Flock document. */
  @IpcMethod()
  async openFlockDoc(input: unknown) {
    const { workspaceId, flockDocId, observationId } = NativeFlockOpenSchema.parse(input)
    refuseFileIndexReplica(workspaceId, flockDocId)
    const generation = views.generation(workspaceId)
    const access = await admit(workspaceId, flockDocId)
    await authorizeShortcutRoom(workspaceId, access, { kind: 'flock', id: flockDocId }, 'read')
    const sender = viewOwner()
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      limit: 16,
      start: async () => {
        const { client } = await connect()
        const observation = await observeNativeFlockDoc(
          client,
          workspaceId,
          flockDocId,
          (event) => {
            if (sender.isDestroyed()) return
            sender.send(NATIVE_FLOCK_CHANNEL, {
              observationId,
              event:
                event.kind === 'snapshot'
                  ? { kind: 'snapshot', file: event.file }
                  : event.kind === 'changes'
                    ? { kind: 'changes', registers: event.registers }
                    : event
            })
          }
        )
        return {
          release: () => void observation.release().catch(() => {}),
          ready: observation.ready,
          value: undefined
        }
      }
    })
  }

  /** Resolves only after the payloads are durably committed. */
  @IpcMethod()
  async commitFlockDoc(input: unknown) {
    const { workspaceId, flockDocId, payloads } = NativeFlockCommitSchema.parse(input)
    refuseFileIndexReplica(workspaceId, flockDocId)
    await views.fenced(workspaceId, async (check) => {
      const access = await admit(workspaceId, flockDocId)
      await authorizeShortcutRoom(workspaceId, access, { kind: 'flock', id: flockDocId }, 'write')
      const { client } = await connect()
      check()
      await commitFlockPayloads(client, workspaceId, flockDocId, payloads)
    })
  }

  /** A window's update view of one replica document (Schedule or Preview comment). */
  @IpcMethod()
  async openDoc(input: unknown) {
    const { workspaceId, docId, observationId, since } = NativeDocOpenSchema.parse(input)
    const generation = views.generation(workspaceId)
    const access = await admitDoc(workspaceId, docId)
    await authorizeShortcutRoom(workspaceId, access, { kind: 'loro_doc', id: docId }, 'read')
    const sender = viewOwner()
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      limit: 64,
      start: async () => {
        const { client } = await connect()
        const observation = await observeNativeDoc(
          client,
          workspaceId,
          docId,
          (event) => {
            if (!sender.isDestroyed()) sender.send(NATIVE_DOC_CHANNEL, { observationId, event })
          },
          since
        )
        return {
          release: () => void observation.release().catch(() => {}),
          ready: observation.ready,
          value: undefined
        }
      }
    })
  }

  /** Resolves only after the updates are durably committed. */
  @IpcMethod()
  async commitDoc(input: unknown) {
    const { workspaceId, docId, updates } = NativeDocCommitSchema.parse(input)
    await views.fenced(workspaceId, async (check) => {
      const access = await admitDoc(workspaceId, docId, 'write')
      await authorizeShortcutRoom(workspaceId, access, { kind: 'loro_doc', id: docId }, 'write')
      const { client } = await connect()
      check()
      await commitDocUpdates(client, workspaceId, docId, updates)
    })
  }

  /** Whether this window's legacy replica of a document still needs importing. */
  @IpcMethod()
  async needsLegacyDoc(input: unknown) {
    const { workspaceId, docId, source } = NativeDocLegacyCheckSchema.parse(input)
    return views.fenced(workspaceId, async () => {
      if (await admit(workspaceId)) return false
      const { client } = await connect()
      return !(await isLegacyDocPublished(client, workspaceId, docId, source))
    })
  }

  @IpcMethod()
  async importLegacyDoc(input: unknown) {
    const { workspaceId, docId, source, snapshot, version } = NativeDocLegacySchema.parse(input)
    await admit(workspaceId)
    refuseCloudImport()
    const { client } = await connect()
    return importLegacyDoc(client, workspaceId, docId, source, async () => ({
      snapshot,
      version
    }))
  }

  /** One JSON path of a remote Session document and the head it was read at. */
  @IpcMethod()
  async readDocPath(input: unknown) {
    const { workspaceId, docId, path } = NativeDocReadSchema.parse(input)
    return views.fenced(workspaceId, async () => {
      await admitDoc(workspaceId, docId)
      return (await remoteDoc(workspaceId, docId)).readPathAt(path)
    })
  }

  /** Bounded, field-aligned rows of a remote Session document's history. */
  @IpcMethod()
  async readDocListFields(input: unknown) {
    const { workspaceId, docId, start, end, fields } = NativeDocListFieldsSchema.parse(input)
    return views.fenced(workspaceId, async () => {
      await admitDoc(workspaceId, docId)
      return (await remoteDoc(workspaceId, docId)).readListFields(start, end, fields)
    })
  }

  /** A window's changed-path view of one remote Session document. */
  @IpcMethod()
  async observeDocPaths(input: unknown) {
    const { workspaceId, docId, observationId } = NativeDocObservePathsSchema.parse(input)
    const generation = views.generation(workspaceId)
    await admitDoc(workspaceId, docId)
    const sender = viewOwner()
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      limit: 64,
      start: async () => {
        const observation = (await remoteDoc(workspaceId, docId)).observePaths((event) => {
          if (!sender.isDestroyed()) sender.send(NATIVE_DOC_PATHS_CHANNEL, { observationId, event })
        })
        return { release: () => observation.close(), ready: observation.ready, value: undefined }
      }
    })
  }

  /** Claims the replica's backlog replay: its settled items, or null if another window holds it. */
  @IpcMethod()
  async beginLegacyBacklog(input: unknown) {
    const { workspaceId, source, restart } = NativeLegacyBacklogBeginSchema.parse(input)
    await admit(workspaceId)
    const sender = getIpcContext().event.sender
    const key = claimKey(workspaceId, source)
    const holder = backlogClaims.get(key)
    if (holder && holder !== sender && !holder.isDestroyed()) return null
    backlogClaims.set(key, sender)
    const { client } = await connect()
    if (restart) await resetLegacyBacklogProgress(client, workspaceId, source)
    return [...(await readLegacyBacklogProgress(client, workspaceId, source))]
  }

  @IpcMethod()
  async settleLegacyBacklog(input: unknown) {
    const { workspaceId, source, key, outcome } = NativeLegacyBacklogSettleSchema.parse(input)
    await admit(workspaceId)
    ownBacklogClaim(workspaceId, source)
    const { client } = await connect()
    await settleLegacyBacklogItem(client, workspaceId, source, key, outcome)
  }

  @IpcMethod()
  async endLegacyBacklog(input: unknown) {
    const { workspaceId, source } = NativeLegacyBacklogSchema.parse(input)
    const key = claimKey(workspaceId, source)
    if (backlogClaims.get(key) === getIpcContext().event.sender) backlogClaims.delete(key)
  }

  /** A bounded pull of a Session from its remote: whether it completed, and the engine's version. */
  @IpcMethod()
  async sessionVersion(input: unknown) {
    const { workspaceId, docId } = NativeSessionVersionSchema.parse(input)
    await admitDoc(workspaceId, docId)
    const { client } = await connect()
    const room = { kind: 'loro_doc' as const, id: docId }
    await createDocRoom(client, workspaceId, docId)
    const pulled = await pullNativeRooms(client, workspaceId, [room])
    return {
      pulled,
      version: (await client.inspectDocCausal(workspaceId, room)).version,
      deleted: (await (await workspaceMeta(workspaceId)).readDoc(docId))?.deleted === true
    }
  }

  /**
   * A window's key-state view of one Session's Code Collab file index or signal,
   * read from the engine without a replica. In an encrypted workspace the Session
   * must be readable under the session read rules.
   */
  @IpcMethod()
  async observeFileIndex(input: unknown) {
    const { workspaceId, flockDocId, observationId } = NativeFileIndexObserveSchema.parse(input)
    const sessionDocId = fileIndexSessionDocId(workspaceId, flockDocId)
    if (!sessionDocId) throw new Error('native_meta_scope_denied')
    const generation = views.generation(workspaceId)
    await admitDoc(workspaceId, sessionDocId)
    const sender = viewOwner()
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      limit: 16,
      start: async () => {
        const { client } = await connect()
        const observation = await observeNativeFlockRows(
          client,
          workspaceId,
          flockDocId,
          (event) => {
            if (sender.isDestroyed()) return
            sender.send(NATIVE_FILE_INDEX_CHANNEL, {
              observationId,
              event:
                event.kind === 'invalidated'
                  ? event
                  : {
                      kind: event.kind,
                      entries: event.entries.map((entry) => ({
                        key: entry.key,
                        value: entry.value,
                        deleted: entry.deleted
                      }))
                    }
            })
          }
        )
        return {
          release: () => void observation.release().catch(() => {}),
          ready: observation.ready,
          value: undefined
        }
      }
    })
  }

  /** Whether this window's Today pages are engine replicas (see `ownsTodayPages`). */
  @IpcMethod()
  async ownsTodayPages(input: unknown) {
    const { workspaceId } = NativeMetaOpenSchema.pick({ workspaceId: true }).parse(input)
    return ownsTodayPages(await admit(workspaceId))
  }

  /** A bounded pull of one Prompt Shortcut room; false when it did not complete. */
  @IpcMethod()
  async syncShortcutRoom(input: unknown) {
    const { workspaceId, room } = NativeShortcutSyncSchema.parse(input)
    return views.fenced(workspaceId, async () => {
      const access = await admit(workspaceId, room.kind === 'flock' ? room.id : undefined)
      if (room.kind === 'flock' && !isNativeShortcutFlockDocId(workspaceId, room.id))
        throw new Error('native_meta_scope_denied')
      await authorizeShortcutRoom(workspaceId, access, room, 'read')
      const { client } = await connect()
      if (room.kind === 'loro_doc') await createDocRoom(client, workspaceId, room.id)
      return pullNativeRooms(client, workspaceId, [room])
    })
  }

  /** This member's Prompt Shortcut write-back: a file read, so it works with the switch off. */
  @IpcMethod()
  async readShortcutHandoff(input: unknown) {
    const { workspaceId } = NativeShortcutHandoffReadSchema.parse(input)
    const { dir, userId } = await handoffMember(workspaceId)
    return readNativeShortcutHandoff(dir, workspaceId, userId)
  }

  /** Removes the merged handoff, only if it is still the one that was read. */
  @IpcMethod()
  async ackShortcutHandoff(input: unknown) {
    const { workspaceId, digest } = NativeShortcutHandoffAckSchema.parse(input)
    const { dir, userId } = await handoffMember(workspaceId)
    return removeNativeShortcutHandoff(dir, workspaceId, userId, digest)
  }

  /** Resolves true once the workspace's content remote replicates, false after `timeoutMs`. */
  @IpcMethod()
  async waitForContentRemote(input: unknown) {
    const { workspaceId, timeoutMs } = NativeRemoteWaitSchema.parse(input)
    await admit(workspaceId)
    const { client } = await connect()
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await nativeRemoteReady(client, workspaceId)) return true
      const left = deadline - Date.now()
      if (left <= 0) return false
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, left)))
    }
  }

  /**
   * Applies a renderer's checked JSON patch. A conflict or an unknown outcome
   * is reported as such: an unknown outcome is never a non-write.
   */
  @IpcMethod()
  async applyDocPatch(input: unknown) {
    const { workspaceId, docId, ops, precondition } = NativeDocPatchSchema.parse(input)
    return views.fenced(workspaceId, async (check) => {
      const access = await admitDoc(workspaceId, docId, 'write')
      const userId = access?.accountId ?? (await readLocalPlatformSnapshot())?.userId
      if (!userId) throw new Error('native_meta_scope_denied')
      authorizeSessionPatch(ops, userId)
      const port = await remoteDoc(workspaceId, docId)
      check()
      try {
        return await port.applyPatch(ops, precondition)
      } catch (error) {
        const name = (error as { name?: unknown } | null)?.name
        if (name === 'RemoteWriteConflictError') throw new Error('native_doc_write_conflict')
        if (name === 'RemoteWriteIndeterminateError')
          throw new Error('native_doc_write_indeterminate')
        throw error
      }
    })
  }

  /**
   * Full-text search over readable Sessions of one admitted workspace
   * (specs/conversation-search.md). Re-verifies every hit before replying and
   * discards replies started before access loss. Never logs queries or snippets.
   */
  @IpcMethod()
  async searchConversations(input: unknown) {
    const parsed = NativeConversationSearchQuerySchema.parse(input)
    const { workspaceId } = parsed
    return views.fenced(workspaceId, async (check) => {
      const access = await admit(workspaceId)
      const meta = await workspaceMeta(workspaceId)
      const allowedSessionIds = await listReadableNativeSessionIds(access, meta, workspaceId, {
        excludeRoost: true
      })
      const { client, dataDir } = await connect()
      check()
      const result = await queryConversationSearch(
        client,
        dataDir,
        workspaceId,
        allowedSessionIds,
        {
          query: parsed.query,
          ...(parsed.queryId ? { queryId: parsed.queryId } : {}),
          ...(parsed.order ? { order: parsed.order } : {}),
          ...(parsed.typing !== undefined ? { typing: parsed.typing } : {}),
          ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
          ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
          ...(parsed.snippetsPerSession !== undefined
            ? { snippetsPerSession: parsed.snippetsPerSession }
            : {})
        }
      )
      check()
      if (!access || result.groups.length === 0) return result
      const verifiedIds = await filterReadableNativeSessionIds(
        access,
        meta,
        workspaceId,
        result.groups.map((group) => group.sessionId)
      )
      check()
      return {
        ...result,
        groups: result.groups.filter((group) => verifiedIds.has(group.sessionId))
      }
    })
  }

  @IpcMethod()
  async cancelConversationSearch(input: unknown) {
    const { workspaceId, queryId } = NativeConversationSearchCancelSchema.parse(input)
    await admit(workspaceId)
    const { client } = await connect()
    await cancelConversationSearchQuery(client, workspaceId, queryId)
  }

  @IpcMethod()
  async conversationSearchStatus(input: unknown) {
    const { workspaceId } = NativeConversationSearchStatusSchema.parse(input)
    return views.fenced(workspaceId, async (check) => {
      const access = await admit(workspaceId)
      const meta = await workspaceMeta(workspaceId)
      const allowedSessionIds = await listReadableNativeSessionIds(access, meta, workspaceId, {
        excludeRoost: true
      })
      const { client, dataDir } = await connect()
      check()
      return readConversationSearchStatus(client, dataDir, workspaceId, allowedSessionIds.size)
    })
  }

  @IpcMethod()
  async getConversationSearchEnabled() {
    return { enabled: readConversationSearchEnabled(nativeDataDir()) }
  }

  @IpcMethod()
  async setConversationSearchEnabled(input: unknown) {
    const { enabled: nextEnabled } = NativeConversationSearchSetEnabledSchema.parse(input)
    writeConversationSearchEnabled(nativeDataDir(), nextEnabled)
    if (!nextEnabled) {
      await dropAllWorkspaceConversationSearch()
    }
    return { enabled: nextEnabled }
  }
}

/** One port per document on main's shared connection. */
const remoteDocs = new Map<string, ReturnType<typeof createNativeRemoteHistoryPort>>()
async function remoteDoc(workspaceId: string, docId: string) {
  const { client } = await connect()
  const key = `${workspaceId}\0${docId}`
  let port = remoteDocs.get(key)
  if (!port) remoteDocs.set(key, (port = createNativeRemoteHistoryPort(client, workspaceId, docId)))
  return port
}
