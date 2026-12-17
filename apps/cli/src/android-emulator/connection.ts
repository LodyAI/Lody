import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, rename } from 'node:fs/promises';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { AdbServerClient } from '@yume-chan/adb';
import { AdbScrcpyClient, AdbScrcpyOptions3_3_3 } from '@yume-chan/adb-scrcpy';
import type { AndroidKeyCode } from '@yume-chan/scrcpy';
import { MaybeConsumable, ReadableStream } from '@yume-chan/stream-extra';
import type { AndroidEmulatorQuality, DevicePreviewControl } from '@lody/shared';
import { deferred, ensureManagedRuntime } from '@/utils/managed-runtime';
import {
  createDevicePreviewGateway,
  type DevicePreviewBackend,
  type DeviceStream,
} from '../device-preview/gateway';
import type { DeviceConnection } from '../device-preview/service';
import notices from './scrcpy-notices.json';
import { resolveAndroidSerial } from './service';

export const ANDROID_PREVIEW_VIEWER_GRACE_MS = 30_000;
const SCRCPY_VER = '3.3.3';
const SCRCPY_SIZE = 90164;
const SCRCPY_SHA = '7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0';
export function verifyScrcpy(b: Buffer) {
  if (b.length !== SCRCPY_SIZE || createHash('sha256').update(b).digest('hex') !== SCRCPY_SHA)
    throw Error('scrcpy server integrity check failed');
}
export const ensureScrcpyServer = (signal: AbortSignal, runtimeBaseUrl: string) =>
  ensureManagedRuntime({
    name: 'scrcpy',
    version: SCRCPY_VER,
    installDir: 'server',
    binaryName: 'scrcpy-server',
    urlPath: `/api/runtimes/scrcpy/${SCRCPY_VER}/universal/scrcpy-server-v${SCRCPY_VER}`,
    runtimeBaseUrl,
    size: SCRCPY_SIZE,
    sha256: SCRCPY_SHA,
    noticesText: notices.text,
    timeoutMs: 60_000,
    lockTimeoutMs: 90_000,
    signal,
    verifyInstalled: async (f) => verifyScrcpy(await readFile(f)),
    install: async (dir, dl) => (await rename(dl, join(dir, 'scrcpy-server')), dir),
  });

function nals(b: Buffer) {
  if (!b.length || b.length > 2 * 1024 * 1024) throw Error('Invalid H264 packet');
  const s: Array<[number, number]> = [];
  for (let i = 0; i < b.length - 2; i++) {
    if (b[i] || b[i + 1]) continue;
    const sz = b[i + 2] === 1 ? 3 : !b[i + 2] && b[i + 3] === 1 ? 4 : 0;
    if (sz) (s.push([i, sz]), (i += sz - 1));
  }
  if (!s.length || s[0]![0] !== 0 || s.length > 4096) throw Error('Invalid Annex B');
  return s.map(([at, sz], i) => {
    const nal = b.subarray(at + sz, s[i + 1]?.[0] ?? b.length);
    if (!nal.length) throw Error('Empty NAL');
    return nal;
  });
}
export const annexBToAvcc = (b: Buffer) =>
  Buffer.concat(
    nals(b).flatMap((n) => {
      const l = Buffer.allocUnsafe(4);
      return (l.writeUInt32BE(n.length), [l, n]);
    })
  );
export function avcConfiguration(b: Buffer) {
  const units = nals(b);
  const sps = units.find((n) => (n[0] ?? 0) % 32 === 7);
  const pps = units.find((n) => (n[0] ?? 0) % 32 === 8);
  if (!sps || !pps || sps.length < 4 || sps.length + pps.length > 4000)
    throw Error('Invalid AVC configuration');
  const pre = Buffer.from([1, sps[1] ?? 0, sps[2] ?? 0, sps[3] ?? 0, 255, 225, 0, 0]);
  const suf = Buffer.from([1, 0, 0]);
  return (
    pre.writeUInt16BE(sps.length, 6),
    suf.writeUInt16BE(pps.length, 1),
    Buffer.concat([pre, sps, suf, pps])
  );
}

