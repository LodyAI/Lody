import http, { type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { classifyBrowserHostname, type HeaderEntry, type PreviewTarget } from '@lody/shared';

export type PreviewTargetRequestOptions = {
  method: string;
  headers?: OutgoingHttpHeaders | HeaderEntry[];
  body?: Buffer | Uint8Array;
  signal?: AbortSignal;
};

export type PreviewTargetTransport = {
  lookup: LookupFunction;
  request: (url: URL, options: PreviewTargetRequestOptions) => Promise<IncomingMessage>;
  destroy: () => Promise<void>;
};

const toOutgoingHeaders = (
  headers: OutgoingHttpHeaders | HeaderEntry[] | undefined
): OutgoingHttpHeaders => {
  if (!headers) return {};
  if (!Array.isArray(headers)) return { ...headers };
  const result: OutgoingHttpHeaders = {};
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    const existing = result[name];
    if (existing === undefined) {
      result[name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      result[name] = [String(existing), value];
    }
  }
  return result;
};

/** Direct, origin-bound transport. Host/TLS identity remains the approved target;
 * localhost connects only to the literal address selected by its HTTP probe. */
export function createPreviewTargetTransport(
  target: PreviewTarget,
  address = target.host
): PreviewTargetTransport {
  const family = isIP(address);
  if (
    !family ||
    classifyBrowserHostname(address) !== 'loopback' ||
    (target.host !== 'localhost' && target.host !== address)
  ) {
    throw new Error('Preview transport requires the approved literal loopback address');
  }
  const lookup: LookupFunction = (hostname, options, callback) => {
    if (hostname !== 'localhost') {
      callback(new Error('Preview transport does not resolve external hostnames'), []);
      return;
    }
    callback(null, options.all ? [{ address, family }] : address, family);
  };
  const isHttps = target.protocol === 'https';
  const expectedProtocol = `${target.protocol}:`;
  const agentOptions = {
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 128,
    maxFreeSockets: 32,
  };
  const agent = isHttps ? new https.Agent(agentOptions) : new http.Agent(agentOptions);

  const request = (url: URL, options: PreviewTargetRequestOptions): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(options.signal.reason ?? new Error('Preview target request aborted'));
        return;
      }
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      if (url.protocol !== expectedProtocol || hostname !== target.host) {
        reject(new Error('Preview transport rejected a request outside the bound target origin'));
        return;
      }
      const outgoingHeaders = toOutgoingHeaders(options.headers);
      if (options.body !== undefined && outgoingHeaders['content-length'] === undefined) {
        outgoingHeaders['content-length'] = String(options.body.byteLength);
      }
      const reqOptions: http.RequestOptions = {
        protocol: url.protocol,
        hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers: outgoingHeaders,
        agent,
        lookup,
        signal: options.signal,
      };
      const req = isHttps ? https.request(reqOptions) : http.request(reqOptions);
      let settled = false;
      const finish = (err?: Error, res?: IncomingMessage) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else if (res) resolve(res);
      };
      req.on('socket', (socket) => {
        socket.setNoDelay(true);
      });
      req.once('response', (res) => finish(undefined, res));
      req.once('error', (err) => finish(err));
      if (options.body !== undefined && options.body.byteLength > 0) {
        req.end(options.body);
      } else {
        req.end();
      }
    });

  const destroy = async (): Promise<void> => {
    agent.destroy();
  };

  return { lookup, request, destroy };
}
