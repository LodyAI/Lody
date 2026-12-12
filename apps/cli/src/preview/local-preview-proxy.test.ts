import { once } from 'node:events';
import http, { type AddressInfo } from 'node:http';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent, fetch as undiciFetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DEFAULT_PREVIEW_RESOURCE_LIMITS,
  type PreviewResourceLimits,
  type SessionId,
} from '@lody/shared';
import { createLogger } from '@/utils/logger';
import { previewTestLookup } from './preview-test-lookup';
import { LocalPreviewProxyManager } from './local-preview-proxy';
import { verifyPreviewTunnelRoundTrip } from './preview-tunnel-readiness';

const prevDispatcher = getGlobalDispatcher();
const viewerDispatcher = new Agent({ connect: { lookup: previewTestLookup } });
const viewerFetch: typeof fetch = (input, init) =>
  undiciFetch(input, { ...init, dispatcher: viewerDispatcher });
beforeAll(() => setGlobalDispatcher(viewerDispatcher));
afterAll(async () => {
  setGlobalDispatcher(prevDispatcher);
  await viewerDispatcher.close();
});

const logger = createLogger({ level: 'silent', transports: 'console' });
const listenLoop = async (server: http.Server, host: '127.0.0.1' | '::1', port: number) => {
  server.listen({ port, host, ...(host === '::1' && { ipv6Only: true }) });
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
};
const isIpv6Available = () =>
  new Promise<boolean>((resolve, reject) => {
    const p = http.createServer();
    p.once('error', (e: NodeJS.ErrnoException) =>
      e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT' ? resolve(false) : reject(e)
    );
    p.listen(0, '::1', () => p.close(() => resolve(true)));
  });
const openWs = async (
  url: string | URL,
  protocols?: string[],
  headers?: Record<string, string>
) => {
  const u = new URL(url);
  u.protocol = 'ws:';
  const ws = new WebSocket(u, protocols, { lookup: previewTestLookup, headers });
  await once(ws, 'open');
  return ws;
};
const onceClose = (ws: WebSocket) =>
  new Promise<{ code: number; reason: string }>((r) =>
    ws.once('close', (code, reason) => r({ code, reason: reason.toString('utf8') }))
  );

