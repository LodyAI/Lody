import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  DevicePreviewControlRequestSchema,
  type DevicePreviewControl,
  type IosSimulatorDeviceControlResult as CtrlResult,
  type IosSimulatorExterior,
} from '@lody/shared';
import { simulatorViewerHtml } from './viewer';
import {
  SimulatorIceServersSchema,
  SimulatorOfferSchema,
  createSimulatorRtcPeer,
  rawDataToBuffer,
  type SimulatorIceServer,
} from './webrtc';

export type H264Packet =
  | { type: 'configuration'; data: Buffer }
  | { type: 'frame'; key: boolean; data: Buffer }
  | { type: 'discontinuity' };
export type DeviceExterior = { geometry: IosSimulatorExterior; png: Buffer };
export interface DeviceStream {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(m: string): void;
  close(): void;
  terminate(): void;
  on(e: 'open' | 'close', fn: () => void): unknown;
  on(e: 'error', fn: (err: Error) => void): unknown;
  on(e: 'message', fn: (d: RawData, bin: boolean) => void): unknown;
  once(e: 'close', fn: () => void): unknown;
}
export type DevicePreviewBackend = {
  supportsMjpeg: boolean;
  nativeRotation: boolean;
  initialize(): Promise<void>;
  execute(c: DevicePreviewControl, s: AbortSignal): Promise<void>;
  rotation(): 0 | 90 | 180 | 270;
  openStream(h264: boolean): DeviceStream;
  parseH264(): (m: Buffer) => H264Packet[];
  exterior?: (s: AbortSignal) => Promise<DeviceExterior>;
};

export const SIMULATOR_FRAME_MAGIC = 0x4c4f4459;
export const SIMULATOR_AVC_MAGIC = 0x4c415643;
const TWO_MB = 2 * 1024 * 1024;

class InFlight {
  protected seq = 0;
  protected acked = 0;
  protected bytes = 0;
  protected map = new Map<number, [number, number]>();
  constructor(
    protected readonly maxN: number,
    protected readonly maxB: number
  ) {}
  protected ok(now: number, sz: number) {
    const okB = !this.bytes || this.bytes + sz <= this.maxB;
    return this.map.size < this.maxN && okB && this.oldestAge(now) <= 1000 && this.seq < 0xffffffff;
  }
  protected pkt(magic: number, now: number, sz: number, tracked = sz) {
    const b = Buffer.allocUnsafe(sz);
    this.map.set(++this.seq, [tracked, now]);
    this.bytes += tracked;
    b.writeUInt32BE(magic, 0);
    b.writeUInt32BE(this.seq, 4);
    return b;
  }
  acknowledge(seq: number) {
    if (seq <= this.acked) return true;
    if (!this.map.has(seq)) return false;
    this.acked = seq;
    for (const [id, [b]] of this.map) if (id <= seq) ((this.bytes -= b), this.map.delete(id));
    return true;
  }
  oldestAge(now: number) {
    const f = this.map.values().next().value;
    return f ? Math.max(0, now - f[1]) : 0;
  }
}

export class SimulatorFrameFlow extends InFlight {
  readonly targetFps: number;
  private pending?: Buffer;
  private last = -Infinity;
  constructor(remote: boolean) {
    super(remote ? 4 : 8, remote ? 256 * 1024 : TWO_MB);
    this.targetFps = remote ? 30 : 60;
  }
  offer = (f: Buffer) => void (this.pending = f);
  take(now: number) {
    const f = this.pending;
    if (!f || now - this.last < 1000 / this.targetFps || !this.ok(now, f.length)) return;
    const p = this.pkt(SIMULATOR_FRAME_MAGIC, now, 8 + f.length, f.length);
    f.copy(p, 8);
    ((this.pending = undefined), (this.last = now));
    return p;
  }
}

