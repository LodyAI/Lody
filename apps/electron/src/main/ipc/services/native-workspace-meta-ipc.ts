import type { WebContents } from 'electron'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import {
  connectNativeRepo,
  importLegacyRoom,
  isLegacyRoomPublished,
  isNativeEncryptedWorkspaceEnabled,
  isNativeRoostRepoClient,
  isNativeWorkspaceMetaEnabled,
  nativeRepoDataDir,
  nativeSupportsRoost,
  readLegacyBacklogProgress,
  resetLegacyBacklogProgress,
  settleLegacyBacklogItem,
  nativeRemoteReady,
  pullNativeRooms
} from '@lody/shared/node/native-repo'
import { RepoRoostNativeClient } from '@lody/shared/node/native-roost-client'
import {
  createNativeRoostSessionHandle,
  loadOrCreateNativeRoostDesktopSeed,
  type NativeRoostSessionHandle
} from '@lody/shared/node/native-roost-session'
import type { PermissionOutcome, SessionId, WorkspaceId } from '@lody/shared'
import type { SessionTurn } from '@lody/shared/session-data'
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
  getSessionRoomId,
  isNativeFileIndexFlockDocId,
  isNativeFlockDocId,
  isNativePreviewCommentDocId,
  isNativeSessionDocId,
  isNativeSharedShortcutRoom,
  isNativeShortcutDocId,
  NATIVE_FILE_INDEX_CHANNEL,
  NATIVE_ROOST_CHANNEL,
  NativeFileIndexObserveSchema,
  NativeRoostAcceptUserTurnSchema,
  NativeRoostCompareTurnOrderSchema,
  NativeRoostLookupUserTurnSchema,
  NativeRoostObserveSchema,
  NativeRoostReadPageSchema,
  NativeRoostReadTurnOutputSchema,
  NativeRoostReadTurnsSchema,
  NativeRoostReplaceTurnSchema,
  NativeRoostRespondPermissionSchema,
  NativeRoostSessionSchema,
  NativeRoostSupportedSchema,
  NativeRoostSyncSchema,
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
import { getIpcServiceDeps } from '../ipc-service-deps'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import {
  isLocalPlatform,
  nativeWorkspaceMetaEnabled,
  readLocalPlatformSnapshot
} from '../../platform'
import { bundledNativeRepoHostLauncher } from '../../services/cli-service'
import { desktopE2eeHasWorkspaceIdentity } from '../../services/e2ee-account-runtime'
import {
  admitNativeEncryptedReader,
  encryptedReaderAccount,
  removeNativeEncryptedWorkspace
} from '../../services/native-encrypted-access'
import { admitNativeCloudReader, cloudReaderAccount } from '../../services/native-cloud-access'
import {
  assertNativeWriteAllowed,
  authorizeNativeSessionAccess,
  authorizeNativeShortcutRoom,
  filterReadableNativeSessionIds,
  listReadableNativeSessionIds,
  type NativeSessionAccess
} from '../../services/native-session-read'
import { createNativeViews } from '../../services/native-views'
import {
  isNativeWorkspaceWiping,
  onNativeAccessLost,
  onNativeSenderWorkspaceClosed
} from '../../services/native-encrypted-workspaces'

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
  nativeWorkspaceMetaEnabled() ||
  isNativeWorkspaceMetaEnabled() ||
  (!isLocalPlatform() && !!workspaceId && uploading.has(workspaceId))

async function canFallbackToPlaintextCloud(workspaceId: string, error: unknown): Promise<boolean> {
  if (!isNativeWorkspaceMetaEnabled() && !nativeWorkspaceMetaEnabled()) return false
  if (isNativeWorkspaceWiping(workspaceId)) return false
  const message = (error as Error | null)?.message
  if (!message) return false
  if (
    message === 'native_access_lost' ||
    message === 'e2ee_member_removed' ||
    message === 'e2ee_device_revoked' ||
    message === 'e2ee_custody_locked' ||
    message === 'e2ee_restart-required' ||
    message.startsWith('e2ee_restart-required:')
  ) {
    return false
  }
  if (message === 'e2ee_missing-binding') return true
  if (message === 'native_meta_scope_denied') {
    const accountId = getIpcServiceDeps().authService.getCachedSessionIdentity().userId
    if (!accountId) return false
    return !(await desktopE2eeHasWorkspaceIdentity(accountId, workspaceId))
  }
  return false
}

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
    if (isNativeWorkspaceWiping(workspaceId)) throw new Error('native_access_lost')
    const senderId = getIpcContext().event.sender.id
    if (encryptedMode(workspaceId)) {
      try {
        return await admitNativeEncryptedReader(senderId, workspaceId, await connect())
      } catch (error) {
        if (!(await canFallbackToPlaintextCloud(workspaceId, error))) throw error
      }
    }
    if (!isNativeWorkspaceMetaEnabled() && !nativeWorkspaceMetaEnabled())
      throw new Error('native_meta_disabled')
    if (isNativeWorkspaceWiping(workspaceId)) throw new Error('native_access_lost')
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
async function admitDoc(
  workspaceId: string,
  docId: string,
  mode: 'read' | 'write',
  check: () => void
) {
  const access = await admit(workspaceId)
  check()
  if (isNativeTodayDocId(docId)) {
    if (!(await ownsTodayPages(access))) throw new Error('native_today_unrouted')
    check()
  }
  if (mode === 'write') {
    assertNativeWriteAllowed(access, {
      allowReadOnlyLocalLedger:
        isNativeShortcutDocId(docId) && !isNativeSharedShortcutRoom({ kind: 'loro_doc', id: docId })
    })
  }
  if (access && (isNativeSessionDocId(docId) || isNativePreviewCommentDocId(docId))) {
    const meta = await workspaceMeta(workspaceId, check)
    check()
    await authorizeNativeSessionAccess(access, meta, workspaceId, docId, mode)
  }
  check()
  return access
}

