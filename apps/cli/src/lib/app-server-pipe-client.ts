import { randomUUID } from 'node:crypto';
import net from 'node:net';
import util from 'node:util';
import { z } from 'zod';
import { version as cliVersion } from '@/pkg';
import {
  APP_PROTOCOL_NAME,
  APP_PROTOCOL_VERSION,
  APP_SERVER_RUNNER_TOKEN_ENV,
  AppServerDiscoveryError,
  discoverAppServer,
  hasLegacyDaemonSockets,
  isExplicitAppServerEnabled,
  parseAppServerEndpoint,
  resolveAppServerDataDir,
  resolveRunnerCredentials,
  type AppServerDiscoveryResult,
  type ParsedAppServerEndpoint,
} from './app-server-discovery';

export const WIRE_FRAME_HEADER_BYTES = 18 as const;
export const MAX_WIRE_FRAME_PAYLOAD_BYTES = 64 * 1024;
export const MAX_WIRE_FRAME_HEADER_BYTES = 16 * 1024;
export const MAX_REASSEMBLED_MESSAGE_BYTES = 16 * 1024 * 1024;
export const MAX_ACTIVE_REASSEMBLY_STREAMS = 256 as const;
export const MAX_WIRE_STREAM_READ_BUFFER_BYTES =
  WIRE_FRAME_HEADER_BYTES + MAX_WIRE_FRAME_HEADER_BYTES + MAX_WIRE_FRAME_PAYLOAD_BYTES;

export const WIRE_FLAG_FIN = 0x01 as const;
export const WIRE_FLAG_CONTINUATION = 0x02 as const;
export const WIRE_FLAG_CREDIT_ACK = 0x04 as const;
export const WIRE_FLAG_COMPRESSED = 0x08 as const;
export const WIRE_FLAG_CAS_REF = 0x10 as const;
export const WIRE_FLAGS_KNOWN_MASK =
  WIRE_FLAG_FIN |
  WIRE_FLAG_CONTINUATION |
  WIRE_FLAG_CREDIT_ACK |
  WIRE_FLAG_COMPRESSED |
  WIRE_FLAG_CAS_REF;

export const JSONRPC_VERSION = '2.0' as const;
export const METHOD_INITIALIZE = 'initialize' as const;
export const METHOD_INITIALIZED = 'initialized' as const;

export const JSONRPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  NOT_INITIALIZED: -32000,
  BUSY: -32001,
  FORBIDDEN: -32002,
  TIMEOUT: -32003,
  CONFLICT: -32004,
  UNAVAILABLE: -32005,
  UNAUTHORIZED: -32006,
} as const;

export type WireFrameKind =
  | 'rpc_json'
  | 'doc_open_snapshot'
  | 'doc_local_update'
  | 'doc_remote_update'
  | 'encrypted_attachment_chunk'
  | 'ack'
  | 'ping'
  | 'pong'
  | 'close';

export const WIRE_FRAME_KIND_TAGS: Record<WireFrameKind, number> = {
  rpc_json: 1,
  doc_open_snapshot: 2,
  doc_local_update: 3,
  doc_remote_update: 4,
  encrypted_attachment_chunk: 5,
  ack: 6,
  ping: 7,
  pong: 8,
  close: 9,
};

export const WIRE_TAG_TO_FRAME_KIND: Record<number, WireFrameKind> = {
  1: 'rpc_json',
  2: 'doc_open_snapshot',
  3: 'doc_local_update',
  4: 'doc_remote_update',
  5: 'encrypted_attachment_chunk',
  6: 'ack',
  7: 'ping',
  8: 'pong',
  9: 'close',
};

export type WirePriority = 'p0' | 'p1' | 'p2';
export type ClientRole = 'desktop_host' | 'ui_client' | 'agent_runner';

const CasBlobRefSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
});

export type CasBlobRef = z.infer<typeof CasBlobRefSchema>;

const HybridFrameHeaderSchema = z.object({
  correlationId: z.string().optional(),
  streamKey: z.string().optional(),
  workspaceId: z.string().optional(),
  partIndex: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  chunkIndex: z.number().int().nonnegative().optional(),
  priority: z.enum(['p0', 'p1', 'p2']).optional(),
  creditBytes: z.number().int().nonnegative().optional(),
  casRef: CasBlobRefSchema.optional(),
  compression: z.string().optional(),
  closeReason: z.string().optional(),
});

export type HybridFrameHeader = z.infer<typeof HybridFrameHeaderSchema>;

export interface WireFrame {
  kind: WireFrameKind;
  flags: number;
  seqId: number;
  ackId: number;
  streamId: number;
  header?: HybridFrameHeader;
  payload: Uint8Array;
}

export interface ReassembledWireMessage {
  kind: WireFrameKind;
  flags: number;
  seqId: number;
  ackId: number;
  streamId: number;
  header?: HybridFrameHeader;
  payload: Uint8Array;
}

export interface DecodedWireFramePrefix {
  frame: WireFrame;
  consumed: number;
}

const wireTextEncoder = new TextEncoder();
const wireTextDecoder = new TextDecoder('utf-8', { fatal: true });

export class WireProtocolError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WireProtocolError';
  }
}

/** Return true for `Ack`, `Ping`, `Pong`, and `Close` transport control frames. */
export function isControlWireFrameKind(kind: WireFrameKind): boolean {
  return kind === 'ack' || kind === 'ping' || kind === 'pong' || kind === 'close';
}

function isHybridHeaderEmpty(header?: HybridFrameHeader): boolean {
  if (!header) {
    return true;
  }
  return (
    header.correlationId === undefined &&
    header.streamKey === undefined &&
    header.workspaceId === undefined &&
    header.partIndex === undefined &&
    header.totalBytes === undefined &&
    header.chunkIndex === undefined &&
    header.priority === undefined &&
    header.creditBytes === undefined &&
    header.casRef === undefined &&
    header.compression === undefined &&
    header.closeReason === undefined
  );
}

/** Construct a `P0` transport control frame (`ack`, `ping`, `pong`, or `close`). */
export function createControlWireFrame(
  kind: 'ack' | 'ping' | 'pong' | 'close',
  ackId: number,
  header?: HybridFrameHeader
): WireFrame {
  let flags: number = WIRE_FLAG_FIN;
  if (kind === 'ack' || ackId > 0) {
    flags |= WIRE_FLAG_CREDIT_ACK;
  }
  return {
    kind,
    flags,
    seqId: 0,
    ackId: ackId >>> 0,
    streamId: 0,
    header,
    payload: new Uint8Array(0),
  };
}

