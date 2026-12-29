import net from 'node:net';
import {
  createJsonLineSplitter,
  LocalLoroDataPlaneServerMessageSchema,
  LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  type LocalLoroDataPlaneClientMessage,
  type LocalLoroDataPlaneServerMessage,
} from '@lody/shared/local-loro-data-plane';
import { IPC_PUSH_CHANNELS } from '@lody/shared/electron-ipc';
import type { WebRelayClient } from './ipc-wire';

const PING_INTERVAL_MS = 15_000;
const IDLE_TIMEOUT_MS = 45_000;
const REDIAL_MIN_DELAY_MS = 1_000;
const REDIAL_MAX_DELAY_MS = 30_000;
const PENDING_DAEMON_WRITES_MAX_BYTES = 64 * 1024 * 1024;

type PendingDaemonWrite = {
  line: string;
};

export type LoroDataPlaneEndpoint = {
  socketPath: string;
  token: string;
};

/**
 * Persistent Electron-free bridge between browser WebSocket clients and the
 * local CLI daemon's Loro data-plane socket. Tracks per-client peerIds so
 * closing or reloading a browser tab synthesizes a clean `detach`.
 */
export class WebLoroDataPlaneRelay {
  private readonly endpoint: () => LoroDataPlaneEndpoint;
  private readonly createSocket: (socketPath: string) => net.Socket;
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private connected = false;
  private destroyed = false;
  private readonly clients = new Set<WebRelayClient>();
  private readonly clientPeers = new Map<WebRelayClient, Map<string, string>>();
  private readonly peerClients = new Map<string, WebRelayClient>();
  private redialTimer: NodeJS.Timeout | null = null;
  private redialAttempt = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastInboundAt = 0;
  private daemonWriteBlocked = false;
  private pendingDaemonWrites: PendingDaemonWrite[] = [];
  private pendingDaemonBytes = 0;

  constructor(
    endpoint: () => LoroDataPlaneEndpoint,
    createSocket: (socketPath: string) => net.Socket = (socketPath) =>
      net.createConnection(socketPath)
  ) {
    this.endpoint = endpoint;
    this.createSocket = createSocket;
  }

  attachClient(client: WebRelayClient): void {
    if (this.destroyed) return;
    if (!this.clients.has(client)) {
      this.clients.add(client);
      client.push(IPC_PUSH_CHANNELS.loroStatus, this.connected);
    }
    void this.ensureConnected().catch(() => this.scheduleRedial());
  }

  detachClient(client: WebRelayClient): void {
    this.clients.delete(client);
    this.releaseClientPeers(client);
  }

  isConnected(): boolean {
    return this.connected;
  }

  wake(): void {
    if (this.destroyed || this.connected || this.clients.size === 0) return;
    this.clearRedialTimer();
    this.redialAttempt = 0;
    void this.ensureConnected().catch(() => this.scheduleRedial());
  }

  send(message: LocalLoroDataPlaneClientMessage, client: WebRelayClient): void {
    if (this.destroyed) return;
    this.attachClient(client);
    this.trackPeer(message, client);
    void this.ensureConnected()
      .then(() => {
        if (!this.clients.has(client)) return;
        this.write(message);
      })
      .catch(() => {
        this.scheduleRedial();
      });
  }

  destroy(): void {
    this.destroyed = true;
    this.clearRedialTimer();
    this.stopPingLoop();
    this.clearPendingDaemonWrites();
    this.socket?.destroy();
    this.socket = null;
    this.connecting = null;
    this.clients.clear();
    this.clientPeers.clear();
    this.peerClients.clear();
  }

  private trackPeer(message: LocalLoroDataPlaneClientMessage, client: WebRelayClient): void {
    if (message.type === 'ping') return;
    let peers = this.clientPeers.get(client);
    if (!peers) {
      peers = new Map();
      this.clientPeers.set(client, peers);
    }
    if (message.type === 'detach') {
      peers.delete(message.peerId);
      if (this.peerClients.get(message.peerId) === client) {
        this.peerClients.delete(message.peerId);
      }
      return;
    }
    peers.set(message.peerId, message.workspaceId);
    this.peerClients.set(message.peerId, client);
  }

