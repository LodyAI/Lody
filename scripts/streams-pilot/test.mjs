import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  // A grant for a distinct valid non-managed origin is isolated from the managed
  // gateway (pilot() bypasses it) and must not disrupt active managed routing.
  const other = {};
  await routes.configureLodyStreamsRoutes(
    { ...live(['tokyo']), gatewayBaseUrl: 'https://streams.example.test' },
    other
  );
  assert.equal(await send(), url.replace(direct, tokyo));
  assert.equal(
    routes.pilotFetch(fetch, new URL('https://streams.example.test/ds/lody/test:meta')),
    fetch
  );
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
  const measured = [];
  selector.measure = async (base) => {
    measured.push(base);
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
  // Stateless HTTPS /readyz only: one probe per route (no anonymous WS probes).
  assert.equal(measured.length, 2);
  // The faster GCP wins the first race.
  await client.rawFetch(url, { method: 'GET' });
  assert.deepEqual(calls, [url.replace(direct, gcp)]);
  selector.reset();
});

const adapterSource = fs.readFileSync(new URL('./adapter.mjs', import.meta.url), 'utf8');
let adapterInstance = 0;
async function loadAdapter(selector = new routes.StreamsRoutes()) {
  const key = `__lodyStreamsAdapterTest_${++adapterInstance}`;
  globalThis[key] = {
    streamsRoutes: selector,
    managedGatewayFor: routes.managedGatewayFor,
  };
  const moduleSource =
    `const { streamsRoutes, managedGatewayFor } = globalThis[${JSON.stringify(key)}];\n` +
    `delete globalThis[${JSON.stringify(key)}];\n` +
    adapterSource;
  const adapter = await import(
    `data:text/javascript;base64,${Buffer.from(moduleSource, 'utf8').toString('base64')}`
  );
  return { adapter, selector };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

test('adapter watchNetwork ignores virtual interfaces and RFC 8981 IPv6 rotations, and debounces real switches', async (t) => {
  const baseNow = Date.UTC(2027, 3, 1);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: baseNow });

  // Part 1: fallback to filtered os.networkInterfaces() when dgram udp4 cannot route (IPv6-only).
  let interfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [
      { address: 'fe80::1234:5678:9abc:def0', family: 'IPv6', internal: false },
      { address: '2001:db8:abcd:1234:1111:2222:3333:4444', family: 'IPv6', internal: false },
    ],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    utun3: [{ address: '10.8.0.2', family: 'IPv4', internal: false }],
  };
  let udpAddress = null;
  const fakeDgram = {
    createSocket() {
      return {
        unref() {},
        once() {},
        close() {},
        connect(_port, _host, cb) {
          queueMicrotask(() => cb(udpAddress ? null : new Error('ENETUNREACH')));
        },
        address() {
          return { address: udpAddress };
        },
      };
    },
  };
  const fakeOs = {
    networkInterfaces: () => interfaces,
  };
  const origBuiltin = process.getBuiltinModule.bind(process);
  t.mock.method(process, 'getBuiltinModule', (name) => {
    if (name === 'dgram') return fakeDgram;
    if (name === 'os') return fakeOs;
    return origBuiltin(name);
  });

  const { adapter, selector } = await loadAdapter();
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  let onlineCalls = 0;
  selector.online = () => {
    onlineCalls += 1;
  };
  const owner = {};
  await adapter.configureLodyStreamsRoutes(
    { ...grant(['tokyo']), expiresAtMs: baseNow + 3_600_000 },
    owner
  );
  await flushMicrotasks();
  assert.equal(onlineCalls, 0);

  // Rotate RFC 8981 temporary IPv6 address (same /64) and churn Docker/VPN/link-local interfaces.
  interfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [
      { address: 'fe80::aaaa:bbbb:cccc:dddd', family: 'IPv6', internal: false },
      { address: '2001:db8:abcd:1234:aaaa:bbbb:cccc:dddd', family: 'IPv6', internal: false },
    ],
    'br-deadbeef': [{ address: '172.20.0.1', family: 'IPv4', internal: false }],
    veth99a1: [{ address: '172.20.0.9', family: 'IPv4', internal: false }],
    utun4: [{ address: '10.9.0.5', family: 'IPv4', internal: false }],
    tailscale0: [{ address: '100.64.0.1', family: 'IPv4', internal: false }],
    wg0: [{ address: '10.200.0.2', family: 'IPv4', internal: false }],
  };
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  t.mock.timers.tick(600);
  await flushMicrotasks();
  assert.equal(onlineCalls, 0);

  // Transient blip that reverts before the 500 ms debounce must not trigger online().
  interfaces = {
    en0: [{ address: '2001:db8:9999:0001::1', family: 'IPv6', internal: false }],
  };
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  interfaces = {
    en0: [{ address: '2001:db8:abcd:1234:5555:6666:7777:8888', family: 'IPv6', internal: false }],
  };
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(onlineCalls, 0);

  // Real stable IPv6 /64 prefix change triggers online() once after debounce.
  interfaces = {
    en0: [{ address: '2001:db8:ffff:0001:1234::1', family: 'IPv6', internal: false }],
  };
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  assert.equal(onlineCalls, 0);
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(onlineCalls, 1);

  // Part 2: primary dgram default-route egress probe ignores interface churn and detects real egress IP switch.
  udpAddress = '192.168.1.10';
  const { adapter: adapter2, selector: selector2 } = await loadAdapter();
  selector2.measure = async (base) => (base === tokyo ? 40 : 400);
  let onlineCalls2 = 0;
  selector2.online = () => {
    onlineCalls2 += 1;
  };
  const owner2 = {};
  await adapter2.configureLodyStreamsRoutes(
    { ...grant(['tokyo']), expiresAtMs: baseNow + 3_600_000 },
    owner2
  );
  await flushMicrotasks();
  assert.equal(onlineCalls2, 0);

  // Wild interface churn with unchanged default UDP egress IP does not fire online().
  interfaces = {
    en0: [{ address: '192.168.1.99', family: 'IPv4', internal: false }],
    veth1234: [{ address: '172.18.0.2', family: 'IPv4', internal: false }],
  };
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  t.mock.timers.tick(600);
  await flushMicrotasks();
  assert.equal(onlineCalls2, 0);

  // Real default egress IP change fires online() once after debounce.
  udpAddress = '10.0.0.42';
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  assert.equal(onlineCalls2, 0);
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(onlineCalls2, 1);

  // Rapid A -> B -> C switch inside the 500 ms debounce window immediately re-arms
  // confirmation for C without waiting for another 5000 ms poll interval.
  udpAddress = '10.0.0.50';
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  assert.equal(onlineCalls2, 1);
  udpAddress = '10.0.0.60';
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(onlineCalls2, 1);
  t.mock.timers.tick(500);
  await flushMicrotasks();
  assert.equal(onlineCalls2, 2);

  adapter.releaseLodyStreamsRoutes(owner);
  adapter2.releaseLodyStreamsRoutes(owner2);
  selector.reset();
  selector2.reset();
});

