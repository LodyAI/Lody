import net from 'node:net'
import type { WebContents } from 'electron'
import {
  createJsonLineSplitter,
  LocalLoroDataPlaneServerMessageSchema,
  LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  type LocalLoroDataPlaneClientMessage,
  type LocalLoroDataPlaneServerMessage
} from '@lody/shared/local-loro-data-plane'
import { isWebContentsUnavailable, removeWebContentsListener, sendToWebContents } from '../utils'

// Liveness watchdog (plan-mandated idle watchdog for the data plane): ping the
// daemon on an interval and treat a silent socket as dead — a stalled push
// channel must surface as `disconnected` (renderers show degraded state and
// rejoin on recovery), never as a permanently stale UI.
const PING_INTERVAL_MS = 15_000
const IDLE_TIMEOUT_MS = 45_000

// Redial backoff while any renderer is attached: the daemon restarting (or
// starting after Electron) must never require a window reload to resync.
const REDIAL_MIN_DELAY_MS = 1_000
const REDIAL_MAX_DELAY_MS = 30_000

// Hard memory cap for renderer→daemon frames queued while the daemon socket is
// applying backpressure. Renderer traffic is CRDT deltas (small); hitting
// this means the daemon stopped reading entirely, so reconnecting (and letting
// join reconciliation reconverge) beats buffering without bound. This is a
// safety net, NOT flow control — ordinary backpressure just queues and drains.
const PENDING_DAEMON_WRITES_MAX_BYTES = 64 * 1024 * 1024

type PendingDaemonWrite = {
  line: string
}

/**
 * Persistent bridge between renderer windows and the CLI data-plane push server.
 * This holds one long-lived socket to the daemon: it forwards renderer client
 * messages and fans server pushes out to EVERY attached renderer via
 * `webContents.send` (a dumb broadcast pipe — protocol v3 messages are
 * peer-addressed, and renderer adapters filter by workspaceId + peerId), plus a
 * connection-status channel the renderer's transport uses to drive resync.
 *
 * Peer lifecycle: the relay records which peerIds each WebContents has used and
 * synthesizes a `detach` for them when the window is destroyed or navigates
 * (reload) — a dead renderer cannot send its own goodbye, and without it the
 * daemon would hold its room subscriptions for the life of the shared socket.
 */
export class LoroDataPlaneRelay {
  private readonly endpoint: () => { socketPath: string; token: string }
  private readonly createSocket: (socketPath: string) => net.Socket
  private socket: net.Socket | null = null
  private connecting: Promise<void> | null = null
  private connected = false
  private enabled = true
  private destroyed = false
  private readonly senders = new Set<WebContents>()
  private readonly senderCleanups = new Map<WebContents, () => void>()
  // sender → (peerId → workspaceId), for synthesized detach.
  private readonly sendersPeers = new Map<WebContents, Map<string, string>>()
  // peerId → sender, so peer-addressed server pushes unicast instead of broadcasting to all windows.
  private readonly peerSenders = new Map<string, WebContents>()
  private redialTimer: NodeJS.Timeout | null = null
  private redialAttempt = 0
  private pingTimer: NodeJS.Timeout | null = null
  private lastInboundAt = 0
  // Drain-aware outbound queue for the daemon socket (see write()).
  private daemonWriteBlocked = false
  private pendingDaemonWrites: PendingDaemonWrite[] = []
  private pendingDaemonBytes = 0

  constructor(
    endpoint: () => { socketPath: string; token: string },
    createSocket: (socketPath: string) => net.Socket = (path) => net.createConnection(path)
  ) {
    this.endpoint = endpoint
    this.createSocket = createSocket
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled || this.destroyed) return
    this.enabled = enabled

    if (enabled) {
      if (this.senders.size > 0) {
        void this.ensureConnected().catch(() => this.scheduleRedial())
      }
      return
    }

