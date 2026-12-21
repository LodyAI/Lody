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
// The default holder for single-grant tests; a later grant from it replaces the earlier one.
const holder = {};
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
    await routes.configureLodyStreamsRoutes(offer, holder);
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
  await routes.configureLodyStreamsRoutes(grant(['tokyo']), holder);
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
  await routes.configureLodyStreamsRoutes(grant(['tokyo']), holder);
  await selector.refresh();
  await routes.configureLodyStreamsRoutes(grant(undefined), holder);
  assert.equal(closed, true);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1)[0], url);
  selector.reset();
});
test('routes only through what every live grant offers, across accounts sharing the process', async (t) => {
  // After the earlier tests' grants expired: an expired grant no longer constrains.
  const now = Date.UTC(2027, 0, 2);
  t.mock.method(Date, 'now', () => now);
  const gcp = 'https://streams-api.loro.dev';
  const selector = routes.streamsRoutes;
  selector.measure = async (base) => (base === tokyo ? 40 : base === gcp ? 20 : 400);
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  const send = async () => {
    await selector.refresh();
    await client.rawFetch(url, { method: 'GET' });
    return calls.at(-1);
  };
  const a = {};
  const b = {};
  const live = (candidates) => ({ ...grant(candidates), expiresAtMs: now + 3_600_000 });
  // Account A is not offered any route; account B is. A's requests must not leave the gateway.
  await routes.configureLodyStreamsRoutes(live(undefined), a);
  await routes.configureLodyStreamsRoutes(live(['tokyo']), b);
  assert.equal(await send(), url);
  // B renewing its grant does not override A.
  await routes.configureLodyStreamsRoutes(live(['tokyo', 'gcp']), b);
  assert.equal(await send(), url);
  // Once A's provider closes, B's offer applies.
  routes.releaseLodyStreamsRoutes(a);
  assert.equal(await send(), url.replace(direct, gcp));
  // Both offered: only the routes they share race.
  await routes.configureLodyStreamsRoutes(live(['tokyo']), a);
  assert.equal(await send(), url.replace(direct, tokyo));
  // A grant for another gateway offers nothing, so it also keeps the process direct.
  const other = {};
  await routes.configureLodyStreamsRoutes(
    { ...live(['tokyo']), gatewayBaseUrl: 'https://streams.example.test' },
    other
  );
  assert.equal(await send(), url);
  routes.releaseLodyStreamsRoutes(other);
  routes.releaseLodyStreamsRoutes(a);
  routes.releaseLodyStreamsRoutes(b);
  assert.equal(await send(), url);
  assert.throws(() => routes.configureLodyStreamsRoutes(live(['tokyo'])), TypeError);
  selector.reset();
});
test('a holder that expires without closing stops constraining at the next request', async (t) => {
  let now = Date.UTC(2027, 0, 3);
  t.mock.method(Date, 'now', () => now);
  const selector = routes.streamsRoutes;
  selector.reset();
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  const a = {};
  const b = {};
  // A is never closed; its grant lasts eight minutes. B's lasts an hour.
  await routes.configureLodyStreamsRoutes({ ...grant(undefined), expiresAtMs: now + 480_000 }, a);
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), expiresAtMs: now + 3_600_000 }, b);
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);
  now += 481_000;
  // The first request after A expires re-applies B alone and starts its race.
  await client.rawFetch(url, { method: 'GET' });
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));
  routes.releaseLodyStreamsRoutes(b);
  selector.reset();
});
test('another holder expiring keeps a socket on a route the remaining grants still allow', async (t) => {
  let now = Date.UTC(2027, 0, 4);
  t.mock.method(Date, 'now', () => now);
  class Socket extends EventTarget {
    constructor(address) {
      super();
      this.url = address;
    }
    close() {
      this.closed = true;
    }
  }
  const factory = (address) => new Socket(address);
  const selector = routes.streamsRoutes;
  selector.reset();
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  const a = {};
  const b = {};
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), expiresAtMs: now + 480_000 }, a);
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), expiresAtMs: now + 959_000 }, b);
  await selector.refresh();
  const socket = routes.pilotSocket(socketUrl, factory)(socketUrl, { protocols: ['loro-ds-v1'] });
  assert.equal(
    socket.url,
    socketUrl.replace(direct.replace('https:', 'wss:'), 'wss://tokyo-streams.lody.ai')
  );
  // A expires without closing; the next request re-applies B alone, which still allows Tokyo.
  now += 481_000;
  await client.rawFetch(url, { method: 'GET' });
  assert.ok(!socket.closed);
  assert.equal(calls.at(-1), url.replace(direct, tokyo));
  routes.releaseLodyStreamsRoutes(b);
  assert.ok(socket.closed);
  selector.reset();
});
test('a live grant without a gateway offers nothing and keeps the process direct', async (t) => {
  const now = Date.UTC(2027, 0, 4);
  t.mock.method(Date, 'now', () => now);
  const selector = routes.streamsRoutes;
  selector.reset();
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  const a = {};
  const b = {};
  await routes.configureLodyStreamsRoutes({ expiresAtMs: now + 480_000 }, a);
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), expiresAtMs: now + 480_000 }, b);
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);
  routes.releaseLodyStreamsRoutes(a);
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));
  routes.releaseLodyStreamsRoutes(b);
  selector.reset();
});
test('the capability probe and the first socket share one 900 ms startup budget', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2027, 1, 1) });
  const selector = routes.streamsRoutes;
  selector.reset();
  // Tokyo never answers: the race cannot settle before the budget runs out.
  selector.measure = (base) => (base === tokyo ? new Promise(() => {}) : Promise.resolve(30));
  // Not awaited: the race itself never settles.
  void routes.configureLodyStreamsRoutes(
    { ...grant(['tokyo']), expiresAtMs: Date.UTC(2027, 1, 1) + 600_000 },
    holder
  );
  let probed = false;
  const probe = routes
    .pilotProbe(async () => new Response(null, { status: 426 }), direct + '/ds/ws')
    .then(() => (probed = true));
  t.mock.timers.tick(450);
  let socketReady = false;
  const startup = Promise.resolve(routes.pilotStartup(socketUrl)).then(() => (socketReady = true));
  t.mock.timers.tick(450);
  await probe;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probed, true);
  assert.equal(socketReady, true);
  await startup;
  selector.reset();
});
test('a grant listing gcp races the GCP endpoint too and can route to it', async (t) => {
  const now = Date.UTC(2027, 2, 1);
  t.mock.method(Date, 'now', () => now);
  const gcp = 'https://streams-api.loro.dev';
  const selector = routes.streamsRoutes;
  selector.reset();
  const measured = new Set();
  selector.measure = async (base) => {
    measured.add(base);
    return base === gcp ? 30 : 400;
  };
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  const offer = { ...grant(['gcp']), expiresAtMs: now + 3_600_000 };
  await routes.configureLodyStreamsRoutes(offer, holder);
  assert.deepEqual([...measured].sort(), [direct, gcp].sort());
  // The faster GCP wins the first race.
  await client.rawFetch(url, { method: 'GET' });
  assert.deepEqual(calls, [url.replace(direct, gcp)]);
  selector.reset();
});