/** Encode a single wire frame into an 18-byte big-endian header + JSON header + binary payload. */
export function encodeWireFrame(frame: WireFrame): Buffer {
  const kindTag = WIRE_FRAME_KIND_TAGS[frame.kind];
  if (kindTag === undefined) {
    throw new WireProtocolError(`Unknown wire frame kind: ${String(frame.kind)}`);
  }
  if (!Number.isInteger(frame.flags) || frame.flags < 0 || frame.flags > 0xff) {
    throw new WireProtocolError(`Invalid wire frame flags byte: ${String(frame.flags)}`);
  }
  if ((frame.flags & ~WIRE_FLAGS_KNOWN_MASK) !== 0) {
    throw new WireProtocolError(`Unknown wire frame flags: 0x${frame.flags.toString(16)}`);
  }
  if (
    isControlWireFrameKind(frame.kind) &&
    ((frame.flags & WIRE_FLAG_CONTINUATION) !== 0 || (frame.flags & WIRE_FLAG_FIN) === 0)
  ) {
    throw new WireProtocolError('Control frames must set FIN and must not set CONTINUATION');
  }
  if ((frame.flags & WIRE_FLAG_CAS_REF) !== 0) {
    if (!frame.header?.casRef || frame.payload.byteLength !== 0) {
      throw new WireProtocolError(
        'WIRE_FLAG_CAS_REF requires header.casRef and empty inline payload'
      );
    }
  }
  if (frame.payload.byteLength > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new WireProtocolError(
      `Wire frame payload ${frame.payload.byteLength} exceeds 64 KiB ceiling (${MAX_WIRE_FRAME_PAYLOAD_BYTES})`
    );
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffff) {
    throw new WireProtocolError(`Invalid wire streamId: ${String(frame.streamId)}`);
  }
  if (!Number.isInteger(frame.seqId) || frame.seqId < 0 || frame.seqId > 0xffffffff) {
    throw new WireProtocolError(`Invalid wire seqId: ${String(frame.seqId)}`);
  }
  if (!Number.isInteger(frame.ackId) || frame.ackId < 0 || frame.ackId > 0xffffffff) {
    throw new WireProtocolError(`Invalid wire ackId: ${String(frame.ackId)}`);
  }

  const headerBytes =
    frame.header && !isHybridHeaderEmpty(frame.header)
      ? wireTextEncoder.encode(JSON.stringify(frame.header))
      : new Uint8Array(0);
  if (headerBytes.byteLength > MAX_WIRE_FRAME_HEADER_BYTES) {
    throw new WireProtocolError(
      `Wire frame header ${headerBytes.byteLength} exceeds 16 KiB ceiling (${MAX_WIRE_FRAME_HEADER_BYTES})`
    );
  }

  const totalLen = WIRE_FRAME_HEADER_BYTES + headerBytes.byteLength + frame.payload.byteLength;
  const out = Buffer.allocUnsafe(totalLen);
  out.writeUInt8(kindTag, 0);
  out.writeUInt8(frame.flags, 1);
  out.writeUInt32BE(frame.seqId >>> 0, 2);
  out.writeUInt32BE(frame.ackId >>> 0, 6);
  out.writeUInt16BE(frame.streamId & 0xffff, 10);
  out.writeUInt16BE(headerBytes.byteLength, 12);
  out.writeUInt32BE(frame.payload.byteLength >>> 0, 14);
  if (headerBytes.byteLength > 0) {
    out.set(headerBytes, WIRE_FRAME_HEADER_BYTES);
  }
  if (frame.payload.byteLength > 0) {
    out.set(frame.payload, WIRE_FRAME_HEADER_BYTES + headerBytes.byteLength);
  }
  return out;
}

/** Incrementally decode one 18-byte hybrid frame prefix from `raw`, returning `null` when incomplete. */
export function tryDecodeWireFramePrefix(raw: Uint8Array): DecodedWireFramePrefix | null {
  if (raw.byteLength < WIRE_FRAME_HEADER_BYTES) {
    return null;
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const kindTag = view.getUint8(0);
  const kind = WIRE_TAG_TO_FRAME_KIND[kindTag];
  if (!kind) {
    throw new WireProtocolError(`Unknown wire frame kind tag: ${kindTag}`);
  }
  const flags = view.getUint8(1);
  if ((flags & ~WIRE_FLAGS_KNOWN_MASK) !== 0) {
    throw new WireProtocolError(`Unknown wire frame flags: 0x${flags.toString(16)}`);
  }
  if (
    isControlWireFrameKind(kind) &&
    ((flags & WIRE_FLAG_CONTINUATION) !== 0 || (flags & WIRE_FLAG_FIN) === 0)
  ) {
    throw new WireProtocolError('Control frame cannot be fragmented');
  }

  const seqId = view.getUint32(2, false);
  const ackId = view.getUint32(6, false);
  const streamId = view.getUint16(10, false);
  const headerLen = view.getUint16(12, false);
  const payloadLen = view.getUint32(14, false);

  if (headerLen > MAX_WIRE_FRAME_HEADER_BYTES) {
    throw new WireProtocolError(
      `Wire frame header_len ${headerLen} exceeds 16 KiB limit (${MAX_WIRE_FRAME_HEADER_BYTES})`
    );
  }
  if (payloadLen > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new WireProtocolError(
      `Wire frame payload_len ${payloadLen} exceeds 64 KiB limit (${MAX_WIRE_FRAME_PAYLOAD_BYTES})`
    );
  }

  const totalLen = WIRE_FRAME_HEADER_BYTES + headerLen + payloadLen;
  if (raw.byteLength < totalLen) {
    return null;
  }

  let header: HybridFrameHeader | undefined;
  if (headerLen > 0) {
    const hdrSlice = raw.subarray(WIRE_FRAME_HEADER_BYTES, WIRE_FRAME_HEADER_BYTES + headerLen);
    let hdrJson: string;
    try {
      hdrJson = wireTextDecoder.decode(hdrSlice);
    } catch (error) {
      throw new WireProtocolError('Invalid UTF-8 wire frame header', { cause: error });
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(hdrJson);
    } catch (error) {
      throw new WireProtocolError('Invalid JSON wire frame header', { cause: error });
    }
    const validatedHeader = HybridFrameHeaderSchema.safeParse(parsedJson);
    if (!validatedHeader.success) {
      throw new WireProtocolError(
        `Invalid wire frame header schema: ${validatedHeader.error.issues.map((i) => i.message).join('; ')}`,
        { cause: validatedHeader.error }
      );
    }
    header = validatedHeader.data;
  }

  const payloadStart = WIRE_FRAME_HEADER_BYTES + headerLen;
  const payload = raw.slice(payloadStart, payloadStart + payloadLen);

  if ((flags & WIRE_FLAG_CAS_REF) !== 0) {
    if (!header?.casRef || payload.byteLength !== 0) {
      throw new WireProtocolError(
        'WIRE_FLAG_CAS_REF requires header.casRef and empty inline payload'
      );
    }
  }

  return {
    frame: { kind, flags, seqId, ackId, streamId, header, payload },
    consumed: totalLen,
  };
}

/** Decode one exact single wire frame buffer, rejecting truncated or trailing bytes. */
export function decodeWireFrame(raw: Uint8Array): WireFrame {
  const decoded = tryDecodeWireFramePrefix(raw);
  if (!decoded) {
    throw new WireProtocolError(`Wire frame truncated: got ${raw.byteLength} bytes`);
  }
  if (decoded.consumed !== raw.byteLength) {
    throw new WireProtocolError(
      `Wire frame trailing bytes: consumed ${decoded.consumed} of ${raw.byteLength} bytes`
    );
  }
  return decoded.frame;
}

/** Split a logical payload up to 16 MiB into `<= 64 KiB` frames with FIN/CONTINUATION flags. */
export function splitIntoWireChunks(opts: {
  kind: WireFrameKind;
  baseFlags?: number;
  streamId: number;
  ackId: number;
  header?: HybridFrameHeader;
  payload: Uint8Array;
  nextSeq: () => number;
}): WireFrame[] {
  const baseFlags = opts.baseFlags ?? 0;
  if ((baseFlags & ~WIRE_FLAGS_KNOWN_MASK) !== 0) {
    throw new WireProtocolError(`Unknown wire flags: 0x${baseFlags.toString(16)}`);
  }
  if (opts.payload.byteLength > MAX_REASSEMBLED_MESSAGE_BYTES) {
    throw new WireProtocolError(
      `Logical payload ${opts.payload.byteLength} exceeds max message size (${MAX_REASSEMBLED_MESSAGE_BYTES})`
    );
  }
  if (isControlWireFrameKind(opts.kind) && opts.payload.byteLength > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new WireProtocolError('Control frame cannot exceed single-frame limit');
  }

  const cleanBase = baseFlags & ~(WIRE_FLAG_FIN | WIRE_FLAG_CONTINUATION);
  if (opts.payload.byteLength <= MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    const seqId = isControlWireFrameKind(opts.kind) ? 0 : opts.nextSeq();
    return [
      {
        kind: opts.kind,
        flags: cleanBase | WIRE_FLAG_FIN,
        seqId,
        ackId: opts.ackId,
        streamId: opts.streamId,
        header: opts.header,
        payload: opts.payload,
      },
    ];
  }

  if (opts.streamId === 0) {
    throw new WireProtocolError('Multi-chunk wire message requires non-zero streamId');
  }

  const totalChunks = Math.ceil(opts.payload.byteLength / MAX_WIRE_FRAME_PAYLOAD_BYTES);
  const frames: WireFrame[] = [];
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * MAX_WIRE_FRAME_PAYLOAD_BYTES;
    const end = Math.min(start + MAX_WIRE_FRAME_PAYLOAD_BYTES, opts.payload.byteLength);
    let flags = cleanBase;
    if (idx > 0) {
      flags |= WIRE_FLAG_CONTINUATION;
    }
    if (idx + 1 === totalChunks) {
      flags |= WIRE_FLAG_FIN;
    }
    frames.push({
      kind: opts.kind,
      flags,
      seqId: opts.nextSeq(),
      ackId: opts.ackId,
      streamId: opts.streamId,
      header: idx === 0 ? opts.header : undefined,
      payload: opts.payload.subarray(start, end),
    });
  }
  return frames;
}

