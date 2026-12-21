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
test('the newest grant decides: a stale cached grant restored later cannot re-enable tokyo', async (t) => {
  let now = Date.UTC(2027, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const selector = routes.streamsRoutes;
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const calls = [];
  const client = new StreamsClient({
    url,
    fetch: async (target) => {
      calls.push(String(target));
      return new Response('ok');
    },
  });
  // Workspace A fetched after the switch went off; workspace B restores a grant
  // issued earlier, while tokyo was still on.
  await routes.configureLodyStreamsRoutes({ ...grant(undefined), issuedAtMs: now - 1_000 });
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), issuedAtMs: now - 60_000 });
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);
  // A shorter grant issued later expires; the stale cache still cannot win.
  await routes.configureLodyStreamsRoutes({
    ...grant(undefined),
    issuedAtMs: now - 500,
    expiresAtMs: now + 1,
  });
  now += 2;
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), issuedAtMs: now - 60_002 });
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);
  // A newer grant turning the switch on applies to every workspace in the process.
  await routes.configureLodyStreamsRoutes({ ...grant(['tokyo']), issuedAtMs: now });
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));
  selector.reset();
});
test('the capability probe and the first socket share one 900 ms startup budget', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2027, 1, 1) });
  const selector = routes.streamsRoutes;
  selector.reset();
  // Tokyo never answers: the race cannot settle before the budget runs out.
  selector.measure = (base) => (base === tokyo ? new Promise(() => {}) : Promise.resolve(30));
  // Not awaited: the race itself never settles.
  void routes.configureLodyStreamsRoutes({
    ...grant(['tokyo']),
    expiresAtMs: Date.UTC(2027, 1, 1) + 600_000,
    issuedAtMs: Date.UTC(2027, 1, 1),
  });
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
  let now = Date.UTC(2027, 2, 1);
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
  const offer = { ...grant(['gcp']), expiresAtMs: now + 3_600_000, issuedAtMs: now };
  await routes.configureLodyStreamsRoutes(offer);
  assert.deepEqual([...measured].sort(), [direct, gcp].sort());
  // GCP needs a second consecutive win at the next routine race.
  now += 10 * 60_000 + 1;
  await client.rawFetch(url, { method: 'GET' });
  await selector.refresh();
  await client.rawFetch(url, { method: 'GET' });
  assert.deepEqual(calls, [url, url.replace(direct, gcp)]);
  selector.reset();
});
