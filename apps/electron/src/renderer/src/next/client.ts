import {
  JSONRPC_ERROR_CODES,
  METHOD_CLIENT_EXECUTE,
  METHOD_SCOPE_INVALIDATED,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH
} from '@lody/shared/app-server-wire'
import {
  AppServerBridgeClient,
  BridgePortClosedError,
  BridgeRpcClientError
} from '../app-server-bridge-client'
import initialize, { NextClient, NextTransport } from './generated/lody_next_wasm.js'
import moduleUrl from './generated/lody_next_wasm_bg.wasm?url&inline'
import type { SessionGroup, SessionSort, SessionRowDetail, MessageRowDetail } from './helpers'
import type { SessionAction, SessionActionResult } from './session-actions'
import type { ComposeMode, QueueListPage } from './send-mode'
import {
  isValidQueueId,
  isValidQueueVersion,
  parseQueueEditCancelResult,
  parseQueueEditSaveResult,
  parseQueueEditStartResult,
  validateQueueEditText,
  type QueueEditCancelResult,
  type QueueEditSaveResult,
  type QueueEditStartResult
} from './queue-edit'
import { chooseProject } from './choose-project'
import { providerApi } from './provider-api'
import { projectsApi } from './projects-api'
import { agentsApi } from './agents-api'
import { filesApi } from './files-api'
import { terminalApi } from './terminal-api'
import { goalsApi } from './goals-api'
import { scheduleApi } from './schedule-api'
import { interactionApi } from './interaction-api'
import { composerApi } from './composer-api'
import { draftApi } from './draft-api'
import { blocksApi } from './blocks-api'
import { pendingApi } from './pending-api'
import { attachmentsApi, type AttachmentDescriptor } from './attachment-api'
import { sanitizeQuotesForWire, type Quote } from './quotes'
import type { ConnectionState, ConnectionStatus } from './connection-status'
import { fetchDiagnosticsSummary } from './diagnostics-api'
import { applyPageAppend, hasStableWatchProgress, type PageAppend } from './append-page'
import { closeWatchWithRetry } from './notifications'

export type BadgeRowDetail = {
  kind: 'badge'
  unread: number
  waiting: number
}
export type Query =
  | { kind: 'badge'; workspaceId: string }
  | { kind: 'session'; workspaceId: string; sessionId: string }
  | { kind: 'history'; workspaceId: string; sessionId: string; projection: 'messages' }
  | {
      kind: 'sessions'
      workspaceId: string
      filter: {
        search: string
        archived: boolean
        projectId?: string
        machineId?: string
        status?: string
        unreadOnly?: boolean
      }
      sort: SessionSort
      group: SessionGroup
    }
export type Row = {
  id: string
  body: string
  version: number
  detail?: SessionRowDetail | MessageRowDetail | BadgeRowDetail | { kind: 'unavailable' }
}
export type Page = {
  items: Row[]
  revision: number
  before: string | null
  after: string | null
  coverage: 'partial' | 'complete'
}
type Position = 'tail' | { anchor: string } | { before: string } | { after: string }
type Call = { id: number; method: string; params: unknown }
type Notice = { method: string; params?: Record<string, unknown> }
type View = {
  page: (page: Page) => void
  error: (error: Error) => void
  progressed?: () => void
  last?: Page
  ready?: boolean
  buffered?: Notice[]
}
type Applied = {
  page?: Page
  append?: PageAppend
  ack?: { method: string; params: unknown }
  refresh?: Call
  invalidated?: boolean
  closed?: boolean
}
type RawAttachResult = {
  scopeId: number
  workspaceId: string
  machineId: string
  userId: string
  capabilities?: {
    pageReplace?: boolean
    inputSubmit?: boolean
    turnStop?: boolean
    inputReceipt?: boolean
  }
}
type Access = {
  scopeId: number
  workspaceId: string
  machineId: string
  userId: string
  pageReplace?: boolean
  inputSubmit?: boolean
  turnStop?: boolean
  inputReceipt?: boolean
}
const budget = 65536
const MAX_BUFFERED_NOTICES_PER_WATCH = 128

