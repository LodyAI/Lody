import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPLICIT_MAX_BATCH_PLAINTEXT_BYTES,
  makeDurableStream,
  streamsAuthLegacy,
} from '@loro-dev/streams-crdt/effect';
import {
  LORO_SESSION_HISTORY_STREAM_SEGMENT,
  createLoroStreamUrl,
  getLoroSessionHistoryStreamId,
  isLoroSessionHistoryStreamId,
  isValidLoroStreamsSpaceId,
  parseLoroSessionHistoryStreamId,
} from '../src/loro-streams-routing';
import {
  ROOST_STREAM_CONTENT_OVERHEAD_BYTES,
  ROOST_STREAM_CONTENT_PURPOSE,
  ROOST_STREAM_CONTENT_PURPOSE_CODE,
  ROOST_STREAM_LSCE_AAD_DOMAIN,
  ROOST_STREAM_LSCE_PROVIDER_HEADER_BYTE,
  ROOST_STREAM_LSCE_UPDATE_BATCH_KIND,
  ROOST_STREAM_LSCE_UPDATE_BATCH_OVERHEAD_BYTES,
  ROOST_STREAM_LSCE_VERSION,
  ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
  ROOST_STREAM_MAX_CONTENT_BYTES,
  ROOST_STREAM_MAX_SEAL_OVERHEAD_BYTES,
  RoostStreamFormatError,
  decodeRoostStreamItems,
  encodeRoostStreamItems,
  isRoostStreamLsceUpdateBatchEnvelope,
  measureRoostStreamItemsBytes,
  roostStreamLsceUpdateBatchAad,
  roostStreamLsceUpdateBatchPrefix,
} from '../src/roost-stream-format';
import contentV1 from '../../e2ee-core/test/content-v1-vector.json';
import type { SessionId, WorkspaceId } from '../src/ids';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));

describe('Roost session history stream routing', () => {
  it('builds and parses canonical {workspaceId}:sh:{sessionId} stream IDs', () => {
    const workspaceId = 'ws-roost-01' as WorkspaceId;
    const sessionId = 'sess-01' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    expect(LORO_SESSION_HISTORY_STREAM_SEGMENT).toBe('sh');
    expect(streamId).toBe('ws-roost-01:sh:sess-01');
    expect(isLoroSessionHistoryStreamId(streamId)).toBe(true);
    expect(parseLoroSessionHistoryStreamId(streamId)).toEqual({ workspaceId, sessionId });
    expect(
      createLoroStreamUrl({
        bucketId: 'lody',
        streamId,
        baseUrl: 'https://streams.invalid',
      })
    ).toBe('https://streams.invalid/ds/lody/ws-roost-01%3Ash%3Asess-01');
  });

  it('enforces UserSpace space_id and 512-byte stream ID limits', () => {
    expect(isValidLoroStreamsSpaceId('ws_1-A')).toBe(true);
    expect(isValidLoroStreamsSpaceId('_leading')).toBe(false);
    expect(isValidLoroStreamsSpaceId('a'.repeat(128))).toBe(true);
    expect(isValidLoroStreamsSpaceId('a'.repeat(129))).toBe(false);

    for (const badWorkspace of ['', '_ws', 'ws:1', 'ws/1', 'ws 1', 'ws..1', 'a'.repeat(129)]) {
      expect(() =>
        getLoroSessionHistoryStreamId(badWorkspace as WorkspaceId, 'sess-1' as SessionId)
      ).toThrow();
    }
    for (const badSession of ['', 's:1', 's/1', 's 1', 's..1', 's\0', '会话']) {
      expect(() =>
        getLoroSessionHistoryStreamId('ws-1' as WorkspaceId, badSession as SessionId)
      ).toThrow();
    }
    const maxSessionLen = 512 - 'ws-1:sh:'.length;
    expect(
      isLoroSessionHistoryStreamId(
        getLoroSessionHistoryStreamId('ws-1' as WorkspaceId, 'x'.repeat(maxSessionLen) as SessionId)
      )
    ).toBe(true);
    expect(() =>
      getLoroSessionHistoryStreamId(
        'ws-1' as WorkspaceId,
        'x'.repeat(maxSessionLen + 1) as SessionId
      )
    ).toThrow();
    for (const invalid of [
      '',
      'ws-1:s:sess-1',
      'ws-1:sh:',
      ':sh:sess-1',
      '_ws:sh:sess-1',
      'ws-1:sh:a:b',
      `ws-1:sh:${'x'.repeat(maxSessionLen + 1)}`,
    ]) {
      expect(parseLoroSessionHistoryStreamId(invalid)).toBeNull();
      expect(isLoroSessionHistoryStreamId(invalid)).toBe(false);
    }
  });
});

