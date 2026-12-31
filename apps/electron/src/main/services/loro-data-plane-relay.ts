import net from 'node:net'
import type { WebContents } from 'electron'
import {
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  type LocalLoroDataPlaneClientMessage,
  type LocalLoroDataPlaneServerMessage
} from '@lody/shared/local-loro-data-plane'
import { isWebContentsUnavailable, removeWebContentsListener, sendToWebContents } from '../utils'
import { LocalDataPlaneChannel, type LocalDataPlaneEndpoint } from './local-socket-channels'

/**
 * Persistent bridge between renderer windows and the CLI data-plane push server.
 * This holds one long-lived socket to the daemon: it forwards renderer client
 * messages and fans server pushes out to attached renderers via
 * `webContents.send`, plus a connection-status channel the renderer's transport
 * uses to drive resync.
 *
 * Peer lifecycle: the relay records which peerIds each WebContents has used and
 * synthesizes a `detach` for them when the window is destroyed or navigates
 * (reload) — a dead renderer cannot send its own goodbye, and without it the
 * daemon would hold its room subscriptions for the life of the shared socket.
 */
export class LoroDataPlaneRelay {
  private readonly channel: LocalDataPlaneChannel
  private destroyed = false
  private readonly senders = new Set<WebContents>()
  private readonly senderCleanups = new Map<WebContents, () => void>()
  // sender → (peerId → workspaceId), for synthesized detach.
  private readonly sendersPeers = new Map<WebContents, Map<string, string>>()
  // peerId → sender, so peer-addressed server pushes unicast instead of broadcasting to all windows.
  private readonly peerSenders = new Map<string, WebContents>()

  constructor(
    endpoint: () => LocalDataPlaneEndpoint,
    createSocket: (socketPath: string) => net.Socket = (path) => net.createConnection(path)
  ) {
    this.channel = new LocalDataPlaneChannel({
      resolveEndpoint: endpoint,
      createSocket,
      hasActiveConsumers: () => this.senders.size > 0,
      onConnectionChange: (connected) => {
        for (const sender of [...this.senders]) {
          this.deliver(sender, 'loro.status', connected)
        }
      },
      onMessage: (message) => {
        this.publish(message)
      },
      onFrameOverflow: () => {
        console.warn('[loro-data-plane-relay] oversized frame from daemon dropped')
      },
      onWriteQueueOverflow: () => {
        console.warn('[loro-data-plane-relay] daemon socket write queue exceeded; reconnecting')
      },
      onIdleTimeout: () => {
        console.warn('[loro-data-plane-relay] daemon socket idle; reconnecting')
      }
    })
  }

  setEnabled(enabled: boolean): void {
    if (this.destroyed || this.channel.isEnabled === enabled) return
    if (!enabled) {
      this.sendersPeers.clear()
      this.peerSenders.clear()
    }
    this.channel.setEnabled(enabled)
  }

  /**
   * Immediately wakes a sleeping redial backoff when the embedded CLI comes up,
   * eliminating the 1s–30s blind wait after early renderer attachment.
   */
  wake(): void {
    this.channel.wake()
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
      this.deliver(sender, 'loro.status', this.channel.isConnected)
      if (!this.senders.has(sender)) return false
    }
    if (this.channel.isEnabled) {
      void this.channel.ensureConnected().catch(() => this.channel.scheduleRedial())
    }
    return true
  }

  isConnected(): boolean {
    return this.channel.isConnected
  }

  send(message: LocalLoroDataPlaneClientMessage, sender?: WebContents): void {
    if (this.destroyed) return
    if (sender !== undefined && !this.attachSender(sender)) return
    if (!this.channel.isEnabled) return
    this.trackPeer(message, sender)
    void this.channel
      .ensureConnected()
      .then(() => {
        if (sender !== undefined && !this.senders.has(sender)) return
        this.channel.write(message)
      })
      .catch(() => {
        // Drop while disconnected; protocol v3+ recovers by design — the status
        // channel flips on reconnect, adapters rejoin, and join reconciliation
        // re-uploads anything the daemon is missing.
        this.channel.scheduleRedial()
      })
  }

  destroy(): void {
    this.destroyed = true
    this.channel.destroy()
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
    if (!this.channel.isConnected) return
    for (const [peerId, workspaceId] of peers) {
      const result = this.channel.write({
        type: 'detach',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId,
        peerId
      })
      if (result !== 'ok') {
        return
      }
    }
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
}