interface PartialStreamAssembly {
  kind: WireFrameKind;
  baseFlags: number;
  firstSeqId: number;
  header?: HybridFrameHeader;
  chunks: Uint8Array[];
  totalLen: number;
}

/** Bounded multi-stream reassembler matching `lody-app-protocol`'s 16 MiB & 256-stream limits. */
export class WireFrameReassembler {
  private readonly streams = new Map<number, PartialStreamAssembly>();
  private totalBufferedBytes = 0;

  get bufferedBytes(): number {
    return this.totalBufferedBytes;
  }

  get activeStreamCount(): number {
    return this.streams.size;
  }

  push(frame: WireFrame): ReassembledWireMessage | null {
    const isFin = (frame.flags & WIRE_FLAG_FIN) !== 0;
    const isCont = (frame.flags & WIRE_FLAG_CONTINUATION) !== 0;

    if (isControlWireFrameKind(frame.kind)) {
      if (!isFin || isCont) {
        throw new WireProtocolError('Control frame must be single-frame FIN without CONTINUATION');
      }
      return {
        kind: frame.kind,
        flags: frame.flags,
        seqId: frame.seqId,
        ackId: frame.ackId,
        streamId: frame.streamId,
        header: frame.header,
        payload: frame.payload,
      };
    }

    if (isFin && !isCont) {
      if (frame.streamId !== 0 && this.streams.has(frame.streamId)) {
        throw new WireProtocolError(
          `streamId ${frame.streamId} received single-frame FIN while fragmented assembly is active`
        );
      }
      return {
        kind: frame.kind,
        flags: frame.flags,
        seqId: frame.seqId,
        ackId: frame.ackId,
        streamId: frame.streamId,
        header: frame.header,
        payload: frame.payload,
      };
    }

    if (!isFin && !isCont) {
      if (frame.streamId === 0) {
        throw new WireProtocolError('Fragmented message start must use non-zero streamId');
      }
      if (this.streams.has(frame.streamId)) {
        throw new WireProtocolError(`Duplicate start frame for active streamId ${frame.streamId}`);
      }
      if (this.streams.size >= MAX_ACTIVE_REASSEMBLY_STREAMS) {
        throw new WireProtocolError('Exceeded maximum concurrent reassembly streams');
      }
      const nextTotal = this.totalBufferedBytes + frame.payload.byteLength;
      if (nextTotal > MAX_REASSEMBLED_MESSAGE_BYTES) {
        throw new WireProtocolError('Reassembly buffer exceeds 16 MiB cap');
      }
      this.totalBufferedBytes = nextTotal;
      this.streams.set(frame.streamId, {
        kind: frame.kind,
        baseFlags: frame.flags,
        firstSeqId: frame.seqId,
        header: frame.header,
        chunks: [frame.payload],
        totalLen: frame.payload.byteLength,
      });
      return null;
    }

    if (!isHybridHeaderEmpty(frame.header)) {
      throw new WireProtocolError('Continuation chunk must not carry a non-empty JSON header');
    }
    const entry = this.streams.get(frame.streamId);
    if (!entry) {
      throw new WireProtocolError(`Continuation chunk for unknown streamId ${frame.streamId}`);
    }
    if (entry.kind !== frame.kind) {
      throw new WireProtocolError('Continuation chunk WireFrameKind mismatch');
    }
    const newStreamLen = entry.totalLen + frame.payload.byteLength;
    const nextTotal = this.totalBufferedBytes + frame.payload.byteLength;
    if (newStreamLen > MAX_REASSEMBLED_MESSAGE_BYTES || nextTotal > MAX_REASSEMBLED_MESSAGE_BYTES) {
      throw new WireProtocolError('Reassembled message exceeds 16 MiB cap');
    }

    entry.chunks.push(frame.payload);
    entry.totalLen = newStreamLen;
    this.totalBufferedBytes = nextTotal;

    if (!isFin) {
      return null;
    }

    this.streams.delete(frame.streamId);
    this.totalBufferedBytes -= entry.totalLen;
    const merged = new Uint8Array(entry.totalLen);
    let offset = 0;
    for (const chunk of entry.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      kind: entry.kind,
      flags: entry.baseFlags | WIRE_FLAG_FIN,
      seqId: Math.max(frame.seqId, entry.firstSeqId),
      ackId: frame.ackId,
      streamId: frame.streamId,
      header: entry.header,
      payload: merged,
    };
  }
}

/** Streaming byte-chunk decoder that handles split headers, partial frames, and coalesced packets. */
export class WireFrameStreamDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private readonly reassembler = new WireFrameReassembler();

  get bufferedStreamBytes(): number {
    return this.buffer.byteLength;
  }

  get reassemblyBufferedBytes(): number {
    return this.reassembler.bufferedBytes;
  }

  pushChunk(chunk: Uint8Array): ReassembledWireMessage[] {
    if (chunk.byteLength > 0) {
      if (this.buffer.byteLength === 0) {
        this.buffer = Uint8Array.from(chunk);
      } else {
        const next = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
        next.set(this.buffer, 0);
        next.set(chunk, this.buffer.byteLength);
        this.buffer = next;
      }
    }

    const messages: ReassembledWireMessage[] = [];
    while (this.buffer.byteLength >= WIRE_FRAME_HEADER_BYTES) {
      const decoded = tryDecodeWireFramePrefix(this.buffer);
      if (!decoded) {
        if (this.buffer.byteLength > MAX_WIRE_STREAM_READ_BUFFER_BYTES) {
          throw new WireProtocolError(
            `Wire read buffer ${this.buffer.byteLength} exceeds single-frame ceiling (${MAX_WIRE_STREAM_READ_BUFFER_BYTES})`
          );
        }
        break;
      }
      this.buffer =
        decoded.consumed === this.buffer.byteLength
          ? new Uint8Array(0)
          : this.buffer.slice(decoded.consumed);

      const message = this.reassembler.push(decoded.frame);
      if (message) {
        messages.push(message);
      }
    }
    return messages;
  }
}

const RunnerInvocationScopeSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
});

export type RunnerInvocationScope = z.infer<typeof RunnerInvocationScopeSchema>;

const InitializeResultSchema = z.object({
  protocolVersion: z.number().int().positive(),
  serverName: z.string().min(1),
  serverVersion: z.string().min(1),
  role: z.enum(['desktop_host', 'ui_client', 'agent_runner']),
  connectionEpoch: z.number().int().nonnegative(),
  assignedConnectionId: z.string().min(1),
  capabilities: z.array(z.string()).default([]),
  boundScope: RunnerInvocationScopeSchema.optional(),
  resumed: z.boolean().optional(),
  replayedFrames: z.number().int().nonnegative().optional(),
});

export type InitializeResult = z.infer<typeof InitializeResultSchema>;

const JsonRpcIdSchema = z.union([z.number(), z.string()]);

const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema,
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});

const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export type JsonRpcRequestId = number | string;
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export interface MachineRpcParams {
  machineId?: string;
  workspaceId?: string;
  sessionId?: string;
  turnId?: string;
  method: string;
  params?: unknown;
}

const MachineRpcResultSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
});

export type MachineRpcResult = z.infer<typeof MachineRpcResultSchema>;

const McpToolDescriptorSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.unknown(),
});

export interface McpListToolsParams {
  workspaceId?: string;
  sessionId?: string;
}

const McpListToolsResultSchema = z.object({
  tools: z.array(McpToolDescriptorSchema),
});

export type McpListToolsResult = z.infer<typeof McpListToolsResultSchema>;

export interface McpCallToolParams {
  workspaceId?: string;
  sessionId?: string;
  turnId?: string;
  toolName: string;
  arguments?: unknown;
}

const McpCallToolResultSchema = z.object({
  isError: z.boolean(),
  content: z.unknown().optional(),
});

export type McpCallToolResult = z.infer<typeof McpCallToolResultSchema>;

export interface SessionCallToolParams {
  workspaceId: string;
  sessionId: string;
  turnId?: string;
  toolName: string;
  arguments?: unknown;
}

const SessionCallToolResultSchema = z.object({
  ok: z.boolean(),
  output: z.unknown().optional(),
});

export type SessionCallToolResult = z.infer<typeof SessionCallToolResultSchema>;

export interface FileResolveLocalParams {
  workspaceId: string;
  sessionId: string;
  path: string;
}

const FileResolveLocalResultSchema = z.object({
  resolvedPath: z.string(),
  exists: z.boolean(),
  sizeBytes: z.number().int().nonnegative().optional(),
  mimeType: z.string().optional(),
});

export type FileResolveLocalResult = z.infer<typeof FileResolveLocalResultSchema>;

export interface PreviewEndpointReportParams {
  workspaceId: string;
  sessionId: string;
  protocol: string;
  host: string;
  port: number;
  path?: string;
  devServerType?: string;
}

const PreviewEndpointReportResultSchema = z.object({
  accepted: z.boolean(),
  endpointId: z.string().optional(),
  previewUrl: z.string().optional(),
  reason: z.string().optional(),
});

export type PreviewEndpointReportResult = z.infer<typeof PreviewEndpointReportResultSchema>;

export interface PreviewEndpointStatusParams {
  workspaceId: string;
  sessionId: string;
}

const PreviewEndpointInfoSchema = z.object({
  endpointId: z.string(),
  protocol: z.string(),
  host: z.string(),
  port: z.number().int().positive(),
  path: z.string().optional(),
});

const PreviewEndpointStatusResultSchema = z.object({
  active: z.boolean(),
  endpoints: z.array(PreviewEndpointInfoSchema),
});

export type PreviewEndpointStatusResult = z.infer<typeof PreviewEndpointStatusResultSchema>;

export interface PreviewEndpointRevokeParams {
  workspaceId: string;
  sessionId: string;
  endpointId?: string;
}

const PreviewEndpointRevokeResultSchema = z.object({
  revoked: z.boolean(),
});

export type PreviewEndpointRevokeResult = z.infer<typeof PreviewEndpointRevokeResultSchema>;

export type AppServerRpcErrorKind =
  | 'BUSY'
  | 'FORBIDDEN'
  | 'TIMEOUT'
  | 'NOT_INITIALIZED'
  | 'CONFLICT'
  | 'UNAVAILABLE'
  | 'UNAUTHORIZED'
  | 'METHOD_NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'INVALID_REQUEST'
  | 'PARSE_ERROR'
  | 'INTERNAL_ERROR'
  | 'UNKNOWN';

/** Map a JSON-RPC 2.0 error code (and optional `data.code`) to a typed Lody error category. */
export function classifyAppServerRpcError(
  rpcCode: number,
  data?: unknown
): { kind: AppServerRpcErrorKind; retryable: boolean } {
  const dataCode =
    data && typeof data === 'object' && 'code' in data && typeof data.code === 'string'
      ? data.code.toLowerCase()
      : undefined;

  switch (rpcCode) {
    case JSONRPC_ERROR_CODES.BUSY:
      return { kind: 'BUSY', retryable: true };
    case JSONRPC_ERROR_CODES.FORBIDDEN:
      return { kind: 'FORBIDDEN', retryable: false };
    case JSONRPC_ERROR_CODES.TIMEOUT:
      if (dataCode === 'forbidden') {
        return { kind: 'FORBIDDEN', retryable: false };
      }
      return { kind: 'TIMEOUT', retryable: true };
    case JSONRPC_ERROR_CODES.NOT_INITIALIZED:
      return { kind: 'NOT_INITIALIZED', retryable: false };
    case JSONRPC_ERROR_CODES.CONFLICT:
      return { kind: 'CONFLICT', retryable: false };
    case JSONRPC_ERROR_CODES.UNAVAILABLE:
      return { kind: 'UNAVAILABLE', retryable: true };
    case JSONRPC_ERROR_CODES.UNAUTHORIZED:
      return { kind: 'UNAUTHORIZED', retryable: false };
    case JSONRPC_ERROR_CODES.METHOD_NOT_FOUND:
      return { kind: 'METHOD_NOT_FOUND', retryable: false };
    case JSONRPC_ERROR_CODES.INVALID_PARAMS:
      return { kind: 'INVALID_PARAMS', retryable: false };
    case JSONRPC_ERROR_CODES.INVALID_REQUEST:
      return { kind: 'INVALID_REQUEST', retryable: false };
    case JSONRPC_ERROR_CODES.PARSE_ERROR:
      return { kind: 'PARSE_ERROR', retryable: false };
    case JSONRPC_ERROR_CODES.INTERNAL_ERROR:
      return { kind: 'INTERNAL_ERROR', retryable: false };
    default:
      return { kind: 'UNKNOWN', retryable: false };
  }
}

export class AppServerRpcError extends Error {
  readonly rpcCode: number;
  readonly kind: AppServerRpcErrorKind;
  readonly retryable: boolean;
  readonly data?: unknown;

  constructor(args: { rpcCode: number; message: string; data?: unknown }) {
    const classified = classifyAppServerRpcError(args.rpcCode, args.data);
    super(args.message);
    this.name = 'AppServerRpcError';
    this.rpcCode = args.rpcCode;
    this.kind = classified.kind;
    this.retryable = classified.retryable;
    this.data = args.data;
  }
}

export class AppServerTransportError extends Error {
  readonly code:
    | 'CONNECT_FAILED'
    | 'AUTH_FAILED'
    | 'TIMEOUT'
    | 'DISCONNECTED'
    | 'CLOSED'
    | 'PROTOCOL_ERROR';
  readonly retryable: boolean;

  constructor(
    code:
      | 'CONNECT_FAILED'
      | 'AUTH_FAILED'
      | 'TIMEOUT'
      | 'DISCONNECTED'
      | 'CLOSED'
      | 'PROTOCOL_ERROR',
    message: string,
    options?: { cause?: unknown; retryable?: boolean }
  ) {
    super(message, options);
    this.name = 'AppServerTransportError';
    this.code = code;
    this.retryable =
      options?.retryable ??
      (code === 'TIMEOUT' || code === 'DISCONNECTED' || code === 'CONNECT_FAILED');
  }
}

function redactSecretStrings(text: string, secrets: readonly (string | undefined)[]): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  return sanitized;
}

function isWindowsPipeBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as NodeJS.ErrnoException;
  if (err.code === 'EBUSY' || err.code === 'EAGAIN') {
    return true;
  }
  if (err.errno === -4082) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message.toUpperCase() : '';
  return msg.includes('ERROR_PIPE_BUSY') || msg.includes('PIPE_BUSY');
}

