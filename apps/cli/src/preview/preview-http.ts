import { Buffer } from 'node:buffer';
import type { IncomingHttpHeaders } from 'node:http';
import { promisify } from 'node:util';
import {
  brotliDecompress as brotliDecompressCb,
  gunzip as gunzipCb,
  inflate as inflateCb,
  inflateRaw as inflateRawCb,
} from 'node:zlib';
import {
  VISUAL_ANNOTATION_INSPECTOR_BROWSER_SCRIPT,
  removePreviewQueryParamFromSearch,
  type HeaderEntry,
} from '@lody/shared';
import {
  PREVIEW_PROXY_RESPONSE_HEADER,
  PREVIEW_PROXY_RESPONSE_VERSION,
  VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER,
  VISUAL_ANNOTATION_RUNTIME_RESPONSE_VERSION,
} from './preview-tunnel-readiness';

const gunzipAsync = promisify(gunzipCb);
const brotliDecompressAsync = promisify(brotliDecompressCb);
const inflateAsync = promisify(inflateCb);
const inflateRawAsync = promisify(inflateRawCb);

type LocalPreviewRequestHeaderOptions = {
  localOrigin: URL;
  previewOrigin: URL;
  localPreviewTokenQueryParam: string;
  visualAnnotation?: boolean;
};

const HTTP_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
  'authorization',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'cf-connecting-ip',
  'forwarded',
  'x-real-ip',
  'x-lody-preview-probe',
]);

const LOCAL_WEBSOCKET_HEADER_EXCLUSIONS = new Set([
  ...HTTP_HOP_BY_HOP_HEADERS,
  'sec-websocket-extensions',
  'sec-websocket-key',
  'sec-websocket-protocol',
  'sec-websocket-version',
]);

const LOCAL_PREVIEW_REQUEST_HEADER_EXCLUSIONS = new Set([...HTTP_HOP_BY_HOP_HEADERS, 'referer']);

const LOCAL_RESPONSE_HEADER_EXCLUSIONS = new Set([
  ...HTTP_HOP_BY_HOP_HEADERS,
  'set-cookie',
  'set-cookie2',
]);

const VISUAL_ANNOTATION_INJECTED_MARKER = 'data-lody-visual-annotation-runtime';
const LOCAL_PREVIEW_ACCEPT_ENCODING = 'identity';
const SUPPORTED_UPSTREAM_ENCODINGS = new Set(['gzip', 'deflate', 'br']);

const COMPRESSIBLE_CONTENT_TYPES = new Set([
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/wasm',
  'application/manifest+json',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'font/ttf',
  'font/otf',
  'application/vnd.ms-fontobject',
]);

const containsControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
};

const containsUnsafePathSegment = (value: string): boolean => {
  const pathOnly = value.split(/[?#]/, 1)[0] ?? '';
  for (const segment of pathOnly.split('/')) {
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      decodedSegment === '..' ||
      decodedSegment.includes('/') ||
      decodedSegment.includes('\\') ||
      containsControlCharacter(decodedSegment)
    ) {
      return true;
    }
  }
  return false;
};

const containsUnsafeDecodedCharacters = (value: string): boolean => {
  try {
    return containsControlCharacter(decodeURIComponent(value));
  } catch {
    return true;
  }
};

export const assertRelativePreviewPath = (value: string): void => {
  if (
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    containsControlCharacter(value) ||
    containsUnsafeDecodedCharacters(value) ||
    containsUnsafePathSegment(value) ||
    /^https?:\/\//i.test(value)
  ) {
    throw new Error('Preview tunnel rejected a non-relative request URL.');
  }
};

export const assertBoundLocalUrl = (url: URL, localOrigin: URL): void => {
  if (
    url.protocol !== localOrigin.protocol ||
    url.hostname !== localOrigin.hostname ||
    url.port !== localOrigin.port
  ) {
    throw new Error('Preview tunnel rejected a request outside the bound local origin.');
  }
};

function stripLocalPreviewRequestHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  const connectionHeaders = connectionHeaderNames(headers);
  return headers.filter(
    ([name]) =>
      !LOCAL_PREVIEW_REQUEST_HEADER_EXCLUSIONS.has(name.toLowerCase()) &&
      !connectionHeaders.has(name.toLowerCase()) &&
      !name.toLowerCase().startsWith('x-forwarded-')
  );
}

