import { describe, expect, it, vi } from 'vitest';
import { Deferred, Effect, ManagedRuntime, Result, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import {
  decodeE2eePresenceBody,
  decodeE2eeRpcErrorBody,
  decodeE2eeRpcRequestBody,
  decodeE2eeRpcResponseBody,
  encodeE2eePresenceBody,
  encodeE2eeRpcErrorBody,
  encodeE2eeRpcRequestBody,
  encodeE2eeRpcResponseBody,
  E2eeWireError,
  E2EE_RPC_MAX_FRAME_BYTES,
  type E2eeRpcResponseBody,
} from '../src/index';
import {
  makeEncryptedRpcListener,
  makeEncryptedStreamsChannel,
  makeEncryptedStreamsEnvelopeDelivery,
  type E2eeStreamReaderEvent,
} from '../src/e2ee-streams';
import { createLoroStreamsJsonStreamClient, type LoroStreamsJsonStreamClient } from '../src/rpc';
import {
  DS_WS_SUBPROTOCOL_V1_1,
  decodeClientFrame,
  encodeServerFrame,
  type DsWebSocketFactory,
  type DsWebSocketLike,
  type WsAppendFrame,
  type WsClientFrame,
} from '@loro-dev/streams-client';
import vector from './fixtures/e2ee-wire-v0.json';
import contentV1 from '../../e2ee-core/test/content-v1-vector.json';
import { Bytes } from '@lody/e2ee-core/protocol';
import { parseContentFrame } from '../../e2ee-core/src/internal/foundation/content-format';
import { verifyContentSignature } from '../../e2ee-core/src/internal/foundation/signature';
import {
  deriveContentKey,
  disposeContentKey,
  openContentAead,
} from '../../e2ee-core/src/internal/crypto/content';
import { e2eeRpcDigest } from '../src/e2ee-client';
import { e2eeRpcResource } from '../src/e2ee-resource';
import {
  E2EE_FEATURE_CHUNK_BYTES,
  encodeFeatureResponsePage,
  decodeFeatureResponsePage,
} from '../src/e2ee-feature-parts';

const fromHex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const utf8 = (value: string) => new TextEncoder().encode(value);
const request = () => ({
  requestId: Uint8Array.from({ length: 16 }, (_, index) => index),
  expiresAt: 0x0102030405,
  method: 'session/dispatch-turn',
  params: utf8('{ "sessionId": "synthetic" }'),
});
const error = () => ({ code: 'permission_denied', detail: utf8('{"reason":"synthetic"}') });
const response = (kind: 'progress' | 'success' | 'error' = 'progress'): E2eeRpcResponseBody => ({
  requestId: request().requestId,
  requestDigest: fromHex(vector.digest),
  kind,
  sequence: kind === 'progress' ? 0 : kind === 'success' ? 0xffffffff : 0x01020304,
  payload:
    kind === 'progress'
      ? utf8('{"accepted":true}')
      : kind === 'success'
        ? utf8('null')
        : fromHex(vector.errorPayload),
});
const presence = () => ({
  incarnation: Uint8Array.from({ length: 16 }, (_, index) => index + 16),
  sequence: 0x01020304,
  issuedAt: 0x0102030405,
  expiresAt: 0x0102030405 + 60_000,
  payload: new Uint8Array([0, 255]),
});
const cases = [
  { name: 'request', raw: vector.request, decode: decodeE2eeRpcRequestBody },
  { name: 'progress', raw: vector.progress, decode: decodeE2eeRpcResponseBody },
  { name: 'success', raw: vector.success, decode: decodeE2eeRpcResponseBody },
  { name: 'error', raw: vector.error, decode: decodeE2eeRpcResponseBody },
  { name: 'presence', raw: vector.presence, decode: decodeE2eePresenceBody },
  { name: 'error payload', raw: vector.errorPayload, decode: decodeE2eeRpcErrorBody },
];
function rejects(action: () => unknown, code?: E2eeWireError['code']) {
  expect(action).toThrow(E2eeWireError);
  if (code) expect(action).toThrow(`Invalid E2EE realtime body: ${code}`);
}
function replace(raw: string, offset: number, replacement: Uint8Array): Uint8Array {
  const bytes = fromHex(raw);
  bytes.set(replacement, offset);
  return bytes;
}

describe('candidate E2EE realtime body profile', () => {
  it('matches independent Python struct vectors without reserializing method bytes', () => {
    expect(hex(encodeE2eeRpcRequestBody(request()))).toBe(vector.request);
    expect(decodeE2eeRpcRequestBody(fromHex(vector.request))).toEqual(request());
    expect(hex(encodeE2eeRpcErrorBody(error()))).toBe(vector.errorPayload);
    expect(decodeE2eeRpcErrorBody(fromHex(vector.errorPayload))).toEqual(error());
    expect(hex(encodeE2eePresenceBody(presence()))).toBe(vector.presence);
    expect(decodeE2eePresenceBody(fromHex(vector.presence))).toEqual(presence());
    for (const kind of ['progress', 'success', 'error'] as const) {
      expect(hex(encodeE2eeRpcResponseBody(response(kind)))).toBe(vector[kind]);
      expect(decodeE2eeRpcResponseBody(fromHex(vector[kind]))).toEqual(response(kind));
    }
  });

  it.each(cases)('rejects every truncation and trailing bytes: $name', ({ raw, decode }) => {
    const bytes = fromHex(raw);
    for (let length = 0; length < bytes.byteLength; length++) {
      rejects(() => decode(bytes.subarray(0, length)));
    }
    rejects(() => decode(new Uint8Array([...bytes, 0])), 'trailing');
  });

  it.each(cases.filter(({ name }) => name !== 'error payload'))(
    'rejects unknown versions: $name',
    ({ raw, decode }) => {
      for (const version of [1, 255])
        rejects(() => decode(replace(raw, 0, new Uint8Array([version]))), 'version');
    }
  );

  it('rejects unknown response kinds and malformed nested errors', () => {
    for (const kind of [3, 255])
      rejects(
        () => decodeE2eeRpcResponseBody(replace(vector.success, 49, new Uint8Array([kind]))),
        'kind'
      );
    rejects(() =>
      encodeE2eeRpcResponseBody({ ...response('error'), payload: utf8('unstructured error') })
    );
    rejects(() => decodeE2eeRpcResponseBody(replace(vector.success, 49, new Uint8Array([2]))));
  });

  it('rejects unsafe u64 values instead of rounding a deadline or presence timestamp', () => {
    const unsafe = new Uint8Array([0, 0x20, 0, 0, 0, 0, 0, 0]);
    rejects(() => decodeE2eeRpcRequestBody(replace(vector.request, 17, unsafe)), 'integer');
    for (const offset of [21, 29])
      rejects(() => decodeE2eePresenceBody(replace(vector.presence, offset, unsafe)), 'integer');
    const input = { ...request(), expiresAt: Number.MAX_SAFE_INTEGER };
    expect(decodeE2eeRpcRequestBody(encodeE2eeRpcRequestBody(input))).toEqual(input);
    for (const expiresAt of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      rejects(() => encodeE2eeRpcRequestBody({ ...input, expiresAt }));
    }
    for (const sequence of [-1, 0.5, 0x100000000])
      rejects(() => encodeE2eeRpcResponseBody({ ...response(), sequence }));
  });

  it('bounds the complete RPC frame before copying or expanding advertised lengths', () => {
    const overhead = 175;
    expect(E2EE_RPC_MAX_FRAME_BYTES).toBe(1024 * 1024);
    const bodyLimit = 1024 * 1024 - overhead;
    const params = new Uint8Array(bodyLimit - 31 - 1);
    const input = { ...request(), method: 'a', params };
    const encoded = encodeE2eeRpcRequestBody(input);
    expect(encoded.byteLength + overhead).toBe(1024 * 1024);
    expect(decodeE2eeRpcRequestBody(encoded).params.byteLength).toBe(params.byteLength);
    rejects(
      () => encodeE2eeRpcRequestBody({ ...input, params: new Uint8Array(params.byteLength + 1) }),
      'size'
    );
    rejects(() => decodeE2eeRpcRequestBody(new Uint8Array([...encoded, 0])), 'size');
    const result: E2eeRpcResponseBody = {
      ...response('success'),
      payload: new Uint8Array(bodyLimit - 58),
    };
    expect(encodeE2eeRpcResponseBody(result).byteLength + overhead).toBe(1024 * 1024);
    rejects(
      () =>
        encodeE2eeRpcResponseBody({
          ...result,
          payload: new Uint8Array(result.payload.byteLength + 1),
        }),
      'size'
    );
    rejects(() => decodeE2eeRpcResponseBody(new Uint8Array(bodyLimit + 1)), 'size');
    const nested = encodeE2eeRpcErrorBody({
      code: 'x',
      detail: new Uint8Array(bodyLimit - 58 - 7),
    });
    expect(
      encodeE2eeRpcResponseBody({ ...response('error'), payload: nested }).byteLength + overhead
    ).toBe(1024 * 1024);
    rejects(
      () => encodeE2eeRpcErrorBody({ code: 'x', detail: new Uint8Array(bodyLimit - 58 - 6) }),
      'size'
    );
    // A 4 GiB length prefix must fail on the remaining view, before any allocation.
    const huge = new Uint8Array([255, 255, 255, 255]);
    rejects(
      () => decodeE2eeRpcRequestBody(replace(vector.request, 27 + request().method.length, huge)),
      'truncated'
    );
    rejects(() => decodeE2eeRpcResponseBody(replace(vector.success, 54, huge)), 'truncated');
    rejects(() => decodeE2eePresenceBody(replace(vector.presence, 37, huge)), 'truncated');
    rejects(
      () => decodeE2eeRpcErrorBody(replace(vector.errorPayload, 2 + error().code.length, huge)),
      'truncated'
    );
  });

  it('bounds presence bodies and the positive TTL without consulting wall time', () => {
    for (const ttl of [1, 60_000]) {
      const body = { ...presence(), expiresAt: presence().issuedAt + ttl };
      expect(decodeE2eePresenceBody(encodeE2eePresenceBody(body))).toEqual(body);
    }
    for (const ttl of [-1, 0, 60_001])
      rejects(() =>
        encodeE2eePresenceBody({ ...presence(), expiresAt: presence().issuedAt + ttl })
      );
    const encoded = encodeE2eePresenceBody(presence());
    const changed = new DataView(encoded.buffer);
    changed.setBigUint64(29, BigInt(presence().issuedAt + 60_001), false);
    rejects(() => decodeE2eePresenceBody(encoded), 'fields');
    const full = { ...presence(), payload: new Uint8Array(64 * 1024 - 41) };
    expect(encodeE2eePresenceBody(full).byteLength).toBe(64 * 1024);
    rejects(
      () =>
        encodeE2eePresenceBody({ ...full, payload: new Uint8Array(full.payload.byteLength + 1) }),
      'size'
    );
    rejects(() => decodeE2eePresenceBody(new Uint8Array(64 * 1024 + 1)), 'size');
  });

  it('validates bounded ASCII and fixed byte identities on both directions', () => {
    for (const method of [
      '',
      'a'.repeat(129),
      'has space',
      'méthod',
      '\ufeffmethod',
      '\0',
      'method\n',
      'method\r',
      'method\u2028',
    ])
      rejects(() => encodeE2eeRpcRequestBody({ ...request(), method }));
    const longest = { ...request(), method: 'a'.repeat(128) };
    expect(decodeE2eeRpcRequestBody(encodeE2eeRpcRequestBody(longest))).toEqual(longest);
    for (const code of ['', 'x'.repeat(65), 'not allowed', 'slash/code', 'é', 'code\n'])
      rejects(() => encodeE2eeRpcErrorBody({ ...error(), code }));
    for (const size of [0, 15, 17]) {
      rejects(() => encodeE2eeRpcRequestBody({ ...request(), requestId: new Uint8Array(size) }));
      rejects(() => encodeE2eeRpcResponseBody({ ...response(), requestId: new Uint8Array(size) }));
      rejects(() => encodeE2eePresenceBody({ ...presence(), incarnation: new Uint8Array(size) }));
    }
    rejects(() => encodeE2eeRpcResponseBody({ ...response(), requestDigest: new Uint8Array(31) }));
    rejects(
      () => decodeE2eeRpcRequestBody(replace(vector.request, 27, new Uint8Array([0xff]))),
      'text'
    );
    rejects(
      () => decodeE2eeRpcRequestBody(replace(vector.request, 25, new Uint8Array([255, 255]))),
      'text'
    );
    rejects(
      () => decodeE2eeRpcErrorBody(replace(vector.errorPayload, 2, new Uint8Array([47]))),
      'fields'
    );
  });

  it.each(cases)(
    'owns decoded bytes even when the input is an offset Node Buffer: $name',
    ({ raw, decode }) => {
      const buffer = Buffer.from(`ffff${raw}eeee`, 'hex');
      const source = buffer.subarray(2, buffer.byteLength - 2);
      const decoded = decode(source);
      const expected = decode(fromHex(raw));
      source.fill(0);
      expect(decoded).toEqual(expected);
      for (const value of Object.values(decoded)) if (value instanceof Uint8Array) value.fill(255);
      expect(hex(source)).toBe('00'.repeat(source.byteLength));
    }
  );

  it('owns encoded bytes and keeps method parameters opaque and exact', () => {
    const input = request();
    const encoded = encodeE2eeRpcRequestBody(input);
    input.requestId.fill(255);
    input.params.fill(0);
    expect(hex(encoded)).toBe(vector.request);
    // Method schema/JSON validation belongs after authentication in the integration.
    const opaque = { ...request(), params: new Uint8Array([255, 0]) };
    expect(decodeE2eeRpcRequestBody(encodeE2eeRpcRequestBody(opaque))).toEqual(opaque);
  });
});

describe('common encrypted machine response pages', () => {
  it('retains exact byte/count metadata within the signed frame budget', () => {
    const result = new Uint8Array(1024 * 1024 + 19).fill(65);
    const count = Math.ceil(result.length / E2EE_FEATURE_CHUNK_BYTES);
    const chunks: Uint8Array[] = [];
    for (let sequence = 0; sequence < count; sequence++) {
      const body = {
        ...response(sequence === count - 1 ? 'success' : 'progress'),
        sequence,
        payload: encodeFeatureResponsePage(result, sequence),
      };
      const wire = encodeE2eeRpcResponseBody(body);
      expect(wire.length + 175).toBeLessThanOrEqual(E2EE_RPC_MAX_FRAME_BYTES);
      const decoded = decodeFeatureResponsePage(decodeE2eeRpcResponseBody(wire));
      expect(decoded.totalPages).toBe(count);
      expect(decoded.totalBytes).toBe(result.length);
      chunks.push(decoded.bytes);
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(result));
  });

  it('refuses inconsistent counts, byte lengths, sequence and terminal position', () => {
    const payload = new Uint8Array(E2EE_FEATURE_CHUNK_BYTES + 3).fill(97);
    const first = { ...response(), sequence: 0, payload: encodeFeatureResponsePage(payload, 0) };
    const last = {
      ...response('success'),
      sequence: 1,
      payload: encodeFeatureResponsePage(payload, 1),
    };
    for (const [body, offset, value] of [
      [first, 0, 0],
      [first, 0, 3],
      [first, 4, 0],
      [first, 4, 16 * 1024 * 1024 + 1],
      [last, 4, payload.length + 1],
    ] as const) {
      const changed = body.payload.slice();
      new DataView(changed.buffer).setUint32(offset, value);
      expect(() => decodeFeatureResponsePage({ ...body, payload: changed })).toThrow();
    }
    for (const changed of [
      { ...first, sequence: 1 },
      { ...first, kind: 'success' as const },
      { ...last, kind: 'progress' as const },
      { ...last, payload: last.payload.subarray(0, -1) },
      { ...last, payload: Uint8Array.from([...last.payload, 0]) },
      { ...first, payload: utf8('{"old":"unframed result"}') },
    ])
      expect(() => decodeFeatureResponsePage(changed)).toThrow();
  });
});

describe('encrypted streams 503 backoff and WAN timeout', () => {
  it('backs off exponentially on 503 without blind ensureJsonStream, re-ensures on 404, and resets on frame', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(1);
    const runtime = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await runtime.context();
      let ensureCalls = 0;
      let readCalls = 0;
      const readJsonLive: LoroStreamsJsonStreamClient['readJsonLive'] = async (
        _stream,
        _state,
        onBatch,
        options
      ) => {
        readCalls++;
        if (readCalls <= 2) {
          throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
        }
        if (readCalls === 3) {
          throw Object.assign(new Error('stream_not_found'), { status: 404 });
        }
        if (readCalls === 4) {
          onBatch({ messages: [], nextOffset: '1', upToDate: true });
          throw Object.assign(new Error('503 after frame'), { status: 503 });
        }
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      };
      const client = {
        ensureJsonStream: async () => {
          ensureCalls++;
        },
        readJsonLive,
        appendJson: async () => {},
      } as unknown as LoroStreamsJsonStreamClient;

      const scope = await runtime.runPromise(Scope.make());
      try {
        await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedRpcListener({
              workspaceId: 'ws-1',
              machineId: 'machine-1',
              client,
              receive: () => Effect.void,
            })
          )
        );
        await runtime.runPromise(TestClock.adjust(0));
        expect(ensureCalls).toBe(1);
        expect(readCalls).toBe(1);

        await runtime.runPromise(TestClock.adjust(999));
        expect(readCalls).toBe(1);
        await runtime.runPromise(TestClock.adjust(1));
        expect(readCalls).toBe(2);
        expect(ensureCalls).toBe(1);

        await runtime.runPromise(TestClock.adjust(1999));
        expect(readCalls).toBe(2);
        await runtime.runPromise(TestClock.adjust(1));
        expect(readCalls).toBe(3);
        expect(ensureCalls).toBe(1);

        await runtime.runPromise(TestClock.adjust(4000));
        expect(ensureCalls).toBe(2);
        expect(readCalls).toBe(4);

        await runtime.runPromise(TestClock.adjust(1000));
        expect(ensureCalls).toBe(2);
        expect(readCalls).toBe(5);
      } finally {
        await runtime.runPromise(Scope.close(scope, Effect.void as never));
      }
    } finally {
      randomSpy.mockRestore();
      await runtime.dispose();
    }
  });

  it('defaults send timeout to 2500ms so WAN responses after 800ms still succeed', async () => {
    const runtime = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await runtime.context();
      let deliverBatch:
        | ((batch: { messages: unknown[]; nextOffset: string; upToDate: boolean }) => void)
        | undefined;
      const readJsonLive: LoroStreamsJsonStreamClient['readJsonLive'] = async (
        _stream,
        _state,
        onBatch,
        options
      ) => {
        deliverBatch = onBatch;
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      };
      const client = {
        ensureJsonStream: async () => {},
        readJsonLive,
        appendJson: async () => {},
      } as unknown as LoroStreamsJsonStreamClient;

      const scope = await runtime.runPromise(Scope.make());
      try {
        const channel = await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedStreamsChannel<{ tag: string }, string>({
              workspaceId: 'ws-1',
              requesterDevice: 'aa'.repeat(32),
              requesterDeviceId: '45'.repeat(32),
              client,
              acceptResponse: async (_prepared, _input, frame) => `ok:${frame.slice(0, 4)}`,
            })
          )
        );
        await runtime.runPromise(TestClock.adjust(0));
        const requestId = 'ab'.repeat(16);
        const frameHex = 'cd'.repeat(150);
        const sendPromise = runtime.runPromise(
          channel.send(
            {
              requestId,
              requesterDevice: 'aa'.repeat(32),
              requesterDeviceId: '45'.repeat(32),
              targetMachineId: 'machine-1',
              frameHex,
            } as never,
            { tag: 'wan' }
          )
        );
        await runtime.runPromise(TestClock.adjust(1500));
        deliverBatch?.({
          messages: [{ id: requestId, frame: frameHex }],
          nextOffset: '1',
          upToDate: true,
        });
        await runtime.runPromise(TestClock.adjust(0));
        expect(await sendPromise).toBe('ok:cdcd');
      } finally {
        await runtime.runPromise(Scope.close(scope, Effect.void as never));
      }
    } finally {
      await runtime.dispose();
    }
  });
});

