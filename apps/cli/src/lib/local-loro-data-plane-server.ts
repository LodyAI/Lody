import {
  getLocalIpcServerCredentials,
  matchesLocalIpcToken,
} from '@lody/shared/node/local-ipc-auth';
import { makeNodeLocalLoroWriterConnection } from '@lody/shared/node/local-loro-writer';
import fs from 'node:fs';
import net from 'node:net';
import {
  createJsonLineSplitter,
  LocalLoroDataPlaneClientMessageSchema,
  LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  roomKey,
  type LocalLoroDataPlaneClientMessage,
} from '@lody/shared';
import type {
  LocalLoroDataPlaneServerLegacy,
  LocalLoroDataPlaneServerConnection,
} from '@lody/shared/local-loro-data-plane-server';
import { getLocalLoroDataPlaneSocketPath } from '@lody/shared/node/local-ipc';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { removeStaleUnixSocket } from '@/lib/stale-unix-socket';

// Idle watchdog: the Electron relay pings every ~15s, so a connection with no
// inbound traffic for this long is dead — drop it and let the relay's redial
// loop re-establish. (Plan-mandated watchdog; a silently-stalled push channel
// would otherwise present as a permanently stale UI, cf.
// project_code_collab_rpc_slow_no_response.)
const CONNECTION_IDLE_TIMEOUT_MS = 60_000;

export interface LocalLoroDataPlaneSocketServerConfig {
  logger: Logger;
  // Resolves the per-workspace sync engine. Returns null when the workspace has
  // no running runtime (the client gets an error and can retry after bootstrap).
  getWorkspaceServer: (workspaceId: string) => LocalLoroDataPlaneServerLegacy | null;
  /** Override the protocol frame limit for focused transport tests. */
  maxFrameBytes?: number;
}

let dataPlaneServer: net.Server | null = null;
let activeSocketPath: string | null = null;
let dataPlaneServerStart: Promise<void> | null = null;
let connectionSeq = 0;
const activeClientSockets = new Set<net.Socket>();
const connectionReleases = new Set<() => Promise<void>>();
let stopReceipt: Promise<void> | null = null;

export async function startLocalLoroDataPlaneServer(
  config: LocalLoroDataPlaneSocketServerConfig
): Promise<void> {
  if (dataPlaneServer) {
    return;
  }
  if (dataPlaneServerStart) {
    return await dataPlaneServerStart;
  }
  dataPlaneServerStart = startInner(config).finally(() => {
    dataPlaneServerStart = null;
  });
  return await dataPlaneServerStart;
}

