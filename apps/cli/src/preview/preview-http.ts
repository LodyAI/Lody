import { Buffer } from 'node:buffer';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import * as S from '@lody/shared';
import * as R from './preview-tunnel-readiness';

const setOf = (v: string) => new Set(v.split(' '));
const HOP =
  'connection keep-alive proxy-authenticate proxy-authorization te trailer transfer-encoding upgrade host cookie authorization x-forwarded-for x-forwarded-host x-forwarded-proto cf-connecting-ip forwarded x-real-ip x-lody-preview-probe';
const REQ_EXCL = setOf(`${HOP} referer`);
const WS_EXCL = setOf(
  `${HOP} referer sec-websocket-extensions sec-websocket-key sec-websocket-protocol sec-websocket-version`
);
const RES_EXCL = setOf(
  `${HOP} set-cookie set-cookie2 x-frame-options cache-control cross-origin-embedder-policy cross-origin-resource-policy ${R.PREVIEW_PROXY_RESPONSE_HEADER}`
);
const MARKER = 'data-lody-visual-annotation-runtime';
const CTRL_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
export type HeaderContext = {
  localOrigin: URL;
  proxyOrigin: URL;
  cookieScope: string;
  remote: boolean;
  visualAnnotation: boolean;
};
export const headerString = (v: string | string[] | undefined) =>
  Array.isArray(v) ? v.join(', ') : v;

