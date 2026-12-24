import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveTonboHoldIdleWindowMs,
  resolveTonboHoldSocketPath,
  resolveTonboHoldTtlSeconds,
  TonboHoldManager,
  type TonboHoldTimers,
} from './tonbo-hold';

type RecordedHoldRequest = {
  method: string;
  url: string;
  host: string | undefined;
  body: string;
};

type ScheduledTimer = {
  id: number;
  runAt: number;
  intervalMs: number | null;
  callback: () => void;
};

function createFakeClockAndTimers(initialMs = 1_000_000): {
  timers: TonboHoldTimers;
  advanceBy: (ms: number) => void;
  pendingCount: () => number;
} {
  let nowMs = initialMs;
  let nextId = 1;
  const scheduled = new Map<number, ScheduledTimer>();

  const timers: TonboHoldTimers = {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      scheduled.set(id, { id, runAt: nowMs + Math.max(0, ms), intervalMs: null, callback: fn });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (handle) => {
      scheduled.delete(handle as unknown as number);
    },
    setInterval: (fn, ms) => {
      const id = nextId++;
      const intervalMs = Math.max(1, ms);
      scheduled.set(id, { id, runAt: nowMs + intervalMs, intervalMs, callback: fn });
      return id as unknown as ReturnType<typeof globalThis.setInterval>;
    },
    clearInterval: (handle) => {
      scheduled.delete(handle as unknown as number);
    },
  };

  const advanceBy = (ms: number) => {
    const targetMs = nowMs + ms;
    while (true) {
      let earliest: ScheduledTimer | null = null;
      for (const timer of scheduled.values()) {
        if (timer.runAt <= targetMs && (!earliest || timer.runAt < earliest.runAt)) {
          earliest = timer;
        }
      }
      if (!earliest) {
        nowMs = targetMs;
        return;
      }
      nowMs = earliest.runAt;
      if (earliest.intervalMs !== null) {
        earliest.runAt += earliest.intervalMs;
      } else {
        scheduled.delete(earliest.id);
      }
      earliest.callback();
    }
  };

  return { timers, advanceBy, pendingCount: () => scheduled.size };
}