  private releaseClientPeers(client: WebRelayClient): void {
    const peers = this.clientPeers.get(client);
    this.clientPeers.delete(client);
    if (!peers || peers.size === 0) return;
    for (const peerId of peers.keys()) {
      if (this.peerClients.get(peerId) === client) {
        this.peerClients.delete(peerId);
      }
    }
    if (!this.connected) return;
    for (const [peerId, workspaceId] of peers) {
      try {
        this.write({
          type: 'detach',
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
          workspaceId,
          peerId,
        });
      } catch {
        return;
      }
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.destroyed) throw new Error('loro_data_plane_relay_destroyed');
    if (this.connected && this.socket && !this.socket.destroyed) return;
    if (this.connecting) return await this.connecting;
    if (this.socket) this.dropSocket();

    const endpoint = this.endpoint();
    const socket = this.createSocket(endpoint.socketPath);
    this.connecting = new Promise<void>((resolve, reject) => {
      let authenticated = false;
      const authTimeout = setTimeout(
        () => socket.destroy(new Error('local_ipc_auth_timeout')),
        5_000
      );
      authTimeout.unref?.();
      this.socket = socket;

      const current = (): boolean => this.socket === socket;
      const splitLines = createJsonLineSplitter({
        onLine: (line) => {
          if (!current()) return;
          if (!authenticated) {
            let hello: unknown;
            try {
              hello = JSON.parse(line);
            } catch {
              socket.destroy();
              return;
            }
            if (
              !hello ||
              typeof hello !== 'object' ||
              !('type' in hello) ||
              hello.type !== 'authenticated'
            ) {
              socket.destroy();
              return;
            }
            authenticated = true;
            clearTimeout(authTimeout);
            this.connecting = null;
            this.redialAttempt = 0;
            this.lastInboundAt = Date.now();
            this.startPingLoop(socket);
            this.setConnected(true);
            resolve();
            return;
          }
          this.handleLine(socket, line);
        },
        maxBufferBytes: LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
        onOverflow: () => {
          console.warn('[local-web/loro-relay] oversized frame from daemon dropped');
        },
      });

      socket.once('connect', () => {
        if (!current()) return;
        socket.write(`${JSON.stringify({ type: 'authenticate', token: endpoint.token })}\n`);
      });
      socket.once('error', (error) => {
        clearTimeout(authTimeout);
        if (current()) this.connecting = null;
        reject(error);
      });
      socket.on('close', () => {
        clearTimeout(authTimeout);
        reject(new Error('local_ipc_connection_closed'));
        if (!current()) return;
        this.dropSocket();
        this.scheduleRedial();
      });
      socket.on('data', (chunk) => {
        this.lastInboundAt = Date.now();
        splitLines(chunk);
      });
      socket.on('drain', () => this.flushPendingDaemonWrites(socket));
    });

    return await this.connecting;
  }

  private dropSocket(): void {
    this.socket = null;
    this.connecting = null;
    this.stopPingLoop();
    this.clearPendingDaemonWrites();
    this.setConnected(false);
  }

  private scheduleRedial(): void {
    if (this.destroyed || this.redialTimer) return;
    if (this.clients.size === 0) return;
    if (this.socket && !this.socket.destroyed) return;
    const delay = Math.min(
      REDIAL_MAX_DELAY_MS,
      REDIAL_MIN_DELAY_MS * 2 ** Math.min(this.redialAttempt, 30)
    );
    this.redialAttempt += 1;
    this.redialTimer = setTimeout(() => {
      this.redialTimer = null;
      void this.ensureConnected().catch(() => this.scheduleRedial());
    }, delay);
    this.redialTimer.unref?.();
  }

  private clearRedialTimer(): void {
    if (this.redialTimer) {
      clearTimeout(this.redialTimer);
      this.redialTimer = null;
    }
  }

  private startPingLoop(socket: net.Socket): void {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (socket.destroyed) {
        this.stopPingLoop();
        return;
      }
      if (Date.now() - this.lastInboundAt > IDLE_TIMEOUT_MS) {
        socket.destroy();
        return;
      }
      try {
        socket.write(
          `${JSON.stringify({
            type: 'ping',
            protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
          })}\n`
        );
      } catch {
        socket.destroy();
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private write(message: LocalLoroDataPlaneClientMessage): void {
    const socket = this.socket;
    if (!this.connected || !socket || socket.destroyed) {
      throw new Error('loro_data_plane_socket_unavailable');
    }
    const line = `${JSON.stringify(message)}\n`;
    if (this.daemonWriteBlocked || this.pendingDaemonWrites.length > 0) {
      if (this.pendingDaemonBytes + line.length > PENDING_DAEMON_WRITES_MAX_BYTES) {
        socket.destroy();
        throw new Error('loro_data_plane_socket_backpressure');
      }
      this.pendingDaemonWrites.push({ line });
      this.pendingDaemonBytes += line.length;
      return;
    }
    if (!socket.write(line)) {
      this.daemonWriteBlocked = true;
    }
  }

  private flushPendingDaemonWrites(socket: net.Socket): void {
    if (this.socket !== socket || socket.destroyed) return;
    this.daemonWriteBlocked = false;
    while (this.pendingDaemonWrites.length > 0) {
      const next = this.pendingDaemonWrites[0]!;
      this.pendingDaemonWrites.shift();
      this.pendingDaemonBytes = Math.max(0, this.pendingDaemonBytes - next.line.length);
      if (!socket.write(next.line)) {
        this.daemonWriteBlocked = true;
        return;
      }
    }
  }

  private clearPendingDaemonWrites(): void {
    this.daemonWriteBlocked = false;
    this.pendingDaemonWrites = [];
    this.pendingDaemonBytes = 0;
  }

  private handleLine(socket: net.Socket, line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      socket.destroy();
      return;
    }
    const parsed = LocalLoroDataPlaneServerMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return;
    }
    const message = parsed.data;
    if (message.type === 'pong') return;
    this.publishMessage(message);
  }

  private publishMessage(message: LocalLoroDataPlaneServerMessage): void {
    const targetPeerId =
      'peerId' in message && typeof message.peerId === 'string' ? message.peerId : null;
    if (targetPeerId) {
      const target = this.peerClients.get(targetPeerId);
      if (target && this.clients.has(target)) {
        target.push(IPC_PUSH_CHANNELS.loroEvent, message);
        return;
      }
    }
    for (const client of this.clients) {
      client.push(IPC_PUSH_CHANNELS.loroEvent, message);
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const client of this.clients) {
      client.push(IPC_PUSH_CHANNELS.loroStatus, next);
    }
  }
}
