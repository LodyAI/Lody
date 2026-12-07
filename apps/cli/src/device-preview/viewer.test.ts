import vm, { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulatorViewerHtml, simulatorViewerWebRtcScript } from './viewer';
import { simulatorRtcChunks } from './webrtc';

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
};

function viewer(
  opts: {
    origin?: string;
    videoDecoder?: unknown;
    suspendRaf?: boolean;
    rotateWithDevice?: boolean;
    fetch?: typeof fetch;
    decode?: () => Promise<{ width: number; height: number; close(): void }>;
  } = {}
) {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  const sent: Record<string, any>[] = [];
  const events = new Map<string, Array<(e: unknown) => unknown>>();
  const emit = (n: string, ev: unknown) => Promise.all((events.get(n) ?? []).map((h) => h(ev)));
  const messages: Record<string, any>[] = [];
  const captures: Array<{ width: number; height: number }> = [];
  let onPaint: (() => void) | undefined;
  let seq = 0;
  let paints = 0;
  let wheelFn: ((e: any) => void) | undefined;
  const canvas: any = {
    width: 1200,
    height: 2000,
    style: {},
    getContext: () => ({ drawImage: () => (paints++, onPaint?.()) }),
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 600, height: 1000 }),
    setPointerCapture() {},
    addEventListener: (_n: string, h: (e: any) => void) => (wheelFn = h),
  };
  const document = {
    hidden: false,
    querySelector: () => canvas,
    createElement: () => {
      const o = {
        width: 0,
        height: 0,
        getContext: () => ({ translate() {}, rotate() {}, drawImage() {} }),
        toBlob: (cb: (b: Blob) => void) => (
          captures.push({ width: o.width, height: o.height }),
          cb(new Blob(['png']))
        ),
      };
      return o;
    },
  };
  const parent = { postMessage: (m: Record<string, unknown>) => messages.push(m) };
  const sockets: any[] = [];
  class Socket {
    readyState = 1;
    bufferedAmount = 0;
    onopen = () => {};
    onerror = () => {};
    onclose = (_e?: { code: number }) => {};
    onmessage = (_e: { data: ArrayBuffer | string }) => {};
    constructor(readonly url: URL) {
      sockets.push(this);
    }
    send(v: string) {
      sent.push(JSON.parse(v));
    }
    close() {
      this.readyState = 3;
      this.onclose();
    }
  }
  const html = simulatorViewerHtml('op', 0);
  const env = Object.assign(Object.create(globalThis), {
    document,
    parent,
    location: { href: 'http://127.0.0.1:1234/viewer', protocol: 'http:' },
    performance: { now: () => Date.now() },
    devicePixelRatio: 2,
    innerWidth: 600,
    innerHeight: 1000,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, opts.suspendRaf ? 60000 : 16),
    cancelAnimationFrame: clearTimeout,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: (u: string, init?: RequestInit) =>
      String(u).includes('exterior.json') || String(u).includes('bezel.png')
        ? Promise.resolve(new Response('', { status: 404 }))
        : (opts.fetch ?? (async () => new Response('{"success":true,"rotation":90}')))(u, init),
    createImageBitmap: opts.decode ?? (async () => ({ width: 1200, height: 2000, close() {} })),
    WebSocket: Socket,
    VideoDecoder: opts.videoDecoder,
    EncodedVideoChunk: class {
      constructor(i: object) {
        Object.assign(this, i);
      }
    },
    addEventListener: (n: string, h: (e: unknown) => unknown) =>
      events.set(n, [...(events.get(n) ?? []), h]),
  });
  runInNewContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), env);
  const vis = (visible: boolean, type = 'lody:ios-simulator:visibility') =>
    void emit('message', {
      source: parent,
      origin: opts.origin ?? 'https://lody.example',
      data: { type, operationId: 'op', visible, rotateWithDevice: opts.rotateWithDevice },
    });
  vis(true, 'lody:ios-simulator:init');
  sockets.at(-1)?.onopen();
  return {
    get sent() {
      return sent.filter((i) => String(i.type).startsWith('touch'));
    },
    wire: sent,
    sockets,
    messages,
    captures,
    canvas,
    vis,
    get paints() {
      return paints;
    },
    ptr: (o: object = {}) => ({
      pointerId: 1,
      button: 0,
      clientX: 400,
      clientY: 550,
      preventDefault() {},
      ...o,
    }),
    ev: (n: string) => void emit(n, {}),
    video(id: number, key = false) {
      const d = key ? new Uint8Array([1, 66, 0, 30, 255, 225, 0]) : new Uint8Array();
      const buf = new ArrayBuffer(12 + d.length);
      const h = new DataView(buf);
      h.setUint32(0, 0x4c415643);
      h.setUint32(4, id);
      h.setUint8(8, key ? 2 : 3);
      h.setUint16(9, d.length);
      new Uint8Array(buf, 11, d.length).set(d);
      sockets.at(-1)?.onmessage({ data: buf });
    },
    frame(id: number) {
      const buf = new ArrayBuffer(9);
      const h = new DataView(buf);
      h.setUint32(0, 0x4c4f4459);
      h.setUint32(4, id);
      sockets.at(-1)?.onmessage({ data: buf });
    },
    async paint() {
      const r = deferred();
      onPaint = r.resolve;
      this.frame(++seq);
      await vi.advanceTimersByTimeAsync(16);
      await r.promise;
    },
    cmd: (data: object, origin = 'https://lody.example', source: unknown = parent) =>
      emit('message', { source, origin, data: { operationId: 'op', requestId: 'r1', ...data } }),
    port: (port: unknown, extra: object = {}) =>
      emit('message', {
        source: parent,
        origin: 'null',
        ports: [port],
        data: { type: 'lody:ios-simulator:init', operationId: 'op', visible: true },
        ...extra,
      }),
    wheel: (o: object = {}) =>
      wheelFn?.({
        clientX: 400,
        clientY: 550,
        deltaX: 0,
        deltaY: 60,
        deltaMode: 0,
        ctrlKey: false,
        preventDefault() {},
        ...o,
      }),
  };
}

