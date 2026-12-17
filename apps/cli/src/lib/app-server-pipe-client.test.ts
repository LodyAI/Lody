import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APP_SERVER_ENDPOINT_ENV,
  APP_SERVER_INVOCATION_TOKEN_ENV,
  APP_SERVER_RUNNER_TOKEN_ENV,
  USE_APP_SERVER_ENV,
  getAppServerMetadataPath,
} from './app-server-discovery';
import {
  AppServerPipeClient,
  AppServerRpcError,
  AppServerTransportError,
  JSONRPC_ERROR_CODES,
  JSONRPC_VERSION,
  MAX_ACTIVE_REASSEMBLY_STREAMS,
  MAX_REASSEMBLED_MESSAGE_BYTES,
  MAX_WIRE_FRAME_HEADER_BYTES,
  MAX_WIRE_FRAME_PAYLOAD_BYTES,
  WIRE_FLAG_CAS_REF,
  WIRE_FLAG_CONTINUATION,
  WIRE_FLAG_CREDIT_ACK,
  WIRE_FLAG_FIN,
  WIRE_FRAME_HEADER_BYTES,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  WireProtocolError,
  classifyAppServerRpcError,
  createControlWireFrame,
  decodeWireFrame,
  encodeWireFrame,
  splitIntoWireChunks,
  tryDecodeWireFramePrefix,
  type ReassembledWireMessage,
  type WireFrame,
} from './app-server-pipe-client';
import { ensureDaemonReachable, localMachineRpc } from './command-runtime';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

