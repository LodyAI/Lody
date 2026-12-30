import net from 'node:net'
import {
  createJsonLineSplitter,
  LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  LocalLoroDataPlaneClientMessageSchema,
  LocalLoroDataPlaneServerMessageSchema,
  type LocalLoroDataPlaneClientMessage,
  type LocalLoroDataPlaneServerMessage
} from '@lody/shared/local-loro-data-plane'
import { TerminalServerEventSchema, type TerminalServerEvent } from '@lody/shared/terminal-protocol'

export const LOCAL_TERMINAL_REQUEST_TIMEOUT_MS = 10_000
export const LOCAL_TERMINAL_MAX_FRAME_BYTES = 16 * 1024 * 1024
export const LOCAL_TERMINAL_PENDING_WRITES_MAX_BYTES = 16 * 1024 * 1024

export const LOCAL_DATA_PLANE_AUTH_TIMEOUT_MS = 5_000
export const LOCAL_DATA_PLANE_PING_INTERVAL_MS = 15_000
export const LOCAL_DATA_PLANE_IDLE_TIMEOUT_MS = 45_000
export const LOCAL_DATA_PLANE_REDIAL_MIN_DELAY_MS = 1_000
export const LOCAL_DATA_PLANE_REDIAL_MAX_DELAY_MS = 30_000
export const LOCAL_DATA_PLANE_PENDING_WRITES_MAX_BYTES = 64 * 1024 * 1024

export interface LocalChannelSocket<TChunk extends string | Uint8Array = string | Uint8Array> {
  destroyed?: boolean
  write(chunk: TChunk): boolean
  pause?(): void
  resume?(): void
  destroy(error?: Error): void
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'connect', listener: () => void): unknown
  once(event: 'drain', listener: () => void): unknown
}

export interface LocalDataPlaneEndpoint {
  socketPath: string
  token: string
}

export type LocalSocketEncodeWrite<TChunk extends string | Uint8Array = string | Uint8Array> = (
  line: string
) => TChunk

export type LocalSocketWriteStatus = 'written' | 'queued' | 'overflow'

const defaultEncodeWrite = ((line: string) => line) as LocalSocketEncodeWrite<string | Uint8Array>

export function stringifyJsonLine(value: unknown): { ok: true; line: string } | { ok: false } {
  try {
    return { ok: true, line: `${JSON.stringify(value)}\n` }
  } catch {
    return { ok: false }
  }
}

export function createBoundedJsonLineSplitter(options: {
  onLine: (line: string) => void
  maxBufferBytes?: number
  onOverflow?: () => void
}): (chunk: string | Uint8Array) => void {
  const { maxBufferBytes, onLine, onOverflow } = options
  return createJsonLineSplitter({
    maxBufferBytes,
    onOverflow,
    onLine: (line) => {
      if (
        maxBufferBytes !== undefined &&
        line.length * 3 > maxBufferBytes &&
        Buffer.byteLength(line, 'utf8') > maxBufferBytes
      ) {
        onOverflow?.()
        return
      }
      onLine(line)
    }
  })
}

export class ExponentialBackoffTimer {
  private readonly minDelayMs: number
  private readonly maxDelayMs: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private attempt = 0

  constructor(options: { minDelayMs: number; maxDelayMs: number }) {
    this.minDelayMs = options.minDelayMs
    this.maxDelayMs = options.maxDelayMs
  }

  get isScheduled(): boolean {
    return this.timer !== null
  }

  schedule(onFire: () => void): boolean {
    if (this.timer !== null) return false
    const delay = Math.min(this.maxDelayMs, this.minDelayMs * 2 ** Math.min(this.attempt, 30))
    this.attempt += 1
    this.timer = setTimeout(() => {
      this.timer = null
      onFire()
    }, delay)
    this.timer.unref?.()
    return true
  }

  reset(): void {
    this.attempt = 0
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}

export class BoundedSocketWriteQueue<TChunk extends string | Uint8Array = string | Uint8Array> {
  private readonly maxBytes: number
  private readonly encodeWrite: LocalSocketEncodeWrite<TChunk>
  private blocked = false
  private drainArmed = false
  private socket: LocalChannelSocket<TChunk> | null = null
  private queue: TChunk[] = []
  private queuedBytes = 0

