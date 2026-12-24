import { formatE2eeDeviceLabel } from '@lody/shared/e2ee-device-notes'
import {
  isNativePreviewCommentDocId,
  isNativeSessionDocId
} from '@lody/shared/native-workspace-meta-ipc'
import {
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS,
  METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
  METHOD_DOC_BRIDGE_CLOSE,
  METHOD_DOC_BRIDGE_OPEN,
  METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES
} from '../../shared/app-server-wire'
import type {
  AppServerCutoverModule,
  AppServerCutoverModuleMap
} from '../../main/app-server-cutover-switch'
import {
  AppServerBridgeClient,
  type BridgeBinaryEvent,
  type BridgeNotificationEvent
} from './app-server-bridge-client'
import { createAppServerTerminalAndFilesBridge } from './app-server-terminal-files'

export interface RendererDocOpenResult {
  readonly snapshot?: Uint8Array
  readonly update?: Uint8Array
  close(options?: { readonly notifyServer?: boolean }): Promise<void>
}

export interface RendererExternalDocBridgePort {
  owns(docId: string): boolean
  open(
    docId: string,
    onUpdate: (update: Uint8Array) => void,
    known?: { readonly version: Record<string, number> }
  ): Promise<RendererDocOpenResult>
  commit(docId: string, updates: readonly Uint8Array[]): Promise<void>
}

export type AppServerClientCommand =
  | { readonly domain: 'auth'; readonly action: string; readonly payload?: unknown }
  | {
      readonly domain: 'workspace'
      readonly action: string
      readonly workspace_id?: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'session'
      readonly action: string
      readonly workspace_id: string
      readonly session_id?: string
      readonly turn_id?: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'history'
      readonly action: string
      readonly workspace_id: string
      readonly session_id: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'project'
      readonly action: string
      readonly workspace_id: string
      readonly local_project_id?: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'schedule'
      readonly action: string
      readonly workspace_id: string
      readonly schedule_id?: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'automation'
      readonly action: string
      readonly workspace_id: string
      readonly automation_id?: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'machine'
      readonly action: string
      readonly workspace_id?: string
      readonly machine_id?: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'e2ee'
      readonly action: string
      readonly workspace_id: string
      readonly payload?: unknown
    }
  | {
      readonly domain: 'extended'
      readonly namespace: string
      readonly action: string
      readonly schema_version: number
      readonly payload: unknown
    }

export interface AppServerCutoverRoutingState {
  readonly enabled: boolean
  readonly modules: AppServerCutoverModuleMap
}

export const NATIVE_DOC_IPC_CHANNEL = 'nativeWorkspaceMeta.doc' as const

export interface RendererIpcFallback {
  readonly nativeWorkspaceMeta?: boolean
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (payload: unknown) => void): () => void
  send(channel: string, payload?: unknown): void
  acquireBridgePort?: (nonce: string) => void
  subscribeBridgePortReissue?: () => () => void
}

export interface AppServerDocBridgeAdapterOptions {
  readonly client: AppServerBridgeClient
  readonly isModeActive?: () => boolean
  readonly fallback?: {
    openDoc?: (
      params: { workspaceId?: string; docId: string; since?: Record<string, number> },
      onUpdate: (update: Uint8Array) => void
    ) => Promise<RendererDocOpenResult>
    applyLocalUpdate?: (
      params: { workspaceId: string; docId: string },
      updates: readonly Uint8Array[]
    ) => Promise<void>
    requestRpc?: <TResult = unknown>(method: string, params?: unknown) => Promise<TResult>
  }
}

function toUint8ArrayView(bytes: ArrayBufferView): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/**
 * Thin Renderer adapter over `AppServerBridgeClient` connecting lightweight
 * `LoroDoc` instances (`Today`, `Schedule`, `PreviewComment`, `Prompt Shortcuts`)
 * and RPC client commands directly over Mojo `MessagePort` using raw
 * `Uint8Array` views (zero Main-thread data-plane hops, zero `ArrayBuffer`
 * transfer lists, zero loopback TCP/WebSocket).
 */
export class AppServerDocBridgeAdapter {
  private readonly client: AppServerBridgeClient
  private readonly isModeActive: () => boolean
  private readonly fallback: AppServerDocBridgeAdapterOptions['fallback']
  private readonly eventListeners = new Set<(event: BridgeNotificationEvent) => void>()
  private stopNotifications: (() => void) | null = null
  private stopReadyResubscribe: (() => void) | null = null

  constructor(options: AppServerDocBridgeAdapterOptions) {
    this.client = options.client
    this.isModeActive = options.isModeActive ?? (() => this.client.isConnected)
    this.fallback = options.fallback
  }

  get isBridgeActive(): boolean {
    return this.isModeActive() && this.client.isConnected
  }

  get bridgeClient(): AppServerBridgeClient {
    return this.client
  }

  async openDoc(
    params: { workspaceId?: string; docId: string; since?: Record<string, number> },
    onUpdate: (update: Uint8Array) => void
  ): Promise<RendererDocOpenResult> {
    if (!this.isBridgeActive) {
      if (this.fallback?.openDoc) {
        return await this.fallback.openDoc(params, onUpdate)
      }
      throw new Error('app_server_doc_bridge_inactive')
    }

    let initialBytes: Uint8Array | undefined
    const stopBinary = this.client.onBinary((event: BridgeBinaryEvent) => {
      const streamKey = event.header?.streamKey
      if (streamKey && streamKey !== params.docId) return
      if (
        params.workspaceId &&
        event.header?.workspaceId &&
        event.header.workspaceId !== params.workspaceId
      ) {
        return
      }
      if (event.kind === 'doc_open_snapshot' && initialBytes === undefined) {
        initialBytes = toUint8ArrayView(event.payload)
        return
      }
      if (event.kind === 'doc_remote_update' || event.kind === 'doc_open_snapshot') {
        onUpdate(toUint8ArrayView(event.payload))
      }
    })

    try {
      await this.client.request(METHOD_DOC_BRIDGE_OPEN, {
        docId: params.docId,
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        ...(params.since ? { since: params.since } : {})
      })
      await this.client.request(METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, {
        docId: params.docId,
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {})
      })
    } catch (error) {
      stopBinary()
      throw error
    }

    let closed = false
    const close = async (closeOptions?: { readonly notifyServer?: boolean }): Promise<void> => {
      stopBinary()
      if (closed) return
      closed = true
      if (closeOptions?.notifyServer !== false && this.client.isConnected) {
        await this.client
          .request(METHOD_DOC_BRIDGE_CLOSE, {
            docId: params.docId,
            ...(params.workspaceId ? { workspaceId: params.workspaceId } : {})
          })
          .catch(() => {})
      }
    }

