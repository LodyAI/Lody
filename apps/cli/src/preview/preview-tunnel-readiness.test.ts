import { Resolver } from 'node:dns/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DNS_PUBLICATION_BUDGET_MS,
  PREVIEW_PROXY_RESPONSE_HEADER,
  PREVIEW_PROXY_RESPONSE_VERSION,
  verifyPreviewTunnelRoundTrip,
} from './preview-tunnel-readiness';

const okRes = (status = 200) =>
  new Response(null, {
    status,
    headers: { [PREVIEW_PROXY_RESPONSE_HEADER]: PREVIEW_PROXY_RESPONSE_VERSION },
  });
const errCode = (msg: string, code: string, address?: string) =>
  Object.assign(new Error(msg), { code, ...(address && { address }) });

describe('verifyPreviewTunnelRoundTrip', () => {
  beforeEach(() => {
    vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue(['203.0.113.1']);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for DNS publication and edge registration before probing to avoid negative cache poisoning', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let published = false;
    let connected = false;
    let poisoned = false;
    let settled = false;
    const reg = Promise.withResolvers<void>();
    vi.mocked(Resolver.prototype.resolve4).mockImplementation(async () => {
      if (!published) throw errCode('not published', 'ENOTFOUND');
      return ['203.0.113.1'];
    });
    const ready = verifyPreviewTunnelRoundTrip({
      publicUrl: 'https://test.trycloudflare.com/?__lody_preview_token=secret',
      registered: reg.promise,
      fetch: async () => {
        if (!published || !connected) poisoned = true;
        if (poisoned) throw errCode('negative cache', 'ECONNRESET');
        return okRes();
      },
    }).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1_000);
    published = true;
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBe(false);
    connected = true;
    reg.resolve();
    await ready;
    expect({ poisoned, settled, timers: vi.getTimerCount() }).toEqual({
      poisoned: false,
      settled: true,
      timers: 0,
    });
  });

  it.each(['cancel', 'deadline', 'exit'] as const)(
    'releases pending registration and DNS query on %s',
    async (reason) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const ac = new AbortController();
      const reg = Promise.withResolvers<void>();
      const dns = Promise.withResolvers<string[]>();
      let cancelled = false;
      vi.mocked(Resolver.prototype.resolve4).mockReturnValue(dns.promise);
      vi.spyOn(Resolver.prototype, 'cancel').mockImplementation(() => {
        cancelled = true;
        dns.reject(errCode('DNS cancelled', 'ECANCELLED'));
      });
      const ready = verifyPreviewTunnelRoundTrip({
        publicUrl: 'https://test.trycloudflare.com',
        registered: reg.promise,
        signal: ac.signal,
        fetch: async () => {
          throw new Error('HTTP must not start');
        },
      });
      const check = expect(ready).rejects.toThrow(
        reason === 'deadline' ? '90000 ms limit' : reason
      );
      if (reason === 'deadline') await vi.advanceTimersByTimeAsync(90_000);
      else if (reason === 'exit') reg.reject(new Error('exit'));
      else ac.abort(new Error('cancel'));
      await check;
      expect({ cancelled, timers: vi.getTimerCount() }).toEqual({ cancelled: true, timers: 0 });
    }
  );

  it.each(['cancel', 'deadline'] as const)(
    'settles on %s after DNS completes while registration is still pending',
    async (reason) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const ac = new AbortController();
      const reg = Promise.withResolvers<void>();
      const ready = verifyPreviewTunnelRoundTrip({
        publicUrl: 'https://test.trycloudflare.com',
        registered: reg.promise,
        signal: ac.signal,
        fetch: async () => {
          throw new Error('HTTP must not start');
        },
      }).catch((e: Error) => e);
      try {
        await vi.advanceTimersByTimeAsync(0);
        if (reason === 'deadline') await vi.advanceTimersByTimeAsync(90_000);
        else (ac.abort(new Error('cancel')), await vi.advanceTimersByTimeAsync(0));
        expect((await ready)?.message).toContain(
          reason === 'deadline' ? '90000 ms limit' : 'cancel'
        );
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        reg.resolve();
      }
    }
  );

  it.each(['ETIMEOUT', 'ENOTFOUND', 'ENODATA', 'empty'] as const)(
    'falls back to public probe on DNS %s (immediately for server error, 1.5s budget for negatives)',
    async (kind) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.mocked(Resolver.prototype.resolve4).mockImplementation(async () => {
        if (kind === 'empty') return [];
        throw errCode('dns', kind);
      });
      let ready = false;
      const done = verifyPreviewTunnelRoundTrip({
        publicUrl: 'https://test.trycloudflare.com',
        registered: Promise.resolve(),
        fetch: async () => okRes(),
      }).then(() => (ready = true));
      if (kind !== 'ETIMEOUT') {
        await vi.advanceTimersByTimeAsync(DNS_PUBLICATION_BUDGET_MS - 1);
        expect(ready).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      await done;
      expect({ ready, timers: vi.getTimerCount() }).toEqual({ ready: true, timers: 0 });
    }
  );

  it('cancels in-flight DNS at 1.5s budget, requires proxy marker, and probes /__lody_preview_health with params', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const dns = Promise.withResolvers<string[]>();
    const reg = Promise.withResolvers<void>();
    let cancelled = false;
    vi.mocked(Resolver.prototype.resolve4).mockReturnValue(dns.promise);
    vi.spyOn(Resolver.prototype, 'cancel').mockImplementation(() => {
      cancelled = true;
      dns.reject(errCode('cancelled', 'ECANCELLED'));
    });
    const denied = expect(
      verifyPreviewTunnelRoundTrip({
        publicUrl: 'https://test.trycloudflare.com',
        registered: reg.promise,
        fetch: async () => new Response('denied', { status: 403 }),
      })
    ).rejects.toThrow('HTTP 403');
    await vi.advanceTimersByTimeAsync(DNS_PUBLICATION_BUDGET_MS);
    expect(cancelled).toBe(true);
    reg.resolve();
    await denied;

    const fetchMock = vi.fn(async () => okRes(500));
    await verifyPreviewTunnelRoundTrip({
      publicUrl: 'https://session-grant.lody.uk/heavy-ssr?__lody_preview_token=secret',
      fetch: fetchMock,
    });
    const probed = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(probed.pathname).toBe('/__lody_preview_health');
    expect(probed.searchParams.get('__lody_preview_token')).toBe('secret');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries transient propagation up to 65s+, cancels immediately, and fast-fails TLS without leaking secrets', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let ok = false;
    const ready = verifyPreviewTunnelRoundTrip({
      publicUrl: 'https://test.trycloudflare.com',
      fetch: async () => {
        if (!ok) throw new TypeError('fetch failed', { cause: errCode('TLS reset', 'ECONNRESET') });
        return okRes();
      },
    });
    await vi.advanceTimersByTimeAsync(65_000);
    ok = true;
    await vi.advanceTimersByTimeAsync(500);
    await ready;

    const ac = new AbortController();
    const cancelCheck = expect(
      verifyPreviewTunnelRoundTrip({
        publicUrl: 'https://test.trycloudflare.com',
        signal: ac.signal,
        fetch: async () => new Response(null, { status: 530, headers: { server: 'cloudflare' } }),
      })
    ).rejects.toThrow('user cancelled');
    await vi.advanceTimersByTimeAsync(5_000);
    ac.abort(new Error('user cancelled'));
    await cancelCheck;

    const tlsErr = await verifyPreviewTunnelRoundTrip({
      publicUrl: 'https://test.trycloudflare.com',
      fetch: async () => {
        throw new TypeError('fetch failed', {
          cause: new AggregateError([
            errCode('secret', 'ENETUNREACH', 'fe80::1%secret'),
            errCode('secret cert', 'CERT_HAS_EXPIRED', 'https://secret.test'),
          ]),
        });
      },
    }).catch((e: Error) => e);
    expect(tlsErr?.message).toContain('CERT_HAS_EXPIRED');
    expect(tlsErr?.message).not.toContain('secret');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ENETUNREACH', 'EHOSTUNREACH', 'aggregate', 'ECONNRESET', 'HTTP 530'] as const)(
    'retries transient %s, formats validated IPs, and bounds at 90s without leaking secrets',
    async (kind) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.mocked(Resolver.prototype.resolve4).mockRejectedValue(errCode('not yet', 'ENOTFOUND'));
      const mkCause = () =>
        kind === 'aggregate'
          ? new AggregateError(
              [
                errCode('secret', 'ENETUNREACH', '2001:db8::1'),
                errCode('secret', 'ETIMEDOUT', '192.0.2.1'),
              ],
              'secret'
            )
          : errCode('secret', kind, kind === 'ECONNRESET' ? undefined : '2001:db8::1');
      const done = verifyPreviewTunnelRoundTrip({
        publicUrl: 'https://test.trycloudflare.com/?__lody_preview_token=secret',
        registered: Promise.resolve(),
        fetch: async () => {
          if (kind === 'HTTP 530')
            return new Response('secret', { status: 530, headers: { server: 'cloudflare' } });
          throw new TypeError('secret fetch', { cause: mkCause() });
        },
      }).catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(90_000);
      const err = await done;
      expect(err?.message).toContain('90000 ms limit');
      expect(err?.message).not.toContain('secret');
      if (kind === 'HTTP 530' || kind === 'ECONNRESET') expect(err?.message).toContain(`(${kind})`);
      else expect(err?.message).toContain('IPv6 2001:db8::1');
      if (kind === 'aggregate') expect(err?.message).toContain('IPv4 192.0.2.1');
      expect(vi.getTimerCount()).toBe(0);
    }
  );
});
