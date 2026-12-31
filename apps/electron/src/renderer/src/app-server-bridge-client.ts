import {
  APP_SERVER_BRIDGE_REISSUE_CHANNEL,
  APP_SERVER_PORT_REPLENISH_THRESHOLD,
  APP_SERVER_PORT_WINDOW_BYTES,
  CreditChannel,
  MAX_REASSEMBLED_MESSAGE_BYTES,
  estimateJsonWireBytes,
  measurePortMessageBytes,
  parsePortServerMessage,
  type AppServerPortClientMessage,
  type JsonRpcError,
  type RequestId
} from '@lody/shared/app-server-wire'

// Precomputed UTF-8 byte lengths of fixed JSON-RPC 2.0 envelope framing:
// '{"jsonrpc":"2.0","id":' (22) + id + ',"method":' (10) + method + [',"params":' (10) + params] + '}' (1)
const RPC_REQUEST_ENVELOPE_BASE_BYTES = 22 + 10 + 1
// '{"jsonrpc":"2.0","method":' (26) + method + [',"params":' (10) + params] + '}' (1)
const RPC_NOTIFICATION_ENVELOPE_BASE_BYTES = 26 + 1
const RPC_PARAMS_KEY_BYTES = 10

export interface RendererMessagePortLike {
  onmessage: ((event: { data: unknown }) => void) | null
  onmessageerror: ((event: unknown) => void) | null
  postMessage(message: AppServerPortClientMessage): void
  start(): void
  close(): void
}

export interface RendererWindowTargetLike {
  addEventListener(
    type: 'message',
    listener: (event: { source: unknown; data: unknown; ports?: readonly unknown[] }) => void
  ): void
  removeEventListener(
    type: 'message',
    listener: (event: { source: unknown; data: unknown; ports?: readonly unknown[] }) => void
  ): void
}

export class BridgePortClosedError extends Error {
  constructor(message = 'AppServerBridgeClient port closed') {
    super(message)
    this.name = 'BridgePortClosedError'
  }
}

export class BridgeRpcClientError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(error: JsonRpcError) {
    super(error.message)
    this.name = 'BridgeRpcClientError'
    this.code = error.code
    this.data = error.data
  }
}

export interface BridgeNotificationEvent {
  method: string
  params?: unknown
}

export interface BridgeReadyEvent {
  connectionEpoch: number
  accountEpoch: number
  workspaceEpoch: number
}

export interface BridgeFenceEvent {
  accountEpoch: number
  workspaceEpoch: number
  reason?: string
}

/**
 * Bounded microtask-ordered emitter buffering early events until the first
 * listener attaches without risking unbounded replay growth.
 */
export class BufferedEmitter<T> {
  private readonly listeners = new Set<(event: T) => void>()
  private readonly buffer: T[] = []
  private readonly maxBuffer: number
  private draining = false

  constructor(maxBuffer = 256) {
    this.maxBuffer = maxBuffer
  }

  on(listener: (event: T) => void): () => void {
    const wasEmpty = this.listeners.size === 0
    this.listeners.add(listener)
    if (wasEmpty && this.buffer.length > 0 && !this.draining) {
      this.draining = true
      queueMicrotask(() => {
        this.draining = false
        if (this.listeners.size === 0) return
        const pending = this.buffer.splice(0, this.buffer.length)
        for (const item of pending) {
          this.dispatch(item)
        }
      })
    }
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit(event: T): void {
    if (this.listeners.size === 0) {
      if (this.buffer.length >= this.maxBuffer) {
        this.buffer.shift()
      }
      this.buffer.push(event)
      return
    }
    if (this.buffer.length > 0) {
      const pending = this.buffer.splice(0, this.buffer.length)
      for (const item of pending) {
        this.dispatch(item)
      }
    }
    this.dispatch(event)
  }

  clear(): void {
    this.buffer.length = 0
    this.listeners.clear()
  }

  private dispatch(event: T): void {
    for (const listener of [...this.listeners]) {
      listener(event)
    }
  }
}

interface PendingClientRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface AppServerBridgeClientOptions {
  targetWindow?: RendererWindowTargetLike
  windowBytes?: number
  replenishThreshold?: number
  defaultRequestTimeoutMs?: number
}

/**
 * Renderer-side `MessagePort` client for `app-server-bridge`: verifies
 * `event.source === window && nonce`, attaches listeners before `port.start()`,
 * enforces bidirectional byte-credit flow control, passes zero-Base64
 * `Uint8Array` views, and cancels all pending RPCs on teardown.
 */
export class AppServerBridgeClient {
  private readonly targetWindow: RendererWindowTargetLike | undefined
  private readonly windowBytes: number
  private readonly replenishThreshold: number
  private readonly defaultRequestTimeoutMs: number

