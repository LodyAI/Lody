import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
  JSONRPC_VERSION,
  WIRE_FLAG_FIN,
  WireMessageStreamDecoder,
  createControlWireFrame,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
} from '../src/app-server-wire';
import {
  AppServerDiscoveryError,
  AppServerUpgradeRequiredError,
  detectAppServerUpgradeWhenLegacyMissing,
  discoverAppServer,
  discoverAppServerForDesktop,
  getAppServerMetadataPath,
  parseAppServerEndpoint,
  removeStaleAppServerMetadata,
  tryParseAppServerEndpoint,
} from '../src/node/app-server-discovery';
import {
  AppServerPipeConnection,
  AppServerTransportError,
  probeAppServerEndpoint,
  type PipeSocketLike,
} from '../src/node/app-server-pipe';

const tempDirs: string[] = [];

function makePrivateDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-shared-app-server-'));
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
  }
  tempDirs.push(dir);
  return dir;
}

function writeMetadata(dataDir: string, payload: unknown, mode = 0o600): string {
  const runDir = path.join(dataDir, 'run');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(runDir, 0o700);
  }
  const metaPath = getAppServerMetadataPath(dataDir);
  fs.writeFileSync(metaPath, `${JSON.stringify(payload, null, 2)}\n`, { mode });
  if (process.platform !== 'win32') {
    fs.chmodSync(metaPath, mode);
  }
  return metaPath;
}

