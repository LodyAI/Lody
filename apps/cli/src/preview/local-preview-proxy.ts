import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP, type LookupFunction, type Socket } from 'node:net';
import { Transform, type Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as S from '@lody/shared';
import { WebSocket as LocalWebSocket, WebSocketServer } from 'ws';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import * as R from './preview-tunnel-readiness';
import * as H from './preview-http';
import { KeyedSerializer } from './keyed-serializer';

/** Direct, origin-bound transport pinned to the approved literal loopback address. */
export function createPreviewTargetTransport(target: S.PreviewTarget, address = target.host) {
  const family = isIP(address);
  if (
    !family ||
    S.classifyBrowserHostname(address) !== 'loopback' ||
    (target.host !== 'localhost' && target.host !== address)
  )
    throw new Error('Preview transport requires the approved literal loopback address');
  const lookup: LookupFunction = (h, o, cb) =>
    h !== 'localhost'
      ? cb(new Error('Preview transport does not resolve external hostnames'), [])
      : cb(null, o.all ? [{ address, family }] : address, family);
  const tls = target.protocol === 'https';
  const aOpts = { keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 128, maxFreeSockets: 32 };
  const agent = new (tls ? https.Agent : http.Agent)(aOpts);
  const request = (
    url: URL,
    o: { method: string; headers?: http.OutgoingHttpHeaders; body?: Buffer; signal?: AbortSignal }
  ) =>
    new Promise<http.IncomingMessage>((res, rej) => {
      if (o.signal?.aborted) return rej(o.signal.reason ?? new Error('Preview request aborted'));
      const h = url.hostname.replace(/^\[|\]$/g, '');
      if (url.protocol !== `${target.protocol}:` || h !== target.host)
        return rej(
          new Error('Preview transport rejected a request outside the bound target origin')
        );
      const headers: http.OutgoingHttpHeaders = { ...o.headers };
      if (o.body !== undefined && headers['content-length'] === undefined)
        headers['content-length'] = String(o.body.byteLength);
      (tls ? https : http)
        .request(url, { method: o.method, headers, agent, lookup, signal: o.signal })
        .on('socket', (s) => s.setNoDelay(true))
        .once('response', res)
        .once('error', rej)
        .end(o.body?.byteLength ? o.body : undefined);
    });
  return { lookup, request, destroy: async () => void agent.destroy() };
}
export type PreviewTargetTransport = ReturnType<typeof createPreviewTargetTransport>;
export type AcquireOpts = {
  endpointId?: string;
  sessionId: S.SessionId;
  target: S.PreviewTarget;
  connectionAddress?: string;
  shareUrl?: string;
  resourceLimits?: S.PreviewResourceLimits;
  remote?: boolean;
  requireToken?: boolean;
  visualAnnotation?: boolean;
  onActivity?: (renew: boolean) => boolean;
  getExpiresAt?: () => number | undefined;
};
type ProxyRecord = H.HeaderContext & {
  o: AcquireOpts;
  transport: PreviewTargetTransport;
  endpoint: S.SessionPreviewEndpoint;
  token: string;
  active: boolean;
  reqTok: boolean;
  sockets: Set<Socket>;
  requests: Set<AbortController>;
  upWs: Set<LocalWebSocket>;
  servers: http.Server[];
  wss: WebSocketServer;
};

const LIM_1M = 1024 * 1024;
const TOK = S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM;
const NO_STORE = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
const closeSrv = (s: http.Server) =>
  s.listening ? new Promise<void>((r, j) => s.close((e) => (e ? j(e) : r()))) : Promise.resolve();
const tokCookie = (r: ProxyRecord) =>
  r.remote ? S.PREVIEW_ACCESS_TOKEN_COOKIE : `${S.PREVIEW_ACCESS_TOKEN_COOKIE}_${r.cookieScope}`;
const viewerUrl = (path: string | undefined, origin: URL, token: string, reqTok: boolean) => {
  const u = new URL(path ?? '/', origin);
  return reqTok ? S.setPreviewQueryParamInUrl(u, TOK, token).toString() : u.toString();
};
const rejected = (ps: Promise<unknown>[]) =>
  Promise.allSettled(ps).then((rs) =>
    rs.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))
  );
