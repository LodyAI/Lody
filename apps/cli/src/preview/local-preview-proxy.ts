import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'http';
import { Buffer } from 'buffer';
import { createHash, randomBytes, randomUUID } from 'crypto';
import type { Socket } from 'net';
import type { Duplex } from 'stream';
import { createGzip, gzipSync, constants as zlibConstants } from 'node:zlib';
import {
  DEFAULT_PREVIEW_RESOURCE_LIMITS,
  PREVIEW_ACCESS_TOKEN_QUERY_PARAM,
  PREVIEW_ACCESS_TOKEN_COOKIE,
  PREVIEW_HEALTH_PATH,
  applyPreviewEmbeddingHeaders,
  getServerNow,
  removePreviewQueryParamFromSearch,
  sanitizePreviewProxyResponseHeaders,
  setPreviewQueryParamInUrl,
  type HeaderEntry,
  type PreviewResourceLimits,
  type PreviewTarget,
  type SessionId,
  type SessionPreviewEndpoint,
} from '@lody/shared';
import { WebSocket as LocalWebSocket, WebSocketServer, type RawData } from 'ws';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import {
  PREVIEW_PROBE_HEADER,
  PREVIEW_PROXY_RESPONSE_HEADER,
  PREVIEW_PROXY_RESPONSE_VERSION,
  VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER,
  VISUAL_ANNOTATION_RUNTIME_RESPONSE_VERSION,
} from './preview-tunnel-readiness';
import { createPreviewTargetTransport } from './preview-target-transport';
import {
  buildLocalPreviewRequestHeaders,
  buildLocalWebSocketUrl,
  clientAcceptsGzip,
  incomingHeadersToResponseEntries,
  injectVisualAnnotationIntoHtmlBuffer,
  isCompressibleContentType,
  isInjectableHtmlStatusAndHeaders,
  normalizePreviewCacheControl,
  stripLocalWebSocketHeaders,
  assertRelativePreviewPath,
  rewritePreviewRequestCookies,
  rewritePreviewSetCookie,
} from './preview-http';

type LocalPreviewProxyRecord = {
  transport: ReturnType<typeof createPreviewTargetTransport>;
  endpoint: SessionPreviewEndpoint;
  token: string;
  cookieScope: string;
  active: boolean;
  remote: boolean;
  requireToken: boolean;
  visualAnnotation: boolean;
  onActivity?: (renew: boolean) => boolean;
  getExpiresAt?: () => number | undefined;
  sockets: Set<Socket>;
  requests: Set<AbortController>;
  upstreamSockets: Set<LocalWebSocket>;
  proxyOrigin: URL;
  localOrigin: URL;
  servers: http.Server[];
  webSocketServer: WebSocketServer;
};

type LocalPreviewProxyManagerDeps = {
  logger: Logger;
  now?: () => number;
  // Allows deterministic tests of an IPv6 port collision and disabled IPv6.
  initialLocalPort?: number;
  listen?: (server: http.Server, host: '127.0.0.1' | '::1', port: number) => Promise<number>;
};

type AcquireLocalPreviewEndpointOptions = {
  endpointId?: string;
  sessionId: SessionId;
  target: PreviewTarget;
  connectionAddress?: string;
  shareUrl?: string;
  resourceLimits?: PreviewResourceLimits;
  remote?: boolean;
  requireToken?: boolean;
  visualAnnotation?: boolean;
  onActivity?: (renew: boolean) => boolean;
  getExpiresAt?: () => number | undefined;
};

const LOCAL_PREVIEW_TOKEN_QUERY_PARAM = PREVIEW_ACCESS_TOKEN_QUERY_PARAM;
const LOCAL_PREVIEW_TOKEN_COOKIE = PREVIEW_ACCESS_TOKEN_COOKIE;
// All local preview ports share a browser cookie jar. Accept a bounded jar
// larger than Node's default 16 KiB before filtering it for this endpoint.
const LOCAL_PREVIEW_MAX_HEADER_BYTES = 1024 * 1024;
const LOCAL_PREVIEW_BIND_ATTEMPTS = 8;
const GZIP_MIN_BYTES = 1024;
const WS_BACKPRESSURE_HIGH_WATER_BYTES = 1024 * 1024;

const ignoreStreamError = (): void => {};

const listenLoopback = (
  server: http.Server,
  host: '127.0.0.1' | '::1',
  port: number
): Promise<number> =>
  new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Local preview proxy did not bind to a TCP port.'));
        return;
      }
      resolve(address.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen({ host, port, ...(host === '::1' ? { ipv6Only: true } : {}) });
    } catch (error) {
      server.off('error', onError);
      server.off('listening', onListening);
      reject(error);
    }
  });

const closeListeningServer = (server: http.Server): Promise<void> =>
  server.listening
    ? new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
    : Promise.resolve();

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

const combinePortAndCleanupErrors = (error: unknown, cleanupError: unknown): AggregateError =>
  new AggregateError([error, cleanupError], 'Preview port retry cleanup failed', { cause: error });

const throwCleanupFailures = (results: PromiseSettledResult<unknown>[]): void => {
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : []
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Preview cleanup failed');
};

