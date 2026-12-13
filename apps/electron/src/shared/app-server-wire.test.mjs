import assert from 'node:assert/strict'
import test from 'node:test'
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
  createControlWireFrame,
  decodeWireFrame,
  encodeWireFrame,
  encodeWireText,
  parsePortClientMessage,
  splitIntoWireChunks,
  tryDecodeWireFramePrefix
} from './app-server-wire.ts'

void test('encodes and decodes exact 18-byte big-endian wire header layout', () => {
  const payload = encodeWireText('{"jsonrpc":"2.0","id":1,"method":"ping"}')
  const encoded = encodeWireFrame({
    kind: 'rpc_json',
    flags: WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK,
    seqId: 0x01020304,
    ackId: 0x05060708,
    streamId: 0x090a,
    header: { correlationId: 'corr-1', priority: 'p1' },
    payload
  })

  assert.equal(encoded[0], 1)
  assert.equal(encoded[1], WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK)
  assert.deepEqual([...encoded.subarray(2, 6)], [0x01, 0x02, 0x03, 0x04])
  assert.deepEqual([...encoded.subarray(6, 10)], [0x05, 0x06, 0x07, 0x08])
  assert.deepEqual([...encoded.subarray(10, 12)], [0x09, 0x0a])

  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  const headerLen = view.getUint16(12, false)
  const payloadLen = view.getUint32(14, false)
  assert.equal(payloadLen, payload.byteLength)
  assert.equal(encoded.byteLength, WIRE_FRAME_HEADER_BYTES + headerLen + payloadLen)

  const decoded = decodeWireFrame(encoded)
  assert.equal(decoded.kind, 'rpc_json')
  assert.equal(decoded.flags, WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK)
  assert.equal(decoded.seqId, 0x01020304)
  assert.equal(decoded.ackId, 0x05060708)
  assert.equal(decoded.streamId, 0x090a)
  assert.deepEqual(decoded.header, { correlationId: 'corr-1', priority: 'p1' })
  assert.deepEqual(decoded.payload, payload)
})

void test('splits > 64 KiB payload into chunks and reassembles across arbitrary UDS/TCP byte splits', () => {
  const largePayload = new Uint8Array(MAX_WIRE_FRAME_PAYLOAD_BYTES * 2 + 1234)
  for (let i = 0; i < largePayload.byteLength; i += 1) {
    largePayload[i] = (i * 31) & 0xff
  }

  let seq = 10
  const chunks = splitIntoWireChunks({
    kind: 'doc_open_snapshot',
    streamId: 7,
    ackId: 4,
    header: { correlationId: 'doc-open-7', streamKey: 'today-doc', workspaceId: 'ws-1' },
    payload: largePayload,
    nextSeq: () => seq++
  })

  assert.equal(chunks.length, 3)
  assert.equal(chunks[0].flags & WIRE_FLAG_FIN, 0)
  assert.equal(chunks[0].flags & WIRE_FLAG_CONTINUATION, 0)
  assert.ok(chunks[0].header)
  assert.equal(chunks[1].flags & WIRE_FLAG_CONTINUATION, WIRE_FLAG_CONTINUATION)
  assert.equal(chunks[1].flags & WIRE_FLAG_FIN, 0)
  assert.equal(chunks[1].header, undefined)
  assert.equal(
    chunks[2].flags & (WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN),
    WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN
  )

  const pingBytes = encodeWireFrame(createControlWireFrame('ping', 99))
  const encodedChunks = chunks.map((chunk) => encodeWireFrame(chunk))
  const combined = new Uint8Array(
    encodedChunks[0].byteLength +
      pingBytes.byteLength +
      encodedChunks[1].byteLength +
      encodedChunks[2].byteLength
  )
  let offset = 0
  for (const part of [encodedChunks[0], pingBytes, encodedChunks[1], encodedChunks[2]]) {
    combined.set(part, offset)
    offset += part.byteLength
  }

  const decoder = new WireFrameStreamDecoder()
  const reassembler = new WireFrameReassembler()
  const outputs = []
  for (let pos = 0; pos < combined.byteLength; pos += 17) {
    const slice = combined.subarray(pos, Math.min(pos + 17, combined.byteLength))
    for (const frame of decoder.pushChunk(slice)) {
      const msg = reassembler.push(frame)
      if (msg) outputs.push(msg)
    }
  }

  assert.equal(decoder.bufferedBytes, 0)
  assert.equal(reassembler.activeStreamCount, 0)
  assert.equal(reassembler.bufferedBytes, 0)
  assert.equal(outputs.length, 2)
  assert.equal(outputs[0].kind, 'ping')
  assert.equal(outputs[1].kind, 'doc_open_snapshot')
  assert.deepEqual(outputs[1].header, {
    correlationId: 'doc-open-7',
    streamKey: 'today-doc',
    workspaceId: 'ws-1'
  })
  assert.deepEqual(outputs[1].payload, largePayload)
})

