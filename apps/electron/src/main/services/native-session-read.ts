import type { E2eeMachineSharingView } from '@lody/platform'
import {
  getSessionRoomId,
  MACHINE_DOC_PREFIX,
  SESSION_DOC_PREFIX,
  type MachineId,
  type SessionId
} from '@lody/shared'
import {
  isNativePreviewCommentDocId,
  isNativeSessionDocId,
  isNativeSharedShortcutRoom,
  shortcutLedgerUserId
} from '@lody/shared/native-workspace-meta-ipc'
import { getSessionIdFromPreviewCommentRoomId } from '@lody/shared/preview-comment-types'
import type { NativeWorkspaceMeta } from '@lody/shared/node/native-workspace-meta'
import {
  getLocalProjectVisibilityKey,
  isSessionEditableToUser,
  isUsableSharedMachineView,
  resolveSessionVisibilityState,
  sessionReadGrantsFromSharing,
  type SessionMachineRecord,
  type SessionReadGrants
} from '@lody/shared/session-visibility'

/** An admitted encrypted reader: the signed-in account and its verified ledger facts. */
export interface NativeEncryptedAccess {
  readonly kind?: 'encrypted'
  readonly accountId: string
  /** This device's membership in the verified ledger; machine ownership is matched on it. */
  readonly membershipId: string | null
  /** The verified ledger lets this device write content (an active non-Guest member). */
  readonly mayWrite: boolean
  readMachineSharing(machineId: string): Promise<E2eeMachineSharingView>
}

/** Visibility snapshot for a plaintext cloud workspace, sourced from Convex in main. */
export interface NativeCloudVisibility {
  readonly visibleMachineIds: ReadonlySet<MachineId>
  readonly ownedMachineIds: ReadonlySet<MachineId>
  readonly visibleProjectKeys: ReadonlySet<string>
  readonly readSharedSessions: ReadonlyMap<string, SessionReadGrants>
}

/** An admitted plaintext cloud reader: the signed-in account and its Convex visibility. */
export interface NativeCloudAccess {
  readonly kind: 'cloud'
  readonly accountId: string
  readonly mayWrite: boolean
  readWorkspaceVisibility(): Promise<NativeCloudVisibility>
}

export type NativeSessionAccess = NativeEncryptedAccess | NativeCloudAccess

/**
 * A renderer reads a Session only under the session read rules, and writes one
 * only when it may edit it: the same shared functions the renderer lists and edits
 * Sessions with. A Preview comment document follows its Session. Inputs come from
 * native Meta and main's authoritative sharing view (verified ledger for E2EE,
 * Convex queries for plaintext cloud), never from the renderer.
 */
export async function authorizeNativeSessionAccess(
  access: NativeSessionAccess,
  meta: NativeWorkspaceMeta,
  workspaceId: string,
  docId: string,
  mode: 'read' | 'write'
) {
  const sessionDocId = isNativePreviewCommentDocId(docId)
    ? getSessionRoomId(getSessionIdFromPreviewCommentRoomId(docId) as SessionId)
    : docId
  if (!isNativeSessionDocId(sessionDocId)) return
  const denied = () =>
    new Error(mode === 'read' ? 'native_doc_read_denied' : 'native_doc_write_denied')
  if (mode === 'write' && !access.mayWrite) throw denied()
  const read = async (id: string) => {
    const row = await meta.readDoc(id)
    return row && !row.deleted ? (row.meta as SessionMachineRecord) : undefined
  }
  const id = sessionDocId.slice(SESSION_DOC_PREFIX.length)
  const found = await read(sessionDocId)
  if (!found) throw denied()
  const session = { ...found, id }
  const sessionsById = new Map<string, SessionMachineRecord>()
  if (typeof session.parentSessionId === 'string') {
    const parent = await read(getSessionRoomId(session.parentSessionId as SessionId))
    if (parent)
      sessionsById.set(session.parentSessionId, { ...parent, id: session.parentSessionId })
  }
  let visibleMachineIds: ReadonlySet<MachineId>
  let visibleProjectKeys: ReadonlySet<string>
  let ownedMachineIds: ReadonlySet<MachineId>
  let readSharedSessions: ReadonlyMap<string, SessionReadGrants> | undefined
  if (access.kind === 'cloud') {
    const visibility = await access.readWorkspaceVisibility().catch(() => undefined)
    if (!visibility) throw denied()
    visibleMachineIds = visibility.visibleMachineIds
    visibleProjectKeys = visibility.visibleProjectKeys
    ownedMachineIds = visibility.ownedMachineIds
    readSharedSessions = visibility.readSharedSessions
  } else {
    const machineId =
      typeof session.machineId === 'string' ? (session.machineId as MachineId) : undefined
    const machine = machineId ? await read(`${MACHINE_DOC_PREFIX}${machineId}`) : undefined
    const view = machineId
      ? await access.readMachineSharing(machineId).catch(() => undefined)
      : undefined
    const owned =
      !!machineId &&
      !!view &&
      !view.removed &&
      access.membershipId !== null &&
      view.ownerMembershipId === access.membershipId
    const shared = !owned && !!machine && !!view && isUsableSharedMachineView(machineId!, view)
    visibleMachineIds = new Set(machineId && (owned || shared) ? [machineId] : [])
    visibleProjectKeys = new Set(
      machineId && shared
        ? view!.projects.map((project) => getLocalProjectVisibilityKey(machineId, project))
        : []
    )
    ownedMachineIds = new Set(machineId && owned ? [machineId] : [])
    readSharedSessions =
      machineId && view
        ? new Map([[machineId, { machineId, ...sessionReadGrantsFromSharing(view) }]])
        : undefined
  }
  if (mode === 'write') {
    if (
      !isSessionEditableToUser(
        session,
        visibleMachineIds,
        visibleProjectKeys,
        access.accountId,
        ownedMachineIds
      )
    )
      throw denied()
    return
  }
  const state = resolveSessionVisibilityState(session, visibleMachineIds, visibleProjectKeys, {
    currentUserId: access.accountId,
    ownedMachineIds,
    readSharedSessions,
    sessionsById,
    workspaceId
  })
  if (state !== 'visible') throw denied()
}

