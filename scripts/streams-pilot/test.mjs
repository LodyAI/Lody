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
const grant = (routeCandidates, gatewayBaseUrl = direct) => ({
  gatewayBaseUrl,
  routeCandidates,
  expiresAtMs: Date.UTC(2027, 0, 1) + 10 * 60_000,
});
test('only a managed grant listing tokyo routes; other hosts and paths always bypass', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 1));
  const selector = routes.streamsRoutes;
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  for (const text of [
    direct + '.evil.example/ds/lody/test',
    direct + '/other',
    direct + '/ds/another/test',
    url.replace('://', '://foo@'),
  ]) {
    assert.equal(routes.pilotFetch(fetch, new URL(text)), fetch);
  }
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  for (const offer of [
    grant(undefined),
    grant([]),
    grant(['tokyo'], 'https://streams.example.test'),
    { ...grant(['tokyo']), expiresAtMs: Date.UTC(2026, 11, 31) },
  ]) {
    await routes.configureLodyStreamsRoutes(offer);
    await selector.refresh();
    await client.rawFetch(url, { method: 'GET' });
  }
  assert.deepEqual(calls, [url, url, url, url]);
  selector.reset();
});
test('a tokyo grant routes physical I/O, never replays an ambiguous write, and renewal can withdraw it', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 1));
  const calls = [];
  const send = async (target, init) => {
    calls.push([String(target), init]);
    if (init.method === 'POST') throw Error('lost');
    return new Response('ok');
  };
  const selector = routes.streamsRoutes;
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const client = new StreamsClient({ url, fetch: send });
  await routes.configureLodyStreamsRoutes(grant(['tokyo']));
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
  assert.equal(client.streamUrl.href, url);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls[0][0], url.replace(direct, tokyo));
  assert.equal(calls[0][1].redirect, 'error');
  let opened;
  let closed = false;
  const ws = routes.pilotSocket(socketUrl, (address) => {
    opened = address;
    return Object.assign(new EventTarget(), {
      close() {
        closed = true;
      },
    });
  });
  ws(socketUrl, { protocols: ['loro-ds-v1'] });
  assert.equal(opened, 'wss://tokyo-streams.lody.ai/ds/ws');
  await assert.rejects(client.rawFetch(url, { method: 'POST', body: 'one' }), /lost/);
  assert.equal(calls.length, 2);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls[2][0], url);

  // A renewed grant without tokyo withdraws the offer and closes proxied sockets.
  await routes.configureLodyStreamsRoutes(grant(['tokyo']));
  await selector.refresh();
  await routes.configureLodyStreamsRoutes(grant(undefined));
  assert.equal(closed, true);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1)[0], url);
  selector.reset();
});