/** Admission for a Roost session: enforces session read/write rules and verifies Roost backend. */
async function admitRoostSession(
  workspaceId: string,
  sessionId: string,
  mode: 'read' | 'write',
  check: () => void
) {
  const docId = getSessionRoomId(sessionId as SessionId)
  if (!isNativeSessionDocId(docId)) throw new Error('native_meta_scope_denied')
  const access = await admit(workspaceId)
  check()
  if (mode === 'write') assertNativeWriteAllowed(access)
  const meta = await workspaceMeta(workspaceId, check)
  check()
  const row = await meta.readDoc(docId)
  check()
  const backend = (row?.meta as { historyBackend?: unknown } | undefined)?.historyBackend
  if (row && !row.deleted && backend === 'roost') {
    if (access) {
      await authorizeNativeSessionAccess(access, meta, workspaceId, docId, mode)
      check()
    }
    return access
  }
  if (row && !row.deleted && backend === 'loro') {
    if (access) {
      await authorizeNativeSessionAccess(access, meta, workspaceId, docId, mode)
      check()
    }
    throw new Error('native_roost_session_mismatch')
  }
  const localFresh = await meta.readDocFresh(docId)
  check()
  const localBackend = (localFresh?.meta as { historyBackend?: unknown } | undefined)
    ?.historyBackend
  if (localFresh && !localFresh.deleted && localBackend === 'roost') {
    if (access) {
      await authorizeNativeSessionAccess(access, meta, workspaceId, docId, mode, localFresh)
      check()
    }
    return access
  }
  if (localFresh && !localFresh.deleted && localBackend === 'loro') {
    if (access) {
      await authorizeNativeSessionAccess(access, meta, workspaceId, docId, mode, localFresh)
      check()
    }
    throw new Error('native_roost_session_mismatch')
  }
  if (!access) {
    throw new Error('native_roost_session_mismatch')
  }
  if (access.kind !== 'cloud' && access.upgradeRequired) {
    throw new Error('e2ee_upgrade_required')
  }
  const { client } = await connect()
  check()
  const metaPulled = await pullNativeRooms(client, workspaceId, [{ kind: 'meta', id: 'meta' }])
  check()
  if (!metaPulled) throw new Error('native_roost_meta_unpulled')
  const fresh = await meta.readDocFresh(docId)
  check()
  if (!fresh || fresh.deleted) throw new Error('native_roost_session_mismatch')
  await authorizeNativeSessionAccess(access, meta, workspaceId, docId, mode, fresh)
  check()
  if ((fresh.meta as { historyBackend?: unknown } | undefined)?.historyBackend === 'roost') {
    return access
  }
  throw new Error('native_roost_session_mismatch')
}

