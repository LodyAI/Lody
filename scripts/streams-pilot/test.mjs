import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

async function withPatchedSdk(transformPilot, run) {
  const distDir = path.dirname(fileURLToPath(sdk));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-streams-pilot-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"type":"module"}\n');
    for (const file of ['index.js', 'ws-multiplexer-gwtCRyv7.js']) {
      fs.copyFileSync(path.join(distDir, file), path.join(tmpDir, file));
    }
    const pilotSource = fs.readFileSync(path.join(distDir, 'lody-pilot.js'), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'lody-pilot.js'), transformPilot(pilotSource));
    const pilotMod = await import(pathToFileURL(path.join(tmpDir, 'lody-pilot.js')).href);
    const sdkMod = await import(pathToFileURL(path.join(tmpDir, 'index.js')).href);
    try {
      await run(pilotMod, sdkMod);
    } finally {
      pilotMod.streamsRoutes.reset();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('pilot and StreamsClient do not throw when import.meta is unsupported (e.g. Convex V8 isolate)', async () => {
  const prev = process.env.LODY_STREAMS_PILOT;
  delete process.env.LODY_STREAMS_PILOT;
  try {
    await withPatchedSdk(
      (src) =>
        src.replaceAll(
          'import.meta',
          '(() => { throw new TypeError("import.meta unsupported"); })()'
        ),
      async (pilotMod, sdkMod) => {
        const calls = [];
        const send = async (target, init) => {
          calls.push([String(target), init]);
          return new Response('ok');
        };
        assert.equal(pilotMod.pilotFetch(send, new URL(url)), send);
        assert.equal(pilotMod.pilotStartup(socketUrl), undefined);
        const wsFactory = () => ({});
        assert.equal(pilotMod.pilotSocket(socketUrl, wsFactory), wsFactory);
        const probeRes = await pilotMod.pilotProbe(send, direct + '/ds/ws', { method: 'GET' });
        assert.equal(await probeRes.text(), 'ok');

        const client = new sdkMod.StreamsClient({ url, fetch: send });
        const res = await client.rawFetch(url, { method: 'GET' });
        assert.equal(await res.text(), 'ok');
        assert.equal(calls.length, 2);
        assert.equal(calls[1][0], url);
      }
    );
  } finally {
    if (prev !== undefined) process.env.LODY_STREAMS_PILOT = prev;
  }
});

test('pilot enables via Vite import.meta.env.VITE_LODY_STREAMS_PILOT when process env is unset', async () => {
  const prev = process.env.LODY_STREAMS_PILOT;
  delete process.env.LODY_STREAMS_PILOT;
  try {
    await withPatchedSdk(
      (src) => src.replaceAll('import.meta', '({ env: { VITE_LODY_STREAMS_PILOT: "1" } })'),
      async (pilotMod) => {
        pilotMod.streamsRoutes.measure = async () => Infinity;
        const send = async () => new Response('ok');
        const wrapped = pilotMod.pilotFetch(send, new URL(url));
        assert.notEqual(wrapped, send);
      }
    );
  } finally {
    if (prev !== undefined) process.env.LODY_STREAMS_PILOT = prev;
  }
});