const listenLoopback = async (s: http.Server, host: '127.0.0.1' | '::1', port: number) => {
  s.listen({ host, port, ...(host === '::1' && { ipv6Only: true }) });
  await once(s, 'listening');
  const a = s.address();
  if (!a || typeof a === 'string') throw new Error('Local preview proxy did not bind to a port.');
  return a.port;
};
/** Mirror observed WS close shape without sending RFC 6455 reserved 1005/1006 codes. */
const mirrorWsClose = (peer: LocalWebSocket, code: number, reason: Buffer) => {
  if (peer.readyState >= LocalWebSocket.CLOSING) return;
  if (code === 1006) peer.terminate();
  else if (code === 1005) peer.close();
  else if ((code >= 1000 && code <= 1014 && code !== 1004) || (code >= 3000 && code <= 4999))
    peer.close(code, reason.toString('utf8'));
  else peer.close(1011, 'Local preview WebSocket closed with an unsendable status code');
};
async function readLimit(
  s: http.IncomingMessage,
  max: number,
  msg: string,
  sig: AbortSignal,
  isUp: boolean
) {
  sig.throwIfAborted();
  const onAb = () => s.destroy(sig.reason instanceof Error ? sig.reason : new Error('Aborted'));
  sig.addEventListener('abort', onAb, { once: true });
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const c of s) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if ((total += b.byteLength) > max) {
        if (isUp) s.on('error', () => {}).destroy();
        throw new Error(msg);
      }
      chunks.push(b);
    }
    if (isUp && !s.complete) throw new Error('Preview upstream response ended prematurely');
    return Buffer.concat(chunks, total);
  } finally {
    sig.removeEventListener('abort', onAb);
  }
}

const MAX_ORIGINS_PER_SESSION = 8;

const originKeyFor = (t: S.PreviewTarget) =>
  `${t.protocol}://${t.host.includes(':') ? `[${t.host}]` : t.host}:${t.port}`;

export class LocalPreviewProxyManager {
  private readonly records = new Map<S.SessionId, Map<string, ProxyRecord>>();
  private readonly endpointIndex = new Map<
    string,
    { sessionId: S.SessionId; originKey: string; record: ProxyRecord }
  >();
  private readonly serializer = new KeyedSerializer();
  private readonly sessionGenerations = new Map<S.SessionId, number>();
  private globalGeneration = 0;

  constructor(
    private readonly deps: {
      logger: Logger;
      now?: () => number;
      initialLocalPort?: number;
      listen?: (s: http.Server, host: '127.0.0.1' | '::1', port: number) => Promise<number>;
    }
  ) {}

  private getLatestRecord(sid: S.SessionId): ProxyRecord | undefined {
    const sessionRecords = this.records.get(sid);
    if (!sessionRecords || sessionRecords.size === 0) return undefined;
    let latest: ProxyRecord | undefined;
    for (const record of sessionRecords.values()) latest = record;
    return latest;
  }

  bindViewerOrigin(sid: S.SessionId, origin: string): S.SessionPreviewEndpoint {
    const r = this.getLatestRecord(sid);
    if (!r?.active || !r.remote) throw new Error('Remote preview endpoint is not active.');
    const v = new URL(origin);
    const ok =
      v.protocol === 'https:' && !v.port && /^[a-z0-9-]+\.trycloudflare\.com$/.test(v.hostname);
    if (!ok || v.href !== `${v.origin}/`) throw new Error('Invalid Quick Tunnel origin.');
    r.proxyOrigin = v;
    const url = viewerUrl(r.endpoint.target?.path, v, r.token, r.reqTok);
    return (r.endpoint = { ...r.endpoint, kind: 'quick-tunnel', viewerUrl: url });
  }

