import assert from 'node:assert/strict';
import test from 'node:test';

const sdk = new URL(
  '../../packages/shared/node_modules/@loro-dev/streams-client/dist/index.js',
  import.meta.url
);
const routes = await import(new URL('lody-pilot.js', sdk));
const { StreamsClient } = await import(sdk);
const direct = routes.managedGatewayFor('https://write-a.streams-api-x.loro.dev');
const socketUrl = direct.replace('https:', 'wss:') + '/ds/ws';
const url = direct + '/ds/lody/test:meta';
const tokyo = 'https://tokyo-streams.lody.ai';
test('no opt-in, unrelated host, credentials and non-Streams paths bypass pilot', () => {
  delete process.env.LODY_STREAMS_PILOT;
  assert.equal(routes.pilotFetch(fetch, new URL(url)), fetch);
  process.env.LODY_STREAMS_PILOT = '1';
  for (const text of [
    direct + '.evil.example/ds/lody/test',
    direct + '/other',
    direct + '/ds/another/test',
    url.replace('://', '://foo@'),
  ]) {
    assert.equal(routes.pilotFetch(fetch, new URL(text)), fetch);
  }
});
test('SDK routes only physical I/O, preserves ACK hooks and does not replay an ambiguous write', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 1));
  process.env.LODY_STREAMS_PILOT = '1';
  const calls = [];
  const send = async (target, init) => {
    calls.push([String(target), init]);
    if (init.method === 'POST') throw Error('lost');
    return new Response('ok');
  };
  const selector = routes.streamsRoutes;
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const client = new StreamsClient({ url, fetch: send });
  const capability = await (
    await import(sdk)
  ).probeDsWebSocket(url, {
    fetch: async (input, init) => {
      assert.equal(String(input), tokyo + '/ds/ws');
      assert.equal(init.credentials, 'omit');
      return new Response(null, {
        status: 426,
        headers: { 'Sec-WebSocket-Protocol': 'loro-ds-v1' },
      });
    },
  });
  assert.equal(capability.supported, true);
  await selector.refresh();
  assert.equal(client.streamUrl.href, url);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls[0][0], url.replace(direct, tokyo));
  assert.equal(calls[0][1].redirect, 'error');
  let opened;
  const ws = routes.pilotSocket(socketUrl, (address) => {
    opened = address;
    return Object.assign(new EventTarget(), { close() {} });
  });
  const socket = ws(socketUrl, { protocols: ['loro-ds-v1'] });
  assert.equal(opened, 'wss://tokyo-streams.lody.ai/ds/ws');
  assert.equal(typeof socket.lodyWriteObserver(), 'function');
  await assert.rejects(client.rawFetch(url, { method: 'POST', body: 'one' }), /lost/);
  assert.equal(calls.length, 2);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls[2][0], url);
  selector.reset();
});
