import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TonboHoldManager } from '@/lib/tonbo-hold';
import {
  cloudKeepaliveCommand,
  MAX_CLOUD_KEEPALIVE_DURATION_MS,
  parseCloudKeepaliveDurationMs,
  runCloudKeepalive,
} from './cloud-keepalive';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('cloud-keepalive command', () => {
  it('parses bounded durations up to 2h and rejects out-of-range inputs', () => {
    expect(parseCloudKeepaliveDurationMs('30s')).toBe(30_000);
    expect(parseCloudKeepaliveDurationMs('15m')).toBe(900_000);
    expect(parseCloudKeepaliveDurationMs('1.5h')).toBe(5_400_000);
    expect(parseCloudKeepaliveDurationMs('2h')).toBe(MAX_CLOUD_KEEPALIVE_DURATION_MS);

    expect(() => parseCloudKeepaliveDurationMs('500ms')).toThrow('at least 1s');
    expect(() => parseCloudKeepaliveDurationMs('2h1m')).toThrow('Invalid duration');
    expect(() => parseCloudKeepaliveDurationMs('121m')).toThrow('cannot exceed 2h');
    expect(() => parseCloudKeepaliveDurationMs('3h')).toThrow('cannot exceed 2h');
    expect(() => parseCloudKeepaliveDurationMs('abc')).toThrow('Invalid duration');
  });

  it('keeps command help text vendor-neutral', () => {
    const help = cloudKeepaliveCommand.helpInformation();
    expect(help.toLowerCase()).not.toContain('tonbo');
    expect(help).toContain('cloud-keepalive');
    expect(help).toContain('--for <duration>');
  });

  it('acquires a dedicated wake hold and releases it immediately when the child exits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-keepalive-'));
    tempDirs.push(dir);
    const socketPath = path.join(dir, 'hold.sock');
    const requests: Array<{ method: string; url: string; body: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const hold = new TonboHoldManager({
      socketPath,
      holdPath: '/holds/lody-keepalive-test',
      ttlSeconds: 300,
      idleWindowMs: 0,
    });

    try {
      const exitCode = await runCloudKeepalive({
        command: ['node', '-e', 'process.exit(0)'],
        durationMs: 900_000,
        hold,
        runChild: async (spec) => {
          expect(spec.command).toBe('node');
          expect(spec.args).toEqual(['-e', 'process.exit(0)']);
          await hold.flush();
          expect(requests).toEqual([
            {
              method: 'PUT',
              url: '/holds/lody-keepalive-test',
              body: '{"seconds":300}',
            },
          ]);
          return { code: 42, signal: null };
        },
      });

      expect(exitCode).toBe(42);
      expect(requests).toEqual([
        { method: 'PUT', url: '/holds/lody-keepalive-test', body: '{"seconds":300}' },
        { method: 'DELETE', url: '/holds/lody-keepalive-test', body: '' },
      ]);
    } finally {
      await hold.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves standard signal exit codes (130 for SIGINT, 143 for SIGTERM)', async () => {
    const noopHold = { isEnabled: false, beginWork: () => {}, stop: async () => {} };
    await expect(
      runCloudKeepalive({
        command: ['node', '-e', '0'],
        durationMs: 60_000,
        hold: noopHold,
        runChild: async () => ({ code: null, signal: 'SIGINT' }),
      })
    ).resolves.toBe(130);

    await expect(
      runCloudKeepalive({
        command: ['node', '-e', '0'],
        durationMs: 60_000,
        hold: noopHold,
        runChild: async () => ({ code: null, signal: 'SIGTERM' }),
      })
    ).resolves.toBe(143);
  });

  it('awaits the shared stopHoldPromise in finally when the duration timer triggers stop before child exit', async () => {
    let stopCalls = 0;
    let releaseStop!: () => void;
    let stopSettled = false;
    const stopPromise = new Promise<void>((resolve) => {
      releaseStop = () => {
        stopSettled = true;
        resolve();
      };
    });
    const hold = {
      isEnabled: true,
      beginWork: () => {},
      stop: () => {
        stopCalls += 1;
        return stopPromise;
      },
    };

    let finishChild!: () => void;
    const childDone = new Promise<void>((resolve) => {
      finishChild = resolve;
    });

    const runPromise = runCloudKeepalive({
      command: ['node', '-e', '0'],
      durationMs: 10,
      hold,
      runChild: async () => {
        await childDone;
        return { code: 0, signal: null };
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(stopCalls).toBe(1);
    expect(stopSettled).toBe(false);

    finishChild();
    let returned = false;
    void runPromise.then(() => {
      returned = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(returned).toBe(false);

    releaseStop();
    await expect(runPromise).resolves.toBe(0);
    expect(stopCalls).toBe(1);
    expect(stopSettled).toBe(true);
  });
});