describe('app-server-discovery & app-server-pipe', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects loopback TCP/HTTP/WS endpoints and normalizes unix:// and pipe:// URIs', () => {
    expect(parseAppServerEndpoint('unix:///tmp/lody.sock')).toEqual({
      kind: 'unix',
      endpoint: 'unix:///tmp/lody.sock',
      ipcPath: '/tmp/lody.sock',
    });
    expect(parseAppServerEndpoint('pipe://lody-pipe')).toEqual({
      kind: 'pipe',
      endpoint: 'pipe://lody-pipe',
      ipcPath: '\\\\.\\pipe\\lody-pipe',
    });
    expect(tryParseAppServerEndpoint('http://127.0.0.1:8080')).toBeNull();
    expect(tryParseAppServerEndpoint('ws://[::1]:8080')).toBeNull();
    expect(() => parseAppServerEndpoint('tcp://localhost:5000')).toThrowError(
      AppServerDiscoveryError
    );
  });

  it('enforces 0600 permissions, symlink rejection, and forbidden secret fields consistently', () => {
    const dataDir = makePrivateDataDir();
    expect(discoverAppServerForDesktop({ dataDir, env: {} }).status).toBe('absent');
    expect(discoverAppServer({ dataDir, env: {} }).status).toBe('absent');

    const metaPath = writeMetadata(dataDir, {
      pid: process.pid,
      endpoint: 'unix:///tmp/app-server.sock',
      protocolVersion: APP_PROTOCOL_VERSION,
      version: '0.1.0',
      transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
    });
    const secretPath = path.join(dataDir, 'run', 'app-server.host-secret');
    fs.writeFileSync(secretPath, 'host-secret-123\n', { mode: 0o600 });

    const desktopReady = discoverAppServerForDesktop({ dataDir, env: {} });
    expect(desktopReady.status).toBe('ready');
    if (desktopReady.status === 'ready') {
      expect(desktopReady.hostSecret).toBe('host-secret-123');
    }

    const cliReady = discoverAppServer({ dataDir, env: {}, clientVersion: '0.2.0' });
    expect(cliReady.status).toBe('ready');

    writeMetadata(dataDir, {
      pid: process.pid,
      endpoint: 'unix:///tmp/app-server.sock',
      protocolVersion: APP_PROTOCOL_VERSION,
      version: '0.1.0',
      transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
      hostSecret: 'leaked',
    });
    expect(discoverAppServerForDesktop({ dataDir, env: {} })).toMatchObject({
      status: 'invalid',
      reason: 'forbidden_credential_in_metadata',
    });
    expect(() => discoverAppServer({ dataDir, env: {} })).toThrowError(
      expect.objectContaining({ code: 'APP_SERVER_INVALID_METADATA' })
    );

    if (process.platform !== 'win32') {
      writeMetadata(
        dataDir,
        {
          pid: process.pid,
          endpoint: 'unix:///tmp/app-server.sock',
          protocolVersion: APP_PROTOCOL_VERSION,
          version: '0.1.0',
          transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
        },
        0o644
      );
      expect(discoverAppServerForDesktop({ dataDir, env: {} })).toMatchObject({
        status: 'invalid',
        reason: 'insecure_file_permissions',
      });
      expect(() => discoverAppServer({ dataDir, env: {} })).toThrowError(
        expect.objectContaining({ code: 'APP_SERVER_INSECURE_PERMISSIONS' })
      );

      const target = path.join(dataDir, 'real.json');
      fs.writeFileSync(target, '{}', { mode: 0o600 });
      fs.rmSync(metaPath);
      fs.symlinkSync(target, metaPath);
      expect(discoverAppServerForDesktop({ dataDir, env: {} })).toMatchObject({
        status: 'invalid',
        reason: 'insecure_non_regular_file',
      });
    }
  });

  it('completes 3-step handshake, RPCs, ping/pong, and secret redaction over UDS', async () => {
    const dataDir = makePrivateDataDir();
    const runDir = path.join(dataDir, 'run');
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const sockPath = path.join(runDir, 'shared-pipe.sock');
    const sockets = new Set<net.Socket>();
    let serverSeq = 1;

    const server = net.createServer((socket) => {
      sockets.add(socket);
      const decoder = new WireMessageStreamDecoder();
      let lastSeq = 0;
      socket.on('close', () => sockets.delete(socket));
      socket.on('data', (chunk) => {
        for (const msg of decoder.pushChunk(chunk)) {
          if (msg.seqId > lastSeq) lastSeq = msg.seqId;
          if (msg.kind === 'ping') {
            socket.write(encodeWireFrame(createControlWireFrame('pong', lastSeq)));
            continue;
          }
          if (msg.kind === 'close') {
            socket.write(encodeWireFrame(createControlWireFrame('close', lastSeq)));
            socket.end();
            continue;
          }
          if (msg.kind !== 'rpc_json') continue;
          const req = JSON.parse(decodeWireText(msg.payload)) as {
            id?: number | string;
            method?: string;
            params?: { token?: string };
          };
          if (req.id === undefined) continue;
          if (req.method === 'initialize') {
            if (req.params?.token !== 'secret-tok') {
              socket.destroy();
              return;
            }
            socket.write(
              encodeWireFrame({
                kind: 'rpc_json',
                flags: WIRE_FLAG_FIN,
                seqId: serverSeq++,
                ackId: lastSeq,
                streamId: 1,
                payload: encodeWireText(
                  JSON.stringify({
                    jsonrpc: JSONRPC_VERSION,
                    id: req.id,
                    result: {
                      protocolVersion: APP_PROTOCOL_VERSION,
                      serverName: 'lody-app-server',
                      serverVersion: '0.1.0',
                      role: 'desktop_host',
                      connectionEpoch: 3,
                      assignedConnectionId: 'conn-1',
                      capabilities: ['wire_v1'],
                    },
                  })
                ),
              })
            );
            continue;
          }
          socket.write(
            encodeWireFrame({
              kind: 'rpc_json',
              flags: WIRE_FLAG_FIN,
              seqId: serverSeq++,
              ackId: lastSeq,
              streamId: 1,
              payload: encodeWireText(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: req.id,
                  result: { echoedMethod: req.method },
                })
              ),
            })
          );
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    try {
      const conn = await AppServerPipeConnection.connect({
        ipcPath: sockPath,
        role: 'desktop_host',
        token: 'secret-tok',
        clientInstanceId: 'shared-test-1',
      });
      expect(conn.handshakeResult.role).toBe('desktop_host');
      expect(JSON.stringify(conn)).not.toContain('secret-tok');
      expect(await conn.request('daemon/status')).toEqual({ echoedMethod: 'daemon/status' });
      const pong = await conn.ping();
      expect(pong.ackId).toBeGreaterThan(0);
      await conn.close('done');
      expect(conn.closed).toBe(true);

      const err = await AppServerPipeConnection.connect({
        ipcPath: sockPath,
        role: 'desktop_host',
        token: 'leaked-bad-secret',
        clientInstanceId: 'shared-test-2',
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppServerTransportError);
      expect((err as Error).message).not.toContain('leaked-bad-secret');
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('handles bidirectional server->client reverse RPCs without ID collisions and honours timeout during pending writes and close', async () => {
    if (process.platform === 'win32') return;
    const dir = makePrivateDataDir();
    const sockPath = path.join(dir, 'reverse-rpc.sock');
    const serverReceivedResponses: Array<{ id: unknown; result?: unknown; error?: unknown }> = [];
    const serverReceivedClientIds: Array<string | number> = [];
    let holdClientReads = false;

    const sockets = new Set<net.Socket>();

    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const decoder = new WireMessageStreamDecoder();
      let serverSeq = 1;
      let lastSeq = 0;

      const sendJsonRpc = (payload: unknown) => {
        socket.write(
          encodeWireFrame({
            kind: 'rpc_json',
            flags: WIRE_FLAG_FIN,
            seqId: serverSeq++,
            ackId: lastSeq,
            streamId: 1,
            payload: encodeWireText(JSON.stringify(payload)),
          })
        );
      };

      socket.on('data', (chunk) => {
        if (holdClientReads) return;
        for (const msg of decoder.pushChunk(chunk)) {
          lastSeq = msg.seqId;
          if (msg.kind === 'ping') {
            socket.write(encodeWireFrame(createControlWireFrame('pong', msg.seqId)));
            continue;
          }
          if (msg.kind === 'close') {
            socket.write(encodeWireFrame(createControlWireFrame('close', lastSeq)));
            socket.end();
            continue;
          }
          if (msg.kind !== 'rpc_json') continue;
          const payload = JSON.parse(decodeWireText(msg.payload)) as {
            id?: string | number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: unknown;
          };
          if (payload.method && payload.id !== undefined) {
            serverReceivedClientIds.push(payload.id);
            if (payload.method === 'initialize') {
              sendJsonRpc({
                jsonrpc: JSONRPC_VERSION,
                id: payload.id,
                result: {
                  protocolVersion: APP_PROTOCOL_VERSION,
                  serverName: 'lody-app-server',
                  serverVersion: '0.1.0',
                  serverInstanceId: 'srv-bidir-1',
                  role: 'desktop_host',
                  connectionEpoch: 5,
                  assignedConnectionId: 'conn-bidir',
                  capabilities: ['wire_v1'],
                },
              });
              continue;
            }
            if (payload.method === 'trigger/reverse') {
              sendJsonRpc({
                jsonrpc: JSONRPC_VERSION,
                id: 1,
                method: 'kek/unwrap',
                params: { keyId: 'k-1' },
              });
              setTimeout(() => {
                sendJsonRpc({
                  jsonrpc: JSONRPC_VERSION,
                  id: payload.id,
                  result: { triggered: true },
                });
              }, 10);
              continue;
            }
            if (payload.method === 'never/responds') {
              continue;
            }
            sendJsonRpc({
              jsonrpc: JSONRPC_VERSION,
              id: payload.id,
              result: { ok: true },
            });
          } else if (!payload.method && payload.id !== undefined) {
            serverReceivedResponses.push({
              id: payload.id,
              result: payload.result,
              error: payload.error,
            });
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    try {
      const conn = await AppServerPipeConnection.connect({
        ipcPath: sockPath,
        role: 'desktop_host',
        token: 'host-secret',
        clientInstanceId: 'desktop-bidir-test',
        requestTimeoutMs: 500,
      });

      const handled: Array<{ id: string | number; method: string }> = [];
      conn.onRequest(async (req) => {
        handled.push({ id: req.id, method: req.method });
        if (req.method === 'kek/unwrap') {
          return { unwrapped: 'plain-key-1' };
        }
        return null;
      });

      const triggerResult = await conn.request<{ triggered: boolean }>('trigger/reverse');
      expect(triggerResult).toEqual({ triggered: true });
      expect(handled).toEqual([{ id: 1, method: 'kek/unwrap' }]);
      expect(serverReceivedResponses).toEqual([
        { id: 1, result: { unwrapped: 'plain-key-1' }, error: undefined },
      ]);
      expect(serverReceivedClientIds.length).toBeGreaterThanOrEqual(2);
      expect(serverReceivedClientIds.slice(1).every((id) => String(id).startsWith('c:'))).toBe(
        true
      );

      const abortCtrl = new AbortController();
      const abortedPromise = conn.request('never/responds', {}, { signal: abortCtrl.signal });
      abortCtrl.abort(new Error('caller_aborted'));
      await expect(abortedPromise).rejects.toThrow();

      holdClientReads = true;
      await expect(conn.request('never/responds', {}, { timeoutMs: 25 })).rejects.toThrow(
        /timed out/
      );

      const closeStart = Date.now();
      await conn.close();
      expect(conn.closed).toBe(true);
      expect(Date.now() - closeStart).toBeLessThan(1500);
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 2000);

  it('returns metadataPath from discoverAppServerForDesktop and safely removes matching stale metadata only', () => {
    const dataDir = makePrivateDataDir();
    const staleEndpoint = 'unix:///tmp/does-not-exist-app-server.sock';
    const metaPath = writeMetadata(dataDir, {
      pid: 999_999,
      endpoint: staleEndpoint,
      protocolVersion: APP_PROTOCOL_VERSION,
      version: '0.1.0',
      transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
    });

    // Remains pure/sync even with a synthetic PID and missing socket.
    const discovered = discoverAppServerForDesktop({ dataDir, env: {} });
    expect(discovered.status).toBe('ready');
    if (discovered.status === 'ready') {
      expect(discovered.source).toBe('metadata');
      expect(discovered.metadataPath).toBe(metaPath);
    }

    // Mismatched PID or endpoint leaves the file intact.
    expect(
      removeStaleAppServerMetadata({
        dataDir,
        expectedPid: 111_111,
        expectedEndpoint: staleEndpoint,
      })
    ).toBe(false);
    expect(
      removeStaleAppServerMetadata({
        dataDir,
        expectedPid: 999_999,
        expectedEndpoint: 'unix:///tmp/other.sock',
      })
    ).toBe(false);
    expect(fs.existsSync(metaPath)).toBe(true);

    // Matching private regular file is removed.
    expect(
      removeStaleAppServerMetadata({
        dataDir,
        metadataPath: metaPath,
        expectedPid: 999_999,
        expectedEndpoint: staleEndpoint,
      })
    ).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(false);

    // Missing file returns false cleanly.
    expect(
      removeStaleAppServerMetadata({
        dataDir,
        expectedPid: 999_999,
        expectedEndpoint: staleEndpoint,
      })
    ).toBe(false);

    // Symlinks and insecure files are never unlinked.
    if (process.platform !== 'win32') {
      const target = path.join(dataDir, 'target.json');
      fs.writeFileSync(
        target,
        JSON.stringify({
          pid: 999_999,
          endpoint: staleEndpoint,
          protocolVersion: APP_PROTOCOL_VERSION,
          version: '0.1.0',
          transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
        }),
        { mode: 0o600 }
      );
      fs.symlinkSync(target, metaPath);
      expect(
        removeStaleAppServerMetadata({
          dataDir,
          expectedPid: 999_999,
          expectedEndpoint: staleEndpoint,
        })
      ).toBe(false);
      expect(fs.lstatSync(metaPath).isSymbolicLink()).toBe(true);

      fs.unlinkSync(metaPath);
      writeMetadata(
        dataDir,
        {
          pid: 999_999,
          endpoint: staleEndpoint,
          protocolVersion: APP_PROTOCOL_VERSION,
          version: '0.1.0',
          transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
        },
        0o644
      );
      expect(
        removeStaleAppServerMetadata({
          dataDir,
          expectedPid: 999_999,
          expectedEndpoint: staleEndpoint,
        })
      ).toBe(false);
      expect(fs.existsSync(metaPath)).toBe(true);
    }
  });

  it('ignores dead-PID stale app-server.json in detectAppServerUpgradeWhenLegacyMissing', () => {
    const dataDir = makePrivateDataDir();
    writeMetadata(dataDir, {
      pid: 999_999_999,
      endpoint: 'unix:///tmp/stale-app-server.sock',
      protocolVersion: APP_PROTOCOL_VERSION,
      version: '0.125.0',
      transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
    });

    expect(
      detectAppServerUpgradeWhenLegacyMissing({
        dataDir,
        env: {},
        isPidAlive: () => false,
      })
    ).toBeNull();

    expect(
      detectAppServerUpgradeWhenLegacyMissing({
        dataDir,
        env: {},
        isPidAlive: () => true,
      })
    ).toBeInstanceOf(AppServerUpgradeRequiredError);
  });

  it('classifies endpoint probe results into reachable, not_listening, and inconclusive', async () => {
    const dataDir = makePrivateDataDir();
    const runDir = path.join(dataDir, 'run');
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const liveSockPath = path.join(runDir, 'live.sock');
    const missingSockPath = path.join(runDir, 'missing.sock');
    const staleSockPath = path.join(runDir, 'stale.sock');

    expect(await probeAppServerEndpoint(missingSockPath, { timeoutMs: 250 })).toEqual({
      status: 'not_listening',
      code: 'ENOENT',
    });
    expect(await probeAppServerEndpoint('', { timeoutMs: 250 })).toEqual({
      status: 'inconclusive',
      reason: 'empty_ipc_path',
    });

    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(liveSockPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    let linkedStaleSocket = false;
    try {
      expect(await probeAppServerEndpoint(liveSockPath, { timeoutMs: 1_000 })).toEqual({
        status: 'reachable',
      });

      // Retain a dead socket inode after closing the listener (POSIX ECONNREFUSED).
      if (process.platform !== 'win32') {
        try {
          fs.linkSync(liveSockPath, staleSockPath);
          linkedStaleSocket = true;
        } catch {
          linkedStaleSocket = false;
        }
      }
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    if (linkedStaleSocket) {
      expect(await probeAppServerEndpoint(staleSockPath, { timeoutMs: 250 })).toEqual({
        status: 'not_listening',
        code: 'ECONNREFUSED',
      });
    }
    expect(await probeAppServerEndpoint(liveSockPath, { timeoutMs: 250 })).toEqual({
      status: 'not_listening',
      code: 'ENOENT',
    });

    const makeErrorSocket = (error: NodeJS.ErrnoException) => () => {
      const sock = new EventEmitter() as unknown as PipeSocketLike & {
        emit(event: 'error', err: Error): boolean;
      };
      sock.destroy = () => {};
      queueMicrotask(() => sock.emit('error', error));
      return sock;
    };
    const makeHangingSocket = () => {
      const sock = new EventEmitter() as unknown as PipeSocketLike;
      sock.destroy = () => {};
      return sock;
    };

    const enotsockErr: NodeJS.ErrnoException = Object.assign(new Error('not a socket'), {
      code: 'ENOTSOCK',
    });
    expect(
      await probeAppServerEndpoint('/tmp/non-socket', {
        timeoutMs: 250,
        createSocket: makeErrorSocket(enotsockErr),
      })
    ).toEqual({
      status: 'not_listening',
      code: 'ENOTSOCK',
    });

    expect(
      await probeAppServerEndpoint('/tmp/stalled.sock', {
        timeoutMs: 30,
        createSocket: makeHangingSocket,
      })
    ).toEqual({
      status: 'inconclusive',
      reason: 'timeout',
    });

    const busyErr: NodeJS.ErrnoException = Object.assign(new Error('ERROR_PIPE_BUSY'), {
      code: 'EBUSY',
    });
    expect(
      await probeAppServerEndpoint('\\\\.\\pipe\\lody-busy', {
        kind: 'pipe',
        pipeBusyMaxRetries: 1,
        pipeBusyInitialDelayMs: 1,
        createSocket: makeErrorSocket(busyErr),
      })
    ).toEqual({
      status: 'inconclusive',
      reason: 'pipe_busy',
    });

    const emfileErr: NodeJS.ErrnoException = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });
    expect(
      await probeAppServerEndpoint('/tmp/emfile.sock', {
        timeoutMs: 250,
        createSocket: makeErrorSocket(emfileErr),
      })
    ).toEqual({
      status: 'inconclusive',
      reason: 'EMFILE',
    });
  });
});