function fakeCodec(supported = true) {
  const decoders: any[] = [];
  const frames: Array<{ closed: boolean }> = [];
  class Decoder {
    static isConfigSupported = async () => ({ supported });
    decodeQueueSize = 0;
    ondequeue?: () => void;
    closed = false;
    chunks: Array<{ timestamp: number }> = [];
    constructor(readonly cb: { output(f: unknown): void; error(): void }) {
      decoders.push(this);
    }
    configure() {}
    close() {
      this.closed = true;
    }
    decode(c: { timestamp: number }) {
      this.chunks.push(c);
    }
    output(i: number) {
      const f = {
        closed: false,
        timestamp: this.chunks[i]!.timestamp,
        displayWidth: 600,
        displayHeight: 1300,
        close() {
          this.closed = true;
        },
      };
      frames.push(f);
      this.cb.output(f);
    }
  }
  return { Decoder, decoders, frames };
}

function rtcFixture(opts: { fail?: boolean; local?: boolean; gathering?: boolean } = {}) {
  const ch: Record<string, any> = {};
  const fb: any[] = [];
  let peer: any;
  const listening = deferred();
  const created = deferred();
  const done = deferred();
  class Peer extends EventTarget {
    iceGatheringState = opts.gathering ? 'gathering' : 'complete';
    localDescription = { sdp: 'offer' };
    closed = false;
    constructor() {
      super();
      peer = this;
      created.resolve();
    }
    override addEventListener(...a: Parameters<EventTarget['addEventListener']>) {
      super.addEventListener(...a);
      if (a[0] === 'icecandidate') listening.resolve();
    }
    createDataChannel = (l: string) =>
      (ch[l] = {
        bufferedAmount: 0,
        sent: [] as string[],
        send(v: string) {
          this.sent.push(v);
        },
      });
    createOffer = async () => ({ sdp: 'offer' });
    setLocalDescription = async () => {};
    setRemoteDescription = async () => done.resolve();
    close = () => (this.closed = true);
  }
  class Ws {
    binaryType = '';
    readyState = 0;
    closed = false;
    sent: string[] = [];
    constructor() {
      fb.push(this);
      done.resolve();
    }
    send(v: string) {
      this.sent.push(v);
    }
    close() {
      this.closed = true;
    }
  }
  const ctx = vm.createContext(
    Object.assign(Object.create(globalThis), {
      preferWebRtc: !opts.local,
      RTCPeerConnection: Peer,
      WebSocket: Ws,
      location: { href: 'https://viewer.example/private/?token=synthetic' },
      fetch: async () => {
        if (opts.fail) throw Error('Unavailable');
        return new Response('{"iceServers":[],"sdp":"answer"}');
      },
    })
  );
  vm.runInContext(simulatorViewerWebRtcScript, ctx);
  const socket = vm.runInContext(
    "createSimulatorSocket(new URL('wss://viewer.example/private/stream?codec=h264'))",
    ctx
  );
  return {
    socket,
    ch,
    fb,
    done: done.promise,
    created: created.promise,
    listening: listening.promise,
    open: () => ch.control.onmessage({ data: '{"type":"rtc-ready"}' }),
    peer: () => peer,
  };
}