export class DeviceH264Flow extends InFlight {
  readonly targetFps = 60;
  readonly targetBitrate: number;
  private desc?: Buffer;
  private waiting = true;
  private q: Array<[Buffer, boolean, number]> = [];
  private qBytes = 0;
  private lastRec = -Infinity;
  constructor(
    remote: boolean,
    private readonly reqIdr: () => void
  ) {
    super(64, remote ? 256 * 1024 : TWO_MB);
    this.targetBitrate = remote ? 600_000 : 4_000_000;
  }
  private reset = (w = true) => ((this.q = []), (this.qBytes = 0), (this.waiting = w));
  recover(now: number) {
    this.reset();
    if (this.map.size >= 64 || this.bytes >= this.maxB || this.oldestAge(now) > 1000) return;
    if (now - this.lastRec < 1000) return;
    ((this.lastRec = now), this.reqIdr());
  }
  offer(pkt: H264Packet, now: number) {
    if (pkt.type === 'configuration') {
      if (!pkt.data.length || pkt.data.length > 4096) throw Error('AVC configuration');
      return ((this.desc = pkt.data), void this.reset());
    }
    if (pkt.type === 'discontinuity') return this.recover(now);
    const p = pkt.data;
    if (!this.desc || p.length > TWO_MB) throw Error('AVC packet');
    if (pkt.key) this.reset(false);
    const full = this.q.length >= 64 || this.qBytes + p.length > TWO_MB;
    if (this.waiting || full || (this.q[0] && now - this.q[0][2] > 1000)) return this.recover(now);
    (this.q.push([p, pkt.key, now]), (this.qBytes += p.length));
  }
  take(now: number) {
    const next = this.waiting ? undefined : this.q[0];
    if (this.waiting || (next && now - next[2] > 1000)) return void this.recover(now);
    if (!next) return;
    const [p, key] = next;
    const desc = key ? this.desc : undefined;
    const dl = desc?.length ?? 0;
    const sz = 11 + dl + p.length;
    if ((key && !desc) || !this.ok(now, sz)) return;
    const b = this.pkt(SIMULATOR_AVC_MAGIC, now, sz);
    ((b[8] = key ? 2 : 3), b.writeUInt16BE(dl, 9), desc?.copy(b, 11), p.copy(b, 11 + dl));
    (this.q.shift(), (this.qBytes -= p.length));
    return b;
  }
}

export function jpegDimensions(d: Buffer) {
  if (d.length < 4 || d.readUInt16BE(0) !== 0xffd8) return;
  for (let o = 2; o + 4 <= d.length;) {
    if (d[o] !== 0xff) return;
    const m = d[o + 1]!;
    if (m === 0xff) {
      o++;
      continue;
    }
    if (m === 0xda || m === 0xd9) return;
    const len = d.readUInt16BE(o + 2);
    if (len < 2 || o + 2 + len > d.length) return;
    if (m >= 0xc0 && m <= 0xc2 && len >= 8) {
      const [h, w] = [d.readUInt16BE(o + 5), d.readUInt16BE(o + 7)];
      return w > 0 && h > 0 && w <= 16384 && h <= 16384 ? { width: w, height: h } : undefined;
    }
    o += 2 + len;
  }
  return undefined;
}
export function simulatorScale(
  n: { width: number; height: number },
  v: { width: number; height: number; dpr: number },
  remote: boolean
) {
  if (!remote) return 1;
  const hi = Math.max(n.width, n.height) / (Math.max(v.width, v.height) * v.dpr);
  const lo = Math.min(n.width, n.height) / (Math.min(v.width, v.height) * v.dpr);
  return Math.min(4, Math.max(1, Math.round(Math.min(hi, lo))));
}

type TouchMsg = {
  type: string;
  width: number;
  height: number;
  x?: number;
  y?: number;
  edge?: 'bottom';
};
type ClientMsg =
  | { type: 'heartbeat' | 'keyframe-request' }
  | { type: 'stream-config'; width: number; height: number; dpr: number }
  | { type: 'frame-ack'; sequence: number }
  | TouchMsg;

const N = (v: unknown, lo: number, hi: number, i = false): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (!i || Number.isInteger(v));
const inBox = (x: unknown, y: unknown, w: number, h: number) => N(x, 0, w) && N(y, 0, h);
function parseMsg(raw: unknown): ClientMsg | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const m = raw as Record<string, unknown>;
  const t = m.type;
  const ks = Object.keys(m);
  const only = (s: string) => ks.every((k) => s.split(' ').includes(k));
  if ((t === 'heartbeat' || t === 'keyframe-request') && ks.length === 1) return m as ClientMsg;
  if (t === 'stream-config' && only('type width height dpr'))
    if (N(m.width, 1, 8192, true) && N(m.height, 1, 8192, true) && N(m.dpr, 0.5, 2))
      return m as ClientMsg;
  if (t === 'frame-ack' && only('type sequence') && N(m.sequence, 1, 0xffffffff, true))
    return m as ClientMsg;
  if (typeof t !== 'string' || !N(m.width, 1, 16384, true) || !N(m.height, 1, 16384, true)) return;
  const [w, h] = [m.width, m.height];
  if (/^touch1-(down|move|up)$/.test(t) && only('type x y width height edge'))
    if (inBox(m.x, m.y, w, h) && (m.edge === undefined || m.edge === 'bottom'))
      return m as TouchMsg;
  if (/^touch2-(down|move|up)$/.test(t) && only('type x1 y1 x2 y2 width height'))
    if (inBox(m.x1, m.y1, w, h) && inBox(m.x2, m.y2, w, h)) return m as TouchMsg;
  return undefined;
}