test('adapter isolates cross-origin owners while keeping same-gateway intersection and transient expiry safety', async (t) => {
  let now = Date.UTC(2027, 4, 1);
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
  const { adapter, selector } = await loadAdapter();
  selector.measure = async (base) => (base === tokyo ? 40 : 400);
  const calls = [];
  const fetchVia = adapter.pilotFetch(async (target) => {
    calls.push(String(target));
    return new Response('ok');
  }, new URL(url));

  const managedOwner = {};
  const otherOriginOwner = {};
  const otherOriginBefore = {};

  // Non-managed origin registered BEFORE managed owner does not block managed routing.
  await adapter.configureLodyStreamsRoutes(
    {
      gatewayBaseUrl: 'https://streams.example.test',
      routeCandidates: [],
      expiresAtMs: now + 3_600_000,
    },
    otherOriginBefore
  );
  await adapter.configureLodyStreamsRoutes(
    { ...grant(['tokyo']), expiresAtMs: now + 3_600_000 },
    managedOwner
  );
  await selector.refresh();
  const socket = adapter.pilotSocket(socketUrl, (address) => new Socket(address))(socketUrl, {
    protocols: ['loro-ds-v1'],
  });
  assert.equal(socket.url, 'wss://tokyo-streams.lody.ai/ds/ws');
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));

  // Adding or releasing another non-managed origin owner must not reset or kill managed sockets.
  await adapter.configureLodyStreamsRoutes(
    {
      gatewayBaseUrl: 'https://self-hosted.example.org',
      routeCandidates: ['tokyo'],
      expiresAtMs: now + 120_000,
    },
    otherOriginOwner
  );
  assert.ok(!socket.closed);
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));
  adapter.releaseLodyStreamsRoutes(otherOriginOwner);
  adapter.releaseLodyStreamsRoutes(otherOriginBefore);
  assert.ok(!socket.closed);

  // Already-expired grant from another owner must not kill active managed owner's socket.
  const staleOwner = {};
  await adapter.configureLodyStreamsRoutes({ ...grant([]), expiresAtMs: now - 1 }, staleOwner);
  assert.ok(!socket.closed);
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));

  // Short-lived second managed owner expiring at offer.expires <= now must keep remaining healthy socket.
  const shortOwner = {};
  await adapter.configureLodyStreamsRoutes(
    { ...grant(['tokyo']), expiresAtMs: now + 60_000 },
    shortOwner
  );
  assert.ok(!socket.closed);
  now += 60_000;
  await fetchVia(url, { method: 'GET' });
  assert.ok(!socket.closed);
  assert.equal(calls.at(-1), url.replace(direct, tokyo));

  // Security boundary: an unauthorized live owner on the SAME managed gateway forces direct and closes proxy sockets.
  const unauthorizedSameGateway = {};
  await adapter.configureLodyStreamsRoutes(
    { ...grant(undefined), expiresAtMs: now + 300_000 },
    unauthorizedSameGateway
  );
  assert.equal(socket.closed, true);
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);

  // Releasing the unauthorized owner restores routing for managedOwner.
  adapter.releaseLodyStreamsRoutes(unauthorizedSameGateway);
  await selector.refresh();
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));

  // Security boundary: a live grant with missing/invalid gatewayBaseUrl fails closed.
  const unknownGatewayOwner = {};
  await adapter.configureLodyStreamsRoutes({ expiresAtMs: now + 300_000 }, unknownGatewayOwner);
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);
  adapter.releaseLodyStreamsRoutes(unknownGatewayOwner);
  await selector.refresh();
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url.replace(direct, tokyo));

  // Security boundary: non-HTTP(S) / opaque 'null' origin (e.g. file://) fails closed too.
  const fileGatewayOwner = {};
  await adapter.configureLodyStreamsRoutes(
    { gatewayBaseUrl: 'file:///tmp/gateway', expiresAtMs: now + 300_000 },
    fileGatewayOwner
  );
  await fetchVia(url, { method: 'GET' });
  assert.equal(calls.at(-1), url);
  adapter.releaseLodyStreamsRoutes(fileGatewayOwner);
  adapter.releaseLodyStreamsRoutes(managedOwner);
  selector.reset();
});