  constructor(options: { maxBytes: number; encodeWrite?: LocalSocketEncodeWrite<TChunk> }) {
    this.maxBytes = options.maxBytes
    this.encodeWrite = (options.encodeWrite ?? defaultEncodeWrite) as LocalSocketEncodeWrite<TChunk>
  }

  get pendingBytes(): number {
    return this.queuedBytes
  }

  enqueueOrWrite(socket: LocalChannelSocket<TChunk>, line: string): LocalSocketWriteStatus {
    const encoded = this.encodeWrite(line)
    const size =
      typeof encoded === 'string' ? Buffer.byteLength(encoded, 'utf8') : encoded.byteLength
    if (this.socket !== socket) {
      this.clear()
      this.socket = socket
    }
    if (this.blocked || this.queue.length > 0) {
      if (this.queuedBytes + size > this.maxBytes) {
        return 'overflow'
      }
      this.queue.push(encoded)
      this.queuedBytes += size
      return 'queued'
    }
    if (!socket.write(encoded)) {
      this.blocked = true
      this.armDrain(socket)
    }
    return 'written'
  }

  enqueue(line: string): boolean {
    const encoded = this.encodeWrite(line)
    const size =
      typeof encoded === 'string' ? Buffer.byteLength(encoded, 'utf8') : encoded.byteLength
    if (this.queuedBytes + size > this.maxBytes) {
      return false
    }
    this.queue.push(encoded)
    this.queuedBytes += size
    return true
  }

  flush(socket: LocalChannelSocket<TChunk>, isCurrent: () => boolean = () => true): void {
    if (this.socket !== null && this.socket !== socket) return
    this.socket = socket
    this.blocked = false
    while (this.queue.length > 0) {
      if (!isCurrent() || socket.destroyed) {
        this.clear()
        return
      }
      const next = this.queue.shift()
      if (next === undefined) {
        return
      }
      this.queuedBytes -=
        typeof next === 'string' ? Buffer.byteLength(next, 'utf8') : next.byteLength
      if (!socket.write(next)) {
        this.blocked = true
        this.armDrain(socket)
        return
      }
    }
  }

  clear(): void {
    this.blocked = false
    this.drainArmed = false
    this.socket = null
    this.queue = []
    this.queuedBytes = 0
  }

  private armDrain(socket: LocalChannelSocket<TChunk>): void {
    if (this.drainArmed || this.socket !== socket) return
    this.drainArmed = true
    socket.once('drain', () => {
      if (this.socket !== socket) return
      this.drainArmed = false
      this.flush(socket, () => this.socket === socket)
    })
  }
}

export class SocketLivenessWatchdog<TChunk extends string | Uint8Array = string | Uint8Array> {
  private readonly pingIntervalMs: number
  private readonly idleTimeoutMs: number
  private readonly encodeWrite: LocalSocketEncodeWrite<TChunk>
  private timer: ReturnType<typeof setInterval> | null = null
  private lastInboundAt = 0

  constructor(options: {
    pingIntervalMs: number
    idleTimeoutMs: number
    encodeWrite?: LocalSocketEncodeWrite<TChunk>
  }) {
    this.pingIntervalMs = options.pingIntervalMs
    this.idleTimeoutMs = options.idleTimeoutMs
    this.encodeWrite = (options.encodeWrite ?? defaultEncodeWrite) as LocalSocketEncodeWrite<TChunk>
  }

  touch(): void {
    this.lastInboundAt = Date.now()
  }

