/**
 * Zero-dependency protobuf wire codec for Feishu / Lark WebSocket `pbbp2` frames
 * plus bounded multi-fragment reassembly cache.
 *
 * Wire schema (matching `@larksuiteoapi/node-sdk` `pbbp2`):
 *
 * message Header {
 *   required string key = 1;
 *   required string value = 2;
 * }
 * message Frame {
 *   required uint64 SeqID = 1;
 *   required uint64 LogID = 2;
 *   required int32 service = 3;
 *   required int32 method = 4;
 *   repeated Header headers = 5;
 *   optional string payload_encoding = 6;
 *   optional string payload_type = 7;
 *   optional bytes payload = 8;
 *   optional string LogIDNew = 9;
 * }
 */

export const Pbbp2FrameType = {
  control: 0,
  data: 1,
} as const;

export const Pbbp2HeaderKey = {
  type: 'type',
  message_id: 'message_id',
  sum: 'sum',
  seq: 'seq',
  trace_id: 'trace_id',
  biz_rt: 'biz_rt',
} as const;

export const Pbbp2MessageType = {
  event: 'event',
  card: 'card',
  ping: 'ping',
  pong: 'pong',
} as const;

export interface Pbbp2Header {
  readonly key: string;
  readonly value: string;
}

export interface Pbbp2Frame {
  readonly seqId: bigint;
  readonly logId: bigint;
  readonly service: number;
  readonly method: number;
  readonly headers: readonly Pbbp2Header[];
  readonly payloadEncoding?: string;
  readonly payloadType?: string;
  readonly payload?: Uint8Array;
  readonly logIdNew?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

class ByteWriter {
  private readonly chunks: number[] = [];

  writeVarintBigInt(raw: bigint): void {
    let value = BigInt.asUintN(64, raw);
    while (value >= 0x80n) {
      this.chunks.push(Number((value & 0x7fn) | 0x80n));
      value >>= 7n;
    }
    this.chunks.push(Number(value));
  }

  writeUint32(value: number): void {
    this.writeVarintBigInt(BigInt(value >>> 0));
  }

  /** Encodes negative int32 as a 10-byte two's complement 64-bit varint per protobuf. */
  writeInt32(value: number): void {
    this.writeVarintBigInt(BigInt(value | 0));
  }

  writeTag(fieldNumber: number, wireType: number): void {
    this.writeUint32((fieldNumber << 3) | wireType);
  }

  writeBytes(bytes: Uint8Array): void {
    this.writeUint32(bytes.byteLength);
    for (let i = 0; i < bytes.byteLength; i += 1) {
      this.chunks.push(bytes[i]!);
    }
  }

  writeString(value: string): void {
    this.writeBytes(textEncoder.encode(value));
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }
}

class ByteReader {
  pos = 0;

  constructor(
    private readonly buf: Uint8Array,
    private readonly end: number = buf.byteLength
  ) {}

  get hasMore(): boolean {
    return this.pos < this.end;
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.end) {
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 63n) {
        throw new Error('Malformed pbbp2 protobuf varint');
      }
    }
    throw new Error('Truncated pbbp2 protobuf varint');
  }

  readUint32(): number {
    return Number(BigInt.asUintN(32, this.readVarintBigInt()));
  }

  readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarintBigInt()));
  }

  readBytes(): Uint8Array {
    const length = this.readUint32();
    if (this.pos + length > this.end) {
      throw new Error('Truncated pbbp2 length-delimited field');
    }
    const slice = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readString(): string {
    return textDecoder.decode(this.readBytes());
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBigInt();
        return;
      case 1:
        this.pos += 8;
        if (this.pos > this.end) throw new Error('Truncated pbbp2 64-bit field');
        return;
      case 2:
        this.readBytes();
        return;
      case 5:
        this.pos += 4;
        if (this.pos > this.end) throw new Error('Truncated pbbp2 32-bit field');
        return;
      default:
        throw new Error(`Unsupported pbbp2 protobuf wire type: ${wireType}`);
    }
  }
}