    if (!initialBytes || initialBytes.byteLength === 0) {
      return { close }
    }
    return params.since ? { update: initialBytes, close } : { snapshot: initialBytes, close }
  }

  async applyLocalUpdate(
    params: { workspaceId: string; docId: string },
    updates: Uint8Array | readonly Uint8Array[]
  ): Promise<void> {
    const workspaceId = typeof params?.workspaceId === 'string' ? params.workspaceId.trim() : ''
    if (workspaceId.length === 0) {
      throw new Error('doc_bridge_missing_workspace_id')
    }
    const docId = typeof params?.docId === 'string' ? params.docId.trim() : ''
    if (docId.length === 0) {
      throw new Error('doc_bridge_missing_doc_id')
    }
    const list = updates instanceof Uint8Array ? [updates] : updates
    if (!this.isBridgeActive) {
      if (this.fallback?.applyLocalUpdate) {
        await this.fallback.applyLocalUpdate({ workspaceId, docId }, list)
        return
      }
      throw new Error('app_server_doc_bridge_inactive')
    }

    for (const update of list) {
      const view = toUint8ArrayView(update)
      const receipt = await this.client.sendBinaryWithAck<unknown>('doc_local_update', view, {
        streamKey: docId,
        workspaceId
      })
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
        throw new Error('doc_bridge_missing_receipt')
      }
      const record = receipt as Record<string, unknown>
      if (record.ok === false || record.committed === false) {
        const reason =
          typeof record.reason === 'string'
            ? record.reason
            : typeof record.error === 'string'
              ? record.error
              : 'doc_bridge_commit_rejected'
        throw new Error(reason)
      }
      if (typeof record.appliedBytes !== 'number') {
        throw new Error('doc_bridge_missing_receipt')
      }
      if (record.appliedBytes !== view.byteLength) {
        throw new Error(
          `doc_bridge_commit_bytes_mismatch: expected ${view.byteLength}, got ${record.appliedBytes}`
        )
      }
    }
  }

  async subscribeUpdates(params: { workspaceId?: string; docId: string }): Promise<unknown> {
    if (!this.isBridgeActive) {
      throw new Error('app_server_doc_bridge_inactive')
    }
    return await this.client.request(METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, {
      docId: params.docId,
      ...(params.workspaceId ? { workspaceId: params.workspaceId } : {})
    })
  }

  async closeDoc(params: { workspaceId?: string; docId: string }): Promise<void> {
    if (!this.isBridgeActive) return
    await this.client.request(METHOD_DOC_BRIDGE_CLOSE, {
      docId: params.docId,
      ...(params.workspaceId ? { workspaceId: params.workspaceId } : {})
    })
  }

  async executeCommand<TResult = unknown>(
    command: AppServerClientCommand,
    options?: { readonly timeoutMs?: number }
  ): Promise<TResult> {
    if (!this.isBridgeActive) {
      if (this.fallback?.requestRpc) {
        return await this.fallback.requestRpc<TResult>(METHOD_CLIENT_EXECUTE, { command })
      }
      throw new Error('app_server_doc_bridge_inactive')
    }
    return await this.client.request<TResult>(
      METHOD_CLIENT_EXECUTE,
      { command },
      options?.timeoutMs
    )
  }

  async requestRpc<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    if (!this.isBridgeActive) {
      if (this.fallback?.requestRpc) {
        return await this.fallback.requestRpc<TResult>(method, params)
      }
      throw new Error('app_server_doc_bridge_inactive')
    }
    return await this.client.request<TResult>(method, params)
  }

  subscribeEvents(listener: (event: BridgeNotificationEvent) => void): () => void {
    const wasEmpty = this.eventListeners.size === 0
    this.eventListeners.add(listener)
    if (wasEmpty) {
      this.stopNotifications = this.client.onNotification((event) => {
        for (const sub of [...this.eventListeners]) {
          sub(event)
        }
      })
      this.stopReadyResubscribe = this.client.onReady(() => {
        if (this.eventListeners.size > 0) {
          void this.client.request(METHOD_CLIENT_SUBSCRIBE_EVENTS, {}).catch(() => {})
        }
      })
      if (this.isBridgeActive) {
        void this.client.request(METHOD_CLIENT_SUBSCRIBE_EVENTS, {}).catch(() => {})
      }
    }
    return () => {
      this.eventListeners.delete(listener)
      if (this.eventListeners.size === 0) {
        this.stopNotifications?.()
        this.stopNotifications = null
        this.stopReadyResubscribe?.()
        this.stopReadyResubscribe = null
        if (this.isBridgeActive) {
          void this.client.request(METHOD_CLIENT_UNSUBSCRIBE_EVENTS, {}).catch(() => {})
        }
      }
    }
  }

  onFenceUpdated(listener: () => void): () => void {
    return this.client.onFenceUpdated(() => {
      listener()
    })
  }

  onReady(listener: () => void): () => void {
    return this.client.onReady(() => {
      listener()
    })
  }

  createExternalDocBridgePort(
    workspaceId: string,
    owns: (docId: string) => boolean
  ): RendererExternalDocBridgePort {
    return {
      owns,
      open: async (docId, onUpdate, known) =>
        await this.openDoc(
          { workspaceId, docId, ...(known ? { since: { ...known.version } } : {}) },
          onUpdate
        ),
      commit: async (docId, updates) => {
        await this.applyLocalUpdate({ workspaceId, docId }, updates)
      }
    }
  }
}

const TODAY_BRIDGE_METHODS = new Set([
  'ownsTodayPages',
  'openDoc',
  'commitDoc',
  'needsLegacyDoc',
  'importLegacyDoc',
  'syncShortcutRoom'
])

const E2EE_BRIDGE_ALLOWED_METHODS = new Set([
  'prepareCreation',
  'recordCreated',
  'open',
  'close',
  'status',
  'refresh',
  'readIdentity',
  'upgradeHalt',
  'ingestLedgerRecords',
  'ledgerView',
  'resetIdentity',
  'contentStreamsToken',
  'seal',
  'openContent',
  'prepareDispatch',
  'acceptDispatchResponse',
  'prepareFeatureRpc',
  'acceptFeatureRpcResponse',
  'signPermissionResponse',
  'signScheduleDeclaration',
  'signForkClaimResolution',
  'prepareLocalAgent',
  'admitLocalAgent',
  'resetLocalAgent',
  'requestAccountPairing',
  'accountPairingRequest',
  'cancelAccountPairing',
  'accountPairingCode',
  'inspectAccountPairing',
  'approveAccountPairing',
  'declineAccountPairing',
  'irohReady',
  'irohPath',
  'irohCall',
  'managementState',
  'updateKeys',
  'revokeDevice',
  'revokeDeviceAndRotate',
  'recentAccountSecurityEvents',
  'createMemberInvitation',
  'revokeMemberInvitation',
  'prepareMemberJoin',
  'claimMemberJoin',
  'pendingMemberJoin',
  'cancelPendingMemberJoin',
  'memberJoinRequests',
  'approveMemberJoin',
  'rejectMemberJoin',
  'memberKeyDeliveries',
  'retryMemberKeyDelivery',
  'removeMember',
  'setMemberRole',
  'transferOwnership',
  'recoveryReplacementPlan',
  'recoveryPasskeyAvailable',
  'recoveryPasskeyDefaultLabel',
  'createRecoveryVault',
  'saveRecoveryVaultFile',
  'setRecoveryPassword',
  'removeRecoveryPassword',
  'setupWorkspaceRecovery',
  'setupRecoveryForWorkspaces',
  'listRecoveryPasskeys',
  'addRecoveryPasskey',
  'removeRecoveryPasskey',
  'beginRecoveryReplacement',
  'replaceRecoveryVault',
  'continueRecoveryReplacement',
  'abandonRecoveryReplacement',
  'inspectRecoveryFile',
  'restoreFromRecoveryFile',
  'readMachineSharing',
  'updateMachineSharing',
  'beginRemoteMachinePairing',
  'inspectRemoteMachinePairing',
  'approveRemoteMachinePairing',
  'cancelRemoteMachinePairing'
])

type E2eeActionRoute = readonly [
  action: string,
  payload: (args: readonly unknown[]) => Record<string, unknown>
]