// Cookies ignore ports: each loopback listener needs its own name so opening
// another Session cannot replace the credential for an existing module graph.
const tokenCookieName = (record: LocalPreviewProxyRecord): string =>
  record.remote
    ? LOCAL_PREVIEW_TOKEN_COOKIE
    : `${LOCAL_PREVIEW_TOKEN_COOKIE}_${record.cookieScope}`;

const appCookiePrefix = (record: LocalPreviewProxyRecord): string =>
  `lody_app_${record.cookieScope}_`;

const toUrlHost = (host: string): string => (host.includes(':') ? `[${host}]` : host);

const buildLocalOrigin = (target: PreviewTarget): URL =>
  new URL(`${target.protocol}://${toUrlHost(target.host)}:${target.port}`);

const buildLocalViewerUrl = (
  path: string | undefined,
  proxyOrigin: URL,
  token: string,
  requireToken: boolean
): string => {
  const url = new URL(path ?? '/', proxyOrigin);
  if (!requireToken) {
    return url.toString();
  }
  return setPreviewQueryParamInUrl(url, LOCAL_PREVIEW_TOKEN_QUERY_PARAM, token).toString();
};

const headerString = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value.join(', ') : value;

const resolveResourceLimits = (
  limits: PreviewResourceLimits | undefined
): PreviewResourceLimits => ({
  ...DEFAULT_PREVIEW_RESOURCE_LIMITS,
  ...(limits ?? {}),
});

const sameTargetOrigin = (left: PreviewTarget, right: PreviewTarget): boolean =>
  left.protocol === right.protocol && left.host === right.host && left.port === right.port;

const incomingHeadersToEntries = (headers: IncomingHttpHeaders): HeaderEntry[] => {
  const entries: HeaderEntry[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      entries.push([name, value]);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        entries.push([name, item]);
      }
    }
  }
  return entries;
};

const parseCookieHeader = (value: string | undefined): Map<string, string> => {
  const cookies = new Map<string, string>();
  if (!value) {
    return cookies;
  }
  for (const part of value.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const rawValue = part.slice(index + 1).trim();
    if (!name) {
      continue;
    }
    cookies.set(name, rawValue);
  }
  return cookies;
};

const rawDataToBuffer = (value: RawData): Buffer => {
  if (Array.isArray(value)) return Buffer.concat(value.map((chunk) => Buffer.from(chunk)));
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
};

const WEBSOCKET_CLOSE_CODE_NO_STATUS = 1005;
const WEBSOCKET_CLOSE_CODE_ABNORMAL = 1006;

const isSendableWebSocketCloseCode = (code: number): boolean =>
  (code >= 1000 &&
    code <= 1014 &&
    code !== 1004 &&
    code !== WEBSOCKET_CLOSE_CODE_NO_STATUS &&
    code !== WEBSOCKET_CLOSE_CODE_ABNORMAL) ||
  (code >= 3000 && code <= 4999);

/**
 * Mirrors a close observed on one side of the proxy onto the other side.
 *
 * RFC 6455 section 7.4.1 reserves 1005 and 1006 for local observation, so neither may
 * appear in a Close frame; `ws` throws synchronously when asked to send one, which
 * would take down the whole CLI from a TCP callback. Reproduce the observed shape
 * instead of a status code: an empty Close frame makes the peer observe 1005, and
 * destroying the connection makes it observe 1006.
 */
const mirrorWebSocketClose = (peer: LocalWebSocket, code: number, reason: Buffer): void => {
  if (peer.readyState === LocalWebSocket.CLOSING || peer.readyState === LocalWebSocket.CLOSED) {
    return;
  }
  if (code === WEBSOCKET_CLOSE_CODE_ABNORMAL) {
    peer.terminate();
    return;
  }
  if (code === WEBSOCKET_CLOSE_CODE_NO_STATUS) {
    peer.close();
    return;
  }
  if (!isSendableWebSocketCloseCode(code)) {
    peer.close(1011, 'Local preview WebSocket closed with an unsendable status code');
    return;
  }
  peer.close(code, reason.toString('utf8'));
};

export class LocalPreviewProxyManager {
  private readonly records = new Map<SessionId, LocalPreviewProxyRecord>();

  constructor(private readonly deps: LocalPreviewProxyManagerDeps) {}

  bindViewerOrigin(sessionId: SessionId, origin: string): SessionPreviewEndpoint {
    const record = this.records.get(sessionId);
    if (!record || !record.active || !record.remote) {
      throw new Error('Remote preview endpoint is not active.');
    }
    const viewer = new URL(origin);
    if (
      viewer.protocol !== 'https:' ||
      viewer.username ||
      viewer.password ||
      viewer.port ||
      !/^[a-z0-9-]+\.trycloudflare\.com$/.test(viewer.hostname) ||
      viewer.pathname !== '/' ||
      viewer.search ||
      viewer.hash
    ) {
      throw new Error('Invalid Quick Tunnel origin.');
    }
    record.proxyOrigin = viewer;
    record.endpoint = {
      ...record.endpoint,
      kind: 'quick-tunnel',
      viewerUrl: buildLocalViewerUrl(
        record.endpoint.target?.path,
        viewer,
        record.token,
        record.requireToken
      ),
    };
    return record.endpoint;
  }

