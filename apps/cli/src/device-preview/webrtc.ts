import { RTCPeerConnection, type RTCDataChannel as DC } from 'werift';
import { WebSocket, type RawData } from 'ws';
import { z } from 'zod';
import type { IosSimulatorDeviceControlResult as CtrlResult } from '@lody/shared';

const iceUrl = z
  .string()
  .max(512)
  .regex(/^(stun|turn|turns):/);
export const SimulatorIceServersSchema = z
  .array(
    z.strictObject({
      urls: z.array(iceUrl).min(1).max(8),
      username: z.string().max(1024).optional(),
      credential: z.string().max(4096).optional(),
    })
  )
  .max(8);
export type SimulatorIceServer = z.infer<typeof SimulatorIceServersSchema>[number];
export const SimulatorOfferSchema = z.strictObject({
  sdp: z.string().min(1).max(65536),
  codec: z.enum(['h264', 'mjpeg']),
  width: z.number().int().min(1).max(8192).optional(),
  height: z.number().int().min(1).max(8192).optional(),
  dpr: z.number().min(0.5).max(2).optional(),
});
export const RTC_CHUNK_BYTES = 16 * 1024;
export const RTC_MAX_FRAME_BYTES = 16 * 1024 * 1024 + 8;

export function* simulatorRtcChunks(frame: Buffer): Generator<Buffer> {
  if (frame.length < 1 || frame.length > RTC_MAX_FRAME_BYTES) throw Error('Invalid RTC frame');
  for (let o = 0, step = RTC_CHUNK_BYTES - 8; o < frame.length; o += step) {
    const p = frame.subarray(o, o + step);
    const c = Buffer.allocUnsafe(p.length + 8);
    (c.writeUInt32BE(frame.length, 0), c.writeUInt32BE(o, 4), p.copy(c, 8));
    yield c;
  }
}

export const rawDataToBuffer = (d: RawData): Buffer =>
  Buffer.isBuffer(d) ? d : d instanceof ArrayBuffer ? Buffer.from(d) : Buffer.concat(d);

const t443 = (u: string) => u.startsWith('turns:') && /:443(?:\?|$)/.test(u);