function translateRoostIpcError(error: unknown): never {
  if (error instanceof Error) {
    if (error.name === 'StoreError') {
      const code = (error as Error & { code?: unknown }).code
      if (code === 'conflict') throw new Error(`native_roost_conflict: ${error.message}`)
      if (code === 'invalid') throw new Error(`native_roost_invalid: ${error.message}`)
      if (code === 'unauthorized') throw new Error(`native_roost_unauthorized: ${error.message}`)
      if (code === 'sealed') throw new Error(`native_roost_sealed: ${error.message}`)
      if (code === 'closed') throw new Error(`native_roost_closed: ${error.message}`)
    }
    if (error.name === 'RoostCloudHistoryTransportError') {
      throw new Error(`native_roost_transport_unavailable: ${error.message}`)
    }
  }
  throw error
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
  mode: 'read' | 'write',
  check: () => void
) {
  if (
    room.kind === 'flock'
      ? !isNativeShortcutFlockDocId(workspaceId, room.id)
      : !isNativeShortcutDocId(room.id)
  )
    return
  const userId = access?.accountId ?? (await readLocalPlatformSnapshot())?.userId
  check()
  authorizeNativeShortcutRoom(access, userId, workspaceId, room, mode)
  const { client } = await connect()
  check()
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

function sendEvent(sender: WebContents, channel: string, payload: unknown): void {
  if (sender.isDestroyed()) return
  try {
    sender.send(channel, payload)
  } catch {}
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
const metas = new Map<string, NativeWorkspaceMeta>()
async function workspaceMeta(workspaceId: string, check: () => void): Promise<NativeWorkspaceMeta> {
  check()
  let meta = metas.get(workspaceId)
  if (!meta) {
    const { client } = await connect()
    check()
    meta = metas.get(workspaceId)
    if (!meta) {
      check()
      meta = createNativeWorkspaceMeta(client, workspaceId, (reason) => new NotCommitted(reason))
      metas.set(workspaceId, meta)
    }
  }
  return meta
}

/** One live window at a time replays a replica's legacy backlog (no turn appended twice). */
const backlogClaims = new Map<string, WebContents>()
const claimKey = (workspaceId: string, source: string) => `${workspaceId}\0${source}`
function ownBacklogClaim(workspaceId: string, source: string) {
  const holder = backlogClaims.get(claimKey(workspaceId, source))
  if (!holder || holder.isDestroyed() || holder !== getIpcContext().event.sender)
    throw new Error('native_backlog_not_claimed')
}
function releaseBacklogClaimsForSender(sender: WebContents, workspaceId?: string) {
  const prefix = workspaceId ? `${workspaceId}\0` : undefined
  for (const [key, holder] of [...backlogClaims]) {
    if (holder !== sender) continue
    if (prefix && !key.startsWith(prefix)) continue
    backlogClaims.delete(key)
  }
}
function releaseBacklogClaimsForWorkspace(workspaceId: string) {
  const prefix = `${workspaceId}\0`
  for (const key of [...backlogClaims.keys()]) {
    if (key.startsWith(prefix)) backlogClaims.delete(key)
  }
}

function closeRoostWorkspace(workspaceId: string) {
  for (const [key, entry] of [...roostSessions]) {
    if (key.startsWith(`${workspaceId}\0`)) {
      roostSessions.delete(key)
      try {
        entry.handle.close()
      } catch {}
    }
  }
  for (const [key, clientPromise] of [...roostClients]) {
    if (key.startsWith(`${workspaceId}\0`)) {
      roostClients.delete(key)
      void clientPromise.then((adapter) => adapter.closeAsync()).catch(() => {})
    }
  }
  const activeScopes = new Set<string>()
  for (const key of roostClients.keys()) {
    activeScopes.add(key.slice(key.indexOf('\0') + 1))
  }
  for (const key of [...roostSeeds.keys()]) {
    const scope = key.slice(key.indexOf('\0') + 1)
    if (!activeScopes.has(scope)) roostSeeds.delete(key)
  }
}

/** Window-owned views and the access fence. */
const views = createNativeViews<WebContents>()
onNativeAccessLost((workspaceId) => {
  views.loseAccess(workspaceId)
  releaseBacklogClaimsForWorkspace(workspaceId)
  const existingMeta = metas.get(workspaceId)
  metas.delete(workspaceId)
  void Promise.resolve(existingMeta?.close()).catch(() => {})
  for (const key of remoteDocs.keys())
    if (key.startsWith(`${workspaceId}\0`)) remoteDocs.delete(key)
  closeRoostWorkspace(workspaceId)
})
const senderStates = new WeakMap<
  WebContents,
  { epoch: number; workspaceEpochs: Map<string, number> }
>()
const sendersById = new Map<number, WebContents>()

onNativeSenderWorkspaceClosed((senderId, workspaceId) => {
  const sender = sendersById.get(senderId)
  if (!sender) return
  const state = senderStates.get(sender)
  if (state) {
    state.workspaceEpochs.set(workspaceId, (state.workspaceEpochs.get(workspaceId) ?? 0) + 1)
  }
  releaseBacklogClaimsForSender(sender, workspaceId)
  views.dropWorkspace(sender, workspaceId)
})

/** The sending window; its views are released when its document goes away. */
function viewOwner(workspaceId: string) {
  const sender = getIpcContext().event.sender
  if (sender.isDestroyed()) throw new Error('native_meta_view_closed')
  const senderId = sender.id
  let state = senderStates.get(sender)
  if (!state) {
    const created = { epoch: 0, workspaceEpochs: new Map<string, number>() }
    state = created
    senderStates.set(sender, created)
    sender.once('destroyed', () => {
      created.epoch += 1
      if (sendersById.get(senderId) === sender) sendersById.delete(senderId)
      releaseBacklogClaimsForSender(sender)
      views.drop(sender)
    })
    sender.on('render-process-gone', () => {
      created.epoch += 1
      releaseBacklogClaimsForSender(sender)
      views.drop(sender)
    })
    sender.on('did-start-navigation', (details, _url, inPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? inPlace)) {
        created.epoch += 1
        releaseBacklogClaimsForSender(sender)
        views.drop(sender)
      }
    })
  }
  sendersById.set(senderId, sender)
  const capturedEpoch = state.epoch
  const capturedWorkspaceEpoch = state.workspaceEpochs.get(workspaceId) ?? 0
  return {
    sender,
    isAlive: () =>
      !sender.isDestroyed() &&
      state.epoch === capturedEpoch &&
      (state.workspaceEpochs.get(workspaceId) ?? 0) === capturedWorkspaceEpoch
  }
}

function makeViewCheck(workspaceId: string, generation: number, isAlive: () => boolean) {
  return () => {
    views.check(workspaceId, generation)
    if (!isAlive()) throw new Error('native_access_lost')
  }
}