  async acquire(options: AcquireLocalPreviewEndpointOptions): Promise<SessionPreviewEndpoint> {
    const requireToken = options.requireToken ?? true;
    const existing = this.records.get(options.sessionId);
    if (
      existing &&
      existing.requireToken === requireToken &&
      existing.endpoint.target &&
      sameTargetOrigin(existing.endpoint.target, options.target)
    ) {
      existing.endpoint = {
        ...existing.endpoint,
        viewerUrl: buildLocalViewerUrl(
          options.target.path,
          existing.proxyOrigin,
          existing.token,
          existing.requireToken
        ),
        target: options.target,
        shareUrl: options.shareUrl ?? existing.endpoint.shareUrl,
        capabilities: {
          ...existing.endpoint.capabilities,
          shareable: Boolean(options.shareUrl ?? existing.endpoint.shareUrl),
        },
      };
      return existing.endpoint;
    }
    if (existing) {
      await this.closeRecord(options.sessionId, existing, 'Preview target changed');
    }

    const record = await this.createRecord(options);
    this.records.set(options.sessionId, record);
    return record.endpoint;
  }

  async release(sessionId: SessionId, endpointId: string): Promise<void> {
    const record = this.records.get(sessionId);
    if (!record || record.endpoint.endpointId !== endpointId) {
      return;
    }
    await this.closeRecord(sessionId, record, 'Preview endpoint released');
  }

  getSessionTarget(sessionId: SessionId): PreviewTarget | undefined {
    return this.records.get(sessionId)?.endpoint.target;
  }

  async closeSession(sessionId: SessionId, reason: string): Promise<void> {
    const record = this.records.get(sessionId);
    if (record) {
      await this.closeRecord(sessionId, record, reason);
    }
  }