  private port: RendererMessagePortLike | null = null
  private closed = false
  private nextRpcId = 1
  private readonly outboundCredit: CreditChannel<
    Exclude<AppServerPortClientMessage, { type: 'credit' }>
  >
  private readonly inboundCredit: CreditChannel<never>
  private inboundAckScheduled = false
  private readonly pendingRpcs = new Map<string, PendingClientRpc>()
  private readonly queuedRpcIds = new Set<string>()
  private pendingConnectCleanup: (() => void) | null = null
  private stopReissueListener: (() => void) | null = null

  private readonly readyEmitter = new BufferedEmitter<BridgeReadyEvent>()
  private readonly notificationEmitter = new BufferedEmitter<BridgeNotificationEvent>()
  private readonly fenceEmitter = new BufferedEmitter<BridgeFenceEvent>()
  private readonly errorEmitter = new BufferedEmitter<{ code: string; message: string }>()

  constructor(options: AppServerBridgeClientOptions = {}) {
    this.targetWindow =
      options.targetWindow ??
      (typeof window !== 'undefined' ? (window as unknown as RendererWindowTargetLike) : undefined)
    this.windowBytes = options.windowBytes ?? APP_SERVER_PORT_WINDOW_BYTES
    this.replenishThreshold = options.replenishThreshold ?? APP_SERVER_PORT_REPLENISH_THRESHOLD
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? 30_000
    this.outboundCredit = new CreditChannel<
      Exclude<AppServerPortClientMessage, { type: 'credit' }>
    >({
      windowBytes: this.windowBytes,
      replenishThreshold: this.replenishThreshold
    })
    this.inboundCredit = new CreditChannel<never>({
      windowBytes: this.windowBytes,
      replenishThreshold: this.replenishThreshold
    })
  }

  get isConnected(): boolean {
    return this.port !== null && !this.closed
  }

  get isClosed(): boolean {
    return this.closed
  }

  get availableSendCredit(): number {
    return this.outboundCredit.available
  }

  get inFlightSendCredit(): number {
    return this.outboundCredit.inFlight
  }

  get queuedOutboundCount(): number {
    return this.outboundCredit.queuedCount
  }

  onReady(listener: (event: BridgeReadyEvent) => void): () => void {
    return this.readyEmitter.on(listener)
  }

  onNotification(listener: (event: BridgeNotificationEvent) => void): () => void {
    return this.notificationEmitter.on(listener)
  }

  onFenceUpdated(listener: (event: BridgeFenceEvent) => void): () => void {
    return this.fenceEmitter.on(listener)
  }

  onError(listener: (event: { code: string; message: string }) => void): () => void {
    return this.errorEmitter.on(listener)
  }