  start(
    socket: LocalChannelSocket<TChunk>,
    options: {
      isCurrent: () => boolean
      onIdleTimeout: (socket: LocalChannelSocket<TChunk>) => void
      onSendError: (socket: LocalChannelSocket<TChunk>) => void
    }
  ): void {
    this.stop()
    this.lastInboundAt = Date.now()
    const pingLine = this.encodeWrite(
      `${JSON.stringify({
        type: 'ping',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION
      })}\n`
    )
    this.timer = setInterval(() => {
      if (!options.isCurrent() || socket.destroyed) {
        this.stop()
        return
      }
      if (Date.now() - this.lastInboundAt > this.idleTimeoutMs) {
        options.onIdleTimeout(socket)
        return
      }
      try {
        socket.write(pingLine)
      } catch {
        options.onSendError(socket)
      }
    }, this.pingIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

export function isTerminalResponseEvent(event: TerminalServerEvent): boolean {
  return event.type === 'terminals' || event.type === 'opened' || event.type === 'error'
}

export function getTerminalEventId(event: TerminalServerEvent): string | null {
  return 'terminalId' in event && typeof event.terminalId === 'string' ? event.terminalId : null
}

export function formatTerminalErrorMessage(code: string, message: string): string {
  const prefix = `${code}:`
  return message.startsWith(prefix) ? message : `${prefix}${message}`
}

export type ParseFrameResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: 'invalid_json' | 'invalid_schema'; error: unknown }

export function parseTerminalServerEventLine(line: string): ParseFrameResult<TerminalServerEvent> {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch (error) {
    return { ok: false, kind: 'invalid_json', error }
  }
  const parsed = TerminalServerEventSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, kind: 'invalid_schema', error: parsed.error }
  }
  return { ok: true, data: parsed.data }
}

export function parseDataPlaneAuthAckLine(line: string): boolean {
  let hello: unknown
  try {
    hello = JSON.parse(line)
  } catch {
    return false
  }
  return (
    typeof hello === 'object' &&
    hello !== null &&
    !Array.isArray(hello) &&
    'type' in hello &&
    hello.type === 'authenticated'
  )
}

export function parseDataPlaneServerMessageLine(
  line: string
): ParseFrameResult<LocalLoroDataPlaneServerMessage> {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch (error) {
    return { ok: false, kind: 'invalid_json', error }
  }
  const parsed = LocalLoroDataPlaneServerMessageSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, kind: 'invalid_schema', error: parsed.error }
  }
  return { ok: true, data: parsed.data }
}

