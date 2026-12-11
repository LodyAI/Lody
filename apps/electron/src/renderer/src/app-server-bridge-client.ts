import {
  APP_SERVER_PORT_REPLENISH_THRESHOLD,
  APP_SERVER_PORT_WINDOW_BYTES,
  estimatePortServerMessageBytes,
  parsePortServerMessage,
  type AppServerPortClientMessage,
  type BridgeBinaryInboundKind,
  type BridgeBinaryOutboundKind,
  type HybridFrameHeader,
  type JsonRpcError,
  type RequestId
} from '../../shared/app-server-wire'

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

export interface BridgeBinaryEvent {
  kind: BridgeBinaryInboundKind
  header?: HybridFrameHeader
  payload: Uint8Array
  streamId: number
  seqId: number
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

interface QueuedOutboundSend {
  message: AppServerPortClientMessage
  bytes: number
}

interface PartialBinaryChunkAssembly {
  kind: BridgeBinaryInboundKind
  header?: HybridFrameHeader
  streamId: number
  seqId: number
  totalBytes: number
  receivedBytes: number
  chunks: Uint8Array[]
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
  private sendCredit: number
  private inboundBytesSinceCredit = 0
  private readonly pendingRpcs = new Map<string, PendingClientRpc>()
  private readonly outboundQueue: QueuedOutboundSend[] = []
  private readonly binaryAssemblies = new Map<string, PartialBinaryChunkAssembly>()
  private pendingConnectCleanup: (() => void) | null = null

  private readonly readyEmitter = new BufferedEmitter<BridgeReadyEvent>()
  private readonly notificationEmitter = new BufferedEmitter<BridgeNotificationEvent>()
  private readonly binaryEmitter = new BufferedEmitter<BridgeBinaryEvent>()
  private readonly fenceEmitter = new BufferedEmitter<BridgeFenceEvent>()
  private readonly errorEmitter = new BufferedEmitter<{ code: string; message: string }>()

  constructor(options: AppServerBridgeClientOptions = {}) {
    this.targetWindow =
      options.targetWindow ??
      (typeof window !== 'undefined' ? (window as unknown as RendererWindowTargetLike) : undefined)
    this.windowBytes = options.windowBytes ?? APP_SERVER_PORT_WINDOW_BYTES
    this.replenishThreshold = options.replenishThreshold ?? APP_SERVER_PORT_REPLENISH_THRESHOLD
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? 30_000
    this.sendCredit = this.windowBytes
  }

  get isConnected(): boolean {
    return this.port !== null && !this.closed
  }

  get availableSendCredit(): number {
    return this.sendCredit
  }

  onReady(listener: (event: BridgeReadyEvent) => void): () => void {
    return this.readyEmitter.on(listener)
  }

  onNotification(listener: (event: BridgeNotificationEvent) => void): () => void {
    return this.notificationEmitter.on(listener)
  }