describe('content frame v1 RPC vector (formats-v1 §12)', () => {
  const fromHex = (value: string) =>
    Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  const rpc = contentV1.rpc;
  const requestFrame = fromHex(rpc.request.frame);
  const scope = (purpose: 'rpc-request' | 'rpc-response') => ({
    genesis: contentV1.params.genesis,
    epoch: contentV1.params.orgEpoch,
    docEpoch: 0,
    resource: rpc.resource,
    purpose,
  });

  it('decodes the independent request and every response kind bound to the request digest', () => {
    expect(e2eeRpcResource(rpc.machineIdUtf8)).toBe(rpc.resource);
    const request = decodeE2eeRpcRequestBody(fromHex(rpc.request.plaintext));
    expect(toHex(request.requestId)).toBe(rpc.request.requestId);
    expect(request.expiresAt).toBe(rpc.request.expiresAt);
    expect(request.method).toBe(rpc.request.method);
    expect(new TextDecoder().decode(request.params)).toBe(rpc.request.paramsUtf8);
    expect(toHex(e2eeRpcDigest(requestFrame))).toBe(rpc.request.requestDigest);
    for (const row of Object.values(rpc.responses)) {
      const response = decodeE2eeRpcResponseBody(fromHex(row.plaintext));
      expect(toHex(response.requestId)).toBe(rpc.request.requestId);
      expect(toHex(response.requestDigest)).toBe(rpc.request.requestDigest);
      expect(['progress', 'success', 'error'].indexOf(response.kind)).toBe(row.kind);
      expect(response.sequence).toBe(row.sequence);
      if (response.kind !== 'error') expect(toHex(response.payload)).toBe(row.payloadHex);
    }
  });

  it('opens the signed digest-mismatch response but never binds it to the request', async () => {
    const row = contentV1.invalidCases.find(
      (item) => item.name === 'rpc-response-request-digest-mismatch'
    )!;
    const frame = fromHex(row.frame!);
    const responseScope = scope('rpc-response');
    const machine = {
      deviceId: contentV1.params.machineDeviceId,
      signingPublicKey: fromHex(contentV1.params.machineSigningPublicKey),
    };
    const metadata = await Effect.runPromise(verifyContentSignature(frame, responseScope, machine));
    const key = Result.getOrThrow(
      deriveContentKey(
        Result.getOrThrow(Bytes.epochKey(fromHex(contentV1.params.epochKey))),
        responseScope
      )
    );
    try {
      const parsed = Result.getOrThrow(parseContentFrame(frame, 'rpc-response'));
      const plaintext = Result.getOrThrow(
        openContentAead(
          key,
          { ...responseScope, docEpoch: 0, signerDeviceId: metadata.signerDeviceId },
          parsed.nonce,
          parsed.ciphertext
        )
      );
      const response = decodeE2eeRpcResponseBody(plaintext);
      expect(toHex(response.requestId)).toBe(rpc.request.requestId);
      expect(toHex(response.requestDigest)).not.toBe(toHex(e2eeRpcDigest(requestFrame)));
    } finally {
      disposeContentKey(key);
    }
  });
});