export function parseDataPlaneClientMessage(
  value: unknown
): LocalLoroDataPlaneClientMessage | null {
  const parsed = LocalLoroDataPlaneClientMessageSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export interface LocalTerminalChannelOptions<
  TChunk extends string | Uint8Array = string | Uint8Array
> {
  resolveSocketPath: () => string | null
  createSocket?: (socketPath: string) => LocalChannelSocket<TChunk>
  encodeWrite?: LocalSocketEncodeWrite<TChunk>
  maxFrameBytes?: number
  maxPendingWriteBytes?: number
  canConnect?: () => boolean
  onEvent: (event: TerminalServerEvent) => void
  onProtocolError: (error: Error, rawError: unknown) => void
  onSocketError?: (error: Error, reason: string) => void
  onSocketClose?: (reason: string) => void
  onFrameOverflow?: () => void
}

export class LocalTerminalChannel<TChunk extends string | Uint8Array = string | Uint8Array> {
  private readonly resolveSocketPath: () => string | null
  private readonly createSocket: (socketPath: string) => LocalChannelSocket<TChunk>
  private readonly encodeWrite: LocalSocketEncodeWrite<TChunk>
  private readonly maxFrameBytes: number
  private readonly canConnect: () => boolean
  private readonly onEvent: (event: TerminalServerEvent) => void
  private readonly onProtocolError: (error: Error, rawError: unknown) => void
  private readonly onSocketError?: (error: Error, reason: string) => void
  private readonly onSocketClose?: (reason: string) => void
  private readonly onFrameOverflow?: () => void
  private readonly pendingWrites: BoundedSocketWriteQueue<TChunk>

  private socket: LocalChannelSocket<TChunk> | null = null
  private connecting: Promise<void> | null = null
  private connected = false

  constructor(options: LocalTerminalChannelOptions<TChunk>) {
    this.resolveSocketPath = options.resolveSocketPath
    this.createSocket =
      options.createSocket ??
      ((socketPath) => net.createConnection(socketPath) as unknown as LocalChannelSocket<TChunk>)
    this.encodeWrite = (options.encodeWrite ?? defaultEncodeWrite) as LocalSocketEncodeWrite<TChunk>
    this.maxFrameBytes = options.maxFrameBytes ?? LOCAL_TERMINAL_MAX_FRAME_BYTES
    this.canConnect = options.canConnect ?? (() => true)
    this.onEvent = options.onEvent
    this.onProtocolError = options.onProtocolError
    this.onSocketError = options.onSocketError
    this.onSocketClose = options.onSocketClose
    this.onFrameOverflow = options.onFrameOverflow
    this.pendingWrites = new BoundedSocketWriteQueue<TChunk>({
      maxBytes: options.maxPendingWriteBytes ?? LOCAL_TERMINAL_PENDING_WRITES_MAX_BYTES,
      encodeWrite: this.encodeWrite
    })
  }

  ensureSocket(): boolean {
    if (!this.canConnect()) return false
    if (this.socket && !this.socket.destroyed) return true
    let socketPath: string | null
    try {
      socketPath = this.resolveSocketPath()
    } catch {
      return false
    }
    if (!socketPath) return false
    void this.openSocket(socketPath).catch(() => {})
    return true
  }

  async ensureConnected(): Promise<void> {
    if (!this.canConnect()) {
      throw new Error('terminal_socket_unavailable')
    }
    if (this.socket && !this.socket.destroyed) {
      if (this.connecting) return await this.connecting
      return
    }
    if (this.connecting) {
      return await this.connecting
    }
    const socketPath = this.resolveSocketPath()
    if (!socketPath) {
      throw new Error('terminal_socket_unavailable')
    }
    return await this.openSocket(socketPath)
  }

  writeRaw(message: unknown): 'ok' | 'unavailable' | 'invalid' {
    const serialized = stringifyJsonLine(message)
    if (!serialized.ok) return 'invalid'
    const socket = this.socket
    if (!socket || socket.destroyed) {
      throw new Error('terminal_socket_unavailable')
    }
    socket.write(this.encodeWrite(serialized.line))
    return 'ok'
  }

  sendBuffered(message: unknown): 'ok' | 'unavailable' | 'invalid' | 'overflow' {
    const serialized = stringifyJsonLine(message)
    if (!serialized.ok) return 'invalid'
    if (!this.ensureSocket()) return 'unavailable'
    const socket = this.socket
    if (!socket || socket.destroyed) return 'unavailable'
    if (this.connected && !this.connecting) {
      const status = this.pendingWrites.enqueueOrWrite(socket, serialized.line)
      if (status === 'overflow') {
        this.teardown('terminal_socket_backpressure')
        return 'overflow'
      }
      return 'ok'
    }
    if (!this.pendingWrites.enqueue(serialized.line)) {
      this.teardown('terminal_socket_backpressure')
      return 'overflow'
    }
    return 'ok'
  }

  pause(): void {
    this.socket?.pause?.()
  }

  resume(): void {
    this.socket?.resume?.()
  }

  teardown(_reason = 'terminal_socket_closed'): void {
    const socket = this.socket
    this.socket = null
    this.connecting = null
    this.connected = false
    this.pendingWrites.clear()
    if (socket) {
      try {
        socket.destroy()
      } catch {}
    }
  }

  private openSocket(socketPath: string): Promise<void> {
    if (this.socket) {
      const stale = this.socket
      this.socket = null
      this.connecting = null
      this.connected = false
      this.pendingWrites.clear()
      try {
        stale.destroy()
      } catch {}
    }

    const promise = new Promise<void>((resolve, reject) => {
      const socket = this.createSocket(socketPath)
      this.socket = socket
      this.connected = false
      let connectSettled = false
      const settleConnectResolve = (): void => {
        if (connectSettled) return
        connectSettled = true
        resolve()
      }
      const settleConnectReject = (error: unknown): void => {
        if (connectSettled) return
        connectSettled = true
        reject(error)
      }

      // Events of a destroyed or replaced socket must not corrupt its successor.
      const current = (): boolean => this.socket === socket

      const splitLines = createBoundedJsonLineSplitter({
        maxBufferBytes: this.maxFrameBytes,
        onOverflow: () => {
          if (!current()) return
          this.onFrameOverflow?.()
        },
        onLine: (line) => {
          if (!current() || socket.destroyed) return
          const parsed = parseTerminalServerEventLine(line)
          if (!parsed.ok) {
            const detail =
              parsed.error instanceof Error ? parsed.error.message : String(parsed.error)
            const relayError = new Error(`invalid_terminal_server_event:${detail}`)
            this.socket = null
            this.connecting = null
            this.connected = false
            this.pendingWrites.clear()
            try {
              socket.destroy()
            } catch {}
            this.onProtocolError(relayError, parsed.error)
            settleConnectReject(relayError)
            return
          }
          this.onEvent(parsed.data)
        }
      })

      socket.once('connect', () => {
        if (!current()) return
        this.connected = true
        this.connecting = null
        this.pendingWrites.flush(socket, current)
        settleConnectResolve()
      })

      socket.on('error', (error) => {
        if (!current()) {
          settleConnectReject(error)
          return
        }
        const err = error instanceof Error ? error : new Error(String(error))
        const msg = err.message
        const reason = msg.startsWith('daemon_unavailable:') ? msg : `daemon_unavailable:${msg}`
        this.socket = null
        this.connecting = null
        this.connected = false
        this.pendingWrites.clear()
        this.onSocketError?.(err, reason)
        settleConnectReject(err)
      })

      socket.on('close', () => {
        if (!current()) {
          settleConnectReject(new Error('terminal_socket_closed'))
          return
        }
        this.socket = null
        this.connecting = null
        this.connected = false
        this.pendingWrites.clear()
        this.onSocketClose?.('terminal_socket_closed')
        settleConnectReject(new Error('terminal_socket_closed'))
      })

      socket.on('data', (chunk) => {
        if (current() && !socket.destroyed) {
          splitLines(chunk)
        }
      })
    })
    this.connecting = promise
    return promise
  }
}

export interface LocalDataPlaneChannelOptions<
  TChunk extends string | Uint8Array = string | Uint8Array
> {
  resolveEndpoint: () => LocalDataPlaneEndpoint | null
  createSocket?: (socketPath: string) => LocalChannelSocket<TChunk>
  encodeWrite?: LocalSocketEncodeWrite<TChunk>
  authTimeoutMs?: number
  pingIntervalMs?: number
  idleTimeoutMs?: number
  redialMinDelayMs?: number
  redialMaxDelayMs?: number
  maxFrameBytes?: number
  maxPendingWriteBytes?: number
  hasActiveConsumers: () => boolean
  canConnect?: () => boolean
  onConnectionChange: (connected: boolean) => void
  onMessage: (message: LocalLoroDataPlaneServerMessage) => void
  onFrameOverflow?: () => void
  onWriteQueueOverflow?: () => void
  onIdleTimeout?: () => void
}

export class LocalDataPlaneChannel<TChunk extends string | Uint8Array = string | Uint8Array> {
  private readonly resolveEndpoint: () => LocalDataPlaneEndpoint | null
  private readonly createSocket: (socketPath: string) => LocalChannelSocket<TChunk>
  private readonly encodeWrite: LocalSocketEncodeWrite<TChunk>
  private readonly authTimeoutMs: number
  private readonly maxFrameBytes: number
  private readonly hasActiveConsumers: () => boolean
  private readonly canConnect: () => boolean
  private readonly onConnectionChange: (connected: boolean) => void
  private readonly onMessage: (message: LocalLoroDataPlaneServerMessage) => void
  private readonly onFrameOverflow?: () => void
  private readonly onWriteQueueOverflow?: () => void
  private readonly onIdleTimeout?: () => void
  private readonly redialTimer: ExponentialBackoffTimer
  private readonly watchdog: SocketLivenessWatchdog<TChunk>
  private readonly writeQueue: BoundedSocketWriteQueue<TChunk>

  private socket: LocalChannelSocket<TChunk> | null = null
  private connecting: Promise<void> | null = null
  private connected = false
  private enabled = true
  private destroyed = false

  constructor(options: LocalDataPlaneChannelOptions<TChunk>) {
    this.resolveEndpoint = options.resolveEndpoint
    this.createSocket =
      options.createSocket ??
      ((socketPath) => net.createConnection(socketPath) as unknown as LocalChannelSocket<TChunk>)
    this.encodeWrite = (options.encodeWrite ?? defaultEncodeWrite) as LocalSocketEncodeWrite<TChunk>
    this.authTimeoutMs = options.authTimeoutMs ?? LOCAL_DATA_PLANE_AUTH_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES
    this.hasActiveConsumers = options.hasActiveConsumers
    this.canConnect = options.canConnect ?? (() => true)
    this.onConnectionChange = options.onConnectionChange
    this.onMessage = options.onMessage
    this.onFrameOverflow = options.onFrameOverflow
    this.onWriteQueueOverflow = options.onWriteQueueOverflow
    this.onIdleTimeout = options.onIdleTimeout
    this.redialTimer = new ExponentialBackoffTimer({
      minDelayMs: options.redialMinDelayMs ?? LOCAL_DATA_PLANE_REDIAL_MIN_DELAY_MS,
      maxDelayMs: options.redialMaxDelayMs ?? LOCAL_DATA_PLANE_REDIAL_MAX_DELAY_MS
    })
    this.watchdog = new SocketLivenessWatchdog<TChunk>({
      pingIntervalMs: options.pingIntervalMs ?? LOCAL_DATA_PLANE_PING_INTERVAL_MS,
      idleTimeoutMs: options.idleTimeoutMs ?? LOCAL_DATA_PLANE_IDLE_TIMEOUT_MS,
      encodeWrite: this.encodeWrite
    })
    this.writeQueue = new BoundedSocketWriteQueue<TChunk>({
      maxBytes: options.maxPendingWriteBytes ?? LOCAL_DATA_PLANE_PENDING_WRITES_MAX_BYTES,
      encodeWrite: this.encodeWrite
    })
  }

  get isConnected(): boolean {
    return this.connected
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled || this.destroyed) return
    this.enabled = enabled
    if (enabled) {
      if (this.hasActiveConsumers()) {
        void this.ensureConnected().catch(() => this.scheduleRedial())
      }
      return
    }
    this.redialTimer.clear()
    this.dropSocket(new Error('loro_data_plane_relay_disabled'))
  }

  wake(): void {
    if (
      this.destroyed ||
      !this.enabled ||
      !this.canConnect() ||
      this.connected ||
      !this.hasActiveConsumers()
    ) {
      return
    }
    this.redialTimer.clear()
    this.redialTimer.reset()
    void this.ensureConnected().catch(() => this.scheduleRedial())
  }

  scheduleRedial(): void {
    if (
      this.destroyed ||
      !this.enabled ||
      !this.canConnect() ||
      this.redialTimer.isScheduled ||
      !this.hasActiveConsumers()
    ) {
      return
    }
    if (this.socket && !this.socket.destroyed) return
    this.redialTimer.schedule(() => {
      void this.ensureConnected().catch(() => this.scheduleRedial())
    })
  }

  async ensureConnected(): Promise<void> {
    if (this.destroyed) throw new Error('loro_data_plane_relay_destroyed')
    if (!this.enabled) throw new Error('loro_data_plane_relay_disabled')
    if (!this.canConnect()) throw new Error('loro_data_plane_socket_unavailable')
    if (this.connected && this.socket && !this.socket.destroyed) return
    if (this.connecting) return await this.connecting
    // A destroyed socket whose close has not arrived yet is retired here, so
    // consumers still see the false → true transition and rejoin.
    if (this.socket) this.dropSocket()

    const endpoint = this.resolveEndpoint()
    if (!endpoint) {
      throw new Error('local_data_plane_endpoint_missing')
    }
    const socket = this.createSocket(endpoint.socketPath)
    const promise = new Promise<void>((resolve, reject) => {
      let authenticated = false
      let connectSettled = false
      const settleResolve = (): void => {
        if (connectSettled) return
        connectSettled = true
        resolve()
      }
      const settleReject = (error: unknown): void => {
        if (connectSettled) return
        connectSettled = true
        reject(error)
      }
      const authTimeout = setTimeout(
        () => socket.destroy(new Error('local_ipc_auth_timeout')),
        this.authTimeoutMs
      )
      authTimeout.unref?.()
      this.socket = socket

      // Events of a disabled, destroyed, or replaced socket must not affect its successor.
      const current = (): boolean => this.socket === socket

      const splitLines = createBoundedJsonLineSplitter({
        maxBufferBytes: this.maxFrameBytes,
        onOverflow: () => {
          if (!current()) return
          this.onFrameOverflow?.()
        },
        onLine: (line) => {
          if (!current()) return
          if (!authenticated) {
            if (!parseDataPlaneAuthAckLine(line)) {
              socket.destroy()
              return
            }
            authenticated = true
            clearTimeout(authTimeout)
            this.connecting = null
            this.redialTimer.reset()
            this.watchdog.start(socket, {
              isCurrent: current,
              onIdleTimeout: (staleSocket) => {
                this.onIdleTimeout?.()
                staleSocket.destroy()
              },
              onSendError: (staleSocket) => {
                staleSocket.destroy()
              }
            })
            this.setConnected(true)
            settleResolve()
            return
          }
          if (socket.destroyed) return
          const parsed = parseDataPlaneServerMessageLine(line)
          if (!parsed.ok) {
            if (parsed.kind === 'invalid_json') {
              socket.destroy()
            }
            return
          }
          if (parsed.data.type === 'pong') {
            return
          }
          this.onMessage(parsed.data)
        }
      })

      socket.once('connect', () => {
        if (!current()) return
        socket.write(
          this.encodeWrite(`${JSON.stringify({ type: 'authenticate', token: endpoint.token })}\n`)
        )
      })
      socket.on('error', (error) => {
        clearTimeout(authTimeout)
        if (current()) this.connecting = null
        settleReject(error)
      })
      socket.on('close', () => {
        clearTimeout(authTimeout)
        settleReject(new Error('local_ipc_connection_closed'))
        if (!current()) return
        this.dropSocket()
        this.scheduleRedial()
      })
      socket.on('data', (chunk) => {
        if (!current()) return
        this.watchdog.touch()
        // Raw bytes keep stateful UTF-8 decoding intact across chunk boundaries.
        splitLines(chunk)
      })
    })
    this.connecting = promise
    return await promise
  }

  write(message: LocalLoroDataPlaneClientMessage): 'ok' | 'unavailable' | 'invalid' | 'overflow' {
    const socket = this.socket
    if (this.destroyed || !this.enabled || !this.connected || !socket || socket.destroyed) {
      return 'unavailable'
    }
    const serialized = stringifyJsonLine(message)
    if (!serialized.ok) return 'invalid'
    const status = this.writeQueue.enqueueOrWrite(socket, serialized.line)
    if (status === 'overflow') {
      this.onWriteQueueOverflow?.()
      this.dropSocket(new Error('loro_data_plane_socket_backpressure'))
      this.scheduleRedial()
      return 'overflow'
    }
    return 'ok'
  }

  pause(): void {
    this.socket?.pause?.()
  }

  resume(): void {
    this.socket?.resume?.()
  }

  teardown(): void {
    this.redialTimer.clear()
    this.dropSocket()
  }

  destroy(): void {
    this.destroyed = true
    this.redialTimer.clear()
    this.watchdog.stop()
    this.writeQueue.clear()
    const socket = this.socket
    this.socket = null
    this.connecting = null
    this.connected = false
    if (socket) {
      try {
        socket.destroy()
      } catch {}
    }
  }

  private dropSocket(error?: Error): void {
    const socket = this.socket
    this.socket = null
    this.connecting = null
    this.watchdog.stop()
    this.writeQueue.clear()
    this.setConnected(false)
    if (socket) {
      try {
        socket.destroy(error)
      } catch {}
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return
    this.connected = next
    this.onConnectionChange(next)
  }
}