void test('fail-closed on unknown flags, oversized header > 16 KiB, oversized payload > 64 KiB, and > 16 MiB reassembly', () => {
  assert.throws(
    () =>
      encodeWireFrame({
        kind: 'rpc_json',
        flags: WIRE_FLAG_FIN | 0x40,
        seqId: 1,
        ackId: 0,
        streamId: 0,
        payload: new Uint8Array(0)
      }),
    /unknown wire frame flags/
  )

  const rawBadFlag = encodeWireFrame(createControlWireFrame('ping', 0))
  rawBadFlag[1] = WIRE_FLAG_FIN | 0x80
  assert.throws(() => tryDecodeWireFramePrefix(rawBadFlag), /unknown wire frame flags/)

  const oversizedHeaderBytes = new Uint8Array(WIRE_FRAME_HEADER_BYTES)
  const hdrView = new DataView(oversizedHeaderBytes.buffer)
  hdrView.setUint8(0, 1)
  hdrView.setUint8(1, WIRE_FLAG_FIN)
  hdrView.setUint16(12, MAX_WIRE_FRAME_HEADER_BYTES + 1, false)
  assert.throws(() => tryDecodeWireFramePrefix(oversizedHeaderBytes), /exceeds limit/)

  const oversizedPayloadHdr = new Uint8Array(WIRE_FRAME_HEADER_BYTES)
  const payView = new DataView(oversizedPayloadHdr.buffer)
  payView.setUint8(0, 3)
  payView.setUint8(1, WIRE_FLAG_FIN)
  payView.setUint32(14, MAX_WIRE_FRAME_PAYLOAD_BYTES + 1, false)
  assert.throws(() => tryDecodeWireFramePrefix(oversizedPayloadHdr), /64 KiB limit/)

  assert.throws(
    () =>
      encodeWireFrame({
        kind: 'doc_local_update',
        flags: WIRE_FLAG_FIN,
        seqId: 1,
        ackId: 0,
        streamId: 1,
        payload: new Uint8Array(MAX_WIRE_FRAME_PAYLOAD_BYTES + 1)
      }),
    /64 KiB ceiling/
  )

  assert.throws(
    () =>
      splitIntoWireChunks({
        kind: 'doc_open_snapshot',
        streamId: 1,
        ackId: 0,
        payload: new Uint8Array(MAX_REASSEMBLED_MESSAGE_BYTES + 1),
        nextSeq: () => 1
      }),
    /exceeds max message size/
  )

  const reassembler = new WireFrameReassembler()
  const maxChunk = new Uint8Array(MAX_WIRE_FRAME_PAYLOAD_BYTES)
  const chunkCount = MAX_REASSEMBLED_MESSAGE_BYTES / MAX_WIRE_FRAME_PAYLOAD_BYTES
  assert.equal(
    reassembler.push({
      kind: 'doc_open_snapshot',
      flags: 0,
      seqId: 1,
      ackId: 0,
      streamId: 1,
      payload: maxChunk
    }),
    null
  )
  for (let i = 1; i < chunkCount; i += 1) {
    assert.equal(
      reassembler.push({
        kind: 'doc_open_snapshot',
        flags: WIRE_FLAG_CONTINUATION,
        seqId: i + 1,
        ackId: 0,
        streamId: 1,
        payload: maxChunk
      }),
      null
    )
  }
  assert.throws(
    () =>
      reassembler.push({
        kind: 'doc_open_snapshot',
        flags: WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN,
        seqId: chunkCount + 1,
        ackId: 0,
        streamId: 1,
        payload: new Uint8Array(1)
      }),
    /16 MiB cap/
  )
})