    this.clearRedialTimer()
    this.sendersPeers.clear()
    this.peerSenders.clear()
    const socket = this.socket
    // Also releases the dial, so re-enabling starts a fresh socket at once.
    this.dropSocket()
    socket?.destroy(new Error('loro_data_plane_relay_disabled'))
  }

  /**
   * Immediately wakes a sleeping redial backoff when the embedded CLI comes up,
   * eliminating the 1s–30s blind wait after early renderer attachment.
   */
  wake(): void {
    if (this.destroyed || !this.enabled || this.connected || this.senders.size === 0) return
    this.clearRedialTimer()
    this.redialAttempt = 0
    void this.ensureConnected().catch(() => this.scheduleRedial())
  }

  attachSender(sender: WebContents | undefined): boolean {
    if (this.destroyed || !sender) return false
    if (isWebContentsUnavailable(sender)) {
      this.detachSender(sender)
      return false
    }
    if (!this.senders.has(sender)) {
      this.senders.add(sender)
      const releasePeers = (): void => this.releaseSenderPeers(sender)
      const onDestroyed = (): void => this.detachSender(sender)
      this.senderCleanups.set(sender, () => {
        removeWebContentsListener(sender, 'destroyed', onDestroyed)
        removeWebContentsListener(sender, 'did-navigate', releasePeers)
        removeWebContentsListener(sender, 'render-process-gone', releasePeers)
      })
      try {
        sender.once('destroyed', onDestroyed)
        // A main-frame navigation (incl. reload) tears down the JS context: its
        // adapters are gone and will rejoin with fresh peerIds, so detach the old
        // ones server-side.
        sender.on('did-navigate', releasePeers)
        sender.on('render-process-gone', releasePeers)
      } catch {
        this.detachSender(sender)
        return false
      }
      // Seed the newly-attached renderer with the current connection state so its
      // transport can join immediately when the daemon is already reachable.
      this.deliver(sender, 'loro.status', this.connected)
      if (!this.senders.has(sender)) return false
    }
    if (this.enabled) {
      void this.ensureConnected().catch(() => this.scheduleRedial())
    }
    return true
  }

  isConnected(): boolean {
    return this.connected
  }

  send(message: LocalLoroDataPlaneClientMessage, sender?: WebContents): void {
    if (this.destroyed) return
    if (sender !== undefined && !this.attachSender(sender)) return
    if (!this.enabled) return
    this.trackPeer(message, sender)
    void this.ensureConnected()
      .then(() => {
        if (sender !== undefined && !this.senders.has(sender)) return
        this.write(message)
      })
      .catch(() => {
        // Drop while disconnected; protocol v3 recovers by design — the status
        // channel flips on reconnect, adapters rejoin, and join reconciliation
        // re-uploads anything the daemon is missing.
        this.scheduleRedial()
      })
  }

  destroy(): void {
    this.destroyed = true
    this.clearRedialTimer()
    this.stopPingLoop()
    this.clearPendingDaemonWrites()
    this.socket?.destroy()
    this.socket = null
    this.connecting = null
    for (const cleanup of this.senderCleanups.values()) {
      cleanup()
    }
    this.senderCleanups.clear()
    this.senders.clear()
    this.sendersPeers.clear()
    this.peerSenders.clear()
  }

  private detachSender(sender: WebContents): void {
    this.senders.delete(sender)
    const cleanup = this.senderCleanups.get(sender)
    if (cleanup) {
      this.senderCleanups.delete(sender)
      cleanup()
    }
    this.releaseSenderPeers(sender)
  }

  private trackPeer(message: LocalLoroDataPlaneClientMessage, sender?: WebContents): void {
    if (!sender || message.type === 'ping') return
    let peers = this.sendersPeers.get(sender)
    if (!peers) {
      peers = new Map()
      this.sendersPeers.set(sender, peers)
    }
    if (message.type === 'detach') {
      peers.delete(message.peerId)
      if (this.peerSenders.get(message.peerId) === sender) {
        this.peerSenders.delete(message.peerId)
      }
      return
    }
    peers.set(message.peerId, message.workspaceId)
    this.peerSenders.set(message.peerId, sender)
  }

  private releaseSenderPeers(sender: WebContents): void {
    const peers = this.sendersPeers.get(sender)
    this.sendersPeers.delete(sender)
    if (!peers || peers.size === 0) return
    for (const peerId of peers.keys()) {
      if (this.peerSenders.get(peerId) === sender) {
        this.peerSenders.delete(peerId)
      }
    }
    if (!this.connected) return
    for (const [peerId, workspaceId] of peers) {
      try {
        this.write({
          type: 'detach',
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
          workspaceId,
          peerId
        })
      } catch {
        // Socket already gone — the daemon drops these peers on disconnect.
        return
      }
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.destroyed) throw new Error('loro_data_plane_relay_destroyed')
    if (!this.enabled) throw new Error('loro_data_plane_relay_disabled')
    if (this.connected && this.socket && !this.socket.destroyed) return
    if (this.connecting) return await this.connecting
    // A destroyed socket whose close has not arrived yet is retired here, so
    // renderers still see the disconnect and rejoin on the new connection.
    if (this.socket) this.dropSocket()

    const endpoint = this.endpoint()
    const socket = this.createSocket(endpoint.socketPath)
    this.connecting = new Promise<void>((resolve, reject) => {
      let authenticated = false
      const authTimeout = setTimeout(
        () => socket.destroy(new Error('local_ipc_auth_timeout')),
        5_000
      )
      authTimeout.unref?.()
      this.socket = socket
      const splitLines = createJsonLineSplitter({
        onLine: (line) => {
          if (!current()) return
          if (!authenticated) {
            let hello: unknown
            try {
              hello = JSON.parse(line)
            } catch {
              socket.destroy()
              return
            }
            if (
              !hello ||
              typeof hello !== 'object' ||
              !('type' in hello) ||
              hello.type !== 'authenticated'
            ) {
              socket.destroy()
              return
            }
            authenticated = true
            clearTimeout(authTimeout)
            this.connecting = null
            this.redialAttempt = 0
            this.lastInboundAt = Date.now()
            this.startPingLoop(socket)
            this.setConnected(true)
            resolve()
            return
          }
          this.handleLine(socket, line)
        },
        // Defense-in-depth: a compliant daemon never sends an oversized frame
        // (sender-side budget); cap main-process buffering against a
        // non-compliant one and skip the frame rather than kill the socket.
        maxBufferBytes: LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
        onOverflow: () => {
          console.warn('[loro-data-plane-relay] oversized frame from daemon dropped')
        }
      })

      // Events of a socket that was disabled, destroyed or replaced must not
      // touch the connection state of its successor.
      const current = (): boolean => this.socket === socket
      socket.once('connect', () => {
        if (!current()) return
        socket.write(`${JSON.stringify({ type: 'authenticate', token: endpoint.token })}\n`)
      })
      socket.once('error', (error) => {
        clearTimeout(authTimeout)
        if (current()) this.connecting = null
        reject(error)
      })
      socket.on('close', () => {
        clearTimeout(authTimeout)
        reject(new Error('local_ipc_connection_closed'))
        if (!current()) return
        this.dropSocket()
        this.scheduleRedial()
      })
      socket.on('data', (chunk) => {
        this.lastInboundAt = Date.now()
        // Raw bytes on purpose: the splitter owns the stateful UTF-8 decode, so
        // a multi-byte character split across two socket chunks is not mangled
        // into U+FFFD (flock bundles carry file paths as literal UTF-8 JSON).
        splitLines(chunk)
      })
      socket.on('drain', () => this.flushPendingDaemonWrites(socket))
    })

    return await this.connecting
  }

  private dropSocket(): void {
    this.socket = null
    this.connecting = null
    this.stopPingLoop()
    // Frames queued for the dead socket are dropped: protocol v3+ recovers
    // by design (adapters rejoin on reconnect and join reconciliation
    // re-uploads anything the daemon is missing).
    this.clearPendingDaemonWrites()
    this.setConnected(false)
  }

  private scheduleRedial(): void {
    if (this.destroyed || !this.enabled || this.redialTimer) return
    if (this.senders.size === 0) return
    if (this.socket && !this.socket.destroyed) return
    const delay = Math.min(
      REDIAL_MAX_DELAY_MS,
      REDIAL_MIN_DELAY_MS * 2 ** Math.min(this.redialAttempt, 30)
    )
    this.redialAttempt += 1
    this.redialTimer = setTimeout(() => {
      this.redialTimer = null
      void this.ensureConnected().catch(() => this.scheduleRedial())
    }, delay)
    this.redialTimer.unref?.()
  }

  private clearRedialTimer(): void {
    if (this.redialTimer) {
      clearTimeout(this.redialTimer)
      this.redialTimer = null
    }
  }

  private startPingLoop(socket: net.Socket): void {
    this.stopPingLoop()
    this.pingTimer = setInterval(() => {
      if (socket.destroyed) {
        this.stopPingLoop()
        return
      }
      if (Date.now() - this.lastInboundAt > IDLE_TIMEOUT_MS) {
        // Silent stall: no pong (or any frame) for the idle window. Drop the
        // socket; the close handler flips status and schedules a redial.
        console.warn('[loro-data-plane-relay] daemon socket idle; reconnecting')
        socket.destroy()
        return
      }
      try {
        socket.write(
          `${JSON.stringify({
            type: 'ping',
            protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION
          })}\n`
        )
      } catch {
        socket.destroy()
      }
    }, PING_INTERVAL_MS)
    this.pingTimer.unref?.()
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  // Drain-aware writes: backpressure from the daemon queues frames here (and
  // pauses direct writes) instead of destroying the socket — a busy daemon just
  // reads slower. Only the PENDING_DAEMON_WRITES_MAX_BYTES safety net (daemon
  // stopped reading entirely) still reconnects.
  private write(message: LocalLoroDataPlaneClientMessage): void {
    const socket = this.socket
    if (!this.enabled || !this.connected || !socket || socket.destroyed) {
      throw new Error('loro_data_plane_socket_unavailable')
    }
    const line = `${JSON.stringify(message)}\n`
    if (this.daemonWriteBlocked || this.pendingDaemonWrites.length > 0) {
      if (this.pendingDaemonBytes + line.length > PENDING_DAEMON_WRITES_MAX_BYTES) {
        console.warn('[loro-data-plane-relay] daemon socket write queue exceeded; reconnecting')
        socket.destroy()
        throw new Error('loro_data_plane_socket_backpressure')
      }
      this.pendingDaemonWrites.push({ line })
      this.pendingDaemonBytes += line.length
      return
    }
    this.daemonWriteBlocked = !socket.write(line)
  }

  private flushPendingDaemonWrites(socket: net.Socket): void {
    this.daemonWriteBlocked = false
    while (this.pendingDaemonWrites.length > 0) {
      if (socket.destroyed) {
        this.clearPendingDaemonWrites()
        return
      }
      const pending = this.pendingDaemonWrites[0]
      if (pending === undefined) {
        return
      }
      this.pendingDaemonWrites.shift()
      this.pendingDaemonBytes -= pending.line.length
      if (!socket.write(pending.line)) {
        this.daemonWriteBlocked = true
        return
      }
    }
  }

  private clearPendingDaemonWrites(): void {
    this.daemonWriteBlocked = false
    this.pendingDaemonWrites = []
    this.pendingDaemonBytes = 0
  }

  private handleLine(socket: net.Socket, line: string): void {
    if (socket.destroyed) return
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      socket.destroy()
      return
    }
    const parsed = LocalLoroDataPlaneServerMessageSchema.safeParse(raw)
    if (!parsed.success) return
    if (parsed.data.type === 'pong') {
      // Liveness only; `lastInboundAt` was already refreshed on the data event.
      return
    }
    this.publish(parsed.data)
  }

  private deliver(sender: WebContents, channel: 'loro.status', payload: boolean): void
  private deliver(
    sender: WebContents,
    channel: 'loro.event',
    payload: LocalLoroDataPlaneServerMessage
  ): void
  private deliver(
    sender: WebContents,
    channel: 'loro.status' | 'loro.event',
    payload: boolean | LocalLoroDataPlaneServerMessage
  ): void {
    const result = sendToWebContents(sender, channel, payload)
    if (result.status === 'disposed') {
      this.detachSender(sender)
      return
    }
    if (result.status === 'failed') {
      console.error(`[loro-data-plane-relay] failed to send ${channel} to renderer`, result.error)
    }
  }

  private publish(message: LocalLoroDataPlaneServerMessage): void {
    const peerId = 'peerId' in message ? message.peerId : undefined
    if (peerId !== undefined) {
      const target = this.peerSenders.get(peerId)
      if (target) {
        this.deliver(target, 'loro.event', message)
        return
      }
    }
    for (const sender of [...this.senders]) {
      this.deliver(sender, 'loro.event', message)
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return
    this.connected = next
    for (const sender of [...this.senders]) {
      this.deliver(sender, 'loro.status', next)
    }
  }
}
