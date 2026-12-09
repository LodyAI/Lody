import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeProcessApi } from '@lody/shared/node/process';
import { startCloudflaredNative, type CloudflaredProcess } from './cloudflared-worker';

class ControlledChild extends ChildProcess {
  override stdin = new PassThrough();
  override stdout = new PassThrough();
  override stderr = new PassThrough();
  override stdio: [PassThrough, PassThrough, PassThrough, null, null] = [
    this.stdin,
    this.stdout,
    this.stderr,
    null,
    null,
  ];
  override pid: number | undefined = 4242;
  signals: Array<NodeJS.Signals | number> = [];
  exitOnSignal = true;
  override kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (this.exitOnSignal) this.exit(null, typeof signal === 'string' ? signal : null);
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null) {
    Object.assign(this, { exitCode: code, signalCode: signal });
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
  log(message: string, level = 'info', error?: string) {
    this.stderr.write(`${JSON.stringify({ message, level, error })}\n`);
  }
}

const launches: Array<Promise<CloudflaredProcess>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const pending of launches.splice(0)) {
    const [res] = await Promise.allSettled([pending]);
    if (res?.status === 'fulfilled') await res.value.stop();
  }
});

function launch() {
  const spawned = Promise.withResolvers<ControlledChild>();
  let cur: ControlledChild | undefined;
  const result = startCloudflaredNative({
    binary: '/managed/cloudflared',
    proxyOrigin: 'http://127.0.0.1:5173',
    signal: new AbortController().signal,
    nodeProcess: {
      platform: 'linux',
      spawn: () => ((cur = new ControlledChild()), spawned.resolve(cur), cur),
      spawnIpcChild: () => {
        throw new Error('unexpected IPC child');
      },
      spawnSync: () => {
        throw new Error('cloudflared is never run synchronously');
      },
      kill: (target, signal) => {
        if (
          !cur ||
          Math.abs(target) !== cur.pid ||
          cur.exitCode !== null ||
          cur.signalCode !== null
        )
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        if (signal !== 0) cur.kill(signal);
      },
    } satisfies NodeProcessApi,
  });
  launches.push(result);
  return { result, spawned: spawned.promise };
}

describe('cloudflared native process ownership', () => {
  it('tolerates split plain-text/JSON lines, tracks registration, and redacts URLs on exit', async () => {
    const run = launch();
    const child = await run.spawned;
    child.stderr.write('native startup diagnostic\n');
    const line = JSON.stringify({ message: '| https://fixture-quick.trycloudflare.com |' });
    child.stderr.write(line.slice(0, 19));
    child.stderr.write(`${line.slice(19)}\n`);
    const handle = await run.result;
    expect(handle.origin).toBe('https://fixture-quick.trycloudflare.com');
    child.stderr.write(`plain\n${JSON.stringify({ message: 'Registered tunnel connection' })}\n`);
    await expect(handle.registered).resolves.toBeUndefined();
    child.log(
      'Unable to reach https://example.test/?token=secret',
      'error',
      'timeout https://proxy.test/?cred=secret'
    );
    child.exit(1, null);
    const failure = await handle.closed;
    expect(failure?.message).toContain('Unable to reach [url]');
    expect(failure?.message).toContain('timeout [url]');
    expect(failure?.message).not.toContain('secret');
  });

  it('tolerates message-less zerolog JSON error lines without terminating an active tunnel', async () => {
    const run = launch();
    const child = await run.spawned;
    child.log('| https://fixture-quick.trycloudflare.com |');
    const handle = await run.result;
    child.stderr.write(
      `${JSON.stringify({
        level: 'error',
        error: 'Incoming request ended abruptly: context canceled https://local.test/?tok=secret',
        time: '2026-12-09T05:01:00Z',
      })}\n`
    );
    child.log('Registered tunnel connection');
    await expect(handle.registered).resolves.toBeUndefined();
    expect(child.signals).toEqual([]);
    child.exit(1, null);
    const failure = await handle.closed;
    expect(failure?.message).toContain('Incoming request ended abruptly: context canceled [url]');
    expect(failure?.message).not.toContain('secret');
  });

  it.each([
    ['invalid JSON', JSON.stringify({ message: 42 }), 'Invalid cloudflared JSON output'],
    [
      'invalid origin',
      JSON.stringify({ message: '| https://attacker.test |' }),
      'Invalid cloudflared JSON output',
    ],
    ['oversized log', 'x'.repeat(64 * 1024 + 1), 'cloudflared log line exceeded its size limit'],
  ])('preserves %s after allocation through shutdown', async (_label, line, expected) => {
    const run = launch();
    const child = await run.spawned;
    child.log('| https://fixture-quick.trycloudflare.com |');
    const handle = await run.result;
    child.exitOnSignal = false;
    const regFail = handle.registered.catch((e: unknown) => e);
    child.stderr.write(`${line}\n`);
    child.log('Failed to initialize DNS', 'error', 'operation was canceled');
    child.exit(0, null);
    const failure = await handle.closed;
    expect(failure?.message).toBe(expected);
    expect(await regFail).toBe(failure);
  });

  it('rejects registration on early exit and fails invalid origin immediately', async () => {
    const r1 = launch();
    const c1 = await r1.spawned;
    c1.log('| https://fixture-quick.trycloudflare.com |');
    const h1 = await r1.result;
    const regErr = h1.registered.catch((e: unknown) => e);
    c1.exit(1, null);
    expect((await h1.closed)?.message).toContain('cloudflared exited');
    expect(await regErr).toBe(await h1.closed);

    const r2 = launch();
    const rej2 = expect(r2.result).rejects.toThrow('Invalid cloudflared JSON output');
    const c2 = await r2.spawned;
    c2.log('| https://attacker.test |');
    await rej2;
    expect(c2.signals).toEqual(['SIGTERM']);
  });

  it('preserves trailing plain-text stderr errors (including 429 rate limits) and clears stale pre-JSON diagnostics', async () => {
    const r1 = launch();
    const rej1 = r1.result.catch((e: unknown) => e as Error);
    const c1 = await r1.spawned;
    c1.log('Requesting new quick Tunnel on trycloudflare.com...');
    c1.stderr.write(
      'quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed https://api.trycloudflare.com/?secret=1'
    );
    c1.exit(1, null);
    const err1 = await rej1;
    expect(err1.message).toContain(
      'cloudflared exited (1): quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed [url]'
    );
    expect(err1.message).toContain('Cloudflare Quick Tunnel rate-limited');
    expect(err1.message).not.toContain('secret=1');

    const r2 = launch();
    const c2 = await r2.spawned;
    c2.stderr.write('benign startup warning\n');
    c2.log('| https://fixture-quick.trycloudflare.com |');
    const h2 = await r2.result;
    c2.exit(1, null);
    expect((await h2.closed)?.message).toBe('cloudflared exited (1)');
  });

  it('bounds startup and waits for confirmed exit after TERM->KILL escalation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const run = launch();
    const rejected = expect(run.result).rejects.toThrow('Timed out creating a Quick Tunnel');
    const child = await run.spawned;
    child.exitOnSignal = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(child.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    child.exit(null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
  });
});