async function startUnixHoldServer(
  socketPath: string,
  handler?: (req: RecordedHoldRequest, res: http.ServerResponse) => void
): Promise<{
  requests: RecordedHoldRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedHoldRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RecordedHoldRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        host: req.headers.host,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      if (handler) {
        handler(recorded, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    requests,
    close: async () =>
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-tonbo-hold-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('TonboHoldManager config helpers', () => {
  it('resolves socket path, clamped TTL seconds, and idle window from environment', () => {
    expect(resolveTonboHoldSocketPath({})).toBe('/run/tonbo-hold.sock');
    expect(resolveTonboHoldSocketPath({ LODY_TONBO_HOLD_SOCKET: '  /tmp/custom.sock  ' })).toBe(
      '/tmp/custom.sock'
    );

    expect(resolveTonboHoldTtlSeconds({})).toBe(600);
    expect(resolveTonboHoldTtlSeconds({ LODY_TONBO_HOLD_TTL_SECONDS: '15' })).toBe(60);
    expect(resolveTonboHoldTtlSeconds({ LODY_TONBO_HOLD_TTL_SECONDS: '9999' })).toBe(3600);
    expect(resolveTonboHoldTtlSeconds({ LODY_TONBO_HOLD_TTL_SECONDS: '450' })).toBe(450);
    expect(resolveTonboHoldTtlSeconds({ LODY_TONBO_HOLD_TTL_SECONDS: 'not-a-number' })).toBe(600);

    expect(resolveTonboHoldIdleWindowMs({})).toBe(600_000);
    expect(resolveTonboHoldIdleWindowMs({ LODY_TONBO_HOLD_IDLE_MS: '120000' })).toBe(120_000);
    expect(resolveTonboHoldIdleWindowMs({ LODY_TONBO_HOLD_IDLE_MS: '-10' })).toBe(600_000);
  });
});

describe('TonboHoldManager (assumes Tonbo suspends idle machines when /holds/lody-active is absent)', () => {
  it('stays a no-op on user machines when the Unix socket does not exist', async () => {
    const dir = makeTempDir();
    const missingSocket = path.join(dir, 'missing.sock');
    const regularFile = path.join(dir, 'not-a-socket');
    fs.writeFileSync(regularFile, 'plain-file');

    const { timers, pendingCount } = createFakeClockAndTimers();
    const missingManager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: missingSocket },
      timers,
    });
    const nonSocketManager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: regularFile },
      timers,
    });

    expect(missingManager.isEnabled).toBe(false);
    expect(nonSocketManager.isEnabled).toBe(false);

    missingManager.beginWork('turn-1');
    missingManager.markActivity('rpc');
    missingManager.endWork('turn-1');
    await missingManager.stop();
    expect(pendingCount()).toBe(0);
  });

  it('acquires on activity, renews every 60s, extends on new activity, and deletes after idle window', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'hold.sock');
    const server = await startUnixHoldServer(socketPath);
    cleanups.push(server.close);

    const { timers, advanceBy, pendingCount } = createFakeClockAndTimers();
    const manager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      timers,
    });
    cleanups.push(() => manager.stop());

    expect(manager.isEnabled).toBe(true);

    manager.markActivity('incoming-user-turn');
    await manager.flush();
    expect(server.requests).toEqual([
      {
        method: 'PUT',
        url: '/holds/lody-active',
        host: 'tonbo',
        body: '{"seconds":600}',
      },
    ]);

    // Advance 240s: 60s, 120s, 180s, 240s should renew 4 times.
    advanceBy(240_000);
    await manager.flush();
    expect(server.requests).toHaveLength(5);
    expect(server.requests.every((r) => r.method === 'PUT')).toBe(true);

    // New activity at t=240s resets the 600s idle window to t=840s without immediate duplicate PUT.
    manager.markActivity('machine-rpc');
    await manager.flush();
    expect(server.requests).toHaveLength(5);

    // Advance 599s (t=839s): still inside idle window; renewals at 300s..780s (9 renewals).
    advanceBy(599_000);
    await manager.flush();
    expect(server.requests).toHaveLength(14);
    expect(server.requests.every((r) => r.method === 'PUT')).toBe(true);

    // Advance 1s to t=840s: idle window expires cleanly and releases the hold without a spurious PUT.
    advanceBy(1_000);
    await manager.flush();
    expect(server.requests).toHaveLength(15);
    expect(server.requests[14]).toMatchObject({
      method: 'DELETE',
      url: '/holds/lody-active',
      host: 'tonbo',
    });
    expect(pendingCount()).toBe(0);
  });

  it('holds across long ref-counted active work and releases only after post-work idle window', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'hold.sock');
    const server = await startUnixHoldServer(socketPath);
    cleanups.push(server.close);

    const { timers, advanceBy } = createFakeClockAndTimers();
    const manager = new TonboHoldManager({
      env: {
        LODY_TONBO_HOLD_SOCKET: socketPath,
        LODY_TONBO_HOLD_TTL_SECONDS: '420',
        LODY_TONBO_HOLD_IDLE_MS: '180000',
      },
      timers,
    });
    cleanups.push(() => manager.stop());

    manager.beginWork('turn-1');
    manager.beginWork('permission-1');
    // Duplicate beginWork for the same ID is idempotent.
    manager.beginWork('turn-1');
    await manager.flush();
    expect(server.requests).toEqual([
      {
        method: 'PUT',
        url: '/holds/lody-active',
        host: 'tonbo',
        body: '{"seconds":420}',
      },
    ]);

    // Work runs for 7 minutes (> 3 minute idle window): hold stays active and renews every 60s.
    advanceBy(420_000);
    await manager.flush();
    expect(server.requests).toHaveLength(8);
    expect(server.requests.every((r) => r.method === 'PUT')).toBe(true);

    // Ending one work item keeps the hold alive while the second remains active.
    manager.endWork('permission-1');
    advanceBy(240_000);
    await manager.flush();
    expect(server.requests.every((r) => r.method === 'PUT')).toBe(true);

    // Ending the last work item starts the 180s rolling idle window.
    manager.endWork('turn-1');
    // Idempotent duplicate endWork does not reset or break state.
    manager.endWork('turn-1');

    advanceBy(179_000);
    await manager.flush();
    expect(server.requests.every((r) => r.method === 'PUT')).toBe(true);

    advanceBy(1_000);
    await manager.flush();
    expect(server.requests.at(-1)?.method).toBe('DELETE');
  });

  it('releases the hold immediately on clean shutdown', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'hold.sock');
    const server = await startUnixHoldServer(socketPath);
    cleanups.push(server.close);

    const { timers, pendingCount } = createFakeClockAndTimers();
    const manager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      timers,
    });

    manager.beginWork('turn-active');
    await manager.flush();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT']);

    await manager.stop();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT', 'DELETE']);
    expect(pendingCount()).toBe(0);

    // Post-stop activity is ignored cleanly.
    manager.markActivity('after-stop');
    await manager.flush();
    expect(server.requests).toHaveLength(2);
  });

  it('handles socket errors and non-2xx responses without throwing and recovers on next renewal', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'hold.sock');
    let failRequests = true;
    const server = await startUnixHoldServer(socketPath, (_req, res) => {
      if (failRequests) {
        res.writeHead(503);
        res.end('unavailable');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    cleanups.push(server.close);

    const logger = { debug: vi.fn(), warn: vi.fn() };
    const { timers, advanceBy } = createFakeClockAndTimers();
    const manager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      timers,
      logger,
    });
    cleanups.push(() => manager.stop());

    manager.beginWork('turn-1');
    await manager.flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Subsequent errors stay at debug level instead of spamming warn every tick.
    advanceBy(60_000);
    await manager.flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalled();

    // Socket recovers: next renewal acquires cleanly, and stop deletes the active hold.
    failRequests = false;
    advanceBy(60_000);
    await manager.flush();
    await manager.stop();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT', 'PUT', 'PUT', 'DELETE']);

    // Closing the server before a final stop still degrades without throwing.
    await server.close();
    const closedSocketManager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      timers,
      logger,
    });
    closedSocketManager.markActivity('offline-socket');
    await closedSocketManager.flush();
    await expect(closedSocketManager.stop()).resolves.toBeUndefined();
  });

  it('derives default renewal interval from effective TTL so short holds renew before expiry', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'hold.sock');
    const server = await startUnixHoldServer(socketPath);
    cleanups.push(server.close);

    const { timers, advanceBy } = createFakeClockAndTimers();
    const shortManager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath, LODY_TONBO_HOLD_TTL_SECONDS: '60' },
      timers,
    });
    cleanups.push(() => shortManager.stop());

    expect(shortManager.ttlSeconds).toBe(60);
    expect(shortManager.renewIntervalMs).toBe(20_000);

    shortManager.beginWork('short-turn');
    await shortManager.flush();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT']);

    // Renews at 20s and 40s, well before the 60s TTL expires.
    advanceBy(19_999);
    await shortManager.flush();
    expect(server.requests).toHaveLength(1);

    advanceBy(1);
    await shortManager.flush();
    expect(server.requests).toHaveLength(2);

    advanceBy(20_000);
    await shortManager.flush();
    expect(server.requests).toHaveLength(3);

    const defaultManager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      timers,
    });
    cleanups.push(() => defaultManager.stop());
    expect(defaultManager.ttlSeconds).toBe(600);
    expect(defaultManager.idleWindowMs).toBe(600_000);
    expect(defaultManager.renewIntervalMs).toBe(60_000);
  });

  it('re-acquires the hold immediately when new work begins while an idle DELETE is in flight or drops its response', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'hold.sock');
    let deleteCount = 0;
    let resolveDeleteArrived!: (release: (dropConnection?: boolean) => void) => void;
    let deleteArrivedPromise = new Promise<(dropConnection?: boolean) => void>((resolve) => {
      resolveDeleteArrived = resolve;
    });

    const server = await startUnixHoldServer(socketPath, (req, res) => {
      if (req.method === 'DELETE' && deleteCount < 2) {
        deleteCount += 1;
        resolveDeleteArrived((dropConnection = false) => {
          if (dropConnection) {
            res.destroy();
            return;
          }
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    cleanups.push(server.close);

    const { timers } = createFakeClockAndTimers();
    const manager = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath, LODY_TONBO_HOLD_IDLE_MS: '0' },
      timers,
    });
    cleanups.push(() => manager.stop());

    manager.beginWork('turn-a');
    await manager.flush();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT']);

    manager.endWork('turn-a');
    const releaseFirstDelete = await deleteArrivedPromise;
    manager.beginWork('turn-b');
    releaseFirstDelete(false);
    await manager.flush();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT', 'DELETE', 'PUT']);

    deleteArrivedPromise = new Promise<(dropConnection?: boolean) => void>((resolve) => {
      resolveDeleteArrived = resolve;
    });
    manager.endWork('turn-b');
    const releaseSecondDelete = await deleteArrivedPromise;
    manager.beginWork('turn-c');
    releaseSecondDelete(true);
    await manager.flush();
    expect(server.requests.map((r) => r.method)).toEqual(['PUT', 'DELETE', 'PUT', 'DELETE', 'PUT']);
  });
});
