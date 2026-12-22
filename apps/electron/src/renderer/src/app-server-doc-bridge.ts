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

export interface RendererDocOpenResult {
  readonly snapshot?: Uint8Array
  readonly update?: Uint8Array
  close(): Promise<void>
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

function toUint8ArrayView(bytes: Uint8Array): Uint8Array {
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

  constructor(options: AppServerDocBridgeAdapterOptions) {
    this.client = options.client
    this.isModeActive = options.isModeActive ?? (() => this.client.isConnected)
    this.fallback = options.fallback
  }

  get isBridgeActive(): boolean {
    return this.isModeActive() && this.client.isConnected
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

    const close = async (): Promise<void> => {
      stopBinary()
      if (this.client.isConnected) {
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
      if (typeof record.docId !== 'string' || record.docId.length === 0) {
        throw new Error('doc_bridge_missing_receipt')
      }
      if (record.docId !== docId) {
        throw new Error(`doc_bridge_commit_doc_mismatch: expected ${docId}, got ${record.docId}`)
      }
      if (typeof record.workspaceId !== 'string' || record.workspaceId.length === 0) {
        throw new Error('doc_bridge_missing_receipt')
      }
      if (record.workspaceId !== workspaceId) {
        throw new Error(
          `doc_bridge_commit_workspace_mismatch: expected ${workspaceId}, got ${record.workspaceId}`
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

  async executeCommand<TResult = unknown>(command: AppServerClientCommand): Promise<TResult> {
    if (!this.isBridgeActive) {
      if (this.fallback?.requestRpc) {
        return await this.fallback.requestRpc<TResult>(METHOD_CLIENT_EXECUTE, { command })
      }
      throw new Error('app_server_doc_bridge_inactive')
    }
    return await this.client.request<TResult>(METHOD_CLIENT_EXECUTE, { command })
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
      if (this.isBridgeActive) {
        void this.client.request(METHOD_CLIENT_SUBSCRIBE_EVENTS, {}).catch(() => {})
      }
    }
    return () => {
      this.eventListeners.delete(listener)
      if (this.eventListeners.size === 0) {
        this.stopNotifications?.()
        this.stopNotifications = null
        if (this.isBridgeActive) {
          void this.client.request(METHOD_CLIENT_UNSUBSCRIBE_EVENTS, {}).catch(() => {})
        }
      }
    }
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
  'legacyDocState',
  'needsLegacyDoc',
  'importLegacyDoc',
  'syncShortcutRoom'
])

const E2EE_BRIDGE_ALLOWED_METHODS = new Set([
  'status',
  'refresh',
  'ledgerView',
  'managementState',
  'recentAccountSecurityEvents'
])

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
export function createAppServerIpcRouter(options: {
  readonly docBridge: AppServerDocBridgeAdapter
  readonly fallbackIpc: RendererIpcFallback
  readonly getCutoverState: () => AppServerCutoverRoutingState
}): RendererIpcFallback {
  const workspaceDocOwners = new Map<string, 'main' | 'app-server'>()
  const mainLegacyDocs = new Set<string>()
  const openDocBackends = new Map<
    string,
    { backend: 'main' | 'app-server'; observations: Set<string>; anonCount: number }
  >()
  const observationDocs = new Map<string, string>()
  const activeDocSessions = new Map<string, () => Promise<void>>()
  const docChannelListeners = new Set<(payload: unknown) => void>()

  const docOwnerKey = (workspaceId: string, docId: string): string => `${workspaceId}\0${docId}`

  const resolveDocBackend = (workspaceId: string, docId: string): 'main' | 'app-server' => {
    const key = docOwnerKey(workspaceId, docId)
    const active = openDocBackends.get(key)
    if (active) return active.backend
    const owner = workspaceDocOwners.get(workspaceId)
    if (owner !== 'app-server' || mainLegacyDocs.has(key)) {
      if (owner === undefined) workspaceDocOwners.set(workspaceId, 'main')
      return 'main'
    }
    return 'app-server'
  }

  const trackOpenDoc = (
    key: string,
    backend: 'main' | 'app-server',
    observationId?: string
  ): void => {
    let entry = openDocBackends.get(key)
    if (!entry) {
      entry = { backend, observations: new Set(), anonCount: 0 }
      openDocBackends.set(key, entry)
    }
    if (observationId) {
      entry.observations.add(observationId)
      observationDocs.set(observationId, key)
    } else {
      entry.anonCount += 1
    }
  }

  const untrackOpenDoc = (key: string, observationId?: string): void => {
    const entry = openDocBackends.get(key)
    if (!entry) return
    if (observationId) {
      entry.observations.delete(observationId)
      observationDocs.delete(observationId)
    } else if (entry.anonCount > 0) {
      entry.anonCount -= 1
    }
    if (entry.observations.size === 0 && entry.anonCount === 0) {
      openDocBackends.delete(key)
    }
  }

  const untrackObservation = (observationId: string): void => {
    const key = observationDocs.get(observationId)
    if (key) untrackOpenDoc(key, observationId)
  }

  const emitDocChannelEvent = (payload: unknown): void => {
    for (const listener of [...docChannelListeners]) {
      listener(payload)
    }
  }

  return {
    get nativeWorkspaceMeta(): boolean {
      // Metadata, Flock, Roost, and Today helpers still rely on Electron Main's
      // native IPC. Report unavailable unless Main exposes native workspace meta.
      return Boolean(options.fallbackIpc.nativeWorkspaceMeta)
    },
    async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
      const cutover = options.getCutoverState()
      const mod = resolveCutoverModuleForIpcChannel(channel)
      if (!cutover.enabled || !mod || !cutover.modules[mod] || !options.docBridge.isBridgeActive) {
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
        const { reply } = await options.docBridge.executeCommand<{
          reply: { data: { workspaceId: string; activeWorkspace: string | null } }
        }>({ domain: 'workspace', action: 'status', workspace_id: workspaceId })
        if (reply.data.workspaceId !== workspaceId) {
          throw new Error('app_server_workspace_mismatch')
        }
        const available = await options.fallbackIpc.invoke(channel, ...args)
        if (available === true && !workspaceDocOwners.has(workspaceId)) {
          workspaceDocOwners.set(
            workspaceId,
            reply.data.activeWorkspace === workspaceId ? 'app-server' : 'main'
          )
        }
        return available
      }

      if (channel === 'nativeWorkspaceMeta.legacyDocState') {
        const input = (args[0] ?? {}) as { workspaceId?: string; docId?: string }
        const workspaceId = extractWorkspaceIdArg(input)
        const docId = typeof input.docId === 'string' && input.docId.trim() ? input.docId : ''
        const state = await options.fallbackIpc.invoke(channel, ...args)
        if ((state === 'needs-import' || state === 'already-imported') && workspaceId && docId) {
          mainLegacyDocs.add(docOwnerKey(workspaceId, docId))
        }
        return state
      }

      if (channel === 'nativeWorkspaceMeta.needsLegacyDoc') {
        const input = (args[0] ?? {}) as { workspaceId?: string; docId?: string }
        const workspaceId = extractWorkspaceIdArg(input)
        const docId = typeof input.docId === 'string' && input.docId.trim() ? input.docId : ''
        const state = await options.fallbackIpc.invoke(
          'nativeWorkspaceMeta.legacyDocState',
          ...args
        )
        if ((state === 'needs-import' || state === 'already-imported') && workspaceId && docId) {
          mainLegacyDocs.add(docOwnerKey(workspaceId, docId))
        }
        return state === 'needs-import'
      }

      if (channel === 'nativeWorkspaceMeta.importLegacyDoc') {
        const input = (args[0] ?? {}) as { workspaceId?: string; docId?: string }
        const workspaceId = extractWorkspaceIdArg(input)
        const docId = typeof input.docId === 'string' && input.docId.trim() ? input.docId : ''
        const result = await options.fallbackIpc.invoke(channel, ...args)
        if (result === 'imported' && workspaceId && docId) {
          mainLegacyDocs.add(docOwnerKey(workspaceId, docId))
        }
        return result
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
        if (!workspaceId || !docId) {
          return await options.fallbackIpc.invoke(channel, ...args)
        }
        const key = docOwnerKey(workspaceId, docId)
        const backend = resolveDocBackend(workspaceId, docId)
        if (backend === 'main') {
          const result = await options.fallbackIpc.invoke(channel, ...args)
          if (input.observationId) {
            trackOpenDoc(key, 'main', input.observationId)
          }
          return result
        }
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
        let closed = false
        const close = async (): Promise<void> => {
          if (closed) return
          closed = true
          untrackOpenDoc(key, input.observationId)
          await handle.close()
        }
        trackOpenDoc(key, 'app-server', input.observationId)
        if (input.observationId) {
          activeDocSessions.set(input.observationId, close)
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
        if (!workspaceId || !docId || !input.updates) {
          return await options.fallbackIpc.invoke(channel, ...args)
        }
        if (resolveDocBackend(workspaceId, docId) === 'main') {
          return await options.fallbackIpc.invoke(channel, ...args)
        }
        await options.docBridge.applyLocalUpdate({ workspaceId, docId }, input.updates)
        return { ok: true }
      }

      if (channel === 'nativeWorkspaceMeta.release') {
        const input = (args[0] ?? {}) as { observationId?: string }
        const closer = input.observationId ? activeDocSessions.get(input.observationId) : undefined
        if (closer && input.observationId) {
          activeDocSessions.delete(input.observationId)
          await closer()
          return
        }
        try {
          return await options.fallbackIpc.invoke(channel, ...args)
        } finally {
          if (input.observationId) untrackObservation(input.observationId)
        }
      }

      // All remaining `nativeWorkspaceMeta.*` observation/Flock/Roost/Today helper
      // channels and the five `e2ee.*` read channels stay on Electron Main IPC
      // fallback rather than emitting unsupported domains/actions or mismatched
      // DTOs (`lody-app-server` lacks handlers for `refresh`, `ledgerView`,
      // `managementState`, and `recentAccountSecurityEvents`, and its
      // `e2ee/status` returns app-server projection JSON rather than Desktop
      // `E2eeRuntimeStatus` against a separate custody store).
      return await options.fallbackIpc.invoke(channel, ...args)
    },
    on: (channel, listener) => {
      if (channel === NATIVE_DOC_IPC_CHANNEL) {
        docChannelListeners.add(listener)
        const stopFallback = options.fallbackIpc.on(channel, listener)
        return () => {
          docChannelListeners.delete(listener)
          stopFallback()
        }
      }
      return options.fallbackIpc.on(channel, listener)
    },
    send: (channel, payload) => options.fallbackIpc.send(channel, payload),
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