/** Finite domain IPC: approved views and Meta commands only. */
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
      return admit(workspaceId)
        .catch(async (error: unknown) => {
          const authService = getIpcServiceDeps().authService
          if (
            (error as Error | null)?.message === 'e2ee_account_unavailable' &&
            !authService.getCachedSessionIdentity().userId &&
            typeof authService.getSession === 'function'
          ) {
            await authService.getSession().catch(() => null)
            if (authService.getCachedSessionIdentity().userId) {
              return await admit(workspaceId)
            }
          }
          throw error
        })
        .then(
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
    const { sender, isAlive } = viewOwner(workspaceId)
    const generation = views.generation(workspaceId)
    const check = makeViewCheck(workspaceId, generation, isAlive)
    await admit(workspaceId)
    check()
    void connect()
      .then(({ client, dataDir }) => {
        if (views.generation(workspaceId) !== generation || !isAlive()) return
        return ensureConversationSearchIndex(client, dataDir, workspaceId)
      })
      .catch(() => {})
    return views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      bucket: 'meta',
      limit: 16,
      isOwnerAlive: isAlive,
      start: async () => {
        const meta = await workspaceMeta(workspaceId, check)
        check()
        const opened = await meta.open((update) => {
          sendEvent(sender, NATIVE_META_CHANNEL, { observationId, update })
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
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId)
        check()
        assertNativeWriteAllowed(access)
        const meta = await workspaceMeta(workspaceId, check)
        check()
        try {
          return await meta.commit(command as NativeMetaCommand)
        } catch (error) {
          if (error instanceof NotCommitted)
            return { outcome: 'not-committed' as const, reason: error.message }
          throw error
        }
      },
      isAlive
    )
  }

  /** Whether this window's legacy Meta and Flock replicas still need importing. */
  @IpcMethod()
  async needsLegacy(input: unknown) {
    const { workspaceId, source } = NativeMetaLegacyCheckSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        if (await admit(workspaceId)) return false
        check()
        const { client } = await connect()
        check()
        return !(await isLegacyRoomPublished(
          client,
          workspaceId,
          { kind: 'meta', id: 'meta' },
          source
        ))
      },
      isAlive
    )
  }

  @IpcMethod()
  async importLegacy(input: unknown) {
    const { workspaceId, flockDocId, source, bundle } = NativeMetaImportSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admit(workspaceId, flockDocId)
        refuseCloudImport()
        check()
        const { client } = await connect()
        check()
        const room =
          flockDocId === undefined
            ? { kind: 'meta' as const, id: 'meta' }
            : { kind: 'flock' as const, id: flockDocId }
        return importLegacyRoom(client, workspaceId, room, source, async () => bundle)
      },
      isAlive
    )
  }

  /** A window's register view of one owned named Flock document. */
  @IpcMethod()
  async openFlockDoc(input: unknown) {
    const { workspaceId, flockDocId, observationId } = NativeFlockOpenSchema.parse(input)
    refuseFileIndexReplica(workspaceId, flockDocId)
    const { sender, isAlive } = viewOwner(workspaceId)
    const generation = views.generation(workspaceId)
    const check = makeViewCheck(workspaceId, generation, isAlive)
    const access = await admit(workspaceId, flockDocId)
    check()
    await authorizeShortcutRoom(
      workspaceId,
      access,
      { kind: 'flock', id: flockDocId },
      'read',
      check
    )
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      bucket: 'flock',
      limit: 16,
      isOwnerAlive: isAlive,
      start: async () => {
        check()
        const { client } = await connect()
        check()
        const observation = await observeNativeFlockDoc(
          client,
          workspaceId,
          flockDocId,
          (event) => {
            sendEvent(sender, NATIVE_FLOCK_CHANNEL, {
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
    const { isAlive } = viewOwner(workspaceId)
    await views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId, flockDocId)
        check()
        const room = { kind: 'flock' as const, id: flockDocId }
        if (isNativeShortcutFlockDocId(workspaceId, flockDocId)) {
          await authorizeShortcutRoom(workspaceId, access, room, 'write', check)
        } else {
          assertNativeWriteAllowed(access)
        }
        const { client } = await connect()
        check()
        await commitFlockPayloads(client, workspaceId, flockDocId, payloads)
      },
      isAlive
    )
  }

  /** A window's update view of one replica document (Schedule or Preview comment). */
  @IpcMethod()
  async openDoc(input: unknown) {
    const { workspaceId, docId, observationId, since } = NativeDocOpenSchema.parse(input)
    const { sender, isAlive } = viewOwner(workspaceId)
    const generation = views.generation(workspaceId)
    const check = makeViewCheck(workspaceId, generation, isAlive)
    const access = await admitDoc(workspaceId, docId, 'read', check)
    await authorizeShortcutRoom(workspaceId, access, { kind: 'loro_doc', id: docId }, 'read', check)
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      bucket: 'doc',
      limit: 64,
      isOwnerAlive: isAlive,
      start: async () => {
        check()
        const { client } = await connect()
        check()
        const observation = await observeNativeDoc(
          client,
          workspaceId,
          docId,
          (event) => {
            sendEvent(sender, NATIVE_DOC_CHANNEL, { observationId, event })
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
    const { isAlive } = viewOwner(workspaceId)
    await views.fenced(
      workspaceId,
      async (check) => {
        const access = await admitDoc(workspaceId, docId, 'write', check)
        await authorizeShortcutRoom(
          workspaceId,
          access,
          { kind: 'loro_doc', id: docId },
          'write',
          check
        )
        const { client } = await connect()
        check()
        await commitDocUpdates(client, workspaceId, docId, updates)
      },
      isAlive
    )
  }

  /** Whether this window's legacy replica of a document still needs importing. */
  @IpcMethod()
  async needsLegacyDoc(input: unknown) {
    const { workspaceId, docId, source } = NativeDocLegacyCheckSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        if (await admit(workspaceId)) return false
        check()
        const { client } = await connect()
        check()
        return !(await isLegacyDocPublished(client, workspaceId, docId, source))
      },
      isAlive
    )
  }

  @IpcMethod()
  async importLegacyDoc(input: unknown) {
    const { workspaceId, docId, source, snapshot, version } = NativeDocLegacySchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admit(workspaceId)
        refuseCloudImport()
        check()
        const { client } = await connect()
        check()
        return importLegacyDoc(client, workspaceId, docId, source, async () => ({
          snapshot,
          version
        }))
      },
      isAlive
    )
  }

  /** One JSON path of a remote Session document and the head it was read at. */
  @IpcMethod()
  async readDocPath(input: unknown) {
    const { workspaceId, docId, path } = NativeDocReadSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admitDoc(workspaceId, docId, 'read', check)
        return (await remoteDoc(workspaceId, docId, check)).readPathAt(path)
      },
      isAlive
    )
  }

  /** Bounded, field-aligned rows of a remote Session document's history. */
  @IpcMethod()
  async readDocListFields(input: unknown) {
    const { workspaceId, docId, start, end, fields } = NativeDocListFieldsSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admitDoc(workspaceId, docId, 'read', check)
        return (await remoteDoc(workspaceId, docId, check)).readListFields(start, end, fields)
      },
      isAlive
    )
  }

  /** A window's changed-path view of one remote Session document. */
  @IpcMethod()
  async observeDocPaths(input: unknown) {
    const { workspaceId, docId, observationId } = NativeDocObservePathsSchema.parse(input)
    const { sender, isAlive } = viewOwner(workspaceId)
    const generation = views.generation(workspaceId)
    const check = makeViewCheck(workspaceId, generation, isAlive)
    await admitDoc(workspaceId, docId, 'read', check)
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      bucket: 'doc-paths',
      limit: 64,
      isOwnerAlive: isAlive,
      start: async () => {
        const doc = await remoteDoc(workspaceId, docId, check)
        check()
        const observation = doc.observePaths((event) => {
          sendEvent(sender, NATIVE_DOC_PATHS_CHANNEL, { observationId, event })
        })
        return { release: () => observation.close(), ready: observation.ready, value: undefined }
      }
    })
  }

  /** Claims the replica's backlog replay: its settled items, or null if another window holds it. */
  @IpcMethod()
  async beginLegacyBacklog(input: unknown) {
    const { workspaceId, source, restart } = NativeLegacyBacklogBeginSchema.parse(input)
    const { sender, isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admit(workspaceId)
        check()
        const key = claimKey(workspaceId, source)
        const holder = backlogClaims.get(key)
        if (holder && holder !== sender && !holder.isDestroyed()) return null
        backlogClaims.set(key, sender)
        try {
          const { client } = await connect()
          check()
          if (restart) await resetLegacyBacklogProgress(client, workspaceId, source)
          check()
          return [...(await readLegacyBacklogProgress(client, workspaceId, source))]
        } catch (error) {
          if (backlogClaims.get(key) === sender) backlogClaims.delete(key)
          throw error
        }
      },
      isAlive
    )
  }

  @IpcMethod()
  async settleLegacyBacklog(input: unknown) {
    const { workspaceId, source, key, outcome } = NativeLegacyBacklogSettleSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    await views.fenced(
      workspaceId,
      async (check) => {
        await admit(workspaceId)
        check()
        ownBacklogClaim(workspaceId, source)
        const { client } = await connect()
        check()
        await settleLegacyBacklogItem(client, workspaceId, source, key, outcome)
      },
      isAlive
    )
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
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId)
        const { client } = await connect()
        check()
        const meta = await workspaceMeta(workspaceId, check)
        const metaRoom = { kind: 'meta' as const, id: 'meta' }
        let metaPulled = false
        if (access) {
          try {
            await authorizeNativeSessionAccess(access, meta, workspaceId, docId, 'read')
          } catch (error) {
            if ((error as Error | null)?.message !== 'native_doc_read_denied') throw error
            metaPulled = await pullNativeRooms(client, workspaceId, [metaRoom])
            check()
            if (!metaPulled) return { pulled: false, version: {}, deleted: false }
            const fresh = await meta.readDocFresh(docId)
            check()
            if (fresh?.deleted) return { pulled: true, version: {}, deleted: true }
            if (!fresh) throw error
            await authorizeNativeSessionAccess(access, meta, workspaceId, docId, 'read', fresh)
          }
        }
        check()
        const room = { kind: 'loro_doc' as const, id: docId }
        await createDocRoom(client, workspaceId, docId)
        check()
        const pulled = await pullNativeRooms(client, workspaceId, [room])
        check()
        if (pulled && (await meta.readDocFresh(docId))?.deleted === true) {
          check()
          if (!metaPulled) {
            metaPulled = await pullNativeRooms(client, workspaceId, [metaRoom])
            check()
          }
          if (!metaPulled) return { pulled: false, version: {}, deleted: false }
          if ((await meta.readDocFresh(docId))?.deleted === true) {
            check()
            return { pulled: true, version: {}, deleted: true }
          }
          check()
        }
        let version: Record<string, number>
        try {
          version = (await client.inspectDocCausal(workspaceId, room)).version
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== 'room_not_found') throw error
          check()
          if (!pulled) return { pulled: false, version: {}, deleted: false }
          if (!metaPulled) {
            metaPulled = await pullNativeRooms(client, workspaceId, [metaRoom])
            check()
          }
          if (!metaPulled) return { pulled: false, version: {}, deleted: false }
          if ((await meta.readDocFresh(docId))?.deleted === true) {
            check()
            return { pulled: true, version: {}, deleted: true }
          }
          check()
          return { pulled: false, version: {}, deleted: false }
        }
        check()
        return { pulled, version, deleted: false }
      },
      isAlive
    )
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
    const { sender, isAlive } = viewOwner(workspaceId)
    const generation = views.generation(workspaceId)
    const check = makeViewCheck(workspaceId, generation, isAlive)
    await admitDoc(workspaceId, sessionDocId, 'read', check)
    await views.establish({
      owner: sender,
      workspaceId,
      generation,
      observationId,
      bucket: 'file-index',
      limit: 16,
      isOwnerAlive: isAlive,
      start: async () => {
        check()
        const { client } = await connect()
        check()
        const observation = await observeNativeFlockRows(
          client,
          workspaceId,
          flockDocId,
          (event) => {
            sendEvent(sender, NATIVE_FILE_INDEX_CHANNEL, {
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
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId)
        check()
        return ownsTodayPages(access)
      },
      isAlive
    )
  }

  /** A bounded pull of one Prompt Shortcut room; false when it did not complete. */
  @IpcMethod()
  async syncShortcutRoom(input: unknown) {
    const { workspaceId, room } = NativeShortcutSyncSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId, room.kind === 'flock' ? room.id : undefined)
        check()
        if (room.kind === 'flock' && !isNativeShortcutFlockDocId(workspaceId, room.id))
          throw new Error('native_meta_scope_denied')
        await authorizeShortcutRoom(workspaceId, access, room, 'read', check)
        const { client } = await connect()
        check()
        if (room.kind === 'loro_doc') {
          await createDocRoom(client, workspaceId, room.id)
          check()
        }
        return pullNativeRooms(client, workspaceId, [room])
      },
      isAlive
    )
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
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admit(workspaceId)
        const { client } = await connect()
        check()
        const deadline = Date.now() + timeoutMs
        for (;;) {
          check()
          if (await nativeRemoteReady(client, workspaceId)) {
            check()
            return true
          }
          const left = deadline - Date.now()
          if (left <= 0) return false
          await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, left)))
        }
      },
      isAlive
    )
  }

  /**
   * Applies a renderer's checked JSON patch. A conflict or an unknown outcome
   * is reported as such: an unknown outcome is never a non-write.
   */
  @IpcMethod()
  async applyDocPatch(input: unknown) {
    const { workspaceId, docId, ops, precondition } = NativeDocPatchSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admitDoc(workspaceId, docId, 'write', check)
        const userId = access?.accountId ?? (await readLocalPlatformSnapshot())?.userId
        if (!userId) throw new Error('native_meta_scope_denied')
        authorizeSessionPatch(ops, userId)
        const port = await remoteDoc(workspaceId, docId, check)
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
      },
      isAlive
    )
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
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId)
        const meta = await workspaceMeta(workspaceId, check)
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
      },
      isAlive
    )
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
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        const access = await admit(workspaceId)
        const meta = await workspaceMeta(workspaceId, check)
        const allowedSessionIds = await listReadableNativeSessionIds(access, meta, workspaceId, {
          excludeRoost: true
        })
        const { client, dataDir } = await connect()
        check()
        return readConversationSearchStatus(client, dataDir, workspaceId, allowedSessionIds.size)
      },
      isAlive
    )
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

  /** Whether the connected native engine host serves Roost streams (`roost_v04` + `roost_sync`). */
  @IpcMethod()
  async roostSupported(input: unknown) {
    const { workspaceId } = NativeRoostSupportedSchema.parse(input)
    const { isAlive } = viewOwner(workspaceId)
    return views.fenced(
      workspaceId,
      async (check) => {
        await admit(workspaceId)
        check()
        const { client } = await connect()
        check()
        return await nativeSupportsRoost(client)
      },
      isAlive
    )
  }

  /** Live change observation of one admitted Roost session directly from the native engine. */
  @IpcMethod()
  async roostObserve(input: unknown) {
    const { workspaceId, sessionId, observationId } = NativeRoostObserveSchema.parse(input)
    const { sender, isAlive } = viewOwner(workspaceId)
    const generation = views.generation(workspaceId)
    const check = makeViewCheck(workspaceId, generation, isAlive)
    const access = await admitRoostSession(workspaceId, sessionId, 'read', check)
    const accountScope = access?.accountId
    try {
      await views.establish({
        owner: sender,
        workspaceId,
        generation,
        observationId,
        bucket: 'roost',
        limit: 64,
        isOwnerAlive: isAlive,
        start: async () => {
          check()
          const entry = await acquireRoostSession(workspaceId, sessionId, accountScope, check)
          try {
            check()
            const observation = entry.handle.observe((change) => {
              sendEvent(sender, NATIVE_ROOST_CHANNEL, { observationId, change })
            })
            return {
              release: (reason) => {
                observation.close()
                if (entry.inFlight === 0 && roostSessions.size > MAX_CACHED_ROOST_SESSIONS) {
                  evictIdleRoostSessions(MAX_CACHED_ROOST_SESSIONS)
                }
                if (reason === 'invalidated') {
                  sendEvent(sender, NATIVE_ROOST_CHANNEL, { observationId, invalidated: true })
                }
              },
              ready: observation.ready,
              value: undefined
            }
          } finally {
            releaseRoostSession(entry)
          }
        }
      })
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'StoreError' || error.message === 'native_roost_closed')
      ) {
        check()
      }
      translateRoostIpcError(error)
    }
  }

  @IpcMethod()
  async roostReadPage(input: unknown) {
    const { workspaceId, sessionId, direction, cursor, limit } =
      NativeRoostReadPageSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) =>
      session.readPage({ direction, ...(cursor ? { cursor } : {}), limit })
    )
  }

  @IpcMethod()
  async roostReadTurns(input: unknown) {
    const { workspaceId, sessionId, turnIds } = NativeRoostReadTurnsSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) => session.readTurns(turnIds))
  }

  @IpcMethod()
  async roostReadSnapshot(input: unknown) {
    const { workspaceId, sessionId } = NativeRoostSessionSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) => session.readSnapshot())
  }

  @IpcMethod()
  async roostReadMetadata(input: unknown) {
    const { workspaceId, sessionId } = NativeRoostSessionSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) => session.readMetadata())
  }

  @IpcMethod()
  async roostCount(input: unknown) {
    const { workspaceId, sessionId } = NativeRoostSessionSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) => session.count())
  }

  @IpcMethod()
  async roostCompareTurnOrder(input: unknown) {
    const { workspaceId, sessionId, leftTurnId, rightTurnId } =
      NativeRoostCompareTurnOrderSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) =>
      session.compareTurnOrder(leftTurnId, rightTurnId)
    )
  }

  @IpcMethod()
  async roostReadTurnOutput(input: unknown) {
    const { workspaceId, sessionId, userTurnId } = NativeRoostReadTurnOutputSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) =>
      session.readTurnOutput(userTurnId)
    )
  }

  @IpcMethod()
  async roostAcceptUserTurn(input: unknown) {
    const { workspaceId, sessionId, entry } = NativeRoostAcceptUserTurnSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'write', async (session, access, check) => {
      const userId = access?.accountId ?? (await readLocalPlatformSnapshot())?.userId
      if (!userId) throw new Error('native_meta_scope_denied')
      check()
      return await session.acceptUserTurn(entry as SessionTurn, { expectedUserId: userId })
    })
  }

  @IpcMethod()
  async roostLookupUserTurn(input: unknown) {
    const { workspaceId, sessionId, entry } = NativeRoostLookupUserTurnSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) =>
      session.lookupUserTurn(entry as SessionTurn)
    )
  }

  @IpcMethod()
  async roostReplaceTurn(input: unknown) {
    const { workspaceId, sessionId, turnId, turn } = NativeRoostReplaceTurnSchema.parse(input)
    await withRoostSession(workspaceId, sessionId, 'write', (session) =>
      session.replaceTurn(turnId, turn as SessionTurn)
    )
  }

  @IpcMethod()
  async roostRespondPermission(input: unknown) {
    const { workspaceId, sessionId, requestId, outcome, turnId } =
      NativeRoostRespondPermissionSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'write', (session) =>
      session.respondPermission(
        requestId,
        outcome as PermissionOutcome,
        turnId ? { turnId } : undefined
      )
    )
  }

  @IpcMethod()
  async roostSync(input: unknown) {
    const { workspaceId, sessionId, pullOnly, timeoutMs } = NativeRoostSyncSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) =>
      session.sync({
        ...(pullOnly !== undefined ? { pullOnly } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      })
    )
  }

  @IpcMethod()
  async roostSyncState(input: unknown) {
    const { workspaceId, sessionId } = NativeRoostSessionSchema.parse(input)
    return withRoostSession(workspaceId, sessionId, 'read', (session) => session.getSyncState())
  }
}