export function assertRelativePreviewPath(value: string) {
  let bad = !/^\/(?!\/)/.test(value) || value.includes('\\') || CTRL_RE.test(value);
  if (!bad)
    try {
      const segs = (value.split(/[?#]/, 1)[0] ?? '').split('/');
      bad =
        CTRL_RE.test(decodeURIComponent(value)) ||
        segs.some((seg) => {
          const d = decodeURIComponent(seg);
          return d === '..' || /[\\/]/.test(d) || CTRL_RE.test(d);
        });
    } catch {
      bad = true;
    }
  if (bad) throw new Error('Preview tunnel rejected a non-relative request URL.');
}
export function assertBoundLocalUrl(url: URL, local: URL) {
  if (url.protocol !== local.protocol || url.hostname !== local.hostname || url.port !== local.port)
    throw new Error('Preview tunnel rejected a request outside the bound local origin.');
}
export function buildLocalPreviewRequestHeaders(
  inc: IncomingHttpHeaders,
  ctx: HeaderContext,
  isWs = false
): OutgoingHttpHeaders {
  const conn = setOf((headerString(inc.connection) ?? '').toLowerCase().replace(/\s*,\s*/g, ' '));
  const excl = isWs ? WS_EXCL : REQ_EXCL;
  const nav = /^(nested-)?navigate$/.test(headerString(inc['sec-fetch-mode']) ?? '');
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(inc)) {
    const l = k.toLowerCase();
    const dropNav = nav && /^sec-fetch-(site|mode|dest|user)$/.test(l);
    if (
      v !== undefined &&
      !excl.has(l) &&
      !conn.has(l) &&
      !l.startsWith('x-forwarded-') &&
      !dropNav
    )
      out[l] = v;
  }
  if (headerString(out.origin) === ctx.proxyOrigin.origin) out.origin = ctx.localOrigin.origin;
  try {
    const ref = new URL(headerString(inc.referer) ?? '');
    if (ref.origin === ctx.proxyOrigin.origin) {
      const s = S.removePreviewQueryParamFromSearch(ref.search, S.PREVIEW_ACCESS_TOKEN_QUERY_PARAM);
      out.referer = new URL(`${ref.pathname}${s}${ref.hash}`, ctx.localOrigin).toString();
    }
  } catch {}
  const dest = headerString(inc['sec-fetch-dest']) ?? '';
  const acc = (headerString(inc.accept) ?? '').toLowerCase();
  if (
    !isWs &&
    ctx.visualAnnotation &&
    (/^(document|iframe)$/.test(dest) || acc.includes('text/html'))
  )
    out['accept-encoding'] = 'identity';
  else {
    const encs = new Set<string>();
    for (const m of (headerString(inc['accept-encoding']) ?? '').toLowerCase().split(',')) {
      const [, e, q] = /^\s*(gzip|deflate|br)\b(?:[^;]*;\s*q=([0-9.]+))?/.exec(m) ?? [];
      if (e && (!q || Number(q) > 0)) encs.add(e);
    }
    out['accept-encoding'] = encs.size ? [...encs].join(', ') : 'identity';
  }
  const pfx = `lody_app_${ctx.cookieScope}_`;
  const kept = (headerString(inc.cookie) ?? '')
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.indexOf('=') > pfx.length && p.startsWith(pfx));
  if (kept.length) out.cookie = kept.map((p) => p.slice(pfx.length)).join('; ');
  return out;
}

export function buildLocalPreviewResponseHeaders(
  up: IncomingHttpHeaders,
  ctx: HeaderContext,
  reqUrl: URL,
  o: {
    injected?: boolean;
    runtime?: boolean;
    keepEnc?: boolean;
    len?: number;
    tokenCookie?: string;
    forceCookie?: boolean;
  }
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  const stripEnc = !!o.injected && !o.keepEnc;
  const pfx = `lody_app_${ctx.cookieScope}_`;
  const rawC = up['set-cookie'];
  const cookies = (Array.isArray(rawC) ? rawC : rawC ? [rawC] : []).flatMap((val) => {
    const [pair = '', ...attrs] = val.split(';');
    const sep = pair.indexOf('=');
    const name = sep > 0 ? pair.slice(0, sep).trim() : '';
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return [];
    const kept = attrs
      .map((a) => a.trim())
      .filter((a) => a && !/^(domain|secure|samesite|partitioned)(\s*=|$)/i.test(a));
    return [
      `${pfx}${name}=${pair.slice(sep + 1)}; ${[...kept, 'Secure', 'SameSite=None', 'Partitioned'].join('; ')}`,
    ];
  });
  for (const [k, raw] of Object.entries(up)) {
    if (raw === undefined) continue;
    const l = k.toLowerCase();
    const skip =
      RES_EXCL.has(l) ||
      (stripEnc && /^content-(encoding|length)$/.test(l)) ||
      (o.injected &&
        (/^(etag|last-modified|x-lody-preview-runtime)$/.test(l) ||
          (o.runtime && /^content-security-policy(-report-only)?$/.test(l))));
    if (skip) continue;
    if (l === 'location') {
      const loc = new URL(headerString(raw) ?? '', reqUrl);
      assertBoundLocalUrl(loc, reqUrl);
      out.location = `${ctx.proxyOrigin.origin}${loc.pathname}${loc.search}${loc.hash}`;
    } else if (l === 'content-security-policy') {
      const vals = (Array.isArray(raw) ? raw : [raw]).map((v): [string, string] => [l, v]);
      const kept = S.sanitizePreviewProxyResponseHeaders(vals).map(([, v]) => v);
      if (kept.length)
        (out as Record<string, string | string[]>)[l] = kept.length === 1 ? kept[0]! : kept;
    } else out[l] = raw;
  }
  const rawCc = headerString(up['cache-control'])?.trim();
  if (o.injected) out['cache-control'] = 'no-store';
  else if (!rawCc && ctx.remote) out['cache-control'] = 'private';
  else if (rawCc && !ctx.remote) out['cache-control'] = rawCc;
  else if (rawCc) {
    const dirs = rawCc
      .split(',')
      .map((d) => d.trim())
      .filter((d) => d && !/^public(\s*=|$)/i.test(d));
    if (!dirs.some((d) => /^(private|no-store)(\s*=|$)/i.test(d))) dirs.unshift('private');
    out['cache-control'] = dirs.join(', ');
  }
  if (o.injected) {
    if (!o.keepEnc && o.len !== undefined) out['content-length'] = String(o.len);
    if (o.runtime)
      out[R.VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER] =
        R.VISUAL_ANNOTATION_RUNTIME_RESPONSE_VERSION;
    out['content-type'] ??= 'text/html; charset=utf-8';
  }
  out[R.PREVIEW_PROXY_RESPONSE_HEADER] = R.PREVIEW_PROXY_RESPONSE_VERSION;
  out['cross-origin-embedder-policy'] = S.PREVIEW_EMBEDDER_POLICY;
  out['cross-origin-resource-policy'] = S.PREVIEW_RESOURCE_POLICY;
  if (o.tokenCookie && (o.forceCookie || cookies.length > 0)) cookies.push(o.tokenCookie);
  if (cookies.length) out['set-cookie'] = cookies;
  return out;
}

export async function injectVisualAnnotationIntoHtmlBuffer(
  rawBody: Buffer,
  contentEncoding: string | undefined,
  maxBytes: number
) {
  const isLim = (e: unknown) =>
    e instanceof RangeError ||
    (e instanceof Error &&
      ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ||
        /Cannot create a Buffer larger than/i.test(e.message)));
  const limErr = () => new Error(`Preview response exceeds ${maxBytes} byte limit`);
  const enc = contentEncoding?.trim().toLowerCase() ?? '';
  let decoded = rawBody;
  if (enc && enc !== 'identity') {
    const z = { maxOutputLength: maxBytes };
    try {
      if (enc === 'gzip' || enc === 'x-gzip') decoded = await promisify(zlib.gunzip)(rawBody, z);
      else if (enc === 'br') decoded = await promisify(zlib.brotliDecompress)(rawBody, z);
      else if (enc === 'deflate')
        decoded = await promisify(zlib.inflate)(rawBody, z).catch((e) =>
          isLim(e) ? Promise.reject(e) : promisify(zlib.inflateRaw)(rawBody, z)
        );
      else return { body: rawBody, runtime: false, keepEnc: true };
    } catch (e) {
      throw isLim(e) ? limErr() : e;
    }
  }
  if (decoded.byteLength > maxBytes) throw limErr();
  const html = decoded.toString('utf8');
  if (html.includes(MARKER)) return { body: decoded, runtime: true, keepEnc: false };
  const js = S.VISUAL_ANNOTATION_INSPECTOR_BROWSER_SCRIPT.replace(/<\/script/gi, '<\\/script');
  const script = `<script ${MARKER}="true">\n${js}\n</script>`;
  const lo = html.toLowerCase();
  const idx =
    lo.lastIndexOf('</body>') >= 0 ? lo.lastIndexOf('</body>') : lo.lastIndexOf('</html>');
  const inj = Buffer.from(
    idx >= 0 ? `${html.slice(0, idx)}${script}${html.slice(idx)}` : `${html}${script}`,
    'utf8'
  );
  const ok = inj.byteLength <= maxBytes;
  return { body: ok ? inj : decoded, runtime: ok, keepEnc: false };
}