function connectionHeaderNames(headers: HeaderEntry[]): Set<string> {
  return new Set(
    headers
      .filter(([name]) => name.toLowerCase() === 'connection')
      .flatMap(([, value]) =>
        value
          .toLowerCase()
          .split(',')
          .map((name) => name.trim())
      )
  );
}

function getHeaderValue(headers: HeaderEntry[], headerName: string): string | null {
  const normalizedHeaderName = headerName.toLowerCase();
  const entry = headers.find(([name]) => name.toLowerCase() === normalizedHeaderName);
  return entry?.[1] ?? null;
}

function parseAcceptedEncodings(headerValue: string | undefined | null): Map<string, number> {
  const result = new Map<string, number>();
  if (!headerValue) return result;
  for (const rawPart of headerValue.split(',')) {
    const parts = rawPart
      .trim()
      .toLowerCase()
      .split(';')
      .map((part) => part.trim());
    const encoding = parts[0];
    if (!encoding) continue;
    let q = 1;
    for (let i = 1; i < parts.length; i += 1) {
      const param = parts[i];
      if (param?.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    result.set(encoding, q);
  }
  return result;
}

export function clientAcceptsGzip(acceptEncoding: string | undefined | null): boolean {
  const parsed = parseAcceptedEncodings(acceptEncoding);
  const gzipQ = parsed.get('gzip');
  if (gzipQ !== undefined) return gzipQ > 0;
  const xGzipQ = parsed.get('x-gzip');
  if (xGzipQ !== undefined) return xGzipQ > 0;
  const wildcardQ = parsed.get('*');
  return wildcardQ !== undefined && wildcardQ > 0;
}

function filterUpstreamAcceptEncoding(acceptEncoding: string | null): string {
  if (!acceptEncoding) return LOCAL_PREVIEW_ACCEPT_ENCODING;
  const parsed = parseAcceptedEncodings(acceptEncoding);
  const supported: string[] = [];
  for (const [encoding, q] of parsed) {
    if (q > 0 && SUPPORTED_UPSTREAM_ENCODINGS.has(encoding)) {
      supported.push(encoding);
    }
  }
  return supported.length > 0 ? supported.join(', ') : LOCAL_PREVIEW_ACCEPT_ENCODING;
}

export function isCompressibleContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!mime || mime === 'text/event-stream') return false;
  if (mime.startsWith('text/')) return true;
  if (COMPRESSIBLE_CONTENT_TYPES.has(mime)) return true;
  return mime.endsWith('+json') || mime.endsWith('+xml');
}

export function normalizePreviewCacheControl(
  value: string | undefined,
  options: { isRemote: boolean; isInjectedHtml?: boolean }
): string | undefined {
  if (options.isInjectedHtml) {
    return 'no-store';
  }
  const trimmed = value?.trim();
  if (!trimmed) {
    return options.isRemote ? 'private' : undefined;
  }
  if (!options.isRemote) {
    return trimmed;
  }
  const directives = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  let hasPrivateOrNoStore = false;
  const filtered: string[] = [];
  for (const directive of directives) {
    const key = directive.split('=', 1)[0]?.trim().toLowerCase() ?? '';
    if (key === 'public') continue;
    if (key === 'private' || key === 'no-store') {
      hasPrivateOrNoStore = true;
    }
    filtered.push(directive);
  }
  if (!hasPrivateOrNoStore) {
    filtered.unshift('private');
  }
  return filtered.join(', ');
}