/**
 * Returns the set of Session IDs readable by the caller in `workspaceId` under
 * `specs/session-access.md`. Used to build the allow-list passed to `textIndexQuery`
 * so unauthorized Sessions never enter search results.
 */
export async function listReadableNativeSessionIds(
  access: NativeSessionAccess | undefined,
  meta: NativeWorkspaceMeta,
  workspaceId: string
): Promise<Set<string>> {
  const docs = await meta.listDocs()
  const sessionsById = new Map<string, SessionMachineRecord>()
  const machinesById = new Map<string, SessionMachineRecord>()
  for (const row of docs) {
    if (row.deleted) continue
    if (isNativeSessionDocId(row.docId)) {
      const id = row.docId.slice(SESSION_DOC_PREFIX.length)
      sessionsById.set(id, { ...(row.meta as SessionMachineRecord), id })
    } else if (row.docId.startsWith(MACHINE_DOC_PREFIX)) {
      const machineId = row.docId.slice(MACHINE_DOC_PREFIX.length)
      machinesById.set(machineId, row.meta as SessionMachineRecord)
    }
  }
  if (!access) return new Set(sessionsById.keys())

  let visibleMachineIds: ReadonlySet<MachineId>
  let visibleProjectKeys: ReadonlySet<string>
  let ownedMachineIds: ReadonlySet<MachineId>
  let readSharedSessions: ReadonlyMap<string, SessionReadGrants> | undefined

  if (access.kind === 'cloud') {
    const visibility = await access.readWorkspaceVisibility().catch(() => undefined)
    if (!visibility) return new Set()
    visibleMachineIds = visibility.visibleMachineIds
    visibleProjectKeys = visibility.visibleProjectKeys
    ownedMachineIds = visibility.ownedMachineIds
    readSharedSessions = visibility.readSharedSessions
  } else {
    const machineIds = new Set<MachineId>()
    for (const session of sessionsById.values()) {
      if (typeof session.machineId === 'string') machineIds.add(session.machineId as MachineId)
    }
    const visible = new Set<MachineId>()
    const owned = new Set<MachineId>()
    const projects = new Set<string>()
    const grants = new Map<string, SessionReadGrants>()
    await Promise.all(
      [...machineIds].map(async (machineId) => {
        const view = await access.readMachineSharing(machineId).catch(() => undefined)
        if (!view) return
        const isOwned =
          !view.removed &&
          access.membershipId !== null &&
          view.ownerMembershipId === access.membershipId
        const isShared =
          !isOwned && machinesById.has(machineId) && isUsableSharedMachineView(machineId, view)
        if (isOwned || isShared) visible.add(machineId)
        if (isOwned) owned.add(machineId)
        if (isShared) {
          for (const project of view.projects) {
            projects.add(getLocalProjectVisibilityKey(machineId, project))
          }
        }
        grants.set(machineId, { machineId, ...sessionReadGrantsFromSharing(view) })
      })
    )
    visibleMachineIds = visible
    visibleProjectKeys = projects
    ownedMachineIds = owned
    readSharedSessions = grants
  }

  const allowed = new Set<string>()
  for (const [id, session] of sessionsById) {
    const state = resolveSessionVisibilityState(session, visibleMachineIds, visibleProjectKeys, {
      currentUserId: access.accountId,
      ownedMachineIds,
      readSharedSessions,
      sessionsById,
      workspaceId
    })
    if (state === 'visible') allowed.add(id)
  }
  return allowed
}

/**
 * Prompt Shortcut rooms (specs/native-engine-cloud-e2ee.md, section 9). Every
 * member reads the shared index and bodies; writing them needs the write role
 * in a cloud workspace. A member's outbox ledger is only that member's.
 * `userId` is the window's member: the signed-in account, or the local user.
 */
export function authorizeNativeShortcutRoom(
  access: NativeSessionAccess | undefined,
  userId: string | undefined,
  workspaceId: string,
  room: { kind: 'flock' | 'loro_doc'; id: string },
  mode: 'read' | 'write'
) {
  const ledgerUser = room.kind === 'flock' ? shortcutLedgerUserId(workspaceId, room.id) : undefined
  if (ledgerUser !== undefined && ledgerUser !== userId) throw new Error('native_meta_scope_denied')
  if (mode === 'write' && access && !access.mayWrite && isNativeSharedShortcutRoom(room))
    throw new Error('native_doc_write_denied')
}