export type AppServerPipeClientOptions = {
  endpoint?: string;
  dataDir?: string;
  metadataPath?: string;
  runnerToken?: string;
  invocationToken?: string;
  clientInstanceId?: string;
  capabilities?: string[];
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  pipeBusyMaxRetries?: number;
  pipeBusyInitialDelayMs?: number;
  resumeConnectionId?: string;
  lastAckId?: number;
  autoAckThreshold?: number;
  env?: NodeJS.ProcessEnv;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PendingPong = {
  resolve: (info: { ackId: number }) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PIPE_BUSY_MAX_RETRIES = 5;
const DEFAULT_PIPE_BUSY_INITIAL_DELAY_MS = 25;
const DEFAULT_AUTO_ACK_THRESHOLD = 16;

function resolveTargetEndpoint(options: AppServerPipeClientOptions): ParsedAppServerEndpoint {
  if (options.endpoint) {
    return parseAppServerEndpoint(options.endpoint, { allowBarePath: true });
  }
  const discovery = discoverAppServer({
    env: options.env,
    dataDir: options.dataDir,
    metadataPath: options.metadataPath,
  });
  if (discovery.status === 'incompatible') {
    throw discovery.error;
  }
  if (discovery.status === 'absent') {
    throw new AppServerDiscoveryError(
      'APP_SERVER_NOT_FOUND',
      `App-server metadata file not found: ${discovery.metadataPath}`
    );
  }
  return discovery.parsedEndpoint;
}

async function connectSocketWithBusyRetry(args: {
  parsedEndpoint: ParsedAppServerEndpoint;
  connectTimeoutMs: number;
  pipeBusyMaxRetries: number;
  pipeBusyInitialDelayMs: number;
  secrets: readonly (string | undefined)[];
}): Promise<net.Socket> {
  const maxAttempts =
    args.parsedEndpoint.kind === 'pipe' ? Math.max(1, args.pipeBusyMaxRetries + 1) : 1;

  let delayMs = Math.max(1, args.pipeBusyInitialDelayMs);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await connectSocketOnce(
        args.parsedEndpoint.ipcPath,
        args.connectTimeoutMs,
        args.secrets
      );
    } catch (error) {
      const canRetry =
        args.parsedEndpoint.kind === 'pipe' &&
        attempt + 1 < maxAttempts &&
        isWindowsPipeBusyError(error);
      if (!canRetry) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 500);
    }
  }

  throw new AppServerTransportError('CONNECT_FAILED', 'Failed to connect to app-server endpoint');
}

function connectSocketOnce(
  ipcPath: string,
  timeoutMs: number,
  secrets: readonly (string | undefined)[]
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ path: ipcPath });
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new AppServerTransportError(
          'TIMEOUT',
          `Timed out connecting to app-server at ${ipcPath} after ${timeoutMs}ms`
        )
      );
    }, timeoutMs);
    timer.unref?.();

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    };

    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.destroy();
      const rawMessage = redactSecretStrings(error.message, secrets);
      const transportErr = new AppServerTransportError(
        'CONNECT_FAILED',
        `Failed to connect to app-server at ${ipcPath}: ${rawMessage}`,
        { cause: error }
      );
      if (isWindowsPipeBusyError(error)) {
        Object.assign(transportErr, {
          errno: (error as NodeJS.ErrnoException).errno,
          pipeBusyCode: (error as NodeJS.ErrnoException).code,
        });
      }
      reject(transportErr);
    };

    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/** Pure Node `net` client implementing the 18-byte hybrid frame `AgentRunner` protocol. */
export class AppServerPipeClient {
  readonly endpoint: ParsedAppServerEndpoint;
  readonly handshakeResult: InitializeResult;

  readonly #runnerToken: string;
  readonly #invocationToken: string | undefined;
  private readonly socket: net.Socket;
  private readonly streamDecoder: WireFrameStreamDecoder;
  private readonly pendingRequests = new Map<JsonRpcRequestId, PendingRequest>();
  private readonly pendingPongs: PendingPong[] = [];
  private readonly notificationListeners = new Set<(notification: JsonRpcNotification) => void>();
  private readonly closeListeners = new Set<
    (info: { reason?: string; unexpected: boolean }) => void
  >();
  private readonly defaultRequestTimeoutMs: number;
  private readonly autoAckThreshold: number;

  private nextSeqId = 1;
  private nextRequestId = 2;
  private nextStreamId = 1;
  private lastReceivedSeqId = 0;
  private lastSentAckId = 0;
  private framesSinceLastAck = 0;
  private peerAckIdValue = 0;
  private state: 'ready' | 'closing' | 'closed' = 'ready';
  private closePromise: Promise<void> | null = null;
  private closeReasonFromPeer: string | undefined;

  private constructor(args: {
    endpoint: ParsedAppServerEndpoint;
    socket: net.Socket;
    streamDecoder: WireFrameStreamDecoder;
    runnerToken: string;
    invocationToken?: string;
    handshakeResult: InitializeResult;
    initialSeqId: number;
    initialLastReceivedSeqId: number;
    defaultRequestTimeoutMs: number;
    autoAckThreshold: number;
    initialMessages?: ReassembledWireMessage[];
  }) {
    this.endpoint = args.endpoint;
    this.socket = args.socket;
    this.streamDecoder = args.streamDecoder;
    this.#runnerToken = args.runnerToken;
    this.#invocationToken = args.invocationToken;
    this.handshakeResult = args.handshakeResult;
    this.nextSeqId = args.initialSeqId;
    this.lastReceivedSeqId = args.initialLastReceivedSeqId;
    this.defaultRequestTimeoutMs = args.defaultRequestTimeoutMs;
    this.autoAckThreshold = args.autoAckThreshold;

    this.socket.on('data', (chunk: Buffer) => this.handleIncomingChunk(chunk));
    this.socket.on('error', (error: Error) => this.handleSocketFailure(error));
    this.socket.on('close', () => this.handleSocketClosed());
    if (args.initialMessages && args.initialMessages.length > 0) {
      queueMicrotask(() => {
        if (this.state === 'ready') {
          this.processDecodedMessages(args.initialMessages ?? []);
        }
      });
    }
  }

  get lastAckId(): number {
    return this.lastReceivedSeqId;
  }

  get peerAckId(): number {
    return this.peerAckIdValue;
  }

  get closed(): boolean {
    return this.state !== 'ready';
  }