function rewriteLocalPreviewReferer(
  referer: string,
  options: LocalPreviewRequestHeaderOptions
): string | null {
  try {
    const refererUrl = new URL(referer);
    if (refererUrl.origin !== options.previewOrigin.origin) {
      return null;
    }
    refererUrl.search = removePreviewQueryParamFromSearch(
      refererUrl.search,
      options.localPreviewTokenQueryParam
    );
    return new URL(
      `${refererUrl.pathname}${refererUrl.search}${refererUrl.hash}`,
      options.localOrigin
    ).toString();
  } catch {
    return null;
  }
}

export function stripLocalWebSocketHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  const connectionHeaders = connectionHeaderNames(headers);
  return headers.filter(
    ([name]) =>
      !LOCAL_WEBSOCKET_HEADER_EXCLUSIONS.has(name.toLowerCase()) &&
      !connectionHeaders.has(name.toLowerCase()) &&
      !name.toLowerCase().startsWith('x-forwarded-')
  );
}

function rewriteLocalRedirectLocation(value: string, requestUrl: URL, previewOrigin: URL): string {
  const locationUrl = new URL(value, requestUrl);
  assertBoundLocalUrl(locationUrl, requestUrl);
  const viewerUrl = new URL(previewOrigin.origin);
  viewerUrl.pathname = locationUrl.pathname;
  viewerUrl.search = locationUrl.search;
  viewerUrl.hash = locationUrl.hash;
  return viewerUrl.href;
}

function canInjectVisualAnnotationRuntime(response: Response, method: string): boolean {
  if (
    method === 'HEAD' ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304 ||
    response.body === null
  ) {
    return false;
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  return contentType.includes('text/html');
}

export function isInjectableHtmlStatusAndHeaders(
  statusCode: number | undefined,
  contentType: string | undefined,
  method: string
): boolean {
  if (
    method === 'HEAD' ||
    statusCode === 204 ||
    statusCode === 205 ||
    statusCode === 304 ||
    (statusCode !== undefined && statusCode >= 100 && statusCode < 200)
  ) {
    return false;
  }
  return (contentType?.toLowerCase() ?? '').includes('text/html');
}

function injectVisualAnnotationScript(
  decodedBody: Buffer,
  maxResponseBodyBytes: number
): { body: Buffer; runtimeInjected: boolean } {
  const html = decodedBody.toString('utf8');
  if (html.includes(VISUAL_ANNOTATION_INJECTED_MARKER)) {
    return { body: decodedBody, runtimeInjected: true };
  }
  const scriptTag = `<script ${VISUAL_ANNOTATION_INJECTED_MARKER}="true">\n${escapeHtmlScriptContent(
    VISUAL_ANNOTATION_INSPECTOR_BROWSER_SCRIPT
  )}\n</script>`;
  const lowerHtml = html.toLowerCase();
  let injectedHtml: Buffer;
  const bodyCloseIndex = lowerHtml.lastIndexOf('</body>');
  if (bodyCloseIndex >= 0) {
    injectedHtml = Buffer.from(
      `${html.slice(0, bodyCloseIndex)}${scriptTag}${html.slice(bodyCloseIndex)}`,
      'utf8'
    );
  } else if (lowerHtml.lastIndexOf('</html>') >= 0) {
    const htmlCloseIndex = lowerHtml.lastIndexOf('</html>');
    injectedHtml = Buffer.from(
      `${html.slice(0, htmlCloseIndex)}${scriptTag}${html.slice(htmlCloseIndex)}`,
      'utf8'
    );
  } else {
    injectedHtml = Buffer.from(`${html}${scriptTag}`, 'utf8');
  }
  if (injectedHtml.byteLength > maxResponseBodyBytes) {
    // Optional instrumentation must not reject an otherwise valid response.
    return { body: decodedBody, runtimeInjected: false };
  }
  return { body: injectedHtml, runtimeInjected: true };
}

function isZlibSizeLimitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return (
    code === 'ERR_BUFFER_TOO_LARGE' ||
    error instanceof RangeError ||
    /Cannot create a Buffer larger than/i.test(error.message)
  );
}

