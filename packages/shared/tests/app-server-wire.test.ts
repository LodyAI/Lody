import { describe, expect, it } from 'vitest';
import {
  CAS_BYPASS_THRESHOLD_BYTES,
  CreditChannel,
  MAX_ACTIVE_REASSEMBLY_STREAMS,
  MAX_REASSEMBLED_MESSAGE_BYTES,
  MAX_WIRE_FRAME_HEADER_BYTES,
  MAX_WIRE_FRAME_PAYLOAD_BYTES,
  WIRE_FLAG_CAS_REF,
  WIRE_FLAG_COMPRESSED,
  WIRE_FLAG_CONTINUATION,
  WIRE_FLAG_CREDIT_ACK,
  WIRE_FLAG_FIN,
  WIRE_FRAME_HEADER_BYTES,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  WireMessageStreamDecoder,
  WireProtocolError,
  WireSeqAckWindow,
  createControlWireFrame,
  decodeWireFrame,
  encodeWireFrame,
  encodeWireText,
  estimateJsonWireBytes,
  extractPipeIpcPath,
  measurePortMessageBytes,
  parsePortClientMessage,
  parsePortServerMessage,
  splitIntoWireChunks,
  tryDecodeWireFramePrefix,
} from '../src/app-server-wire';

describe('app-server-wire', () => {
  it('encodes and decodes exact 18-byte big-endian frame layout and incremental split chunks', () => {
    const payload = encodeWireText('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    const encoded = encodeWireFrame({
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK,
      seqId: 0x01020304,
      ackId: 0x05060708,
      streamId: 0x090a,
      header: { correlationId: 'corr-1', priority: 'p1' },
      payload,
    });

    expect(encoded[0]).toBe(1);
    expect(encoded[1]).toBe(WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK);
    expect([...encoded.subarray(2, 6)]).toEqual([0x01, 0x02, 0x03, 0x04]);
    expect([...encoded.subarray(6, 10)]).toEqual([0x05, 0x06, 0x07, 0x08]);
    expect([...encoded.subarray(10, 12)]).toEqual([0x09, 0x0a]);

    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    const headerLen = view.getUint16(12, false);
    const payloadLen = view.getUint32(14, false);
    expect(payloadLen).toBe(payload.byteLength);
    expect(encoded.byteLength).toBe(WIRE_FRAME_HEADER_BYTES + headerLen + payloadLen);

    expect(tryDecodeWireFramePrefix(encoded.subarray(0, 17))).toBeNull();
    const decoded = decodeWireFrame(encoded);
    expect(decoded.kind).toBe('rpc_json');
    expect(decoded.header).toEqual({ correlationId: 'corr-1', priority: 'p1' });
    expect(decoded.payload).toEqual(payload);
  });

  it('chunks > 64 KiB payloads and reassembles interleaved frames via WireMessageStreamDecoder', () => {
    const big = new Uint8Array(MAX_WIRE_FRAME_PAYLOAD_BYTES * 2 + 512);
    for (let i = 0; i < big.byteLength; i += 1) {
      big[i] = (i * 19) & 0xff;
    }

    let seq = 1;
    const chunks = splitIntoWireChunks({
      kind: 'doc_open_snapshot',
      streamId: 9,
      ackId: 0,
      header: { correlationId: 'doc-9', priority: 'p2' },
      payload: big,
      nextSeq: () => seq++,
    });
    expect(chunks).toHaveLength(3);

    const pingBytes = encodeWireFrame(createControlWireFrame('ping', 42));
    const encodedParts = [
      encodeWireFrame(chunks[0]!),
      pingBytes,
      encodeWireFrame(chunks[1]!),
      encodeWireFrame(chunks[2]!),
    ];
    const totalLen = encodedParts.reduce((acc, part) => acc + part.byteLength, 0);
    const wire = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of encodedParts) {
      wire.set(part, offset);
      offset += part.byteLength;
    }

    const msgDecoder = new WireMessageStreamDecoder();
    const messages = [];
    for (let pos = 0; pos < wire.byteLength; pos += 13) {
      messages.push(
        ...msgDecoder.pushChunk(wire.subarray(pos, Math.min(pos + 13, wire.byteLength)))
      );
    }

    expect(msgDecoder.bufferedStreamBytes).toBe(0);
    expect(msgDecoder.reassemblyBufferedBytes).toBe(0);
    expect(msgDecoder.activeStreamCount).toBe(0);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.kind).toBe('ping');
    expect(messages[1]?.kind).toBe('doc_open_snapshot');
    expect(messages[1]?.payload).toEqual(big);
  });

  it('fails closed on invalid flags, bounds violations, and CAS invariants', () => {
    expect(() =>
      encodeWireFrame({
        kind: 'rpc_json',
        flags: WIRE_FLAG_FIN | 0x80,
        seqId: 1,
        ackId: 0,
        streamId: 1,
        payload: new Uint8Array(0),
      })
    ).toThrowError(WireProtocolError);

    const badHdr = new Uint8Array(WIRE_FRAME_HEADER_BYTES);
    const view = new DataView(badHdr.buffer);
    view.setUint8(0, 1);
    view.setUint8(1, WIRE_FLAG_FIN);
    view.setUint16(12, MAX_WIRE_FRAME_HEADER_BYTES + 1, false);
    expect(() => tryDecodeWireFramePrefix(badHdr)).toThrowError(WireProtocolError);

    const badCas = {
      path: '/var/tmp/blob',
      sha256: 'b'.repeat(64),
      byteLength: CAS_BYPASS_THRESHOLD_BYTES,
    };
    expect(() =>
      encodeWireFrame({
        kind: 'encrypted_attachment_chunk',
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF | WIRE_FLAG_COMPRESSED,
        seqId: 2,
        ackId: 0,
        streamId: 1,
        header: { casRef: badCas },
        payload: new Uint8Array([1]),
      })
    ).toThrowError(WireProtocolError);

    const reassembler = new WireFrameReassembler();
    for (let s = 1; s <= MAX_ACTIVE_REASSEMBLY_STREAMS; s += 1) {
      expect(
        reassembler.push({
          kind: 'doc_remote_update',
          flags: 0,
          seqId: s,
          ackId: 0,
          streamId: s,
          payload: new Uint8Array([1]),
        })
      ).toBeNull();
    }
    expect(() =>
      reassembler.push({
        kind: 'doc_remote_update',
        flags: 0,
        seqId: 999,
        ackId: 0,
        streamId: MAX_ACTIVE_REASSEMBLY_STREAMS + 1,
        payload: new Uint8Array([1]),
      })
    ).toThrowError(WireProtocolError);

    expect(() =>
      splitIntoWireChunks({
        kind: 'doc_open_snapshot',
        streamId: 1,
        ackId: 0,
        payload: new Uint8Array(MAX_REASSEMBLED_MESSAGE_BYTES + 1),
        nextSeq: () => 1,
      })
    ).toThrowError(WireProtocolError);

    const frameDecoder = new WireFrameStreamDecoder();
    expect(frameDecoder.bufferedBytes).toBe(0);
    expect(WIRE_FLAG_CONTINUATION).toBe(0x02);
  });

  it('rejects > 16 MiB multi-chunk reassembly and enforces MAX_ACTIVE_REASSEMBLY_STREAMS (256)', () => {
    const reassembler = new WireFrameReassembler();
    const maxChunk = new Uint8Array(MAX_WIRE_FRAME_PAYLOAD_BYTES);
    const chunkCount = MAX_REASSEMBLED_MESSAGE_BYTES / MAX_WIRE_FRAME_PAYLOAD_BYTES;
    expect(
      reassembler.push({
        kind: 'doc_open_snapshot',
        flags: 0,
        seqId: 1,
        ackId: 0,
        streamId: 1,
        payload: maxChunk,
      })
    ).toBeNull();
    for (let i = 1; i < chunkCount; i += 1) {
      expect(
        reassembler.push({
          kind: 'doc_open_snapshot',
          flags: WIRE_FLAG_CONTINUATION,
          seqId: i + 1,
          ackId: 0,
          streamId: 1,
          payload: maxChunk,
        })
      ).toBeNull();
    }
    expect(() =>
      reassembler.push({
        kind: 'doc_open_snapshot',
        flags: WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN,
        seqId: chunkCount + 1,
        ackId: 0,
        streamId: 1,
        payload: new Uint8Array(1),
      })
    ).toThrowError(/16 MiB cap/);

    const streamCapReassembler = new WireFrameReassembler();
    for (let streamId = 1; streamId <= MAX_ACTIVE_REASSEMBLY_STREAMS; streamId += 1) {
      expect(
        streamCapReassembler.push({
          kind: 'doc_remote_update',
          flags: 0,
          seqId: streamId,
          ackId: 0,
          streamId,
          payload: new Uint8Array([1]),
        })
      ).toBeNull();
    }
    expect(() =>
      streamCapReassembler.push({
        kind: 'doc_remote_update',
        flags: 0,
        seqId: 999,
        ackId: 0,
        streamId: MAX_ACTIVE_REASSEMBLY_STREAMS + 1,
        payload: new Uint8Array([1]),
      })
    ).toThrowError(/maximum concurrent reassembly streams/);
  });

  it('tracks seq/ack watermarks, wraparound, and bounded replay after resume', () => {
    const win = new WireSeqAckWindow({
      initialSeqId: 0xffffffff,
      initialStreamId: 0xffff,
      autoAckThreshold: 2,
    });
    expect(win.allocateSeqId()).toBe(0xffffffff);
    expect(win.allocateSeqId()).toBe(1);
    expect(win.allocateStreamId()).toBe(0xffff);
    expect(win.allocateStreamId()).toBe(1);

    const f1 = {
      kind: 'rpc_json' as const,
      flags: WIRE_FLAG_FIN,
      seqId: 10,
      ackId: 0,
      streamId: 1,
      payload: encodeWireText('one'),
    };
    const f2 = {
      kind: 'rpc_json' as const,
      flags: WIRE_FLAG_FIN,
      seqId: 11,
      ackId: 0,
      streamId: 1,
      payload: encodeWireText('two'),
    };
    win.recordOutgoing(f1);
    win.recordOutgoing(f2);
    expect(win.replayBufferedCount).toBe(2);

    const r1 = win.recordIncoming(5, 10);
    expect(r1).toEqual({ advancedSeq: true, ackedFrames: 1 });
    expect(win.peerAckId).toBe(10);
    expect(win.shouldSendAck()).toBe(false);

    const r2 = win.recordIncoming(6, 10);
    expect(r2).toEqual({ advancedSeq: true, ackedFrames: 0 });
    expect(win.shouldSendAck()).toBe(true);
    expect(win.markAckSent()).toBe(6);
    expect(win.shouldSendAck()).toBe(false);

    expect(win.framesAfter(10).map((f) => f.seqId)).toEqual([11]);
    expect(win.framesAfter(11)).toEqual([]);
  });

  it('validates MessagePort client and server messages fail-closed', () => {
    expect(parsePortClientMessage(null)).toBeNull();
    expect(parsePortClientMessage({ type: 'rpc-request', id: '', method: 'm' })).toBeNull();
    expect(parsePortServerMessage({ type: 'credit', bytes: 0 })).toBeNull();
    const ok = parsePortServerMessage({
      type: 'ready',
      connectionEpoch: 1,
      accountEpoch: 2,
      workspaceEpoch: 3,
    });
    expect(ok).toEqual({
      type: 'ready',
      connectionEpoch: 1,
      accountEpoch: 2,
      workspaceEpoch: 3,
    });
  });

  it('enforces CreditChannel 1 MiB conservation, idempotent ACKs, queue removal, and bounded overflow', () => {
    const channel = new CreditChannel<{ tag: string }>({
      windowBytes: 1024,
      replenishThreshold: 256,
      maxQueueBytes: 600,
      maxQueueMessages: 3,
      connectionEpoch: 1,
    });
    expect(channel.available + channel.inFlight).toBe(1024);

    const r1 = channel.trySendOrEnqueue({ tag: 'rpc-1' }, 600, 'req-1');
    expect(r1).toEqual({ status: 'sent', chargeBytes: 600, connectionEpoch: 1 });
    expect(channel.available).toBe(424);
    expect(channel.inFlight).toBe(600);
    expect(channel.available + channel.inFlight).toBe(1024);

    const r2 = channel.trySendOrEnqueue({ tag: 'rpc-2' }, 500, 'req-2');
    expect(r2.status).toBe('queued');
    expect(channel.queuedCount).toBe(1);
    expect(channel.queuedBytes).toBe(500);

    expect(channel.applyAck({ connectionEpoch: 99, totalConsumedBytes: 600, bytes: 600 })).toEqual(
      []
    );
    const drained = channel.applyAck({ connectionEpoch: 1, totalConsumedBytes: 600, bytes: 600 });
    expect(drained.map((d) => d.item.tag)).toEqual(['rpc-2']);
    expect(channel.available + channel.inFlight).toBe(1024);
    expect(channel.applyAck({ connectionEpoch: 1, totalConsumedBytes: 600, bytes: 600 })).toEqual(
      []
    );

    const r3 = channel.trySendOrEnqueue({ tag: 'rpc-3' }, 600, 'req-3');
    expect(r3.status).toBe('queued');
    expect(channel.removeQueuedById('req-3')).toBe(true);
    expect(channel.queuedCount).toBe(0);
    expect(channel.queuedBytes).toBe(0);

    channel.trySendOrEnqueue({ tag: 'fill' }, 524);
    channel.trySendOrEnqueue({ tag: 'q1' }, 300);
    channel.trySendOrEnqueue({ tag: 'q2' }, 250);
    const overflow = channel.trySendOrEnqueue({ tag: 'q3' }, 100);
    expect(overflow.status).toBe('overflow');
    expect(channel.queuedCount).toBe(0);
    expect(channel.available + channel.inFlight).toBe(1024);

    expect(channel.recordConsumed(100)).toBeNull();
    const ack = channel.recordConsumed(160);
    expect(ack).toEqual({ connectionEpoch: 1, totalConsumedBytes: 260, bytes: 260 });
    expect(channel.recordConsumed(50, false)).toBeNull();
    expect(channel.flushPendingAck()).toEqual({
      connectionEpoch: 1,
      totalConsumedBytes: 310,
      bytes: 50,
    });
    expect(extractPipeIpcPath('12345')).toBe('12345');
  });

  it('estimates UTF-8 JSON wire bytes without serialization for primitives, Unicode, binary, cycles, and caps', () => {
    const exact = (value: unknown) => encodeWireText(JSON.stringify(value)).byteLength;

    const samples: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      42,
      -1234567890,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      'hello world',
      'quotes " and \\ and \n\r\t\b\f and \u0001\u001f',
      'café naïve',
      '你好世界',
      'emoji 🚀👨‍💻',
      'lone high \ud800 and low \udc00',
      [],
      [1, 'two', true, null, undefined, { nested: ['α', '中', '😀'] }],
      { a: 1, b: undefined, c: 'ok', d: { e: [true, false, null] }, '键\n"': '值' },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'client/execute',
        params: {
          command: { domain: 'extended', action: 'open', payload: { workspaceId: 'ws-1' } },
        },
      },
    ];
    for (const sample of samples) {
      expect(estimateJsonWireBytes(sample)).toBe(exact(sample));
    }

    // Non-integer floats stay conservative (>= exact) without allocating.
    for (const num of [0.5, -3.141592653589793, 1.2345678901234567e-300, -1.7976931348623157e308]) {
      const est = estimateJsonWireBytes(num);
      expect(est).toBeGreaterThanOrEqual(exact(num));
      expect(est).toBeLessThanOrEqual(25);
    }

    // Binary views and ArrayBuffers report raw byteLength.
    expect(estimateJsonWireBytes(new Uint8Array(1234))).toBe(1234);
    expect(estimateJsonWireBytes(new ArrayBuffer(512))).toBe(512);
    expect(estimateJsonWireBytes(new Int16Array(16))).toBe(32);
    expect(estimateJsonWireBytes(new Date(0))).toBe(exact(new Date(0).toISOString()));

    // Respects maxBytes cap and stops early.
    const big = '中'.repeat(10_000);
    expect(estimateJsonWireBytes(big, 1024)).toBe(1024);
    expect(estimateJsonWireBytes({ payload: big })).toBe(exact({ payload: big }));

    // Handles cycles and deep nesting safely with a bounded positive result by default.
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const cyclicBytes = estimateJsonWireBytes(cyclic, 4096);
    expect(cyclicBytes).toBeGreaterThan(0);
    expect(cyclicBytes).toBeLessThanOrEqual(4096);
    expect(estimateJsonWireBytes({ seq: 1n })).toBeGreaterThan(0);

    // strictJson rejects BigInt and circular structures (even under a small cap) while allowing Uint8Array.
    expect(() =>
      estimateJsonWireBytes({ patch: { seq: 1n } }, 4096, { strictJson: true })
    ).toThrowError(TypeError);
    expect(() => estimateJsonWireBytes(cyclic, 16, { strictJson: true })).toThrowError(TypeError);
    expect(() =>
      estimateJsonWireBytes({ huge: 'x'.repeat(2048), bad: 1n }, 64, { strictJson: true })
    ).toThrowError(TypeError);
    expect(estimateJsonWireBytes(new Uint8Array(32), 4096, { strictJson: true })).toBe(32);

    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 100; i += 1) {
      deep = { next: deep };
    }
    const deepBytes = estimateJsonWireBytes(deep, 4096);
    expect(deepBytes).toBeGreaterThan(0);
    expect(deepBytes).toBeLessThanOrEqual(4096);

    // measurePortMessageBytes honors creditBytes, uses payload length for binary, and falls back to estimateJsonWireBytes.
    expect(measurePortMessageBytes({ type: 'credit', bytes: 100 })).toBe(0);
    expect(
      measurePortMessageBytes({ type: 'rpc-notification', method: 'm', creditBytes: 77 })
    ).toBe(77);
    expect(
      measurePortMessageBytes({
        type: 'binary',
        kind: 'doc_local_update',
        payload: new Uint8Array(250),
      })
    ).toBe(250);
    const note = {
      type: 'rpc-notification' as const,
      method: 'desktop-workspace/event',
      params: { ok: true },
    };
    expect(measurePortMessageBytes(note)).toBe(exact(note));
  });
});