void test('enforces MAX_ACTIVE_REASSEMBLY_STREAMS (256) and CAS_REF roundtrip invariants', () => {
  const reassembler = new WireFrameReassembler()
  for (let streamId = 1; streamId <= MAX_ACTIVE_REASSEMBLY_STREAMS; streamId += 1) {
    assert.equal(
      reassembler.push({
        kind: 'doc_remote_update',
        flags: 0,
        seqId: streamId,
        ackId: 0,
        streamId,
        payload: new Uint8Array([1])
      }),
      null
    )
  }
  assert.throws(
    () =>
      reassembler.push({
        kind: 'doc_remote_update',
        flags: 0,
        seqId: 999,
        ackId: 0,
        streamId: MAX_ACTIVE_REASSEMBLY_STREAMS + 1,
        payload: new Uint8Array([1])
      }),
    /maximum concurrent reassembly streams/
  )

  const casRef = {
    path: '/var/tmp/lody-cas/ab/cd/blob.bin',
    sha256: 'a'.repeat(64),
    byteLength: CAS_BYPASS_THRESHOLD_BYTES * 2
  }
  const casEncoded = encodeWireFrame({
    kind: 'encrypted_attachment_chunk',
    flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF | WIRE_FLAG_COMPRESSED,
    seqId: 55,
    ackId: 12,
    streamId: 3,
    header: {
      correlationId: 'att-55',
      workspaceId: 'ws-9',
      casRef,
      compression: 'zstd'
    },
    payload: new Uint8Array(0)
  })
  const casDecoded = decodeWireFrame(casEncoded)
  assert.deepEqual(casDecoded.header?.casRef, casRef)
  assert.equal(casDecoded.payload.byteLength, 0)

  assert.throws(
    () =>
      encodeWireFrame({
        kind: 'encrypted_attachment_chunk',
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seqId: 56,
        ackId: 0,
        streamId: 3,
        header: { casRef },
        payload: new Uint8Array([1, 2, 3])
      }),
    /empty inline payload/
  )
})

void test('parsePortClientMessage validates untrusted Renderer frames fail-closed', () => {
  assert.equal(parsePortClientMessage(null), null)
  assert.equal(parsePortClientMessage({ type: 'rpc-request', id: '', method: 'x' }), null)
  assert.equal(parsePortClientMessage({ type: 'credit', bytes: -10 }), null)
  assert.equal(
    parsePortClientMessage({
      type: 'binary',
      kind: 'doc_open_snapshot',
      payload: new Uint8Array([1])
    }),
    null
  )
  const valid = parsePortClientMessage({
    type: 'binary',
    kind: 'doc_local_update',
    header: { streamKey: 'doc-1' },
    payload: new Uint8Array([9, 8, 7])
  })
  assert.ok(valid && valid.type === 'binary')
  assert.deepEqual(valid.payload, new Uint8Array([9, 8, 7]))
})

void test('CreditChannel maintains 1 MiB conservation across arbitrary charges, ACKs, and overflow', () => {
  const ch = new CreditChannel({
    windowBytes: 1024 * 1024,
    replenishThreshold: 256 * 1024,
    maxQueueBytes: 2 * 1024 * 1024,
    maxQueueMessages: 4
  })
  assert.equal(ch.available + ch.inFlight, 1024 * 1024)

  const big = ch.trySendOrEnqueue({ id: 'b1' }, 900_000, 'b1')
  assert.equal(big.status, 'sent')
  assert.equal(ch.available + ch.inFlight, 1024 * 1024)

  const queued = ch.trySendOrEnqueue({ id: 'b2' }, 200_000, 'b2')
  assert.equal(queued.status, 'queued')
  assert.equal(ch.available + ch.inFlight, 1024 * 1024)

  assert.equal(
    ch.applyAck({ connectionEpoch: 0, totalConsumedBytes: 900_000, bytes: 900_000 }).length,
    1
  )
  assert.equal(
    ch.applyAck({ connectionEpoch: 0, totalConsumedBytes: 900_000, bytes: 900_000 }).length,
    0
  )
  assert.equal(ch.available + ch.inFlight, 1024 * 1024)
})
