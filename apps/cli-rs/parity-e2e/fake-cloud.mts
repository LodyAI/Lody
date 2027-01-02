import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import { Readable } from 'node:stream';
import { EphemeralStore, cliReq } from './harness.mts';

const { WebSocketServer } = cliReq('ws');

const formatOffset = (value: number) => String(value).padStart(20, '0');

function encodeUvarint(value: number): Uint8Array {
  const out: number[] = [];
  let n = BigInt(value);
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) b |= 0x80;
    out.push(b);
  } while (n !== 0n);
  return Uint8Array.from(out);
}

function parseStreamOffset(offsetParam: string | null, totalBytes: number): number {
  if (!offsetParam || offsetParam === '-1') return 0;
  if (offsetParam === 'now') return totalBytes;
  const head = offsetParam.split('_')[0] ?? '';
  const parsed = Number(head);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeDsPathname(pathname: string): string {
  if (!pathname.startsWith('/ds/')) return pathname;
  const parts = pathname
    .slice('/ds/'.length)
    .split('/')
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return segment;
      }
    });
  return `/ds/${parts.join('/')}`;
}

function encodeU64LeBase64(n: bigint): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(n, 0);
  return buf.toString('base64');
}

type StreamEntry = {
  bodies: Uint8Array[];
  offsets: number[];
  totalBytes: number;
  contentType: string;
};

type SseSubscriber = {
  res: http.ServerResponse;
  cursor: number;
  isEphemeral: boolean;
};

export interface FakeCloudServer {
  readonly baseUrl: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly requests: Array<{
    method: string;
    url: string;
    convexPath?: string;
    proxiedToRr?: boolean;
    status?: number;
  }>;
  readonly streams: Map<string, StreamEntry>;
  tokenGeneration: () => number;
  isValidStreamsToken: (token: string) => boolean;
  resetState: () => void;
  appendRaw: (bucket: string, streamId: string, body: Uint8Array, ephemeral?: string) => void;
  close: () => Promise<void>;
}

export type FakeCloudHooks = {
  now?: () => number;
  /** Observe or replace raw request bytes. Return null after writing a response. */
  http?: (input: {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    url: URL;
    body: Buffer;
  }) => Promise<Buffer | null>;
  verifyConvexToken?: (token: string) => boolean;
  websocket?: (req: http.IncomingMessage, frame?: Buffer | string) => void;
  /** Return undefined to use the ordinary fake cloud's response. */
  convex?: (path: string, args: unknown, req?: http.IncomingMessage) => unknown | Promise<unknown>;
  resolveGatewayBaseUrl?: (req: http.IncomingMessage) => string | undefined;
};