/** Socket destruction must settle pending reads as well as `closed`. */
export function createAdbConnector(
  signal: AbortSignal,
  port = 5037
): AdbServerClient.ServerConnector & { close(): Promise<void> } {
  const sockets = new Map<Socket, Promise<void>>();
  return {
    async connect(opts) {
      signal.throwIfAborted();
      const sig = opts?.signal ? AbortSignal.any([signal, opts.signal as AbortSignal]) : signal;
      const s = new Socket({ signal: sig });
      const closed = new Promise<undefined>((r) =>
        s.once('close', () => (sockets.delete(s), r(undefined)))
      );
      (sockets.set(s, closed), opts?.unref && s.unref());
      let ended = false;
      const readable = new ReadableStream<Uint8Array>(
        {
          start(c) {
            const end = (e?: Error) => !ended && ((ended = true), e ? c.error(e) : c.close());
            s.on('data', (d) => !ended && (c.enqueue(d), (c.desiredSize ?? 0) <= 0 && s.pause()));
            (s.on('end', () => end()), s.on('error', end), s.on('close', () => end()));
          },
          pull: () => void s.resume(),
          cancel: () => ((ended = true), s.destroy(), closed),
        },
        { highWaterMark: 65536, size: (c) => c.byteLength }
      );
      await new Promise<void>((res, rej) => {
        const fail = (e: Error) => (s.off('connect', ok), rej(e));
        const ok = () => (s.off('error', fail), res());
        (s.once('error', fail), s.once('connect', ok), s.connect({ host: '127.0.0.1', port }));
      }).catch(async (e) => {
        (s.destroy(), await closed);
        throw e;
      });
      s.setNoDelay(true);
      const writable = new MaybeConsumable.WritableStream<Uint8Array>({
        write: (c) => new Promise<void>((res, rej) => s.write(c, (e) => (e ? rej(e) : res()))),
        close: () => void s.end(),
        abort: () => void s.destroy(),
      });
      return { readable, closed, writable, close: async () => (s.destroy(), await closed) };
    },
    addReverseTunnel: () => {
      throw Error('Reverse ADB tunnels are disabled');
    },
    removeReverseTunnel() {},
    clearReverseTunnels() {},
    async close() {
      const pending = [...sockets.values()];
      for (const s of sockets.keys()) s.destroy();
      await Promise.all(pending);
    },
  };
}

export class AndroidStream extends EventEmitter implements DeviceStream {
  readyState = 0;
  bufferedAmount = 0;
  private tail = Promise.resolve();
  constructor(
    private readonly o: { open(): Promise<void>; write(m: string): Promise<void>; dispose(): void }
  ) {
    super();
    queueMicrotask(() => {
      if (!this.readyState)
        ((this.readyState = 1), this.emit('open'), void o.open().catch((e) => this.fail(e)));
    });
  }
  fail(e: unknown) {
    if (this.readyState === 3) return;
    this.readyState = 2;
    try {
      this.emit('error', e instanceof Error ? e : Error('Android input failed'));
    } finally {
      this.terminate();
    }
  }
  send(m: string) {
    if (this.readyState !== 1) return;
    const len = Buffer.byteLength(m);
    if (this.bufferedAmount + len > 65536) return this.fail(Error('Android input queue full'));
    this.bufferedAmount += len;
    this.tail = this.tail
      .then(() => (this.readyState === 3 ? undefined : this.o.write(m)))
      .catch((e) => this.fail(e))
      .finally(() => (this.bufferedAmount -= len));
  }
  close() {
    if (this.readyState < 2)
      ((this.readyState = 2), void this.tail.finally(() => this.terminate()));
  }
  terminate() {
    if (this.readyState !== 3) ((this.readyState = 3), this.o.dispose(), this.emit('close'));
  }
}