  async closeAll(reason: string): Promise<void> {
    const entries = [...this.records.entries()];
    const results = await Promise.allSettled(
      entries.map(async ([sessionId, record]) => {
        await this.closeRecord(sessionId, record, reason);
      })
    );
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        'Preview cleanup failed'
      );
  }

  private async createRecord(
    options: AcquireLocalPreviewEndpointOptions
  ): Promise<LocalPreviewProxyRecord> {
    const endpointId = options.endpointId ?? randomUUID();
    const token = randomBytes(32).toString('base64url');
    const requireToken = options.requireToken ?? true;
    const localOrigin = buildLocalOrigin(options.target);
    // Session and target origin are stable across endpoint replacement. Include
    // both to keep concurrent Sessions and distinct applications separate.
    const cookieScope = options.remote
      ? endpointId
      : createHash('sha256')
          .update(JSON.stringify([options.sessionId, localOrigin.origin]))
          .digest('hex')
          .slice(0, 32);
    const transport = createPreviewTargetTransport(options.target, options.connectionAddress);
    const resourceLimits = resolveResourceLimits(options.resourceLimits);
    const server = http.createServer(
      options.remote ? {} : { maxHeaderSize: LOCAL_PREVIEW_MAX_HEADER_BYTES }
    );
    const ipv6Server = options.remote
      ? undefined
      : http.createServer({
          maxHeaderSize: LOCAL_PREVIEW_MAX_HEADER_BYTES,
        });
    const servers = ipv6Server ? [server, ipv6Server] : [server];
    const webSocketServer = new WebSocketServer({
      noServer: true,
      maxPayload: resourceLimits.maxRequestBodyBytes,
    });
    const sockets = new Set<Socket>();
    for (const listener of servers) {
      listener.on('connection', (socket) => {
        socket.setNoDelay(true);
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
    }
    const recordRef: { current: LocalPreviewProxyRecord | null } = { current: null };

    const handleRequest: http.RequestListener = (request, response) => {
      for (const [name, value] of applyPreviewEmbeddingHeaders(new Headers()))
        response.setHeader(name, value);
      const record = recordRef.current;
      if (!record) {
        response
          .writeHead(503, { 'cache-control': 'no-store' })
          .end('Preview endpoint is not ready.');
        return;
      }
      void this.handleHttpRequest(record, resourceLimits, request, response).catch((error) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        response.writeHead(502, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        });
        response.end(`Preview proxy error: ${formatErrorMessage(error)}`);
      });
    };

    const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const record = recordRef.current;
      if (!record) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      void this.handleWebSocketUpgrade(record, resourceLimits, request, socket, head).catch(
        (error) => {
          this.deps.logger.debug(`Preview WebSocket upgrade failed: ${formatErrorMessage(error)}`);
          socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        }
      );
    };
    for (const listener of servers) {
      listener.on('request', handleRequest);
      listener.on('upgrade', handleUpgrade);
    }

    const listen = this.deps.listen ?? listenLoopback;
    const port = await (async () => {
      for (let attempt = 0; attempt < LOCAL_PREVIEW_BIND_ATTEMPTS; attempt += 1) {
        const requestedPort =
          !options.remote && attempt === 0 ? (this.deps.initialLocalPort ?? 0) : 0;
        const candidate = await listen(server, '127.0.0.1', requestedPort);
        if (!ipv6Server) return candidate;
        try {
          await listen(ipv6Server, '::1', candidate);
          return candidate;
        } catch (error) {
          const code = errorCode(error);
          if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return candidate;
          // The viewer URL is not published yet. Drop any pre-ready sockets
          // before releasing IPv4 so a collision cannot hold the retry open.
          for (const socket of sockets) socket.destroy();
          try {
            await closeListeningServer(server);
          } catch (cleanupError) {
            throw combinePortAndCleanupErrors(error, cleanupError);
          }
          if (code !== 'EADDRINUSE' || attempt === LOCAL_PREVIEW_BIND_ATTEMPTS - 1) throw error;
        }
      }
      throw new Error('Preview listener binding exhausted its attempts.');
    })().catch(async (error: unknown) => {
      for (const socket of sockets) socket.destroy();
      webSocketServer.close();
      const results = await Promise.allSettled([
        transport.destroy(),
        ...servers.map(closeListeningServer),
      ]);
      const cleanupErrors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      );
      if (cleanupErrors.length) {
        throw new AggregateError(
          [error, ...cleanupErrors],
          'Preview listener setup and cleanup failed',
          { cause: error }
        );
      }
      throw error;
    });

    // Chromium gives each localhost subdomain its own partitioned-cookie
    // quota. Keep local Sessions isolated even when one app fills its jar.
    const viewerHost = options.remote ? '127.0.0.1' : `lody-${cookieScope}.localhost`;
    const proxyOrigin = new URL(`http://${viewerHost}:${port}`);
    const now = Math.round(this.deps.now?.() ?? getServerNow());
    const endpoint: SessionPreviewEndpoint = {
      endpointId,
      kind: 'local-proxy',
      viewerUrl: buildLocalViewerUrl(options.target.path, proxyOrigin, token, requireToken),
      ...(options.shareUrl ? { shareUrl: options.shareUrl } : {}),
      target: options.target,
      capabilities: {
        visualAnnotation: options.visualAnnotation ?? true,
        shareable: Boolean(options.shareUrl),
      },
      createdAt: now,
    };
    const record: LocalPreviewProxyRecord = {
      transport,
      endpoint,
      token,
      cookieScope,
      active: true,
      remote: options.remote ?? false,
      requireToken,
      visualAnnotation: options.visualAnnotation ?? true,
      onActivity: options.onActivity,
      getExpiresAt: options.getExpiresAt,
      sockets,
      requests: new Set(),
      upstreamSockets: new Set(),
      proxyOrigin,
      localOrigin,
      servers,
      webSocketServer,
    };
    recordRef.current = record;
    return record;
  }

  private handleHealthRequest(
    record: LocalPreviewProxyRecord,
    request: IncomingMessage,
    response: ServerResponse
  ): void {
    const baseHeaders: Record<string, string> = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'content-type, x-lody-preview-probe',
      'access-control-max-age': '600',
      'cache-control': 'no-store',
    };
    const method = request.method ?? 'GET';
    if (method === 'OPTIONS') {
      response.writeHead(204, baseHeaders).end();
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      response.writeHead(405, baseHeaders).end();
      return;
    }
    if (!record.active) {
      response.writeHead(410, {
        ...baseHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      response.end(JSON.stringify({ ok: false, reason: 'closed' }));
      return;
    }
    if (record.requireToken && !this.isAuthorized(record, request)) {
      response.writeHead(403, {
        ...baseHeaders,
        'content-type': 'text/plain; charset=utf-8',
      });
      response.end('Preview endpoint token is missing or invalid.');
      return;
    }
    const incoming = new URL(request.url ?? PREVIEW_HEALTH_PATH, record.proxyOrigin);
    const renew =
      incoming.searchParams.get('renew') === '1' && request.headers[PREVIEW_PROBE_HEADER] !== '1';
    if (record.onActivity?.(renew) === false) {
      response.writeHead(410, {
        ...baseHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      response.end(JSON.stringify({ ok: false, reason: 'expired' }));
      return;
    }
    const okHeaders: Record<string, string> = {
      ...baseHeaders,
      [PREVIEW_PROXY_RESPONSE_HEADER]: PREVIEW_PROXY_RESPONSE_VERSION,
    };
    if (method === 'HEAD') {
      response.writeHead(200, okHeaders).end();
      return;
    }
    const expiresAt = record.getExpiresAt?.();
    response.writeHead(200, {
      ...okHeaders,
      'content-type': 'application/json; charset=utf-8',
    });
    response.end(
      JSON.stringify({
        ok: true,
        endpointId: record.endpoint.endpointId,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      })
    );
  }

  private async handleHttpRequest(
    record: LocalPreviewProxyRecord,
    resourceLimits: PreviewResourceLimits,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const rawUrl = request.url ?? '/';
    const pathOnly = rawUrl.split('?', 1)[0];
    if (pathOnly === PREVIEW_HEALTH_PATH) {
      this.handleHealthRequest(record, request, response);
      return;
    }

    const authorizedByQuery = this.isAuthorized(record, request, { queryOnly: true });
    if (
      (!authorizedByQuery && !this.isAuthorized(record, request)) ||
      record.onActivity?.(request.headers[PREVIEW_PROBE_HEADER] !== '1') === false
    ) {
      response.writeHead(403, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end('Preview endpoint token is missing or invalid.');
      return;
    }

    const requestUrl = this.resolveProxyRequestUrl(record, request);
    if (record.requests.size + record.upstreamSockets.size >= 200) {
      response
        .writeHead(429, { 'cache-control': 'no-store' })
        .end('Preview concurrent request limit exceeded.');
      return;
    }
    const headers = buildLocalPreviewRequestHeaders(incomingHeadersToEntries(request.headers), {
      localOrigin: record.localOrigin,
      previewOrigin: record.proxyOrigin,
      localPreviewTokenQueryParam: LOCAL_PREVIEW_TOKEN_QUERY_PARAM,
      visualAnnotation: record.visualAnnotation,
    });
    const appCookies = rewritePreviewRequestCookies(
      request.headers.cookie,
      appCookiePrefix(record)
    );
    if (appCookies) headers.set('cookie', appCookies);
    const method = request.method ?? 'GET';
    const controller = new AbortController();
    record.requests.add(controller);
    const cancel = () => {
      if (!response.writableFinished) controller.abort(new Error('Preview viewer disconnected'));
    };
    response.once('close', cancel);
    const timeout = setTimeout(
      () => controller.abort(new Error('Local preview proxy request timed out')),
      resourceLimits.maxRequestDurationMs
    );
    timeout.unref?.();
    const abortRequest = () => request.destroy();
    controller.signal.addEventListener('abort', abortRequest, { once: true });
    try {
      const body =
        method === 'GET' || method === 'HEAD'
          ? undefined
          : await this.readRequestBody(request, resourceLimits.maxRequestBodyBytes);
      const upstreamRes = await record.transport.request(requestUrl, {
        method,
        headers: [...headers.entries()],
        body,
        signal: controller.signal,
      });
      const upstreamContentType = headerString(upstreamRes.headers['content-type']);
      if (record.remote && upstreamContentType?.toLowerCase().includes('text/event-stream')) {
        upstreamRes.destroy();
        throw new Error(
          'Quick Tunnels do not support Server-Sent Events. Use local preview for this endpoint.'
        );
      }

      const statusCode = upstreamRes.statusCode ?? 502;
      const statusMessage = upstreamRes.statusMessage;
      const viewerAcceptsGzip = clientAcceptsGzip(headerString(request.headers['accept-encoding']));

      if (
        record.visualAnnotation &&
        isInjectableHtmlStatusAndHeaders(statusCode, upstreamContentType, method)
      ) {
        const rawBody = await this.readIncomingBodyWithinLimit(
          upstreamRes,
          resourceLimits.maxResponseBodyBytes,
          controller.signal
        );
        const upstreamEncoding = headerString(upstreamRes.headers['content-encoding']);
        const injected = await injectVisualAnnotationIntoHtmlBuffer(
          rawBody,
          upstreamEncoding,
          resourceLimits.maxResponseBodyBytes
        );
        const shouldGzipHtml =
          record.remote &&
          !injected.keepOriginalEncoding &&
          viewerAcceptsGzip &&
          injected.body.byteLength >= GZIP_MIN_BYTES;
        const finalBody = shouldGzipHtml ? gzipSync(injected.body, { level: 1 }) : injected.body;
        const entries = incomingHeadersToResponseEntries(upstreamRes.headers, {
          requestUrl,
          previewOrigin: record.proxyOrigin,
          stripEncodingAndLength: !injected.keepOriginalEncoding,
        }).filter(([name]) => {
          const lower = name.toLowerCase();
          if (
            lower === 'etag' ||
            lower === 'last-modified' ||
            lower === VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER
          ) {
            return false;
          }
          if (
            injected.runtimeInjected &&
            (lower === 'content-security-policy' || lower === 'content-security-policy-report-only')
          ) {
            return false;
          }
          return true;
        });
        if (!injected.keepOriginalEncoding) {
          entries.push(['content-length', String(finalBody.byteLength)]);
        }
        if (shouldGzipHtml) {
          entries.push(['content-encoding', 'gzip']);
        }
        if (injected.runtimeInjected) {
          entries.push([
            VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER,
            VISUAL_ANNOTATION_RUNTIME_RESPONSE_VERSION,
          ]);
        }
        if (!entries.some(([name]) => name.toLowerCase() === 'content-type')) {
          entries.push(['content-type', 'text/html; charset=utf-8']);
        }
        const responseHeaders = this.buildResponseHeaders(record, entries, {
          setTokenCookie: authorizedByQuery,
          isInjectedHtml: true,
          addVaryAcceptEncoding: shouldGzipHtml,
        });
        response.writeHead(statusCode, statusMessage, responseHeaders);
        response.end(finalBody);
        return;
      }

      const bodyless =
        method === 'HEAD' ||
        statusCode === 204 ||
        statusCode === 205 ||
        statusCode === 304 ||
        (statusCode >= 100 && statusCode < 200);
      const upstreamEncoding = headerString(upstreamRes.headers['content-encoding']);
      const upstreamContentLengthRaw = headerString(upstreamRes.headers['content-length']);
      const upstreamContentLength =
        upstreamContentLengthRaw !== undefined && /^\d+$/.test(upstreamContentLengthRaw.trim())
          ? Number.parseInt(upstreamContentLengthRaw.trim(), 10)
          : undefined;
      const isRangeExchange = request.headers.range !== undefined || statusCode === 206;
      const shouldGzipStream =
        record.remote &&
        !bodyless &&
        !isRangeExchange &&
        !upstreamEncoding &&
        viewerAcceptsGzip &&
        isCompressibleContentType(upstreamContentType) &&
        (upstreamContentLength === undefined || upstreamContentLength >= GZIP_MIN_BYTES);

      const entries = incomingHeadersToResponseEntries(upstreamRes.headers, {
        requestUrl,
        previewOrigin: record.proxyOrigin,
        stripEncodingAndLength: shouldGzipStream,
      });
      if (shouldGzipStream) {
        entries.push(['content-encoding', 'gzip']);
      }
      const responseHeaders = this.buildResponseHeaders(record, entries, {
        setTokenCookie: authorizedByQuery,
        isInjectedHtml: false,
        addVaryAcceptEncoding: shouldGzipStream,
      });
      response.writeHead(statusCode, statusMessage, responseHeaders);
      if (bodyless) {
        upstreamRes.resume();
        response.end();
        return;
      }
      await this.streamUpstreamBody(
        response,
        upstreamRes,
        resourceLimits.maxResponseBodyBytes,
        shouldGzipStream,
        controller.signal
      );
    } finally {
      clearTimeout(timeout);
      record.requests.delete(controller);
      controller.signal.removeEventListener('abort', abortRequest);
      response.off('close', cancel);
    }
  }

  private async handleWebSocketUpgrade(
    record: LocalPreviewProxyRecord,
    limits: PreviewResourceLimits,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    if (!this.isAuthorized(record, request) || record.onActivity?.(true) === false) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const targetUrl = this.resolveProxyRequestUrl(record, request);
    if (record.requests.size + record.upstreamSockets.size >= 200) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    const headers = buildLocalPreviewRequestHeaders(incomingHeadersToEntries(request.headers), {
      localOrigin: record.localOrigin,
      previewOrigin: record.proxyOrigin,
      localPreviewTokenQueryParam: LOCAL_PREVIEW_TOKEN_QUERY_PARAM,
      visualAnnotation: false,
    });
    const appCookies = rewritePreviewRequestCookies(
      request.headers.cookie,
      appCookiePrefix(record)
    );
    const webSocketHeaders = Object.fromEntries(stripLocalWebSocketHeaders([...headers.entries()]));
    if (appCookies) webSocketHeaders.cookie = appCookies;
    const upstream = new LocalWebSocket(
      buildLocalWebSocketUrl(record.localOrigin, `${targetUrl.pathname}${targetUrl.search}`),
      this.getWebSocketProtocols(request),
      {
        lookup: record.transport.lookup,
        headers: webSocketHeaders,
        maxPayload: limits.maxResponseBodyBytes,
        handshakeTimeout: Math.min(limits.maxRequestDurationMs, 10_000),
      }
    );
    record.upstreamSockets.add(upstream);
    upstream.once('close', () => record.upstreamSockets.delete(upstream));
    const cancel = () => upstream.terminate();
    socket.once('close', cancel);
    // Do not acknowledge the viewer before the actual upstream accepts its protocol.
    // Pause the upstream while awaiting the browser handshake so early frames are not lost.
    await new Promise<void>((resolve, reject) => {
      upstream.once('open', () => {
        upstream.pause();
        resolve();
      });
      upstream.on('error', reject);
      upstream.once('close', () => reject(new Error('Preview WebSocket closed during handshake')));
    });
    if (!record.active || socket.destroyed) {
      upstream.terminate();
      return;
    }
    if (upstream.protocol) request.headers['sec-websocket-protocol'] = upstream.protocol;
    else delete request.headers['sec-websocket-protocol'];
    record.webSocketServer.handleUpgrade(request, socket, head, (browser) => {
      socket.off('close', cancel);
      const forward = (source: LocalWebSocket, peer: LocalWebSocket) => {
        let paused = false;
        source.on('message', (data, isBinary) => {
          if (record.onActivity?.(true) === false) {
            source.terminate();
            peer.terminate();
            return;
          }
          if (peer.readyState !== LocalWebSocket.OPEN) return;
          if (!paused && peer.bufferedAmount >= WS_BACKPRESSURE_HIGH_WATER_BYTES) {
            paused = true;
            source.pause();
          }
          peer.send(rawDataToBuffer(data), { binary: isBinary }, (error) => {
            if (error) {
              source.terminate();
              peer.terminate();
              return;
            }
            if (
              paused &&
              peer.bufferedAmount < WS_BACKPRESSURE_HIGH_WATER_BYTES &&
              source.readyState === LocalWebSocket.OPEN
            ) {
              paused = false;
              source.resume();
            }
          });
        });
        source.on('close', (code, reason) => mirrorWebSocketClose(peer, code, reason));
        // ws emits close after error; close owns propagation of 1005/1006.
        source.on('error', (error) => {
          this.deps.logger.debug(`Preview WebSocket failed: ${formatErrorMessage(error)}`);
        });
      };
      forward(browser, upstream);
      forward(upstream, browser);
      upstream.resume();
    });
  }

  private resolveProxyRequestUrl(record: LocalPreviewProxyRecord, request: IncomingMessage): URL {
    assertRelativePreviewPath(request.url ?? '/');
    const incoming = new URL(request.url ?? '/', record.proxyOrigin);
    incoming.search = removePreviewQueryParamFromSearch(
      incoming.search,
      LOCAL_PREVIEW_TOKEN_QUERY_PARAM
    );
    return new URL(`${incoming.pathname}${incoming.search}${incoming.hash}`, record.localOrigin);
  }

  private isAuthorized(
    record: LocalPreviewProxyRecord,
    request: IncomingMessage,
    options?: { queryOnly?: boolean }
  ): boolean {
    if (!record.active) return false;
    if (!record.requireToken) {
      return !options?.queryOnly;
    }
    const incoming = new URL(request.url ?? '/', record.proxyOrigin);
    if (incoming.searchParams.get(LOCAL_PREVIEW_TOKEN_QUERY_PARAM) === record.token) {
      return true;
    }
    if (options?.queryOnly) {
      return false;
    }
    if (parseCookieHeader(request.headers.cookie).get(tokenCookieName(record)) === record.token) {
      return true;
    }
    if (this.isAuthorizedByTokenReferer(record, request)) {
      return true;
    }
    return false;
  }

  private isAuthorizedByTokenReferer(
    record: LocalPreviewProxyRecord,
    request: IncomingMessage
  ): boolean {
    const referer = request.headers.referer;
    if (typeof referer !== 'string') {
      return false;
    }

    try {
      const refererUrl = new URL(referer);
      return (
        refererUrl.origin === record.proxyOrigin.origin &&
        refererUrl.searchParams.get(LOCAL_PREVIEW_TOKEN_QUERY_PARAM) === record.token
      );
    } catch {
      return false;
    }
  }

  private buildResponseHeaders(
    record: LocalPreviewProxyRecord,
    headers: HeaderEntry[],
    options: {
      setTokenCookie: boolean;
      isInjectedHtml: boolean;
      addVaryAcceptEncoding: boolean;
    }
  ): Record<string, string | string[]> {
    const cookies = headers
      .filter(([name]) => name.toLowerCase() === 'set-cookie')
      .map(([, value]) => rewritePreviewSetCookie(value, appCookiePrefix(record)))
      .filter((value): value is string => value !== null);
    const upstreamCacheControl = headers.find(
      ([name]) => name.toLowerCase() === 'cache-control'
    )?.[1];
    const sanitized = sanitizePreviewProxyResponseHeaders(headers).filter(
      ([name]) =>
        ![
          'set-cookie',
          'cache-control',
          'cross-origin-embedder-policy',
          'cross-origin-resource-policy',
        ].includes(name.toLowerCase())
    );
    const cacheControl = normalizePreviewCacheControl(upstreamCacheControl, {
      isRemote: record.remote,
      isInjectedHtml: options.isInjectedHtml,
    });
    if (cacheControl !== undefined) {
      sanitized.push(['cache-control', cacheControl]);
    }
    if (options.addVaryAcceptEncoding) {
      const existingVaryIndex = sanitized.findIndex(([name]) => name.toLowerCase() === 'vary');
      if (existingVaryIndex >= 0) {
        const currentVary = sanitized[existingVaryIndex]?.[1] ?? '';
        const varyTokens = currentVary
          .split(',')
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean);
        if (!varyTokens.includes('*') && !varyTokens.includes('accept-encoding')) {
          sanitized[existingVaryIndex] = [
            'vary',
            currentVary ? `${currentVary}, Accept-Encoding` : 'Accept-Encoding',
          ];
        }
      } else {
        sanitized.push(['vary', 'Accept-Encoding']);
      }
    }
    sanitized.push(...applyPreviewEmbeddingHeaders(new Headers()).entries());
    // Reissue the capability after app cookies when token auth is enabled: under
    // Chromium quota pressure the app session may be evicted while preview loads.
    if (record.requireToken && (options.setTokenCookie || cookies.length > 0)) {
      cookies.push(
        `${tokenCookieName(record)}=${encodeURIComponent(
          record.token
        )}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`
      );
    }
    const outgoing: Record<string, string | string[]> = {};
    for (const [rawName, value] of sanitized) {
      const name = rawName.toLowerCase();
      const existing = outgoing[name];
      if (existing === undefined) {
        outgoing[name] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        outgoing[name] = [existing, value];
      }
    }
    if (cookies.length > 0) {
      outgoing['set-cookie'] = cookies;
    }
    return outgoing;
  }

  private async readRequestBody(
    request: IncomingMessage,
    maxRequestBodyBytes: number
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxRequestBodyBytes) {
        throw new Error(`Preview request body exceeds ${maxRequestBodyBytes} byte limit`);
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, total);
  }

  private async readIncomingBodyWithinLimit(
    upstreamRes: IncomingMessage,
    maxResponseBodyBytes: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      if (signal.aborted) {
        upstreamRes.destroy();
        reject(signal.reason ?? new Error('Preview upstream read aborted'));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const finish = (error?: Error, result?: Buffer) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        upstreamRes.off('data', onData);
        upstreamRes.off('end', onEnd);
        upstreamRes.off('error', onError);
        upstreamRes.off('aborted', onAborted);
        if (error) {
          upstreamRes.on('error', ignoreStreamError);
          upstreamRes.destroy();
          reject(error);
        } else {
          resolve(result ?? Buffer.alloc(0));
        }
      };
      const onAbort = () =>
        finish(
          signal.reason instanceof Error ? signal.reason : new Error('Preview request aborted')
        );
      const onData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxResponseBodyBytes) {
          finish(new Error(`Preview response exceeds ${maxResponseBodyBytes} byte limit`));
          return;
        }
        chunks.push(buf);
      };
      const onEnd = () => {
        if (!upstreamRes.complete) {
          finish(new Error('Preview upstream response ended prematurely'));
          return;
        }
        finish(undefined, chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total));
      };
      const onError = (error: Error) => finish(error);
      const onAborted = () => finish(new Error('Preview upstream response aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      upstreamRes.on('data', onData);
      upstreamRes.on('end', onEnd);
      upstreamRes.on('error', onError);
      upstreamRes.on('aborted', onAborted);
    });
  }

  private async streamUpstreamBody(
    response: ServerResponse,
    upstreamRes: IncomingMessage,
    maxResponseBodyBytes: number,
    compressGzip: boolean,
    signal: AbortSignal
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        upstreamRes.destroy();
        reject(signal.reason ?? new Error('Preview response stream aborted'));
        return;
      }
      const gzip = compressGzip
        ? createGzip({ level: 1, flush: zlibConstants.Z_SYNC_FLUSH })
        : undefined;
      if (gzip) {
        gzip.pipe(response);
      }

      let total = 0;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        upstreamRes.off('data', onData);
        upstreamRes.off('end', onEnd);
        upstreamRes.off('error', onError);
        upstreamRes.off('aborted', onAborted);
        if (gzip) {
          gzip.off('drain', onDrain);
          gzip.off('error', onError);
        } else {
          response.off('drain', onDrain);
        }
        response.off('error', onError);
        response.off('close', onResponseClose);
        response.off('finish', onResponseFinish);
        if (error) {
          upstreamRes.on('error', ignoreStreamError);
          upstreamRes.destroy();
          if (gzip) {
            gzip.on('error', ignoreStreamError);
            gzip.unpipe(response);
            gzip.destroy();
          }
          reject(error);
        } else {
          resolve();
        }
      };

      const onAbort = () =>
        finish(
          signal.reason instanceof Error ? signal.reason : new Error('Preview request aborted')
        );
      const onDrain = () => {
        upstreamRes.resume();
      };
      const onData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxResponseBodyBytes) {
          finish(new Error(`Preview response exceeds ${maxResponseBodyBytes} byte limit`));
          return;
        }
        const ok = gzip ? gzip.write(buf) : response.write(buf);
        if (!ok) {
          upstreamRes.pause();
        }
      };
      const onEnd = () => {
        if (!upstreamRes.complete) {
          finish(new Error('Preview upstream response ended prematurely'));
          return;
        }
        if (gzip) {
          gzip.end();
        } else {
          response.end();
        }
      };
      const onError = (error: Error) => finish(error);
      const onAborted = () => finish(new Error('Preview upstream response aborted'));
      const onResponseFinish = () => finish();
      const onResponseClose = () => {
        if (!response.writableFinished) {
          finish(new Error('Preview viewer disconnected'));
        }
      };

      signal.addEventListener('abort', onAbort, { once: true });
      if (gzip) {
        gzip.on('drain', onDrain);
        gzip.on('error', onError);
      } else {
        response.on('drain', onDrain);
      }
      response.on('error', onError);
      response.on('close', onResponseClose);
      response.on('finish', onResponseFinish);
      upstreamRes.on('data', onData);
      upstreamRes.on('end', onEnd);
      upstreamRes.on('error', onError);
      upstreamRes.on('aborted', onAborted);
    });
  }

  private getWebSocketProtocols(request: IncomingMessage): string[] {
    const raw = request.headers['sec-websocket-protocol'];
    if (typeof raw !== 'string') {
      return [];
    }
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  private async closeRecord(
    sessionId: SessionId,
    record: LocalPreviewProxyRecord,
    reason: string
  ): Promise<void> {
    this.records.delete(sessionId);
    record.active = false;
    for (const controller of record.requests)
      controller.abort(new Error(`Preview endpoint closed: ${reason}`));
    for (const socket of record.upstreamSockets) socket.terminate();
    for (const client of record.webSocketServer.clients) {
      client.terminate();
    }
    for (const socket of record.sockets) socket.destroy();
    record.webSocketServer.close();
    const results = await Promise.allSettled([
      record.transport.destroy(),
      ...record.servers.map(closeListeningServer),
    ]);
    throwCleanupFailures(results);
  }
}