/** One port per document on main's shared connection. */
const remoteDocs = new Map<string, ReturnType<typeof createNativeRemoteHistoryPort>>()
async function remoteDoc(workspaceId: string, docId: string, check: () => void) {
  check()
  const { client } = await connect()
  check()
  const key = `${workspaceId}\0${docId}`
  let port = remoteDocs.get(key)
  if (!port) {
    check()
    port = createNativeRemoteHistoryPort(client, workspaceId, docId)
    remoteDocs.set(key, port)
  }
  return port
}

const roostSeeds = new Map<string, Promise<Uint8Array>>()
function desktopRoostSeed(dataDir: string, accountScope?: string): Promise<Uint8Array> {
  const key = `${dataDir}\0${accountScope ?? ''}`
  let seed = roostSeeds.get(key)
  if (!seed) {
    seed = loadOrCreateNativeRoostDesktopSeed(dataDir, accountScope)
    roostSeeds.set(key, seed)
    seed.catch(() => {
      if (roostSeeds.get(key) === seed) roostSeeds.delete(key)
    })
  }
  return seed
}

const roostClients = new Map<string, Promise<RepoRoostNativeClient>>()
function roostClient(
  workspaceId: string,
  accountScope: string | undefined,
  check: () => void
): Promise<RepoRoostNativeClient> {
  check()
  const clientKey = `${workspaceId}\0${accountScope ?? ''}`
  let pending = roostClients.get(clientKey)
  if (!pending) {
    const generation = views.generation(workspaceId)
    const workspaceCheck = () => views.check(workspaceId, generation)
    let created!: Promise<RepoRoostNativeClient>
    created = (async () => {
      const { client, dataDir } = await connect()
      workspaceCheck()
      if (!isNativeRoostRepoClient(client) || !(await nativeSupportsRoost(client))) {
        throw new Error('native_roost_unsupported')
      }
      const seed = await desktopRoostSeed(dataDir, accountScope)
      workspaceCheck()
      const adapter = new RepoRoostNativeClient(client, workspaceId, seed)
      try {
        workspaceCheck()
        if (roostClients.get(clientKey) !== created) {
          throw new Error('native_roost_closed')
        }
      } catch (error) {
        if (roostClients.get(clientKey) === created) roostClients.delete(clientKey)
        await adapter.closeAsync().catch(() => {})
        throw error
      }
      return adapter
    })()
    roostClients.set(clientKey, created)
    created.catch(() => {
      if (roostClients.get(clientKey) === created) roostClients.delete(clientKey)
    })
    pending = created
  }
  return pending
}