async function startInner(config: LocalLoroDataPlaneSocketServerConfig): Promise<void> {
  const { token, pipeSuffix } = getLocalIpcServerCredentials();
  const socketPath = getLocalLoroDataPlaneSocketPath(undefined, pipeSuffix);
  await removeStaleUnixSocket(socketPath, 'local_loro_data_plane_socket_in_use');

  const server = net.createServer((socket) => {
    let authenticated = false;
    let handshakeBytes = 0;
    const authenticationDeadline = setTimeout(() => socket.destroy(), 5_000);
    authenticationDeadline.unref();
    const connectionId = `dp:${process.pid}:${++connectionSeq}`;
    // Track engines this socket touched so we can drop its subscriptions on close.
    const touchedEngines = new Set<LocalLoroDataPlaneServerLegacy>();
    activeClientSockets.add(socket);

    const connection = makeNodeLocalLoroWriterConnection(connectionId, socket);

    // Preserve strict message ordering per (workspace, peer, room) while
    // allowing independent rooms/workspaces/peers to progress concurrently so
    // one cold SQLite->WASM load does not head-of-line block sibling rooms.
    // Peer-wide `detach` acts as a barrier across all rooms of that peer.
    const peerRoomChains = new Map<string, Map<string, Promise<void>>>();
    const peerBarriers = new Map<string, Promise<void>>();
    const controlChains = new Map<string, Promise<void>>();

    const enqueueMessage = (
      message: Exclude<LocalLoroDataPlaneClientMessage, { type: 'ping' }>
    ): void => {
      const run = () =>
        socket.destroyed ? undefined : handleMessage(config, connection, touchedEngines, message);

      if (message.type === 'join' || message.type === 'update' || message.type === 'leave') {
        const peerKey = `${message.workspaceId}\0${message.peerId}`;
        const rk = roomKey(message.room);
        let roomMap = peerRoomChains.get(peerKey);
        if (!roomMap) {
          roomMap = new Map();
          peerRoomChains.set(peerKey, roomMap);
        }
        const prev = roomMap.get(rk) ?? peerBarriers.get(peerKey) ?? Promise.resolve();
        const next = prev
          .then(run)
          .catch((error) => logMessageHandlingError(config.logger, error))
          .finally(() => {
            if (roomMap?.get(rk) === next) {
              roomMap.delete(rk);
              if (roomMap.size === 0 && peerRoomChains.get(peerKey) === roomMap) {
                peerRoomChains.delete(peerKey);
              }
            }
          });
        roomMap.set(rk, next);
        return;
      }

      if (message.type === 'detach') {
        const peerKey = `${message.workspaceId}\0${message.peerId}`;
        const pending: Promise<void>[] = [];
        const existingRooms = peerRoomChains.get(peerKey);
        if (existingRooms) {
          for (const chain of existingRooms.values()) pending.push(chain);
          peerRoomChains.delete(peerKey);
        }
        const existingBarrier = peerBarriers.get(peerKey);
        if (existingBarrier) pending.push(existingBarrier);
        const prev =
          pending.length > 0 ? Promise.all(pending).then(() => undefined) : Promise.resolve();
        const barrier = prev
          .then(run)
          .catch((error) => logMessageHandlingError(config.logger, error))
          .finally(() => {
            if (peerBarriers.get(peerKey) === barrier) {
              peerBarriers.delete(peerKey);
            }
          });
        peerBarriers.set(peerKey, barrier);
        return;
      }

      const controlKey = message.workspaceId;
      const prev = controlChains.get(controlKey) ?? Promise.resolve();
      const next = prev
        .then(run)
        .catch((error) => logMessageHandlingError(config.logger, error))
        .finally(() => {
          if (controlChains.get(controlKey) === next) {
            controlChains.delete(controlKey);
          }
        });
      controlChains.set(controlKey, next);
    };

    const splitLines = createJsonLineSplitter({
      onLine: (line) => {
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
            hello.type !== 'authenticate' ||
            !('token' in hello) ||
            !matchesLocalIpcToken(token, hello.token)
          ) {
            socket.destroy();
            return;
          }
          authenticated = true;
          clearTimeout(authenticationDeadline);
          socket.setTimeout(CONNECTION_IDLE_TIMEOUT_MS);
          socket.write(`${JSON.stringify({ type: 'authenticated' })}\n`);
          return;
        }
        const message = parseLine(connection, line);
        if (!message) {
          return;
        }
        enqueueMessage(message);
      },
      maxBufferBytes: config.maxFrameBytes ?? LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
      // Defense-in-depth only (compliant senders enforce the frame budget and
      // surface a terminal room error instead of writing): report and keep the
      // connection alive — destroying the socket would take down every room of
      // every window multiplexed over it.
      onOverflow: () => {
        if (!authenticated) {
          socket.destroy();
          return;
        }
        connection.send({
          type: 'error',
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
          code: 'payload_too_large',
          message: 'Loro data-plane frame exceeded buffer limit; frame dropped',
        });
      },
    });
    // Hand the splitter raw bytes: it owns the stateful UTF-8 decode, so a
    // multi-byte character straddling a socket chunk boundary survives.
    socket.on('data', (chunk: Buffer) => {
      if (!authenticated) {
        const newline = chunk.indexOf(0x0a);
        handshakeBytes += newline < 0 ? chunk.length : newline;
        if (handshakeBytes > 1024) {
          socket.destroy();
          return;
        }
      }
      splitLines(chunk);
    });

    // Dead-peer cleanup half of the idle watchdog (the relay pings often enough
    // that a healthy connection never trips this).
    socket.setTimeout(CONNECTION_IDLE_TIMEOUT_MS, () => {
      config.logger.debug(`[loro-data-plane] connection ${connectionId} idle; dropping`);
      socket.destroy();
    });

    socket.on('close', () => {
      clearTimeout(authenticationDeadline);
      activeClientSockets.delete(socket);
      for (const engine of touchedEngines) {
        const release = () => engine.handleDisconnectLegacy(connectionId);
        connectionReleases.add(release);
        void release().then(
          () => connectionReleases.delete(release),
          () => {
            // Retain the recovery owner; no payload/error projection is logged.
            config.logger.debug('[loro-data-plane] writer release pending');
          }
        );
      }
      touchedEngines.clear();
    });
    socket.on('error', (error) => {
      config.logger.debug(`[loro-data-plane] socket error: ${error.message}`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      dataPlaneServer = server;
      activeSocketPath = socketPath;
      if (process.platform !== 'win32') {
        fs.chmodSync(socketPath, 0o600);
      }
      config.logger.debug(`[loro-data-plane] socket listening at ${socketPath}`);
      resolve();
    });
  });

  server.on('error', (error) => {
    config.logger.warn(`[loro-data-plane] server error: ${error.message}`);
    if (dataPlaneServer === server) {
      dataPlaneServer = null;
      activeSocketPath = null;
    }
    try {
      server.close();
    } catch {
      // already closed
    }
    if (process.platform !== 'win32' && fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
  });
}