  /** Connect over raw UDS / Windows Named Pipe and complete the 3-step `agent_runner` handshake. */
  static async connect(options: AppServerPipeClientOptions = {}): Promise<AppServerPipeClient> {
    const credentials = resolveRunnerCredentials({
      runnerToken: options.runnerToken,
      invocationToken: options.invocationToken,
      env: options.env,
    });
    const secrets = [credentials.runnerToken, credentials.invocationToken] as const;
    const parsedEndpoint = resolveTargetEndpoint(options);
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const defaultRequestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    const socket = await connectSocketWithBusyRetry({
      parsedEndpoint,
      connectTimeoutMs,
      pipeBusyMaxRetries: options.pipeBusyMaxRetries ?? DEFAULT_PIPE_BUSY_MAX_RETRIES,
      pipeBusyInitialDelayMs: options.pipeBusyInitialDelayMs ?? DEFAULT_PIPE_BUSY_INITIAL_DELAY_MS,
      secrets,
    });

    const decoder = new WireFrameStreamDecoder();
    let seqId = 1;
    let lastReceivedSeqId = 0;
    const trailingMessages: ReassembledWireMessage[] = [];

    const allocateSeq = (): number => {
      const current = seqId;
      seqId = seqId >= 0xffffffff ? 1 : seqId + 1;
      return current;
    };

    try {
      const handshakeResult = await new Promise<InitializeResult>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new AppServerTransportError(
              'TIMEOUT',
              `Timed out awaiting app-server initialize response after ${connectTimeoutMs}ms`
            )
          );
        }, connectTimeoutMs);
        timer.unref?.();

        const fail = (error: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          reject(error);
        };

        const succeed = (result: InitializeResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve(result);
        };

        const onData = (chunk: Buffer): void => {
          let messages: ReassembledWireMessage[];
          try {
            messages = decoder.pushChunk(chunk);
          } catch (error) {
            fail(
              new AppServerTransportError(
                'PROTOCOL_ERROR',
                redactSecretStrings(
                  error instanceof Error ? error.message : String(error),
                  secrets
                ),
                { cause: error, retryable: false }
              )
            );
            return;
          }

          for (let idx = 0; idx < messages.length; idx += 1) {
            const msg = messages[idx];
            if (!msg) continue;
            if (msg.seqId > lastReceivedSeqId) {
              lastReceivedSeqId = msg.seqId;
            }
            if (msg.kind === 'ping') {
              const pong = encodeWireFrame(createControlWireFrame('pong', lastReceivedSeqId));
              socket.write(pong);
              continue;
            }
            if (msg.kind === 'close') {
              fail(
                new AppServerTransportError(
                  'AUTH_FAILED',
                  'App-server closed connection during agent_runner initialize handshake',
                  { retryable: false }
                )
              );
              return;
            }
            if (msg.kind !== 'rpc_json') {
              continue;
            }

            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(wireTextDecoder.decode(msg.payload));
            } catch (error) {
              fail(
                new AppServerTransportError(
                  'PROTOCOL_ERROR',
                  'Invalid JSON payload in initialize response',
                  { cause: error, retryable: false }
                )
              );
              return;
            }

            const resp = JsonRpcResponseSchema.safeParse(parsedJson);
            if (!resp.success || resp.data.id !== 1) {
              continue;
            }
            if (resp.data.error) {
              const sanitizedMsg = redactSecretStrings(resp.data.error.message, secrets);
              fail(
                new AppServerRpcError({
                  rpcCode: resp.data.error.code,
                  message: sanitizedMsg,
                  data: resp.data.error.data,
                })
              );
              return;
            }
            const parsedInit = InitializeResultSchema.safeParse(resp.data.result);
            if (!parsedInit.success) {
              fail(
                new AppServerTransportError(
                  'PROTOCOL_ERROR',
                  `Invalid initialize result payload: ${parsedInit.error.issues.map((i) => i.message).join('; ')}`,
                  { cause: parsedInit.error, retryable: false }
                )
              );
              return;
            }
            if (parsedInit.data.protocolVersion !== APP_PROTOCOL_VERSION) {
              fail(
                new AppServerTransportError(
                  'PROTOCOL_ERROR',
                  `Unsupported app-server protocolVersion ${parsedInit.data.protocolVersion}; expected ${APP_PROTOCOL_VERSION}`,
                  { retryable: false }
                )
              );
              return;
            }
            if (parsedInit.data.role !== 'agent_runner') {
              fail(
                new AppServerTransportError(
                  'PROTOCOL_ERROR',
                  `Unexpected negotiated role "${parsedInit.data.role}"; expected "agent_runner"`,
                  { retryable: false }
                )
              );
              return;
            }
            if (idx + 1 < messages.length) {
              trailingMessages.push(...messages.slice(idx + 1));
            }
            succeed(parsedInit.data);
            return;
          }
        };

        const onError = (error: Error): void => {
          fail(
            new AppServerTransportError(
              'DISCONNECTED',
              `App-server handshake socket error: ${redactSecretStrings(error.message, secrets)}`,
              { cause: error }
            )
          );
        };

        const onClose = (): void => {
          fail(
            new AppServerTransportError(
              'AUTH_FAILED',
              'App-server closed connection before completing agent_runner handshake (authentication or protocol check rejected)',
              { retryable: false }
            )
          );
        };

        const cleanup = (): void => {
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('close', onClose);
        };

        socket.on('data', onData);
        socket.once('error', onError);
        socket.once('close', onClose);

        const initRequest = {
          jsonrpc: JSONRPC_VERSION,
          id: 1,
          method: METHOD_INITIALIZE,
          params: {
            protocolVersion: APP_PROTOCOL_VERSION,
            role: 'agent_runner' satisfies ClientRole,
            token: credentials.runnerToken,
            clientInstanceId: options.clientInstanceId ?? `lody-cli-${process.pid}-${randomUUID()}`,
            ...(credentials.invocationToken
              ? { invocationToken: credentials.invocationToken }
              : {}),
            capabilities: options.capabilities ?? [APP_PROTOCOL_NAME, 'raw-pipe-v1'],
            clientName: 'lody-cli',
            clientVersion: cliVersion,
            ...(options.resumeConnectionId
              ? { resumeConnectionId: options.resumeConnectionId }
              : {}),
            ...(options.lastAckId !== undefined ? { lastAckId: options.lastAckId } : {}),
          },
        };

        const initFrames = splitIntoWireChunks({
          kind: 'rpc_json',
          streamId: 1,
          ackId: 0,
          header: { priority: 'p0' },
          payload: wireTextEncoder.encode(JSON.stringify(initRequest)),
          nextSeq: allocateSeq,
        });
        for (const frame of initFrames) {
          socket.write(encodeWireFrame(frame));
        }
      });

      const initializedNotification = {
        jsonrpc: JSONRPC_VERSION,
        method: METHOD_INITIALIZED,
        params: {
          protocolVersion: APP_PROTOCOL_VERSION,
          role: 'agent_runner' satisfies ClientRole,
        },
      };
      const ackForStep3 = lastReceivedSeqId;
      const initializedFrames = splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: 1,
        ackId: ackForStep3,
        header: { priority: 'p0' },
        payload: wireTextEncoder.encode(JSON.stringify(initializedNotification)),
        nextSeq: allocateSeq,
      });
      await writeEncodedFrames(socket, initializedFrames.map(encodeWireFrame));

      const client = new AppServerPipeClient({
        endpoint: parsedEndpoint,
        socket,
        streamDecoder: decoder,
        runnerToken: credentials.runnerToken,
        invocationToken: credentials.invocationToken,
        handshakeResult,
        initialSeqId: seqId,
        initialLastReceivedSeqId: lastReceivedSeqId,
        defaultRequestTimeoutMs,
        autoAckThreshold: options.autoAckThreshold ?? DEFAULT_AUTO_ACK_THRESHOLD,
        initialMessages: trailingMessages,
      });
      client.lastSentAckId = ackForStep3;
      return client;
    } catch (error) {
      socket.destroy();
      if (error instanceof Error) {
        error.message = redactSecretStrings(error.message, secrets);
      }
      throw error;
    }
  }

  /** Subscribe to server-pushed JSON-RPC 2.0 notifications. Returns an unsubscribe callback. */
  onNotification(listener: (notification: JsonRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  /** Subscribe to transport close notifications. Returns an unsubscribe callback. */
  onClose(listener: (info: { reason?: string; unexpected: boolean }) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** Send a JSON-RPC 2.0 request over `WireFrameKind::RpcJson` and await its correlated reply. */
  async request<TResult = unknown>(
    method: string,
    params?: unknown,
    options: {
      timeoutMs?: number;
      schema?: z.ZodType<TResult>;
      priority?: WirePriority;
    } = {}
  ): Promise<TResult> {
    if (this.state !== 'ready') {
      throw new AppServerTransportError(
        'CLOSED',
        `Cannot send "${method}" on a ${this.state} app-server pipe client`,
        { retryable: false }
      );
    }

    const id = this.nextRequestId;
    this.nextRequestId += 1;
    const streamId = this.allocateStreamId();
    const timeoutMs = options.timeoutMs ?? this.defaultRequestTimeoutMs;

    const payloadBytes = wireTextEncoder.encode(
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      })
    );

    const responsePromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingRequests.delete(id)) {
          return;
        }
        reject(
          new AppServerTransportError(
            'TIMEOUT',
            `App-server RPC "${method}" timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);
      timer.unref?.();

      this.pendingRequests.set(id, { resolve, reject, timer });
    });

    try {
      const ackId = this.lastReceivedSeqId;
      const frames = splitIntoWireChunks({
        kind: 'rpc_json',
        streamId,
        ackId,
        header: options.priority ? { priority: options.priority } : undefined,
        payload: payloadBytes,
        nextSeq: () => this.allocateSeqId(),
      });
      await writeEncodedFrames(this.socket, frames.map(encodeWireFrame));
      this.lastSentAckId = ackId;
      this.framesSinceLastAck = 0;
    } catch (error) {
      const pending = this.pendingRequests.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(id);
      }
      throw this.sanitizeTransportError(error, `Failed to write app-server request "${method}"`);
    }

    const result = await responsePromise;
    return options.schema ? options.schema.parse(result) : (result as TResult);
  }

  /** Send a JSON-RPC 2.0 notification over `WireFrameKind::RpcJson`. */
  async notify(
    method: string,
    params?: unknown,
    options: { priority?: WirePriority } = {}
  ): Promise<void> {
    if (this.state !== 'ready') {
      throw new AppServerTransportError(
        'CLOSED',
        `Cannot send notification "${method}" on a ${this.state} app-server pipe client`,
        { retryable: false }
      );
    }
    const ackId = this.lastReceivedSeqId;
    const frames = splitIntoWireChunks({
      kind: 'rpc_json',
      streamId: this.allocateStreamId(),
      ackId,
      header: options.priority ? { priority: options.priority } : undefined,
      payload: wireTextEncoder.encode(
        JSON.stringify({
          jsonrpc: JSONRPC_VERSION,
          method,
          ...(params !== undefined ? { params } : {}),
        })
      ),
      nextSeq: () => this.allocateSeqId(),
    });
    await writeEncodedFrames(this.socket, frames.map(encodeWireFrame));
    this.lastSentAckId = ackId;
    this.framesSinceLastAck = 0;
  }

  /** Send a `P0` `Ping` control frame and await the matching `Pong` control frame. */
  async ping(timeoutMs: number = 5_000): Promise<{ ackId: number }> {
    if (this.state !== 'ready') {
      throw new AppServerTransportError('CLOSED', 'Cannot ping a closed app-server pipe client', {
        retryable: false,
      });
    }
    const pongPromise = new Promise<{ ackId: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingPongs.findIndex((entry) => entry.resolve === resolve);
        if (idx >= 0) {
          this.pendingPongs.splice(idx, 1);
        }
        reject(
          new AppServerTransportError('TIMEOUT', `App-server ping timed out after ${timeoutMs}ms`)
        );
      }, timeoutMs);
      timer.unref?.();
      this.pendingPongs.push({ resolve, reject, timer });
    });

    const ackId = this.lastReceivedSeqId;
    const encoded = encodeWireFrame(createControlWireFrame('ping', ackId));
    await writeEncodedFrames(this.socket, [encoded]);
    this.lastSentAckId = ackId;
    this.framesSinceLastAck = 0;
    return await pongPromise;
  }

  /** Send a `P0` `Ack` control frame acknowledging all received `seqId`s so far. */
  async sendAck(): Promise<void> {
    if (this.state !== 'ready') {
      return;
    }
    const ackId = this.lastReceivedSeqId;
    const encoded = encodeWireFrame(createControlWireFrame('ack', ackId));
    await writeEncodedFrames(this.socket, [encoded]);
    this.lastSentAckId = ackId;
    this.framesSinceLastAck = 0;
  }

  /** Execute `machine/rpc` as an `agent_runner`. */
  async machineRpc(
    params: MachineRpcParams,
    options?: { timeoutMs?: number }
  ): Promise<MachineRpcResult> {
    return await this.request('machine/rpc', params, {
      ...options,
      schema: MachineRpcResultSchema,
    });
  }

  /** Execute `mcp/initialize` as an `agent_runner`. */
  async mcpInitialize(options?: { timeoutMs?: number }): Promise<unknown> {
    return await this.request('mcp/initialize', {}, options);
  }

  /** Execute `mcp/list-tools` as an `agent_runner`. */
  async mcpListTools(
    params: McpListToolsParams = {},
    options?: { timeoutMs?: number }
  ): Promise<McpListToolsResult> {
    return await this.request('mcp/list-tools', params, {
      ...options,
      schema: McpListToolsResultSchema,
    });
  }

  /** Execute `mcp/call-tool` as an `agent_runner`. */
  async mcpCallTool(
    params: McpCallToolParams,
    options?: { timeoutMs?: number }
  ): Promise<McpCallToolResult> {
    return await this.request('mcp/call-tool', params, {
      ...options,
      schema: McpCallToolResultSchema,
    });
  }

  /** Execute `session/call-tool` as an `agent_runner`. */
  async sessionCallTool(
    params: SessionCallToolParams,
    options?: { timeoutMs?: number }
  ): Promise<SessionCallToolResult> {
    return await this.request('session/call-tool', params, {
      ...options,
      schema: SessionCallToolResultSchema,
    });
  }

  /** Execute `file/resolve-local` as an `agent_runner`. */
  async fileResolveLocal(
    params: FileResolveLocalParams,
    options?: { timeoutMs?: number }
  ): Promise<FileResolveLocalResult> {
    return await this.request('file/resolve-local', params, {
      ...options,
      schema: FileResolveLocalResultSchema,
    });
  }

  /** Execute `preview-endpoint/report` as an `agent_runner`. */
  async previewEndpointReport(
    params: PreviewEndpointReportParams,
    options?: { timeoutMs?: number }
  ): Promise<PreviewEndpointReportResult> {
    return await this.request('preview-endpoint/report', params, {
      ...options,
      schema: PreviewEndpointReportResultSchema,
    });
  }

  /** Execute `preview-endpoint/status` as an `agent_runner`. */
  async previewEndpointStatus(
    params: PreviewEndpointStatusParams,
    options?: { timeoutMs?: number }
  ): Promise<PreviewEndpointStatusResult> {
    return await this.request('preview-endpoint/status', params, {
      ...options,
      schema: PreviewEndpointStatusResultSchema,
    });
  }

  /** Execute `preview-endpoint/revoke` as an `agent_runner`. */
  async previewEndpointRevoke(
    params: PreviewEndpointRevokeParams,
    options?: { timeoutMs?: number }
  ): Promise<PreviewEndpointRevokeResult> {
    return await this.request('preview-endpoint/revoke', params, {
      ...options,
      schema: PreviewEndpointRevokeResultSchema,
    });
  }

  /** Gracefully send a `Close` control frame and tear down the pipe socket. */
  async close(reason?: string): Promise<void> {
    if (this.closePromise) {
      return await this.closePromise;
    }
    if (this.state === 'closed') {
      return;
    }

    this.state = 'closing';
    this.closePromise = (async () => {
      this.rejectAllPending(
        new AppServerTransportError('CLOSED', 'App-server pipe client closed', {
          retryable: false,
        })
      );

      if (!this.socket.destroyed && this.socket.writable) {
        try {
          const closeFrame = createControlWireFrame(
            'close',
            this.lastReceivedSeqId,
            reason ? { closeReason: reason } : undefined
          );
          await writeEncodedFrames(this.socket, [encodeWireFrame(closeFrame)]);
        } catch {
          this.socket.destroy();
        }
      }

      if (!this.socket.closed && !this.socket.destroyed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.socket.destroy();
            resolve();
          }, 500);
          timer.unref?.();
          this.socket.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
          this.socket.end();
        });
      }

      this.state = 'closed';
    })();

    return await this.closePromise;
  }

  toJSON(): Record<string, unknown> {
    return {
      endpoint: this.endpoint.endpoint,
      role: this.handshakeResult.role,
      connectionEpoch: this.handshakeResult.connectionEpoch,
      assignedConnectionId: this.handshakeResult.assignedConnectionId,
      closed: this.closed,
    };
  }

  [util.inspect.custom](): Record<string, unknown> {
    return this.toJSON();
  }

  private allocateSeqId(): number {
    const current = this.nextSeqId;
    this.nextSeqId = this.nextSeqId >= 0xffffffff ? 1 : this.nextSeqId + 1;
    return current;
  }

  private allocateStreamId(): number {
    const current = this.nextStreamId;
    this.nextStreamId = this.nextStreamId >= 0xffff ? 1 : this.nextStreamId + 1;
    return current;
  }

  private handleIncomingChunk(chunk: Buffer): void {
    let messages: ReassembledWireMessage[];
    try {
      messages = this.streamDecoder.pushChunk(chunk);
    } catch (error) {
      const protocolError = this.sanitizeTransportError(
        error,
        'Wire protocol decode error on app-server pipe',
        'PROTOCOL_ERROR'
      );
      this.rejectAllPending(protocolError);
      this.socket.destroy(protocolError);
      return;
    }

    this.processDecodedMessages(messages);
  }

  private processDecodedMessages(messages: readonly ReassembledWireMessage[]): void {
    for (const msg of messages) {
      if (msg.seqId > this.lastReceivedSeqId) {
        this.lastReceivedSeqId = msg.seqId;
        this.framesSinceLastAck += 1;
      }
      if (msg.ackId > this.peerAckIdValue) {
        this.peerAckIdValue = msg.ackId;
      }

      if (msg.kind === 'ping') {
        if (this.state === 'ready' && !this.socket.destroyed && this.socket.writable) {
          const ackId = this.lastReceivedSeqId;
          this.socket.write(encodeWireFrame(createControlWireFrame('pong', ackId)));
          this.lastSentAckId = ackId;
          this.framesSinceLastAck = 0;
        }
        continue;
      }

      if (msg.kind === 'pong') {
        const waiter = this.pendingPongs.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve({ ackId: msg.ackId });
        }
        continue;
      }

      if (msg.kind === 'ack') {
        continue;
      }

      if (msg.kind === 'close') {
        this.closeReasonFromPeer = msg.header?.closeReason;
        const reasonSuffix = this.closeReasonFromPeer ? ` (${this.closeReasonFromPeer})` : '';
        const err = new AppServerTransportError(
          'CLOSED',
          `App-server sent Close frame${reasonSuffix}`,
          { retryable: false }
        );
        this.state = 'closed';
        this.rejectAllPending(err);
        this.socket.end();
        this.emitClose({ reason: this.closeReasonFromPeer, unexpected: false });
        continue;
      }

      if (msg.kind === 'rpc_json') {
        this.handleRpcJsonMessage(msg.payload);
      }
    }

    if (
      this.state === 'ready' &&
      this.framesSinceLastAck >= this.autoAckThreshold &&
      this.lastReceivedSeqId > this.lastSentAckId
    ) {
      void this.sendAck().catch(() => {});
    }
  }

  private handleRpcJsonMessage(payload: Uint8Array): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(wireTextDecoder.decode(payload));
    } catch {
      return;
    }

    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return;
    }

    if ('id' in decoded && decoded.id !== undefined && decoded.id !== null) {
      const resp = JsonRpcResponseSchema.safeParse(decoded);
      if (!resp.success) {
        return;
      }
      const pending = this.pendingRequests.get(resp.data.id);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(resp.data.id);
      clearTimeout(pending.timer);
      if (resp.data.error) {
        pending.reject(
          new AppServerRpcError({
            rpcCode: resp.data.error.code,
            message: this.redact(resp.data.error.message),
            data: resp.data.error.data,
          })
        );
      } else {
        pending.resolve(resp.data.result);
      }
      return;
    }

    const note = JsonRpcNotificationSchema.safeParse(decoded);
    if (!note.success) {
      return;
    }
    for (const listener of this.notificationListeners) {
      try {
        listener(note.data);
      } catch {
        continue;
      }
    }
  }

  private handleSocketFailure(error: Error): void {
    const transportErr = this.sanitizeTransportError(
      error,
      'App-server pipe disconnected with socket error',
      'DISCONNECTED'
    );
    this.rejectAllPending(transportErr);
  }

  private handleSocketClosed(): void {
    const unexpected = this.state === 'ready';
    if (this.state !== 'closed') {
      this.state = 'closed';
    }
    const reason = this.closeReasonFromPeer;
    this.rejectAllPending(
      new AppServerTransportError(
        unexpected ? 'DISCONNECTED' : 'CLOSED',
        unexpected
          ? 'App-server pipe closed unexpectedly before response arrived'
          : 'App-server pipe closed'
      )
    );
    if (unexpected || reason !== undefined) {
      this.emitClose({ reason, unexpected });
    }
  }

  private emitClose(info: { reason?: string; unexpected: boolean }): void {
    for (const listener of this.closeListeners) {
      try {
        listener(info);
      } catch {
        continue;
      }
    }
    this.closeListeners.clear();
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
      pending.reject(error);
    }
    while (this.pendingPongs.length > 0) {
      const pong = this.pendingPongs.shift();
      if (pong) {
        clearTimeout(pong.timer);
        pong.reject(error);
      }
    }
  }

  private redact(text: string): string {
    return redactSecretStrings(text, [this.#runnerToken, this.#invocationToken]);
  }

  private sanitizeTransportError(
    error: unknown,
    fallbackPrefix: string,
    code: AppServerTransportError['code'] = 'DISCONNECTED'
  ): AppServerTransportError {
    if (error instanceof AppServerTransportError) {
      error.message = this.redact(error.message);
      return error;
    }
    const raw = error instanceof Error ? error.message : String(error);
    return new AppServerTransportError(code, `${fallbackPrefix}: ${this.redact(raw)}`, {
      cause: error,
    });
  }
}

/** Resolve whether CLI requests should route to `lody-app-server` over the raw 18B pipe. */
export function resolveAppServerRoute(
  options: {
    env?: NodeJS.ProcessEnv;
    dataDir?: string;
    metadataPath?: string;
  } = {}
):
  | { active: false }
  | {
      active: true;
      discovery: Extract<AppServerDiscoveryResult, { status: 'ready' }>;
    } {
  const env = options.env ?? process.env;
  const explicit = isExplicitAppServerEnabled(env);
  const dataDir = resolveAppServerDataDir({ dataDir: options.dataDir, env });
  const discovery = discoverAppServer({
    env,
    dataDir,
    metadataPath: options.metadataPath,
  });

  if (explicit) {
    if (discovery.status === 'incompatible') {
      throw discovery.error;
    }
    if (discovery.status === 'absent') {
      throw new AppServerDiscoveryError(
        'APP_SERVER_NOT_FOUND',
        `LODY_USE_APP_SERVER is enabled, but app-server metadata was not found at ${discovery.metadataPath}`
      );
    }
    return { active: true, discovery };
  }

  if (discovery.status === 'absent') {
    return { active: false };
  }

  if (discovery.status === 'incompatible') {
    if (!hasLegacyDaemonSockets(dataDir, env)) {
      throw discovery.error;
    }
    return { active: false };
  }

  if (!hasLegacyDaemonSockets(dataDir, env) && Boolean(env[APP_SERVER_RUNNER_TOKEN_ENV]?.trim())) {
    return { active: true, discovery };
  }

  return { active: false };
}

/** Connect an `AgentRunner` pipe client, execute `fn`, and always close gracefully. */
export async function withAppServerPipeClient<T>(
  options: AppServerPipeClientOptions,
  fn: (client: AppServerPipeClient) => Promise<T>
): Promise<T> {
  const client = await AppServerPipeClient.connect(options);
  try {
    return await fn(client);
  } finally {
    await client.close('client_done').catch(() => {});
  }
}

async function writeEncodedFrames(socket: net.Socket, buffers: readonly Buffer[]): Promise<void> {
  for (const buf of buffers) {
    if (socket.destroyed || !socket.writable) {
      throw new AppServerTransportError('DISCONNECTED', 'App-server pipe socket is not writable');
    }
    const canContinue = socket.write(buf);
    if (!canContinue) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onError = (err: Error): void => {
          cleanup();
          reject(err);
        };
        const onClose = (): void => {
          cleanup();
          reject(
            new AppServerTransportError('DISCONNECTED', 'App-server pipe closed during write')
          );
        };
        const cleanup = (): void => {
          socket.off('drain', onDrain);
          socket.off('error', onError);
          socket.off('close', onClose);
        };
        socket.once('drain', onDrain);
        socket.once('error', onError);
        socket.once('close', onClose);
      });
    }
  }
}