const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:";
const failCtrl = (error: CtrlResult['error']): CtrlResult => ({ success: false, error });

async function readJson(req: IncomingMessage, maxBytes: number, signal: AbortSignal) {
  if (req.headers['content-type'] !== 'application/json') throw 400;
  const kill = () => req.destroy();
  const t = setTimeout(kill, 10000);
  req.setTimeout(10000, kill);
  signal.addEventListener('abort', kill, { once: true });
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      if (!Buffer.isBuffer(c)) throw 400;
      if ((size += c.length) > maxBytes) throw 413;
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch (e) {
    throw typeof e === 'number' ? e : 400;
  } finally {
    (clearTimeout(t), signal.removeEventListener('abort', kill));
  }
}

/** Only a fixed viewer and one bound stream. Never exposes native HTTP APIs. */
export async function createDevicePreviewGateway(o: {
  operationId: string;
  backend: DevicePreviewBackend;
  remote?: boolean;
  iceServers?: () => Promise<SimulatorIceServer[]>;
  signal?: AbortSignal;
  active(): boolean;
  renew(): void;
}) {
  const path = `/simulator/${randomBytes(32).toString('hex')}/`;
  const remotePath = `${path}remote/`;
  let origin: string | undefined;
  let accepting = true;
  let pendingCtrl: Promise<CtrlResult> | undefined;
  let exterior: Promise<DeviceExterior> | undefined;
  const okOrigin = (host?: string, reqOrigin?: string) =>
    origin !== undefined && host === new URL(origin).host && (!reqOrigin || reqOrigin === origin);
  const sockets = new Set<Socket>();
  const conns = new Set<() => Promise<void>>();
  const peers = new Set<Awaited<ReturnType<typeof createSimulatorRtcPeer>>>();
  const negs = new Set<Promise<void>>();
  const ctrlAbort = new AbortController();
  const b = o.backend;
  await b.initialize();

  const alive = () => o.active() && !ctrlAbort.signal.aborted;
  const execCtrl = async (raw: unknown) => {
    const p = DevicePreviewControlRequestSchema.safeParse(raw);
    if (!p.success || p.data.operationId !== o.operationId)
      return { result: failCtrl('failed'), bad: true };
    if (!alive()) return { result: failCtrl('unavailable') };
    if (pendingCtrl) return { result: failCtrl('busy') };
    const onOk = (): CtrlResult =>
      alive() ? (o.renew(), { success: true, rotation: b.rotation() }) : failCtrl('unavailable');
    const task = b
      .execute(p.data.control, ctrlAbort.signal)
      .then(onOk, () => failCtrl(alive() ? 'failed' : 'unavailable'));
    pendingCtrl = task;
    const result = await task;
    pendingCtrl = undefined;
    return { result };
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const readIce = async () => SimulatorIceServersSchema.parse(await (o.iceServers?.() ?? []));
  const send = (res: ServerResponse, status: number, body?: unknown, ct = 'application/json') => {
    if (res.headersSent || res.destroyed) return;
    if (body === undefined) return void res.writeHead(status).end();
    const h: Record<string, string> = { 'Content-Type': ct, 'Cache-Control': 'no-store' };
    if (ct[0] === 't')
      ((h['Referrer-Policy'] = 'no-referrer'), (h['Content-Security-Policy'] = CSP));
    else h['X-Content-Type-Options'] = 'nosniff';
    const out = Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, h).end(out);
  };

  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    if (!o.active()) return send(res, 410);
    if (!okOrigin(req.headers.host, req.headers.origin)) return send(res, 403);
    const reqPath = new URL(req.url ?? '/', 'http://localhost').pathname;
    const isRemote = reqPath.startsWith(remotePath);
    const rel = isRemote
      ? reqPath.slice(remotePath.length)
      : reqPath.startsWith(path)
        ? reqPath.slice(path.length)
        : null;
    const postOk = req.method === 'POST' && req.headers.origin === origin;

    if (rel === 'rtc' && req.method === 'POST') {
      if (!accepting || !postOk) return send(res, 403);
      if (peers.size + negs.size >= 4) return send(res, 429);
      const reqAbort = new AbortController();
      res.once('close', () => !res.writableFinished && reqAbort.abort());
      const sig = AbortSignal.any([ctrlAbort.signal, reqAbort.signal]);
      const task = (async () => {
        const offer = SimulatorOfferSchema.parse(await readJson(req, 70 * 1024, sig));
        const iceServers = await readIce();
        if (!accepting || !alive()) return send(res, 410);
        const stream = new URL(`${remotePath}stream`, origin);
        stream.protocol = 'ws:';
        if (offer.codec === 'h264') stream.searchParams.set('codec', 'h264');
        if (offer.width && offer.height && offer.dpr) {
          stream.searchParams.set('w', String(offer.width));
          stream.searchParams.set('h', String(offer.height));
          stream.searchParams.set('dpr', String(offer.dpr));
        }
        let peer: Awaited<ReturnType<typeof createSimulatorRtcPeer>> | undefined;
        peer = await createSimulatorRtcPeer({
          sdp: offer.sdp,
          iceServers,
          streamUrl: stream.href,
          origin: origin ?? '',
          signal: sig,
          active: () => accepting && o.active(),
          control: async (raw) => (await execCtrl(raw)).result,
          onClose: () => peer && peers.delete(peer),
        });
        if (!accepting || !o.active() || res.destroyed) return await peer.close();
        (peers.add(peer), send(res, 200, { sdp: peer.sdp }));
      })().catch((e) => send(res, typeof e === 'number' ? e : 400));
      negs.add(task);
      return void (await task.finally(() => negs.delete(task)));
    }
    if (rel === 'rtc-config' && req.method === 'GET') {
      if (!accepting) return send(res, 403);
      const ice = await readIce().catch(() => null);
      if (!ice) return send(res, 503);
      return send(
        res,
        accepting && o.active() ? 200 : 410,
        accepting && o.active() ? { iceServers: ice } : undefined
      );
    }
    if (req.method === 'GET' && b.exterior && (rel === 'exterior.json' || rel === 'bezel.png')) {
      const sig = o.signal ? AbortSignal.any([ctrlAbort.signal, o.signal]) : ctrlAbort.signal;
      const asset = await (exterior ??= b.exterior(sig)).catch(() => null);
      if (!asset) return send(res, 404);
      if (!alive()) return send(res, 410);
      return rel === 'bezel.png'
        ? send(res, 200, asset.png, 'image/png')
        : send(res, 200, asset.geometry);
    }
    if (rel === 'control' && req.method === 'POST') {
      if (!postOk) return send(res, 403);
      try {
        const { result, bad } = await execCtrl(await readJson(req, 128 * 1024, ctrlAbort.signal));
        return send(res, bad ? 400 : 200, result);
      } catch (e) {
        return send(res, typeof e === 'number' ? e : 400, failCtrl('failed'));
      }
    }
    if (req.method !== 'GET' || rel !== '') return send(res, 404);
    const html = simulatorViewerHtml(
      o.operationId,
      b.rotation(),
      isRemote,
      b.supportsMjpeg,
      b.nativeRotation
    );
    send(res, 200, html, 'text/html; charset=utf-8');
  };

  const server = createServer((req, res) => void handleHttp(req, res));
  server.on('connection', (s) => (sockets.add(s), s.once('close', () => sockets.delete(s))));
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const isStream = url.pathname === `${path}stream` || url.pathname === `${remotePath}stream`;
    if (!o.active() || !okOrigin(req.headers.host, req.headers.origin) || !isStream)
      return void socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    const remote = url.pathname === `${remotePath}stream` || (o.remote ?? false);
    wss.handleUpgrade(req, socket, head, (client) => {
      const h264 = url.searchParams.get('codec') === 'h264';
      if (!h264 && !b.supportsMjpeg) return void client.close(4002, 'codec');
      const up = b.openStream(h264);
      const parseH264 = b.parseH264();
      const now = () => performance.now();
      const sendUp = (v: unknown) => up.send(JSON.stringify(v));
      const reqIdr = () =>
        up.readyState === WebSocket.OPEN &&
        up.bufferedAmount < 65536 &&
        sendUp({ type: 'force_idr' });
      const vFlow = h264 ? new DeviceH264Flow(remote, reqIdr) : undefined;
      const jFlow = h264 ? undefined : new SimulatorFrameFlow(remote);
      const flow = vFlow ?? jFlow!;
      let touch: TouchMsg | undefined;
      let closing: Promise<void> | undefined;
      const [pw, ph, pd] = ['w', 'h', 'dpr'].map((k) => Number(url.searchParams.get(k)));
      let vp: { width: number; height: number; dpr: number } | undefined =
        N(pw, 1, 8192, true) && N(ph, 1, 8192, true) && N(pd, 0.5, 2)
          ? { width: pw, height: ph, dpr: pd }
          : undefined;
      let native: { width: number; height: number } | undefined;
      let scale = 1;
      let lastScale = -Infinity;

      up.on('open', () => {
        if (!vFlow || closing || !o.active()) return;
        (sendUp({ type: 'set_bitrate', bps: vFlow.targetBitrate }),
          sendUp({ type: 'set_fps', fps: 30 }));
      });
      const configure = () => {
        if (!vp || !native || up.readyState !== WebSocket.OPEN || now() - lastScale < 1000) return;
        const vs = simulatorScale(native, vp, remote);
        const next = vFlow ? Math.min(2, vs) : vs;
        if (next !== scale)
          ((scale = next), (lastScale = now()), sendUp({ type: 'set_scale', scale }));
      };
      const pump = () => {
        if (closing) return;
        if (!o.active() || flow.oldestAge(now()) > 10000) return close();
        configure();
        if (!vp || client.readyState !== WebSocket.OPEN || client.bufferedAmount > 262144) return;
        const pkt = flow.take(now());
        if (pkt) client.send(pkt, { binary: true });
      };
      const timer = setInterval(pump, Math.ceil(1000 / flow.targetFps));
      const shutdown = (): Promise<void> =>
        (closing ??= new Promise<void>((resolve) => {
          clearInterval(timer);
          const done = () => (clearTimeout(t), up.terminate(), client.terminate(), resolve());
          const t = setTimeout(done, 1000);
          (up.once('close', done), client.terminate());
          if (up.readyState !== WebSocket.OPEN) return done();
          if (touch)
            sendUp({
              ...touch,
              type: touch.type.startsWith('touch2-') ? 'touch2-up' : 'touch1-up',
            });
          ((touch = undefined), up.close());
        }).then(() => void conns.delete(shutdown)));
      const close = () => void shutdown();
      conns.add(shutdown);
      for (const s of [client, up]) (s.on('error', close), s.on('close', close));

      client.on('message', (data, binary) => {
        if (closing || !o.active() || binary) return close();
        let msg: ClientMsg | undefined;
        try {
          msg = parseMsg(JSON.parse(data.toString()));
        } catch {}
        if (!msg) return close();
        if (msg.type === 'heartbeat') return o.renew();
        if (msg.type === 'stream-config') return ((vp = msg as typeof vp), configure(), pump());
        if (msg.type === 'frame-ack')
          return flow.acknowledge((msg as { sequence: number }).sequence) ? pump() : close();
        if (msg.type === 'keyframe-request') return vFlow?.recover(now());
        if (up.readyState !== WebSocket.OPEN) return close();
        const tm = msg as TouchMsg;
        const down = tm.type.endsWith('-down');
        if ((down && touch) || (!down && !touch)) return;
        if (touch && tm.type.slice(0, 6) !== touch.type.slice(0, 6)) return close();
        if (tm.x !== undefined) {
          if (down && tm.edge && tm.y! < tm.height * 0.93) return close();
          if (touch?.x !== undefined && tm.edge !== touch.edge) return close();
        }
        ((touch = tm.type.endsWith('-up') ? undefined : tm), o.renew());
        if (up.bufferedAmount > 65536) return close();
        sendUp(tm);
      });

      up.on('message', (data, binary) => {
        if (closing || !o.active()) return close();
        const frame = rawDataToBuffer(data);
        if (!binary) {
          try {
            const v = JSON.parse(frame.toString('utf8'));
            if (v?.type === 'size' && N(v.width, 1, 8192, true) && N(v.height, 1, 8192, true))
              native = v;
          } catch {}
          return;
        }
        if (vFlow) {
          try {
            if (frame[0] === 4) native ??= jpegDimensions(frame.subarray(1));
            for (const p of parseH264(frame)) vFlow.offer(p, now());
            pump();
          } catch {
            if (client.readyState === WebSocket.OPEN) client.close(4002, 'codec');
          }
          return;
        }
        ((native ??= jpegDimensions(frame)), jFlow!.offer(frame), pump());
      });
    });
  });

  await new Promise<void>(
    (res, rej) => (server.once('error', rej), server.listen(0, '127.0.0.1', res))
  );
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('Simulator gateway did not bind.');
  origin = `http://127.0.0.1:${addr.port}`;
  return {
    port: addr.port,
    path,
    remotePath,
    close: async () => {
      ((accepting = false), ctrlAbort.abort());
      await Promise.allSettled(negs);
      await Promise.all([...peers].map((p) => p.close()));
      (peers.clear(), await pendingCtrl);
      await Promise.all([...conns].map((fn) => fn()));
      for (const ws of wss.clients) ws.terminate();
      for (const s of sockets) s.destroy();
      wss.close();
      await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
    },
  };
}