  connect(acquirePort: (nonce: string) => void, timeoutMs = 15_000): Promise<void> {
    if (this.closed) {
      return Promise.reject(new BridgePortClosedError())
    }
    if (this.port) {
      return Promise.resolve()
    }
    const target = this.targetWindow
    if (!target) {
      return Promise.reject(new Error('No window target available for bridge handoff'))
    }

    const nonce = globalThis.crypto.randomUUID()
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        target.removeEventListener('message', onWindowMessage)
        clearTimeout(timer)
        this.pendingConnectCleanup = null
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`Timed out waiting for bridge MessagePort after ${timeoutMs}ms`))
      }, timeoutMs)

      const onWindowMessage = (event: {
        source: unknown
        data: unknown
        ports?: readonly unknown[]
      }): void => {
        if (event.source !== target || event.data !== nonce) {
          return
        }
        const transferred = event.ports?.[0] as RendererMessagePortLike | undefined
        if (!transferred) {
          return
        }
        settled = true
        cleanup()
        if (this.closed) {
          try {
            transferred.close()
          } catch {}
          reject(new BridgePortClosedError())
          return
        }
        this.attachPort(transferred)
        resolve()
      }

      this.pendingConnectCleanup = () => {
        if (!settled) {
          settled = true
          cleanup()
          reject(new BridgePortClosedError('Bridge connection cancelled'))
        }
      }

      target.addEventListener('message', onWindowMessage)
      try {
        acquirePort(nonce)
      } catch (err) {
        if (!settled) {
          settled = true
          cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }

  attachPort(port: RendererMessagePortLike): void {
    if (this.closed) {
      port.close()
      return
    }
    if (this.port) {
      this.port.onmessage = null
      this.port.onmessageerror = null
      try {
        this.port.close()
      } catch {}
      const replacedError = new BridgePortClosedError(
        'Bridge port replaced by new connection epoch'
      )
      for (const [key, pending] of this.pendingRpcs.entries()) {
        this.pendingRpcs.delete(key)
        clearTimeout(pending.timer)
        pending.reject(replacedError)
      }
      this.queuedRpcIds.clear()
      this.outboundCredit.resetEpoch(0)
      this.inboundCredit.resetEpoch(0)
      this.inboundAckScheduled = false
    }
    this.port = port
    port.onmessage = (event) => {
      this.handlePortMessage(event.data)
    }
    port.onmessageerror = () => {
      this.errorEmitter.emit({
        code: 'port_message_error',
        message: 'MessagePort deserialization error'
      })
    }
    port.start()
  }

  /** Subscribes to Main-pushed replacement ports after a bridge restart or reconnect. */
  enablePortReissue(subscribePreload?: () => () => void): () => void {
    this.stopReissueListener?.()
    const target = this.targetWindow
    if (!target || this.closed) return () => {}
    const stopPreload = subscribePreload?.()
    const onWindowMessage = (event: {
      source: unknown
      data: unknown
      ports?: readonly unknown[]
    }): void => {
      if (event.source !== target || this.closed) return
      const payload = event.data as { type?: unknown; nonce?: unknown } | null | undefined
      if (
        !payload ||
        typeof payload !== 'object' ||
        payload.type !== APP_SERVER_BRIDGE_REISSUE_CHANNEL ||
        typeof payload.nonce !== 'string' ||
        payload.nonce.length === 0
      ) {
        return
      }
      const transferred = event.ports?.[0] as RendererMessagePortLike | undefined
      if (!transferred) return
      this.attachPort(transferred)
    }
    target.addEventListener('message', onWindowMessage)
    const cleanup = (): void => {
      target.removeEventListener('message', onWindowMessage)
      stopPreload?.()
      if (this.stopReissueListener === cleanup) {
        this.stopReissueListener = null
      }
    }
    this.stopReissueListener = cleanup
    return cleanup
  }

  request<TResult = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = this.defaultRequestTimeoutMs
  ): Promise<TResult> {
    if (this.closed || !this.port) {
      return Promise.reject(new BridgePortClosedError())
    }
    const id: RequestId = this.nextRpcId++
    const key = String(id)
    const baseCost =
      RPC_REQUEST_ENVELOPE_BASE_BYTES + estimateJsonWireBytes(id) + estimateJsonWireBytes(method)
    let rawCost = baseCost
    if (params !== undefined) {
      try {
        const paramsCost = estimateJsonWireBytes(
          params,
          Math.max(1, MAX_REASSEMBLED_MESSAGE_BYTES - baseCost - RPC_PARAMS_KEY_BYTES),
          { strictJson: true }
        )
        rawCost =
          baseCost + RPC_PARAMS_KEY_BYTES < MAX_REASSEMBLED_MESSAGE_BYTES
            ? baseCost + RPC_PARAMS_KEY_BYTES + paramsCost
            : MAX_REASSEMBLED_MESSAGE_BYTES
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
    const byteCost = Math.max(1, Math.min(MAX_REASSEMBLED_MESSAGE_BYTES, rawCost))

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(key)
        this.queuedRpcIds.delete(key)
        this.outboundCredit.removeQueuedById(key)
        reject(new Error(`Bridge RPC '${method}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingRpcs.set(key, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      })

      const sentOrQueued = this.enqueueOrSend(
        {
          type: 'rpc-request',
          id,
          method,
          ...(params !== undefined ? { params } : {})
        },
        byteCost,
        key
      )
      if (!sentOrQueued) {
        this.pendingRpcs.delete(key)
        clearTimeout(timer)
        reject(new Error(`Bridge outbound queue overflowed while sending '${method}'`))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.port) {
      throw new BridgePortClosedError()
    }
    const baseCost = RPC_NOTIFICATION_ENVELOPE_BASE_BYTES + estimateJsonWireBytes(method)
    let rawCost = baseCost
    if (params !== undefined) {
      const paramsCost = estimateJsonWireBytes(
        params,
        Math.max(1, MAX_REASSEMBLED_MESSAGE_BYTES - baseCost - RPC_PARAMS_KEY_BYTES),
        { strictJson: true }
      )
      rawCost =
        baseCost + RPC_PARAMS_KEY_BYTES < MAX_REASSEMBLED_MESSAGE_BYTES
          ? baseCost + RPC_PARAMS_KEY_BYTES + paramsCost
          : MAX_REASSEMBLED_MESSAGE_BYTES
    }
    const byteCost = Math.max(1, Math.min(MAX_REASSEMBLED_MESSAGE_BYTES, rawCost))
    this.enqueueOrSend(
      {
        type: 'rpc-notification',
        method,
        ...(params !== undefined ? { params } : {})
      },
      byteCost
    )
  }

  close(reason = 'Bridge client closed'): void {
    if (this.closed) return
    this.closed = true
    this.pendingConnectCleanup?.()
    this.stopReissueListener?.()

    const cancelError = new BridgePortClosedError(reason)
    for (const [key, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(key)
      clearTimeout(pending.timer)
      pending.reject(cancelError)
    }
    this.queuedRpcIds.clear()
    this.outboundCredit.close()
    this.inboundCredit.close()
    this.readyEmitter.clear()
    this.notificationEmitter.clear()
    this.fenceEmitter.clear()
    this.errorEmitter.clear()

    if (this.port) {
      const activePort = this.port
      this.port = null
      activePort.onmessage = null
      activePort.onmessageerror = null
      try {
        activePort.close()
      } catch {}
    }
  }

  private enqueueOrSend(
    message: Exclude<AppServerPortClientMessage, { type: 'credit' }>,
    bytes: number,
    queueId?: string
  ): boolean {
    if (!this.port || this.closed) return false
    const outcome = this.outboundCredit.trySendOrEnqueue(message, bytes, queueId)
    if (outcome.status === 'sent') {
      this.port.postMessage({
        ...message,
        creditBytes: outcome.chargeBytes,
        creditEpoch: outcome.connectionEpoch
      })
      return true
    }
    if (outcome.status === 'queued') {
      if (queueId) this.queuedRpcIds.add(queueId)
      return true
    }
    if (outcome.status === 'overflow' && this.queuedRpcIds.size > 0) {
      const overflowError = new Error('Bridge outbound queue overflowed')
      for (const droppedId of [...this.queuedRpcIds]) {
        this.queuedRpcIds.delete(droppedId)
        if (droppedId === queueId) continue
        const pending = this.pendingRpcs.get(droppedId)
        if (!pending) continue
        this.pendingRpcs.delete(droppedId)
        clearTimeout(pending.timer)
        pending.reject(overflowError)
      }
    }
    return false
  }

  private scheduleInboundAckFlush(): void {
    if (this.closed || this.inboundAckScheduled || !this.port) return
    this.inboundAckScheduled = true
    queueMicrotask(() => {
      this.inboundAckScheduled = false
      if (this.closed || !this.port) return
      const ack = this.inboundCredit.flushPendingAck()
      if (ack) {
        this.port.postMessage({ type: 'credit', ...ack })
      }
    })
  }

  private handlePortMessage(raw: unknown): void {
    if (this.closed) return
    if (raw === undefined || raw === null) return
    if (raw instanceof Uint8Array && raw.byteLength === 0) return
    if (raw instanceof ArrayBuffer && raw.byteLength === 0) return

    const msg = parsePortServerMessage(raw)
    if (!msg) return

    if (msg.type === 'credit') {
      const drained = this.outboundCredit.applyAck(msg)
      for (const entry of drained) {
        if (!this.port || this.closed) break
        if (entry.item.type === 'rpc-request') {
          this.queuedRpcIds.delete(String(entry.item.id))
        }
        this.port.postMessage({
          ...entry.item,
          creditBytes: entry.chargeBytes,
          creditEpoch: entry.connectionEpoch
        })
      }
      return
    }

    const inboundCost = measurePortMessageBytes(msg)
    try {
      switch (msg.type) {
        case 'ready':
          this.outboundCredit.adoptEpoch(msg.connectionEpoch)
          this.inboundCredit.adoptEpoch(msg.connectionEpoch)
          this.readyEmitter.emit({
            connectionEpoch: msg.connectionEpoch,
            accountEpoch: msg.accountEpoch,
            workspaceEpoch: msg.workspaceEpoch
          })
          break
        case 'rpc-response': {
          const pending = this.pendingRpcs.get(String(msg.id))
          if (!pending) return
          this.pendingRpcs.delete(String(msg.id))
          this.queuedRpcIds.delete(String(msg.id))
          clearTimeout(pending.timer)
          if (msg.error) {
            pending.reject(new BridgeRpcClientError(msg.error))
          } else {
            pending.resolve(msg.result)
          }
          break
        }
        case 'rpc-notification':
          this.notificationEmitter.emit({
            method: msg.method,
            ...(msg.params !== undefined ? { params: msg.params } : {})
          })
          break
        case 'fence-updated':
          this.fenceEmitter.emit({
            accountEpoch: msg.accountEpoch,
            workspaceEpoch: msg.workspaceEpoch,
            ...(msg.reason !== undefined ? { reason: msg.reason } : {})
          })
          break
        case 'error':
          this.errorEmitter.emit({ code: msg.code, message: msg.message })
          break
      }
    } finally {
      const ack = this.inboundCredit.recordConsumed(inboundCost, true)
      if (ack && this.port) {
        this.port.postMessage({ type: 'credit', ...ack })
      } else if (this.inboundCredit.hasPendingAck) {
        this.scheduleInboundAckFlush()
      }
    }
  }
}