describe('18-byte hybrid wire frame codec and reassembly', () => {
  it('encodes and decodes big-endian 18B header + JSON header + binary payload 1:1 with Rust frame.rs', () => {
    const header = {
      correlationId: 'req-42',
      streamKey: 'doc-1',
      workspaceId: 'ws-1',
      priority: 'p1' as const,
    };
    const payload = encoder.encode('hello-app-server');
    const frame: WireFrame = {
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK,
      seqId: 0x01020304,
      ackId: 0x05060708,
      streamId: 0x090a,
      header,
      payload,
    };

    const encoded = encodeWireFrame(frame);
    expect(encoded.readUInt8(0)).toBe(1);
    expect(encoded.readUInt8(1)).toBe(WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK);
    expect(encoded.readUInt32BE(2)).toBe(0x01020304);
    expect(encoded.readUInt32BE(6)).toBe(0x05060708);
    expect(encoded.readUInt16BE(10)).toBe(0x090a);
    const hdrLen = encoded.readUInt16BE(12);
    const payLen = encoded.readUInt32BE(14);
    expect(payLen).toBe(payload.byteLength);
    expect(encoded.byteLength).toBe(WIRE_FRAME_HEADER_BYTES + hdrLen + payLen);

    expect(tryDecodeWireFramePrefix(encoded.subarray(0, 17))).toBeNull();
    expect(tryDecodeWireFramePrefix(encoded.subarray(0, encoded.byteLength - 1))).toBeNull();

    const decoded = decodeWireFrame(encoded);
    expect(decoded.kind).toBe('rpc_json');
    expect(decoded.flags).toBe(frame.flags);
    expect(decoded.seqId).toBe(frame.seqId);
    expect(decoded.ackId).toBe(frame.ackId);
    expect(decoded.streamId).toBe(frame.streamId);
    expect(decoded.header).toEqual(header);
    expect(Buffer.from(decoded.payload)).toEqual(Buffer.from(payload));
  });

  it('rejects unknown kinds, unknown flag bits, oversized header/payload, trailing bytes, and invalid CAS frames', () => {
    const valid = encodeWireFrame({
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN,
      seqId: 1,
      ackId: 0,
      streamId: 1,
      payload: encoder.encode('{}'),
    });

    const badKindZero = Buffer.from(valid);
    badKindZero[0] = 0;
    expect(() => decodeWireFrame(badKindZero)).toThrowError(WireProtocolError);

    const badKindHigh = Buffer.from(valid);
    badKindHigh[0] = 10;
    expect(() => decodeWireFrame(badKindHigh)).toThrowError(WireProtocolError);

    const badFlags = Buffer.from(valid);
    badFlags[1] = 0x20;
    expect(() => decodeWireFrame(badFlags)).toThrowError(WireProtocolError);

    const badCtrlFrag = Buffer.alloc(WIRE_FRAME_HEADER_BYTES);
    badCtrlFrag.writeUInt8(7, 0);
    badCtrlFrag.writeUInt8(WIRE_FLAG_CONTINUATION, 1);
    expect(() => tryDecodeWireFramePrefix(badCtrlFrag)).toThrowError(WireProtocolError);

    const oversizedHeaderHdr = Buffer.alloc(WIRE_FRAME_HEADER_BYTES);
    oversizedHeaderHdr.writeUInt8(1, 0);
    oversizedHeaderHdr.writeUInt8(WIRE_FLAG_FIN, 1);
    oversizedHeaderHdr.writeUInt16BE(MAX_WIRE_FRAME_HEADER_BYTES + 1, 12);
    expect(() => tryDecodeWireFramePrefix(oversizedHeaderHdr)).toThrowError(WireProtocolError);

    const oversizedPayloadHdr = Buffer.alloc(WIRE_FRAME_HEADER_BYTES);
    oversizedPayloadHdr.writeUInt8(1, 0);
    oversizedPayloadHdr.writeUInt8(WIRE_FLAG_FIN, 1);
    oversizedPayloadHdr.writeUInt32BE(MAX_WIRE_FRAME_PAYLOAD_BYTES + 1, 14);
    expect(() => tryDecodeWireFramePrefix(oversizedPayloadHdr)).toThrowError(WireProtocolError);

    const trailing = Buffer.concat([valid, Buffer.from([0x00])]);
    expect(() => decodeWireFrame(trailing)).toThrowError(WireProtocolError);

    expect(() =>
      encodeWireFrame({
        kind: 'doc_local_update',
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seqId: 1,
        ackId: 0,
        streamId: 1,
        header: {
          casRef: { path: '/tmp/blob', sha256: 'a'.repeat(64), byteLength: 4 },
        },
        payload: new Uint8Array([1, 2, 3, 4]),
      })
    ).toThrowError(WireProtocolError);
  });

  it('chunks payloads > 64 KiB, interleaves P0 control frames without HoL, and enforces 16 MiB / 256 stream caps', () => {
    const bigLen = MAX_WIRE_FRAME_PAYLOAD_BYTES * 2 + 1234;
    const bigPayload = new Uint8Array(bigLen);
    for (let i = 0; i < bigLen; i += 1) {
      bigPayload[i] = i % 251;
    }

    let nextSeq = 10;
    const header = { streamKey: 'doc-big', priority: 'p2' as const };
    const chunks = splitIntoWireChunks({
      kind: 'doc_open_snapshot',
      streamId: 7,
      ackId: 3,
      header,
      payload: bigPayload,
      nextSeq: () => {
        const s = nextSeq;
        nextSeq += 1;
        return s;
      },
    });

    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.flags).toBe(0);
    expect(chunks[0]?.payload.byteLength).toBe(MAX_WIRE_FRAME_PAYLOAD_BYTES);
    expect(chunks[1]?.flags).toBe(WIRE_FLAG_CONTINUATION);
    expect(chunks[1]?.payload.byteLength).toBe(MAX_WIRE_FRAME_PAYLOAD_BYTES);
    expect(chunks[2]?.flags).toBe(WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN);
    expect(chunks[2]?.payload.byteLength).toBe(1234);

    const reassembler = new WireFrameReassembler();
    expect(reassembler.push(chunks[0]!)).toBeNull();
    const pingMsg = reassembler.push(createControlWireFrame('ping', 99));
    expect(pingMsg?.kind).toBe('ping');
    expect(pingMsg?.ackId).toBe(99);
    expect(reassembler.push(chunks[1]!)).toBeNull();
    const done = reassembler.push(chunks[2]!);
    expect(done).not.toBeNull();
    expect(done?.header).toEqual(header);
    expect(Buffer.from(done!.payload)).toEqual(Buffer.from(bigPayload));
    expect(reassembler.bufferedBytes).toBe(0);
    expect(reassembler.activeStreamCount).toBe(0);

    expect(() =>
      reassembler.push({
        kind: 'doc_open_snapshot',
        flags: WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN,
        seqId: 50,
        ackId: 0,
        streamId: 88,
        payload: new Uint8Array([1]),
      })
    ).toThrowError(WireProtocolError);

    const capReassembler = new WireFrameReassembler();
    for (let s = 1; s <= MAX_ACTIVE_REASSEMBLY_STREAMS; s += 1) {
      capReassembler.push({
        kind: 'doc_open_snapshot',
        flags: 0,
        seqId: s,
        ackId: 0,
        streamId: s,
        payload: new Uint8Array([1]),
      });
    }
    expect(() =>
      capReassembler.push({
        kind: 'doc_open_snapshot',
        flags: 0,
        seqId: 999,
        ackId: 0,
        streamId: MAX_ACTIVE_REASSEMBLY_STREAMS + 1,
        payload: new Uint8Array([1]),
      })
    ).toThrowError(WireProtocolError);

    const memReassembler = new WireFrameReassembler();
    const chunk64k = new Uint8Array(MAX_WIRE_FRAME_PAYLOAD_BYTES);
    const maxChunks = MAX_REASSEMBLED_MESSAGE_BYTES / MAX_WIRE_FRAME_PAYLOAD_BYTES;
    for (let i = 0; i < maxChunks; i += 1) {
      memReassembler.push({
        kind: 'doc_open_snapshot',
        flags: i === 0 ? 0 : WIRE_FLAG_CONTINUATION,
        seqId: i + 1,
        ackId: 0,
        streamId: 1,
        payload: chunk64k,
      });
    }
    expect(() =>
      memReassembler.push({
        kind: 'doc_open_snapshot',
        flags: WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN,
        seqId: maxChunks + 1,
        ackId: 0,
        streamId: 1,
        payload: new Uint8Array([1]),
      })
    ).toThrowError(WireProtocolError);
  });

  it('decodes split partial frames and coalesced sticky frames via WireFrameStreamDecoder', () => {
    const f1 = encodeWireFrame({
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN,
      seqId: 1,
      ackId: 0,
      streamId: 1,
      payload: encoder.encode('{"jsonrpc":"2.0","id":1,"result":{}}'),
    });
    const f2 = encodeWireFrame(createControlWireFrame('pong', 1));
    const combined = Buffer.concat([f1, f2]);

    const streamDecoder = new WireFrameStreamDecoder();
    const received: ReassembledWireMessage[] = [];
    for (let offset = 0; offset < combined.byteLength; offset += 7) {
      const slice = combined.subarray(offset, Math.min(offset + 7, combined.byteLength));
      received.push(...streamDecoder.pushChunk(slice));
    }

    expect(received).toHaveLength(2);
    expect(received[0]?.kind).toBe('rpc_json');
    expect(received[1]?.kind).toBe('pong');
    expect(streamDecoder.bufferedStreamBytes).toBe(0);
  });
});

