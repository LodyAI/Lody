import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeBrowserWireValue,
  encodeBrowserWireValue,
} from '../src/wire-codec.ts';
import {
  decodeWireValue,
  encodeWireValue,
  parseClientFrame,
  serializeServerFrame,
} from '../../cli/src/web/ipc-wire.ts';

test('browser and server binary wire codecs round-trip ArrayBuffer and Uint8Array payloads', () => {
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
  const browserPayload = {
    workspaceId: 'lw_test',
    source: { bytes: bytes.buffer },
    nested: [new Uint8Array([9, 8, 7])],
  };

  const wireJson = JSON.stringify({
    type: 'invoke',
    id: 'web-1',
    channel: 'localProjects.prepareLocalImage',
    args: [encodeBrowserWireValue(browserPayload)],
  });

  const parsed = parseClientFrame(wireJson);
  assert.ok(parsed && parsed.type === 'invoke');
  assert.equal(parsed.id, 'web-1');
  assert.equal(parsed.channel, 'localProjects.prepareLocalImage');

  const decodedArg = parsed.args[0];
  assert.equal(decodedArg.workspaceId, 'lw_test');
  assert.ok(decodedArg.source.bytes instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(decodedArg.source.bytes), bytes);
  assert.ok(decodedArg.nested[0] instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(decodedArg.nested[0]), new Uint8Array([9, 8, 7]));

  // Server -> Browser round-trip
  const serverJson = serializeServerFrame({
    type: 'invoke-result',
    id: 'web-1',
    ok: true,
    result: { ok: true, raw: encodeWireValue(bytes) },
  });
  const serverFrame = JSON.parse(serverJson);
  const browserDecoded = decodeBrowserWireValue(serverFrame.result);
  assert.equal(browserDecoded.ok, true);
  assert.ok(browserDecoded.raw instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(browserDecoded.raw), bytes);
});

test('parseClientFrame rejects malformed invoke and send frames', () => {
  assert.equal(parseClientFrame('not-json'), null);
  assert.equal(parseClientFrame(JSON.stringify({ type: 'unknown' })), null);
  assert.equal(
    parseClientFrame(JSON.stringify({ type: 'invoke', id: '', channel: 'cli.getState', args: [] })),
    null
  );
  assert.equal(
    parseClientFrame(
      JSON.stringify({ type: 'invoke', id: '1', channel: 'cli.getState', args: 'bad' })
    ),
    null
  );
  assert.equal(parseClientFrame(JSON.stringify({ type: 'send', channel: '' })), null);

  const validSend = parseClientFrame(
    JSON.stringify({ type: 'send', channel: 'loro.subscribe', payload: null })
  );
  assert.deepEqual(validSend, { type: 'send', channel: 'loro.subscribe', payload: null });

  // Verify decodeWireValue preserves primitives and drops nothing unexpectedly
  assert.deepEqual(decodeWireValue({ a: 1, b: 'ok', c: [true, null] }), {
    a: 1,
    b: 'ok',
    c: [true, null],
  });
});