async function decodeEncodedHtmlBuffer(
  rawBody: Buffer,
  contentEncoding: string | undefined,
  maxResponseBodyBytes: number
): Promise<{ decoded: Buffer; supported: boolean }> {
  const encoding = contentEncoding?.trim().toLowerCase() ?? '';
  if (!encoding || encoding === 'identity') {
    return { decoded: rawBody, supported: true };
  }
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      const decoded = await gunzipAsync(rawBody, { maxOutputLength: maxResponseBodyBytes });
      return { decoded, supported: true };
    }
    if (encoding === 'br') {
      const decoded = await brotliDecompressAsync(rawBody, {
        maxOutputLength: maxResponseBodyBytes,
      });
      return { decoded, supported: true };
    }
    if (encoding === 'deflate') {
      try {
        const decoded = await inflateAsync(rawBody, { maxOutputLength: maxResponseBodyBytes });
        return { decoded, supported: true };
      } catch (inflateError) {
        if (isZlibSizeLimitError(inflateError)) throw inflateError;
        const decoded = await inflateRawAsync(rawBody, { maxOutputLength: maxResponseBodyBytes });
        return { decoded, supported: true };
      }
    }
  } catch (error) {
    if (isZlibSizeLimitError(error)) {
      throw new Error(`Preview response exceeds ${maxResponseBodyBytes} byte limit`);
    }
    throw error;
  }
  return { decoded: rawBody, supported: false };
}

export async function injectVisualAnnotationIntoHtmlBuffer(
  rawBody: Buffer,
  contentEncoding: string | undefined,
  maxResponseBodyBytes: number
): Promise<{ body: Buffer; runtimeInjected: boolean; keepOriginalEncoding: boolean }> {
  const { decoded, supported } = await decodeEncodedHtmlBuffer(
    rawBody,
    contentEncoding,
    maxResponseBodyBytes
  );
  if (!supported) {
    return { body: rawBody, runtimeInjected: false, keepOriginalEncoding: true };
  }
  if (decoded.byteLength > maxResponseBodyBytes) {
    throw new Error(`Preview response exceeds ${maxResponseBodyBytes} byte limit`);
  }
  const result = injectVisualAnnotationScript(decoded, maxResponseBodyBytes);
  return { ...result, keepOriginalEncoding: false };
}

export async function maybeInjectVisualAnnotationRuntime(
  response: Response,
  method: string,
  maxResponseBodyBytes: number
): Promise<{ body: Uint8Array; runtimeInjected: boolean } | null> {
  if (!canInjectVisualAnnotationRuntime(response, method)) {
    return null;
  }
  const responseBody = await readResponseBodyBytesWithinLimit(response, maxResponseBodyBytes);
  const buffer = Buffer.from(responseBody.buffer, responseBody.byteOffset, responseBody.byteLength);
  const html = buffer.toString('utf8');
  // Node's fetch transparently decodes compressed responses but preserves the
  // original content-encoding header. If a non-fetch Response still contains
  // encoded bytes, do not append JS to binary data.
  if (response.headers.has('content-encoding') && !looksLikeDecodedHtml(html)) {
    throw new Error('Preview HTML response was not decoded by the HTTP client.');
  }
  return injectVisualAnnotationScript(buffer, maxResponseBodyBytes);
}

function looksLikeDecodedHtml(value: string): boolean {
  return /<(?:!doctype|html|head|body|script|main|div|section|article|meta|title)\b/i.test(value);
}

