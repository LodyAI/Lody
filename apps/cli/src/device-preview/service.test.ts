import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PREVIEW_IDLE_TIMEOUT_MS,
  type AndroidEmulatorQuality,
  type PreviewTarget,
} from '@lody/shared';
import type { QuickTunnelClosed } from '@/preview/quick-tunnel-session';
import type { Logger } from '@/utils/logger';
import { DeviceControlLeases, DevicePreviewService, type DeviceCommand } from './service';

const deviceId = '5519CB11-71C9-46D9-AEFF-73C96F1104E0';
const target: PreviewTarget = { protocol: 'http', host: '127.0.0.1', port: 2, path: '/' };
const logger = new Proxy({} as Logger, {
  get: (_, k) => (k === 'child' ? () => logger : async () => {}),
});
const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
};
const services: DevicePreviewService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.closeAll()));
  vi.useRealTimers();
});

function fixture(
  opts: {
    workspaceId?: string;
    platform?: 'ios' | 'android';
    leases?: DeviceControlLeases;
    boot?: () => Promise<void>;
    tunnelGate?: () => Promise<void>;
    stopCapture?: () => Promise<void>;
    shutdown?: (id: string) => Promise<void>;
    authorize?: (req: { sessionId: string }) => Promise<void | string>;
    viewerAttachTimeoutMs?: number;
    closedOnStart?: () => Promise<void | 'idle'>;
  } = {}
) {
  const platform = opts.platform ?? 'ios';
  const onAgent = vi.fn(async (_s: string, _op: string) => {});
  const ready = deferred();
  const remoteReady = deferred();
  const tunnelClosed = deferred<QuickTunnelClosed>();
  const procClosed = deferred();
  let tunnelOutcome: QuickTunnelClosed = {};
  let starts = 0,
    tunnels = 0,
    localClosed = 0,
    released = false;
  let tunnelPath: string | undefined,
    finishTunnel = () => {};
  let capSig: AbortSignal | undefined, capAbortedBeforeClose: boolean | undefined;
  const qualities: Array<AndroidEmulatorQuality | undefined> = [];
  const epBase = {
    target,
    capabilities: { visualAnnotation: false, shareable: false },
    createdAt: 0,
  };
  const service = new DevicePreviewService({
    workspaceId: opts.workspaceId ?? 'w',
    logger,
    runtimeBaseUrl: 'https://example.test',
    leases: opts.leases ?? new DeviceControlLeases(),
    authorize: opts.authorize ?? (async () => {}),
    onAgentPreviewStarted: onAgent,
    adapter: {
      platform,
      viewerAttachTimeoutMs: opts.viewerAttachTimeoutMs,
      normalize: (id) => (platform === 'ios' ? id.toUpperCase() : id),
      environmentMessage: 'unavailable',
      list: async () => [
        {
          id: deviceId,
          name: 'Dev',
          runtime: 'OS',
          deviceType: 'Phone',
          state: opts.boot ? 'Shutdown' : 'Booted',
          available: true,
          occupancy: 'available',
        },
      ],
      prepare: async () => '/managed/runtime',
      boot: opts.boot ?? (async () => {}),
      shutdown: opts.shutdown,
      open: async (_r, _d, sig, q) => {
        starts++;
        qualities.push(q);
        capSig = sig;
        return {
          closed: opts.closedOnStart?.() ?? procClosed.promise,
          stop: async () => {
            await opts.stopCapture?.();
            procClosed.resolve();
          },
          gateway: async () => ({
            port: 2,
            path: '/simulator/secret/',
            remotePath: '/simulator/secret/remote/',
            close: async () => {
              capAbortedBeforeClose = capSig?.aborted;
              released = true;
            },
          }),
        };
      },
    },
    localProxy: {
      acquire: async () => {
        ready.resolve();
        return {
          ...epBase,
          endpointId: 'l',
          kind: 'local-proxy',
          viewerUrl: 'http://127.0.0.1:2/?t=1',
        };
      },
      closeSession: async () => void localClosed++,
    },
    tunnel: (o) => {
      tunnels++;
      tunnelPath = o.target.path;
      const closed = deferred<QuickTunnelClosed>();
      finishTunnel = () => {
        closed.resolve(tunnelOutcome);
        tunnelClosed.resolve(tunnelOutcome);
      };
      return {
        ready: (opts.tunnelGate?.() ?? Promise.resolve()).then(() => {
          remoteReady.resolve();
          return {
            ...epBase,
            endpointId: 'r',
            kind: 'quick-tunnel' as const,
            viewerUrl: 'https://p.test/?t=2',
          };
        }),
        closed: closed.promise,
        cancel: finishTunnel,
        activity: () => true,
      };
    },
  });
  services.push(service);
  return {
    service,
    call: (command: DeviceCommand, sessionId = 's') =>
      service.control({ sessionId, requestedByUserId: 'u', command }, false),
    remote: (command: DeviceCommand, cur?: () => boolean) =>
      service.control(
        { sessionId: 's', requestedByUserId: 'u', command },
        true,
        async () => {},
        cur
      ),
    agent: (command: DeviceCommand) =>
      service.controlFromAgent({ sessionId: 's', requestedByUserId: 'u', command }),
    onAgent,
    ready: ready.promise,
    remoteReady: remoteReady.promise,
    tunnelClosed: tunnelClosed.promise,
    setOutcome: (o: QuickTunnelClosed) => (tunnelOutcome = o),
    finishTunnel: () => finishTunnel(),
    stats: () => ({
      starts,
      tunnels,
      tunnelPath,
      localClosed,
      released,
      capStarted: capSig !== undefined,
      capAbortedBeforeClose,
    }),
    qualities,
  };
}