  onBinary(listener: (event: BridgeBinaryEvent) => void): () => void {
    return this.binaryEmitter.on(listener)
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
      timer.unref?.()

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
      this.port.close()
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
    const byteCost = 256

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(key)
        reject(new Error(`Bridge RPC '${method}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      this.pendingRpcs.set(key, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      })

      this.enqueueOrSend(
        {
          type: 'rpc-request',
          id,
          method,
          ...(params !== undefined ? { params } : {})
        },
        byteCost
      )
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.port) {
      throw new BridgePortClosedError()
    }
    this.enqueueOrSend(
      {
        type: 'rpc-notification',
        method,
        ...(params !== undefined ? { params } : {})
      },
      128
    )
  }

  sendBinary(
    kind: BridgeBinaryOutboundKind,
    payload: Uint8Array,
    header?: HybridFrameHeader,
    streamId?: number
  ): void {
    if (this.closed || !this.port) {
      throw new BridgePortClosedError()
    }
    const view = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
    this.enqueueOrSend(
      {
        type: 'binary',
        kind,
        ...(header ? { header } : {}),
        payload: view,
        ...(streamId !== undefined ? { streamId } : {})
      },
      Math.max(1, view.byteLength)
    )
  }

  close(reason = 'Bridge client closed'): void {
    if (this.closed) return
    this.closed = true
    this.pendingConnectCleanup?.()

    const cancelError = new BridgePortClosedError(reason)
    for (const [key, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(key)
      clearTimeout(pending.timer)
      pending.reject(cancelError)
    }
    this.outboundQueue.length = 0
    this.binaryAssemblies.clear()
    this.readyEmitter.clear()
    this.notificationEmitter.clear()
    this.binaryEmitter.clear()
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

  private enqueueOrSend(message: AppServerPortClientMessage, bytes: number): void {
    if (!this.port || this.closed) return
    if (this.outboundQueue.length > 0 || this.sendCredit <= 0) {
      this.outboundQueue.push({ message, bytes })
      return
    }
    this.sendCredit -= bytes
    this.port.postMessage(message)
  }

  private flushOutboundQueue(): void {
    if (!this.port || this.closed) return
    while (this.outboundQueue.length > 0 && this.sendCredit > 0) {
      const next = this.outboundQueue.shift()!
      this.sendCredit -= next.bytes
      this.port.postMessage(next.message)
    }
  }

  private handlePortMessage(raw: unknown): void {
    if (this.closed) return
    if (raw === undefined || raw === null) return
    if (raw instanceof Uint8Array && raw.byteLength === 0) return
    if (raw instanceof ArrayBuffer && raw.byteLength === 0) return

    const msg = parsePortServerMessage(raw)
    if (!msg) return

    if (msg.type === 'credit') {
      this.sendCredit = Math.min(this.windowBytes, this.sendCredit + msg.bytes)
      this.flushOutboundQueue()
      return
    }

    this.inboundBytesSinceCredit += estimatePortServerMessageBytes(msg)
    if (this.inboundBytesSinceCredit >= this.replenishThreshold && this.port) {
      const granted = this.inboundBytesSinceCredit
      this.inboundBytesSinceCredit = 0
      this.port.postMessage({ type: 'credit', bytes: granted })
    }

    switch (msg.type) {
      case 'ready':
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
      case 'binary':
        this.handleBinaryMessage(msg)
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
  }

  private handleBinaryMessage(msg: {
    kind: BridgeBinaryInboundKind
    header?: HybridFrameHeader
    payload: Uint8Array
    streamId: number
    seqId: number
  }): void {
    const totalBytes = msg.header?.totalBytes
    const partIndex = msg.header?.partIndex
    if (
      typeof totalBytes === 'number' &&
      typeof partIndex === 'number' &&
      totalBytes > msg.payload.byteLength
    ) {
      const key = `${msg.kind}:${msg.streamId}:${msg.seqId}:${msg.header?.correlationId ?? ''}`
      let entry = this.binaryAssemblies.get(key)
      if (!entry) {
        entry = {
          kind: msg.kind,
          header: msg.header,
          streamId: msg.streamId,
          seqId: msg.seqId,
          totalBytes,
          receivedBytes: 0,
          chunks: []
        }
        this.binaryAssemblies.set(key, entry)
      }
      entry.chunks.push(msg.payload)
      entry.receivedBytes += msg.payload.byteLength
      if (entry.receivedBytes < entry.totalBytes) {
        return
      }
      this.binaryAssemblies.delete(key)
      const merged = new Uint8Array(entry.totalBytes)
      let offset = 0
      for (const chunk of entry.chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      this.binaryEmitter.emit({
        kind: entry.kind,
        header: entry.header,
        payload: merged,
        streamId: entry.streamId,
        seqId: entry.seqId
      })
      return
    }

    this.binaryEmitter.emit({
      kind: msg.kind,
      ...(msg.header ? { header: msg.header } : {}),
      payload: msg.payload,
      streamId: msg.streamId,
      seqId: msg.seqId
    })
  }
}