/** Bounded LRU cache of native Roost session handles per (workspaceId, accountScope, sessionId). */
const MAX_CACHED_ROOST_SESSIONS = 128
type CachedRoostSession = {
  readonly clientPromise: Promise<RepoRoostNativeClient>
  readonly handle: NativeRoostSessionHandle
  inFlight: number
}
const roostSessions = new Map<string, CachedRoostSession>()
function evictIdleRoostSessions(maxSize: number) {
  if (roostSessions.size <= maxSize) return
  for (const [entryKey, entry] of [...roostSessions]) {
    if (roostSessions.size <= maxSize) break
    if (entry.inFlight > 0 || entry.handle.activeObserverCount() > 0) continue
    roostSessions.delete(entryKey)
    try {
      entry.handle.close()
    } catch {}
  }
}
function releaseRoostSession(entry: CachedRoostSession) {
  entry.inFlight -= 1
  if (entry.inFlight === 0 && roostSessions.size > MAX_CACHED_ROOST_SESSIONS) {
    evictIdleRoostSessions(MAX_CACHED_ROOST_SESSIONS)
  }
}
async function acquireRoostSession(
  workspaceId: string,
  sessionId: string,
  accountScope: string | undefined,
  check: () => void
): Promise<CachedRoostSession> {
  check()
  const clientKey = `${workspaceId}\0${accountScope ?? ''}`
  const key = `${workspaceId}\0${accountScope ?? ''}\0${sessionId}`
  const clientPromise = roostClient(workspaceId, accountScope, check)
  const adapter = await clientPromise
  check()
  if (roostClients.get(clientKey) !== clientPromise || adapter.isClosed()) {
    if (roostClients.get(clientKey) === clientPromise) roostClients.delete(clientKey)
    for (const [entryKey, entry] of [...roostSessions]) {
      if (entryKey.startsWith(`${clientKey}\0`) && entry.clientPromise === clientPromise) {
        roostSessions.delete(entryKey)
        try {
          entry.handle.close()
        } catch {}
      }
    }
    throw new Error('native_roost_closed')
  }
  const existing = roostSessions.get(key)
  if (existing && existing.clientPromise === clientPromise) {
    roostSessions.delete(key)
    roostSessions.set(key, existing)
    existing.inFlight += 1
    return existing
  }
  if (existing) {
    roostSessions.delete(key)
    try {
      existing.handle.close()
    } catch {}
  }
  evictIdleRoostSessions(MAX_CACHED_ROOST_SESSIONS - 1)
  const handle = createNativeRoostSessionHandle(
    adapter,
    workspaceId as WorkspaceId,
    sessionId as SessionId
  )
  const entry: CachedRoostSession = { clientPromise, handle, inFlight: 1 }
  roostSessions.set(key, entry)
  return entry
}
function withRoostSession<T>(
  workspaceId: string,
  sessionId: string,
  mode: 'read' | 'write',
  work: (
    session: NativeRoostSessionHandle,
    access: NativeSessionAccess | undefined,
    check: () => void
  ) => Promise<T>
): Promise<T> {
  const { isAlive } = viewOwner(workspaceId)
  return views.fenced(
    workspaceId,
    async (check) => {
      const access = await admitRoostSession(workspaceId, sessionId, mode, check)
      check()
      const entry = await acquireRoostSession(workspaceId, sessionId, access?.accountId, check)
      try {
        check()
        return await work(entry.handle, access, check)
      } catch (error) {
        check()
        translateRoostIpcError(error)
      } finally {
        releaseRoostSession(entry)
      }
    },
    isAlive
  )
}