describe('Roost stream wire format contract', () => {
  it('aligns protocol constants and LSCE v2 header/AAD bytes with streams-crdt and e2ee-core', () => {
    expect(ROOST_STREAM_CONTENT_PURPOSE).toBe('roost-update');
    expect(ROOST_STREAM_CONTENT_PURPOSE_CODE).toBe(10);
    expect(ROOST_STREAM_LSCE_VERSION).toBe(2);
    expect(ROOST_STREAM_LSCE_UPDATE_BATCH_KIND).toBe(1);
    expect(ROOST_STREAM_LSCE_PROVIDER_HEADER_BYTE).toBe(3);
    expect(ROOST_STREAM_MAX_CONTENT_BYTES).toBe(DEFAULT_EXPLICIT_MAX_BATCH_PLAINTEXT_BYTES);
    expect(ROOST_STREAM_CONTENT_OVERHEAD_BYTES).toBe(175);
    expect(ROOST_STREAM_LSCE_UPDATE_BATCH_OVERHEAD_BYTES).toBe(190);
    expect(ROOST_STREAM_MAX_SEAL_OVERHEAD_BYTES).toBe(4096);
    expect(ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES).toBe(16 * 1024 * 1024 - 4096);
    expect(
      ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES + ROOST_STREAM_LSCE_UPDATE_BATCH_OVERHEAD_BYTES
    ).toBeLessThanOrEqual(ROOST_STREAM_MAX_CONTENT_BYTES);

    const prefix = roostStreamLsceUpdateBatchPrefix();
    expect(hex(prefix)).toBe('4c53434502010001000003');
    prefix.fill(0);
    expect(hex(roostStreamLsceUpdateBatchPrefix())).toBe('4c53434502010001000003');

    const aad = roostStreamLsceUpdateBatchAad();
    expect(aad.byteLength).toBe(51);
    expect(new TextDecoder().decode(aad.subarray(0, 40))).toBe(ROOST_STREAM_LSCE_AAD_DOMAIN);
    expect(hex(aad.subarray(40))).toBe('4c53434502010001000003');
    aad.fill(0);
    expect(roostStreamLsceUpdateBatchAad().byteLength).toBe(51);

    expect(
      isRoostStreamLsceUpdateBatchEnvelope(
        new Uint8Array([...roostStreamLsceUpdateBatchPrefix(), 0])
      )
    ).toBe(true);
    expect(isRoostStreamLsceUpdateBatchEnvelope(roostStreamLsceUpdateBatchPrefix())).toBe(false);
    const snapshotPrefix = roostStreamLsceUpdateBatchPrefix();
    snapshotPrefix[5] = 2;
    snapshotPrefix[10] = 4;
    expect(isRoostStreamLsceUpdateBatchEnvelope(new Uint8Array([...snapshotPrefix, 0]))).toBe(
      false
    );
  });

  it('round-trips encodeItems framing with offset views and matches streams-crdt explicit-ack wire bytes', async () => {
    const raw = new Uint8Array([99, 99, 1, 2, 3, 4, 5, 88]);
    const itemA = raw.subarray(2, 5);
    const itemB = raw.subarray(5, 7);
    expect(measureRoostStreamItemsBytes([])).toBe(0);
    expect(measureRoostStreamItemsBytes([itemA, itemB])).toBe(4 + 3 + 4 + 2);

    const encoded = encodeRoostStreamItems([itemA, itemB]);
    expect(hex(encoded)).toBe('00000003010203000000020405');

    // Verify decode handles non-zero byteOffset views and returns owned copies.
    const padded = new Uint8Array(encoded.byteLength + 4);
    padded.set(encoded, 2);
    const decoded = decodeRoostStreamItems(padded.subarray(2, 2 + encoded.byteLength));
    expect(decoded).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
    padded.fill(0);
    expect(decoded).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);

    const backingBuffer = Buffer.alloc(encoded.byteLength + 6, 0xaa);
    backingBuffer.set(encoded, 3);
    const offsetBuffer = backingBuffer.subarray(3, 3 + encoded.byteLength);
    const decodedFromBuffer = decodeRoostStreamItems(offsetBuffer);
    backingBuffer.fill(0);
    expect(decodedFromBuffer).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
    for (const item of decodedFromBuffer) {
      expect(Buffer.isBuffer(item)).toBe(false);
      expect(item.buffer).not.toBe(backingBuffer.buffer);
    }

    // Verify byte-for-byte parity with real @loro-dev/streams-crdt/effect makeDurableStream.
    const posted: Uint8Array[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        return new Response(null, {
          status: 201,
          headers: { 'Stream-Next-Offset': '0'.padStart(20, '0') },
        });
      }
      if (method === 'POST') {
        const body =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new Uint8Array(await new Response(init?.body).arrayBuffer());
        posted.push(body);
        return new Response(null, {
          status: 204,
          headers: {
            'Stream-Next-Offset': String(body.byteLength).padStart(20, '0'),
            'Stream-Prev-Offset': '0'.padStart(20, '0'),
          },
        });
      }
      return new Response(new Uint8Array(), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': '0'.padStart(20, '0'),
          'Stream-Up-To-Date': 'true',
        },
      });
    };

    const items = [
      new TextEncoder().encode('roost-frame-1'),
      new TextEncoder().encode('roost-frame-2-longer'),
    ];
    let sent = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stream = yield* makeDurableStream({
            mode: 'explicit',
            streamUrl: 'https://streams.invalid/ds/lody/ws-roost-01%3Ash%3Asess-01',
            fetch: mockFetch,
            maxBatchPlaintextBytes: ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
            adapter: {
              pullPendingBatch: () =>
                Effect.sync(() => {
                  if (sent) return null;
                  sent = true;
                  return { items, receipt: 1 };
                }),
              ackPendingBatch: () => Effect.void,
              applyRemoteBatch: () => Effect.void,
            },
          });
          const sub = yield* stream.join;
          const syncResult = yield* sub.sync;
          expect(syncResult.kind).toBe('confirmed');
        })
      ).pipe(Effect.provide(streamsAuthLegacy(undefined)))
    );
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual(encodeRoostStreamItems(items));
    expect(decodeRoostStreamItems(posted[0]!)).toEqual(items);
  });

  it('rejects empty, oversized, truncated, and malformed batches with typed error codes', () => {
    const expectCode = (fn: () => unknown, code: RoostStreamFormatError['code']) => {
      try {
        fn();
        expect.unreachable(`expected RoostStreamFormatError(${code})`);
      } catch (error) {
        expect(error).toBeInstanceOf(RoostStreamFormatError);
        expect((error as RoostStreamFormatError).code).toBe(code);
      }
    };

    expectCode(() => encodeRoostStreamItems([]), 'empty-batch');
    expectCode(() => encodeRoostStreamItems([new Uint8Array()]), 'empty-item');
    expectCode(() => encodeRoostStreamItems([null as unknown as Uint8Array]), 'invalid-item');
    expectCode(() => encodeRoostStreamItems([new Uint8Array([1, 2])], 5), 'batch-too-large');
    expectCode(
      () => encodeRoostStreamItems([new Uint8Array([1])], ROOST_STREAM_MAX_CONTENT_BYTES + 1),
      'invalid-limit'
    );
    expectCode(() => encodeRoostStreamItems([new Uint8Array([1])], 0), 'invalid-limit');
    expectCode(() => decodeRoostStreamItems(new Uint8Array()), 'empty-batch');
    expectCode(() => decodeRoostStreamItems(null as unknown as Uint8Array), 'invalid-payload');
    expectCode(() => decodeRoostStreamItems(new Uint8Array([0, 0, 1])), 'truncated-frame');
    expectCode(() => decodeRoostStreamItems(fromHex('00000000')), 'empty-item');
    expectCode(() => decodeRoostStreamItems(fromHex('00000005010203')), 'truncated-frame');
    expectCode(() => decodeRoostStreamItems(fromHex('ffffffff0102')), 'truncated-frame');
    expectCode(() => decodeRoostStreamItems(fromHex('00000003010203'), 6), 'batch-too-large');
    expectCode(
      () => decodeRoostStreamItems(fromHex('0000000101'), ROOST_STREAM_MAX_CONTENT_BYTES + 1),
      'invalid-limit'
    );
    expectCode(() => measureRoostStreamItemsBytes([new Uint8Array()]), 'empty-item');
  });

  it('matches the independent content v1 Roost vector framing (formats-v1 §11, roost-streams-format)', () => {
    const roost = contentV1.roost;
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    const items = roost.items.map((item) => Buffer.from(item, 'hex'));
    expect(roost.purposeCode).toBe(ROOST_STREAM_CONTENT_PURPOSE_CODE);
    expect(hex(encodeRoostStreamItems(items))).toBe(roost.clearBatch);
    expect(hex(roostStreamLsceUpdateBatchPrefix())).toBe(roost.lscePrefix);
    expect(hex(roostStreamLsceUpdateBatchAad())).toBe(roost.additionalData);
    expect(roost.lsceEnvelope.length / 2).toBe(
      11 + ROOST_STREAM_CONTENT_OVERHEAD_BYTES + roost.plaintext.length / 2
    );
    expect(roost.lsceEnvelope).toBe(roost.lscePrefix + roost.frame);
    expect(hex(encodeRoostStreamItems([Buffer.from(roost.lsceEnvelope, 'hex')]))).toBe(
      roost.lsceFramedMessage
    );
  });
});
