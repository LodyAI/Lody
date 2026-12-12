import { describe, expect, it } from 'vitest';
import {
  CAS_BYPASS_THRESHOLD_BYTES,
  CreditChannel,
  MAX_ACTIVE_REASSEMBLY_STREAMS,
  MAX_REASSEMBLED_MESSAGE_BYTES,
  MAX_WIRE_FRAME_HEADER_BYTES,
  MAX_WIRE_FRAME_PAYLOAD_BYTES,
  OUTBOUND_BYTE_BUDGET_BYTES,
  OUTBOUND_MESSAGE_BUDGET,
  WIRE_FLAG_CAS_REF,
  WIRE_FLAG_COMPRESSED,
  WIRE_FLAG_CONTINUATION,
  WIRE_FLAG_CREDIT_ACK,
  WIRE_FLAG_FIN,
  WIRE_FRAME_HEADER_BYTES,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  WireMessageStreamDecoder,
  WireOutboundScheduler,
  WireProtocolError,
  WireSeqAckWindow,
  createControlWireFrame,
  decodeWireFrame,
  encodeWireFrame,
  encodeWireText,
  extractPipeIpcPath,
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

  it('schedules P0 > P1 > P2 priorities and enforces 16 MiB / 4096 outbound budgets', () => {
    const scheduler = new WireOutboundScheduler();
    expect(scheduler.byteBudgetRemaining).toBe(OUTBOUND_BYTE_BUDGET_BYTES);
    expect(scheduler.messageBudgetRemaining).toBe(OUTBOUND_MESSAGE_BUDGET);

    scheduler.enqueue({
      kind: 'doc_open_snapshot',
      flags: WIRE_FLAG_FIN,
      seqId: 1,
      ackId: 0,
      streamId: 1,
      header: { priority: 'p2' },
      payload: encodeWireText('p2-snapshot'),
    });
    scheduler.enqueue({
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN,
      seqId: 2,
      ackId: 0,
      streamId: 2,
      header: { priority: 'p1' },
      payload: encodeWireText('p1-rpc'),
    });
    scheduler.enqueue(createControlWireFrame('ping', 2));

    const drained = scheduler.drain();
    expect(drained.map((f) => f.kind)).toEqual(['ping', 'rpc_json', 'doc_open_snapshot']);
    expect(scheduler.queuedCount).toBe(0);
    expect(scheduler.bufferedBytes).toBe(0);

    const tinyBudget = new WireOutboundScheduler({ maxBytes: 100, maxMessages: 2 });
    tinyBudget.enqueue({
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN,
      seqId: 1,
      ackId: 0,
      streamId: 1,
      payload: new Uint8Array(40),
    });
    expect(() =>
      tinyBudget.enqueueMany([
        {
          kind: 'rpc_json',
          flags: WIRE_FLAG_FIN,
          seqId: 2,
          ackId: 0,
          streamId: 1,
          payload: new Uint8Array(30),
        },
        {
          kind: 'rpc_json',
          flags: WIRE_FLAG_FIN,
          seqId: 3,
          ackId: 0,
          streamId: 1,
          payload: new Uint8Array(30),
        },
      ])
    ).toThrowError(WireProtocolError);
    expect(tinyBudget.queuedCount).toBe(1);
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

    expect(channel.applyAck({ connectionEpoch: 99, totalConsumedBytes: 600, bytes: 600 })).toEqual([]);
    const drained = channel.applyAck({ connectionEpoch: 1, totalConsumedBytes: 600, bytes: 600 });
    expect(drained.map((d) => d.item.tag)).toEqual(['rpc-2']);
    expect(channel.available + channel.inFlight).toBe(1024);
    expect(channel.applyAck({ connectionEpoch: 1, totalConsumedBytes: 600, bytes: 600 })).toEqual([]);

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
});
