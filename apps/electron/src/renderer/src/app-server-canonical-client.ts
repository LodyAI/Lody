import {
  METHOD_CALL_CANCEL,
  METHOD_SCOPE_INVALIDATED,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH
} from '@lody/shared/app-server-wire'
import type {
  CanonicalWatchHandle,
  NextRangeResult,
  NextSessionFactsResult,
  NextTurnOrdering
} from '@lody/components/providers/canonical-next-history-reader'
import type { BridgeNotificationEvent } from './app-server-bridge-client'
import {
  CanonicalClientError,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_WATCH_PUSH_BYTES,
  MAX_BUFFERED_NOTICES_PER_WATCH,
  assertExpectedScope,
  createAbortError,
  isPlainRecord,
  isValidU32Id,
  parseJsonCall,
  toCanonicalError,
  type ActiveWatchEntry,
  type CanonicalAttachResult,
  type CanonicalCallOptions,
  type CanonicalPage,
  type CanonicalRangeRequest,
  type CanonicalSessionFactsRequest,
  type CanonicalTurnOrderRequest,
  type CanonicalWasmClientLike,
  type CanonicalWatchEvent,
  type CanonicalWatchOptions,
  type CanonicalWindow,
  type CanonicalWorkspaceClient,
  type CreateCanonicalWorkspaceClientOptions,
  type InFlightRequest,
  type ParsedCall,
  type ParsedNoticeOutcome
} from './canonical/errors-and-validation'
import { createCanonicalInputOperations } from './canonical/input-transport'
import {
  applyCanonicalAppend,
  applyCanonicalRowReplace,
  parseAttachResult,
  parseCanonicalPage,
  parseRefreshOutcome,
  parseSessionFactsResult,
  parseTurnOrderResult
} from './canonical/view-decoders'
import {
  createCanonicalHistoryTransport,
  createCanonicalNavigationTransport,
  createCanonicalWorkspaceDataTransport
} from './canonical/view-transports'
import { createCanonicalWorkspaceCommandTransport } from './canonical/workspace-commands'

export {
  ATTACHMENT_STAGE_CHUNK_BYTES,
  CanonicalClientError
} from './canonical/errors-and-validation'
export type {
  CanonicalAppendOutcome,
  CanonicalAppendRow,
  CanonicalAttachCapabilities,
  CanonicalAttachResult,
  CanonicalAttachment,
  CanonicalBridgeLike,
  CanonicalCallOptions,
  CanonicalDraftClearRequest,
  CanonicalDraftSaveRequest,
  CanonicalErrorCode,
  CanonicalInputAbandonRequest,
  CanonicalInputKey,
  CanonicalInputRetryRequest,
  CanonicalInputTransport,
  CanonicalInteractionHoldRequest,
  CanonicalInteractionRespondRequest,
  CanonicalPage,
  CanonicalPushBudget,
  CanonicalQueueEditRequest,
  CanonicalQueueMoveRequest,
  CanonicalQueuePromoteRequest,
  CanonicalQueueWithdrawRequest,
  CanonicalQuote,
  CanonicalRangeRequest,
  CanonicalRow,
  CanonicalSendMode,
  CanonicalSessionFactsRequest,
  CanonicalStageAttachmentsRequest,
  CanonicalStopOutcome,
  CanonicalStopTurnRequest,
  CanonicalSubmitRequest,
  CanonicalTarget,
  CanonicalTurnOrderRequest,
  CanonicalWasmClientLike,
  CanonicalWasmModuleLike,
  CanonicalWasmTransportLike,
  CanonicalWatchEvent,
  CanonicalWatchOptions,
  CanonicalWindow,
  CanonicalWorkspaceClient,
  CreateCanonicalWorkspaceClientOptions
} from './canonical/errors-and-validation'

/**
 * Production Electron renderer client speaking exclusively the 11 canonical
 * top-level `lody-app-protocol` methods through `AppServerBridgeClient` and
 * the portable `lody-next-wasm` state machine.
 */