export function buildLocalPreviewRequestHeaders(
  headers: HeaderEntry[],
  options?: LocalPreviewRequestHeaderOptions
): Headers {
  const proxyHeaders = new Headers(stripLocalPreviewRequestHeaders(headers));
  const fetchMode = proxyHeaders.get('sec-fetch-mode');
  const fetchDest = proxyHeaders.get('sec-fetch-dest');
  const accept = proxyHeaders.get('accept') ?? '';
  if (fetchMode === 'navigate' || fetchMode === 'nested-navigate') {
    // Strip cross-site navigation metadata when proxying an iframe navigation so
    // frameworks like Astro do not reject an otherwise permitted iframe load,
    // while retaining metadata on subresources and cross-site Origin.
    for (const name of ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user']) {
      proxyHeaders.delete(name);
    }
  }
  if (options) {
    // This endpoint represents the local app under one explicitly bound viewer
    // origin. Translate only that same-origin identity, as with Referer below;
    // foreign/opaque/missing origins must retain the app's cross-site checks.
    if (proxyHeaders.get('origin') === options.previewOrigin.origin) {
      proxyHeaders.set('origin', options.localOrigin.origin);
    }
    const rewrittenReferer = rewriteLocalPreviewReferer(getHeaderValue(headers, 'referer') ?? '', {
      localOrigin: options.localOrigin,
      previewOrigin: options.previewOrigin,
      localPreviewTokenQueryParam: options.localPreviewTokenQueryParam,
    });
    if (rewrittenReferer) {
      proxyHeaders.set('referer', rewrittenReferer);
    }
  }
  const likelyHtmlDocument =
    fetchDest === 'document' ||
    fetchDest === 'iframe' ||
    accept.toLowerCase().includes('text/html');
  if (options?.visualAnnotation !== false && likelyHtmlDocument) {
    // Ask the local dev server for plain HTML on document navigations to skip
    // unnecessary compression before visual annotation injection.
    proxyHeaders.set('accept-encoding', LOCAL_PREVIEW_ACCEPT_ENCODING);
  } else {
    proxyHeaders.set(
      'accept-encoding',
      filterUpstreamAcceptEncoding(proxyHeaders.get('accept-encoding'))
    );
  }
  return proxyHeaders;
}

function escapeHtmlScriptContent(value: string): string {
  return value.replace(/<\/script/gi, '<\\/script');
}

async function readResponseBodyBytesWithinLimit(
  response: Response,
  maxResponseBodyBytes: number
): Promise<Uint8Array> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (!reader) {
    return new Uint8Array();
  }
  const chunks: Uint8Array[] = [];
  let totalByteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunk = value;
      totalByteLength += chunk.byteLength;
      if (totalByteLength > maxResponseBodyBytes) {
        await reader.cancel();
        throw new Error(`Preview response exceeds ${maxResponseBodyBytes} byte limit`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return concatUint8Arrays(chunks, totalByteLength);
}

export function buildInjectedHtmlHeaders(
  sourceHeaders: Headers,
  bodyByteLength: number,
  runtimeInjected = true
): Headers {
  const headers = new Headers(sourceHeaders);
  headers.delete('content-encoding');
  headers.delete('content-length');
  if (runtimeInjected) {
    headers.delete('content-security-policy');
    headers.delete('content-security-policy-report-only');
  }
  headers.delete('etag');
  headers.delete('last-modified');
  headers.set('cache-control', 'no-store');
  headers.set('content-length', String(bodyByteLength));
  headers.delete(VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER);
  if (runtimeInjected) {
    headers.set(
      VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER,
      VISUAL_ANNOTATION_RUNTIME_RESPONSE_VERSION
    );
  }
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/html; charset=utf-8');
  }
  return headers;
}

// Namespacing applies to both local and remote endpoints so only cookies issued
// by this endpoint can be sent to the target, never the capability cookie.
export function rewritePreviewRequestCookies(value: string | undefined, prefix: string): string {
  return (value ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      const separator = part.indexOf('=');
      return separator > prefix.length && part.slice(0, separator).startsWith(prefix);
    })
    .map((part) => part.slice(prefix.length))
    .join('; ');
}

