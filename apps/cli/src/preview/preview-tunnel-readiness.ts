import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { PREVIEW_HEALTH_PATH } from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';

export const DNS_PUBLICATION_BUDGET_MS = 1_500;
export const VISUAL_ANNOTATION_RUNTIME_RESPONSE_HEADER = 'x-lody-preview-runtime';
export const VISUAL_ANNOTATION_RUNTIME_RESPONSE_VERSION = 'visual-annotation-v1';
export const PREVIEW_PROXY_RESPONSE_HEADER = 'x-lody-preview-proxy';
export const PREVIEW_PROXY_RESPONSE_VERSION = '1';
export const PREVIEW_PROBE_HEADER = 'x-lody-preview-probe';
const TIMEOUT_MS = 90_000;
const DELAYS = [50, 100, 150, 250, 400];
const TRANSIENT =
  /^(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/;
const FAIL_PREFIX = 'Preview public route round-trip failed for ';

function waitRetry(sig: AbortSignal, attempt: number): Promise<void> {
  sig.throwIfAborted();
  return new Promise((res, rej) => {
    const onAb = () => (clearTimeout(t), rej(sig.reason));
    const t = setTimeout(
      () => (sig.removeEventListener('abort', onAb), res()),
      DELAYS[Math.min(attempt, DELAYS.length - 1)] ?? 400
    );
    sig.addEventListener('abort', onAb, { once: true });
  });
}
function inspectError(err: unknown) {
  const list: Array<{ code: string; addr?: string }> = [];
  const seen = new Set<unknown>();
  const q: unknown[] = [err];
  let complete = true;
  while (q.length && seen.size < 32) {
    const cur = q.shift();
    if (!(cur instanceof Error) || seen.has(cur)) continue;
    seen.add(cur);
    const code = 'code' in cur && typeof cur.code === 'string' ? cur.code : '';
    if (/^[A-Z0-9_]{1,80}$/.test(code)) {
      const a = 'address' in cur && typeof cur.address === 'string' ? cur.address : '';
      list.push({ code, addr: a && !a.includes('%') && isIP(a) ? a : undefined });
    }
    if (cur.cause !== undefined) q.push(cur.cause);
    if (cur instanceof AggregateError) {
      if (cur.errors.length > 32) complete = false;
      q.push(...cur.errors.slice(0, 32));
    }
  }
  const codes =
    list.map((f) => (f.addr ? `${f.code} (IPv${isIP(f.addr)} ${f.addr})` : f.code)).join(' -> ') ||
    'network error (no code)';
  return {
    codes,
    transient:
      complete && !q.length && list.length > 0 && list.every((f) => TRANSIENT.test(f.code)),
  };
}
async function waitForDns(host: string, sig: AbortSignal) {
  sig.throwIfAborted();
  const resolver = new Resolver({ timeout: 1_500, tries: 1 });
  const budget = new AbortController();
  const dnsSig = AbortSignal.any([sig, budget.signal]);
  const t = setTimeout(() => budget.abort(), DNS_PUBLICATION_BUDGET_MS);
  const cancel = () => resolver.cancel();
  dnsSig.addEventListener('abort', cancel, { once: true });
  try {
    for (let i = 0; ; i += 1) {
      dnsSig.throwIfAborted();
      try {
        if ((await resolver.resolve4(host)).length) return;
      } catch (e) {
        dnsSig.throwIfAborted();
        const c = e instanceof Error && 'code' in e ? String(e.code) : '';
        if (c !== 'ENOTFOUND' && c !== 'ENODATA') return;
      }
      await waitRetry(dnsSig, i);
    }
  } catch (err) {
    sig.throwIfAborted();
    if (!budget.signal.aborted) throw err;
  } finally {
    clearTimeout(t);
    dnsSig.removeEventListener('abort', cancel);
    resolver.cancel();
  }
}
export async function verifyPreviewTunnelRoundTrip(args: {
  publicUrl: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  registered?: Promise<void>;
}) {
  const gw = new URL(args.publicUrl);
  const url = Object.assign(new URL(PREVIEW_HEALTH_PATH, gw.origin), { search: gw.search });
  const ac = new AbortController();
  const t = setTimeout(
    () => ac.abort(new Error(`Preview public route round-trip exceeded ${TIMEOUT_MS} ms limit`)),
    TIMEOUT_MS
  ).unref?.();
  const sig = args.signal ? AbortSignal.any([ac.signal, args.signal]) : ac.signal;
  const fetcher = args.fetch ?? fetch;
  const fail = (d: string, cause?: unknown) =>
    new Error(`${FAIL_PREFIX}${url.host}: ${d}`, cause ? { cause } : undefined);
  try {
    if (gw.hostname.endsWith('.trycloudflare.com')) {
      sig.throwIfAborted();
      let onAb = () => {};
      const ab = new Promise<never>((_r, rej) =>
        sig.addEventListener('abort', (onAb = () => rej(sig.reason)), { once: true })
      );
      await Promise.race([
        Promise.all([args.registered, waitForDns(gw.hostname, sig)]),
        ab,
      ]).finally(() => sig.removeEventListener('abort', onAb));
      sig.throwIfAborted();
    }
    let last = '';
    const headers = { accept: 'application/json', [PREVIEW_PROBE_HEADER]: '1' };
    for (let i = 0; ; i += 1) {
      try {
        if (i > 0) await waitRetry(sig, i - 1);
        sig.throwIfAborted();
        const res = await fetcher(url, { method: 'GET', headers, redirect: 'manual', signal: sig });
        const ok =
          res.headers.get(PREVIEW_PROXY_RESPONSE_HEADER) === PREVIEW_PROXY_RESPONSE_VERSION;
        const cf = res.headers.get('server') === 'cloudflare';
        last = `HTTP ${res.status}`;
        await res.body?.cancel();
        if (ok) return;
        if (!cf || ![502, 503, 530].includes(res.status))
          throw fail(`HTTP ${res.status} did not return the preview proxy marker.`);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith(FAIL_PREFIX)) throw err;
        const { codes, transient } = inspectError(err);
        if (sig.aborted || !transient) {
          const reason = sig.aborted ? formatErrorMessage(sig.reason) : codes;
          throw fail(last ? `${reason} (${last})` : reason, err);
        }
        last = codes;
      }
    }
  } finally {
    clearTimeout(t);
    ac.abort();
  }
}