/** One authenticated viewer. Loops back through the stream boundary for identical validation. */
export async function createSimulatorRtcPeer(o: {
  sdp: string;
  iceServers: SimulatorIceServer[];
  streamUrl: string;
  origin: string;
  signal: AbortSignal;
  active(): boolean;
  control(req: unknown): Promise<CtrlResult>;
  onClose(): void;
}) {
  const iceServers = o.iceServers
    .map((s) => ({ ...s, urls: [...s.urls].sort((a, b) => +t443(b) - +t443(a)) }))
    .sort((a, b) => +b.urls.some(t443) - +a.urls.some(t443));
  const pc = new RTCPeerConnection({ iceServers });
  const frames: Buffer[] = [];
  const unsubs: Array<() => void> = [];
  let up: WebSocket | undefined;
  let media: DC | undefined;
  let ctrl: DC | undefined;
  let closing: Promise<void> | undefined;
  let lastIn = performance.now();
  let sending = false;
  let busy = false;
  let qBytes = 0;
  const sub = <T>(
    e: { subscribe(f: (v: T) => void): { unSubscribe(): void } },
    f: (v: T) => void
  ) => unsubs.push(e.subscribe(f).unSubscribe);
  const cancel = () => void close();
  const expiry = setTimeout(cancel, 20_000);
  const watch = setInterval(
    () => (!o.active() || performance.now() - lastIn > 45_000) && cancel(),
    5000
  );
  watch.unref?.();
  const close = () => {
    if (closing) return closing;
    (clearTimeout(expiry), clearInterval(watch), o.signal.removeEventListener('abort', cancel));
    for (const u of unsubs) u();
    (frames.splice(0), (qBytes = 0), up?.terminate());
    return (closing = pc.close().finally(o.onClose));
  };
  const sendCtrl = (v: string) => {
    if (ctrl?.readyState !== 'open' || ctrl.bufferedAmount > 131072) return cancel();
    try {
      ctrl.send(v);
    } catch {
      cancel();
    }
  };
  const drain = async () => {
    while (frames.length && !closing) {
      const next = frames.shift()!;
      for (const chunk of simulatorRtcChunks(next)) {
        while (media && media.bufferedAmount > 262144) {
          if (closing || !o.active() || media.readyState !== 'open') return;
          await media.bufferedAmountLow.asPromise(5000);
        }
        if (closing || !o.active() || media?.readyState !== 'open') return;
        media.send(chunk);
      }
      qBytes -= next.length;
    }
  };
  const start = () => {
    if (closing || up || media?.readyState !== 'open' || ctrl?.readyState !== 'open') return;
    if (!o.active()) return cancel();
    (clearTimeout(expiry), (lastIn = performance.now()));
    up = new WebSocket(o.streamUrl, { origin: o.origin, maxPayload: 17 * 1024 * 1024 });
    up.on('error', cancel).on('open', () => sendCtrl('{"type":"rtc-ready"}'));
    up.on(
      'close',
      (c) => (
        sendCtrl(JSON.stringify({ type: 'rtc-close', code: c === 4002 ? 4002 : 1000 })),
        cancel()
      )
    );
    up.on('message', (data, binary) => {
      if (closing || !o.active()) return cancel();
      if (!binary) return sendCtrl(data.toString());
      const f = rawDataToBuffer(data);
      if (
        media?.readyState !== 'open' ||
        qBytes + f.length > 4 * 1024 * 1024 ||
        frames.length >= 64
      )
        return cancel();
      (frames.push(f), (qBytes += f.length));
      if (!sending)
        ((sending = true),
          void drain()
            .catch(cancel)
            .finally(() => (sending = false)));
    });
  };
  const onCtrl = (msg: string | Buffer) => {
    if (closing || !o.active() || typeof msg !== 'string' || msg.length > 131072) return cancel();
    lastIn = performance.now();
    let raw: unknown;
    try {
      raw = JSON.parse(msg);
    } catch {
      return cancel();
    }
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
    const rid = r && 'control' in r && typeof r.requestId === 'string' ? r.requestId : undefined;
    if (rid !== undefined) {
      if (busy) return cancel();
      busy = true;
      const done = (res: CtrlResult) =>
        !closing &&
        o.active() &&
        sendCtrl(JSON.stringify({ type: 'rtc-control-result', requestId: rid, ...res }));
      void o
        .control(raw)
        .then(done)
        .catch(cancel)
        .finally(() => (busy = false));
    } else if (
      msg.length <= 4096 &&
      up?.readyState === WebSocket.OPEN &&
      up.bufferedAmount <= 65536
    )
      up.send(msg);
    else cancel();
  };
  sub(pc.onDataChannel, (ch) => {
    const ok = ch.ordered && ch.maxRetransmits == null && ch.maxPacketLifeTime == null;
    const isMedia = ch.label === 'media';
    if (!ok || (!isMedia && ch.label !== 'control') || (isMedia ? media : ctrl)) return cancel();
    if (isMedia)
      ((media = ch), (media.bufferedAmountLowThreshold = 131072), sub(ch.onMessage, cancel));
    else ((ctrl = ch), sub(ch.onMessage, onCtrl));
    sub(ch.stateChanged, (s) => (s === 'open' ? start() : s === 'closed' ? cancel() : undefined));
    start();
  });
  sub(
    pc.connectionStateChange,
    (s) => ['failed', 'closed', 'disconnected'].includes(s) && cancel()
  );
  o.signal.addEventListener('abort', cancel, { once: true });
  try {
    o.signal.throwIfAborted();
    await pc.setRemoteDescription({ type: 'offer', sdp: o.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    if (closing || !o.active() || o.signal.aborted || !pc.localDescription)
      throw Error('RTC cancelled');
    return { sdp: pc.localDescription.sdp, close };
  } catch (e) {
    await close();
    throw e;
  }
}
