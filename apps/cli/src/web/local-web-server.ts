import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { version as cliVersion } from '@/pkg';
import {
  parseClientFrame,
  serializeServerFrame,
  type WebIpcPlatformInfo,
  type WebRelayClient,
} from './ipc-wire';
import { LocalWebIpcDispatcher, type LocalIpcDispatcherOptions } from './local-ipc-dispatcher';

const SESSION_COOKIE_NAME = 'lody_web_session';
const MAX_WS_PAYLOAD_BYTES = 128 * 1024 * 1024;

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export type LocalWebServerOptions = {
  host?: string;
  port?: number;
  token?: string;
  uiDir?: string | null;
  devProxyUrl?: string | null;
  dispatcher?: LocalWebIpcDispatcher;
  dispatcherOptions?: LocalIpcDispatcherOptions;
};

export type LocalWebServerHandle = {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly origin: string;
  readonly launchUrl: string;
  readonly server: http.Server;
  readonly dispatcher: LocalWebIpcDispatcher;
  close: () => Promise<void>;
};

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function constantTimeEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function buildHostPlatformInfo(): WebIpcPlatformInfo {
  return {
    os: process.platform,
    osVersion: os.release(),
    architecture: process.arch,
    electronVersion: `local-web/${cliVersion}`,
    chromiumVersion: 'browser',
    homeDir: os.homedir(),
    machineName: os.hostname(),
    preferredSystemLanguages: [],
  };
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function buildMissingUiHtml(host: string, port: number): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Lody Local Web — UI Bundle Not Built</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; margin: 0; padding: 48px 24px; background: #0f1115; color: #e6e9ef; }
      main { max-width: 680px; margin: 0 auto; background: #171a21; border: 1px solid #2b303b; border-radius: 12px; padding: 28px; }
      h1 { margin-top: 0; font-size: 20px; }
      p, li { color: #b8c0cc; line-height: 1.6; }
      pre { background: #0b0d11; border: 1px solid #2b303b; border-radius: 8px; padding: 14px; overflow-x: auto; color: #c7f0d8; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    </style>
  </head>
  <body>
    <main>
      <h1>Lody Local Web Server Is Running</h1>
      <p>The local bridge API and WebSocket server are live on <code>http://${host}:${port}</code>, but no built browser bundle was found.</p>
      <p>Build the local web UI once, or start Vite in dev mode:</p>
      <pre>pnpm build:web
# or for hot-reload development:
pnpm dev:web</pre>
      <p>You can also pass <code>--ui-dir &lt;path&gt;</code> or set <code>LODY_WEB_UI_DIR</code>.</p>
    </main>
  </body>
</html>`;
}

async function resolveStaticFile(uiDir: string, pathname: string): Promise<string | null> {
  const root = path.resolve(uiDir);
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(root, relative || 'index.html');
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  try {
    const info = await stat(candidate);
    if (info.isFile()) return candidate;
  } catch {
    // fall through to SPA fallback
  }
  // Do not SPA-fallback missing asset requests with an extension.
  if (path.extname(relative)) {
    return null;
  }
  const indexPath = path.join(root, 'index.html');
  return existsSync(indexPath) ? indexPath : null;
}

function isAllowedOrigin(
  originHeader: string | undefined,
  reqHostHeader: string | undefined,
  serverPort: number,
  devProxyOrigin: string | null
): boolean {
  if (!originHeader) return true;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  if (devProxyOrigin && parsedOrigin.origin === devProxyOrigin) {
    return true;
  }
  if (reqHostHeader && parsedOrigin.host === reqHostHeader) {
    return true;
  }
  if (
    isLoopbackHost(parsedOrigin.hostname) &&
    Number(parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? 443 : 80)) === serverPort
  ) {
    return true;
  }
  return false;
}

export async function createLocalWebServer(
  options: LocalWebServerOptions = {}
): Promise<LocalWebServerHandle> {
  const host = options.host?.trim() || '127.0.0.1';
  const requestedPort = options.port ?? 3456;
  const token = options.token?.trim() || randomBytes(32).toString('hex');
  const uiDir = options.uiDir ? path.resolve(options.uiDir) : null;
  const devProxyUrl = options.devProxyUrl ? new URL(options.devProxyUrl) : null;
  const devProxyOrigin = devProxyUrl ? devProxyUrl.origin : null;

  const dispatcher = options.dispatcher ?? new LocalWebIpcDispatcher(options.dispatcherOptions);
  const ownsDispatcher = !options.dispatcher;
  const platformInfo = buildHostPlatformInfo();

  let boundPort = requestedPort;
  let nextClientId = 1;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  const isRequestAuthenticated = (req: http.IncomingMessage, url: URL): boolean => {
    const headerToken =
      typeof req.headers['x-lody-web-token'] === 'string'
        ? req.headers['x-lody-web-token'].trim()
        : '';
    if (headerToken && constantTimeEquals(headerToken, token)) return true;

    const queryToken = url.searchParams.get('token')?.trim() ?? '';
    if (queryToken && constantTimeEquals(queryToken, token)) return true;

    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME] ?? '';
    if (cookieToken && constantTimeEquals(cookieToken, token)) return true;

    return false;
  };

  const proxyToDevServer = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    if (!devProxyUrl) {
      res.writeHead(502);
      res.end('Dev proxy not configured');
      return;
    }
    const targetPath = req.url ?? '/';
    const proxyReq = http.request(
      {
        hostname: devProxyUrl.hostname,
        port: devProxyUrl.port || (devProxyUrl.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: targetPath,
        headers: {
          ...req.headers,
          host: devProxyUrl.host,
        },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(`Failed to reach dev UI server (${devProxyUrl.origin}): ${error.message}`);
    });
    req.pipe(proxyReq);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const requestHost = req.headers.host || `${host}:${boundPort}`;
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${requestHost}`);
      } catch {
        res.writeHead(400);
        res.end('Invalid URL');
        return;
      }

      // Exchange initial ?token=<token> query parameter into an HttpOnly cookie
      // and redirect to strip the secret from URL history / Referer headers.
      const queryToken = url.searchParams.get('token')?.trim();
      if (
        req.method === 'GET' &&
        !url.pathname.startsWith('/api/') &&
        queryToken &&
        constantTimeEquals(queryToken, token)
      ) {
        url.searchParams.delete('token');
        const cleanTarget = `${url.pathname}${url.search}`;
        res.writeHead(302, {
          Location: cleanTarget || '/',
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      if (url.pathname === '/api/health') {
        const cliState = await dispatcher.refreshCliState();
        writeJson(res, 200, {
          ok: true,
          mode: 'local-web',
          version: cliVersion,
          daemonPhase: cliState.phase,
          loroConnected: dispatcher.loroRelay.isConnected(),
        });
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        if (!isAllowedOrigin(req.headers.origin, req.headers.host, boundPort, devProxyOrigin)) {
          writeJson(res, 403, { ok: false, error: 'forbidden_origin' });
          return;
        }
        if (url.pathname.startsWith('/api/local-file/')) {
          const fileToken = url.pathname.slice('/api/local-file/'.length);
          if (!fileToken || fileToken.includes('/')) {
            res.writeHead(404);
            res.end();
            return;
          }
          await dispatcher.fileService.serveResource(fileToken, req, res);
          return;
        }

        if (!isRequestAuthenticated(req, url)) {
          writeJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }

        if (url.pathname === '/api/platform' && req.method === 'GET') {
          writeJson(res, 200, {
            ok: true,
            platform: platformInfo,
            machineId: await dispatcher.getLocalMachineId(),
          });
          return;
        }

        if (url.pathname === '/api/fs/list' && req.method === 'GET') {
          try {
            const listing = await dispatcher.fileService.listDirectory(url.searchParams.get('path'));
            writeJson(res, 200, { ok: true, ...listing });
          } catch (error) {
            writeJson(res, 400, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        writeJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }

      if (devProxyUrl) {
        const isDocumentRoute = !path.extname(url.pathname) || url.pathname.endsWith('.html');
        if (isDocumentRoute && !isRequestAuthenticated(req, url)) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(
            '<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>Unauthorized</h2><p>Open the tokenized launch URL printed by <code>lody web</code>.</p></body></html>'
          );
          return;
        }
        proxyToDevServer(req, res);
        return;
      }

      if (!uiDir || !existsSync(uiDir)) {
        if (!isRequestAuthenticated(req, url)) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(
            '<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>Unauthorized</h2><p>Open the tokenized launch URL printed by <code>lody web</code>.</p></body></html>'
          );
          return;
        }
        const html = buildMissingUiHtml(host, boundPort);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(html)),
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      const filePath = await resolveStaticFile(uiDir, url.pathname);
      if (!filePath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const isHtml = ext === '.html';
      // Vite emits `<script type="module" crossorigin>` and `<link rel="stylesheet" crossorigin>`,
      // which omits cookies even on same-origin requests. Static bundle assets carry no user data;
      // HTML documents, `/api/*`, and `/ws/ipc` remain strictly authenticated.
      if (isHtml && !isRequestAuthenticated(req, url)) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          '<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>Unauthorized</h2><p>Open the tokenized launch URL printed by <code>lody web</code>.</p></body></html>'
        );
        return;
      }

      try {
        const content = await readFile(filePath);
        const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': String(content.length),
          'Cache-Control': isHtml ? 'no-store' : 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
      } catch {
        res.writeHead(500);
        res.end('Internal Server Error');
      }
    })();
  });

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const requestHost = req.headers.host || `${host}:${boundPort}`;
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${requestHost}`);
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws/ipc') {
      if (
        devProxyUrl &&
        isAllowedOrigin(req.headers.origin, req.headers.host, boundPort, devProxyOrigin) &&
        isRequestAuthenticated(req, url)
      ) {
        const upstreamPort = Number(
          devProxyUrl.port || (devProxyUrl.protocol === 'https:' ? 443 : 80)
        );
        const upstream = net.connect(upstreamPort, devProxyUrl.hostname, () => {
          const headerLines = [
            `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`,
            ...Object.entries(req.headers)
              .filter(([key]) => key.toLowerCase() !== 'host')
              .flatMap(([key, value]) => {
                if (Array.isArray(value)) return value.map((v) => `${key}: ${v}`);
                return value !== undefined ? [`${key}: ${value}`] : [];
              }),
            `host: ${devProxyUrl.host}`,
            '',
            '',
          ];
          upstream.write(headerLines.join('\r\n'));
          if (head.length > 0) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
        return;
      }
      socket.destroy();
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, req.headers.host, boundPort, devProxyOrigin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isRequestAuthenticated(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    const client: WebRelayClient = {
      id: nextClientId++,
      push: (channel, payload) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(serializeServerFrame({ type: 'push', channel, payload }));
      },
    };

    ws.send(serializeServerFrame({ type: 'hello', platform: platformInfo }));

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      const frame = parseClientFrame(text);
      if (!frame) return;

      if (frame.type === 'send') {
        dispatcher.handleSend(frame.channel, frame.payload, client);
        return;
      }

      void dispatcher
        .handleInvoke(frame.channel, frame.args, client)
        .then((result) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            serializeServerFrame({
              type: 'invoke-result',
              id: frame.id,
              ok: true,
              result,
            })
          );
        })
        .catch((error) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            serializeServerFrame({
              type: 'invoke-result',
              id: frame.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          );
        });
    });

    const cleanup = () => {
      dispatcher.detachClient(client);
    };
    ws.once('close', cleanup);
    ws.once('error', cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo | null;
      if (addr && typeof addr.port === 'number') {
        boundPort = addr.port;
      }
      resolve();
    });
  });

  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const origin = `http://${formattedHost}:${boundPort}`;
  const launchUrl = `${origin}/?token=${encodeURIComponent(token)}`;

  return {
    host,
    port: boundPort,
    token,
    origin,
    launchUrl,
    server,
    dispatcher,
    close: async () => {
      for (const ws of wss.clients) {
        ws.close();
      }
      wss.close();
      if (ownsDispatcher) {
        dispatcher.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