  async acquire(o: AcquireOpts): Promise<S.SessionPreviewEndpoint> {
    const reqTok = o.requireToken ?? true;
    const originKey = originKeyFor(o.target);
    const startSessionGen = this.sessionGenerations.get(o.sessionId) ?? 0;
    const startGlobalGen = this.globalGeneration;
    return await this.serializer.run(`${o.sessionId}:${originKey}`, async () => {
      if (
        (this.sessionGenerations.get(o.sessionId) ?? 0) !== startSessionGen ||
        this.globalGeneration !== startGlobalGen
      ) {
        throw new Error('Preview session closed');
      }
      let sessionRecords = this.records.get(o.sessionId);
      const cur = sessionRecords?.get(originKey);
      const t = cur?.endpoint.target;
      if (
        sessionRecords &&
        cur &&
        cur.active &&
        cur.reqTok === reqTok &&
        cur.remote === Boolean(o.remote) &&
        t &&
        t.protocol === o.target.protocol &&
        t.host === o.target.host &&
        t.port === o.target.port
      ) {
        sessionRecords.delete(originKey);
        sessionRecords.set(originKey, cur);
        const shareUrl = o.shareUrl ?? cur.endpoint.shareUrl;
        const url = viewerUrl(o.target.path, cur.proxyOrigin, cur.token, reqTok);
        const capabilities = { ...cur.endpoint.capabilities, shareable: Boolean(shareUrl) };
        return (cur.endpoint = {
          ...cur.endpoint,
          viewerUrl: url,
          target: o.target,
          shareUrl,
          capabilities,
        });
      }
      if (cur) await this.closeRecord(o.sessionId, originKey, cur, 'Preview target changed');
      const rec = await this.createRecord(o);
      if (
        (this.sessionGenerations.get(o.sessionId) ?? 0) !== startSessionGen ||
        this.globalGeneration !== startGlobalGen
      ) {
        await this.closeRecord(o.sessionId, originKey, rec, 'Preview session closed');
        throw new Error('Preview session closed');
      }
      sessionRecords = this.records.get(o.sessionId);
      if (!sessionRecords) {
        sessionRecords = new Map();
        this.records.set(o.sessionId, sessionRecords);
      }
      sessionRecords.set(originKey, rec);
      this.endpointIndex.set(rec.endpoint.endpointId, {
        sessionId: o.sessionId,
        originKey,
        record: rec,
      });
      const excess: Array<[string, ProxyRecord]> = [];
      for (const entry of sessionRecords.entries()) {
        if (sessionRecords.size - excess.length <= MAX_ORIGINS_PER_SESSION) break;
        if (entry[0] === originKey) continue;
        excess.push(entry);
      }
      if (excess.length > 0) {
        const errs = await rejected(
          excess.map(([evictKey, evictRec]) =>
            this.closeRecord(
              o.sessionId,
              evictKey,
              evictRec,
              'Preview session origin limit reached'
            )
          )
        );
        for (const err of errs) {
          this.deps.logger.warn(
            `[LocalPreviewProxy] Failed to close evicted preview origin: ${formatErrorMessage(err)}`
          );
        }
      }
      return rec.endpoint;
    });
  }

  async release(sid: S.SessionId, eid: string) {
    const indexed = this.endpointIndex.get(eid);
    if (!indexed || indexed.sessionId !== sid) return;
    await this.closeRecord(sid, indexed.originKey, indexed.record, 'Preview endpoint released');
  }

  getSessionTarget = (sid: S.SessionId) => this.getLatestRecord(sid)?.endpoint.target;

  async closeSession(sid: S.SessionId, reason: string) {
    this.sessionGenerations.set(sid, (this.sessionGenerations.get(sid) ?? 0) + 1);
    const sessionRecords = this.records.get(sid);
    const entries = sessionRecords ? [...sessionRecords.entries()] : [];
    const errs = await rejected(
      entries.map(([originKey, r]) => this.closeRecord(sid, originKey, r, reason))
    );
    await this.serializer.drainPrefix(`${sid}:`);
    if (errs.length === 1) throw errs[0];
    if (errs.length > 1) throw new AggregateError(errs, 'Preview cleanup failed');
  }