const ENCODER = {
  saver: { videoBitRate: 300_000, maxSize: 640, maxFps: 15 },
  balanced: { videoBitRate: 600_000, maxSize: 960, maxFps: 24 },
  clear: { videoBitRate: 1_000_000, maxSize: 1280, maxFps: 30 },
};
export const androidEncoderOptions = (q: AndroidEmulatorQuality = 'balanced') => ENCODER[q];

/** Cancellation ends the native owner before joining its pending command. */
export async function runAndroidControl(
  signal: AbortSignal,
  execute: () => Promise<void>,
  revoke: () => void
) {
  signal.throwIfAborted();
  const dl = new AbortController();
  const eff = AbortSignal.any([signal, dl.signal]);
  const t = setTimeout(() => dl.abort(Error('Android control timed out')), 10_000);
  eff.addEventListener('abort', revoke, { once: true });
  try {
    (await execute(), eff.throwIfAborted());
  } finally {
    (clearTimeout(t), eff.removeEventListener('abort', revoke));
  }
}

/** Only fixed UI-mode commands may cross the private preview control boundary. */
export async function setAndroidAppearance(
  shell:
    | { spawnWaitText(cmd: readonly string[]): Promise<{ exitCode: number; stdout: string }> }
    | undefined,
  appearance: 'light' | 'dark'
) {
  if (!shell) throw Error('Android appearance control is unavailable');
  const mode = appearance === 'dark' ? 'yes' : 'no';
  const r = await shell.spawnWaitText(['cmd', 'uimode', 'night', mode]);
  if (r.exitCode !== 0 || r.stdout.trim() !== `Night mode: ${mode}`)
    throw Error('Android appearance change failed');
}