interface MockPipeServerHandle {
  dataDir: string;
  socketPath: string;
  endpoint: string;
  receivedFrames: WireFrame[];
  receivedRequests: Array<{ id: number | string; method: string; params: unknown }>;
  receivedNotifications: Array<{ method: string; params: unknown }>;
  closeReasons: string[];
  activeSockets: Set<net.Socket>;
  sendToLastSocket: (frame: WireFrame) => void;
  closeAllSocketsAbruptly: () => void;
  stop: () => Promise<void>;
}

async function startMockAppServer(options: {
  expectedRunnerToken?: string;
  expectedInvocationToken?: string;
  boundScope?: { workspaceId: string; sessionId: string; turnId?: string };
  serverVersion?: string;
  protocolVersion?: number;
  transport?: string;
  writeMetadata?: boolean;
  onRpc?: (
    req: { id: number | string; method: string; params: unknown },
    ctx: { sendFrame: (frame: WireFrame) => void; socket: net.Socket }
  ) => void;
}): Promise<MockPipeServerHandle> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-app-mock-'));
  if (process.platform !== 'win32') {
    fs.chmodSync(dataDir, 0o700);
  }
  const runDir = path.join(dataDir, 'run');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(runDir, 0o700);
  }
  const socketPath = path.join(runDir, 'app.sock');
  const endpoint = `unix://${socketPath}`;

  if (options.writeMetadata !== false) {
    const metaPath = getAppServerMetadataPath(dataDir);
    fs.writeFileSync(
      metaPath,
      `${JSON.stringify(
        {
          pid: process.pid,
          endpoint,
          protocolVersion: options.protocolVersion ?? 1,
          version: options.serverVersion ?? '0.120.0-rust',
          transport: options.transport ?? 'raw-pipe-v1',
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    if (process.platform !== 'win32') {
      fs.chmodSync(metaPath, 0o600);
    }
  }

  const receivedFrames: WireFrame[] = [];
  const receivedRequests: Array<{ id: number | string; method: string; params: unknown }> = [];
  const receivedNotifications: Array<{ method: string; params: unknown }> = [];
  const closeReasons: string[] = [];
  const activeSockets = new Set<net.Socket>();
  let lastSocket: net.Socket | null = null;
  let serverSeq = 1;

  const sendFrameOnSocket = (socket: net.Socket, frame: WireFrame): void => {
    if (!socket.destroyed && socket.writable) {
      socket.write(encodeWireFrame(frame));
    }
  };

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    lastSocket = socket;
    const streamDecoder = new WireFrameStreamDecoder();
    let lastClientSeq = 0;
    let phase: 'await_initialize' | 'await_initialized' | 'ready' = 'await_initialize';

    socket.on('close', () => {
      activeSockets.delete(socket);
    });

    socket.on('data', (chunk: Buffer) => {
      const messages = streamDecoder.pushChunk(chunk);
      for (const msg of messages) {
        receivedFrames.push({
          kind: msg.kind,
          flags: msg.flags,
          seqId: msg.seqId,
          ackId: msg.ackId,
          streamId: msg.streamId,
          header: msg.header,
          payload: msg.payload,
        });
        if (msg.seqId > lastClientSeq) {
          lastClientSeq = msg.seqId;
        }
        if (msg.kind === 'ping') {
          sendFrameOnSocket(socket, createControlWireFrame('pong', lastClientSeq));
          continue;
        }
        if (msg.kind === 'close') {
          if (msg.header?.closeReason) {
            closeReasons.push(msg.header.closeReason);
          }
          sendFrameOnSocket(
            socket,
            createControlWireFrame('close', lastClientSeq, { closeReason: 'peer_close' })
          );
          socket.end();
          continue;
        }
        if (msg.kind !== 'rpc_json') {
          continue;
        }

        const parsed = JSON.parse(decoder.decode(msg.payload)) as {
          jsonrpc: string;
          id?: number | string;
          method?: string;
          params?: unknown;
        };

        if (parsed.id === undefined && parsed.method) {
          receivedNotifications.push({ method: parsed.method, params: parsed.params });
          if (phase === 'await_initialized' && parsed.method === 'initialized') {
            phase = 'ready';
          }
          continue;
        }

        if (parsed.id !== undefined && parsed.method) {
          receivedRequests.push({ id: parsed.id, method: parsed.method, params: parsed.params });

          if (phase === 'await_initialize') {
            if (parsed.method !== 'initialize') {
              socket.destroy();
              return;
            }
            const p = parsed.params as {
              token?: string;
              invocationToken?: string;
              role?: string;
            };
            if (
              (options.expectedRunnerToken && p.token !== options.expectedRunnerToken) ||
              (options.expectedInvocationToken &&
                p.invocationToken !== options.expectedInvocationToken)
            ) {
              socket.destroy();
              return;
            }
            phase = 'await_initialized';
            const respBytes = encoder.encode(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: parsed.id,
                result: {
                  protocolVersion: 1,
                  serverName: 'lody-app-server',
                  serverVersion: options.serverVersion ?? '0.120.0-rust',
                  role: 'agent_runner',
                  connectionEpoch: 7,
                  assignedConnectionId: 'conn-runner-1',
                  capabilities: ['lody-app-protocol', 'raw-pipe-v1'],
                  ...(options.boundScope ? { boundScope: options.boundScope } : {}),
                },
              })
            );
            sendFrameOnSocket(socket, {
              kind: 'rpc_json',
              flags: WIRE_FLAG_FIN,
              seqId: serverSeq++,
              ackId: lastClientSeq,
              streamId: 1,
              payload: respBytes,
            });
            continue;
          }

          if (phase !== 'ready') {
            const errBytes = encoder.encode(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: parsed.id,
                error: {
                  code: JSONRPC_ERROR_CODES.NOT_INITIALIZED,
                  message: 'handshake incomplete',
                },
              })
            );
            sendFrameOnSocket(socket, {
              kind: 'rpc_json',
              flags: WIRE_FLAG_FIN,
              seqId: serverSeq++,
              ackId: lastClientSeq,
              streamId: 1,
              payload: errBytes,
            });
            continue;
          }

          const sendRpcResponse = (body: Record<string, unknown>, streamId: number = 1): void => {
            const payload = encoder.encode(JSON.stringify({ jsonrpc: JSONRPC_VERSION, ...body }));
            const chunks = splitIntoWireChunks({
              kind: 'rpc_json',
              streamId,
              ackId: lastClientSeq,
              payload,
              nextSeq: () => serverSeq++,
            });
            for (const c of chunks) {
              sendFrameOnSocket(socket, c);
            }
          };

          if (options.onRpc) {
            options.onRpc(
              { id: parsed.id, method: parsed.method, params: parsed.params },
              {
                sendFrame: (frame) => sendFrameOnSocket(socket, frame),
                socket,
              }
            );
            continue;
          }

          if (parsed.method === 'machine/rpc') {
            sendRpcResponse({
              id: parsed.id,
              result: { ok: true, data: { echoed: parsed.params } },
            });
          } else if (parsed.method === 'status') {
            sendRpcResponse({
              id: parsed.id,
              result: { running: true, role: 'agent_runner' },
            });
          } else if (parsed.method === 'mcp/list-tools') {
            sendRpcResponse({
              id: parsed.id,
              result: { tools: [{ name: 'lody_today', description: 'Today', inputSchema: {} }] },
            });
          } else {
            sendRpcResponse({
              id: parsed.id,
              error: {
                code: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
                message: `unknown method ${parsed.method}`,
              },
            });
          }
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    dataDir,
    socketPath,
    endpoint,
    receivedFrames,
    receivedRequests,
    receivedNotifications,
    closeReasons,
    activeSockets,
    sendToLastSocket: (frame) => {
      if (lastSocket) {
        sendFrameOnSocket(lastSocket, frame);
      }
    },
    closeAllSocketsAbruptly: () => {
      for (const s of activeSockets) {
        s.destroy();
      }
    },
    stop: async () => {
      for (const s of activeSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe('AppServerPipeClient real UDS integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0)) {
      await fn();
    }
  });

  it('completes 3-step agent_runner handshake with invocationToken, RPCs, notifications, Ping/Pong, Ack, and Close', async () => {
    const server = await startMockAppServer({
      expectedRunnerToken: 'run_secret_abc',
      expectedInvocationToken: 'inv_secret_xyz',
      boundScope: { workspaceId: 'ws-1', sessionId: 'sess-1', turnId: 'turn-1' },
      onRpc: (req, ctx) => {
        const respond = (body: Record<string, unknown>): void => {
          const payload = encoder.encode(JSON.stringify({ jsonrpc: JSONRPC_VERSION, ...body }));
          for (const f of splitIntoWireChunks({
            kind: 'rpc_json',
            streamId: 2,
            ackId: 0,
            payload,
            nextSeq: () => 10,
          })) {
            ctx.sendFrame(f);
          }
        };

        if (req.method === 'session/call-tool') {
          ctx.sendFrame({
            kind: 'rpc_json',
            flags: WIRE_FLAG_FIN,
            seqId: 5,
            ackId: 0,
            streamId: 1,
            payload: encoder.encode(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                method: 'agent/progress',
                params: { step: 'running' },
              })
            ),
          });
          respond({
            id: req.id,
            result: { ok: true, output: { large: 'x'.repeat(80_000) } },
          });
          return;
        }
        if (req.method === 'status') {
          respond({ id: req.id, result: { healthy: true } });
          return;
        }
        if (req.method === 'agent/busy') {
          respond({
            id: req.id,
            error: {
              code: JSONRPC_ERROR_CODES.BUSY,
              message: 'queue full',
              data: { code: 'busy' },
            },
          });
          return;
        }
        if (req.method === 'daemon/stop') {
          respond({
            id: req.id,
            error: {
              code: JSONRPC_ERROR_CODES.FORBIDDEN,
              message: "role 'agent_runner' is forbidden from calling 'daemon/stop'",
            },
          });
          return;
        }
        if (req.method === 'legacy/forbidden') {
          respond({
            id: req.id,
            error: {
              code: JSONRPC_ERROR_CODES.TIMEOUT,
              message: 'forbidden action',
              data: { code: 'forbidden' },
            },
          });
        }
      },
    });
    cleanups.push(server.stop);

    const client = await AppServerPipeClient.connect({
      dataDir: server.dataDir,
      runnerToken: 'run_secret_abc',
      invocationToken: 'inv_secret_xyz',
      clientInstanceId: 'runner-test-1',
    });

    expect(client.handshakeResult.role).toBe('agent_runner');
    expect(client.handshakeResult.connectionEpoch).toBe(7);
    expect(client.handshakeResult.boundScope).toEqual({
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
    });

    expect(server.receivedRequests[0]?.method).toBe('initialize');
    expect(server.receivedRequests[0]?.params).toMatchObject({
      protocolVersion: 1,
      role: 'agent_runner',
      token: 'run_secret_abc',
      invocationToken: 'inv_secret_xyz',
    });
    await vi.waitFor(() =>
      expect(server.receivedNotifications[0]).toEqual({
        method: 'initialized',
        params: { protocolVersion: 1, role: 'agent_runner' },
      })
    );

    const jsonStr = JSON.stringify(client);
    const inspected = util.inspect(client);
    expect(jsonStr).not.toContain('run_secret_abc');
    expect(jsonStr).not.toContain('inv_secret_xyz');
    expect(inspected).not.toContain('run_secret_abc');
    expect(inspected).not.toContain('inv_secret_xyz');

    const notifications: Array<{ method: string; params: unknown }> = [];
    client.onNotification((n) => notifications.push({ method: n.method, params: n.params }));

    const toolRes = await client.sessionCallTool({
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      toolName: 'lody_today',
      arguments: { action: 'read' },
    });
    expect(toolRes.ok).toBe(true);
    expect((toolRes.output as { large: string }).large).toHaveLength(80_000);
    expect(notifications).toEqual([{ method: 'agent/progress', params: { step: 'running' } }]);

    await expect(client.request('status')).resolves.toEqual({ healthy: true });

    const busyErr = await client.request('agent/busy').catch((e: unknown) => e);
    expect(busyErr).toBeInstanceOf(AppServerRpcError);
    expect((busyErr as AppServerRpcError).kind).toBe('BUSY');
    expect((busyErr as AppServerRpcError).retryable).toBe(true);

    const forbiddenErr = await client.request('daemon/stop').catch((e: unknown) => e);
    expect(forbiddenErr).toBeInstanceOf(AppServerRpcError);
    expect((forbiddenErr as AppServerRpcError).kind).toBe('FORBIDDEN');
    expect((forbiddenErr as AppServerRpcError).retryable).toBe(false);

    const legacyForbiddenErr = await client.request('legacy/forbidden').catch((e: unknown) => e);
    expect(legacyForbiddenErr).toBeInstanceOf(AppServerRpcError);
    expect((legacyForbiddenErr as AppServerRpcError).kind).toBe('FORBIDDEN');

    expect(classifyAppServerRpcError(JSONRPC_ERROR_CODES.TIMEOUT)).toEqual({
      kind: 'TIMEOUT',
      retryable: true,
    });

    const pong = await client.ping();
    expect(pong.ackId).toBeGreaterThan(0);
    await client.sendAck();

    await client.close('test_complete');
    expect(client.closed).toBe(true);
    expect(server.closeReasons).toContain('test_complete');
    expect(server.receivedFrames.some((f) => f.kind === 'ping')).toBe(true);
    expect(server.receivedFrames.some((f) => f.kind === 'ack')).toBe(true);
    expect(server.receivedFrames.some((f) => f.kind === 'close')).toBe(true);
  });

  it('never leaks runnerToken or invocationToken when authentication fails', async () => {
    const server = await startMockAppServer({
      expectedRunnerToken: 'expected_runner_tok',
    });
    cleanups.push(server.stop);

    const badRunner = 'leaked_runner_token_999';
    const badInv = 'leaked_invocation_token_888';
    const err = await AppServerPipeClient.connect({
      dataDir: server.dataDir,
      runnerToken: badRunner,
      invocationToken: badInv,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AppServerTransportError);
    expect((err as Error).message).not.toContain(badRunner);
    expect((err as Error).message).not.toContain(badInv);
  });

  it('rejects all pending requests immediately on abrupt disconnect and on server Close frame', async () => {
    const server = await startMockAppServer({
      onRpc: () => undefined,
    });
    cleanups.push(server.stop);

    const client1 = await AppServerPipeClient.connect({
      dataDir: server.dataDir,
      runnerToken: 'tok-1',
    });
    const pending1 = client1.request('status', undefined, { timeoutMs: 30_000 });
    await vi.waitFor(() => expect(server.receivedRequests.length).toBeGreaterThanOrEqual(2));
    server.closeAllSocketsAbruptly();
    await expect(pending1).rejects.toThrowError(AppServerTransportError);

    const client2 = await AppServerPipeClient.connect({
      dataDir: server.dataDir,
      runnerToken: 'tok-2',
    });
    const pending2 = client2.request('status', undefined, { timeoutMs: 30_000 });
    await vi.waitFor(() => expect(server.receivedRequests.length).toBeGreaterThanOrEqual(4));
    server.sendToLastSocket(createControlWireFrame('close', 1, { closeReason: 'server_shutdown' }));
    await expect(pending2).rejects.toThrowError(/server_shutdown/);
    await vi.waitFor(() => expect(client2.closed).toBe(true));
  });

  it('retries Windows ERROR_PIPE_BUSY with short exponential backoff', async () => {
    let attempts = 0;
    const realConnect = net.createConnection;
    const server = await startMockAppServer({
      writeMetadata: false,
    });
    cleanups.push(server.stop);

    vi.spyOn(net, 'createConnection').mockImplementation(((opts: net.NetConnectOpts) => {
      attempts += 1;
      if (attempts <= 2) {
        const fake = new net.Socket();
        queueMicrotask(() => {
          const busyErr = Object.assign(new Error('connect EBUSY ERROR_PIPE_BUSY'), {
            code: 'EBUSY',
            errno: -4082,
          });
          fake.emit('error', busyErr);
        });
        return fake;
      }
      return realConnect.call(net, { path: server.socketPath } as net.IpcNetConnectOpts);
    }) as typeof net.createConnection);

    const client = await AppServerPipeClient.connect({
      endpoint: 'pipe://lody-test-busy',
      runnerToken: 'tok-pipe',
      pipeBusyMaxRetries: 4,
      pipeBusyInitialDelayMs: 5,
    });
    expect(attempts).toBe(3);
    await client.close();
  });

  it('routes localMachineRpc and ensureDaemonReachable over raw pipe when app-server is enabled', async () => {
    const server = await startMockAppServer({
      expectedRunnerToken: 'cli_runner_tok',
      onRpc: (req, ctx) => {
        if (req.method === 'machine/rpc') {
          const payload = encoder.encode(
            JSON.stringify({
              jsonrpc: JSONRPC_VERSION,
              id: req.id,
              result: {
                ok: true,
                data: { routedVia: 'app-server-raw-pipe', request: req.params },
              },
            })
          );
          ctx.sendFrame({
            kind: 'rpc_json',
            flags: WIRE_FLAG_FIN,
            seqId: 20,
            ackId: 0,
            streamId: 1,
            payload,
          });
        }
      },
    });
    cleanups.push(server.stop);

    vi.stubEnv('LODY_DATA_DIR', server.dataDir);
    vi.stubEnv(APP_SERVER_RUNNER_TOKEN_ENV, 'cli_runner_tok');
    vi.stubEnv(APP_SERVER_INVOCATION_TOKEN_ENV, '');
    vi.stubEnv(USE_APP_SERVER_ENV, '1');
    vi.stubEnv(APP_SERVER_ENDPOINT_ENV, '');

    await expect(ensureDaemonReachable()).resolves.toBeUndefined();
    const res = await localMachineRpc({
      machineId: 'm-1',
      workspaceId: 'ws-1',
      method: 'machine/status',
      params: { check: true },
    });
    expect(res).toMatchObject({
      routedVia: 'app-server-raw-pipe',
      request: {
        machineId: 'm-1',
        workspaceId: 'ws-1',
        method: 'machine/status',
        params: { check: true },
      },
    });
  });
});
