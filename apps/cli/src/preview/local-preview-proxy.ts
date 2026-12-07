import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'http';
import { Buffer } from 'buffer';
import { createHash, randomBytes, randomUUID } from 'crypto';
import type { Socket } from 'net';
import type { Duplex } from 'stream';
import {
  DEFAULT_PREVIEW_RESOURCE_LIMITS,
  PREVIEW_ACCESS_TOKEN_QUERY_PARAM,
  PREVIEW_ACCESS_TOKEN_COOKIE,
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
import { PREVIEW_PROBE_HEADER } from './preview-tunnel-readiness';
import { KeyedSerializer } from './keyed-serializer';
import { createPreviewTargetTransport, fetchPreviewTarget } from './preview-target-transport';
import {
  buildInjectedHtmlHeaders,
  buildLocalPreviewRequestHeaders,
  buildLocalWebSocketUrl,
  headersToEntries,
  maybeInjectVisualAnnotationRuntime,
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
  visualAnnotation: boolean;
  onActivity?: (renew: boolean) => boolean;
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
  sessionId: SessionId;
  target: PreviewTarget;
  connectionAddress?: string;
  shareUrl?: string;
  resourceLimits?: PreviewResourceLimits;
  remote?: boolean;
  visualAnnotation?: boolean;
  onActivity?: (renew: boolean) => boolean;
};

const LOCAL_PREVIEW_TOKEN_QUERY_PARAM = PREVIEW_ACCESS_TOKEN_QUERY_PARAM;
const LOCAL_PREVIEW_TOKEN_COOKIE = PREVIEW_ACCESS_TOKEN_COOKIE;
// All local preview ports share a browser cookie jar. Accept a bounded jar
// larger than Node's default 16 KiB before filtering it for this endpoint.
const LOCAL_PREVIEW_MAX_HEADER_BYTES = 1024 * 1024;
const LOCAL_PREVIEW_BIND_ATTEMPTS = 8;
const MAX_ORIGINS_PER_SESSION = 8;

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
  const failures = results.flatMap((result) => {
    if (result.status !== 'rejected') return [];
    return result.reason instanceof AggregateError ? result.reason.errors : [result.reason];
  });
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

const buildLocalViewerUrl = (path: string | undefined, proxyOrigin: URL, token: string): string =>
  setPreviewQueryParamInUrl(
    new URL(path ?? '/', proxyOrigin),
    LOCAL_PREVIEW_TOKEN_QUERY_PARAM,
    token
  ).toString();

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
  // Keyed by sessionId -> target origin so one session can preview multiple
  // loopback servers simultaneously (e.g. multiple Browser tabs on different ports).
  private readonly records = new Map<SessionId, Map<string, LocalPreviewProxyRecord>>();
  private readonly endpointIndex = new Map<
    string,
    { sessionId: SessionId; originKey: string; record: LocalPreviewProxyRecord }
  >();
  private readonly serializer = new KeyedSerializer();
  private readonly sessionGenerations = new Map<SessionId, number>();
  private globalGeneration = 0;

  constructor(private readonly deps: LocalPreviewProxyManagerDeps) {}

  private getLatestRecord(sessionId: SessionId): LocalPreviewProxyRecord | undefined {
    const sessionRecords = this.records.get(sessionId);
    if (!sessionRecords || sessionRecords.size === 0) return undefined;
    let latest: LocalPreviewProxyRecord | undefined;
    for (const record of sessionRecords.values()) {
      latest = record;
    }
    return latest;
  }

  bindViewerOrigin(sessionId: SessionId, origin: string): SessionPreviewEndpoint {
    const sessionRecords = this.records.get(sessionId);
    const record = sessionRecords
      ? [...sessionRecords.values()].reverse().find((candidate) => candidate.remote)
      : undefined;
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
      viewerUrl: buildLocalViewerUrl(record.endpoint.target?.path, viewer, record.token),
    };
    return record.endpoint;
  }

  async acquire(options: AcquireLocalPreviewEndpointOptions): Promise<SessionPreviewEndpoint> {
    const originKey = buildLocalOrigin(options.target).origin;
    const startSessionGen = this.sessionGenerations.get(options.sessionId) ?? 0;
    const startGlobalGen = this.globalGeneration;
    return await this.serializer.run(`${options.sessionId}:${originKey}`, async () => {
      if (
        (this.sessionGenerations.get(options.sessionId) ?? 0) !== startSessionGen ||
        this.globalGeneration !== startGlobalGen
      ) {
        throw new Error('Preview session closed');
      }
      let sessionRecords = this.records.get(options.sessionId);
      const existing = sessionRecords?.get(originKey);
      if (
        sessionRecords &&
        existing &&
        existing.active &&
        existing.endpoint.target &&
        sameTargetOrigin(existing.endpoint.target, options.target) &&
        existing.remote === Boolean(options.remote)
      ) {
        sessionRecords.delete(originKey);
        sessionRecords.set(originKey, existing);
        existing.endpoint = {
          ...existing.endpoint,
          viewerUrl: buildLocalViewerUrl(options.target.path, existing.proxyOrigin, existing.token),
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
        await this.closeRecord(options.sessionId, originKey, existing, 'Preview target changed');
      }

      const record = await this.createRecord(options);
      if (
        (this.sessionGenerations.get(options.sessionId) ?? 0) !== startSessionGen ||
        this.globalGeneration !== startGlobalGen
      ) {
        await this.closeRecord(options.sessionId, originKey, record, 'Preview session closed');
        throw new Error('Preview session closed');
      }
      sessionRecords = this.records.get(options.sessionId);
      if (!sessionRecords) {
        sessionRecords = new Map();
        this.records.set(options.sessionId, sessionRecords);
      }
      sessionRecords.set(originKey, record);
      this.endpointIndex.set(record.endpoint.endpointId, {
        sessionId: options.sessionId,
        originKey,
        record,
      });

      const excess: Array<[string, LocalPreviewProxyRecord]> = [];
      for (const entry of sessionRecords.entries()) {
        if (sessionRecords.size - excess.length <= MAX_ORIGINS_PER_SESSION) break;
        if (entry[0] === originKey) continue;
        excess.push(entry);
      }
      if (excess.length > 0) {
        const evicted = await Promise.allSettled(
          excess.map(([evictKey, evictRecord]) =>
            this.closeRecord(
              options.sessionId,
              evictKey,
              evictRecord,
              'Preview session origin limit reached'
            )
          )
        );
        for (const result of evicted) {
          if (result.status === 'rejected') {
            this.deps.logger.warn(
              `[LocalPreviewProxy] Failed to close evicted preview origin: ${
                result.reason instanceof Error ? result.reason.message : String(result.reason)
              }`
            );
          }
        }
      }
      return record.endpoint;
    });
  }

  async release(sessionId: SessionId, endpointId: string): Promise<void> {
    const indexed = this.endpointIndex.get(endpointId);
    if (!indexed || indexed.sessionId !== sessionId) return;
    await this.closeRecord(
      sessionId,
      indexed.originKey,
      indexed.record,
      'Preview endpoint released'
    );
  }

  getSessionTarget(sessionId: SessionId): PreviewTarget | undefined {
    return this.getLatestRecord(sessionId)?.endpoint.target;
  }

  async closeSession(sessionId: SessionId, reason: string): Promise<void> {
    this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1);
    const sessionRecords = this.records.get(sessionId);
    const entries = sessionRecords ? [...sessionRecords.entries()] : [];
    const results = await Promise.allSettled(
      entries.map(([originKey, record]) => this.closeRecord(sessionId, originKey, record, reason))
    );
    await this.serializer.drainPrefix(`${sessionId}:`);
    throwCleanupFailures(results);
  }

  async closeAll(reason: string): Promise<void> {
    this.globalGeneration += 1;
    const entries: Array<[SessionId, string, LocalPreviewProxyRecord]> = [];
    for (const [sessionId, sessionRecords] of this.records.entries()) {
      for (const [originKey, record] of sessionRecords.entries()) {
        entries.push([sessionId, originKey, record]);
      }
    }
    const results = await Promise.allSettled(
      entries.map(async ([sessionId, originKey, record]) => {
        await this.closeRecord(sessionId, originKey, record, reason);
      })
    );
    await this.serializer.drain();
    throwCleanupFailures(results);
  }

  private async createRecord(
    options: AcquireLocalPreviewEndpointOptions
  ): Promise<LocalPreviewProxyRecord> {
    const endpointId = randomUUID();
    const token = randomBytes(32).toString('base64url');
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
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
    }
    const recordRef: { current: LocalPreviewProxyRecord | null } = { current: null };

    const handleRequest: http.RequestListener = (request, response) => {
      for (const [name, value] of applyPreviewEmbeddingHeaders(new Headers()))
        response.setHeader(name, value);
      response.setHeader('cache-control', 'no-store');
      const record = recordRef.current;
      if (!record) {
        response.writeHead(503).end('Preview endpoint is not ready.');
        return;
      }
      void this.handleHttpRequest(record, resourceLimits, request, response).catch((error) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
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
        transport.dispatcher.destroy(),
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
      viewerUrl: buildLocalViewerUrl(options.target.path, proxyOrigin, token),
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
      visualAnnotation: options.visualAnnotation ?? true,
      onActivity: options.onActivity,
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

  private async handleHttpRequest(
    record: LocalPreviewProxyRecord,
    resourceLimits: PreviewResourceLimits,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const authorizedByQuery = this.isAuthorized(record, request, { queryOnly: true });
    if (
      (!authorizedByQuery && !this.isAuthorized(record, request)) ||
      record.onActivity?.(request.headers[PREVIEW_PROBE_HEADER] !== '1') === false
    ) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Preview endpoint token is missing or invalid.');
      return;
    }

    const requestUrl = this.resolveProxyRequestUrl(record, request);
    if (record.requests.size + record.upstreamSockets.size >= 200) {
      response.writeHead(429).end('Preview concurrent request limit exceeded.');
      return;
    }
    const headers = buildLocalPreviewRequestHeaders(incomingHeadersToEntries(request.headers), {
      localOrigin: record.localOrigin,
      previewOrigin: record.proxyOrigin,
      localPreviewTokenQueryParam: LOCAL_PREVIEW_TOKEN_QUERY_PARAM,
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
      const requestBody = body === undefined ? undefined : Uint8Array.from(body);
      const localResponse = await fetchPreviewTarget(requestUrl, {
        method,
        headers: [...headers.entries()],
        body: requestBody,
        redirect: 'manual',
        signal: controller.signal,
        dispatcher: record.transport.dispatcher,
      });
      if (
        record.remote &&
        localResponse.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
      ) {
        await localResponse.body?.cancel();
        throw new Error(
          'Quick Tunnels do not support Server-Sent Events. Use local preview for this endpoint.'
        );
      }
      const injectedHtml = record.visualAnnotation
        ? await maybeInjectVisualAnnotationRuntime(
            localResponse,
            method,
            resourceLimits.maxResponseBodyBytes
          )
        : null;
      if (injectedHtml) {
        const responseHeaders = this.buildResponseHeaders(
          record,
          headersToEntries(
            buildInjectedHtmlHeaders(
              localResponse.headers,
              injectedHtml.body.byteLength,
              injectedHtml.runtimeInjected
            ),
            {
              requestUrl,
              previewOrigin: record.proxyOrigin,
            }
          ),
          authorizedByQuery
        );
        response.writeHead(localResponse.status, localResponse.statusText, responseHeaders);
        response.end(injectedHtml.body);
        return;
      }

      const responseHeaders = this.buildResponseHeaders(
        record,
        headersToEntries(localResponse.headers, {
          requestUrl,
          previewOrigin: record.proxyOrigin,
        }),
        authorizedByQuery
      );
      response.writeHead(localResponse.status, localResponse.statusText, responseHeaders);
      await this.writeResponseBody(response, localResponse, resourceLimits.maxResponseBodyBytes);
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
        source.on('message', (data, isBinary) => {
          if (record.onActivity?.(true) === false) {
            source.terminate();
            peer.terminate();
            return;
          }
          if (peer.readyState !== LocalWebSocket.OPEN) return;
          source.pause();
          peer.send(rawDataToBuffer(data), { binary: isBinary }, (error) => {
            if (error) {
              source.terminate();
              peer.terminate();
            } else if (source.readyState === LocalWebSocket.OPEN) source.resume();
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
    setTokenCookie: boolean
  ): Record<string, string | string[]> {
    const cookies = headers
      .filter(([name]) => name.toLowerCase() === 'set-cookie')
      .map(([, value]) => rewritePreviewSetCookie(value, appCookiePrefix(record)))
      .filter((value): value is string => value !== null);
    const sanitized = sanitizePreviewProxyResponseHeaders(headers).filter(
      ([name]) =>
        ![
          'set-cookie',
          'cache-control',
          'cross-origin-embedder-policy',
          'cross-origin-resource-policy',
        ].includes(name.toLowerCase())
    );
    sanitized.push(['cache-control', 'no-store']);
    sanitized.push(...applyPreviewEmbeddingHeaders(new Headers()).entries());
    // Reissue the capability after app cookies: under Chromium quota pressure
    // the app session may be evicted, but the preview can still load resources.
    if (setTokenCookie || cookies.length > 0) {
      cookies.push(
        `${tokenCookieName(record)}=${encodeURIComponent(
          record.token
        )}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`
      );
    }
    return {
      ...Object.fromEntries(sanitized),
      ...(cookies.length ? { 'set-cookie': cookies } : {}),
    };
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

  private async writeResponseBody(
    response: ServerResponse,
    localResponse: Response,
    maxResponseBodyBytes: number
  ): Promise<void> {
    const reader = localResponse.body?.getReader();
    if (!reader) {
      response.end();
      return;
    }
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > maxResponseBodyBytes) {
          throw new Error(`Preview response exceeds ${maxResponseBodyBytes} byte limit`);
        }
        await new Promise<void>((resolve) => {
          response.write(Buffer.from(value), () => {
            resolve();
          });
        });
      }
      response.end();
    } catch (error) {
      // Releasing the reader lock does not stop the origin. A size-limit failure
      // must cancel the body before the outer boundary closes the viewer socket.
      await reader.cancel(error);
      throw error;
    } finally {
      reader.releaseLock();
    }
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
    originKey: string,
    record: LocalPreviewProxyRecord,
    reason: string
  ): Promise<void> {
    const sessionRecords = this.records.get(sessionId);
    if (sessionRecords?.get(originKey) === record) {
      sessionRecords.delete(originKey);
      if (sessionRecords.size === 0) {
        this.records.delete(sessionId);
      }
    }
    if (this.endpointIndex.get(record.endpoint.endpointId)?.record === record) {
      this.endpointIndex.delete(record.endpoint.endpointId);
    }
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
      record.transport.dispatcher.destroy(),
      ...record.servers.map(closeListeningServer),
    ]);
    throwCleanupFailures(results);
  }
}