const KEYS: Record<string, number> = { home: 3, back: 4, 'app-switcher': 187 };
export async function openAndroidConnection(
  runtime: string,
  name: string,
  signal: AbortSignal,
  quality?: AndroidEmulatorQuality
): Promise<DeviceConnection> {
  const startSig = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const [bytes, serial] = await Promise.all([
    readFile(runtime),
    resolveAndroidSerial(name, startSig),
  ]);
  verifyScrcpy(bytes);
  const lifetime = new AbortController();
  const connector = createAdbConnector(lifetime.signal);
  const abort = () => lifetime.abort();
  startSig.addEventListener('abort', abort, { once: true });
  let scrcpy:
    | Awaited<ReturnType<typeof AdbScrcpyClient.start<AdbScrcpyOptions3_3_3<true>>>>
    | undefined;
  try {
    startSig.throwIfAborted();
    const adb = await new AdbServerClient(connector).createAdb({ serial });
    const jar = '/data/local/tmp/lody-scrcpy-3.3.3.jar';
    const src = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(bytes), c.close()) });
    await AdbScrcpyClient.pushServer(adb, src, jar);
    const scid = randomBytes(4).readUInt32BE(0).toString(16).slice(0, 7);
    const opts = new AdbScrcpyOptions3_3_3({
      video: true,
      audio: false,
      control: true,
      tunnelForward: true,
      videoCodec: 'h264',
      ...androidEncoderOptions(quality),
      clipboardAutosync: false,
      scid,
    });
    const cap = (scrcpy = await AdbScrcpyClient.start(adb, jar, opts));
    const ctrl = cap.controller!;
    const out = cap.output.getReader();
    const drainOut = (async () => {
      while (!(await out.read()).done) {}
    })().finally(() => out.releaseLock());
    void drainOut.catch(abort);
    const reader = (await cap.videoStream).stream.getReader();
    const viewers = new Set<AndroidStream>();
    const idle = deferred<'idle'>();
    let idleDone = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearIdle = () => (clearTimeout(idleTimer), (idleTimer = undefined));
    const armIdle = () => {
      clearIdle();
      if (idleDone || viewers.size) return;
      idleTimer = setTimeout(
        () => ((idleTimer = undefined), (idleDone = true), idle.resolve('idle')),
        ANDROID_PREVIEW_VIEWER_GRACE_MS
      );
      idleTimer.unref?.();
    };
    armIdle();

    let cfg: Buffer | undefined;
    let nextPtr = 1n;
    let clipSeq = 1n;
    let resetting: Promise<void> | undefined;
    const reset = () => (resetting ??= ctrl.resetVideo().finally(() => (resetting = undefined)));
    const openStream = () => {
      const ptr = nextPtr++ * 2n;
      const stream = new AndroidStream({
        open: async () => void (cfg && (stream.emit('message', cfg, true), await reset())),
        write: async (message) => {
          const m = JSON.parse(message);
          if (m.type === 'force_idr') return void (await reset());
          if (!String(m.type).startsWith('touch')) return;
          const action = m.type.endsWith('-up') ? 1 : m.type.endsWith('-down') ? 0 : 2;
          const pts = m.type.startsWith('touch2')
            ? [
                [m.x1, m.y1],
                [m.x2, m.y2],
              ]
            : [[m.x, m.y]];
          for (let i = 0; i < pts.length; i++) {
            const [x, y] = pts[i]!;
            await ctrl.injectTouch({
              action,
              pointerId: ptr + BigInt(i),
              pointerX: Math.round(x),
              pointerY: Math.round(y),
              videoWidth: m.width,
              videoHeight: m.height,
              pressure: action === 1 ? 0 : 1,
              actionButton: 0,
              buttons: 0,
            });
          }
        },
        dispose: () => (viewers.delete(stream), armIdle()),
      });
      return (viewers.add(stream), clearIdle(), stream);
    };

    const pump = (async () => {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        const p = r.value;
        const d = Buffer.from(p.data);
        const msg =
          p.type === 'configuration'
            ? (cfg = Buffer.concat([Buffer.from([1]), avcConfiguration(d)]))
            : Buffer.concat([Buffer.from([p.keyframe ? 2 : 3]), annexBToAvcc(d)]);
        for (const s of viewers) if (s.readyState === 1) s.emit('message', msg, true);
      }
    })().finally(() => {
      reader.releaseLock();
      for (const s of viewers) s.terminate();
    });
    void pump.catch(abort);

    const execute = async (c: DevicePreviewControl) => {
      if (c.kind === 'appearance')
        return setAndroidAppearance(adb.subprocess.shellProtocol, c.appearance);
      if (c.kind === 'text')
        return void (await ctrl.setClipboard({
          sequence: clipSeq++,
          paste: true,
          content: c.text,
        }));
      if (c.kind === 'rotate') return void (await ctrl.rotateDevice());
      const key = c.kind === 'button' ? KEYS[c.button] : undefined;
      if (key === undefined) throw Error('Unsupported Android control');
      for (const action of [0, 1] as const)
        await ctrl.injectKeyCode({
          action,
          keyCode: key as AndroidKeyCode,
          repeat: 0,
          metaState: 0,
        });
    };
    const backend: DevicePreviewBackend = {
      supportsMjpeg: false,
      nativeRotation: true,
      initialize: async () => {},
      rotation: () => 0,
      execute: (c, s) => runAndroidControl(s, () => execute(c), abort),
      openStream,
      parseH264: () => (m) =>
        m[0] === 1
          ? [{ type: 'configuration', data: m.subarray(1) }]
          : [{ type: 'frame', key: m[0] === 2, data: m.subarray(1) }],
    };

    let stopping: Promise<void> | undefined;
    return {
      closed: Promise.race([cap.exited, pump, idle.promise]),
      stop: () =>
        (stopping ??= (async () => {
          ((idleDone = true), clearIdle());
          for (const s of viewers) s.close();
          await Promise.allSettled([reader.cancel(), out.cancel(), cap.close(), adb.close()]);
          lifetime.abort();
          await Promise.allSettled([pump, drainOut, connector.close()]);
        })()),
      gateway: (context) => createDevicePreviewGateway({ ...context, backend }),
    };
  } catch (e) {
    (lifetime.abort(), await Promise.allSettled([scrcpy?.close(), connector.close()]));
    throw e;
  } finally {
    startSig.removeEventListener('abort', abort);
  }
}