// The file:// renderer can load no code from the network. Vite includes the
// bytes in this build only. Initialization is shared inside one window.
let loading: Promise<unknown> | undefined
function wasm() {
  if (!loading) {
    const binary = atob(moduleUrl.slice(moduleUrl.indexOf(',') + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    loading = initialize({ module_or_path: bytes }).catch((error: unknown) => {
      loading = undefined
      throw error
    })
  }
  return loading
}

function mapRpcErrorCode(error: BridgeRpcClientError): string | undefined {
  if (typeof error.data === 'object' && error.data !== null && !Array.isArray(error.data)) {
    const dataCode = (error.data as { code?: unknown }).code
    if (typeof dataCode === 'string' && dataCode.length > 0) {
      return dataCode
    }
  }
  switch (error.code) {
    case JSONRPC_ERROR_CODES.UNAUTHORIZED:
    case JSONRPC_ERROR_CODES.FORBIDDEN:
      return 'unauthorized'
    case JSONRPC_ERROR_CODES.BUSY:
      return 'busy'
    case JSONRPC_ERROR_CODES.CONFLICT:
      return 'stale'
    case JSONRPC_ERROR_CODES.UNAVAILABLE:
      return 'unconfirmed'
    case JSONRPC_ERROR_CODES.PAYLOAD_TOO_LARGE:
      return 'budgetTooSmall'
    case JSONRPC_ERROR_CODES.NOT_FOUND:
      return 'gap'
    case JSONRPC_ERROR_CODES.CANCELLED:
      return 'cancelled'
    case JSONRPC_ERROR_CODES.INVALID_REQUEST:
    case JSONRPC_ERROR_CODES.INVALID_PARAMS:
      return 'invalidRequest'
    case JSONRPC_ERROR_CODES.METHOD_NOT_FOUND:
      return 'unsupported'
    default:
      return undefined
  }
}

function asError(reason: unknown): Error {
  if (reason instanceof BridgeRpcClientError) {
    const mapped = mapRpcErrorCode(reason)
    if (mapped) return new Error(mapped, { cause: reason })
  }
  return reason instanceof Error ? reason : new Error(String(reason))
}

export type DisconnectReason = 'lost' | 'revoked' | 'failed'
export type TransportSnapshot = {
  generation: number
  phase: ConnectionState
  reason: DisconnectReason | null
}
export type Transport = Awaited<ReturnType<typeof createTransport>>

/** Thin JS shell over the portable `lody-client-sdk::transport::Transport`. */
export async function createTransport() {
  await wasm()
  let inner: NextTransport | undefined = new NextTransport()
  const listeners = new Set<(snapshot: TransportSnapshot) => void>()
  let snapshot: TransportSnapshot = { generation: 0, phase: 'disconnected', reason: null }

  function sync(): TransportSnapshot {
    if (inner) {
      snapshot = Object.freeze(JSON.parse(inner.state()) as TransportSnapshot)
    }
    return snapshot
  }

  function emit(): void {
    const current = sync()
    for (const listener of listeners) listener(current)
  }

  sync()
  return {
    state: () => snapshot,
    watch(listener: (state: TransportSnapshot) => void): () => void {
      if (inner) listeners.add(listener)
      listener(snapshot)
      return () => {
        listeners.delete(listener)
      }
    },
    // Compare before crossing Wasm so JS numbers cannot wrap to a live u32.
    isCurrent: (generation: number) =>
      generation === snapshot.generation && (inner?.is_current(generation) ?? false),
    reconnect(): number | null {
      if (!inner) return null
      const next = inner.reconnect()
      if (next !== undefined && next !== null) {
        emit()
        return next
      }
      return null
    },
    connected(generation: number): boolean {
      if (!inner || generation !== snapshot.generation) return false
      const changed = inner.connected(generation)
      if (changed) emit()
      return changed
    },
    disconnect(generation: number, reason: DisconnectReason): boolean {
      if (!inner || generation !== snapshot.generation) return false
      const changed = inner.disconnect(generation, reason)
      if (changed) emit()
      return changed
    },
    dispose(): void {
      if (!inner) return
      const current = snapshot
      if (current.phase !== 'disconnected') {
        inner.disconnect(current.generation, 'lost')
        sync()
      }
      inner.free()
      inner = undefined
      listeners.clear()
    }
  }
}

export type Client = Awaited<ReturnType<typeof connect>>

export async function connect(
  onDisconnect: (reason: 'lost' | 'revoked') => void,
  attempt?: {
    generation: number
    isCurrent: (generation: number) => boolean
    disconnect: (generation: number, reason: DisconnectReason) => boolean
    signal: AbortSignal
  }
) {
  const ipc = window.ipc
  const acquire = ipc?.acquireBridgePort
  if (!acquire) throw new Error('Desktop bridge unavailable')
  await wasm()
  if (attempt?.signal.aborted || (attempt && !attempt.isCurrent(attempt.generation))) {
    throw new Error('stale')
  }
  const bridge = new AppServerBridgeClient({ defaultRequestTimeoutMs: 15000 })
  const views = new Map<number, View>()
  const closeAbort = new AbortController()
  let sdk: NextClient | undefined
  let attached = false
  let closed = false
  let cancelPendingWait: ((error: Error) => void) | undefined
  function dispose() {
    if (closed) return
    closed = true
    closeAbort.abort()
    attempt?.signal.removeEventListener('abort', dispose)
    views.clear()
    const cancel = cancelPendingWait
    cancelPendingWait = undefined
    cancel?.(new BridgePortClosedError('closed'))
    sdk?.free()
    sdk = undefined
    bridge.close()
    attempt?.disconnect(attempt.generation, 'lost')
  }
  const revoked = new AbortController()
  function disconnect(reason?: unknown) {
    if (closed) return
    const normalized: DisconnectReason =
      reason === 'revoked' ? 'revoked' : reason === 'failed' ? 'failed' : 'lost'
    if (normalized === 'revoked') revoked.abort()
    const sealed = attempt ? attempt.disconnect(attempt.generation, normalized) : true
    dispose()
    // Deliver explicit revocation even while the current valid generation is still attaching.
    if (sealed && (attached || normalized === 'revoked')) {
      onDisconnect(normalized === 'revoked' ? 'revoked' : 'lost')
    }
  }
  function waitOrCancel(ms: number): Promise<void> {
    if (closed) return Promise.reject(new BridgePortClosedError('closed'))
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cancelPendingWait = undefined
        resolve()
      }, ms)
      cancelPendingWait = (error) => {
        clearTimeout(timer)
        cancelPendingWait = undefined
        reject(error)
      }
    })
  }
  async function canonicalRequest<T>(
    method: string,
    params: unknown,
    options?: { id?: number; control?: boolean }
  ): Promise<T> {
    if (closed) throw new Error('closed')
    let result: T
    try {
      result = await bridge.request<T>(method, params, options)
    } catch (error) {
      if (error instanceof BridgePortClosedError) disconnect()
      throw asError(error)
    }
    if (closed) throw new Error('closed')
    return result
  }
  async function invoke<T>(action: string, payload: unknown) {
    if (closed) throw new Error('closed')
    let result: { reply: { data: { value: T; error?: string } } }
    try {
      result = await bridge.request<{ reply: { data: { value: T; error?: string } } }>(
        METHOD_CLIENT_EXECUTE,
        {
          command: {
            domain: 'extended',
            namespace: 'desktopWorkspace',
            schema_version: 1,
            action,
            payload
          }
        }
      )
    } catch (error) {
      if (error instanceof BridgePortClosedError) disconnect()
      throw asError(error)
    }
    if (closed) throw new Error('closed')
    const data = result.reply.data
    if (data.error) throw new Error(data.error)
    return data.value
  }
  let access: Access
  try {
    attempt?.signal.addEventListener('abort', dispose, { once: true })
    // Main only forwards changed account/workspace fences to affected windows.
    bridge.onFenceUpdated(() => disconnect('revoked'))
    bridge.onError(disconnect)
    bridge.enablePortReissue(ipc.subscribeBridgePortReissue)
    await bridge.connect(acquire, 8000)
    if (closed) throw new BridgePortClosedError('closed')
    await new Promise<void>((resolve, reject) => {
      let started = false
      let stopReady: (() => void) | undefined
      const cleanup = (): void => {
        clearTimeout(deadline)
        cancelPendingWait = undefined
      }
      const deadline = setTimeout(() => {
        cleanup()
        stopReady?.()
        reject(new Error('Bridge not ready'))
      }, 10000)
      cancelPendingWait = (error) => {
        cleanup()
        stopReady?.()
        reject(error)
      }
      stopReady = bridge.onReady(() => {
        if (started) {
          disconnect()
          return
        }
        started = true
        cleanup()
        resolve()
      })
      if (closed) {
        cleanup()
        stopReady()
        reject(new BridgePortClosedError('closed'))
      }
    })
    // The port may become ready before the local Agent has mounted its
    // workspace. Retry this idempotent attach only, never a submission.
    let grant: Access | undefined
    for (const delay of [0, 100, 250, 500, 1000, 2000]) {
      if (delay) await waitOrCancel(delay)
      if (closed) throw new Error('closed')
      try {
        const raw = await canonicalRequest<RawAttachResult>(METHOD_WORKSPACE_ATTACH, {})
        const caps = raw.capabilities
        grant = {
          scopeId: raw.scopeId,
          workspaceId: raw.workspaceId,
          machineId: raw.machineId,
          userId: raw.userId,
          pageReplace: caps?.pageReplace,
          inputSubmit: caps?.inputSubmit,
          turnStop: caps?.turnStop,
          inputReceipt: caps?.inputReceipt
        }
        break
      } catch (error) {
        const code = asError(error).message
        if (code === 'unauthorized') {
          disconnect('revoked')
          throw error
        }
        if (code !== 'busy') throw error
      }
    }
    if (!grant) throw new Error('Workspace not ready')
    if (attempt && !attempt.isCurrent(attempt.generation)) throw new Error('stale')
    access = grant
    sdk = new NextClient(
      access.scopeId,
      access.inputSubmit === true,
      access.inputReceipt === true,
      access.turnStop === true
    )
    attached = true
  } catch (error) {
    if (!revoked.signal.aborted) {
      attempt?.disconnect(attempt.generation, 'failed')
    }
    dispose()
    throw error
  }
  const { workspaceId, machineId } = access
  function current(): NextClient {
    if (!sdk || closed) throw new Error('closed')
    return sdk
  }
  function failCall(id: number) {
    if (closed || !sdk) return
    sdk.fail(id)
  }
  const call = <T>(action: string, data: unknown) => invoke<T>(action, { workspaceId, data })
  const target = (sessionId: string) => ({ workspaceId, machineId, sessionId })
  async function command(request: Call): Promise<string> {
    try {
      const raw = await canonicalRequest<Record<string, unknown>>(request.method, request.params, {
        id: request.id,
        control: request.method === METHOD_TURN_STOP
      })
      const reply = { id: request.id, ...raw }
      return JSON.parse(current().finish(request.id, JSON.stringify(reply))) as string
    } catch (error) {
      failCall(request.id)
      throw asError(error)
    }
  }
  function close(id: number) {
    const view = views.get(id)
    if (!view) return
    views.delete(id)
    view.buffered = undefined
    if (sdk && !closed) {
      sdk.close(id)
    }
    if (!closed)
      void closeWatchWithRetry(
        () => canonicalRequest(METHOD_WATCH_CLOSE, { watchId: id }, { control: true }),
        closeAbort.signal,
        (error) => error instanceof BridgePortClosedError,
        () => disconnect(),
        (code, attempts) => console.warn('Desktop Next watch close incomplete', { code, attempts })
      )
  }
  async function receive(request: Call): Promise<Page> {
    try {
      const raw = await canonicalRequest<unknown>(request.method, request.params, {
        id: request.id
      })
      if (closed || !sdk) throw new Error('closed')
      return JSON.parse(current().receive(JSON.stringify({ id: request.id, result: raw }))) as Page
    } catch (error) {
      failCall(request.id)
      throw asError(error)
    }
  }
  async function receiveRefresh(request: Call): Promise<Page | null> {
    try {
      const raw = await canonicalRequest<unknown>(request.method, request.params, {
        id: request.id
      })
      if (closed || !sdk) throw new Error('closed')
      return JSON.parse(
        current().receive_refresh(JSON.stringify({ id: request.id, result: raw }))
      ) as Page | null
    } catch (error) {
      failCall(request.id)
      throw asError(error)
    }
  }
  async function publish(
    id: number,
    request: Call,
    cancelled?: () => boolean,
    onRegistered?: () => void
  ) {
    const view = views.get(id)
    if (!view || closed) return
    const page = await receive(request)
    if (closed || views.get(id) !== view) return
    onRegistered?.()
    if (closed || cancelled?.() || views.get(id) !== view) return
    view.last = page
    view.page(page)
    if (closed || cancelled?.() || views.get(id) !== view) return
    while (
      !closed &&
      !cancelled?.() &&
      views.get(id) === view &&
      view.buffered &&
      view.buffered.length > 0
    ) {
      const queued = view.buffered.shift()
      if (queued) await change(queued, true)
    }
    if (!closed && !cancelled?.() && views.get(id) === view) {
      view.ready = true
      view.buffered = undefined
    }
  }
  async function change(notice: Notice, bypassBuffer = false) {
    if (closed) return
    const id =
      notice.method === METHOD_VIEW_CHANGED && typeof notice.params?.watchId === 'number'
        ? notice.params.watchId
        : undefined
    const view = id === undefined ? undefined : views.get(id)
    if (notice.method === METHOD_VIEW_CHANGED) {
      if (id === undefined || !view) return
      if (!bypassBuffer && !view.ready) {
        const buffer = view.buffered ?? (view.buffered = [])
        if (buffer.length >= MAX_BUFFERED_NOTICES_PER_WATCH) {
          close(id)
          view.error(new Error('gap'))
          return
        }
        buffer.push(notice)
        return
      }
    }
    try {
      const applied = JSON.parse(current().notice(JSON.stringify(notice))) as Applied
      if (applied.invalidated) {
        disconnect('revoked')
        return
      }
      if (id === undefined || !view || closed || views.get(id) !== view) return
      if (applied.closed) {
        views.delete(id)
        view.buffered = undefined
        if (sdk && !closed) sdk.close(id)
        view.error(new Error('closed'))
        return
      }
      const prevRevision = view.last?.revision
      let refreshed = false
      let deliveredDelta = false
      if (applied.refresh) {
        const refreshedPage = await receiveRefresh(applied.refresh)
        if (closed || views.get(id) !== view) return
        if (refreshedPage !== null) {
          view.last = refreshedPage
          view.page(refreshedPage)
          refreshed = true
        }
      }
      if (applied.page !== undefined && applied.append !== undefined) {
        throw new Error('gap')
      }
      if (applied.page !== undefined) {
        view.last = applied.page
        view.page(applied.page)
        deliveredDelta = true
      } else if (applied.append !== undefined) {
        const next = applyPageAppend(view.last, applied.append)
        view.last = next
        view.page(next)
        deliveredDelta = true
      }
      if (closed || views.get(id) !== view) return
      let confirmed = refreshed && !deliveredDelta
      if (applied.ack && applied.ack.method === METHOD_VIEW_ACK) {
        bridge.notify(METHOD_VIEW_ACK, applied.ack.params, { control: true })
        if (closed || views.get(id) !== view) return
        confirmed = true
      }
      if (hasStableWatchProgress(prevRevision, view.last?.revision, confirmed)) {
        view.progressed?.()
      }
    } catch (error) {
      if (closed) return
      if (error instanceof BridgePortClosedError) {
        disconnect()
        return
      }
      if (id !== undefined && view && views.get(id) === view) {
        close(id)
        view.error(asError(error))
      } else if (id === undefined) {
        disconnect()
      }
    }
  }
  bridge.onNotification(({ method, params }) => {
    if (method === METHOD_VIEW_CHANGED || method === METHOD_SCOPE_INVALIDATED) {
      void change({ method, params } as Notice).catch(disconnect)
    }
  })
  return {
    workspaceId,
    machineId,
    userId: access.userId,
    proposals: <T>(data: unknown) => call<T>('nextProposals', data),
    assets: <T>(data: unknown) => call<T>('nextAssets', data),
    automation: <T>(data: unknown) => call<T>('nextAutomation', data),
    relations: <T>(data: unknown) => call<T>('nextRelations', data),
    inbox: <T>(data: unknown) => call<T>('nextInbox', data),
    doc: <T>(data: unknown) => call<T>('nextDoc', data),
    catalog: <T>(data: unknown) => call<T>('nextCatalog', data),
    preferences: <T>(data: unknown) => call<T>('nextPreferences', data),
    repository: <T>(data: unknown) => call<T>('nextRepository', data),
    diff: <T>(data: unknown) => call<T>('nextDiff', data),
    branch: <T>(data: unknown) => call<T>('nextBranch', data),
    organize: <T>(data: unknown) => call<T>('nextManage', data),
    search: <T>(data: unknown) => call<T>('nextSearch', data),
    rewrite: <T>(data: unknown) => call<T>('nextRewrite', data),
    bots: <T>(data: unknown) => call<T>('nextBots', data),
    workflow: <T>(data: unknown) => call<T>('nextWorkflow', data),
    revoked: revoked.signal,
    dispose,
    projects: projectsApi(call),
    chooseProject: () => chooseProject(call),
    agents: agentsApi(call),
    provider: providerApi(call),
    files: filesApi(call),
    terminal: terminalApi(call),
    goals: goalsApi(call),
    schedule: scheduleApi(call),
    interaction: interactionApi(call),
    blocks: blocksApi(call),
    drafts: draftApi(call),
    composer: composerApi(call),
    pending: pendingApi(call),
    attachments: attachmentsApi(call),
    status: () => call<ConnectionStatus>('nextStatus', {}),
    diagnostics: () => fetchDiagnosticsSummary(call),
    manage: (request: SessionAction) => call<SessionActionResult>('nextManage', request),
    queueList: (sessionId: string, after?: string) =>
      call<QueueListPage>('nextQueue', { sessionId, action: 'list', after }),
    withdraw: (sessionId: string, queueItemId: string, inputId: string) =>
      call<boolean>('nextQueue', { sessionId, action: 'withdraw', queueItemId, inputId }),
    sendQueued: (sessionId: string, queueItemId: string, inputId: string) =>
      call<boolean>('nextQueue', { sessionId, action: 'send', queueItemId, inputId }),
    moveQueued: (
      sessionId: string,
      queueItemId: string,
      inputId: string,
      beforeQueueItemId: string | null
    ) =>
      call<boolean>('nextQueue', {
        sessionId,
        action: 'move',
        queueItemId,
        inputId,
        beforeQueueItemId
      }),
    queueEditStart: async (
      sessionId: string,
      queueItemId: string,
      inputId: string
    ): Promise<QueueEditStartResult> => {
      if (!isValidQueueId(sessionId) || !isValidQueueId(queueItemId) || !isValidQueueId(inputId)) {
        throw new Error('invalidRequest')
      }
      const parsed = parseQueueEditStartResult(
        await call<unknown>('nextQueue', {
          sessionId,
          action: 'editStart',
          queueItemId,
          inputId
        }),
        { queueItemId, inputId }
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },
    queueEditSave: async (
      sessionId: string,
      queueItemId: string,
      inputId: string,
      editToken: string,
      expectedVersion: string,
      text: string,
      hasAttachments: boolean
    ): Promise<QueueEditSaveResult> => {
      if (
        !isValidQueueId(sessionId) ||
        !isValidQueueId(queueItemId) ||
        !isValidQueueId(inputId) ||
        !isValidQueueId(editToken) ||
        !isValidQueueVersion(expectedVersion)
      ) {
        throw new Error('invalidRequest')
      }
      if (!validateQueueEditText(text, hasAttachments).ok) {
        throw new Error('invalidRequest')
      }
      const parsed = parseQueueEditSaveResult(
        await call<unknown>('nextQueue', {
          sessionId,
          action: 'editSave',
          queueItemId,
          inputId,
          editToken,
          expectedVersion,
          text
        }),
        { queueItemId, inputId }
      )
      if (!parsed || parsed.text !== text || parsed.hasAttachments !== hasAttachments) {
        throw new Error('unconfirmed')
      }
      return parsed
    },
    queueEditCancel: async (
      sessionId: string,
      queueItemId: string,
      inputId: string,
      editToken: string
    ): Promise<QueueEditCancelResult> => {
      if (
        !isValidQueueId(sessionId) ||
        !isValidQueueId(queueItemId) ||
        !isValidQueueId(inputId) ||
        !isValidQueueId(editToken)
      ) {
        throw new Error('invalidRequest')
      }
      const parsed = parseQueueEditCancelResult(
        await call<unknown>('nextQueue', {
          sessionId,
          action: 'editCancel',
          queueItemId,
          inputId,
          editToken
        }),
        { queueItemId, inputId }
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },
    choices: (kind: 'project' | 'agent', after?: string) =>
      call<{ items: { id: string; name: string }[]; next: string | null }>('nextChoices', {
        kind,
        after
      }),
    create: (title: string, projectId: string, agentConfigId: string, sessionId: string) =>
      call<string>('nextNew', { title, projectId, agentConfigId, sessionId }),
    // A view owns its pending open, retry timer and server lease. Reopening a
    // read never replays an input. A cancelled open is released after its
    // reply, so watch/close cannot race ahead of the server registering the id.
    watch(query: Query, rows: number, page: View['page'], error: View['error']) {
      let stopped = false
      let release: (() => void) | undefined
      let retry: ReturnType<typeof setTimeout> | undefined
      let retries = 0
      function open() {
        if (closed || stopped) return
        let request: Call
        try {
          request = JSON.parse(
            current().watch(
              JSON.stringify({
                query,
                window: { at: 'tail', rows, bytes: budget },
                push: { frames: 1, bytes: budget, ...(access.pageReplace ? { replace: true } : {}) }
              })
            )
          ) as Call
        } catch (reason) {
          error(asError(reason))
          return
        }
        const id = request.id
        let ended = false
        function failed(reason: unknown) {
          if (ended) return
          ended = true
          close(id)
          if (stopped || closed) return
          const cause = asError(reason)
          if (
            retries < 2 &&
            ['busy', 'unconfirmed', 'gap', 'stale'].includes(cause.message.toLowerCase())
          ) {
            retry = setTimeout(open, 100 * 4 ** retries++)
          } else {
            error(cause)
          }
        }
        views.set(id, {
          page: (value) => {
            if (!stopped) page(value)
          },
          error: failed,
          progressed: () => {
            if (!stopped && !closed && !ended) retries = 0
          },
          ready: false,
          buffered: []
        })
        const bindRelease = () => {
          if (stopped || closed || ended) close(id)
          else release = () => close(id)
        }
        void publish(id, request, () => stopped, bindRelease).catch(failed)
      }
      open()
      return () => {
        stopped = true
        clearTimeout(retry)
        release?.()
      }
    },
    async read(query: Query, at: Position, rows: number) {
      const request = JSON.parse(
        current().read(JSON.stringify({ query, window: { at, rows, bytes: budget } }))
      ) as Call
      return receive(request)
    },
    async send(
      sessionId: string,
      inputId: string,
      text: string,
      mode: ComposeMode = { mode: 'send' },
      attachments?: readonly AttachmentDescriptor[],
      quotes?: readonly Quote[]
    ) {
      let request: Call
      try {
        const payload: Record<string, unknown> = {
          target: target(sessionId),
          ...mode,
          inputId,
          text
        }
        if (attachments && attachments.length > 0) {
          payload.attachments = attachments.map((a) => ({
            kind: a.kind,
            fileName: a.fileName,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes
          }))
        }
        const wireQuotes = sanitizeQuotesForWire(quotes)
        if (wireQuotes) {
          payload.quotes = wireQuotes
        }
        request = JSON.parse(current().submit(JSON.stringify(payload))) as Call
      } catch (reason) {
        // The SDK rejected the frame before any IPC. Keep the draft editable
        // without asking for a receipt that cannot exist.
        return asError(reason).message === 'budgetTooSmall' ? 'tooLarge' : 'rejected'
      }
      return command(request)
    },
    async stop(sessionId: string, turnId: string) {
      const request = current().stop(
        JSON.stringify({ target: target(sessionId), expectedTurnId: turnId })
      )
      if ((await command(JSON.parse(request) as Call)) !== 'applied') throw new Error('stale')
    },
    async lookup(sessionId: string, inputId: string) {
      const request = current().lookup(JSON.stringify({ target: target(sessionId), inputId }))
      return command(JSON.parse(request) as Call)
    },
    body: (sessionId: string, id: string, version: number, offset: number) =>
      call<{ text: string; more: boolean }>('nextBody', { sessionId, id, version, offset })
  }
}
