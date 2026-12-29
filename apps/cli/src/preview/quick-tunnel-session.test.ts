import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREVIEW_IDLE_TIMEOUT_MS, type SessionId } from '@lody/shared';
import { createLogger } from '@/utils/logger';
import { CloudflaredError } from './cloudflared-process';
import { QuickTunnelSession } from './quick-tunnel-session';

const logger = createLogger({ level: 'silent', transports: 'console' });

function fixture(overrides: Partial<ConstructorParameters<typeof QuickTunnelSession>[0]> = {}) {
  let now = 1_800_000_000_000;
  let proxyOrigin = '';
  const exited = Promise.withResolvers<CloudflaredError | null>();
  const session = new QuickTunnelSession({
    sessionId: 'session-quick-test' as SessionId,
    target: { protocol: 'http', host: '127.0.0.1', port: 5173 },
    logger,
    runtimeBaseUrl: 'https://runtime.example.test',
    now: () => now,
    download: async () => '/synthetic/cloudflared',
    start: async (o) => {
      proxyOrigin = o.proxyOrigin;
      return {
        origin: 'https://synthetic-preview.trycloudflare.com',
        registered: Promise.resolve(),
        closed: exited.promise,
        stop: async () => exited.resolve(null),
      };
    },
    verify: async () => undefined,
    ...overrides,
  });
  return { session, exited, advance: (ms: number) => (now += ms), proxyOrigin: () => proxyOrigin };
}

describe('QuickTunnelSession ownership and idle expiry', () => {
  afterEach(() => vi.useRealTimers());

  it('expires at one hour without renewal from status/probes and releases its listener', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { session, advance, proxyOrigin } = fixture();
    await session.ready;
    const deadline = session.expiresAt;
    advance(59 * 60_000);
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(session.active).toBe(true);
    expect(session.activity(false)).toBe(true);
    expect(session.expiresAt).toBe(deadline);
    advance(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await session.closed).toEqual({ reason: 'idle_timeout' });
    expect(session.active).toBe(false);
    vi.useRealTimers();
    await expect(fetch(proxyOrigin())).rejects.toThrow();
  });

  it('renews real activity but never revives an expired endpoint after a delayed timer', async () => {
    const { session, advance } = fixture();
    await session.ready;
    const first = session.expiresAt ?? 0;
    advance(30 * 60_000);
    expect(session.activity(true)).toBe(true);
    expect(session.expiresAt).toBe(first + 30 * 60_000);
    advance(DEFAULT_PREVIEW_IDLE_TIMEOUT_MS);
    expect(session.activity(true)).toBe(false);
    expect(await session.closed).toEqual({ reason: 'idle_timeout' });
    expect(session.activity(true)).toBe(false);
  });

  it('cancels acquisition and rejects a late download result without activating', async () => {
    const downloaded = Promise.withResolvers<string>();
    const { session } = fixture({ download: async () => downloaded.promise });
    const ready = expect(session.ready).rejects.toThrow('revoked');
    session.cancel('revoked');
    downloaded.resolve('/synthetic/cloudflared');
    await ready;
    expect(await session.closed).toEqual({ reason: 'revoked' });
    expect(session.active).toBe(false);
  });

  it('closes active endpoint on child exit and retains actual error', async () => {
    const { session, exited, proxyOrigin } = fixture();
    await session.ready;
    const error = new CloudflaredError('connection', 'synthetic process exit');
    exited.resolve(error);
    expect((await session.closed).error).toBe(error);
    expect(session.active).toBe(false);
    await expect(fetch(proxyOrigin())).rejects.toThrow();
  });

  it('surfaces cleanup failures as AggregateError and tears down on verify failure', async () => {
    const failingStop = fixture({
      start: async () => ({
        origin: 'https://synthetic-preview.trycloudflare.com',
        registered: Promise.resolve(),
        closed: new Promise(() => undefined),
        stop: async () => {
          throw new Error('synthetic cleanup failure');
        },
      }),
    }).session;
    await failingStop.ready;
    await expect(failingStop.close('revoked')).rejects.toThrow('cleanup failed');
    const res = await failingStop.closed;
    expect(res.error).toBeInstanceOf(AggregateError);
    expect(res.cleanupFailed).toBe(true);
    expect(failingStop.active).toBe(false);

    const original = new Error('Public route timed out');
    let origin = '';
    const badVerify = fixture({
      verify: async () => {
        throw original;
      },
      start: async (o) => {
        origin = o.proxyOrigin;
        return {
          origin: 'https://synthetic-preview.trycloudflare.com',
          registered: Promise.resolve(),
          closed: new Promise(() => undefined),
          stop: async () => expect(o.signal.aborted).toBe(true),
        };
      },
    }).session;
    await expect(badVerify.ready).rejects.toBe(original);
    expect((await badVerify.closed).error).toBe(original);
    expect(badVerify.active).toBe(false);
    await expect(fetch(origin)).rejects.toThrow();
  });
});