/** Positional `e2ee.*` member and machine arguments become one `desktop_*` action payload. */
const E2EE_ACTION_ROUTES: Readonly<Record<string, E2eeActionRoute>> = {
  'e2ee.createMemberInvitation': [
    'desktop_create_member_invitation',
    ([input]) => {
      const { mode, email } = (input ?? {}) as { mode?: unknown; email?: unknown }
      return { mode, email }
    }
  ],
  'e2ee.revokeMemberInvitation': ['desktop_revoke_member_invitation', ([, token]) => ({ token })],
  'e2ee.prepareMemberJoin': [
    'desktop_prepare_member_join',
    ([offer, options]) => ({
      offer,
      linkSecret: (options as { linkSecret?: unknown } | undefined)?.linkSecret
    })
  ],
  'e2ee.claimMemberJoin': [
    'desktop_claim_member_join',
    ([, requestId, recoveryAnchor]) => ({ requestId, recoveryAnchor })
  ],
  'e2ee.pendingMemberJoin': ['desktop_pending_member_join', () => ({})],
  'e2ee.cancelPendingMemberJoin': [
    'desktop_cancel_pending_member_join',
    ([, expectedRequestId]) => ({ expectedRequestId })
  ],
  'e2ee.memberJoinRequests': ['desktop_member_join_requests', () => ({})],
  'e2ee.approveMemberJoin': [
    'desktop_approve_member_join',
    ([, requestId, mode]) => ({ requestId, mode })
  ],
  'e2ee.rejectMemberJoin': ['desktop_reject_member_join', ([, requestId]) => ({ requestId })],
  'e2ee.memberKeyDeliveries': ['desktop_member_key_deliveries', () => ({})],
  'e2ee.retryMemberKeyDelivery': [
    'desktop_retry_member_key_delivery',
    ([, requestId]) => ({ requestId })
  ],
  'e2ee.removeMember': ['desktop_remove_member', ([, membershipId]) => ({ membershipId })],
  'e2ee.setMemberRole': [
    'desktop_set_member_role',
    ([, membershipId, role]) => ({ membershipId, role })
  ],
  'e2ee.transferOwnership': [
    'desktop_transfer_ownership',
    ([, membershipId]) => ({ membershipId })
  ],
  'e2ee.readMachineSharing': ['desktop_read_machine_sharing', ([, machineId]) => ({ machineId })],
  'e2ee.updateMachineSharing': [
    'desktop_update_machine_sharing',
    ([, machineId, generation, requestId, change]) => ({
      machineId,
      generation,
      requestId,
      change
    })
  ],
  'e2ee.beginRemoteMachinePairing': [
    'desktop_begin_remote_machine_pairing',
    () => {
      // The pairing command names the backend the remote machine talks to.
      const endpoints = (
        globalThis as { __LODY_CLOUD_ENDPOINTS__?: Readonly<Record<string, string>> }
      ).__LODY_CLOUD_ENDPOINTS__
      return {
        deploymentUrl: endpoints?.VITE_CONVEX_DEPLOY_URL,
        ingressUrl: endpoints?.VITE_SERVER_URL
      }
    }
  ],
  'e2ee.inspectRemoteMachinePairing': [
    'desktop_inspect_remote_machine_pairing',
    ([, pairingSessionId]) => ({ pairingSessionId })
  ],
  'e2ee.approveRemoteMachinePairing': [
    'desktop_approve_remote_machine_pairing',
    ([, pairingSessionId, summary]) => ({ pairingSessionId, summary })
  ],
  'e2ee.cancelRemoteMachinePairing': [
    'desktop_cancel_remote_machine_pairing',
    ([, pairingSessionId]) => ({ pairingSessionId })
  ]
}
/** Member channels whose contract resolves to `void`. */
const E2EE_VOID_MEMBER_CHANNELS = new Set([
  'e2ee.removeMember',
  'e2ee.setMemberRole',
  'e2ee.transferOwnership'
])

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

const E2EE_ACCESS_LOST_CHANNEL = 'e2ee.accessLost'
const E2EE_SEALING_HELD_CHANNEL = 'e2ee.sealingHeld'
const E2EE_RECOVERY_PROGRESS_CHANNEL = 'e2ee.recoveryProgress'
const E2EE_ACCOUNT_WORKSPACE_SENTINEL = '__account__'
const E2EE_RECOVERY_LONG_TIMEOUT_MS = 30 * 60 * 1000

function normalizeAppServerE2eeError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const matched = /\b(e2ee_[a-zA-Z0-9_-]+)\b/.exec(message)
  if (matched) {
    const code = matched[1]!
    return Object.assign(new Error(code), {
      code: code.slice('e2ee_'.length),
      cause: error
    })
  }
  return error instanceof Error ? error : new Error(message || 'e2ee_host_operation_failed')
}

function translateE2eePushNotification(event: BridgeNotificationEvent): {
  channel: typeof E2EE_ACCESS_LOST_CHANNEL | typeof E2EE_SEALING_HELD_CHANNEL
  payload: Record<string, unknown>
} | null {
  if (event.method !== 'client/event') return null
  const params = event.params as Record<string, unknown> | null | undefined
  const kind = params?.kind as Record<string, unknown> | null | undefined
  if (!kind || typeof kind !== 'object') return null
  if (kind.category !== 'e2ee' && kind.type !== 'e2ee') return null
  const state =
    typeof kind.kind === 'string' ? kind.kind : typeof kind.state === 'string' ? kind.state : ''
  const workspaceId =
    typeof kind.workspace_id === 'string'
      ? kind.workspace_id
      : typeof kind.workspaceId === 'string'
        ? kind.workspaceId
        : ''
  if (!workspaceId) return null
  if (state === 'pin_rejected') {
    const reason = typeof kind.reason === 'string' ? kind.reason : ''
    if (reason.startsWith('revoked:') || reason.startsWith('pending_wipe:')) {
      return { channel: E2EE_ACCESS_LOST_CHANNEL, payload: { workspaceId } }
    }
    if (reason.startsWith('sealing_held:') || reason.startsWith('awaiting_keys:')) {
      return { channel: E2EE_SEALING_HELD_CHANNEL, payload: { workspaceId, held: true } }
    }
    return null
  }
  if (state === 'unlocked') {
    return { channel: E2EE_SEALING_HELD_CHANNEL, payload: { workspaceId, held: false } }
  }
  return null
}

/**
 * Maps an Electron IPC invoke channel to its D4-A cutover module (`Step 1`
 * `workspaceMeta`, `Step 2` `roostSessions` / `todayBridge`, `Step 3`
 * `e2eeRuntime`), leaving local-only custody methods on Electron Main.
 */
export function resolveCutoverModuleForIpcChannel(channel: string): AppServerCutoverModule | null {
  if (channel.startsWith('nativeWorkspaceMeta.')) {
    const method = channel.slice('nativeWorkspaceMeta.'.length)
    if (method.startsWith('roost')) return 'roostSessions'
    if (TODAY_BRIDGE_METHODS.has(method)) return 'todayBridge'
    return 'workspaceMeta'
  }
  if (channel.startsWith('e2ee.')) {
    const method = channel.slice('e2ee.'.length)
    return E2EE_BRIDGE_ALLOWED_METHODS.has(method) ? 'e2eeRuntime' : null
  }
  return null
}

function extractWorkspaceIdArg(arg: unknown): string | undefined {
  if (typeof arg === 'string') {
    const trimmed = arg.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
    const record = arg as Record<string, unknown>
    const raw = record.workspaceId ?? record.workspace_id
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      return trimmed.length > 0 ? trimmed : undefined
    }
  }
  return undefined
}

/**
 * Module-gated Renderer router: sends enabled Step 1–3 channels that have a
 * compatible `lody-app-server` wire handler over the Mojo `MessagePort`
 * (`AppServerBridgeClient`), and keeps channels lacking a Rust handler on
 * Electron Main IPC fallback so unknown `ClientCommandDto` domains or missing
 * required fields are never emitted.
 */
const DESKTOP_PLATFORM_OS_LABELS: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux'
}

function defaultDesktopDeviceLabel(): string | undefined {
  const platform =
    typeof window !== 'undefined'
      ? (
          window as {
            __LODY_PLATFORM__?: {
              machineName?: string
              os?: string
              osVersion?: string
            }
          }
        ).__LODY_PLATFORM__
      : undefined
  if (!platform) return undefined
  return formatE2eeDeviceLabel({
    name: platform.machineName,
    os: platform.os ? (DESKTOP_PLATFORM_OS_LABELS[platform.os] ?? platform.os) : undefined,
    osVersion: platform.osVersion
  })
}

export interface AppServerWorkspaceStatusData {
  readonly workspaceId: string
  readonly attached?: boolean
  readonly attachedWorkspaces?: readonly string[]
  readonly activeWorkspace?: string | null
  readonly securityMode?: {
    readonly mode?: string
    readonly genesis_hash?: string
  }
}

interface ActiveDocSession {
  readonly observationId: string
  readonly workspaceId: string
  readonly docId: string
  close: (options?: { readonly notifyServer?: boolean }) => Promise<void>
  fenced: boolean
  recoveryPromise: Promise<boolean> | null
}

function hasVerifiedWorkspaceSecurityMode(data: AppServerWorkspaceStatusData): boolean {
  const mode = data.securityMode?.mode
  return mode === 'plaintext' || mode === 'encrypted'
}

/**
 * Session and preview-comment docs require per-session visibility and edit
 * authorization (`authorizeNativeSessionAccess` in Main IPC), which Rust
 * `ExternalDocBridgePort` does not enforce yet. Keep them on Main IPC.
 */