afterEach(() => vi.useRealTimers());

describe('simulator viewer & RTC transport', () => {
  it('fences JPEG decode, authenticates controls, rotates/uprights, and captures PNG', async () => {
    const decs: Array<(img: any) => void> = [];
    let released = 0;
    const v0 = viewer({ decode: () => new Promise((r) => decs.push(r)) });
    const img = () => ({ width: 1200, height: 2000, close: () => released++ });
    v0.frame(1);
    await vi.advanceTimersByTimeAsync(16);
    v0.frame(2);
    v0.frame(4);
    decs.shift()?.(img());
    await vi.advanceTimersByTimeAsync(16);
    decs.shift()?.(img());
    await vi.advanceTimersByTimeAsync(16);
    expect(v0.wire.filter((i) => i.type === 'frame-ack').map((i) => i.sequence)).toEqual([1, 4]);
    v0.frame(5);
    await vi.advanceTimersByTimeAsync(16);
    v0.vis(false);
    v0.vis(true);
    decs.shift()?.(img());
    await vi.advanceTimersByTimeAsync(16);
    expect([v0.paints, released]).toEqual([2, 3]);

    const reqs: unknown[] = [];
    const gate = deferred<Response>();
    let delay = false;
    const v = viewer({
      fetch: async (_u, i) => {
        reqs.push(JSON.parse(String(i?.body)));
        return delay ? gate.promise : new Response('{"success":true,"rotation":90}');
      },
    });
    await v.cmd({ type: 'lody:ios-simulator:capture' });
    expect(v.messages.at(-1)?.error).toBe('unavailable');
    await v.paint();
    const rot = {
      type: 'lody:ios-simulator:control',
      control: { kind: 'rotate', direction: 'right' },
    };
    await v.cmd(rot, 'https://evil.example');
    await v.cmd(rot, 'https://lody.example', {});
    await v.cmd({ ...rot, operationId: 'other' });
    expect(reqs).toEqual([]);
    await v.cmd(rot);
    expect(v.messages.at(-1)).toMatchObject({
      type: 'lody:ios-simulator:control-result',
      success: true,
    });
    v.canvas.onpointerdown(v.ptr({ clientX: 250, clientY: 800 }));
    expect(v.sent.at(-1)).toMatchObject({ type: 'touch1-down', x: 900, y: 1500 });
    await v.cmd({ type: 'lody:ios-simulator:capture' });
    expect(v.captures).toEqual([{ width: 2000, height: 1200 }]);
    delay = true;
    const pending = v.cmd(rot);
    expect(v.sent.slice(-2).map((i) => i.type)).toEqual(['touch1-down', 'touch1-up']);
    v.canvas.onpointerdown(v.ptr());
    expect(v.sent).toHaveLength(2);
    gate.resolve(new Response('{"success":true,"rotation":90}'));
    await pending;

    const up = viewer({ rotateWithDevice: false });
    await up.paint();
    await up.cmd(rot);
    expect(up.canvas.style.transform).toBe('rotate(0deg)');
    await up.cmd({ type: 'lody:ios-simulator:capture' });
    expect(up.captures).toEqual([{ width: 1200, height: 2000 }]);
  });

  it('coalesces moves, preserves bottom edge, handles touch2, wheel drags, and gesture cleanup', () => {
    const v = viewer();
    v.canvas.onpointerdown(v.ptr({ button: 2 }));
    v.canvas.onpointerdown(v.ptr({ clientY: 1030 }));
    for (let n = 0; n < 10; n++) v.canvas.onpointermove(v.ptr({ clientY: 600 + n }));
    vi.advanceTimersByTime(16);
    v.canvas.onpointerup(v.ptr({ clientY: 550 }));
    expect(v.sent).toEqual([
      { type: 'touch1-down', x: 600, y: 1960, width: 1200, height: 2000, edge: 'bottom' },
      { type: 'touch1-move', x: 600, y: 1118, width: 1200, height: 2000, edge: 'bottom' },
      { type: 'touch1-up', x: 600, y: 1000, width: 1200, height: 2000, edge: 'bottom' },
    ]);
    v.wheel({ ctrlKey: true });
    v.wheel({ deltaY: Number.NaN });
    expect(v.sent).toHaveLength(3);
    v.wheel({ deltaY: 60 });
    vi.advanceTimersByTime(16);
    v.canvas.onpointerdown(v.ptr({ clientX: 200, clientY: 400 }));
    v.canvas.onpointerdown(v.ptr({ pointerId: 2, clientX: 300, clientY: 600 }));
    v.canvas.onpointermove(v.ptr({ pointerId: 2, clientX: 350, clientY: 650 }));
    v.canvas.onpointerup(v.ptr({ pointerId: 2, clientX: 350, clientY: 650 }));
    expect(v.sent.slice(3).map((i) => i.type)).toEqual([
      'touch1-down',
      'touch1-move',
      'touch1-up',
      'touch1-down',
      'touch1-up',
      'touch2-down',
      'touch2-move',
      'touch2-up',
    ]);
    for (const reason of ['blur', 'hidden', 'disconnect'] as const) {
      const g = viewer();
      g.wheel();
      if (reason === 'hidden') g.vis(false);
      else if (reason === 'disconnect') g.sockets.at(-1)?.close();
      else g.ev(reason);
      const before = [...g.sent];
      g.vis(true);
      vi.advanceTimersByTime(120);
      expect(g.sent).toEqual(before);
      if (reason !== 'disconnect') expect(g.sent.at(-1)?.type).toBe('touch1-up');
    }
  });

  it('handles WebCodecs decode, suspended RAF, retries, fallback, overflow, and async probe fence', async () => {
    const c1 = fakeCodec();
    const v1 = viewer({ videoDecoder: c1.Decoder, suspendRaf: true });
    v1.video(1, true);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 35; i++) {
      if (i) v1.video(i + 1);
      c1.decoders[0]!.output(i);
      await vi.advanceTimersByTimeAsync(17);
    }
    expect(v1.wire.filter((m) => m.type === 'frame-ack').at(-1)?.sequence).toBe(35);
    expect(c1.frames.filter((f) => !f.closed).length).toBeLessThanOrEqual(1);
    expect(v1.paints).toBeGreaterThan(3);
    v1.vis(false);
    expect(c1.decoders[0]!.closed && c1.frames.every((f) => f.closed)).toBe(true);

    const vUnsup = viewer({ videoDecoder: fakeCodec(false).Decoder });
    vUnsup.video(1, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vUnsup.sockets[1]?.url.searchParams.has('codec')).toBe(false);

    const vRetry = viewer({ videoDecoder: fakeCodec().Decoder });
    for (let i = 0; i < 3; i++) {
      vRetry.sockets.at(-1)?.onerror();
      await vi.advanceTimersByTimeAsync(2000);
      if (i < 2) vRetry.sockets.at(-1)?.onopen();
    }
    expect(vRetry.sockets).toHaveLength(3);
    const v4002 = viewer({ videoDecoder: fakeCodec().Decoder });
    v4002.sockets[0]?.onopen();
    v4002.sockets[0]?.onclose({ code: 4002 });
    expect(v4002.sockets[1]?.url.searchParams.has('codec')).toBe(false);

    const cBack = fakeCodec();
    const vBack = viewer({ videoDecoder: cBack.Decoder });
    vBack.video(1, true);
    await vi.advanceTimersByTimeAsync(0);
    const d = cBack.decoders[0]!;
    d.decodeQueueSize = 16;
    for (let i = 2; i <= 34; i++) vBack.video(i);
    expect(d.closed && vBack.wire.some((m) => m.type === 'keyframe-request')).toBe(true);

    const cFail = fakeCodec();
    const vFail = viewer({ videoDecoder: cFail.Decoder });
    for (let i = 1; i <= 4; i++) {
      vFail.video(i, true);
      await vi.advanceTimersByTimeAsync(0);
      cFail.decoders.at(-1)!.output(0);
      cFail.decoders.at(-1)!.cb.error();
    }
    expect(vFail.sockets[1]?.url.searchParams.has('codec')).toBe(false);

    const cProbe = fakeCodec();
    const gate = deferred<{ supported: boolean }>();
    cProbe.Decoder.isConfigSupported = () => gate.promise;
    const vProbe = viewer({ videoDecoder: cProbe.Decoder });
    vProbe.video(1, true);
    vProbe.vis(false);
    gate.resolve({ supported: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(cProbe.decoders).toHaveLength(0);
  });

  it('binds opaque parent MessagePort once and runs WebRTC fallback, chunks, controls, and relay', async () => {
    const v = viewer({ origin: 'null' });
    const replies: Record<string, unknown>[] = [];
    const port = {
      onmessage: (_e: { data: unknown }): unknown => undefined,
      postMessage: (d: Record<string, unknown>) => replies.push(d),
    };
    await v.port(port, { source: {} });
    await v.port(port, { ports: [] });
    expect(v.sockets).toHaveLength(0);
    await v.port(port);
    v.sockets[0]?.onopen();
    await v.paint();
    const cmd = {
      type: 'lody:ios-simulator:control',
      operationId: 'op',
      requestId: 'c1',
      control: { kind: 'rotate', direction: 'left' },
    };
    await v.cmd(cmd, 'null');
    expect(replies.some((m) => m.requestId === 'c1')).toBe(false);
    await port.onmessage({ data: cmd });
    expect(replies).toContainEqual(expect.objectContaining({ requestId: 'c1', success: true }));
    await v.port({
      ...port,
      postMessage: () => {
        throw Error('rebound');
      },
    });
    await port.onmessage({
      data: { type: 'lody:ios-simulator:visibility', operationId: 'op', visible: false },
    });
    expect([v.sockets[0]?.readyState, v.messages]).toEqual([3, []]);

    const loc = rtcFixture({ local: true });
    expect([loc.fb, loc.peer()]).toEqual([[loc.socket], undefined]);
    loc.socket.close();
    const fail = rtcFixture({ fail: true });
    await fail.done;
    fail.socket.send('hb');
    expect(fail.fb[0].sent).toEqual(['hb']);
    fail.socket.close();

    const f = rtcFixture();
    await f.done;
    f.open();
    const got: ArrayBuffer[] = [];
    f.socket.onmessage = (e: { data: ArrayBuffer }) => got.push(e.data);
    const frame = Buffer.alloc(40_000, 17);
    for (const c of simulatorRtcChunks(frame))
      f.ch.media.onmessage({ data: Uint8Array.from(c).buffer });
    expect(got.map((d) => Buffer.from(d))).toEqual([frame]);
    const res = f.socket.requestControl(
      { requestId: '1', action: 'home' },
      new AbortController().signal
    );
    f.ch.control.onmessage({
      data: '{"type":"rtc-control-result","requestId":"other","success":false}',
    });
    f.ch.control.onmessage({
      data: '{"type":"rtc-control-result","requestId":"1","success":true}',
    });
    expect(await res).toMatchObject({ requestId: '1', success: true });
    f.ch.media.onmessage({
      data: Uint8Array.from([...simulatorRtcChunks(Buffer.alloc(20_000))][1]!).buffer,
    });
    expect([f.socket.readyState, f.peer().closed]).toEqual([3, true]);

    const f2 = rtcFixture();
    await f2.done;
    f2.open();
    const rej = expect(
      f2.socket.requestControl({ requestId: '1' }, new AbortController().signal)
    ).rejects.toThrow('RTC closed');
    f2.ch.control.onclose();
    await rej;
    expect([f2.fb.length, f2.socket.readyState]).toEqual([0, 3]);

    for (const early of [false, true]) {
      const fr = rtcFixture({ gathering: true });
      await (early ? fr.created : fr.listening);
      fr.peer().localDescription.sdp = 'a=candidate:1 1 udp 1 192.0.2.1 443 typ relay\r\n';
      fr.peer().dispatchEvent(new Event('icecandidate'));
      await fr.done;
      expect([fr.peer().iceGatheringState, fr.fb.length]).toEqual(['gathering', 0]);
      fr.socket.close();
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fg = rtcFixture({ gathering: true });
    await fg.listening;
    fg.peer().localDescription.sdp = 'a=candidate:1 1 udp 1 192.0.2.1 5000 typ host\r\n';
    fg.peer().dispatchEvent(new Event('icecandidate'));
    await vi.advanceTimersByTimeAsync(700);
    await fg.done;
    expect(fg.fb.length).toBe(0);
    fg.socket.close();
  });
});