  async closeAll(reason: string) {
    this.globalGeneration += 1;
    const entries: Array<[S.SessionId, string, ProxyRecord]> = [];
    for (const [sid, sessionRecords] of this.records.entries()) {
      for (const [originKey, r] of sessionRecords.entries()) entries.push([sid, originKey, r]);
    }
    const errs = await rejected(
      entries.map(([sid, originKey, r]) => this.closeRecord(sid, originKey, r, reason))
    );
    await this.serializer.drain();
    if (errs.length === 1) throw errs[0];
    if (errs.length > 1) throw new AggregateError(errs, 'Preview cleanup failed');
  }
  private async bindServers(
    v4: http.Server,
    v6: http.Server | undefined,
    socks: Set<Socket>,
    remote: boolean
  ) {
    const listen = this.deps.listen ?? listenLoopback;
    for (let i = 0; i < 8; i += 1) {
      const port = await listen(
        v4,
        '127.0.0.1',
        !remote && i === 0 ? (this.deps.initialLocalPort ?? 0) : 0
      );
      if (!v6) return port;
      try {
        await listen(v6, '::1', port);
        return port;
      } catch (err) {
        const c = err instanceof Error && 'code' in err ? String(err.code) : '';
        if (c === 'EADDRNOTAVAIL' || c === 'EAFNOSUPPORT') return port;
        for (const s of socks) s.destroy();
        await closeSrv(v4).catch((ce) => {
          throw new AggregateError([err, ce], 'Preview port retry cleanup failed', { cause: err });
        });
        if (c !== 'EADDRINUSE' || i === 7) throw err;
      }
    }
    throw new Error('Preview listener binding exhausted its attempts.');
  }
  private async createRecord(o: AcquireOpts): Promise<ProxyRecord> {
    const eid = o.endpointId ?? randomUUID();
    const token = randomBytes(32).toString('base64url');
    const reqTok = o.requireToken ?? true;
    const { target: t } = o;
    const localOrigin = new URL(
      `${t.protocol}://${t.host.includes(':') ? `[${t.host}]` : t.host}:${t.port}`
    );
    const scope = o.remote
      ? eid
      : createHash('sha256')
          .update(JSON.stringify([o.sessionId, localOrigin.origin]))
          .digest('hex')
          .slice(0, 32);
    const transport = createPreviewTargetTransport(t, o.connectionAddress);
    const lim = { ...S.DEFAULT_PREVIEW_RESOURCE_LIMITS, ...o.resourceLimits };
    const sOpts = o.remote ? {} : { maxHeaderSize: LIM_1M };
    const v4 = http.createServer(sOpts);
    const v6 = o.remote ? undefined : http.createServer(sOpts);
    const servers = v6 ? [v4, v6] : [v4];
    const wss = new WebSocketServer({ noServer: true, maxPayload: lim.maxRequestBodyBytes });
    const sockets = new Set<Socket>();
    for (const s of servers)
      s.on(
        'connection',
        (sock) => (
          sock.setNoDelay(true),
          sockets.add(sock),
          sock.once('close', () => sockets.delete(sock))
        )
      );
    let port: number;
    try {
      port = await this.bindServers(v4, v6, sockets, !!o.remote);
    } catch (err) {
      for (const s of sockets) s.destroy();
      wss.close();
      const errs = await rejected([transport.destroy(), ...servers.map(closeSrv)]);
      if (errs.length)
        throw new AggregateError([err, ...errs], 'Preview setup cleanup failed', { cause: err });
      throw err;
    }
    const proxyOrigin = new URL(
      `http://${o.remote ? '127.0.0.1' : `lody-${scope}.localhost`}:${port}`
    );
    const vis = o.visualAnnotation ?? true;
    const rec: ProxyRecord = {
      o,
      transport,
      endpoint: {
        endpointId: eid,
        kind: 'local-proxy',
        viewerUrl: viewerUrl(t.path, proxyOrigin, token, reqTok),
        ...(o.shareUrl && { shareUrl: o.shareUrl }),
        target: t,
        capabilities: { visualAnnotation: vis, shareable: Boolean(o.shareUrl) },
        createdAt: Math.round(this.deps.now?.() ?? S.getServerNow()),
      },
      token,
      cookieScope: scope,
      active: true,
      remote: !!o.remote,
      reqTok,
      visualAnnotation: vis,
      sockets,
      requests: new Set(),
      upWs: new Set(),
      proxyOrigin,
      localOrigin,
      servers,
      wss,
    };
    for (const s of servers)
      s.on('request', (req, res) => {
        res.setHeader('Cross-Origin-Embedder-Policy', S.PREVIEW_EMBEDDER_POLICY);
        res.setHeader('Cross-Origin-Resource-Policy', S.PREVIEW_RESOURCE_POLICY);
        void this.handleHttp(rec, lim, req, res).catch((e) =>
          res.headersSent
            ? res.destroy()
            : res.writeHead(502, NO_STORE).end(`Preview proxy error: ${formatErrorMessage(e)}`)
        );
      }).on(
        'upgrade',
        (req, sock, head) =>
          void this.handleWs(rec, lim, req, sock, head).catch((e) => {
            this.deps.logger.debug(`Preview WS upgrade failed: ${formatErrorMessage(e)}`);
            sock.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          })
      );
    return rec;
  }
  private handleHealth(r: ProxyRecord, req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, x-lody-preview-probe');
    res.setHeader('access-control-max-age', '600');
    res.setHeader('cache-control', 'no-store');
    const m = req.method ?? 'GET';
    const json = (st: number, body: object) =>
      res
        .writeHead(st, { 'content-type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(body));
    if (m === 'OPTIONS') return void res.writeHead(204).end();
    if (m !== 'GET' && m !== 'HEAD') return void res.writeHead(405).end();
    if (!r.active) return void json(410, { ok: false, reason: 'closed' });
    if (r.reqTok && !this.isAuthorized(r, req))
      return void res
        .writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        .end('Invalid preview token.');
    const renew =
      new URL(req.url ?? S.PREVIEW_HEALTH_PATH, r.proxyOrigin).searchParams.get('renew') === '1' &&
      req.headers[R.PREVIEW_PROBE_HEADER] !== '1';
    if (r.o.onActivity?.(renew) === false) return void json(410, { ok: false, reason: 'expired' });
    res.setHeader(R.PREVIEW_PROXY_RESPONSE_HEADER, R.PREVIEW_PROXY_RESPONSE_VERSION);
    if (m === 'HEAD') return void res.writeHead(200).end();
    const exp = r.o.getExpiresAt?.();
    json(200, {
      ok: true,
      endpointId: r.endpoint.endpointId,
      ...(exp !== undefined && { expiresAt: exp }),
    });
  }
  private async handleHttp(
    r: ProxyRecord,
    lim: S.PreviewResourceLimits,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) {
    if ((req.url ?? '/').split('?', 1)[0] === S.PREVIEW_HEALTH_PATH)
      return this.handleHealth(r, req, res);
    const byQ = this.isAuthorized(r, req, true);
    const alive = r.o.onActivity?.(req.headers[R.PREVIEW_PROBE_HEADER] !== '1') !== false;
    if ((!byQ && !this.isAuthorized(r, req)) || !alive)
      return void res.writeHead(403, NO_STORE).end('Preview endpoint token is missing or invalid.');
    const reqUrl = this.resolveUrl(r, req);
    if (r.requests.size + r.upWs.size >= 200)
      return void res
        .writeHead(429, { 'cache-control': 'no-store' })
        .end('Preview concurrent limit exceeded.');
    const method = req.method ?? 'GET';
    const headers = H.buildLocalPreviewRequestHeaders(req.headers, r);
    const ac = new AbortController();
    r.requests.add(ac);
    const cancel = () =>
      !res.writableFinished && ac.abort(new Error('Preview viewer disconnected'));
    const abortReq = () => req.destroy();
    res.once('close', cancel);
    ac.signal.addEventListener('abort', abortReq, { once: true });
    const timer = setTimeout(
      () => ac.abort(new Error('Preview proxy timed out')),
      lim.maxRequestDurationMs
    );
    timer.unref?.();
    const tokenCookie = r.reqTok
      ? `${tokCookie(r)}=${encodeURIComponent(r.token)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`
      : undefined;
    try {
      const reqLim = `Preview request body exceeds ${lim.maxRequestBodyBytes} byte limit`;
      const body =
        method === 'GET' || method === 'HEAD'
          ? undefined
          : await readLimit(req, lim.maxRequestBodyBytes, reqLim, ac.signal, false);
      const up = await r.transport.request(reqUrl, { method, headers, body, signal: ac.signal });
      const ct = H.headerString(up.headers['content-type'])?.toLowerCase() ?? '';
      if (r.remote && ct.includes('text/event-stream')) {
        up.destroy();
        throw new Error('Quick Tunnels do not support Server-Sent Events.');
      }
      const st = up.statusCode ?? 502;
      const bodyless =
        method === 'HEAD' || st === 204 || st === 205 || st === 304 || (st >= 100 && st < 200);
      const resLim = `Preview response exceeds ${lim.maxResponseBodyBytes} byte limit`;
      let inj: Awaited<ReturnType<typeof H.injectVisualAnnotationIntoHtmlBuffer>> | undefined;
      if (r.visualAnnotation && !bodyless && ct.includes('text/html')) {
        const raw = await readLimit(up, lim.maxResponseBodyBytes, resLim, ac.signal, true);
        const enc = H.headerString(up.headers['content-encoding']);
        inj = await H.injectVisualAnnotationIntoHtmlBuffer(raw, enc, lim.maxResponseBodyBytes);
      }
      const rh = H.buildLocalPreviewResponseHeaders(up.headers, r, reqUrl, {
        tokenCookie,
        forceCookie: byQ,
        ...(inj && { ...inj, injected: true, len: inj.body.byteLength }),
      });
      res.writeHead(st, up.statusMessage, rh);
      if (inj) return void res.end(inj.body);
      if (bodyless) return void (up.resume(), res.end());
      let total = 0;
      const limiter = new Transform({
        transform: (c: Buffer, _e, cb) =>
          cb((total += c.byteLength) > lim.maxResponseBodyBytes ? new Error(resLim) : null, c),
        flush: (cb) =>
          cb(up.complete ? null : new Error('Preview upstream response ended prematurely')),
      });
      await pipeline(up, limiter, res, { signal: ac.signal }).catch((err) => {
        up.on('error', () => {}).destroy();
        throw err;
      });
    } finally {
      clearTimeout(timer);
      r.requests.delete(ac);
      ac.signal.removeEventListener('abort', abortReq);
      res.off('close', cancel);
    }
  }
  private async handleWs(
    r: ProxyRecord,
    lim: S.PreviewResourceLimits,
    req: http.IncomingMessage,
    sock: Duplex,
    head: Buffer
  ) {
    const endWs = (st: string) => void sock.end(`HTTP/1.1 ${st}\r\nConnection: close\r\n\r\n`);
    if (!this.isAuthorized(r, req) || r.o.onActivity?.(true) === false)
      return endWs('403 Forbidden');
    const wsUrl = this.resolveUrl(r, req);
    if (r.requests.size + r.upWs.size >= 200) return endWs('429 Too Many Requests');
    const ph = req.headers['sec-websocket-protocol'];
    const protos =
      typeof ph === 'string'
        ? ph
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    H.assertBoundLocalUrl(wsUrl, r.localOrigin);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const up = new LocalWebSocket(wsUrl.toString(), protos, {
      lookup: r.transport.lookup,
      headers: H.buildLocalPreviewRequestHeaders(req.headers, r, true),
      maxPayload: lim.maxResponseBodyBytes,
      handshakeTimeout: Math.min(lim.maxRequestDurationMs, 10_000),
    });
    r.upWs.add(up);
    up.once('close', () => r.upWs.delete(up));
    const cancel = () => up.terminate();
    sock.once('close', cancel);
    await new Promise<void>((res, rej) => {
      up.once('open', () => (up.pause(), res()));
      up.on('error', rej);
      up.once('close', () => rej(new Error('Preview WebSocket closed during handshake')));
    });
    if (!r.active || sock.destroyed) return void up.terminate();
    if (up.protocol) req.headers['sec-websocket-protocol'] = up.protocol;
    else delete req.headers['sec-websocket-protocol'];
    r.wss.handleUpgrade(req, sock, head, (browser) => {
      sock.off('close', cancel);
      const fwd = (src: LocalWebSocket, dst: LocalWebSocket) => {
        let paused = false;
        src.on('message', (data, binary) => {
          if (r.o.onActivity?.(true) === false) return (src.terminate(), dst.terminate());
          if (dst.readyState !== LocalWebSocket.OPEN) return;
          if (!paused && dst.bufferedAmount >= LIM_1M) ((paused = true), src.pause());
          dst.send(data, { binary }, (err) => {
            if (err) return (src.terminate(), dst.terminate());
            if (paused && dst.bufferedAmount < LIM_1M && src.readyState === LocalWebSocket.OPEN)
              ((paused = false), src.resume());
          });
        });
        src.on('close', (code, reason) => mirrorWsClose(dst, code, reason));
        src.on('error', (err) =>
          this.deps.logger.debug(`Preview WS failed: ${formatErrorMessage(err)}`)
        );
      };
      fwd(browser, up);
      fwd(up, browser);
      up.resume();
    });
  }
  private resolveUrl(r: ProxyRecord, req: http.IncomingMessage) {
    H.assertRelativePreviewPath(req.url ?? '/');
    const inc = new URL(req.url ?? '/', r.proxyOrigin);
    inc.search = S.removePreviewQueryParamFromSearch(inc.search, TOK);
    return new URL(`${inc.pathname}${inc.search}${inc.hash}`, r.localOrigin);
  }
  private isAuthorized(r: ProxyRecord, req: http.IncomingMessage, queryOnly = false) {
    if (!r.active) return false;
    if (!r.reqTok) return !queryOnly;
    if (new URL(req.url ?? '/', r.proxyOrigin).searchParams.get(TOK) === r.token) return true;
    if (queryOnly) return false;
    const exp = `${tokCookie(r)}=${r.token}`;
    if ((req.headers.cookie ?? '').split(';').some((p) => p.trim().replace(/\s*=\s*/, '=') === exp))
      return true;
    try {
      const ref = new URL(typeof req.headers.referer === 'string' ? req.headers.referer : '');
      return ref.origin === r.proxyOrigin.origin && ref.searchParams.get(TOK) === r.token;
    } catch {
      return false;
    }
  }
  private async closeRecord(sid: S.SessionId, originKey: string, r: ProxyRecord, reason: string) {
    const sessionRecords = this.records.get(sid);
    if (sessionRecords?.get(originKey) === r) {
      sessionRecords.delete(originKey);
      if (sessionRecords.size === 0) this.records.delete(sid);
    }
    if (this.endpointIndex.get(r.endpoint.endpointId)?.record === r) {
      this.endpointIndex.delete(r.endpoint.endpointId);
    }
    r.active = false;
    for (const c of r.requests) c.abort(new Error(`Preview endpoint closed: ${reason}`));
    for (const s of [...r.upWs, ...r.wss.clients]) s.terminate();
    for (const s of r.sockets) s.destroy();
    r.wss.close();
    const errs = await rejected([r.transport.destroy(), ...r.servers.map(closeSrv)]);
    if (errs.length === 1) throw errs[0];
    if (errs.length > 1) throw new AggregateError(errs, 'Preview cleanup failed');
  }
}