describe('encrypted streams WebSocket autoCreate and delivery', () => {
  it('skips upfront ensureJsonStream and passes autoCreate when webSocketEnabled is true, falling back on 404', async () => {
    const runtime = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await runtime.context();
      let ensureCalls = 0;
      const readCalls: Array<{ stream: string; autoCreate?: unknown }> = [];
      let attempt = 0;
      const client = {
        webSocketEnabled: true,
        ensureJsonStream: async () => {
          ensureCalls++;
        },
        readJsonLive: async (
          stream: string,
          _state: unknown,
          _onBatch: unknown,
          options?: { signal?: AbortSignal; autoCreate?: unknown }
        ) => {
          readCalls.push({ stream, autoCreate: options?.autoCreate });
          attempt++;
          if (attempt === 1) {
            throw Object.assign(new Error('stream_not_found'), { status: 404 });
          }
          await new Promise<void>((resolve) => {
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
        appendJson: async () => {},
      } as unknown as LoroStreamsJsonStreamClient;

      const scope = await runtime.runPromise(Scope.make());
      try {
        await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedRpcListener({
              workspaceId: 'ws-1',
              machineId: 'machine-1',
              client,
              receive: () => Effect.void,
            })
          )
        );
        await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedStreamsChannel<{ tag: string }, string>({
              workspaceId: 'ws-1',
              requesterDevice: 'aa'.repeat(32),
              requesterDeviceId: 'bb'.repeat(32),
              client,
              acceptResponse: async () => 'ok',
            })
          )
        );
        await runtime.runPromise(TestClock.adjust(0));
        expect(ensureCalls).toBe(0);
        expect(readCalls).toEqual([
          {
            stream: 'ws-1:e2ee-rpc:req:bWFjaGluZS0x',
            autoCreate: { contentType: 'application/json', ttlSeconds: 86400 },
          },
          {
            stream: `ws-1:e2ee-rpc:res:${'bb'.repeat(32)}`,
            autoCreate: { contentType: 'application/json', ttlSeconds: 86400 },
          },
        ]);

        await runtime.runPromise(TestClock.adjust(1000));
        expect(ensureCalls).toBe(1);
        expect(readCalls.length).toBeGreaterThanOrEqual(3);
      } finally {
        await runtime.runPromise(Scope.close(scope, Effect.void as never));
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('skips upfront ensureJsonStream in envelope delivery when webSocketEnabled is true and recovers on 404', async () => {
    const ops: string[] = [];
    let fail404Next = true;
    const wsDelivery = makeEncryptedStreamsEnvelopeDelivery({
      webSocketEnabled: true,
      ensureJsonStream: async (stream) => {
        ops.push(`ensure:${stream}`);
      },
      appendJson: async (stream) => {
        ops.push(`append:${stream}`);
        if (fail404Next) {
          fail404Next = false;
          throw Object.assign(new Error('stream_not_found'), { status: 404 });
        }
        return '1';
      },
      readJsonLive: async () => {},
    });

    const envelope = { id: 'ab'.repeat(16), frame: 'cd'.repeat(150) };
    await Effect.runPromise(wsDelivery.ensure('ws-1:e2ee-rpc:res:dev'));
    expect(ops).toEqual([]);

    let admitCalls = 0;
    await Effect.runPromise(
      wsDelivery.deliver('ws-1:e2ee-rpc:res:dev', envelope, () => {
        admitCalls += 1;
      })
    );
    expect(admitCalls).toBe(2);
    expect(ops).toEqual([
      'append:ws-1:e2ee-rpc:res:dev',
      'ensure:ws-1:e2ee-rpc:res:dev',
      'append:ws-1:e2ee-rpc:res:dev',
    ]);

    ops.length = 0;
    const sseDelivery = makeEncryptedStreamsEnvelopeDelivery({
      webSocketEnabled: false,
      ensureJsonStream: async (stream) => {
        ops.push(`ensure:${stream}`);
      },
      appendJson: async (stream) => {
        ops.push(`append:${stream}`);
        return '1';
      },
      readJsonLive: async () => {},
    });
    await Effect.runPromise(sseDelivery.deliver('ws-1:e2ee-rpc:res:dev', envelope));
    expect(ops).toEqual(['ensure:ws-1:e2ee-rpc:res:dev', 'append:ws-1:e2ee-rpc:res:dev']);
  });

  it('runs a full encrypted channel + listener round-trip over loro-ds-v1.1 WebSocket with autoCreate and WS APPEND', async () => {
    const streams = new Map<string, Uint8Array[]>();
    const subscribers = new Map<
      string,
      Set<{
        socket: DsWebSocketLike;
        alias: number;
      }>
    >();
    const joinedFrames: Array<Extract<WsClientFrame, { type: 'join' }>> = [];
    const appendFrames: WsAppendFrame[] = [];
    const httpStreamRequests: Array<{ method: string; url: string }> = [];

    const webSocketFactory: DsWebSocketFactory = () => {
      const aliasStreams = new Map<number, string>();
      const socket: DsWebSocketLike = {
        protocol: DS_WS_SUBPROTOCOL_V1_1,
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data) {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
          const frame = decodeClientFrame(bytes, true);
          if (frame.type === 'auth') {
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'auth_ok',
                    reqId: frame.reqId,
                    expiresAtUnixSec: BigInt(Math.floor(Date.now() / 1000) + 3600),
                  },
                  true
                ),
              });
            });
            return;
          }
          if (frame.type === 'join') {
            joinedFrames.push(frame);
            if (!streams.has(frame.stream) && frame.createIfNotFound) {
              streams.set(frame.stream, []);
            }
            const rows = streams.get(frame.stream) ?? [];
            aliasStreams.set(frame.alias, frame.stream);
            const subs = subscribers.get(frame.stream) ?? new Set();
            subs.add({ socket, alias: frame.alias });
            subscribers.set(frame.stream, subs);
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'join_ok',
                    alias: frame.alias,
                    startOffset: 0n,
                    streamClosed: false,
                    contentType: frame.contentType ?? 'application/json',
                  },
                  true
                ),
              });
              for (let idx = 0; idx < rows.length; idx += 1) {
                socket.onmessage?.({
                  data: encodeServerFrame(
                    {
                      type: 'data',
                      alias: frame.alias,
                      nextOffset: BigInt(idx + 1),
                      upToDate: false,
                      streamClosed: false,
                      checkpoint: false,
                      messages: [rows[idx]!],
                    },
                    true
                  ),
                });
              }
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'ctrl',
                    alias: frame.alias,
                    nextOffset: BigInt(rows.length),
                    upToDate: true,
                    streamClosed: false,
                  },
                  true
                ),
              });
            });
            return;
          }
          if (frame.type === 'append') {
            appendFrames.push(frame);
            const targetStream = frame.stream ?? '';
            const rows = streams.get(targetStream);
            if (!rows) {
              queueMicrotask(() => {
                socket.onmessage?.({
                  data: encodeServerFrame(
                    {
                      type: 'error',
                      targetKind: 'request',
                      targetId: frame.reqId,
                      httpStatus: 404,
                      streamErrorCode: 0,
                      meta: [],
                      message: 'stream_not_found',
                    },
                    true
                  ),
                });
              });
              return;
            }
            rows.push(frame.payload);
            const nextOffset = BigInt(rows.length);
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  {
                    type: 'ack',
                    reqId: frame.reqId,
                    nextOffset,
                    created: false,
                    duplicate: false,
                  },
                  true
                ),
              });
              for (const sub of subscribers.get(targetStream) ?? []) {
                sub.socket.onmessage?.({
                  data: encodeServerFrame(
                    {
                      type: 'data',
                      alias: sub.alias,
                      nextOffset,
                      upToDate: false,
                      streamClosed: false,
                      checkpoint: false,
                      messages: [frame.payload],
                    },
                    true
                  ),
                });
                sub.socket.onmessage?.({
                  data: encodeServerFrame(
                    {
                      type: 'ctrl',
                      alias: sub.alias,
                      nextOffset,
                      upToDate: true,
                      streamClosed: false,
                    },
                    true
                  ),
                });
              }
            });
            return;
          }
          if (frame.type === 'leave') {
            const streamName = aliasStreams.get(frame.alias);
            aliasStreams.delete(frame.alias);
            if (streamName) {
              for (const sub of subscribers.get(streamName) ?? []) {
                if (sub.socket === socket && sub.alias === frame.alias) {
                  subscribers.get(streamName)?.delete(sub);
                }
              }
            }
            queueMicrotask(() => {
              socket.onmessage?.({
                data: encodeServerFrame(
                  { type: 'left', alias: frame.alias, serverInitiated: false },
                  true
                ),
              });
            });
          }
        },
        close() {},
      };
      queueMicrotask(() => socket.onopen?.({}));
      return socket;
    };

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      httpStreamRequests.push({ method: init?.method ?? 'GET', url });
      return new Response(null, { status: 500 });
    });

    const requesterDevice = 'aa'.repeat(32);
    const requesterDeviceId = 'bb'.repeat(32);
    const requesterClient = createLoroStreamsJsonStreamClient({
      bucketId: 'ec-bucket',
      baseUrl: 'https://streams.example.com',
      getToken: async () => 'rpc-only-token',
      fetchImpl,
      webSocket: {
        enabled: true,
        url: 'https://streams.example.com',
        authPoolKey: `ws-pool:e2ee-rpc:${requesterDevice}`,
        probe: false,
        webSocketFactory,
      },
    });
    const listenerClient = createLoroStreamsJsonStreamClient({
      bucketId: 'ec-bucket',
      baseUrl: 'https://streams.example.com',
      getToken: async () => 'rpc-only-token',
      fetchImpl,
      webSocket: {
        enabled: true,
        url: 'https://streams.example.com',
        authPoolKey: 'ws-pool:machine-1',
        probe: false,
        webSocketFactory,
      },
    });

    const scope = await Effect.runPromise(Scope.make());
    try {
      const delivery = makeEncryptedStreamsEnvelopeDelivery(listenerClient);
      await Effect.runPromise(
        Scope.provide(scope)(
          makeEncryptedRpcListener({
            workspaceId: 'ws-1',
            machineId: 'machine-1',
            client: listenerClient,
            receive: (envelope) =>
              delivery.deliver(`ws-1:e2ee-rpc:res:${requesterDeviceId}`, {
                id: envelope.id,
                frame: envelope.frame,
              }),
          })
        )
      );
      const channel = await Effect.runPromise(
        Scope.provide(scope)(
          makeEncryptedStreamsChannel<{ tag: string }, string>({
            workspaceId: 'ws-1',
            requesterDevice,
            requesterDeviceId,
            client: requesterClient,
            acceptResponse: async (_prepared, _input, frame) => `ws-ok:${frame.slice(0, 6)}`,
          })
        )
      );

      await vi.waitFor(() => expect(joinedFrames).toHaveLength(2));
      expect(joinedFrames.map((frame) => frame.stream).sort()).toEqual([
        'ec-bucket/ws-1:e2ee-rpc:req:bWFjaGluZS0x',
        `ec-bucket/ws-1:e2ee-rpc:res:${requesterDeviceId}`,
      ]);
      for (const frame of joinedFrames) {
        expect(frame.createIfNotFound).toBe(true);
        expect(frame.contentType).toBe('application/json');
        expect(frame.ttlSeconds).toBe(86400n);
      }

      const requestId = 'ef'.repeat(16);
      const frameHex = 'ab'.repeat(150);
      const reply = await Effect.runPromise(
        channel.send(
          {
            requestId,
            requesterDevice,
            requesterDeviceId,
            targetMachineId: 'machine-1',
            frameHex,
          } as never,
          { tag: 'roundtrip' },
          5_000
        )
      );

      expect(reply).toBe('ws-ok:ababab');
      expect(httpStreamRequests).toEqual([]);
      expect(appendFrames.map((frame) => frame.stream)).toEqual([
        'ec-bucket/ws-1:e2ee-rpc:req:bWFjaGluZS0x',
        `ec-bucket/ws-1:e2ee-rpc:res:${requesterDeviceId}`,
      ]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  it('resets saved offset and cursor after 404 stream expiry and 410 offset eviction so encrypted readers resume intake', async () => {
    const runtime = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await runtime.context();
      const requesterDevice = 'aa'.repeat(32);
      const requesterDeviceId = 'bb'.repeat(32);
      const requestId = '12'.repeat(16);
      const frameHex = 'cd'.repeat(150);

      const reqReadStates: Array<{ nextOffset?: string; cursor?: string }> = [];
      const resReadStates: Array<{ nextOffset?: string; cursor?: string }> = [];
      const ensuredStreams: string[] = [];
      const receivedByListener: string[] = [];
      const receivedSignal = await runtime.runPromise(Deferred.make<string>());
      let reqAttempt = 0;
      let resAttempt = 0;

      const client = {
        webSocketEnabled: true,
        ensureJsonStream: async (stream: string) => {
          ensuredStreams.push(stream);
        },
        appendJson: async () => '1',
        readJsonLive: async (
          stream: string,
          state: { nextOffset?: string; cursor?: string },
          onBatch: (batch: { messages: unknown[]; nextOffset?: string; upToDate: boolean }) => void,
          options?: { signal?: AbortSignal }
        ) => {
          if (stream.includes(':req:')) {
            reqReadStates.push({ nextOffset: state.nextOffset, cursor: state.cursor });
            reqAttempt += 1;
            if (reqAttempt === 1) {
              state.nextOffset = '42';
              state.cursor = 'cursor-42';
              throw Object.assign(new Error('stream_not_found'), { status: 404 });
            }
            if (reqAttempt === 2) {
              onBatch({
                messages: [{ id: requestId, frame: frameHex }],
                nextOffset: '1',
                upToDate: true,
              });
            }
          } else {
            resReadStates.push({ nextOffset: state.nextOffset, cursor: state.cursor });
            resAttempt += 1;
            if (resAttempt === 1) {
              state.nextOffset = '99';
              state.cursor = 'cursor-99';
              throw Object.assign(new Error('offset_gone'), { status: 410 });
            }
            if (resAttempt === 2) {
              onBatch({
                messages: [{ id: requestId, frame: frameHex }],
                nextOffset: '1',
                upToDate: true,
              });
            }
          }
          await new Promise<void>((resolve) => {
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      } as unknown as LoroStreamsJsonStreamClient;

      const scope = await runtime.runPromise(Scope.make());
      try {
        await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedRpcListener({
              workspaceId: 'ws-1',
              machineId: 'machine-1',
              client,
              receive: (envelope) =>
                Effect.gen(function* () {
                  receivedByListener.push(envelope.id);
                  yield* Deferred.succeed(receivedSignal, envelope.id);
                }),
            })
          )
        );
        const channel = await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedStreamsChannel<{ tag: string }, string>({
              workspaceId: 'ws-1',
              requesterDevice,
              requesterDeviceId,
              client,
              acceptResponse: async (_prepared, _input, frame) => `recovered:${frame.slice(0, 4)}`,
            })
          )
        );

        const pendingSend = runtime.runPromise(
          channel.send(
            {
              requestId,
              requesterDevice,
              requesterDeviceId,
              targetMachineId: 'machine-1',
              frameHex,
            } as never,
            { tag: 'after-410' },
            5_000
          )
        );

        await runtime.runPromise(TestClock.adjust(0));
        expect(reqReadStates).toEqual([{ nextOffset: '-1', cursor: undefined }]);
        expect(resReadStates).toEqual([{ nextOffset: '-1', cursor: undefined }]);

        // Advance past the first reconnect backoff so both readers recover.
        await runtime.runPromise(TestClock.adjust(1_000));
        expect(await runtime.runPromise(Deferred.await(receivedSignal))).toBe(requestId);
        expect(ensuredStreams).toEqual(['ws-1:e2ee-rpc:req:bWFjaGluZS0x']);
        expect(reqReadStates).toEqual([
          { nextOffset: '-1', cursor: undefined },
          { nextOffset: '-1', cursor: undefined },
        ]);
        expect(resReadStates).toEqual([
          { nextOffset: '-1', cursor: undefined },
          { nextOffset: '-1', cursor: undefined },
        ]);
        expect(receivedByListener).toEqual([requestId]);
        expect(await pendingSend).toBe('recovered:cdcd');
      } finally {
        await runtime.runPromise(Scope.close(scope, Effect.void as never));
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('re-ensures expired request stream on 404 and re-checks admit before retrying encrypted channel send', async () => {
    const requesterDevice = 'aa'.repeat(32);
    const requesterDeviceId = 'bb'.repeat(32);
    const requestId = '34'.repeat(16);
    const frameHex = 'ef'.repeat(150);
    const ops: string[] = [];
    let fail404Once = true;
    let deliverReply: ((batch: { messages: unknown[]; upToDate: boolean }) => void) | undefined;

    const client = {
      webSocketEnabled: true,
      ensureJsonStream: async (stream: string, retentionSeconds?: number) => {
        ops.push(`ensure:${stream}:${retentionSeconds}`);
      },
      appendJson: async (stream: string, value: { id: string; frame: string }) => {
        ops.push(`append:${stream}`);
        if (fail404Once) {
          fail404Once = false;
          throw Object.assign(new Error('stream_not_found'), { status: 404 });
        }
        deliverReply?.({ messages: [value], upToDate: true });
        return '1';
      },
      readJsonLive: async (
        _stream: string,
        _state: unknown,
        onBatch: (batch: { messages: unknown[]; upToDate: boolean }) => void,
        options?: { signal?: AbortSignal }
      ) => {
        deliverReply = onBatch;
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    } as unknown as LoroStreamsJsonStreamClient;

    const scope = await Effect.runPromise(Scope.make());
    try {
      let admitCalls = 0;
      const channel = await Effect.runPromise(
        Scope.provide(scope)(
          makeEncryptedStreamsChannel<{ tag: string }, string>({
            workspaceId: 'ws-1',
            requesterDevice,
            requesterDeviceId,
            client,
            admit: async () => {
              admitCalls += 1;
            },
            acceptResponse: async (_prepared, _input, frame) => `ok:${frame.slice(0, 4)}`,
          })
        )
      );

      await vi.waitFor(() => expect(deliverReply).toBeDefined());
      const reply = await Effect.runPromise(
        channel.send(
          {
            requestId,
            requesterDevice,
            requesterDeviceId,
            targetMachineId: 'machine-1',
            frameHex,
          } as never,
          { tag: 'retry-404' },
          5_000
        )
      );

      expect(reply).toBe('ok:efef');
      expect(admitCalls).toBe(2);
      expect(ops).toEqual([
        'append:ws-1:e2ee-rpc:req:bWFjaGluZS0x',
        'ensure:ws-1:e2ee-rpc:req:bWFjaGluZS0x:86400',
        'append:ws-1:e2ee-rpc:req:bWFjaGluZS0x',
      ]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  it('omits autoCreate on positive offset and emits content-free diagnostics when recovering a recreated stream', async () => {
    const runtime = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await runtime.context();
      const requesterDevice = 'aa'.repeat(32);
      const requesterDeviceId = 'bb'.repeat(32);
      const requestId = '56'.repeat(16);
      const frameHex = 'ab'.repeat(150);

      const reqEvents: E2eeStreamReaderEvent[] = [];
      const resEvents: E2eeStreamReaderEvent[] = [];
      const reqAutoCreate: boolean[] = [];
      const resAutoCreate: boolean[] = [];
      const reqOffsets: Array<string | undefined> = [];
      const resOffsets: Array<string | undefined> = [];
      const receivedByListener: string[] = [];
      const receivedSignal = await runtime.runPromise(Deferred.make<string>());
      let reqAttempt = 0;
      let resAttempt = 0;

      const client = {
        webSocketEnabled: true,
        ensureJsonStream: async () => {},
        appendJson: async () => '00000000000000000060',
        readJsonLive: async (
          stream: string,
          state: { nextOffset?: string; cursor?: string },
          onBatch: (batch: { messages: unknown[]; nextOffset?: string; upToDate: boolean }) => void,
          options?: { signal?: AbortSignal; autoCreate?: unknown }
        ) => {
          if (stream.includes(':req:')) {
            reqOffsets.push(state.nextOffset);
            reqAutoCreate.push(options?.autoCreate !== undefined);
            reqAttempt += 1;
            if (reqAttempt === 1) {
              // Advance to a positive offset, then simulate sender recreating stream and a clean reconnect.
              state.nextOffset = '00000000000000000500';
              return;
            }
            if (reqAttempt === 2) {
              // On positive offset autoCreate must be omitted; recreated stream triggers 410 from HEAD probe.
              throw Object.assign(new Error('offset_gone'), { status: 410 });
            }
            if (reqAttempt === 3) {
              onBatch({
                messages: [{ id: requestId, frame: frameHex }],
                nextOffset: '00000000000000000060',
                upToDate: true,
              });
            }
          } else {
            resOffsets.push(state.nextOffset);
            resAutoCreate.push(options?.autoCreate !== undefined);
            resAttempt += 1;
            if (resAttempt === 1) {
              state.nextOffset = '00000000000000000500';
              return;
            }
            if (resAttempt === 2) {
              throw Object.assign(new Error('offset_gone'), { status: 410 });
            }
            if (resAttempt === 3) {
              onBatch({
                messages: [{ id: requestId, frame: frameHex }],
                nextOffset: '00000000000000000060',
                upToDate: true,
              });
            }
          }
          await new Promise<void>((resolve) => {
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      } as unknown as LoroStreamsJsonStreamClient;

      const scope = await runtime.runPromise(Scope.make());
      try {
        await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedRpcListener({
              workspaceId: 'ws-1',
              machineId: 'machine-1',
              client,
              onStreamEvent: (event) => reqEvents.push(event),
              receive: (envelope) =>
                Effect.gen(function* () {
                  receivedByListener.push(envelope.id);
                  yield* Deferred.succeed(receivedSignal, envelope.id);
                }),
            })
          )
        );
        const channel = await runtime.runPromise(
          Scope.provide(scope)(
            makeEncryptedStreamsChannel<{ tag: string }, string>({
              workspaceId: 'ws-1',
              requesterDevice,
              requesterDeviceId,
              client,
              onStreamEvent: (event) => resEvents.push(event),
              acceptResponse: async (_prepared, _input, frame) => `recovered:${frame.slice(0, 4)}`,
            })
          )
        );

        const pendingSend = runtime.runPromise(
          channel.send(
            {
              requestId,
              requesterDevice,
              requesterDeviceId,
              targetMachineId: 'machine-1',
              frameHex,
            } as never,
            { tag: 'after-recreate' },
            5_000
          )
        );

        await runtime.runPromise(TestClock.adjust(0));
        // Attempt 2 runs on the positive offset (no autoCreate) and throws 410.
        await runtime.runPromise(TestClock.adjust(1_000));
        expect(await runtime.runPromise(Deferred.await(receivedSignal))).toBe(requestId);
        expect(await pendingSend).toBe('recovered:abab');

        expect(reqOffsets).toEqual(['-1', '00000000000000000500', '-1']);
        expect(reqAutoCreate).toEqual([true, false, true]);
        expect(resOffsets).toEqual(['-1', '00000000000000000500', '-1']);
        expect(resAutoCreate).toEqual([true, false, true]);
        expect(receivedByListener).toEqual([requestId]);

        expect(reqEvents).toMatchObject([
          {
            kind: 'read-recovery',
            stream: 'ws-1:e2ee-rpc:req:bWFjaGluZS0x',
            recovery: 'reset_offset',
            previousOffset: '00000000000000000500',
            status: 410,
          },
          {
            kind: 'recovered',
            stream: 'ws-1:e2ee-rpc:req:bWFjaGluZS0x',
            failures: 1,
          },
        ]);
        expect(resEvents).toMatchObject([
          {
            kind: 'read-recovery',
            stream: `ws-1:e2ee-rpc:res:${requesterDeviceId}`,
            recovery: 'reset_offset',
            previousOffset: '00000000000000000500',
            status: 410,
          },
          {
            kind: 'recovered',
            stream: `ws-1:e2ee-rpc:res:${requesterDeviceId}`,
            failures: 1,
          },
        ]);
        // Diagnostics must never include encrypted frame material.
        expect(JSON.stringify([...reqEvents, ...resEvents])).not.toContain(frameHex);
      } finally {
        await runtime.runPromise(Scope.close(scope, Effect.void as never));
      }
    } finally {
      await runtime.dispose();
    }
  });
});