function encodeHeader(header: Pbbp2Header): Uint8Array {
  const writer = new ByteWriter();
  writer.writeTag(1, 2);
  writer.writeString(header.key);
  writer.writeTag(2, 2);
  writer.writeString(header.value);
  return writer.finish();
}

function decodeHeader(bytes: Uint8Array): Pbbp2Header {
  const reader = new ByteReader(bytes);
  let key: string | undefined;
  let value: string | undefined;
  while (reader.hasMore) {
    const tag = reader.readUint32();
    const field = tag >>> 3;
    const wireType = tag & 7;
    if (field === 1 && wireType === 2) {
      key = reader.readString();
    } else if (field === 2 && wireType === 2) {
      value = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }
  if (key === undefined || value === undefined) {
    throw new Error('Malformed pbbp2 Header missing required key or value');
  }
  return { key, value };
}

export function encodePbbp2Frame(frame: Pbbp2Frame): Uint8Array {
  const writer = new ByteWriter();
  writer.writeTag(1, 0);
  writer.writeVarintBigInt(frame.seqId);
  writer.writeTag(2, 0);
  writer.writeVarintBigInt(frame.logId);
  writer.writeTag(3, 0);
  writer.writeInt32(frame.service);
  writer.writeTag(4, 0);
  writer.writeInt32(frame.method);
  for (const header of frame.headers) {
    writer.writeTag(5, 2);
    writer.writeBytes(encodeHeader(header));
  }
  if (frame.payloadEncoding !== undefined) {
    writer.writeTag(6, 2);
    writer.writeString(frame.payloadEncoding);
  }
  if (frame.payloadType !== undefined) {
    writer.writeTag(7, 2);
    writer.writeString(frame.payloadType);
  }
  if (frame.payload !== undefined) {
    writer.writeTag(8, 2);
    writer.writeBytes(frame.payload);
  }
  if (frame.logIdNew !== undefined) {
    writer.writeTag(9, 2);
    writer.writeString(frame.logIdNew);
  }
  return writer.finish();
}

export function decodePbbp2Frame(bytes: Uint8Array): Pbbp2Frame {
  const reader = new ByteReader(bytes);
  let seqId = 0n;
  let logId = 0n;
  let service = 0;
  let method = 0;
  const headers: Pbbp2Header[] = [];
  let payloadEncoding: string | undefined;
  let payloadType: string | undefined;
  let payload: Uint8Array | undefined;
  let logIdNew: string | undefined;

  while (reader.hasMore) {
    const tag = reader.readUint32();
    const field = tag >>> 3;
    const wireType = tag & 7;
    switch (field) {
      case 1:
        if (wireType === 0) seqId = reader.readVarintBigInt();
        else reader.skipField(wireType);
        break;
      case 2:
        if (wireType === 0) logId = reader.readVarintBigInt();
        else reader.skipField(wireType);
        break;
      case 3:
        if (wireType === 0) service = reader.readInt32();
        else reader.skipField(wireType);
        break;
      case 4:
        if (wireType === 0) method = reader.readInt32();
        else reader.skipField(wireType);
        break;
      case 5:
        if (wireType === 2) headers.push(decodeHeader(reader.readBytes()));
        else reader.skipField(wireType);
        break;
      case 6:
        if (wireType === 2) payloadEncoding = reader.readString();
        else reader.skipField(wireType);
        break;
      case 7:
        if (wireType === 2) payloadType = reader.readString();
        else reader.skipField(wireType);
        break;
      case 8:
        if (wireType === 2) payload = Uint8Array.from(reader.readBytes());
        else reader.skipField(wireType);
        break;
      case 9:
        if (wireType === 2) logIdNew = reader.readString();
        else reader.skipField(wireType);
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }

  return {
    seqId,
    logId,
    service,
    method,
    headers,
    ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
    ...(payloadType !== undefined ? { payloadType } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(logIdNew !== undefined ? { logIdNew } : {}),
  };
}

const DEFAULT_MAX_FRAGMENT_ENTRIES = 64;
const DEFAULT_MAX_FRAGMENT_BYTES = 16 * 1024 * 1024;

/**
 * Reassembles chunked Feishu WebSocket data frames keyed by `message_id`,
 * enforcing strict fragment, entry, and byte bounds and expiring incomplete entries after 10s.
 */
export class FeishuFragmentCache {
  private readonly cache = new Map<
    string,
    {
      readonly chunks: Array<Uint8Array | undefined>;
      readonly createdAt: number;
      bytes: number;
    }
  >();
  private totalBytes = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;

  constructor(options?: {
    now?: () => number;
    ttlMs?: number;
    maxEntries?: number;
    maxTotalBytes?: number;
  }) {
    this.now = options?.now ?? Date.now;
    this.ttlMs = options?.ttlMs ?? 10_000;
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_FRAGMENT_ENTRIES);
    this.maxTotalBytes = Math.max(1, options?.maxTotalBytes ?? DEFAULT_MAX_FRAGMENT_BYTES);
  }

  private evictEntry(id: string): void {
    const entry = this.cache.get(id);
    if (!entry) return;
    this.cache.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const cutoff = this.now() - this.ttlMs;
      for (const [id, entry] of this.cache) {
        if (entry.createdAt < cutoff) {
          this.evictEntry(id);
        }
      }
    }, this.ttlMs);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  merge(params: {
    messageId: string;
    sum: number;
    seq: number;
    data: Uint8Array;
  }): Uint8Array | null {
    const { messageId, sum, seq, data } = params;
    if (
      !messageId ||
      !Number.isInteger(sum) ||
      sum <= 0 ||
      sum > 256 ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= sum
    ) {
      throw new Error(`Invalid Feishu event fragment metadata (sum=${sum}, seq=${seq})`);
    }
    if (sum === 1) {
      return data;
    }

    if (data.byteLength > this.maxTotalBytes) {
      this.evictEntry(messageId);
      throw new Error('Feishu event fragment exceeds maximum cache size');
    }

    let entry = this.cache.get(messageId);
    if (entry && entry.chunks.length !== sum) {
      this.evictEntry(messageId);
      throw new Error(
        `Conflicting Feishu event fragment count (expected ${entry.chunks.length}, got ${sum})`
      );
    }

    const prevChunkBytes = entry?.chunks[seq]?.byteLength ?? 0;
    const byteDelta = data.byteLength - prevChunkBytes;
    const nextEntryBytes = (entry?.bytes ?? 0) + byteDelta;
    if (nextEntryBytes > this.maxTotalBytes) {
      this.evictEntry(messageId);
      throw new Error('Feishu event fragments exceed maximum cache size');
    }

    const neededEntries = entry ? this.maxEntries : this.maxEntries - 1;
    for (const oldId of this.cache.keys()) {
      if (oldId === messageId) continue;
      if (this.cache.size <= neededEntries && this.totalBytes + byteDelta <= this.maxTotalBytes) {
        break;
      }
      this.evictEntry(oldId);
    }

    if (!entry) {
      entry = {
        chunks: new Array<Uint8Array | undefined>(sum).fill(undefined),
        createdAt: this.now(),
        bytes: 0,
      };
      this.cache.set(messageId, entry);
    }

    entry.chunks[seq] = data;
    entry.bytes = nextEntryBytes;
    this.totalBytes = Math.max(0, this.totalBytes + byteDelta);

    if (entry.chunks.some((chunk) => chunk === undefined)) {
      return null;
    }

    this.evictEntry(messageId);
    const merged = new Uint8Array(nextEntryBytes);
    let offset = 0;
    for (const chunk of entry.chunks) {
      if (!chunk) continue;
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  destroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.cache.clear();
    this.totalBytes = 0;
  }
}