export function createCanonicalWorkspaceClient(
  options: CreateCanonicalWorkspaceClientOptions
): CanonicalWorkspaceClient {
  const { bridge, wasm, workspaceId } = options
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  let attachInfo: CanonicalAttachResult | null = null
  let attachPromise: Promise<CanonicalAttachResult> | null = null
  let detachPromise: Promise<void> | null = null
  let wasmClient: CanonicalWasmClientLike | null = null
  let stopNotifications: (() => void) | null = null
  let stopDisconnected: (() => void) | null = null
  let revoked = false
  let detached = false
  let disconnected = false

  const watches = new Map<number, ActiveWatchEntry>()
  const inFlight = new Map<number, InFlightRequest>()
  const commandInFlight = new Set<InFlightRequest>()

  const getAliveError = (): CanonicalClientError | null => {
    if (revoked) return new CanonicalClientError('unauthorized', 'Canonical scope invalidated')
    if (detached) return new CanonicalClientError('closed', 'Canonical workspace client detached')
    if (disconnected) {
      return new CanonicalClientError('closed', 'Canonical workspace client disconnected')
    }
    return null
  }

  const requireOpenClient = (): {
    client: CanonicalWasmClientLike
    info: CanonicalAttachResult
  } => {
    const err = getAliveError()
    if (err) throw err
    if (!wasmClient || !attachInfo) {
      throw new CanonicalClientError('closed', 'Canonical workspace client is not attached')
    }
    return { client: wasmClient, info: attachInfo }
  }

  const cleanupSubscriptions = (): void => {
    stopNotifications?.()
    stopNotifications = null
    stopDisconnected?.()
    stopDisconnected = null
  }

  const freeWasmClient = (): void => {
    const handle = wasmClient
    wasmClient = null
    if (!handle) return
    try {
      handle.free()
    } catch {
      // Idempotent teardown must not mask the primary revocation/detach reason.
    }
  }

  const cancelQueuedSafely = (id: number): boolean => {
    try {
      return bridge.cancelQueuedRequest(id)
    } catch {
      return false
    }
  }

  const rejectAllInFlight = (error: Error): void => {
    const pending = [...inFlight.entries()]
    inFlight.clear()
    for (const [id, entry] of pending) {
      cancelQueuedSafely(id)
      entry.reject(error)
    }
    const pendingCommands = [...commandInFlight]
    commandInFlight.clear()
    for (const entry of pendingCommands) {
      entry.reject(error)
    }
  }

  const closeWatchLocally = (entry: ActiveWatchEntry): void => {
    entry.closed = true
    entry.bufferedNotices.length = 0
    watches.delete(entry.watchId)
    if (entry.pendingRefreshId !== null) {
      const refreshId = entry.pendingRefreshId
      entry.pendingRefreshId = null
      cancelQueuedSafely(refreshId)
    }
  }

  const poisonRevoked = (reason?: string): void => {
    if (revoked) return
    revoked = true
    const scopeId = attachInfo?.scopeId ?? 0
    const activeWatches = [...watches.values()]
    watches.clear()
    for (const entry of activeWatches) {
      closeWatchLocally(entry)
    }
    cleanupSubscriptions()
    freeWasmClient()
    const error = new CanonicalClientError('unauthorized', reason ?? 'Canonical scope invalidated')
    rejectAllInFlight(error)
    for (const entry of activeWatches) {
      try {
        entry.onEvent({
          kind: 'invalidated',
          scopeId,
          ...(reason !== undefined ? { reason } : {})
        })
      } catch {
        // Subscriber errors must not prevent clearing remaining watches.
      }
    }
  }

  const handleDisconnected = (reason?: string): void => {
    if (disconnected || revoked || detached) return
    disconnected = true
    const handle = wasmClient
    try {
      handle?.disconnect?.()
    } catch {
      // Ignore disconnect hook failures during teardown.
    }
    const activeWatches = [...watches.values()]
    watches.clear()
    for (const entry of activeWatches) {
      closeWatchLocally(entry)
    }
    cleanupSubscriptions()
    freeWasmClient()
    const error = new CanonicalClientError('closed', reason ?? 'Canonical transport disconnected')
    rejectAllInFlight(error)
    for (const entry of activeWatches) {
      try {
        entry.onEvent({ kind: 'closed', reason: reason ?? 'disconnected' })
      } catch {
        // Subscriber errors must not break teardown.
      }
    }
  }

  const sendCallCancel = (targetId: number): void => {
    if (getAliveError()) return
    const handle = wasmClient
    if (!handle) return
    try {
      if (typeof handle.call_cancel === 'function') {
        const call = parseJsonCall(handle.call_cancel(targetId), METHOD_CALL_CANCEL)
        void bridge
          .request(METHOD_CALL_CANCEL, call.params, {
            id: call.id,
            control: true,
            timeoutMs: defaultTimeoutMs
          })
          .catch(() => {})
        return
      }
      void bridge
        .request(
          METHOD_CALL_CANCEL,
          { id: targetId },
          { control: true, timeoutMs: defaultTimeoutMs }
        )
        .catch(() => {})
    } catch {
      // Best-effort cancel; the original read remains responsible for settling.
    }
  }

  const executeCancelableRead = async <T>(
    call: ParsedCall,
    callOptions: CanonicalCallOptions | undefined,
    decodeResult: (result: unknown) => T
  ): Promise<T> => {
    const signal = callOptions?.signal
    if (signal?.aborted) {
      wasmClient?.fail(call.id)
      throw createAbortError()
    }

    let aborted = false
    let settled = false
    let rejectAbort: ((err: Error) => void) | null = null

    const onAbort = (): void => {
      if (settled || aborted) return
      aborted = true
      if (cancelQueuedSafely(call.id)) {
        wasmClient?.fail(call.id)
        settled = true
        inFlight.delete(call.id)
        rejectAbort?.(createAbortError())
        return
      }
      sendCallCancel(call.id)
    }

    return new Promise<T>((resolve, reject) => {
      rejectAbort = reject
      inFlight.set(call.id, {
        reject: (err) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
      })
      signal?.addEventListener('abort', onAbort, { once: true })

      void bridge
        .request(call.method, call.params, {
          id: call.id,
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            inFlight.delete(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            try {
              resolve(decodeResult(rawResult))
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            inFlight.delete(call.id)
            wasmClient?.fail(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            if (aborted) {
              reject(createAbortError())
              return
            }
            reject(toCanonicalError(rawError))
          }
        )
    })
  }

  const executeCanonicalCommand = async <T>(
    method: string,
    params: Record<string, unknown>,
    callOptions: CanonicalCallOptions | undefined,
    decode: (raw: unknown) => T,
    requestOptions?: { readonly control?: boolean }
  ): Promise<T> => {
    requireOpenClient()
    const signal = callOptions?.signal
    if (signal?.aborted) {
      throw createAbortError()
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const entry: InFlightRequest = {
        reject: (err) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          commandInFlight.delete(entry)
          reject(err)
        }
      }
      const onAbort = (): void => {
        entry.reject(createAbortError())
      }
      commandInFlight.add(entry)
      signal?.addEventListener('abort', onAbort, { once: true })

      void bridge
        .request(method, params, {
          ...(requestOptions?.control ? { control: true } : {}),
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            commandInFlight.delete(entry)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            try {
              resolve(decode(rawResult))
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            commandInFlight.delete(entry)
            reject(getAliveError() ?? toCanonicalError(rawError))
          }
        )
    })
  }

  const runWatchRefresh = (entry: ActiveWatchEntry, refresh: ParsedCall): void => {
    const aliveErr = getAliveError()
    if (aliveErr || entry.closed) return
    if (entry.pendingRefreshId !== null && entry.pendingRefreshId !== refresh.id) {
      cancelQueuedSafely(entry.pendingRefreshId)
    }
    entry.pendingRefreshId = refresh.id

    void bridge
      .request(METHOD_VIEW_READ, refresh.params, {
        id: refresh.id,
        timeoutMs: defaultTimeoutMs
      })
      .then(
        (rawResult) => {
          if (entry.pendingRefreshId === refresh.id) {
            entry.pendingRefreshId = null
          }
          if (entry.closed || getAliveError()) return
          const handle = wasmClient
          if (!handle) return
          const replyJson = JSON.stringify({ id: refresh.id, result: rawResult })
          try {
            if (typeof handle.receive_refresh === 'function') {
              const outcome = parseRefreshOutcome(handle.receive_refresh(refresh.id, replyJson))
              if (outcome.kind === 'unchanged') {
                return
              }
              entry.currentPage = outcome.page
              entry.onEvent({ kind: 'replacePage', page: outcome.page })
              return
            }
            const page = parseCanonicalPage(JSON.parse(handle.receive(replyJson)))
            entry.currentPage = page
            entry.onEvent({ kind: 'replacePage', page })
          } catch (err) {
            const normalized = toCanonicalError(err)
            const isUnauthorized =
              normalized instanceof CanonicalClientError && normalized.code === 'unauthorized'
            const isSuperseded =
              entry.pendingRefreshId !== null && entry.pendingRefreshId !== refresh.id
            if (isSuperseded && !isUnauthorized) {
              return
            }
            try {
              handle.fail(refresh.id)
            } catch {
              // Ignore cleanup failure on stale/malformed refresh.
            }
            closeWatchLocally(entry)
            if (isUnauthorized) {
              entry.onEvent({
                kind: 'invalidated',
                scopeId: attachInfo?.scopeId ?? 0,
                reason: normalized.message
              })
              return
            }
            try {
              handle.close(entry.watchId)
            } catch {
              // Ignore close error on malformed refresh.
            }
            entry.onEvent({ kind: 'closed', reason: normalized.message })
          }
        },
        (rawError) => {
          const isSuperseded =
            entry.pendingRefreshId !== null && entry.pendingRefreshId !== refresh.id
          if (entry.pendingRefreshId === refresh.id) {
            entry.pendingRefreshId = null
          }
          if (entry.closed || getAliveError()) return
          const normalized = toCanonicalError(rawError)
          const isUnauthorized =
            normalized instanceof CanonicalClientError && normalized.code === 'unauthorized'
          if (isSuperseded && !isUnauthorized) {
            return
          }
          const handle = wasmClient
          try {
            handle?.fail(refresh.id)
          } catch {
            // Ignore cleanup failure after transport error.
          }
          closeWatchLocally(entry)
          if (isUnauthorized) {
            entry.onEvent({
              kind: 'invalidated',
              scopeId: attachInfo?.scopeId ?? 0,
              reason: normalized.message
            })
            return
          }
          entry.onEvent({ kind: 'closed', reason: normalized.message })
        }
      )
  }

  const processWatchNoticeJson = (entry: ActiveWatchEntry, noticeJson: string): void => {
    if (entry.closed || getAliveError()) return
    const handle = wasmClient
    if (!handle) return

    let rawOutcome: string
    try {
      rawOutcome = handle.notice(noticeJson)
    } catch (err) {
      const normalized = toCanonicalError(err)
      closeWatchLocally(entry)
      try {
        handle.close(entry.watchId)
      } catch {
        // Ignore close error after failed notice.
      }
      entry.onEvent({ kind: 'closed', reason: normalized.message })
      return
    }

    let outcome: ParsedNoticeOutcome
    try {
      outcome = JSON.parse(rawOutcome) as ParsedNoticeOutcome
    } catch (err) {
      closeWatchLocally(entry)
      try {
        handle.close(entry.watchId)
      } catch {
        // Ignore close error on invalid outcome JSON.
      }
      entry.onEvent({ kind: 'closed', reason: toCanonicalError(err).message })
      return
    }

    if (outcome.closed) {
      closeWatchLocally(entry)
      try {
        handle.close(entry.watchId)
      } catch {
        // Ignore close error when server already closed watch.
      }
      const reason =
        typeof outcome.closed === 'object' && outcome.closed !== null
          ? outcome.closed.reason
          : undefined
      entry.onEvent({
        kind: 'closed',
        ...(reason !== undefined ? { reason } : {})
      })
      return
    }

    if (outcome.ack && outcome.ack.method === METHOD_VIEW_ACK) {
      try {
        bridge.notify(METHOD_VIEW_ACK, outcome.ack.params, { control: true })
      } catch {
        // Port closure will trigger disconnect/cleanup separately.
      }
    }

    if (outcome.append) {
      let updatedPage: CanonicalPage | undefined
      if (entry.currentPage) {
        try {
          updatedPage = applyCanonicalAppend(entry.currentPage, outcome.append)
          entry.currentPage = updatedPage
        } catch (err) {
          closeWatchLocally(entry)
          try {
            handle.close(entry.watchId)
          } catch {
            // Ignore close error on append gap.
          }
          entry.onEvent({ kind: 'closed', reason: toCanonicalError(err).message })
          return
        }
      }
      entry.onEvent({
        kind: 'append',
        append: outcome.append,
        ...(updatedPage ? { page: updatedPage } : {})
      })
    }

    if (outcome.replaceRow) {
      if (entry.currentPage) {
        entry.currentPage = applyCanonicalRowReplace(
          entry.currentPage,
          outcome.replaceRow.revision,
          outcome.replaceRow.row
        )
      }
      entry.onEvent({
        kind: 'replaceRow',
        revision: outcome.replaceRow.revision,
        row: outcome.replaceRow.row
      })
    }

    if (outcome.page) {
      const page = parseCanonicalPage(outcome.page)
      entry.currentPage = page
      entry.onEvent({ kind: 'replacePage', page })
    }

    if (outcome.refresh) {
      runWatchRefresh(entry, outcome.refresh)
    }
  }

  const handleNotification = (event: BridgeNotificationEvent): void => {
    if (getAliveError()) return
    const handle = wasmClient
    if (!handle) return

    if (event.method === METHOD_SCOPE_INVALIDATED) {
      const noticeJson = JSON.stringify({
        method: METHOD_SCOPE_INVALIDATED,
        params: event.params
      })
      try {
        const outcome = JSON.parse(handle.notice(noticeJson)) as { invalidated?: boolean }
        if (outcome.invalidated === true) {
          poisonRevoked()
        }
      } catch (err) {
        if (
          isPlainRecord(event.params) &&
          attachInfo &&
          event.params.scopeId === attachInfo.scopeId
        ) {
          poisonRevoked(toCanonicalError(err).message)
        }
      }
      return
    }

    if (event.method !== METHOD_VIEW_CHANGED || !isPlainRecord(event.params)) {
      return
    }
    const watchId = event.params.watchId
    if (!isValidU32Id(watchId)) return
    const entry = watches.get(watchId)
    if (!entry || entry.closed) return

    const noticeJson = JSON.stringify({
      method: METHOD_VIEW_CHANGED,
      params: event.params
    })
    if (!entry.initialReceived) {
      if (entry.bufferedNotices.length >= MAX_BUFFERED_NOTICES_PER_WATCH) {
        closeWatchLocally(entry)
        try {
          handle.close(watchId)
        } catch {
          // Ignore close error on buffer overflow.
        }
        entry.onEvent({ kind: 'closed', reason: 'notice_buffer_overflow' })
        return
      }
      entry.bufferedNotices.push(noticeJson)
      return
    }
    processWatchNoticeJson(entry, noticeJson)
  }

  const sendWatchClose = async (entry: ActiveWatchEntry): Promise<void> => {
    if (entry.closed) return
    const { watchId } = entry
    closeWatchLocally(entry)

    const handle = wasmClient
    if (!handle || getAliveError()) return

    if (cancelQueuedSafely(watchId)) {
      try {
        handle.close(watchId)
      } catch {
        // Ignore close error for withdrawn queued watch.
      }
      return
    }

    try {
      if (typeof handle.watch_close === 'function') {
        const call = parseJsonCall(handle.watch_close(watchId), METHOD_WATCH_CLOSE)
        await bridge.request(METHOD_WATCH_CLOSE, call.params, {
          id: call.id,
          control: true,
          timeoutMs: defaultTimeoutMs
        })
        return
      }
      handle.close(watchId)
      await bridge.request(
        METHOD_WATCH_CLOSE,
        { watchId },
        { control: true, timeoutMs: defaultTimeoutMs }
      )
    } catch {
      // Best-effort server watch release on teardown/disconnect.
    }
  }

  const attach = async (): Promise<CanonicalAttachResult> => {
    const aliveErr = getAliveError()
    if (aliveErr) throw aliveErr
    if (attachInfo && wasmClient) return attachInfo
    if (attachPromise) return attachPromise

    const pending = (async (): Promise<CanonicalAttachResult> => {
      const raw = await bridge.request(
        METHOD_WORKSPACE_ATTACH,
        { workspaceId },
        { timeoutMs: defaultTimeoutMs }
      )
      const postErr = getAliveError()
      if (postErr) throw postErr

      const parsed = parseAttachResult(raw, workspaceId)
      const client = wasm.createClient(parsed.scopeId, parsed.capabilities)
      const afterCreateErr = getAliveError()
      if (afterCreateErr) {
        try {
          client.free()
        } catch {
          // Ignore teardown error.
        }
        throw afterCreateErr
      }

      attachInfo = parsed
      wasmClient = client
      stopNotifications = bridge.onNotification(handleNotification)
      if (typeof bridge.onDisconnected === 'function') {
        stopDisconnected = bridge.onDisconnected((ev) => {
          handleDisconnected(ev?.reason)
        })
      }
      return parsed
    })().finally(() => {
      attachPromise = null
    })

    attachPromise = pending
    return pending
  }

  const detach = async (): Promise<void> => {
    if (detachPromise) return detachPromise
    if (detached) return

    detachPromise = (async () => {
      detached = true
      const info = attachInfo
      const activeWatches = [...watches.values()]
      watches.clear()
      for (const entry of activeWatches) {
        closeWatchLocally(entry)
      }
      rejectAllInFlight(new CanonicalClientError('closed', 'Canonical workspace client detached'))
      cleanupSubscriptions()

      if (info && !revoked && !disconnected) {
        try {
          await bridge.request(
            METHOD_WORKSPACE_DETACH,
            { scopeId: info.scopeId },
            { control: true, timeoutMs: defaultTimeoutMs }
          )
        } catch {
          // Detach must complete local handle cleanup even if the bridge already closed.
        }
      }

      freeWasmClient()
      attachInfo = null
      for (const entry of activeWatches) {
        try {
          entry.onEvent({ kind: 'closed', reason: 'detached' })
        } catch {
          // Subscriber errors must not prevent detach completion.
        }
      }
    })()

    return detachPromise
  }

  const watch = async (
    query: Record<string, unknown>,
    window: CanonicalWindow,
    onEvent: (event: CanonicalWatchEvent) => void,
    watchOptions?: CanonicalWatchOptions
  ): Promise<CanonicalWatchHandle> => {
    const { client, info } = requireOpenClient()
    const push =
      watchOptions?.push !== undefined
        ? watchOptions.push
        : {
            frames: 2,
            bytes: Math.min(Math.max(1, window.bytes), DEFAULT_WATCH_PUSH_BYTES),
            ...(info.capabilities.pageReplace ? { replace: true } : {})
          }

    let call: ParsedCall
    try {
      call = parseJsonCall(client.watch(JSON.stringify({ query, window, push })), METHOD_VIEW_WATCH)
    } catch (err) {
      throw toCanonicalError(err)
    }

    const entry: ActiveWatchEntry = {
      watchId: call.id,
      onEvent,
      initialReceived: false,
      closed: false,
      bufferedNotices: [],
      currentPage: null,
      pendingRefreshId: null
    }
    // Register listener BEFORE awaiting the bridge RPC so early notifications buffer in order.
    watches.set(entry.watchId, entry)

    let rawResult: unknown
    try {
      rawResult = await bridge.request(METHOD_VIEW_WATCH, call.params, {
        id: call.id,
        timeoutMs: defaultTimeoutMs
      })
    } catch (err) {
      if (!entry.closed) {
        closeWatchLocally(entry)
        try {
          wasmClient?.fail(entry.watchId)
        } catch {
          // Ignore cleanup failure after watch open error.
        }
      }
      throw getAliveError() ?? toCanonicalError(err)
    }

    const aliveErr = getAliveError()
    if (aliveErr) {
      closeWatchLocally(entry)
      throw aliveErr
    }
    if (entry.closed) {
      throw new CanonicalClientError('closed', 'Watch closed before initial snapshot arrived')
    }

    const activeClient = wasmClient
    if (!activeClient) {
      closeWatchLocally(entry)
      throw new CanonicalClientError('closed', 'Canonical workspace client closed')
    }

    let initialPage: CanonicalPage
    try {
      const replyJson = JSON.stringify({ id: entry.watchId, result: rawResult })
      initialPage = parseCanonicalPage(JSON.parse(activeClient.receive(replyJson)))
    } catch (err) {
      closeWatchLocally(entry)
      try {
        activeClient.close(entry.watchId)
      } catch {
        // Ignore close failure on invalid snapshot.
      }
      const normalized = toCanonicalError(err)
      onEvent({ kind: 'closed', reason: normalized.message })
      throw normalized
    }

    entry.initialReceived = true
    entry.currentPage = initialPage
    onEvent({ kind: 'snapshot', page: initialPage })

    // Drain any notifications buffered before the initial snapshot arrived, strictly in order.
    const pendingNotices = entry.bufferedNotices.splice(0, entry.bufferedNotices.length)
    for (const noticeJson of pendingNotices) {
      if (entry.closed || getAliveError()) break
      processWatchNoticeJson(entry, noticeJson)
    }

    let closePromise: Promise<void> | null = null
    return {
      close(): Promise<void> {
        if (!closePromise) {
          closePromise = sendWatchClose(entry)
        }
        return closePromise
      }
    }
  }

  const readPage = async (
    query: Record<string, unknown>,
    window: CanonicalWindow,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalPage> => {
    const { client } = requireOpenClient()
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    let call: ParsedCall
    try {
      call = parseJsonCall(client.read(JSON.stringify({ query, window })), METHOD_VIEW_READ)
    } catch (err) {
      throw toCanonicalError(err)
    }
    return executeCancelableRead(call, callOptions, (rawResult) => {
      const handle = wasmClient
      if (!handle) {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      const replyJson = JSON.stringify({ id: call.id, result: rawResult })
      return parseCanonicalPage(JSON.parse(handle.receive(replyJson)))
    })
  }

  const readRange = async (
    request: CanonicalRangeRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<NextRangeResult> => {
    const { client, info } = requireOpenClient()
    if (typeof client.read_range !== 'function') {
      throw new CanonicalClientError('unsupported', 'Wasm client does not support read_range')
    }
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    let call: ParsedCall
    try {
      const wireRangeRead = {
        query: {
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          id: request.id,
          version: request.version,
          field: request.field
        },
        range: {
          start: request.start,
          bytes: request.bytes,
          ...(request.rows !== undefined ? { rows: request.rows } : {})
        }
      }
      call = parseJsonCall(client.read_range(JSON.stringify(wireRangeRead)), METHOD_VIEW_READ)
    } catch (err) {
      throw toCanonicalError(err)
    }
    return executeCancelableRead(call, callOptions, (rawResult) => {
      const handle = wasmClient
      if (!handle) {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      const decoded =
        typeof handle.receive_range === 'function'
          ? (JSON.parse(
              handle.receive_range(JSON.stringify({ id: call.id, result: rawResult }))
            ) as NextRangeResult)
          : (() => {
              assertExpectedScope(rawResult, info.scopeId)
              return rawResult as NextRangeResult
            })()
      return decoded
    })
  }

  const executeDirectPointRead = async <T>(
    params: Record<string, unknown>,
    callOptions: CanonicalCallOptions | undefined,
    onResult: (rawResult: unknown) => T
  ): Promise<T> => {
    const signal = callOptions?.signal
    if (signal?.aborted) {
      throw createAbortError()
    }
    let rawResult: unknown
    try {
      rawResult = await bridge.request(METHOD_VIEW_READ, params, {
        timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
      })
    } catch (err) {
      if (signal?.aborted) throw createAbortError()
      throw getAliveError() ?? toCanonicalError(err)
    }
    if (signal?.aborted) throw createAbortError()
    const aliveErr = getAliveError()
    if (aliveErr) throw aliveErr
    return onResult(rawResult)
  }

  const readTurnOrder = async (
    request: CanonicalTurnOrderRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<NextTurnOrdering> => {
    const { info } = requireOpenClient()
    return executeDirectPointRead(
      {
        query: {
          kind: 'turnOrder',
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          left: request.left,
          right: request.right
        }
      },
      callOptions,
      (rawResult) => parseTurnOrderResult(rawResult, info.scopeId)
    )
  }

  const readSessionFacts = async (
    request: CanonicalSessionFactsRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<NextSessionFactsResult | null> => {
    const { info } = requireOpenClient()
    return executeDirectPointRead(
      {
        query: {
          kind: 'sessionFacts',
          workspaceId: request.workspaceId,
          sessionId: request.sessionId
        }
      },
      callOptions,
      (rawResult) => parseSessionFactsResult(rawResult, info.scopeId)
    )
  }

  const inputOps = createCanonicalInputOperations({
    workspaceId,
    bridge,
    defaultTimeoutMs,
    inFlight,
    getAliveError,
    getAttachInfo: () => attachInfo,
    getWasmClient: () => wasmClient,
    requireOpenClient,
    executeCancelableRead,
    executeCanonicalCommand
  })

  const dataViewCapabilityCache = {
    unsupportedKinds: new Set<string>(),
    pendingProbes: new Map<string, Promise<void>>()
  }

  const viewTransportDeps = {
    workspaceId,
    watch,
    readPage,
    readRange,
    readTurnOrder,
    readSessionFacts,
    executeCanonicalCommand,
    dataViewCapabilityCache
  }

  const createHistoryTransport = (defaultSessionId: string) =>
    createCanonicalHistoryTransport(viewTransportDeps, defaultSessionId)

  const createNavigationTransport = () => createCanonicalNavigationTransport(viewTransportDeps)

  const createWorkspaceDataTransport = () =>
    createCanonicalWorkspaceDataTransport(viewTransportDeps)

  const createWorkspaceCommandTransport = () =>
    createCanonicalWorkspaceCommandTransport(workspaceId, executeCanonicalCommand)

  return {
    workspaceId,
    getAttachInfo: () => attachInfo,
    isAttached: () => attachInfo !== null && wasmClient !== null && getAliveError() === null,
    isRevoked: () => revoked,
    isDetached: () => detached,
    attach,
    detach,
    watch,
    readPage,
    readRange,
    readTurnOrder,
    readSessionFacts,
    lookupReceipt: inputOps.lookupReceipt,
    submit: inputOps.submit,
    stopTurn: inputOps.stopTurn,
    stageAttachments: inputOps.stageAttachments,
    cancelAttachmentStaging: inputOps.cancelAttachmentStaging,
    retryInput: inputOps.retryInput,
    abandonInput: inputOps.abandonInput,
    moveQueuedItem: inputOps.moveQueuedItem,
    editQueuedItem: inputOps.editQueuedItem,
    promoteQueuedItem: inputOps.promoteQueuedItem,
    withdrawQueuedItem: inputOps.withdrawQueuedItem,
    respondInteraction: inputOps.respondInteraction,
    holdInteraction: inputOps.holdInteraction,
    saveDraft: inputOps.saveDraft,
    clearDraft: inputOps.clearDraft,
    createHistoryTransport,
    createInputTransport: inputOps.createInputTransport,
    createNavigationTransport,
    createWorkspaceDataTransport,
    createWorkspaceCommandTransport
  }
}
