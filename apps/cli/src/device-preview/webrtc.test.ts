import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { RTCPeerConnection } from 'werift';
import { WebSocketServer } from 'ws';
import { createSimulatorRtcPeer } from './webrtc';

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
};
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});

it.each(['abort', 'overlapping control'] as const)(
  'carries frames/input over DTLS/SCTP, then closes on %s',
  async (failure) => {
    const server = createServer().listen(0, '127.0.0.1');
    const wss = new WebSocketServer({ server });
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    cleanup.push(async () => {
      for (const s of wss.clients) s.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const client = new RTCPeerConnection({
      iceServers: [],
      iceAdditionalHostAddresses: ['127.0.0.1'],
    });
    cleanup.push(() => client.close());
    const media = client.createDataChannel('media', { ordered: true });
    const control = client.createDataChannel('control', { ordered: true });
    const ready = deferred(),
      complete = deferred<Buffer>(),
      chunks: Buffer[] = [];
    let bytes = 0;
    media.onMessage.subscribe((msg) => {
      if (!Buffer.isBuffer(msg)) throw Error('binary');
      expect([msg.length <= 16384, msg.readUInt32BE(4)]).toEqual([true, bytes]);
      const part = msg.subarray(8);
      bytes += part.length;
      chunks.push(part);
      if (bytes === msg.readUInt32BE(0)) complete.resolve(Buffer.concat(chunks));
    });
    control.onMessage.subscribe(
      (m) => typeof m === 'string' && JSON.parse(m).type === 'rtc-ready' && ready.resolve()
    );
    await client.setLocalDescription(await client.createOffer());
    const abort = new AbortController(),
      closed = deferred(),
      connected = once(wss, 'connection');
    const ctrlStart = deferred(),
      ctrlRes = deferred<{ success: false; error: 'unavailable' }>();
    const peer = await createSimulatorRtcPeer({
      sdp: client.localDescription?.sdp ?? '',
      iceServers: [],
      streamUrl: `ws://127.0.0.1:${port}/stream`,
      origin: `http://127.0.0.1:${port}`,
      signal: abort.signal,
      active: () => !abort.signal.aborted,
      control: () => (ctrlStart.resolve(), ctrlRes.promise),
      onClose: () => closed.resolve(),
    });
    cleanup.push(peer.close);
    await client.setRemoteDescription({ type: 'answer', sdp: peer.sdp });
    await ready.promise;
    const [up] = await connected;
    const input = once(up, 'message');
    control.send('{"type":"heartbeat"}');
    expect((await input)[0].toString()).toBe('{"type":"heartbeat"}');
    const frame = Buffer.alloc(200_000, 0x42);
    up.send(frame);
    expect(await complete.promise).toEqual(frame);
    const upClosed = once(up, 'close');
    if (failure === 'abort') abort.abort();
    else {
      const req = (id: string) =>
        JSON.stringify({
          operationId: 'op',
          requestId: id,
          control: { kind: 'button', button: 'home' },
        });
      control.send(req('1'));
      await ctrlStart.promise;
      control.send(req('2'));
    }
    await closed.promise;
    ctrlRes.resolve({ success: false, error: 'unavailable' });
    await upClosed;
    expect(wss.clients.size).toBe(0);
  }
);

it.each(['tcp', 'tls'] as const)('joins a cancelled pending TURN %s socket', async (t) => {
  const relay = createTcpServer().listen(0, '127.0.0.1');
  const accepted = once(relay, 'connection');
  await once(relay, 'listening');
  const port = (relay.address() as { port: number }).port;
  cleanup.push(() => new Promise<void>((r) => relay.close(() => r())));
  const browser = new RTCPeerConnection({ iceServers: [] });
  browser.createDataChannel('media', { ordered: true });
  browser.createDataChannel('control', { ordered: true });
  cleanup.push(() => browser.close());
  const abort = new AbortController(),
    closed = deferred();
  const peer = createSimulatorRtcPeer({
    sdp: (await browser.createOffer()).sdp,
    iceServers: [
      {
        urls: [`${t === 'tls' ? 'turns' : 'turn'}:127.0.0.1:${port}?transport=tcp`],
        username: 'u',
        credential: 'p',
      },
    ],
    streamUrl: 'ws://127.0.0.1:1/unused',
    origin: 'http://127.0.0.1:1',
    signal: abort.signal,
    active: () => !abort.signal.aborted,
    control: async () => ({ success: false, error: 'unavailable' }),
    onClose: closed.resolve,
  });
  const rej = expect(peer).rejects.toThrow('RTC cancelled');
  const [sock] = await accepted;
  cleanup.push(async () => {
    sock.destroy();
    abort.abort();
    await peer.catch(() => {});
  });
  const disc = once(sock, 'close');
  await once(sock, 'data');
  abort.abort();
  await Promise.all([closed.promise, rej, disc]);
  expect(sock.destroyed).toBe(true);
});
