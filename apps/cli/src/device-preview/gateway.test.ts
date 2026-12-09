import { once } from 'node:events';
import http from 'node:http';
import { Agent, fetch } from 'undici';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { SessionId } from '@lody/shared';
import { LocalPreviewProxyManager } from '@/preview/local-preview-proxy';
import { previewTestLookup } from '@/preview/preview-test-lookup';
import type { Logger } from '@/utils/logger';
import { description, frame } from '../ios-simulator/h264.test-fixtures';
import type { SimulatorHostControl } from '../ios-simulator/host-controls';
import { createSimulatorGateway } from '../ios-simulator/service';

const dispatcher = new Agent({ connect: { lookup: previewTestLookup } });
afterAll(() => dispatcher.close());
const vFetch: typeof fetch = (i, init) => fetch(i, { ...init, dispatcher });
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});
const logger = new Proxy({} as Logger, {
  get: (_, k) => (k === 'child' ? () => logger : async () => {}),
});
const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
};
async function openWs(url: URL, up: WebSocketServer) {
  const inc = once(up, 'connection');
  const client = new WebSocket(url, { lookup: previewTestLookup });
  cleanups.push(async () => client.terminate());
  await once(client, 'open');
  const [native, req] = (await inc) as [WebSocket, http.IncomingMessage];
  const pong = once(native, 'pong');
  native.ping();
  await pong;
  return { client, native, req };
}