export async function startFakeCloudServer(opts: {
  hooks?: FakeCloudHooks;
  workspaceId: string;
  userId: string;
  cliToken: string;
  durableStreamsUpstreamUrl?: string;
  proxyPresenceToRiverrun?: boolean;
  onAuthorizeDsRequest?: (info: {
    method: string;
    url: string;
    authorization: string | undefined;
    tokenGeneration: number;
  }) => 'allow' | 'unauthorized' | 'unavailable' | 'read_only';
  onIssueStreamsToken?: (info: { req: http.IncomingMessage; token: string; body: Buffer }) => void;
}): Promise<FakeCloudServer> {
  const streams = new Map<string, StreamEntry>();
  const uploadedImages = new Map<
    string,
    { bytes: Buffer; mimeType: string; fileName: string; sizeBytes: number }
  >();
  const uploadedFiles = new Map<
    string,
    {
      bytes: Buffer;
      mimeType: string;
      fileName: string;
      sizeBytes: number;
      sha256: string;
      textPreview: boolean;
    }
  >();
  let uploadSeq = 0;
  const longPollWaiters = new Map<string, Set<() => void>>();
  const sseSubscribers = new Map<string, Set<SseSubscriber>>();
  const upstreamAbortControllers = new Set<AbortController>();
  const requests: FakeCloudServer['requests'] = [];
  const issuedStreamsTokens = new Set<string>();
  let tokenGeneration = 0;

  const ensureStream = (key: string, contentType = 'application/octet-stream'): StreamEntry => {
    let entry = streams.get(key);
    if (!entry) {
      entry = { bodies: [], offsets: [], totalBytes: 0, contentType };
      streams.set(key, entry);
    }
    return entry;
  };

  const resolveConvexFunction = async (
    convexPath: string,
    args: unknown,
    req?: http.IncomingMessage
  ): Promise<unknown> => {
    const custom = await opts.hooks?.convex?.(
      convexPath,
      Array.isArray(args) ? args[0] : args,
      req
    );
    if (custom !== undefined) return custom;
    if (convexPath.includes('listMyWorkspacesForCliToken')) {
      return {
        valid: true,
        userId: opts.userId,
        workspaces: [
          {
            id: opts.workspaceId,
            name: 'Parity Cloud Workspace',
            slug: 'parity-cloud',
            role: 'owner',
          },
        ],
      };
    }
    if (convexPath.includes('getWorkspaceBillingEntitlementForCliToken')) {
      return {
        valid: true,
        effectivePlanTier: 'pro',
        checkoutPending: false,
      };
    }
    if (convexPath.includes('upsertMachineRegistrationFromCliToken')) {
      return {
        success: true,
        existing: true,
        sharedWithTeam: false,
      };
    }
    if (convexPath.includes('canUseMachineFromCliToken')) {
      return { allowed: true };
    }
    if (convexPath.includes('canRequestMachineFromCliToken')) {
      return { allowed: true, requesterUserId: opts.userId };
    }
    if (convexPath.includes('canDelegateMachineUseFromCliToken')) {
      return { allowed: true };
    }
    if (convexPath.includes('canRequestSessionReadFromCliToken')) {
      return { allowed: true };
    }
    if (convexPath.includes('listWorkspaceRepositoriesForCliToken')) {
      return { valid: true, repositories: [] };
    }
    if (convexPath.includes('getWorkspaceUserProfileForCliToken')) {
      return { id: opts.userId, name: 'Parity Cloud User', email: 'parity@lody.test' };
    }
    return null;
  };

  const pushToSubscribers = (key: string, entry: StreamEntry) => {
    const waiters = longPollWaiters.get(key);
    if (waiters) {
      longPollWaiters.delete(key);
      for (const wake of waiters) wake();
    }
    const subs = sseSubscribers.get(key);
    if (subs) {
      for (const sub of [...subs]) {
        if (sub.res.writableEnded || sub.res.destroyed) {
          subs.delete(sub);
          continue;
        }
        const newChunks = entry.bodies.filter((_, i) => entry.offsets[i]! >= sub.cursor);
        if (newChunks.length === 0) continue;
        for (const chunk of newChunks) {
          const b64 = Buffer.from(chunk).toString('base64');
          sub.res.write(`event: data\ndata: ${b64}\n\n`);
        }
        sub.cursor = entry.totalBytes;
        if (!sub.isEphemeral) {
          sub.res.write(
            `event: control\ndata: ${JSON.stringify({
              streamNextOffset: formatOffset(entry.totalBytes),
              upToDate: true,
            })}\n\n`
          );
        }
      }
    }
  };

  const appendToKey = (key: string, body: Uint8Array): { prev: number; next: number } => {
    const entry = ensureStream(key);
    const prev = entry.totalBytes;
    entry.bodies.push(body);
    entry.offsets.push(prev);
    entry.totalBytes += body.byteLength;
    pushToSubscribers(key, entry);
    return { prev, next: entry.totalBytes };
  };

  const collectBody = async (req: http.IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };

  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      if (url.searchParams.get('live') !== 'sse') {
        res.setHeader('Connection', 'close');
      }

      const intercepted = opts.hooks?.http
        ? await opts.hooks.http({ req, res, url, body: await collectBody(req) })
        : undefined;
      if (intercepted === null) return;
      const readBody = (request: http.IncomingMessage) =>
        intercepted === undefined ? collectBody(request) : Promise.resolve(intercepted);

      if (url.pathname === '/api/time') {
        requests.push({ method, url: req.url ?? '/' });
        const now = opts.hooks?.now?.() ?? Date.now();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ now, timestamp: now, serverTimeMs: now }));
        return;
      }

      if (url.pathname === '/api/loro-streams/token') {
        requests.push({ method, url: req.url ?? '/' });
        const rawBody = await readBody(req);
        tokenGeneration += 1;
        const issuedToken =
          tokenGeneration === 1
            ? 'parity-cloud-streams-token'
            : `parity-cloud-streams-token-g${tokenGeneration}`;
        issuedStreamsTokens.add(issuedToken);
        opts.onIssueStreamsToken?.({ req, token: issuedToken, body: rawBody });
        const gatewayBaseUrl = opts.hooks?.resolveGatewayBaseUrl?.(req) ?? baseUrl;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            token: issuedToken,
            expiresIn: 3600,
            gatewayBaseUrl,
          })
        );
        return;
      }

      if (
        url.pathname === '/api/query' ||
        url.pathname === '/api/mutation' ||
        url.pathname === '/api/action'
      ) {
        const raw = await readBody(req);
        const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
        const convexPath: string = String(body.path ?? '');
        requests.push({ method, url: url.pathname, convexPath });
        let value: unknown;
        try {
          value = await resolveConvexFunction(convexPath, body.args, req);
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'fixture_error';
          res.writeHead(560, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ status: 'error', errorMessage, errorData: { code: errorMessage } })
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', value }));
        return;
      }

      const imgUploadMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/session-images\/upload$/
      );
      if (imgUploadMatch && method === 'POST') {
        requests.push({ method, url: req.url ?? '/' });
        const ws = decodeURIComponent(imgUploadMatch[1]!);
        if (req.headers.authorization !== `Bearer ${opts.cliToken}`) {
          await readBody(req);
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const raw = await readBody(req);
        const contentType = String(req.headers['content-type'] ?? '');
        const form = await new Response(raw, {
          headers: { 'content-type': contentType },
        }).formData();
        const sessionId = String(form.get('sessionId') ?? '').trim();
        const filePart = form.get('file');
        if (!sessionId || !(filePart instanceof Blob)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_multipart' }));
          return;
        }
        const bytes = Buffer.from(await filePart.arrayBuffer());
        const fileName =
          'name' in filePart &&
          typeof (filePart as File).name === 'string' &&
          (filePart as File).name
            ? (filePart as File).name
            : 'image.png';
        const mimeType = filePart.type || 'image/png';
        uploadSeq += 1;
        const imageId = `img-fc-${uploadSeq}`;
        uploadedImages.set(`${ws}/${sessionId}/${imageId}`, {
          bytes,
          mimeType,
          fileName,
          sizeBytes: bytes.length,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            image: {
              type: 'image',
              imageId,
              mimeType,
              fileName,
              sizeBytes: bytes.length,
              storageSessionId: sessionId,
              transport: 'r2',
            },
          })
        );
        return;
      }

      const imgDownloadMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/session-images\/([^/]+)\/([^/]+)$/
      );
      if (imgDownloadMatch && method === 'GET') {
        requests.push({ method, url: req.url ?? '/' });
        if (req.headers.authorization !== `Bearer ${opts.cliToken}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const ws = decodeURIComponent(imgDownloadMatch[1]!);
        const sid = decodeURIComponent(imgDownloadMatch[2]!);
        const imageId = decodeURIComponent(imgDownloadMatch[3]!);
        const stored = uploadedImages.get(`${ws}/${sid}/${imageId}`);
        if (!stored) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'image_not_found' }));
          return;
        }
        res.writeHead(200, {
          'content-type': stored.mimeType,
          'content-length': String(stored.bytes.length),
        });
        res.end(stored.bytes);
        return;
      }

      const fileUploadMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/session-files\/upload$/
      );
      if (fileUploadMatch && method === 'POST') {
        requests.push({ method, url: req.url ?? '/' });
        const ws = decodeURIComponent(fileUploadMatch[1]!);
        if (req.headers.authorization !== `Bearer ${opts.cliToken}`) {
          await readBody(req);
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const bytes = await readBody(req);
        const sessionId = String(req.headers['x-session-id'] ?? '').trim();
        const fileName = decodeURIComponent(String(req.headers['x-file-name'] ?? 'file.bin'));
        const mimeType = String(req.headers['x-file-mime-type'] ?? 'application/octet-stream');
        const sha256 =
          String(req.headers['x-file-sha256'] ?? '').trim() ||
          crypto.createHash('sha256').update(bytes).digest('hex');
        const textPreview = String(req.headers['x-file-text-preview'] ?? 'false') === 'true';
        uploadSeq += 1;
        const fileId = `file-fc-${uploadSeq}`;
        uploadedFiles.set(`${ws}/${sessionId}/${fileId}`, {
          bytes,
          mimeType,
          fileName,
          sizeBytes: bytes.length,
          sha256,
          textPreview,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            file: {
              type: 'file',
              fileId,
              fileName,
              mimeType,
              sizeBytes: bytes.length,
              sha256,
              textPreview,
              storageSessionId: sessionId,
              transport: 'r2',
              uploadedAt: Date.now(),
            },
          })
        );
        return;
      }

      const fileDownloadMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/session-files\/([^/]+)\/([^/]+)$/
      );
      if (fileDownloadMatch && method === 'GET') {
        requests.push({ method, url: req.url ?? '/' });
        if (req.headers.authorization !== `Bearer ${opts.cliToken}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const ws = decodeURIComponent(fileDownloadMatch[1]!);
        const sid = decodeURIComponent(fileDownloadMatch[2]!);
        const fileId = decodeURIComponent(fileDownloadMatch[3]!);
        const stored = uploadedFiles.get(`${ws}/${sid}/${fileId}`);
        if (!stored) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'file_not_found' }));
          return;
        }
        res.writeHead(200, {
          'content-type': stored.mimeType,
          'content-length': String(stored.bytes.length),
        });
        res.end(stored.bytes);
        return;
      }

      if (url.pathname.startsWith('/ds/')) {
        const reqPathWithQuery = `${url.pathname}${url.search}`;
        if (opts.onAuthorizeDsRequest) {
          const authDecision = opts.onAuthorizeDsRequest({
            method,
            url: reqPathWithQuery,
            authorization:
              typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
            tokenGeneration,
          });
          if (authDecision === 'unavailable') {
            requests.push({ method, url: reqPathWithQuery, status: 503 });
            await readBody(req);
            res.writeHead(503);
            res.end();
            return;
          }
          if (authDecision === 'unauthorized') {
            requests.push({ method, url: reqPathWithQuery, status: 401 });
            await readBody(req).catch(() => {});
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
          }
          if (authDecision === 'read_only') {
            requests.push({ method, url: reqPathWithQuery, status: 403 });
            await readBody(req).catch(() => {});
            res.writeHead(403, {
              'content-type': 'application/json',
              'Stream-Error-Code': 'space_read_only',
            });
            res.end(JSON.stringify({ code: 'space_read_only', error: 'space_read_only' }));
            return;
          }
        }
        const ephemeral = url.searchParams.get('ephemeral');
        if (
          opts.durableStreamsUpstreamUrl &&
          (!ephemeral || (ephemeral === 'presence' && opts.proxyPresenceToRiverrun))
        ) {
          const upstreamUrl = `${opts.durableStreamsUpstreamUrl.replace(/\/$/, '')}${reqPathWithQuery}`;
          const reqBody =
            method === 'GET' || method === 'HEAD' || method === 'DELETE'
              ? undefined
              : await readBody(req);
          const forwardHeaders = new Headers();
          for (const key of [
            'content-type',
            'accept',
            'if-none-match',
            'stream-ttl',
            'stream-seq',
            'producer-id',
            'producer-epoch',
            'producer-seq',
          ]) {
            const val = req.headers[key];
            if (typeof val === 'string') forwardHeaders.set(key, val);
          }
          const controller = new AbortController();
          upstreamAbortControllers.add(controller);
          const onClose = () => controller.abort();
          res.on('close', onClose);
          try {
            const upstreamResp = await fetch(upstreamUrl, {
              method,
              headers: forwardHeaders,
              body: reqBody && Uint8Array.from(reqBody),
              signal: controller.signal,
            });
            requests.push({
              method,
              url: reqPathWithQuery,
              proxiedToRr: true,
              status: upstreamResp.status,
            });
            const outHeaders: Record<string, string | string[]> = {};
            upstreamResp.headers.forEach((v, k) => {
              const lower = k.toLowerCase();
              if (
                lower !== 'transfer-encoding' &&
                lower !== 'connection' &&
                lower !== 'keep-alive' &&
                lower !== 'content-length'
              ) {
                outHeaders[k] = v;
              }
            });
            if (url.searchParams.get('live') !== 'sse') {
              outHeaders['connection'] = 'close';
            }
            res.writeHead(upstreamResp.status, outHeaders);
            if (!upstreamResp.body || method === 'HEAD') {
              res.end();
              return;
            }
            const nodeReadable = Readable.fromWeb(
              upstreamResp.body as Parameters<typeof Readable.fromWeb>[0]
            );
            nodeReadable.on('error', () => {
              if (!res.writableEnded) res.end();
            });
            nodeReadable.pipe(res);
          } catch {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(502);
              res.end();
            }
          } finally {
            upstreamAbortControllers.delete(controller);
          }
          return;
        }
        const isBootstrap = url.pathname.endsWith('/bootstrap');
        const isSnapshot = url.pathname.endsWith('/snapshot');
        const rawBasePath = isBootstrap
          ? url.pathname.slice(0, -'/bootstrap'.length)
          : isSnapshot
            ? url.pathname.slice(0, -'/snapshot'.length)
            : url.pathname;
        const basePath = normalizeDsPathname(rawBasePath);
        const key = ephemeral ? `${basePath}?ephemeral=${ephemeral}` : basePath;
        requests.push({ method, url: `${url.pathname}${url.search}` });

        if (isSnapshot) {
          if (method === 'PUT' || method === 'POST') {
            await readBody(req);
            const entry = ensureStream(key);
            res.writeHead(200, { 'Stream-Next-Offset': formatOffset(entry.totalBytes) });
            res.end();
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }

        if (isBootstrap && method === 'GET') {
          const entry = ensureStream(key);
          const boundary = 'lodyparityboundary';
          const parts: Buffer[] = [];
          parts.push(
            Buffer.from(
              `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n\r\n`,
              'utf8'
            )
          );
          for (const chunk of entry.bodies) {
            parts.push(
              Buffer.from(
                `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
                'utf8'
              ),
              Buffer.from(chunk),
              Buffer.from('\r\n', 'utf8')
            );
          }
          parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
          const bodyBuf = Buffer.concat(parts);
          res.writeHead(200, {
            'Content-Type': `multipart/mixed; boundary=${boundary}`,
            'Stream-Next-Offset': formatOffset(entry.totalBytes),
            'Stream-Snapshot-Offset': '-1',
            'Stream-Up-To-Date': 'true',
          });
          res.end(bodyBuf);
          return;
        }

        if (method === 'PUT') {
          const existed = streams.has(key);
          const ctHeader = req.headers['content-type'];
          const ct =
            typeof ctHeader === 'string' && ctHeader.length > 0
              ? ctHeader
              : 'application/octet-stream';
          const entry = ensureStream(key, ct);
          if (entry.totalBytes === 0 && typeof ctHeader === 'string' && ctHeader.length > 0) {
            entry.contentType = ctHeader;
          }
          const body = await readBody(req);
          if (body.length > 0 && entry.totalBytes === 0) {
            entry.bodies.push(new Uint8Array(body));
            entry.offsets.push(0);
            entry.totalBytes = body.byteLength;
            pushToSubscribers(key, entry);
          }
          res.writeHead(existed ? 200 : 201, {
            'Content-Type': entry.contentType,
            'Stream-Next-Offset': formatOffset(entry.totalBytes),
          });
          res.end();
          return;
        }

        if (method === 'HEAD') {
          const entry = ensureStream(key);
          res.writeHead(200, {
            'Content-Type': entry.contentType,
            'Stream-Next-Offset': formatOffset(entry.totalBytes),
          });
          res.end();
          return;
        }

        if (method === 'POST') {
          const body = await readBody(req);
          const { prev, next } = appendToKey(key, new Uint8Array(body));
          res.writeHead(204, {
            'Stream-Next-Offset': formatOffset(next),
            'Stream-Prev-Offset': formatOffset(prev),
          });
          res.end();
          return;
        }

        if (method === 'GET') {
          const entry = ensureStream(key);
          if (url.searchParams.get('direction') === 'backward') {
            const beforeParam = url.searchParams.get('before');
            const limitBytesParam = url.searchParams.get('limit_bytes');
            const requestedLimit = limitBytesParam !== null ? Number(limitBytesParam) : 131_072;
            const limitBytes =
              Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 131_072;
            const requestedBefore =
              beforeParam !== null
                ? parseStreamOffset(beforeParam, entry.totalBytes)
                : entry.totalBytes;
            const endOffset = Math.min(entry.totalBytes, requestedBefore);

            const collected: Array<{
              startOffset: number;
              data: Uint8Array;
              continuesBefore: boolean;
              continuesAfter: boolean;
            }> = [];
            let usedBytes = 0;

            for (let i = entry.bodies.length - 1; i >= 0; i -= 1) {
              const chunk = entry.bodies[i]!;
              const chunkStart = entry.offsets[i]!;
              if (chunk.byteLength === 0 || chunkStart >= endOffset) continue;
              const chunkEnd = chunkStart + chunk.byteLength;
              const sliceEnd = Math.min(chunkEnd, endOffset);
              const fullSliceLen = sliceEnd - chunkStart;
              const remaining = limitBytes - usedBytes;
              if (remaining <= 0) break;

              if (fullSliceLen <= remaining) {
                collected.push({
                  startOffset: chunkStart,
                  data: chunk.subarray(0, fullSliceLen),
                  continuesBefore: false,
                  continuesAfter: sliceEnd < chunkEnd,
                });
                usedBytes += fullSliceLen;
                if (chunkStart === 0) break;
              } else if (collected.length === 0) {
                const sliceStart = sliceEnd - remaining;
                collected.push({
                  startOffset: sliceStart,
                  data: chunk.subarray(sliceStart - chunkStart, sliceEnd - chunkStart),
                  continuesBefore: sliceStart > chunkStart,
                  continuesAfter: sliceEnd < chunkEnd,
                });
                usedBytes += remaining;
                break;
              } else {
                break;
              }
            }

            collected.reverse();
            const prevOffset = collected.length > 0 ? collected[0]!.startOffset : endOffset;
            const atStart = prevOffset === 0;
            const atRetainedStart = collected.length === 0 ? true : atStart;
            const parts: Uint8Array[] = [Uint8Array.of(1)];
            for (const frame of collected) {
              const flags = (frame.continuesBefore ? 1 : 0) | (frame.continuesAfter ? 2 : 0);
              parts.push(Uint8Array.of(flags), encodeUvarint(frame.data.byteLength), frame.data);
            }
            const frameBody = Buffer.concat(parts.map((part) => Buffer.from(part)));
            res.writeHead(200, {
              'Content-Type': 'application/vnd.loro-streams.frames',
              'Stream-Prev-Offset': formatOffset(prevOffset),
              'Stream-End-Offset': formatOffset(endOffset),
              'Stream-At-Start': atStart ? 'true' : 'false',
              'Stream-At-Retained-Start': atRetainedStart ? 'true' : 'false',
            });
            res.end(frameBody);
            return;
          }

          const live = url.searchParams.get('live');
          const offsetParam = url.searchParams.get('offset');
          const startFrom = parseStreamOffset(offsetParam, entry.totalBytes);

          if (live === 'sse') {
            const isEphemeral = Boolean(ephemeral);
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              'Stream-SSE-Data-Encoding': 'base64',
              'Stream-Next-Offset': formatOffset(entry.totalBytes),
              'Stream-Content-Offset': formatOffset(startFrom),
            });
            if (isEphemeral) {
              let initial: Buffer = Buffer.alloc(0);
              if (entry.bodies.length > 0) {
                try {
                  const mergedEph = new EphemeralStore(120_000);
                  for (const b of entry.bodies) {
                    if (b.byteLength > 0) mergedEph.apply(b);
                  }
                  initial = Buffer.from(mergedEph.encodeAll());
                } catch {
                  initial = Buffer.from(entry.bodies[entry.bodies.length - 1]!);
                }
              }
              res.write(`event: bootstrap\ndata: ${initial.toString('base64')}\n\n`);
            } else {
              const missed = entry.bodies.filter((_, i) => entry.offsets[i]! >= startFrom);
              for (const chunk of missed) {
                res.write(`event: data\ndata: ${Buffer.from(chunk).toString('base64')}\n\n`);
              }
              res.write(
                `event: control\ndata: ${JSON.stringify({
                  streamNextOffset: formatOffset(entry.totalBytes),
                  upToDate: true,
                })}\n\n`
              );
            }
            const sub: SseSubscriber = { res, cursor: entry.totalBytes, isEphemeral };
            let set = sseSubscribers.get(key);
            if (!set) {
              set = new Set();
              sseSubscribers.set(key, set);
            }
            set.add(sub);
            res.once('close', () => {
              sseSubscribers.get(key)?.delete(sub);
            });
            return;
          }

          if (live === 'long-poll' && startFrom >= entry.totalBytes) {
            await new Promise<void>((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                res.off('close', finish);
                longPollWaiters.get(key)?.delete(finish);
                resolve();
              };
              const timer = setTimeout(finish, 15_000);
              let set = longPollWaiters.get(key);
              if (!set) {
                set = new Set();
                longPollWaiters.set(key, set);
              }
              set.add(finish);
              res.once('close', finish);
            });
          }

          if (res.writableEnded || res.destroyed) return;
          const slice = entry.bodies.filter((_, i) => entry.offsets[i]! >= startFrom);
          const merged = Buffer.concat(slice.map((b) => Buffer.from(b)));
          if (live === 'long-poll' && merged.byteLength === 0) {
            res.writeHead(204, {
              'Content-Type': entry.contentType,
              'Stream-Next-Offset': formatOffset(entry.totalBytes),
              'Stream-Up-To-Date': 'true',
            });
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': entry.contentType,
            'Stream-Next-Offset': formatOffset(entry.totalBytes),
            'Stream-Up-To-Date': 'true',
          });
          res.end(merged);
          return;
        }
      }

      requests.push({ method, url: req.url ?? '/' });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found', path: url.pathname }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      }
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  const wsSockets = new Set<any>();
  const syncClients = new Set<{
    refresh: (udfPaths?: ReadonlySet<string>) => Promise<void>;
  }>();

  server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '';
    opts.hooks?.websocket?.(req);
    if (/^\/api\/[^/]+\/sync(\?|$)/.test(url)) {
      wss.handleUpgrade(req, socket, head, (ws: any) => {
        wsSockets.add(ws);
        const activeQueries = new Map<number, { udfPath: string; args: unknown }>();
        let ts = 0n;
        let version = { querySet: 0, identity: 0, ts: encodeU64LeBase64(ts) };
        function transition(changes: Partial<typeof version>, modifications: unknown[] = []) {
          const endVersion = { ...version, ...changes, ts: encodeU64LeBase64(++ts) };
          ws.send(
            JSON.stringify({ type: 'Transition', startVersion: version, endVersion, modifications })
          );
          version = endVersion;
        }
        const syncClient = {
          refresh: async (udfPaths?: ReadonlySet<string>) => {
            const outMods: unknown[] = [];
            for (const [queryId, sub] of activeQueries.entries()) {
              if (udfPaths && !udfPaths.has(sub.udfPath)) continue;
              const value = await resolveConvexFunction(sub.udfPath, sub.args, req);
              outMods.push({
                type: 'QueryUpdated',
                queryId,
                value,
                logLines: [],
                journal: null,
              });
            }
            if (outMods.length > 0 && ws.readyState === ws.OPEN) {
              transition({}, outMods);
            }
          },
        };
        syncClients.add(syncClient);
        ws.on('close', () => {
          wsSockets.delete(ws);
          syncClients.delete(syncClient);
        });
        delete req.headers.authorization;
        delete req.headers.cookie;

        let pending = Promise.resolve();
        async function handleFrame(data: Buffer | string) {
          try {
            opts.hooks?.websocket?.(req, data);
            const msg = JSON.parse(data.toString('utf8'));
            if (msg.type === 'Connect') {
              requests.push({ method: 'WS', url, convexPath: 'Connect' });
              return;
            }
            if (msg.type === 'Authenticate') {
              delete req.headers.authorization;
              const user =
                msg.tokenType === 'User' &&
                typeof msg.value === 'string' &&
                opts.hooks?.verifyConvexToken?.(msg.value);
              if (msg.baseVersion !== version.identity || (!user && msg.tokenType !== 'None')) {
                ws.send(
                  JSON.stringify({
                    type: 'AuthError',
                    error: 'Invalid Convex authentication',
                    baseVersion: version.identity,
                    authUpdateAttempted: true,
                  })
                );
                return;
              }
              if (user) req.headers.authorization = `Bearer ${msg.value}`;
              transition({ identity: version.identity + 1 });
              return;
            }
            if (msg.type === 'ModifyQuerySet') {
              const outMods: any[] = [];
              for (const m of msg.modifications ?? []) {
                if (m.type === 'Add') {
                  const udfPath = String(m.udfPath ?? '');
                  activeQueries.set(m.queryId, { udfPath, args: m.args });
                  requests.push({ method: 'WS', url, convexPath: udfPath });
                  const value = await resolveConvexFunction(udfPath, m.args, req);
                  outMods.push({
                    type: 'QueryUpdated',
                    queryId: m.queryId,
                    value,
                    logLines: [],
                    journal: null,
                  });
                } else if (m.type === 'Remove') {
                  activeQueries.delete(m.queryId);
                  outMods.push({
                    type: 'QueryRemoved',
                    queryId: m.queryId,
                  });
                }
              }
              transition({ querySet: msg.newVersion ?? version.querySet + 1 }, outMods);
              return;
            }
            if (msg.type === 'Mutation') {
              const udfPath = String(msg.udfPath ?? '');
              requests.push({ method: 'WS', url, convexPath: udfPath });
              const reply = await resolveConvexFunction(udfPath, msg.args, req).then(
                (result) => ({ success: true, result }),
                (error) => ({ success: false, result: String(error) })
              );
              ws.send(
                JSON.stringify({
                  type: 'MutationResponse',
                  requestId: msg.requestId,
                  ...reply,
                  ...(reply.success ? { ts: encodeU64LeBase64(ts + 1n) } : {}),
                  logLines: [],
                })
              );
              if (reply.success) transition({});
              return;
            }
            if (msg.type === 'Action') {
              const udfPath = String(msg.udfPath ?? '');
              requests.push({ method: 'WS', url, convexPath: udfPath });
              const reply = await resolveConvexFunction(udfPath, msg.args, req).then(
                (result) => ({ success: true, result }),
                (error) => ({ success: false, result: String(error) })
              );
              ws.send(
                JSON.stringify({
                  type: 'ActionResponse',
                  requestId: msg.requestId,
                  ...reply,
                  logLines: [],
                })
              );
              return;
            }
          } catch {}
        }
        ws.on('message', (data: Buffer | string) => {
          pending = pending.then(() => handleFrame(data));
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as net.AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    workspaceId: opts.workspaceId,
    userId: opts.userId,
    requests,
    streams,
    tokenGeneration: () => tokenGeneration,
    isValidStreamsToken: (token: string) => issuedStreamsTokens.has(token),
    refreshQueries: async (udfPaths?: string[]) => {
      const filter = udfPaths && udfPaths.length > 0 ? new Set(udfPaths) : undefined;
      await Promise.all([...syncClients].map((c) => c.refresh(filter)));
    },
    resetState: () => {
      requests.length = 0;
      streams.clear();
      for (const subs of sseSubscribers.values()) {
        for (const sub of subs) {
          if (!sub.res.writableEnded) sub.res.end();
        }
      }
      sseSubscribers.clear();
      for (const waiters of longPollWaiters.values()) {
        for (const wake of waiters) wake();
      }
      longPollWaiters.clear();
    },
    appendRaw: (bucket, streamId, body, ephemeral) => {
      const base = `/ds/${encodeURIComponent(bucket)}/${encodeURIComponent(streamId)}`;
      const key = ephemeral ? `${base}?ephemeral=${ephemeral}` : base;
      appendToKey(key, body);
    },
    close: async () => {
      for (const controller of upstreamAbortControllers) {
        controller.abort();
      }
      upstreamAbortControllers.clear();
      for (const ws of wsSockets) {
        try {
          ws.close();
        } catch {}
      }
      wsSockets.clear();
      wss.close();
      for (const subs of sseSubscribers.values()) {
        for (const sub of subs) {
          sub.res.end();
        }
      }
      sseSubscribers.clear();
      for (const waiters of longPollWaiters.values()) {
        for (const wake of waiters) wake();
      }
      longPollWaiters.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