function parseLine(
  connection: LocalLoroDataPlaneServerConnection,
  line: string
): Exclude<LocalLoroDataPlaneClientMessage, { type: 'ping' }> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    connection.send({
      type: 'error',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      code: 'invalid_json',
      message: formatErrorMessage(error),
    });
    return null;
  }
  const parsed = LocalLoroDataPlaneClientMessageSchema.safeParse(raw);
  if (!parsed.success) {
    connection.send({
      type: 'error',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      code: 'invalid_request',
      message: parsed.error.message,
      ...(hasStringField(raw, 'peerId') ? { peerId: raw.peerId } : {}),
      ...(hasStringField(raw, 'requestId') ? { requestId: raw.requestId } : {}),
    });
    return null;
  }
  const message = parsed.data;
  // Pings are connection-scoped liveness probes from the relay; they never touch
  // a workspace engine.
  if (message.type === 'ping') {
    connection.send({ type: 'pong', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION });
    return null;
  }
  return message;
}

async function handleMessage(
  config: LocalLoroDataPlaneSocketServerConfig,
  connection: LocalLoroDataPlaneServerConnection,
  touchedEngines: Set<LocalLoroDataPlaneServerLegacy>,
  message: Exclude<LocalLoroDataPlaneClientMessage, { type: 'ping' }>
): Promise<void> {
  const engine = config.getWorkspaceServer(message.workspaceId);
  if (!engine) {
    connection.send({
      type: 'error',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      code: 'workspace_runtime_unavailable',
      message: message.workspaceId,
      workspaceId: message.workspaceId,
      peerId: message.peerId,
      ...(message.type === 'join' ? { requestId: message.requestId } : {}),
    });
    return;
  }
  touchedEngines.add(engine);
  await engine.handleMessage(connection, message);
}

function logMessageHandlingError(logger: Logger, error: unknown): void {
  logger.debug(`[loro-data-plane] message handling error: ${formatErrorMessage(error)}`);
}

function hasStringField<K extends string>(value: unknown, field: K): value is Record<K, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    field in value &&
    typeof (value as Record<K, unknown>)[field] === 'string'
  );
}

export function stopLocalLoroDataPlaneServer(): Promise<void> {
  return (stopReceipt ??= stopInner().finally(() => {
    stopReceipt = null;
  }));
}

async function stopInner(): Promise<void> {
  const server = dataPlaneServer;
  const socketPath = activeSocketPath;
  for (const socket of activeClientSockets) socket.destroy();
  activeClientSockets.clear();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  // The close event registered the recovery owners before server.close resolves.
  // Failures leave those owners available for retry. The process writer is shared
  // with every workspace engine, so its application owner releases it afterwards.
  await Promise.all(
    [...connectionReleases].map(async (release) => {
      await release();
      connectionReleases.delete(release);
    })
  );
  dataPlaneServer = null;
  activeSocketPath = null;
  if (socketPath && process.platform !== 'win32' && fs.existsSync(socketPath))
    fs.unlinkSync(socketPath);
}