async function setup(
  handler?: http.RequestListener,
  hostControl: (c: SimulatorHostControl) => Promise<void> = async () => {},
  remote = false
) {
  let inits = 0,
    active = true,
    renewals = 0;
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/orientation?value=portrait')) {
      inits++;
      res.end('{"ok":true}');
    } else if (handler) handler(req, res);
    else res.writeHead(404).end();
  });
  const up = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  cleanups.push(async () => {
    for (const c of up.clients) c.terminate();
    up.close();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const gw = await createSimulatorGateway({
    operationId: 'op',
    udid: '5519CB11-71C9-46D9-AEFF-73C96F1104E0',
    port,
    active: () => active,
    renew: () => renewals++,
    hostControl,
    remote,
  });
  cleanups.push(gw.close);
  const proxy = new LocalPreviewProxyManager({ logger });
  const ep = await proxy.acquire({
    sessionId: 's' as SessionId,
    target: { protocol: 'http', host: '127.0.0.1', port: gw.port, path: gw.path },
    visualAnnotation: false,
  });
  cleanups.push(() => proxy.closeAll('test'));
  const url = new URL(ep.viewerUrl);
  const ws = (b: URL) => Object.assign(new URL('stream', b), { protocol: 'ws:', search: b.search });
  return {
    up,
    gw,
    proxy,
    url,
    ws,
    stream: ws(url),
    control: Object.assign(new URL('control', url), { search: url.search }),
    inits: () => inits,
    renewals: () => renewals,
    revoke: () => (active = false),
  };
}

describe('simulator media boundary', () => {
  it('joins unfinished signaling on close and isolates local/remote H.264 budgets', async () => {
    const f = await setup();
    const origin = `http://127.0.0.1:${f.gw.port}`;
    const req = http.request(new URL(`${f.gw.remotePath}rtc`, origin), {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        expect: '100-continue',
        'content-length': '100',
      },
    });
    const closed = new Promise<void>((r) => (req.on('error', () => {}), req.once('close', r)));
    const cont = once(req, 'continue');
    req.flushHeaders();
    await cont;
    cleanups.splice(cleanups.indexOf(f.gw.close), 1);
    await f.gw.close();
    await closed;
    expect(req.destroyed).toBe(true);

    const g = await setup();
    const rEp = await g.proxy.acquire({
      sessionId: 'r' as SessionId,
      target: { protocol: 'http', host: '127.0.0.1', port: g.gw.port, path: g.gw.remotePath },
      visualAnnotation: false,
    });
    const rUrl = new URL(rEp.viewerUrl);
    expect((await vFetch(rUrl)).status).toBe(200);
    const peers: WebSocket[] = [];
    for (const [u, bps] of [
      [g.stream, 4_000_000],
      [g.ws(rUrl), 600_000],
    ] as const) {
      u.searchParams.set('codec', 'h264');
      const cfg = new Promise<unknown>((r) =>
        g.up.once('connection', (n) => n.once('message', (d) => r(JSON.parse(String(d)))))
      );
      const c = new WebSocket(u, { lookup: previewTestLookup });
      peers.push(c);
      cleanups.push(async () => c.terminate());
      await once(c, 'open');
      expect(await cfg).toEqual({ type: 'set_bitrate', bps });
    }
    expect(g.inits()).toBe(1);
    const c1 = once(peers[1]!, 'close');
    peers[1]!.close();
    await c1;
    expect([peers[0]!.readyState, g.renewals()]).toEqual([WebSocket.OPEN, 0]);
  });

  it('serves fixed HTML + DeviceKit assets and fences unauthorized routes & private controls', async () => {
    const reqs: string[] = [];
    const png = Buffer.alloc(24);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    png.write('IHDR', 12);
    png.writeUInt32BE(440, 16);
    png.writeUInt32BE(900, 20);
    const started = deferred();
    const finished = deferred();
    let block = false;
    const g = await setup(
      (req, res) => {
        reqs.push(req.url ?? '');
        const def = {
          screen: {
            viewport: { width: 440, height: 900 },
            rect: { x: 20, y: 20, width: 400, height: 860 },
            clipRadius: 40,
            buttonMargins: { left: 0, right: 0, top: 0, bottom: 0 },
          },
          buttons: [],
        };
        if (req.url?.endsWith('/definition.json')) res.end(JSON.stringify(def));
        else if (req.url?.endsWith('/bezel.png')) res.end(png);
        else res.writeHead(404).end();
      },
      async () => {
        if (block) {
          started.resolve();
          await finished.promise;
        }
      }
    );
    expect(
      (
        await vFetch(`http://127.0.0.1:${g.gw.port}${g.gw.path}`, {
          headers: { Origin: 'https://evil.test' },
        })
      ).status
    ).toBe(403);
    const html = await (await vFetch(g.url)).text();
    expect(html.includes('lody:ios-simulator:init') && !html.includes('data-lody')).toBe(true);
    expect((await vFetch(Object.assign(new URL(g.url), { search: '' }))).status).toBe(403);
    expect((await vFetch(Object.assign(new URL(g.url), { pathname: '/simulators' }))).status).toBe(
      404
    );
    const ext = Object.assign(new URL('exterior.json', g.url), { search: g.url.search });
    expect(await (await vFetch(ext)).json()).toMatchObject({
      width: 440,
      height: 900,
      buttons: [],
    });
    const img = Object.assign(new URL('bezel.png', ext), { search: ext.search });
    expect(Buffer.from(await (await vFetch(img)).arrayBuffer())).toEqual(png);
    expect(
      (await vFetch(Object.assign(new URL('definition.json', ext), { search: ext.search }))).status
    ).toBe(404);
    expect([reqs.length, g.renewals()]).toEqual([2, 0]);

    const send = (body: unknown, url = g.control, origin = g.url.origin) =>
      vFetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const req = { operationId: 'op', requestId: '1', control: { kind: 'button', button: 'home' } };
    expect((await send(req, Object.assign(new URL(g.control), { search: '' }))).status).toBe(403);
    expect((await send(req, g.control, 'https://evil.test')).status).toBe(403);
    expect((await send({ ...req, operationId: 'other' })).status).toBe(400);
    expect((await send({ ...req, control: { kind: 'install', path: '/tmp/a' } })).status).toBe(400);
    expect(await (await send(req)).json()).toEqual({ success: true, rotation: 0 });
    block = true;
    const pending = send({
      operationId: 'op',
      requestId: '2',
      control: { kind: 'text', text: 'x' },
    });
    try {
      await started.promise;
      expect(await (await send({ ...req, requestId: '3' })).json()).toEqual({
        success: false,
        error: 'busy',
      });
      g.revoke();
      finished.resolve();
      expect(await (await pending).json()).toEqual({ success: false, error: 'unavailable' });
      expect((await send({ ...req, requestId: '4' })).status).toBe(410);
      expect((await vFetch(img)).status).toBe(410);
    } finally {
      finished.resolve();
      await pending;
    }
  });

  it('validates scale, touches/edges, forged ACKs, touch release, and H.264 recovery', async () => {
    const f = await setup(undefined, undefined, true);
    const { client, native } = await openWs(f.stream, f.up);
    const cfg = once(native, 'message');
    const painted = once(client, 'message');
    client.send('{"type":"stream-config","width":300,"height":650,"dpr":1}');
    native.send(Buffer.from([255, 216, 255, 192, 0, 11, 8, 9, 252, 4, 155, 1, 1, 17, 0]));
    expect(JSON.parse(String((await cfg)[0]))).toEqual({ type: 'set_scale', scale: 4 });
    expect(((await painted)[0] as Buffer).readUInt32BE(0)).toBe(0x4c4f4459);
    client.send('{"type":"frame-ack","sequence":1}');
    expect(f.renewals()).toBe(0);
    const down = { type: 'touch1-down', x: 50, y: 196, width: 100, height: 200, edge: 'bottom' };
    const fwd = once(native, 'message');
    client.send(JSON.stringify(down));
    expect(JSON.parse(String((await fwd)[0]))).toEqual(down);
    const rel = once(native, 'message');
    const c1 = once(client, 'close');
    client.send('{"type":"frame-ack","sequence":2}');
    await c1;
    expect(JSON.parse(String((await rel)[0]))).toEqual({ ...down, type: 'touch1-up' });

    const s2 = await openWs(f.stream, f.up);
    const pt = { x1: 10, y1: 20, x2: 80, y2: 150, width: 100, height: 200 };
    const d2 = once(s2.native, 'message');
    s2.client.send(JSON.stringify({ ...pt, type: 'touch2-down' }));
    await d2;
    const r2 = once(s2.native, 'message');
    const c2 = once(s2.client, 'close');
    s2.client.send(JSON.stringify({ ...pt, type: 'touch2-move', x2: 101 }));
    expect(JSON.parse(String((await r2)[0]))).toEqual({ ...pt, type: 'touch2-up' });
    await c2;

    const s3 = await openWs(f.stream, f.up);
    const c3 = once(s3.client, 'close');
    s3.client.send(
      '{"type":"touch1-down","x":50,"y":100,"width":100,"height":200,"edge":"bottom"}'
    );
    await c3;

    const h = await setup(undefined, undefined, true);
    h.stream.searchParams.set('codec', 'h264');
    h.stream.searchParams.set('w', '300');
    h.stream.searchParams.set('h', '650');
    h.stream.searchParams.set('dpr', '1');
    const hs = await openWs(h.stream, h.up);
    expect(hs.req.url).toMatch(/format=avcc&version=1$/);
    const got = deferred<Buffer>();
    hs.client.on('message', (d, bin) => bin && got.resolve(Buffer.from(d as Buffer)));
    hs.native.send(Buffer.concat([Buffer.from([1]), description]));
    hs.native.send(frame(0));
    const pkt = await got.promise;
    expect([pkt.readUInt32BE(0), pkt[8]]).toEqual([0x4c415643, 2]);
    const idr = new Promise<void>((r) =>
      hs.native.on('message', (d) => JSON.parse(String(d)).type === 'force_idr' && r())
    );
    hs.client.send('{"type":"frame-ack","sequence":1}');
    hs.client.send('{"type":"keyframe-request"}');
    await idr;
    expect(h.renewals()).toBe(0);
    const c4 = once(hs.client, 'close');
    hs.client.send('{"type":"frame-ack","sequence":100}');
    await c4;
  });
});