describe('LocalPreviewProxyManager', () => {
  const servers: http.Server[] = [];
  const managers: LocalPreviewProxyManager[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await Promise.allSettled(managers.splice(0).map((m) => m.closeAll('test cleanup')));
    await Promise.allSettled(
      servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))
    );
  });

  const startServer = async (listener: http.RequestListener) => {
    const server = http.createServer(listener);
    servers.push(server);
    const port = await listenLoop(server, '127.0.0.1', 0);
    return { server, target: { protocol: 'http' as const, host: '127.0.0.1', port } };
  };
  const makeManager = (
    opts?: Partial<ConstructorParameters<typeof LocalPreviewProxyManager>[0]>
  ) => {
    const m = new LocalPreviewProxyManager({ logger, ...opts });
    managers.push(m);
    return m;
  };
  const fixture = async (
    listener: http.RequestListener,
    limits: Partial<PreviewResourceLimits> = {}
  ) =>
    makeManager().acquire({
      sessionId: 'session-http-boundary' as SessionId,
      target: (await startServer(listener)).target,
      resourceLimits: { ...DEFAULT_PREVIEW_RESOURCE_LIMITS, ...limits },
    });

  it.each([
    ['gzip', 'text/html'],
    ['br', 'application/json'],
  ] as const)(
    'decodes compressed HTML for annotation and forwards non-HTML zero-copy (%s %s)',
    async (enc, type) => {
      const html = type === 'text/html';
      const orig = html ? '<html><body>compressed preview</body></html>' : '{"value":"preview"}';
      const comp = (enc === 'gzip' ? gzipSync : brotliCompressSync)(orig);
      let upH: http.IncomingHttpHeaders | undefined;
      const ep = await fixture((req, res) => {
        upH = req.headers;
        res
          .writeHead(200, {
            'content-type': type,
            'content-encoding': enc,
            'content-length': comp.length,
            etag: '"v1"',
          })
          .end(comp);
      });
      const res = await viewerFetch(ep.viewerUrl, {
        headers: {
          accept: html ? 'text/html' : 'application/json',
          'accept-encoding': 'gzip, br',
          'if-none-match': '"cached"',
          'if-modified-since': 'Tue, 05 May 2026 00:00:00 GMT',
          referer: 'https://attacker.example/app',
        },
      });
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(upH?.['if-none-match']).toBe('"cached"');
      expect(upH?.['if-modified-since']).toBe('Tue, 05 May 2026 00:00:00 GMT');
      expect(upH?.referer).toBeUndefined();
      if (html) {
        expect(upH?.['accept-encoding']).toBe('identity');
        expect(res.headers.get('content-encoding')).toBeNull();
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(body).toContain('data-lody-visual-annotation-runtime="true"');
        expect(res.headers.get('etag')).toBeNull();
        expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
      } else {
        expect(upH?.['accept-encoding']).toBe('gzip, br');
        expect(res.headers.get('content-encoding')).toBe(enc);
        expect(res.headers.get('content-length')).toBe(String(comp.length));
        expect(body).toBe(orig);
      }
    }
  );

  it('preserves HTML at exact limit without annotation, rejects oversized HTML/uploads, and skips bodyless responses', async () => {
    const html = '<html><body>small preview document</body></html>';
    const exact = await fixture(
      (_q, res) =>
        res
          .writeHead(200, {
            'content-type': 'text/html',
            'content-security-policy': "script-src 'self'",
          })
          .end(html),
      { maxResponseBodyBytes: Buffer.byteLength(html) }
    );
    const ok = await viewerFetch(exact.viewerUrl);
    expect(await ok.text()).toBe(html);
    expect(ok.headers.get('x-lody-preview-runtime')).toBeNull();
    expect(ok.headers.get('content-security-policy')).toBe("script-src 'self'");

    const small = await fixture(
      (_q, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html),
      {
        maxResponseBodyBytes: Buffer.byteLength(html) - 1,
      }
    );
    const rej = await viewerFetch(small.viewerUrl);
    expect(rej.status).toBe(502);
    expect(await rej.text()).toMatch(/Preview response exceeds \d+ byte limit/);

    for (const [method, status] of [
      ['HEAD', 200],
      ['GET', 304],
    ] as const) {
      const ep = await fixture((_q, res) =>
        res.writeHead(status, { 'content-type': 'text/html', etag: '"u"' }).end()
      );
      const res = await viewerFetch(ep.viewerUrl, { method });
      expect({
        status: res.status,
        text: await res.text(),
        rt: res.headers.get('x-lody-preview-runtime'),
        etag: res.headers.get('etag'),
      }).toEqual({
        status,
        text: '',
        rt: null,
        etag: '"u"',
      });
    }

    const received: Buffer[] = [];
    const up = await fixture(
      (req, res) => {
        const cs: Buffer[] = [];
        req.on('data', (c: Buffer) => cs.push(c));
        req.on(
          'end',
          () => (received.push(Buffer.concat(cs)), res.writeHead(200).end(Buffer.concat(cs)))
        );
      },
      { maxRequestBodyBytes: 3 }
    );
    const bytes = Buffer.from([0, 128, 255]);
    expect(
      Buffer.from(
        await (await viewerFetch(up.viewerUrl, { method: 'POST', body: bytes })).arrayBuffer()
      )
    ).toEqual(bytes);
    const big = await viewerFetch(up.viewerUrl, {
      method: 'POST',
      body: Buffer.from([0, 128, 255, 1]),
    });
    expect(big.status).toBe(502);
    expect(await big.text()).toContain('Preview request body exceeds 3 byte limit');
    expect(received).toEqual([bytes]);
  });

  it('serves tokenless remote previews with private caching, 304 revalidation, and direct health keepalive', async () => {
    let upstreamReqs = 0;
    const { target } = await startServer((req, res) => {
      upstreamReqs += 1;
      const cc = 'public, max-age=31536000, immutable';
      if (req.headers['if-none-match'] === '"v1"')
        return void res.writeHead(304, { etag: '"v1"', 'cache-control': cc }).end();
      res
        .writeHead(200, {
          'content-type': 'application/javascript',
          'cache-control': cc,
          etag: '"v1"',
        })
        .end('export const x=1;');
    });
    const renewals: boolean[] = [];
    let alive = true;
    const expiresAt = 1_900_000_000_000;
    const mgr = makeManager();
    const ep = await mgr.acquire({
      endpointId: 'ep-fast-remote',
      sessionId: 'session-fast-remote' as SessionId,
      target,
      remote: true,
      requireToken: false,
      onActivity: (renew) => (renewals.push(renew), alive),
      getExpiresAt: () => expiresAt,
    });
    expect(
      mgr.bindViewerOrigin(
        'session-fast-remote' as SessionId,
        'https://fast-preview.trycloudflare.com'
      ).viewerUrl
    ).toBe('https://fast-preview.trycloudflare.com/');
    const base = new URL(ep.viewerUrl).origin;
    const js = await viewerFetch(`${base}/deps/react.js`);
    expect(js.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(js.headers.get('set-cookie')).toBeNull();
    expect(await js.text()).toBe('export const x=1;');
    const reval = await viewerFetch(`${base}/deps/react.js`, {
      headers: { 'if-none-match': '"v1"' },
    });
    expect({ status: reval.status, cc: reval.headers.get('cache-control') }).toEqual({
      status: 304,
      cc: 'private, max-age=31536000, immutable',
    });

    const before = upstreamReqs;
    const health = await viewerFetch(`${base}/__lody_preview_health`);
    expect({
      status: health.status,
      cors: health.headers.get('access-control-allow-origin'),
      mk: health.headers.get('x-lody-preview-proxy'),
      cc: health.headers.get('cache-control'),
    }).toEqual({
      status: 200,
      cors: '*',
      mk: '1',
      cc: 'no-store',
    });
    expect(await health.json()).toEqual({ ok: true, endpointId: 'ep-fast-remote', expiresAt });
    expect(renewals.at(-1)).toBe(false);
    expect((await viewerFetch(`${base}/__lody_preview_health?renew=1`)).status).toBe(200);
    expect(renewals.at(-1)).toBe(true);
    expect(upstreamReqs).toBe(before);
    alive = false;
    const expired = await viewerFetch(`${base}/__lody_preview_health`);
    expect({
      status: expired.status,
      mk: expired.headers.get('x-lody-preview-proxy'),
      body: await expired.json(),
    }).toEqual({
      status: 410,
      mk: null,
      body: { ok: false, reason: 'expired' },
    });
  });

  it('destroys upstream streams cleanly on mid-stream overflow and viewer cancel without uncaught errors', async () => {
    const uncaught: unknown[] = [];
    const onErr = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onErr);
    try {
      for (const mode of ['raw-overflow', 'viewer-cancel'] as const) {
        let overflow = () => {};
        const closed = Promise.withResolvers<void>();
        const ep = await fixture(
          (_q, res) => {
            res.on('close', () => closed.resolve());
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            res.write(Buffer.from([0, 1, 128]));
            overflow = () => res.write(Buffer.from([255]));
          },
          { maxResponseBodyBytes: 3 }
        );
        const reader = (await viewerFetch(ep.viewerUrl)).body!.getReader();
        expect((await reader.read()).done).toBe(false);
        if (mode === 'viewer-cancel') await reader.cancel();
        else (overflow(), await expect(reader.read()).rejects.toThrow());
        await closed.promise;
      }
      await new Promise((r) => setImmediate(r));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onErr);
    }
  });

  it.each(['navigate', 'nested-navigate', 'cors', 'no-cors'] as const)(
    'strips Sec-Fetch-* only on navigations (%s)',
    async (mode) => {
      const seen: string[] = [];
      const ep = await fixture((req, res) => {
        seen.push(req.url ?? '');
        const cross =
          req.headers['sec-fetch-site'] === 'cross-site' &&
          !/^(nested-)?navigate|websocket$/.test(String(req.headers['sec-fetch-mode']));
        res.writeHead(cross ? 403 : 200, { 'content-type': 'text/html' }).end('ok');
      });
      const get = (u: string) =>
        new Promise<number | undefined>((resolve, reject) =>
          http
            .get(
              u,
              {
                lookup: previewTestLookup,
                headers: {
                  'Sec-Fetch-Site': 'cross-site',
                  'Sec-Fetch-Mode': mode,
                  'Sec-Fetch-Dest': 'iframe',
                },
              },
              (r) => (r.resume(), resolve(r.statusCode))
            )
            .on('error', reject)
        );
      expect(await get(new URL('/', ep.viewerUrl).toString())).toBe(403);
      expect(seen).toEqual([]);
      expect(await get(ep.viewerUrl)).toBe(mode.includes('navigate') ? 200 : 403);
    }
  );

  it('maps only bound viewer Origin for HTTP and WS while preserving cross-site rejection', async () => {
    let localOrigin = '';
    const { server, target } = await startServer((req, res) =>
      res
        .writeHead(req.headers.origin === localOrigin ? 200 : 403)
        .end(JSON.stringify({ origin: req.headers.origin ?? null }))
    );
    const wss = new WebSocketServer({ server, verifyClient: (i) => i.origin === localOrigin });
    server.on('close', () => wss.close());
    wss.on('connection', (s) => s.close());
    localOrigin = `http://127.0.0.1:${target.port}`;
    const mgr = makeManager();
    const sid = 'session-bound-origin' as SessionId;
    const ep = await mgr.acquire({ sessionId: sid, target, remote: true });
    const viewerOrigin = 'https://origin-fixture.trycloudflare.com';
    mgr.bindViewerOrigin(sid, viewerOrigin);
    for (const origin of [
      viewerOrigin,
      'https://other.trycloudflare.com',
      `${viewerOrigin}.evil.test`,
      'null',
      undefined,
    ]) {
      const headers = origin ? { origin } : {};
      const res = await viewerFetch(ep.viewerUrl, { method: 'POST', headers });
      expect(res.status, origin).toBe(origin === viewerOrigin ? 200 : 403);
      expect(await res.json()).toEqual({
        origin: origin === viewerOrigin ? localOrigin : (origin ?? null),
      });
      const u = new URL(ep.viewerUrl);
      u.protocol = 'ws:';
      const ws = new WebSocket(u, { headers, lookup: previewTestLookup });
      expect(
        await new Promise<boolean>(
          (r) => (ws.once('open', () => r(true)), ws.once('error', () => r(false)))
        ),
        origin
      ).toBe(origin === viewerOrigin);
      ws.terminate();
    }
  });

  it('enforces token/referer/cookie auth, same-origin reuse, relative/external redirects, and local/remote isolation', async () => {
    const refs: Array<string | undefined> = [];
    const { target } = await startServer((req, res) => {
      if (req.url?.startsWith('/build/import.js'))
        return void res.writeHead(302, { location: './chunks/entry.mjs?v=2' }).end();
      if (req.url?.startsWith('/build/chunks/entry.mjs'))
        return void res.writeHead(200).end('export default 42');
      if (req.url?.startsWith('/external-redirect'))
        return void res.writeHead(302, { location: 'https://example.com/outside' }).end();
      if (req.url?.startsWith('/styles.css'))
        return void (refs.push(req.headers.referer),
        res.writeHead(200, { 'content-type': 'text/css' }).end('body{}'));
      res.setHeader('set-cookie', ['app_session=private', 'app_other=private']);
      res.setHeader('x-preview-values', ['first', 'second']);
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>ok</body></html>');
    });
    const local = makeManager();
    const remote = makeManager();
    const sid = 'session-iso' as SessionId;
    const ep = await local.acquire({
      sessionId: sid,
      target,
      shareUrl: 'https://session-preview.mylody.app',
    });
    expect(ep).toMatchObject({
      kind: 'local-proxy',
      capabilities: { visualAnnotation: true, shareable: true },
    });

    const asset = new URL('/styles.css?q=1', ep.viewerUrl);
    expect((await viewerFetch(asset)).status).toBe(403);
    expect(
      (
        await viewerFetch(asset, {
          headers: { referer: new URL('/main.tsx', ep.viewerUrl).toString() },
        })
      ).status
    ).toBe(403);
    const page = await viewerFetch(ep.viewerUrl);
    expect(await page.text()).toContain('window.__lodyVisualCommentInspector');
    const ref = Object.assign(new URL(ep.viewerUrl), { pathname: '/App.vue', hash: 'sec' });
    expect((await viewerFetch(asset, { headers: { referer: ref.href } })).status).toBe(200);
    expect(refs).toEqual([`http://127.0.0.1:${target.port}/App.vue#sec`]);
    await verifyPreviewTunnelRoundTrip({ publicUrl: ep.viewerUrl });
    const cookie = page.headers.getSetCookie().at(-1)?.split(';')[0] ?? '';
    expect((await viewerFetch(asset, { headers: { cookie } })).status).toBe(200);
    expect(
      (await viewerFetch(asset, { headers: { referer: 'https://attacker.example/app' } })).status
    ).toBe(403);

    const reused = await local.acquire({
      sessionId: sid,
      target: { ...target, path: '/App.vue#members' },
    });
    expect(reused.endpointId).toBe(ep.endpointId);
    expect(new URL(reused.viewerUrl).hash).toBe('#members');

    const secondServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>second</body></html>');
    });
    const secondEp = await local.acquire({
      sessionId: sid,
      target: { ...secondServer.target, path: '/second' },
    });
    expect(secondEp.endpointId).not.toBe(ep.endpointId);
    expect((await fetch(secondEp.viewerUrl)).status).toBe(200);
    expect((await fetch(ep.viewerUrl)).status).toBe(200);
    await local.release(sid, secondEp.endpointId);
    await expect(fetch(secondEp.viewerUrl)).rejects.toThrow();
    expect((await fetch(ep.viewerUrl)).status).toBe(200);

    const [concurrentA, concurrentB] = await Promise.all([
      local.acquire({
        sessionId: 'concurrent-origin' as SessionId,
        target: { ...target, path: '/1' },
      }),
      local.acquire({
        sessionId: 'concurrent-origin' as SessionId,
        target: { ...target, path: '/2' },
      }),
    ]);
    expect(concurrentA.endpointId).toBe(concurrentB.endpointId);
    await local.release('concurrent-origin' as SessionId, concurrentA.endpointId);
    await expect(fetch(concurrentA.viewerUrl)).rejects.toThrow();

    const rEp = await remote.acquire({
      sessionId: sid,
      target: { ...target, path: '/build/import.js' },
      remote: true,
    });
    const pub = remote.bindViewerOrigin(sid, 'https://test-preview.trycloudflare.com');
    const redir = await viewerFetch(rEp.viewerUrl, { redirect: 'manual' });
    const loc = new URL(redir.headers.get('location')!);
    expect({ status: redir.status, origin: loc.origin }).toEqual({
      status: 302,
      origin: new URL(pub.viewerUrl).origin,
    });
    expect(
      await (
        await viewerFetch(new URL(loc.pathname + loc.search, rEp.viewerUrl), {
          headers: { referer: pub.viewerUrl },
        })
      ).text()
    ).toBe('export default 42');
    const ext = await makeManager().acquire({
      sessionId: 'ext' as SessionId,
      target: { ...target, path: '/external-redirect' },
    });
    expect((await viewerFetch(ext.viewerUrl, { redirect: 'manual' })).status).toBe(502);

    const root = await viewerFetch(new URL(`/${new URL(rEp.viewerUrl).search}`, rEp.viewerUrl));
    expect(root.headers.getSetCookie()).toHaveLength(3);
    expect(root.headers.get('x-preview-values')).toBe('first, second');
    expect(root.headers.get('cache-control')).toBe('no-store');
    const bare = new URL('/', rEp.viewerUrl);
    for (const headers of [
      { origin: new URL(pub.viewerUrl).origin },
      { referer: ep.viewerUrl },
      { cookie: 'lody_preview=%ZZ' },
    ])
      expect((await viewerFetch(bare, { headers })).status).toBe(403);
    const crossed = new URL(rEp.viewerUrl);
    crossed.search = new URL(ep.viewerUrl).search;
    expect((await viewerFetch(crossed)).status).toBe(403);
    await remote.closeSession(sid, 'revoked');
    expect((await viewerFetch(ep.viewerUrl)).status).toBe(200);
    await local.release(sid, ep.endpointId);
    await expect(viewerFetch(ep.viewerUrl)).rejects.toThrow();
  });

  it('isolates cookies across sessions, reopens, large jars, and HTTP/WS', async () => {
    const observed: string[] = [];
    let port = 0;
    const { server, target } = await startServer((req, res) => {
      const c = req.headers.cookie ?? '';
      observed.push(c);
      if (req.url?.startsWith('/login')) {
        res
          .writeHead(200, {
            'content-type': 'text/html',
            'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
            'set-cookie': [
              `session=${req.url.includes('two') ? 'two' : 'one'}; Domain=localhost; Path=/; HttpOnly; SameSite=Strict`,
              'other=value; Path=/',
            ],
          })
          .end('<html><body>login</body></html>');
      } else if (req.method === 'POST' && req.headers.origin !== `http://127.0.0.1:${port}`)
        res.writeHead(403).end();
      else res.writeHead(c.includes('session=') ? 200 : 403).end(c);
    });
    port = target.port;
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, sock, head) => {
      observed.push(req.headers.cookie ?? '');
      if (!/^session=(one|two); other=value$/.test(req.headers.cookie ?? ''))
        return void sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      wss.handleUpgrade(req, sock, head, (c) => c.close());
    });
    const mgr = makeManager();
    const eps = await Promise.all(
      ['one', 'two'].map((id) =>
        mgr.acquire({
          sessionId: id as SessionId,
          target: { ...target, path: `/login?${id}` },
          visualAnnotation: false,
        })
      )
    );
    expect(new URL(eps[0]!.viewerUrl).hostname).not.toBe(new URL(eps[1]!.viewerUrl).hostname);
    const jars: string[][] = [];
    for (const ep of eps) {
      const res = await viewerFetch(ep.viewerUrl);
      expect(res.headers.get('content-security-policy')).toBe("default-src 'self'");
      const sc = res.headers.getSetCookie();
      expect(sc).toHaveLength(3);
      expect(sc[0]).toContain('Secure; SameSite=None; Partitioned');
      expect(sc[0]).not.toMatch(/domain=/i);
      jars.push(sc.map((c) => c.split(';')[0] ?? ''));
      await res.text();
    }
    const allC = jars.flat().join('; ');
    const stale = Array.from(
      { length: 180 },
      (_, i) => `lody_app_old${i}_session=${'x'.repeat(3500)}`
    ).join('; ');
    for (const [i, ep] of eps.entries()) {
      const u = new URL('/asset.js', ep.viewerUrl);
      const ok = await viewerFetch(u, { headers: { cookie: `${stale}; ${allC}` } });
      expect(await ok.text()).toBe(`session=${i === 0 ? 'one' : 'two'}; other=value`);
      expect((await viewerFetch(u, { headers: { cookie: jars[1 - i]!.join('; ') } })).status).toBe(
        403
      );
      expect(
        (
          await viewerFetch(u, {
            method: 'POST',
            headers: { cookie: allC, origin: 'https://foreign.example' },
          })
        ).status
      ).toBe(403);
      (
        await openWs(new URL('/ws', ep.viewerUrl), undefined, { cookie: `${stale}; ${allC}` })
      ).terminate();
    }
    expect(observed.every((c) => !c.includes('lody_preview') && !c.includes('lody_app_'))).toBe(
      true
    );
    expect(
      (
        await viewerFetch(eps[0]!.viewerUrl, {
          headers: { cookie: `big=${'x'.repeat(1024 * 1024)}` },
        })
      ).status
    ).toBe(431);

    await mgr.release('one' as SessionId, eps[0]!.endpointId);
    const reopened = await mgr.acquire({
      sessionId: 'one' as SessionId,
      target: { ...target, path: '/login?one' },
    });
    expect(new URL(reopened.viewerUrl).hostname).toBe(new URL(eps[0]!.viewerUrl).hostname);
    expect(
      (
        await viewerFetch(new URL('/asset', reopened.viewerUrl), {
          headers: { cookie: jars[0]!.join('; ') },
        })
      ).status
    ).toBe(403);
    const rc = (await viewerFetch(reopened.viewerUrl)).headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '');
    expect(rc.map((p) => p.split('=')[0])).toEqual(jars[0]!.map((p) => p.split('=')[0]));
    expect(rc[2]).not.toBe(jars[0]![2]);
    wss.close();
  });

  it('owns dual-stack loopback, retries IPv6 conflicts, falls back when IPv6 unavailable, and cleans failed binds', async () => {
    const { target } = await startServer((_q, res) => res.end('ok'));
    if (await isIpv6Available()) {
      const mgr = makeManager();
      const ep = await mgr.acquire({ sessionId: 'dual' as SessionId, target });
      const port = Number(new URL(ep.viewerUrl).port);
      const intruder = http.createServer();
      const bound = await new Promise<string>((r) => {
        intruder.once('error', (e: NodeJS.ErrnoException) => r(e.code ?? 'unknown'));
        intruder.listen(port, '::1', () => intruder.close(() => r('bound')));
      });
      expect(bound).toBe('EADDRINUSE');
      const v6 = Object.assign(new URL(ep.viewerUrl), { hostname: '[::1]' });
      expect((await viewerFetch(v6)).status).toBe(200);
      await mgr.release('dual' as SessionId, ep.endpointId);
      await expect(viewerFetch(v6)).rejects.toThrow();

      const occupied = http.createServer((_q, s) => s.end('x'));
      servers.push(occupied);
      const occPort = await listenLoop(occupied, '::1', 0);
      const retryEp = await makeManager({ initialLocalPort: occPort }).acquire({
        sessionId: 'retry' as SessionId,
        target,
      });
      expect(Number(new URL(retryEp.viewerUrl).port)).not.toBe(occPort);
      expect((await viewerFetch(retryEp.viewerUrl)).status).toBe(200);
    }
    for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT'] as const) {
      const mgr = makeManager({
        listen: (s, h, p) =>
          h === '::1'
            ? Promise.reject(Object.assign(new Error(code), { code }))
            : listenLoop(s, '127.0.0.1', p),
      });
      const ep = await mgr.acquire({ sessionId: `nv6-${code}` as SessionId, target });
      const v4 = Object.assign(new URL(ep.viewerUrl), { hostname: '127.0.0.1' });
      expect((await viewerFetch(v4)).status).toBe(200);
      await mgr.release(`nv6-${code}` as SessionId, ep.endpointId);
    }
    for (const code of ['EACCES', 'EADDRINUSE'] as const) {
      const err = Object.assign(new Error(code), { code });
      const reserved: number[] = [];
      const mgr = makeManager({
        listen: async (s, h, p) => {
          if (h === '::1') throw err;
          const b = await listenLoop(s, '127.0.0.1', p);
          return (reserved.push(b), b);
        },
      });
      await expect(mgr.acquire({ sessionId: `fail-${code}` as SessionId, target })).rejects.toBe(
        err
      );
      expect(reserved.length).toBe(code === 'EACCES' ? 1 : 8);
      for (const p of new Set(reserved)) {
        const probe = http.createServer();
        expect(await listenLoop(probe, '127.0.0.1', p)).toBe(p);
        await new Promise<void>((r) => probe.close(() => r()));
      }
    }
  });

  const startWsPair = async (sid: string, protocol?: string) => {
    const { server, target } = await startServer((_q, res) =>
      res.writeHead(200, { 'content-type': 'text/html' }).end('ok')
    );
    const wss = new WebSocketServer({
      server,
      handleProtocols: protocol ? () => protocol : undefined,
    });
    const upReady = Promise.withResolvers<WebSocket>();
    wss.on('connection', (s) => upReady.resolve(s));
    const mgr = makeManager();
    const ep = await mgr.acquire({ sessionId: sid as SessionId, target });
    return { mgr, ep, upReady: upReady.promise };
  };

  it('preserves WS subprotocol, text/binary frames, token auth, and revokes both sockets on release', async () => {
    const { mgr, ep, upReady } = await startWsPair('ws-proto', 'second');
    await (await viewerFetch(ep.viewerUrl)).text();
    const noTok = Object.assign(new URL(ep.viewerUrl), { search: '', protocol: 'ws:' });
    const denied = new WebSocket(noTok, {
      lookup: previewTestLookup,
      headers: { origin: new URL(ep.viewerUrl).origin },
    });
    sockets.push(denied);
    expect(((await once(denied, 'error'))[0] as Error).message).toContain('403');

    const browser = await openWs(ep.viewerUrl, ['first', 'second']);
    const local = await upReady;
    sockets.push(browser, local);
    expect([browser.protocol, local.protocol]).toEqual(['second', 'second']);
    for (const binary of [false, true]) {
      const msg = once(local, 'message');
      const bytes = binary ? Buffer.from([0, 255, 128, 1]) : Buffer.from('text');
      browser.send(bytes, { binary });
      const [got, isBin] = await msg;
      expect({ got, isBin }).toEqual({ got: bytes, isBin: binary });
    }
    const [bC, lC] = [onceClose(browser), onceClose(local)];
    await mgr.release('ws-proto' as SessionId, ep.endpointId);
    expect(await Promise.all([bC, lC])).toEqual([
      { code: 1006, reason: '' },
      { code: 1006, reason: '' },
    ]);
  });

  it.each([
    ['upstream', 'terminate', 1006, ''],
    ['upstream', 'empty-close', 1005, ''],
    ['upstream', 'coded', 4001, 'upstream done'],
    ['browser', 'terminate', 1006, ''],
    ['browser', 'empty-close', 1005, ''],
    ['browser', 'coded', 4002, 'browser done'],
  ] as const)(
    'mirrors %s %s WS close (%i) without uncaught errors',
    async (side, kind, code, reason) => {
      const uncaught: unknown[] = [];
      const onErr = (e: unknown) => uncaught.push(e);
      process.on('uncaughtException', onErr);
      try {
        const { ep, upReady } = await startWsPair(`ws-${side}-${kind}`);
        const browser = await openWs(ep.viewerUrl);
        const upstream = await upReady;
        sockets.push(browser, upstream);
        const [closer, observer] = side === 'upstream' ? [upstream, browser] : [browser, upstream];
        const closed = onceClose(observer);
        if (kind === 'terminate') closer.terminate();
        else if (kind === 'empty-close') closer.close();
        else closer.close(code, reason);
        expect(await closed).toEqual({ code, reason });
        expect(uncaught).toEqual([]);
      } finally {
        process.off('uncaughtException', onErr);
      }
    }
  );
});