function requiresMainSessionDocAuth(docId: string): boolean {
  return isNativeSessionDocId(docId) || isNativePreviewCommentDocId(docId)
}

/**
 * Resolves whether `workspaceId` is attached in `lody-app-server`, preferring
 * per-workspace attachment fields (`attached` / `attachedWorkspaces`) so
 * concurrent windows on different workspaces never contend over a single global
 * `activeWorkspace`, while keeping fallback compatibility with legacy replies.
 */
export function isAppServerWorkspaceAttached(
  data: AppServerWorkspaceStatusData,
  workspaceId: string
): boolean {
  if (typeof data.attached === 'boolean') {
    return data.attached
  }
  if (Array.isArray(data.attachedWorkspaces)) {
    return data.attachedWorkspaces.includes(workspaceId)
  }
  return data.activeWorkspace === workspaceId
}

export function createAppServerIpcRouter(options: {
  readonly docBridge: AppServerDocBridgeAdapter
  readonly fallbackIpc: RendererIpcFallback
  readonly getCutoverState: () => AppServerCutoverRoutingState
}): RendererIpcFallback {
  const attachedAppServerWorkspaces = new Set<string>()
  const inFlightWorkspaceAttach = new Map<
    string,
    { readonly generation: number; readonly promise: Promise<boolean> }
  >()
  const inFlightWorkspaceReverify = new Map<
    string,
    { readonly generation: number; readonly promise: Promise<boolean> }
  >()
  const activeDocSessions = new Map<string, ActiveDocSession>()
  const docChannelListeners = new Set<(payload: unknown) => void>()
  const e2eeAccessLostListeners = new Set<(payload: unknown) => void>()
  const e2eeSealingHeldListeners = new Set<(payload: unknown) => void>()
  const e2eeRecoveryProgressListeners = new Set<(payload: unknown) => void>()
  let stopE2eeEventSubscription: (() => void) | null = null
  let fenceGeneration = 0
  let readyGeneration = 0

  const emitDocChannelEvent = (payload: unknown): void => {
    for (const listener of [...docChannelListeners]) {
      listener(payload)
    }
  }

  const getActiveDocSessions = (workspaceId: string, docId: string): ActiveDocSession[] => {
    const matched: ActiveDocSession[] = []
    for (const session of activeDocSessions.values()) {
      if (session.workspaceId === workspaceId && session.docId === docId) {
        matched.push(session)
      }
    }
    return matched
  }

  const hasActiveDocSession = (workspaceId: string, docId: string): boolean =>
    getActiveDocSessions(workspaceId, docId).length > 0

  const attachWorkspaceOnce = (workspaceId: string, startGen: number): Promise<boolean> => {
    if (fenceGeneration !== startGen || !options.docBridge.isBridgeActive) {
      return Promise.resolve(false)
    }
    const existing = inFlightWorkspaceAttach.get(workspaceId)
    if (existing && existing.generation === startGen) {
      return existing.promise
    }
    const promise = options.docBridge
      .executeCommand<{ reply?: { data?: AppServerWorkspaceStatusData } }>({
        domain: 'workspace',
        action: 'attach',
        workspace_id: workspaceId
      })
      .then((res) => {
        const data = res?.reply?.data
        const ok =
          fenceGeneration === startGen &&
          Boolean(data) &&
          data!.workspaceId === workspaceId &&
          isAppServerWorkspaceAttached(data!, workspaceId)
        if (ok) {
          attachedAppServerWorkspaces.add(workspaceId)
        } else if (fenceGeneration === startGen) {
          attachedAppServerWorkspaces.delete(workspaceId)
        }
        return ok
      })
      .catch(() => {
        if (fenceGeneration === startGen) {
          attachedAppServerWorkspaces.delete(workspaceId)
        }
        return false
      })
      .finally(() => {
        const current = inFlightWorkspaceAttach.get(workspaceId)
        if (current?.promise === promise) {
          inFlightWorkspaceAttach.delete(workspaceId)
        }
      })
    inFlightWorkspaceAttach.set(workspaceId, { generation: startGen, promise })
    return promise
  }

  const reverifyWorkspaceAttached = (workspaceId: string): Promise<boolean> => {
    if (attachedAppServerWorkspaces.has(workspaceId) && options.docBridge.isBridgeActive) {
      return Promise.resolve(true)
    }
    const cutover = options.getCutoverState()
    if (
      !cutover.enabled ||
      !cutover.modules.workspaceMeta ||
      !cutover.modules.todayBridge ||
      !options.docBridge.isBridgeActive ||
      !options.fallbackIpc.nativeWorkspaceMeta
    ) {
      return Promise.resolve(false)
    }
    const startGen = fenceGeneration
    const existing = inFlightWorkspaceReverify.get(workspaceId)
    if (existing && existing.generation === startGen) {
      return existing.promise
    }
    const promise = (async () => {
      try {
        const available = await options.fallbackIpc.invoke('nativeWorkspaceMeta.available', {
          workspaceId
        })
        if (available !== true || fenceGeneration !== startGen) {
          if (fenceGeneration === startGen) {
            attachedAppServerWorkspaces.delete(workspaceId)
          }
          return false
        }
        const { reply } = await options.docBridge.executeCommand<{
          reply: { data: AppServerWorkspaceStatusData }
        }>({ domain: 'workspace', action: 'status', workspace_id: workspaceId })
        if (reply.data.workspaceId !== workspaceId || fenceGeneration !== startGen) {
          return false
        }
        if (isAppServerWorkspaceAttached(reply.data, workspaceId)) {
          attachedAppServerWorkspaces.add(workspaceId)
          return true
        }
        if (reply.data.attached === false && hasVerifiedWorkspaceSecurityMode(reply.data)) {
          return await attachWorkspaceOnce(workspaceId, startGen)
        }
        attachedAppServerWorkspaces.delete(workspaceId)
        return false
      } catch {
        if (fenceGeneration === startGen) {
          attachedAppServerWorkspaces.delete(workspaceId)
        }
        return false
      }
    })().finally(() => {
      const current = inFlightWorkspaceReverify.get(workspaceId)
      if (current?.promise === promise) {
        inFlightWorkspaceReverify.delete(workspaceId)
      }
    })
    inFlightWorkspaceReverify.set(workspaceId, { generation: startGen, promise })
    return promise
  }

  const recoverSession = (session: ActiveDocSession): Promise<boolean> => {
    if (!session.fenced) {
      return Promise.resolve(true)
    }
    if (session.recoveryPromise) {
      return session.recoveryPromise
    }
    if (!options.docBridge.isBridgeActive) {
      return Promise.resolve(false)
    }
    const startGen = fenceGeneration
    const promise = (async () => {
      const attached = await reverifyWorkspaceAttached(session.workspaceId)
      if (
        !attached ||
        activeDocSessions.get(session.observationId) !== session ||
        !session.fenced ||
        fenceGeneration !== startGen
      ) {
        return false
      }
      const queuedUpdates: Uint8Array[] = []
      let snapshotEmitted = false
      try {
        const handle = await options.docBridge.openDoc(
          { workspaceId: session.workspaceId, docId: session.docId },
          (update) => {
            if (
              activeDocSessions.get(session.observationId) !== session ||
              fenceGeneration !== startGen
            ) {
              return
            }
            if (!snapshotEmitted) {
              queuedUpdates.push(update)
              return
            }
            emitDocChannelEvent({
              observationId: session.observationId,
              event: { kind: 'changes', updates: [update] }
            })
          }
        )
        const stillOwned = activeDocSessions.get(session.observationId) === session
        if (!stillOwned || fenceGeneration !== startGen) {
          await handle.close({ notifyServer: !stillOwned })
          return false
        }
        session.close = (closeOptions) => handle.close(closeOptions)
        session.fenced = false
        const initialFile = handle.snapshot ?? handle.update ?? new Uint8Array(0)
        if (initialFile.byteLength > 0) {
          emitDocChannelEvent({
            observationId: session.observationId,
            event: { kind: 'snapshot', file: initialFile }
          })
        }
        snapshotEmitted = true
        if (queuedUpdates.length > 0) {
          emitDocChannelEvent({
            observationId: session.observationId,
            event: { kind: 'changes', updates: queuedUpdates.splice(0, queuedUpdates.length) }
          })
        }
        return true
      } catch {
        // Leave session fenced so later commits or ready events retry recovery
        // instead of silently switching to Main IPC or dropping remote updates forever.
        return false
      }
    })().finally(() => {
      if (session.recoveryPromise === promise) {
        session.recoveryPromise = null
      }
    })
    session.recoveryPromise = promise
    return promise
  }

  const recoverFencedSessions = async (): Promise<void> => {
    const fencedSessions = [...activeDocSessions.values()].filter((session) => session.fenced)
    if (fencedSessions.length === 0 || !options.docBridge.isBridgeActive) return
    await Promise.all(fencedSessions.map((session) => recoverSession(session)))
  }

  options.docBridge.onFenceUpdated?.(() => {
    fenceGeneration += 1
    attachedAppServerWorkspaces.clear()
    inFlightWorkspaceAttach.clear()
    inFlightWorkspaceReverify.clear()
    for (const session of activeDocSessions.values()) {
      session.fenced = true
      session.recoveryPromise = null
      void session.close({ notifyServer: false })
    }
  })

  options.docBridge.onReady?.(() => {
    readyGeneration += 1
    void recoverFencedSessions()
  })

  const ensureE2eeEventBridge = (): void => {
    if (stopE2eeEventSubscription) return
    stopE2eeEventSubscription = options.docBridge.subscribeEvents((event) => {
      const translated = translateE2eePushNotification(event)
      if (!translated) return
      const listeners =
        translated.channel === E2EE_ACCESS_LOST_CHANNEL
          ? e2eeAccessLostListeners
          : e2eeSealingHeldListeners
      for (const listener of [...listeners]) {
        listener(translated.payload)
      }
    })
  }

  const releaseE2eeEventBridgeIfUnused = (): void => {
    if (e2eeAccessLostListeners.size === 0 && e2eeSealingHeldListeners.size === 0) {
      stopE2eeEventSubscription?.()
      stopE2eeEventSubscription = null
    }
  }

  const executeE2ee = async <TResult = unknown>(
    action: string,
    workspaceId: string,
    payload: unknown,
    timeoutMs?: number
  ): Promise<TResult> => {
    try {
      const res = await options.docBridge.executeCommand<{ reply?: { data?: TResult } }>(
        {
          domain: 'e2ee',
          action,
          workspace_id: workspaceId,
          payload
        },
        timeoutMs !== undefined ? { timeoutMs } : undefined
      )
      return res?.reply?.data as TResult
    } catch (error) {
      throw normalizeAppServerE2eeError(error)
    }
  }

  const terminalAndFiles = createAppServerTerminalAndFilesBridge({
    client: options.docBridge.bridgeClient,
    isActive: () => options.getCutoverState().enabled && options.docBridge.isBridgeActive
  })

  return {
    get nativeWorkspaceMeta(): boolean {
      // Metadata, Flock, Roost, and Today helpers still rely on Electron Main's
      // native IPC. Report unavailable unless Main exposes native workspace meta.
      return Boolean(options.fallbackIpc.nativeWorkspaceMeta)
    },
    async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
      const terminalOrFileResult = terminalAndFiles.handleInvoke(channel, args)
      if (terminalOrFileResult !== undefined) {
        return await terminalOrFileResult
      }
      if (channel === 'nativeWorkspaceMeta.release') {
        const input = (args[0] ?? {}) as { observationId?: string }
        const session = input.observationId ? activeDocSessions.get(input.observationId) : undefined
        if (session && input.observationId) {
          activeDocSessions.delete(input.observationId)
          await session.close({
            notifyServer: !session.fenced && options.docBridge.isBridgeActive
          })
          return
        }
      }

      const cutover = options.getCutoverState()
      const mod = resolveCutoverModuleForIpcChannel(channel)
      if (!cutover.enabled || !mod || !cutover.modules[mod] || !options.docBridge.isBridgeActive) {
        if (channel === 'nativeWorkspaceMeta.commitDoc') {
          const input = (args[0] ?? {}) as { workspaceId?: string; docId?: string }
          const workspaceId = extractWorkspaceIdArg(input)
          const docId = typeof input.docId === 'string' && input.docId.trim() ? input.docId : ''
          if (workspaceId && docId && hasActiveDocSession(workspaceId, docId)) {
            throw new Error('app_server_workspace_fenced')
          }
        }
        return await options.fallbackIpc.invoke(channel, ...args)
      }

      if (channel === 'nativeWorkspaceMeta.available') {
        if (!options.fallbackIpc.nativeWorkspaceMeta) {
          return false
        }
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) {
          return await options.fallbackIpc.invoke(channel, ...args)
        }
        const startGen = fenceGeneration
        const { reply } = await options.docBridge.executeCommand<{
          reply: { data: AppServerWorkspaceStatusData }
        }>({ domain: 'workspace', action: 'status', workspace_id: workspaceId })
        if (reply.data.workspaceId !== workspaceId) {
          throw new Error('app_server_workspace_mismatch')
        }
        const available = await options.fallbackIpc.invoke(channel, ...args)
        if (available !== true) {
          if (fenceGeneration === startGen) {
            attachedAppServerWorkspaces.delete(workspaceId)
          }
          return available
        }
        if (fenceGeneration !== startGen) {
          return available
        }
        if (isAppServerWorkspaceAttached(reply.data, workspaceId)) {
          attachedAppServerWorkspaces.add(workspaceId)
        } else if (reply.data.attached === false && hasVerifiedWorkspaceSecurityMode(reply.data)) {
          await attachWorkspaceOnce(workspaceId, startGen)
        } else {
          attachedAppServerWorkspaces.delete(workspaceId)
        }
        return available
      }

      if (channel === 'nativeWorkspaceMeta.openDoc') {
        const input = (args[0] ?? {}) as {
          workspaceId?: string
          docId?: string
          observationId?: string
          since?: Record<string, number>
        }
        const workspaceId = extractWorkspaceIdArg(input)
        const docId = typeof input.docId === 'string' && input.docId.trim() ? input.docId : ''
        if (
          !workspaceId ||
          !docId ||
          requiresMainSessionDocAuth(docId) ||
          !attachedAppServerWorkspaces.has(workspaceId)
        ) {
          return await options.fallbackIpc.invoke(channel, ...args)
        }
        const openFenceGen = fenceGeneration
        const openReadyGen = readyGeneration
        const queuedUpdates: Uint8Array[] = []
        let snapshotEmitted = false
        const handle = await options.docBridge.openDoc(
          {
            workspaceId,
            docId,
            since: input.since
          },
          (update) => {
            if (!input.observationId) return
            if (!snapshotEmitted) {
              queuedUpdates.push(update)
              return
            }
            emitDocChannelEvent({
              observationId: input.observationId,
              event: { kind: 'changes', updates: [update] }
            })
          }
        )
        const fencedMidFlight = fenceGeneration !== openFenceGen
        if (fencedMidFlight) {
          await handle.close({ notifyServer: false })
        }
        let session: ActiveDocSession | null = null
        const close = async (closeOptions?: { readonly notifyServer?: boolean }): Promise<void> => {
          if (
            input.observationId &&
            session &&
            activeDocSessions.get(input.observationId) === session
          ) {
            activeDocSessions.delete(input.observationId)
          }
          if (session) {
            await session.close(closeOptions)
            return
          }
          await handle.close(closeOptions)
        }
        if (input.observationId) {
          session = {
            observationId: input.observationId,
            workspaceId,
            docId,
            close: (closeOptions) => handle.close(closeOptions),
            fenced: fencedMidFlight,
            recoveryPromise: null
          }
          activeDocSessions.set(input.observationId, session)
          const initialFile = handle.snapshot ?? handle.update ?? new Uint8Array(0)
          emitDocChannelEvent({
            observationId: input.observationId,
            event: { kind: 'snapshot', file: initialFile }
          })
          snapshotEmitted = true
          if (queuedUpdates.length > 0) {
            emitDocChannelEvent({
              observationId: input.observationId,
              event: { kind: 'changes', updates: queuedUpdates.splice(0, queuedUpdates.length) }
            })
          }
          if (fencedMidFlight && readyGeneration > openReadyGen) {
            void recoverFencedSessions()
          }
        }
        return { ...handle, close }
      }

      if (channel === 'nativeWorkspaceMeta.commitDoc') {
        const input = (args[0] ?? {}) as {
          workspaceId?: string
          docId?: string
          updates?: readonly Uint8Array[]
        }
        const workspaceId = extractWorkspaceIdArg(input)
        const docId = typeof input.docId === 'string' && input.docId.trim() ? input.docId : ''
        if (!workspaceId || !docId || !input.updates || requiresMainSessionDocAuth(docId)) {
          return await options.fallbackIpc.invoke(channel, ...args)
        }
        const docSessions = getActiveDocSessions(workspaceId, docId)
        if (!attachedAppServerWorkspaces.has(workspaceId)) {
          if (docSessions.length > 0) {
            const reattached = await reverifyWorkspaceAttached(workspaceId)
            if (!reattached) {
              throw new Error('app_server_workspace_fenced')
            }
          } else {
            return await options.fallbackIpc.invoke(channel, ...args)
          }
        }
        const fencedDocSessions = docSessions.filter((session) => session.fenced)
        if (fencedDocSessions.length > 0) {
          await Promise.all(fencedDocSessions.map((session) => recoverSession(session)))
          if (!attachedAppServerWorkspaces.has(workspaceId)) {
            throw new Error('app_server_workspace_fenced')
          }
        }
        await options.docBridge.applyLocalUpdate({ workspaceId, docId }, input.updates)
        return { ok: true }
      }

      if (channel === 'nativeWorkspaceMeta.release') {
        return await options.fallbackIpc.invoke(channel, ...args)
      }

      // Desktop E2EE custody & lifecycle channels routed to `lody-app-server`
      // when `e2eeRuntime` cutover is active (`E2EE-PR 1`).
      if (channel === 'e2ee.prepareCreation') {
        const input = (args[0] ?? {}) as Record<string, unknown>
        return await executeE2ee('desktop_prepare_creation', E2EE_ACCOUNT_WORKSPACE_SENTINEL, input)
      }

      if (channel === 'e2ee.recordCreated') {
        const input = (args[0] ?? {}) as Record<string, unknown>
        const workspaceId = extractWorkspaceIdArg(input)
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        await executeE2ee('desktop_record_created', workspaceId, input)
        return undefined
      }

      if (channel === 'e2ee.open') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_open', workspaceId, {
          ...(args[1] !== undefined ? { observed: args[1] } : {}),
          ...(typeof args[2] === 'string' ? { expectedAccountId: args[2] } : {}),
          ...(typeof args[3] === 'string' ? { readerOwner: args[3] } : {})
        })
      }

      if (channel === 'e2ee.close') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        await executeE2ee('desktop_close', workspaceId, {
          ...(typeof args[1] === 'string' ? { expectedAccountId: args[1] } : {}),
          ...(typeof args[2] === 'string' ? { readerOwner: args[2] } : {})
        })
        return undefined
      }

      if (channel === 'e2ee.status') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_status', workspaceId, {})
      }

      if (channel === 'e2ee.refresh') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        const refreshOptions =
          args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}
        return await executeE2ee('desktop_refresh', workspaceId, refreshOptions)
      }

      if (channel === 'e2ee.readIdentity') {
        const input = (args[0] ?? {}) as Record<string, unknown>
        const workspaceId = extractWorkspaceIdArg(input)
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_read_identity', workspaceId, input)
      }

      if (channel === 'e2ee.upgradeHalt') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        const res = await executeE2ee<{ upgradeRequiredAt?: number | null }>(
          'desktop_upgrade_halt',
          workspaceId,
          {}
        )
        return typeof res?.upgradeRequiredAt === 'number' ? res.upgradeRequiredAt : null
      }

      if (channel === 'e2ee.ingestLedgerRecords') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_ingest_ledger_records', workspaceId, { page: args[1] })
      }

      if (channel === 'e2ee.ledgerView') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_ledger_view', workspaceId, {})
      }

      if (channel === 'e2ee.resetIdentity') {
        const input = { ...((args[0] ?? {}) as Record<string, unknown>) }
        const workspaceId = extractWorkspaceIdArg(input) ?? E2EE_ACCOUNT_WORKSPACE_SENTINEL
        if (typeof input.expectedAccountId !== 'string' && typeof input.accountId !== 'string') {
          const loginState = (await options.fallbackIpc
            .invoke('auth.getLoginState')
            .catch(() => null)) as {
            phase?: string
            session?: { user?: { id?: string } } | null
          } | null
          const userId =
            loginState?.phase === 'authenticated' ? loginState.session?.user?.id : undefined
          if (typeof userId === 'string' && userId.trim().length > 0) {
            input.expectedAccountId = userId.trim()
          }
        }
        return await executeE2ee('desktop_reset_identity', workspaceId, input)
      }

      if (channel === 'e2ee.contentStreamsToken') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_content_streams_token', workspaceId, {
          ...(typeof args[1] === 'string' && args[1].length > 0 ? { rejectedToken: args[1] } : {}),
          ...(args[2] === true ? { rpcOnly: true } : {})
        })
      }

      if (channel === 'e2ee.seal') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const input = (args[1] ?? {}) as {
          epoch?: number
          room?: unknown
          context?: unknown
          plaintext?: Uint8Array | ArrayBufferView
          additionalData?: Uint8Array | ArrayBufferView
        }
        if (!workspaceId || !input.plaintext || !input.additionalData) {
          throw new Error('e2ee_invalid-input')
        }
        const res = await executeE2ee<{ headerB64: string; sealedB64: string }>(
          'desktop_seal',
          workspaceId,
          {
            epoch: input.epoch,
            room: input.room,
            context: input.context,
            plaintextB64: bytesToBase64(toUint8ArrayView(input.plaintext)),
            additionalDataB64: bytesToBase64(toUint8ArrayView(input.additionalData))
          }
        )
        return {
          header: base64ToBytes(res.headerB64),
          sealed: base64ToBytes(res.sealedB64)
        }
      }

      if (channel === 'e2ee.openContent') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const input = (args[1] ?? {}) as {
          room?: unknown
          context?: unknown
          sealed?: Uint8Array | ArrayBufferView
          header?: Uint8Array | ArrayBufferView
          additionalData?: Uint8Array | ArrayBufferView
        }
        if (!workspaceId || !input.sealed || !input.header || !input.additionalData) {
          throw new Error('e2ee_invalid-input')
        }
        const res = await executeE2ee<{ plaintextB64: string }>(
          'desktop_open_content',
          workspaceId,
          {
            room: input.room,
            context: input.context,
            sealedB64: bytesToBase64(toUint8ArrayView(input.sealed)),
            headerB64: bytesToBase64(toUint8ArrayView(input.header)),
            additionalDataB64: bytesToBase64(toUint8ArrayView(input.additionalData))
          }
        )
        return base64ToBytes(res.plaintextB64)
      }

      if (channel === 'e2ee.prepareDispatch') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const targetMachineId = typeof args[1] === 'string' ? args[1] : ''
        if (!workspaceId || !targetMachineId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_prepare_dispatch', workspaceId, {
          targetMachineId,
          input: args[2]
        })
      }

      if (channel === 'e2ee.acceptDispatchResponse') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const targetMachineId = typeof args[1] === 'string' ? args[1] : ''
        const frameHex = typeof args[3] === 'string' ? args[3] : ''
        if (!workspaceId || !targetMachineId || !frameHex) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_accept_dispatch_response', workspaceId, {
          targetMachineId,
          input: args[2],
          frameHex
        })
      }

      if (channel === 'e2ee.prepareFeatureRpc') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_prepare_feature_rpc', workspaceId, {
          input: args[1]
        })
      }

      if (channel === 'e2ee.acceptFeatureRpcResponse') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const frameHex = typeof args[2] === 'string' ? args[2] : ''
        if (!workspaceId || !frameHex) throw new Error('e2ee_invalid-input')
        const res = await executeE2ee<{ response: unknown }>(
          'desktop_accept_feature_rpc_response',
          workspaceId,
          { input: args[1], frameHex }
        )
        return res?.response
      }

      if (channel === 'e2ee.signPermissionResponse') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        const res = await executeE2ee<{ e2eeIntent: string }>(
          'desktop_sign_permission_response',
          workspaceId,
          { input: args[1] }
        )
        return res.e2eeIntent
      }

      if (channel === 'e2ee.signScheduleDeclaration') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        const res = await executeE2ee<{ e2eeIntent: string }>(
          'desktop_sign_schedule_declaration',
          workspaceId,
          {
            document: args[1],
            ...(typeof args[2] === 'string' ? { manualRunKey: args[2] } : {})
          }
        )
        return res.e2eeIntent
      }

      if (channel === 'e2ee.signForkClaimResolution') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_sign_fork_claim_resolution', workspaceId, {
          input: args[1]
        })
      }

      if (channel === 'e2ee.prepareLocalAgent') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_prepare_local_agent', workspaceId, {})
      }

      if (channel === 'e2ee.admitLocalAgent') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const pairingSessionId = typeof args[1] === 'string' ? args[1] : ''
        if (!workspaceId || !pairingSessionId) throw new Error('e2ee_invalid-input')
        const res = await executeE2ee('desktop_admit_local_agent', workspaceId, {
          pairingSessionId
        })
        void options.fallbackIpc.invoke('cli.getState').catch(() => {})
        return res
      }

      if (channel === 'e2ee.resetLocalAgent') {
        const input = { ...((args[0] ?? {}) as Record<string, unknown>) }
        const workspaceId = extractWorkspaceIdArg(input)
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        if (typeof input.expectedAccountId !== 'string' && typeof input.accountId !== 'string') {
          const loginState = (await options.fallbackIpc
            .invoke('auth.getLoginState')
            .catch(() => null)) as {
            phase?: string
            session?: { user?: { id?: string } } | null
          } | null
          const userId =
            loginState?.phase === 'authenticated' ? loginState.session?.user?.id : undefined
          if (typeof userId === 'string' && userId.trim().length > 0) {
            input.expectedAccountId = userId.trim()
          }
        }
        await executeE2ee('desktop_reset_local_agent', workspaceId, input)
        void options.fallbackIpc.invoke('cli.getState').catch(() => {})
        return undefined
      }

      if (channel === 'e2ee.requestAccountPairing') {
        const input = (args[0] ?? {}) as Record<string, unknown>
        const hints = Array.isArray(args[1]) ? { hints: args[1] } : {}
        const explicitName =
          typeof input.deviceName === 'string' && input.deviceName.trim().length > 0
            ? input.deviceName
            : undefined
        const deviceName = explicitName ?? defaultDesktopDeviceLabel()
        return await executeE2ee(
          'desktop_request_account_pairing',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            ...input,
            ...(deviceName ? { deviceName } : {}),
            ...hints
          }
        )
      }
      if (channel === 'e2ee.accountPairingRequest') {
        const hints = Array.isArray(args[0]) ? { hints: args[0] } : {}
        return await executeE2ee(
          'desktop_account_pairing_request',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          hints
        )
      }
      if (channel === 'e2ee.cancelAccountPairing') {
        const input =
          args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}
        await executeE2ee('desktop_cancel_account_pairing', E2EE_ACCOUNT_WORKSPACE_SENTINEL, input)
        return undefined
      }
      if (channel === 'e2ee.accountPairingCode') {
        return await executeE2ee(
          'desktop_account_pairing_code',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {}
        )
      }
      if (channel === 'e2ee.inspectAccountPairing') {
        const pairingString = typeof args[0] === 'string' ? args[0] : ''
        if (!pairingString) throw new Error('e2ee_invalid-input')
        const hints = Array.isArray(args[1]) ? { hints: args[1] } : {}
        return await executeE2ee(
          'desktop_inspect_account_pairing',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            pairingString,
            ...hints
          }
        )
      }
      if (channel === 'e2ee.approveAccountPairing') {
        const input = (args[0] ?? {}) as Record<string, unknown>
        const hints = Array.isArray(args[1]) ? { hints: args[1] } : {}
        return await executeE2ee(
          'desktop_approve_account_pairing',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            ...input,
            ...hints
          }
        )
      }
      if (channel === 'e2ee.declineAccountPairing') {
        const input = (args[0] ?? {}) as Record<string, unknown>
        const hints = Array.isArray(args[1]) ? { hints: args[1] } : {}
        await executeE2ee('desktop_decline_account_pairing', E2EE_ACCOUNT_WORKSPACE_SENTINEL, {
          ...input,
          ...hints
        })
        return undefined
      }
      if (channel === 'e2ee.managementState') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        return await executeE2ee('desktop_management_state', workspaceId, {})
      }
      if (channel === 'e2ee.updateKeys') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        await executeE2ee('desktop_update_keys', workspaceId, {})
        return undefined
      }
      if (channel === 'e2ee.revokeDevice') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const signingPublicKey = typeof args[1] === 'string' ? args[1] : ''
        const conf =
          args[2] && typeof args[2] === 'object'
            ? (args[2] as { confirmedRecoveryOnly?: unknown })
            : null
        if (!workspaceId || !signingPublicKey) throw new Error('e2ee_invalid-input')
        await executeE2ee('desktop_revoke_device', workspaceId, {
          signingPublicKey,
          confirmedRecoveryOnly: conf?.confirmedRecoveryOnly === true
        })
        return undefined
      }
      if (channel === 'e2ee.revokeDeviceAndRotate') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        const signingPublicKey = typeof args[1] === 'string' ? args[1] : ''
        if (!workspaceId || !signingPublicKey) throw new Error('e2ee_invalid-input')
        await executeE2ee('desktop_revoke_device_and_rotate', workspaceId, { signingPublicKey })
        return undefined
      }

      const actionRoute = E2EE_ACTION_ROUTES[channel]
      if (actionRoute) {
        // The first argument is a workspace id, or an input or offer that carries one.
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_invalid-input')
        const [action, payload] = actionRoute
        const result = await executeE2ee(action, workspaceId, payload(args)).catch(
          (error: unknown) => {
            // The join page tells this apart from other failures by the bare code.
            if (error instanceof Error && /\balready_member\b/.test(error.message)) {
              throw new Error('already_member')
            }
            throw error
          }
        )
        return E2EE_VOID_MEMBER_CHANNELS.has(channel) ? undefined : result
      }
      if (channel === 'e2ee.recoveryReplacementPlan') {
        return await executeE2ee(
          'desktop_recovery_replacement_plan',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {}
        )
      }
      if (channel === 'e2ee.recentAccountSecurityEvents') {
        return await executeE2ee(
          'desktop_recent_account_security_events',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {}
        )
      }
      if (channel === 'e2ee.recoveryPasskeyAvailable') {
        const res = await executeE2ee<{ available?: boolean }>(
          'desktop_recovery_passkey_available',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {}
        )
        return Boolean(res?.available)
      }
      if (channel === 'e2ee.recoveryPasskeyDefaultLabel') {
        const res = await executeE2ee<{ label?: string }>(
          'desktop_recovery_passkey_default_label',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {}
        )
        return typeof res?.label === 'string' && res.label.length > 0 ? res.label : 'This device'
      }
      if (channel === 'e2ee.createRecoveryVault') {
        const input =
          args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}
        return await executeE2ee(
          'desktop_create_recovery_vault',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          input,
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.saveRecoveryVaultFile') {
        return await executeE2ee(
          'desktop_save_recovery_vault_file',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            ...(typeof args[0] === 'string' ? { method: args[0] } : {}),
            ...(args[1] && typeof args[1] === 'object' ? { options: args[1] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.setRecoveryPassword') {
        const input =
          args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}
        return await executeE2ee(
          'desktop_set_recovery_password',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          input,
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.removeRecoveryPassword') {
        return await executeE2ee(
          'desktop_remove_recovery_password',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            ...(typeof args[0] === 'string' ? { method: args[0] } : {}),
            ...(args[1] && typeof args[1] === 'object' ? { options: args[1] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.setupWorkspaceRecovery') {
        const workspaceId = extractWorkspaceIdArg(args[0])
        if (!workspaceId) throw new Error('e2ee_recovery_invalid-input')
        return await executeE2ee(
          'desktop_setup_workspace_recovery',
          workspaceId,
          {
            ...(typeof args[1] === 'string' ? { method: args[1] } : {}),
            ...(args[2] && typeof args[2] === 'object' ? { options: args[2] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.setupRecoveryForWorkspaces') {
        return await executeE2ee(
          'desktop_setup_recovery_for_workspaces',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            workspaceIds: args[0],
            ...(typeof args[1] === 'string' ? { method: args[1] } : {}),
            ...(args[2] && typeof args[2] === 'object' ? { options: args[2] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.listRecoveryPasskeys') {
        return await executeE2ee(
          'desktop_list_recovery_passkeys',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            ...(typeof args[0] === 'string' ? { method: args[0] } : {}),
            ...(args[1] && typeof args[1] === 'object' ? { options: args[1] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.addRecoveryPasskey') {
        return await executeE2ee(
          'desktop_add_recovery_passkey',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            label: args[0],
            ...(typeof args[1] === 'string' ? { method: args[1] } : {}),
            ...(args[2] && typeof args[2] === 'object' ? { options: args[2] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.removeRecoveryPasskey') {
        return await executeE2ee(
          'desktop_remove_recovery_passkey',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            entryId: args[0],
            ...(typeof args[1] === 'string' ? { method: args[1] } : {}),
            ...(args[2] && typeof args[2] === 'object' ? { options: args[2] } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.beginRecoveryReplacement') {
        return await executeE2ee(
          'desktop_begin_recovery_replacement',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {},
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.replaceRecoveryVault') {
        const input =
          args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}
        return await executeE2ee(
          'desktop_replace_recovery_vault',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          input,
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.continueRecoveryReplacement') {
        const input =
          args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}
        return await executeE2ee(
          'desktop_continue_recovery_replacement',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          input,
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.abandonRecoveryReplacement') {
        return await executeE2ee(
          'desktop_abandon_recovery_replacement',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {},
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.inspectRecoveryFile') {
        return await executeE2ee(
          'desktop_inspect_recovery_file',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {},
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
      }
      if (channel === 'e2ee.restoreFromRecoveryFile') {
        const operationId = typeof args[2] === 'string' ? args[2] : undefined
        const restored = await executeE2ee<{
          outcome?: string
          results?: readonly unknown[]
        }>(
          'desktop_restore_from_recovery_file',
          E2EE_ACCOUNT_WORKSPACE_SENTINEL,
          {
            ...(typeof args[0] === 'string' ? { method: args[0] } : {}),
            ...(args[1] && typeof args[1] === 'object' ? { options: args[1] } : {}),
            ...(operationId ? { operationId } : {})
          },
          E2EE_RECOVERY_LONG_TIMEOUT_MS
        )
        if (operationId && restored?.outcome === 'restored' && Array.isArray(restored.results)) {
          for (const result of restored.results) {
            for (const listener of [...e2eeRecoveryProgressListeners]) {
              listener({ operationId, result })
            }
          }
        }
        return restored
      }

      if (channel === 'e2ee.irohReady') {
        return false
      }

      if (channel === 'e2ee.irohPath') {
        return 'none'
      }

      if (channel === 'e2ee.irohCall') {
        throw new Error('e2ee_iroh_unavailable')
      }

      // All remaining `nativeWorkspaceMeta.*` observation/Flock/Roost/Today helper
      // channels stay on Electron Main IPC fallback, as do `e2ee.account` and the legacy
      // `e2ee.*` channels the UI no longer calls.
      return await options.fallbackIpc.invoke(channel, ...args)
    },
    on: (channel, listener) => {
      const stopTerminal = terminalAndFiles.handleOn(channel, listener)
      if (stopTerminal) return stopTerminal
      if (channel === NATIVE_DOC_IPC_CHANNEL) {
        docChannelListeners.add(listener)
        const stopFallback = options.fallbackIpc.on(channel, listener)
        return () => {
          docChannelListeners.delete(listener)
          stopFallback()
        }
      }
      if (channel === E2EE_RECOVERY_PROGRESS_CHANNEL) {
        const cutover = options.getCutoverState()
        if (cutover.enabled && cutover.modules.e2eeRuntime) {
          e2eeRecoveryProgressListeners.add(listener)
          return () => {
            e2eeRecoveryProgressListeners.delete(listener)
          }
        }
      }
      if (channel === E2EE_ACCESS_LOST_CHANNEL || channel === E2EE_SEALING_HELD_CHANNEL) {
        const cutover = options.getCutoverState()
        if (cutover.enabled && cutover.modules.e2eeRuntime) {
          const targetSet =
            channel === E2EE_ACCESS_LOST_CHANNEL
              ? e2eeAccessLostListeners
              : e2eeSealingHeldListeners
          targetSet.add(listener)
          ensureE2eeEventBridge()
          return () => {
            targetSet.delete(listener)
            releaseE2eeEventBridgeIfUnused()
          }
        }
      }
      return options.fallbackIpc.on(channel, listener)
    },
    send: (channel, payload) => {
      if (terminalAndFiles.handleSend(channel, payload)) return
      options.fallbackIpc.send(channel, payload)
    },
    ...(options.fallbackIpc.acquireBridgePort
      ? { acquireBridgePort: (nonce: string) => options.fallbackIpc.acquireBridgePort!(nonce) }
      : {}),
    ...(options.fallbackIpc.subscribeBridgePortReissue
      ? {
          subscribeBridgePortReissue: () => options.fallbackIpc.subscribeBridgePortReissue!()
        }
      : {})
  }
}

export interface RendererAppServerSession {
  readonly client: AppServerBridgeClient
  readonly docBridge: AppServerDocBridgeAdapter
  readonly router: RendererIpcFallback
  dispose(): void
}

let activeRendererBridge: RendererAppServerSession | null = null

export function getRendererAppServerBridge(): RendererAppServerSession | null {
  return activeRendererBridge
}

/**
 * Connects `AppServerBridgeClient` via `window.ipc.acquireBridgePort` only when
 * Main reports the D4-A cutover switch is active. When disabled (default
 * Stable), performs zero work and leaves existing IPC untouched.
 */
export async function initRendererAppServerBridge(
  ipc: RendererIpcFallback | undefined = typeof window !== 'undefined'
    ? (window.ipc as RendererIpcFallback | undefined)
    : undefined
): Promise<RendererAppServerSession | null> {
  if (activeRendererBridge) return activeRendererBridge
  if (!ipc || typeof ipc.acquireBridgePort !== 'function') return null

  let cutover: AppServerCutoverRoutingState | null = null
  try {
    const raw = await ipc.invoke('app.getAppServerCutoverSwitch')
    if (
      raw &&
      typeof raw === 'object' &&
      typeof (raw as { enabled?: unknown }).enabled === 'boolean'
    ) {
      cutover = raw as AppServerCutoverRoutingState
    }
  } catch {
    return null
  }

  if (!cutover?.enabled) {
    return null
  }

  const client = new AppServerBridgeClient()
  try {
    await client.connect((nonce) => ipc.acquireBridgePort!(nonce))
  } catch {
    client.close('connect_failed')
    return null
  }
  const stopReissue = client.enablePortReissue(ipc.subscribeBridgePortReissue)

  let currentState: AppServerCutoverRoutingState = cutover
  client.onFenceUpdated(() => {
    void ipc
      .invoke('app.getAppServerCutoverSwitch')
      .then((next) => {
        if (next && typeof next === 'object') {
          currentState = next as AppServerCutoverRoutingState
        }
      })
      .catch(() => {})
  })

  const docBridge = new AppServerDocBridgeAdapter({
    client,
    isModeActive: () => currentState.enabled && client.isConnected
  })
  const router = createAppServerIpcRouter({
    docBridge,
    fallbackIpc: ipc,
    getCutoverState: () => currentState
  })

  const session: RendererAppServerSession = {
    client,
    docBridge,
    router,
    dispose: () => {
      stopReissue()
      if (activeRendererBridge === session) {
        activeRendererBridge = null
      }
      client.close('renderer_disposed')
    }
  }
  activeRendererBridge = session
  return session
}