describe('device-preview lifecycle & leases', () => {
  it('enforces case-sensitive leases, generation fencing, and dual local/remote endpoints', async () => {
    const leases = new DeviceControlLeases();
    expect([
      leases.acquire('android:A', '1', 'g1'),
      leases.acquire('android:a', '2', 'g2'),
    ]).toEqual([true, true]);
    leases.release('android:A', '1', 'stale');
    expect(leases.occupancy('android:A', '2')).toBe('other-session');
    leases.release('android:A', '1', 'g1');
    expect(leases.acquire('android:A', '2', 'g3')).toBe(true);
    leases.release('android:A', '1', 'g1');
    expect(leases.occupancy('android:A', '1')).toBe('other-session');

    for (const first of ['local', 'remote'] as const) {
      const a = fixture();
      a.service.enableRemote();
      const start = await (first === 'local' ? a.call : a.remote)({
        action: 'start',
        id: deviceId,
      });
      await (first === 'local' ? a.ready : a.remoteReady);
      const attach = first === 'local' ? a.remote : a.call;
      const replies = await Promise.all([
        attach({ action: 'status' }),
        attach({ action: 'status' }),
      ]);
      expect(replies.every((r) => r.preview?.operationId === start.preview?.operationId)).toBe(
        true
      );
      await Promise.all([a.ready, a.remoteReady]);
      expect((await a.call({ action: 'status' })).preview).toMatchObject({
        phase: 'ready',
        transport: 'local',
      });
      expect((await a.remote({ action: 'status' })).preview).toMatchObject({
        phase: 'ready',
        transport: 'remote',
      });
      expect(a.stats()).toMatchObject({
        starts: 1,
        tunnels: 1,
        tunnelPath: '/simulator/secret/remote/',
      });
      await a.remote({ action: 'stop', operationId: start.preview!.operationId });
      expect(a.stats().capAbortedBeforeClose).toBe(false);
      expect((await a.call({ action: 'list' })).devices?.[0]?.occupancy).toBe('available');
    }
  });

  it('isolates tunnel failures/retries, fails op on cleanup error, and fences remote revocation', async () => {
    let attempt = 0;
    const a = fixture({
      tunnelGate: () => (attempt++ === 0 ? Promise.reject(Error('offline')) : Promise.resolve()),
    });
    a.service.enableRemote();
    const local = await a.call({ action: 'start', id: deviceId });
    await a.ready;
    await a.remote({ action: 'status' });
    await a.tunnelClosed;
    expect((await a.remote({ action: 'status' })).preview).toMatchObject({
      phase: 'failed',
      viewerUrl: undefined,
    });
    expect((await a.call({ action: 'status' })).preview?.phase).toBe('ready');
    expect((await a.remote({ action: 'start', id: deviceId })).preview?.operationId).toBe(
      local.preview?.operationId
    );
    await a.remoteReady;
    expect(a.stats()).toMatchObject({ starts: 1, tunnels: 2, localClosed: 0 });
    a.setOutcome({ cleanupFailed: true, error: Error('cleanup') });
    a.finishTunnel();
    const stopped = await a.call({ action: 'stop', operationId: local.preview!.operationId });
    expect(stopped.preview).toMatchObject({
      phase: 'failed',
      message: 'Simulator resource cleanup failed.',
    });
    expect(a.stats().localClosed).toBe(1);

    const proof = deferred();
    const entered = deferred();
    let current = true;
    const b = fixture({ authorize: async () => (entered.resolve(), await proof.promise) });
    b.service.enableRemote();
    const pending = b.remote({ action: 'start', id: deviceId }, () => current);
    await entered.promise;
    current = false;
    proof.resolve();
    expect((await pending).success).toBe(false);
    expect((await b.call({ action: 'list' })).devices?.[0]?.occupancy).toBe('available');
  });

  it('defers agent capture, serializes workspaces, retains unsafe leases, and guards user-only shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const ag = fixture();
    const first = await ag.agent({ action: 'start', id: deviceId });
    expect(ag.onAgent).toHaveBeenCalledWith('s', first.preview!.operationId);
    expect(ag.stats().capStarted).toBe(false);
    await vi.advanceTimersByTimeAsync(DEFAULT_PREVIEW_IDLE_TIMEOUT_MS);
    expect((await ag.agent({ action: 'status' })).preview?.phase).toBe('closed');
    ag.onAgent.mockRejectedValueOnce(Error('offline'));
    const next = await ag.agent({ action: 'start', id: deviceId });
    await ag.call({ action: 'status' });
    await ag.ready;
    await ag.agent({ action: 'stop', operationId: first.preview!.operationId });
    expect((await ag.agent({ action: 'status' })).preview?.phase).toBe('ready');
    await ag.agent({ action: 'stop', operationId: next.preview!.operationId });

    vi.useRealTimers();
    const leases = new DeviceControlLeases();
    const boot = deferred();
    const a = fixture({ workspaceId: 'a', leases, boot: () => boot.promise });
    const b = fixture({ workspaceId: 'b', leases });
    const [r1, r2] = await Promise.all([
      a.call({ action: 'start', id: deviceId }),
      b.call({ action: 'start', id: deviceId.toLowerCase() }),
    ]);
    expect([r1.success, r2.error]).toEqual([true, 'occupied']);
    boot.resolve();
    await a.ready;
    await a.call({ action: 'stop', operationId: r1.preview!.operationId });
    expect(a.stats().released).toBe(true);

    let held = false;
    const shutdown = vi.fn(
      async () => void (held = leases.occupancy(`ios:${deviceId}`, 'other') === 'other-session')
    );
    const c = fixture({ workspaceId: 'c', leases, shutdown });
    const s1 = await c.agent({ action: 'start', id: deviceId });
    expect(
      await c.agent({ action: 'stop', operationId: s1.preview!.operationId, shutdownDevice: true })
    ).toMatchObject({ success: false, error: 'denied' });
    expect(
      await c.call({ action: 'stop', operationId: s1.preview!.operationId, shutdownDevice: true })
    ).toMatchObject({ success: true });
    expect([
      shutdown.mock.calls.length,
      held,
      leases.occupancy(`ios:${deviceId}`, 'other'),
    ]).toEqual([1, true, 'available']);

    const stuck = fixture({
      workspaceId: 'd',
      leases,
      stopCapture: async () => {
        throw Error('stuck');
      },
    });
    const s2 = await stuck.call({ action: 'start', id: deviceId });
    await stuck.ready;
    await stuck.call({ action: 'stop', operationId: s2.preview!.operationId });
    expect((await b.call({ action: 'start', id: deviceId })).error).toBe('occupied');
  });

  it('binds child tabs, auto-resumes viewer idle closes, and expires unattended Android agent starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const cleanStart = deferred();
    const cleanAllow = deferred();
    const closed = deferred<void | 'idle'>();
    let opens = 0;
    const a = fixture({
      platform: 'android',
      viewerAttachTimeoutMs: 30_000,
      authorize: async (r) => (r.sessionId === 'child' ? 'first' : undefined),
      closedOnStart: () => (++opens === 1 ? closed.promise : new Promise(() => {})),
      stopCapture: async () => {
        cleanStart.resolve();
        await cleanAllow.promise;
      },
    });
    const start = await a.call({ action: 'start', id: deviceId, quality: 'saver' }, 'first');
    await a.ready;
    expect((await a.call({ action: 'status' }, 'child')).preview?.operationId).toBe(
      start.preview!.operationId
    );
    await a.service.closeSession('child');
    expect((await a.call({ action: 'status' }, 'first')).preview?.phase).toBe('ready');
    closed.resolve('idle');
    await cleanStart.promise;
    expect((await a.call({ action: 'start', id: deviceId }, 'second')).error).toBe('occupied');
    cleanAllow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await a.call({ action: 'status', operationId: start.preview!.operationId }, 'first');
    await a.service.controlFromAgent({
      sessionId: 'first',
      requestedByUserId: 'u',
      command: { action: 'status' },
    });
    expect(a.qualities).toEqual(['saver']);
    const [r1, r2] = await Promise.all([
      a.call({ action: 'status' }, 'first'),
      a.call({ action: 'status' }, 'child'),
    ]);
    expect(r1.preview?.operationId).toBe(r2.preview?.operationId);
    expect(r1.preview?.operationId).not.toBe(start.preview!.operationId);

    const boot = deferred();
    const b = fixture({
      platform: 'android',
      viewerAttachTimeoutMs: 30_000,
      boot: () => boot.promise,
    });
    await b.agent({ action: 'start', id: deviceId });
    await vi.advanceTimersByTimeAsync(60_000);
    boot.resolve();
    await vi.advanceTimersByTimeAsync(29_999);
    expect((await b.call({ action: 'list' }, 'second')).devices?.[0]?.occupancy).toBe(
      'other-session'
    );
    await vi.advanceTimersByTimeAsync(1);
    expect((await b.call({ action: 'list' }, 'second')).devices?.[0]?.occupancy).toBe('available');
    await b.call({ action: 'status' });
    await b.ready;
    expect(b.qualities).toEqual(['clear']);
  });
});