export function rewritePreviewSetCookie(value: string, prefix: string): string | null {
  const [pair, ...attributes] = value.split(';');
  const separator = pair?.indexOf('=') ?? -1;
  if (!pair || separator <= 0) return null;
  const name = pair.slice(0, separator).trim();
  if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return null;
  const retained = attributes
    .map((attribute) => attribute.trim())
    .filter((attribute) => {
      const key = attribute.split('=', 1)[0]?.trim().toLowerCase();
      return attribute && !['domain', 'secure', 'samesite', 'partitioned'].includes(key ?? '');
    });
  return [
    `${prefix}${name}=${pair.slice(separator + 1)}`,
    ...retained,
    'Secure',
    'SameSite=None',
    'Partitioned',
  ].join('; ');
}

export function incomingHeadersToResponseEntries(
  headers: IncomingHttpHeaders,
  options?: {
    requestUrl: URL;
    previewOrigin: URL;
    stripEncodingAndLength?: boolean;
  }
): HeaderEntry[] {
  const responseHeaders: HeaderEntry[] = [];
  const stripEncoding = options?.stripEncodingAndLength ?? false;
  for (const [name, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const lowerName = name.toLowerCase();
    if (lowerName === 'set-cookie') {
      const cookies = Array.isArray(rawValue) ? rawValue : [rawValue];
      for (const cookie of cookies) {
        responseHeaders.push(['set-cookie', cookie]);
      }
      continue;
    }
    if (
      LOCAL_RESPONSE_HEADER_EXCLUSIONS.has(lowerName) ||
      lowerName === PREVIEW_PROXY_RESPONSE_HEADER ||
      (stripEncoding && (lowerName === 'content-encoding' || lowerName === 'content-length'))
    ) {
      continue;
    }
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      responseHeaders.push([
        lowerName,
        options && lowerName === 'location'
          ? rewriteLocalRedirectLocation(value, options.requestUrl, options.previewOrigin)
          : value,
      ]);
    }
  }
  responseHeaders.push([PREVIEW_PROXY_RESPONSE_HEADER, PREVIEW_PROXY_RESPONSE_VERSION]);
  return responseHeaders;
}

export function headersToEntries(
  headers: Headers,
  options?: { requestUrl: URL; previewOrigin: URL }
): HeaderEntry[] {
  const responseHeaders: HeaderEntry[] = [];
  // Undici decodes fetch bodies but retains the local server's compression metadata.
  const bodyWasDecoded = headers.has('content-encoding');
  for (const [name, value] of headers) {
    const lowerName = name.toLowerCase();
    if (
      !LOCAL_RESPONSE_HEADER_EXCLUSIONS.has(lowerName) &&
      lowerName !== PREVIEW_PROXY_RESPONSE_HEADER &&
      !(bodyWasDecoded && (lowerName === 'content-encoding' || lowerName === 'content-length'))
    ) {
      responseHeaders.push([
        name,
        options && lowerName === 'location'
          ? rewriteLocalRedirectLocation(value, options.requestUrl, options.previewOrigin)
          : value,
      ]);
    }
  }
  for (const cookie of headers.getSetCookie()) responseHeaders.push(['set-cookie', cookie]);
  responseHeaders.push([PREVIEW_PROXY_RESPONSE_HEADER, PREVIEW_PROXY_RESPONSE_VERSION]);
  return responseHeaders;
}

export function buildLocalWebSocketUrl(localOrigin: URL, path: string): string {
  const proxyUrl = new URL(path, localOrigin);
  assertBoundLocalUrl(proxyUrl, localOrigin);
  proxyUrl.protocol = proxyUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return proxyUrl.toString();
}

function concatUint8Arrays(chunks: Uint8Array[], totalByteLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0] ?? new Uint8Array();
  const merged = new Uint8Array(totalByteLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
