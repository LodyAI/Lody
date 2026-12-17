import { once } from 'node:events';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AndroidStream,
  androidEncoderOptions,
  annexBToAvcc,
  avcConfiguration,
  createAdbConnector,
  runAndroidControl,
  setAndroidAppearance,
} from './connection';
import { matchAvdSerial, parseAvdNames } from './service';

const deferred = () => {
  let resolve!: () => void, reject!: (e: Error) => void;
  return {
    promise: new Promise<void>((res, rej) => ((resolve = res), (reject = rej))),
    resolve,
    reject,
  };
};
afterEach(() => vi.useRealTimers());

describe('Android adapter, ADB connector, control tasks & stream', () => {
  it('converts Annex-B, matches AVDs strictly, bounds encoder presets, and joins ADB sockets', async () => {
    expect(annexBToAvcc(Buffer.from([0, 0, 0, 1, 0x65, 8, 0, 0, 1, 0x61, 9]))).toEqual(
      Buffer.from([0, 0, 0, 2, 0x65, 8, 0, 0, 0, 2, 0x61, 9])
    );
    expect(() => annexBToAvcc(Buffer.from([1, 2, 3]))).toThrow();
    expect(avcConfiguration(Buffer.from([0, 0, 1, 0x67, 66, 0, 30, 9, 0, 0, 1, 0x68, 8]))).toEqual(
      Buffer.from([1, 66, 0, 30, 255, 225, 0, 5, 0x67, 66, 0, 30, 9, 1, 0, 2, 0x68, 8])
    );
    expect(parseAvdNames('Pixel_A\nPixel_a\n')).toEqual(['Pixel_A', 'Pixel_a']);
    const list = [
      { name: 'Pixel_a', serial: 'emulator-5554' },
      { name: 'Pixel_A', serial: 'emulator-5556' },
    ];
    expect(matchAvdSerial('Pixel_A', list)).toBe('emulator-5556');
    expect(() =>
      matchAvdSerial('Pixel_A', [{ name: 'Pixel_A', serial: 'emulator-5554' }, list[1]!])
    ).toThrow();
    expect(androidEncoderOptions('saver').maxSize).toBe(640);
    expect(androidEncoderOptions('clear').maxSize).toBe(1280);
    expect(androidEncoderOptions().maxSize).toBe(960);

    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const abort = new AbortController();
    const connector = createAdbConnector(abort.signal, port);
    const incoming = once(server, 'connection');
    const stream = await connector.connect();
    const [peer] = await incoming;
    const reading = stream.readable.getReader().read();
    abort.abort();
    await expect(reading).rejects.toThrow();
    await stream.closed;
    await connector.close();
    peer.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('revokes control on abort/timeout, confirms night-mode, and fences overloaded AndroidStream', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const d1 = deferred(),
      abort = new AbortController();
    let closed = false;
    const t1 = runAndroidControl(
      abort.signal,
      () => d1.promise,
      () => ((closed = true), d1.reject(Error('closed')))
    );
    abort.abort();
    await expect(t1).rejects.toThrow('closed');
    expect(closed).toBe(true);

    const d2 = deferred();
    const t2 = runAndroidControl(
      new AbortController().signal,
      () => d2.promise,
      () => d2.reject(Error('deadline'))
    );
    const failed = expect(t2).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(10000);
    await failed;

    let night = 'no';
    const shell = {
      async spawnWaitText(cmd: readonly string[]) {
        expect(cmd.slice(0, 3)).toEqual(['cmd', 'uimode', 'night']);
        return { exitCode: 0, stdout: `Night mode: ${(night = cmd[3]!)}\n` };
      },
    };
    await setAndroidAppearance(shell, 'dark');
    expect(night).toBe('yes');
    await setAndroidAppearance(shell, 'light');
    expect(night).toBe('no');
    await expect(setAndroidAppearance(undefined, 'dark')).rejects.toThrow('unavailable');
    await expect(
      setAndroidAppearance({ spawnWaitText: async () => ({ exitCode: 1, stdout: '' }) }, 'dark')
    ).rejects.toThrow();
    await expect(
      setAndroidAppearance(
        { spawnWaitText: async () => ({ exitCode: 0, stdout: 'Night mode: no' }) },
        'dark'
      )
    ).rejects.toThrow();

    const stalled = deferred(),
      delivered: string[] = [],
      states: number[] = [],
      errors: string[] = [];
    let disposed = 0;
    const stream = new AndroidStream({
      open: async () => {},
      write: async (m) => {
        delivered.push(m);
        await stalled.promise;
      },
      dispose: () => void disposed++,
    });
    stream.on('error', (err: Error) => {
      states.push(stream.readyState);
      errors.push(err.message);
      if (errors.length === 1) stream.send('touch-up');
      stream.close();
    });
    await vi.advanceTimersByTimeAsync(0);
    const input = 'x'.repeat(32768);
    stream.send(input);
    await vi.advanceTimersByTimeAsync(0);
    stream.send(input);
    stream.send('overflow');
    stalled.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([
      errors,
      states.every((s) => s !== 1),
      stream.readyState,
      disposed,
      delivered,
      stream.bufferedAmount,
    ]).toEqual([['Android input queue full'], true, 3, 1, [input], 0]);

    const okDel: string[] = [];
    let okDisp = false;
    const s2 = new AndroidStream({
      open: async () => {},
      write: async (m) => void okDel.push(m),
      dispose: () => (okDisp = true),
    });
    await vi.advanceTimersByTimeAsync(0);
    s2.send('touch-down');
    s2.send('touch-up');
    s2.close();
    s2.send('late');
    await vi.advanceTimersByTimeAsync(0);
    expect([okDel, okDisp, s2.readyState, s2.bufferedAmount]).toEqual([
      ['touch-down', 'touch-up'],
      true,
      3,
      0,
    ]);
  });
});
