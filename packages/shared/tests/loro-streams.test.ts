import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createStreamsAttribution, type StreamsHost } from '../src/streams-attribution';
import {
  StreamsClient,
  type DsWebSocketLike,
  type WsClientFrame,
  type WsServerFrame,
  decodeClientFrame,
  encodeServerFrame,
  formatWsOffset,
  WS_LEFT_REASON,
} from '@loro-dev/streams-client';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { streamsSnapshotCodec } from '@lody/shared/streams-snapshot-codec';
import { describe, expect, it, vi } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { StreamsCrdt, createLoroDocAdapter } from '@loro-dev/streams-crdt/loro';

import { createStreamsCrdt } from '../src/streams-crdt-factory';
import {
  getStreamsHttpFallbackCounts,
  resetStreamsHttpFallbackCounts,
} from '../src/streams-transport-diagnostics';
import {
  DEFAULT_LORO_STREAMS_BASE_URL,
  DEFAULT_LORO_STREAMS_PRESENCE_BASE_URL,
  DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX,
  LEGACY_LORO_STREAMS_BASE_URL,
  LORO_STREAMS_REMOTE_CURSOR_HISTORICAL_ALIAS_BASE_URLS,
  LORO_STREAMS_LARGE_POST_SHARD_MIN_BYTES,
  getLoroStreamsRemoteCursorUrlAliases,
  getLoroStreamsBaseUrl,
  isLoroStreamsWebSocketEnabled,
  loroStreamsWebSocketOptions,
  getLoroStreamsPresenceBaseUrl,
  getLoroStreamsShardUrls,
  normalizeLoroStreamsShardHostSuffix,
  type SessionId,
  type WorkspaceId,
} from '../src';

const workspaceId = 'workspace-1' as WorkspaceId;
const sessionId = 'session-1' as SessionId;

describe('loro streams helpers', () => {
  it.each([undefined, '', 'false', '0', 'TRUE', 'yes', true])(
    'keeps WS disabled for non opt-in environment %s',
    (value) => {
      expect(
        loroStreamsWebSocketOptions(
          isLoroStreamsWebSocketEnabled(undefined, value),
          'https://gateway.test',
          'workspace'
        )
      ).toEqual({});
    }
  );
  it.each(['1', 'true'])(
    'accepts explicit WS environment %s, with explicit false taking precedence',
    (value) => {
      expect(isLoroStreamsWebSocketEnabled(undefined, value)).toBe(true);
      expect(isLoroStreamsWebSocketEnabled(false, value)).toBe(false);
      expect(isLoroStreamsWebSocketEnabled(true, '0')).toBe(true);
    }
  );
  it('lets a Convex isolate bundle and execute protocol helpers without loading snapshot compression', async () => {
    const result = await build({
      stdin: {
        contents:
          'import { getServerNow } from "@lody/shared"; globalThis.clockResult = getServerNow();',
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      write: false,
      logLevel: 'silent',
    });
    const context = {
      Date: class extends Date {
        static now() {
          return 123456;
        }
      },
      clockResult: 0,
    };
    runInNewContext(result.outputFiles[0]!.text, context);
    expect(context.clockResult).toBe(123456);
  });
  it('requires an injected base url and normalizes it', () => {
    expect(DEFAULT_LORO_STREAMS_BASE_URL).toBe('https://streams.invalid');
    expect(() => getLoroStreamsBaseUrl(undefined)).toThrow(/must be provided/);
    expect(getLoroStreamsBaseUrl('https://streams.example.com///')).toBe(
      'https://streams.example.com'
    );
  });

  it('routes presence traffic to the dedicated compatibility host only for the sentinel proxy', () => {
    expect(DEFAULT_LORO_STREAMS_PRESENCE_BASE_URL).toBe('https://presence.streams.invalid');
    expect(() => getLoroStreamsPresenceBaseUrl(undefined)).toThrow(/must be provided/);
    expect(getLoroStreamsPresenceBaseUrl(`${DEFAULT_LORO_STREAMS_BASE_URL}/`)).toBe(
      DEFAULT_LORO_STREAMS_PRESENCE_BASE_URL
    );
    expect(getLoroStreamsPresenceBaseUrl(LEGACY_LORO_STREAMS_BASE_URL)).toBe(
      LEGACY_LORO_STREAMS_BASE_URL
    );
    expect(getLoroStreamsPresenceBaseUrl('http://127.0.0.1:8787///')).toBe('http://127.0.0.1:8787');
  });

  it('does not shard presence for non-default proxies even with a shard id', () => {
    expect(getLoroStreamsPresenceBaseUrl(LEGACY_LORO_STREAMS_BASE_URL, 'a')).toBe(
      LEGACY_LORO_STREAMS_BASE_URL
    );
    expect(getLoroStreamsPresenceBaseUrl('http://127.0.0.1:8787///', 'a')).toBe(
      'http://127.0.0.1:8787'
    );
  });

  it('builds remote cursor URL aliases for gateway compatibility', () => {
    const previousProxyBaseUrl = LORO_STREAMS_REMOTE_CURSOR_HISTORICAL_ALIAS_BASE_URLS[0];
    expect(
      getLoroStreamsRemoteCursorUrlAliases(
        `${DEFAULT_LORO_STREAMS_BASE_URL}/ds/lody/workspace:meta`
      )
    ).toEqual([
      `${previousProxyBaseUrl}/ds/lody/workspace:meta`,
      `${LEGACY_LORO_STREAMS_BASE_URL}/ds/lody/workspace:meta`,
    ]);
    expect(
      getLoroStreamsRemoteCursorUrlAliases(`${previousProxyBaseUrl}/ds/lody/workspace:meta`)
    ).toEqual([
      `${DEFAULT_LORO_STREAMS_BASE_URL}/ds/lody/workspace:meta`,
      `${LEGACY_LORO_STREAMS_BASE_URL}/ds/lody/workspace:meta`,
    ]);
    expect(
      getLoroStreamsRemoteCursorUrlAliases(`${LEGACY_LORO_STREAMS_BASE_URL}/ds/lody/workspace:meta`)
    ).toEqual([
      `${DEFAULT_LORO_STREAMS_BASE_URL}/ds/lody/workspace:meta`,
      `${previousProxyBaseUrl}/ds/lody/workspace:meta`,
    ]);
  });

  it('builds shard URLs only for the default proxy origin', () => {
    const shardUrls = getLoroStreamsShardUrls(DEFAULT_LORO_STREAMS_BASE_URL);
    expect(shardUrls?.bootstrap).toHaveLength(3);
    expect(shardUrls?.bootstrap?.[0]).toBe(
      `https://control-a.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`
    );
    expect(shardUrls?.bootstrap?.[2]).toBe(
      `https://control-c.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`
    );
    expect(shardUrls?.catchup?.[0]).toBe(
      `https://control-a.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`
    );
    expect(shardUrls?.largePost?.[0]).toBe(
      `https://write-a.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`
    );
    expect(shardUrls?.largePost?.[3]).toBe(
      `https://write-d.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`
    );
    expect(shardUrls?.other).toHaveLength(2);
    expect(shardUrls?.other?.[0]).toBe(`https://api-a.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`);
    expect(shardUrls?.other?.[1]).toBe(`https://api-b.${DEFAULT_LORO_STREAMS_PROXY_HOST_SUFFIX}`);
    expect(shardUrls?.largePostMinBytes).toBe(LORO_STREAMS_LARGE_POST_SHARD_MIN_BYTES);
    expect(getLoroStreamsShardUrls(LEGACY_LORO_STREAMS_BASE_URL)).toBeUndefined();
    expect(getLoroStreamsShardUrls('http://127.0.0.1:8787')).toBeUndefined();
  });

  it('shards presence for any gateway when a runtime topology suffix is injected', () => {
    expect(
      getLoroStreamsPresenceBaseUrl('https://api.streams.example.com', '07', 'streams.example.com')
    ).toBe('https://presence-07.streams.example.com');
    expect(
      getLoroStreamsPresenceBaseUrl(
        'https://api.streams.example.com',
        undefined,
        'streams.example.com'
      )
    ).toBe('https://presence.streams.example.com');
    // Unknown shard ids still fall back to the canonical presence host.
    expect(
      getLoroStreamsPresenceBaseUrl('https://api.streams.example.com', 'zz', 'streams.example.com')
    ).toBe('https://presence.streams.example.com');
    // The injected topology also applies to the sentinel origin.
    expect(
      getLoroStreamsPresenceBaseUrl(DEFAULT_LORO_STREAMS_BASE_URL, '01', 'streams.example.com')
    ).toBe('https://presence-01.streams.example.com');
  });

  it('rejects malformed topology suffixes instead of steering traffic to stray origins', () => {
    for (const invalid of [
      'https://streams.example.com',
      'streams.example.com/path',
      'streams.example.com:8443',
      'single-label',
      ' ',
      '',
    ]) {
      expect(getLoroStreamsPresenceBaseUrl('https://api.streams.example.com', '01', invalid)).toBe(
        'https://api.streams.example.com'
      );
      expect(getLoroStreamsShardUrls('https://api.streams.example.com', invalid)).toBeUndefined();
    }
    expect(normalizeLoroStreamsShardHostSuffix(' Streams.Example.COM ')).toBe(
      'streams.example.com'
    );
  });

  it('builds shard URLs for any gateway when a runtime topology suffix is injected', () => {
    const shardUrls = getLoroStreamsShardUrls(
      'https://api.streams.example.com',
      'streams.example.com'
    );
    expect(shardUrls?.bootstrap?.[0]).toBe('https://control-a.streams.example.com');
    expect(shardUrls?.largePost?.[3]).toBe('https://write-d.streams.example.com');
    expect(shardUrls?.other?.[1]).toBe('https://api-b.streams.example.com');
    expect(shardUrls?.largePostMinBytes).toBe(LORO_STREAMS_LARGE_POST_SHARD_MIN_BYTES);
  });
});

describe('Streams bootstrap with the Lody snapshot codec', () => {
  it.each([false, true])(
    'imports a real document snapshot (compressed=%s) at its continuation offset',
    async (compressed) => {
      const author = new LoroDoc();
      author.getMap('state').set('value', 'restored');
      author.commit();
      const snapshot = author.export({ mode: 'snapshot' });
      const body = compressed ? await streamsSnapshotCodec.compress(snapshot) : snapshot;
      const replica = new LoroDoc();
      const transport = new StreamsCrdt({
        streamUrl: 'https://streams.example.com/v1/streams/snapshot-test',
        adapter: createLoroDocAdapter(replica),
        snapshotCodec: streamsSnapshotCodec,
        fetch: async (input) => {
          expect(String(input)).toContain('/bootstrap');
          const bytes = Buffer.concat([
            Buffer.from('--snapshot-boundary\r\nContent-Type: application/octet-stream\r\n\r\n'),
            body,
            Buffer.from('\r\n--snapshot-boundary--\r\n'),
          ]);
          return new Response(bytes, {
            headers: {
              'Content-Type': 'multipart/mixed; boundary=snapshot-boundary',
              'Stream-Snapshot-Offset': '123',
              'Stream-Next-Offset': '123',
              'Stream-Up-To-Date': 'true',
            },
          });
        },
      });
      try {
        const result = await transport.catchup();
        expect(result.ok).toBe(true);
        expect(replica.toJSON()).toEqual(author.toJSON());
      } finally {
        await transport.close();
        replica.free();
        author.free();
      }
    }
  );
});

describe('createStreamsCrdt factory and HTTP fallback diagnostics', () => {
  it('records no-ws fallback when webSocket is disabled and stays clean when enabled', async () => {
    resetStreamsHttpFallbackCounts();
    const docA = new LoroDoc();
    const disabledTransport = createStreamsCrdt({
      streamUrl: 'https://streams.example.com/v1/streams/disabled-ws',
      adapter: createLoroDocAdapter(docA),
      webSocket: 'disabled',
      shardUrls: 'disabled',
    });
    expect(getStreamsHttpFallbackCounts()['no-ws']).toBe(1);

    const docB = new LoroDoc();
    const enabledTransport = createStreamsCrdt({
      streamUrl: 'https://streams.example.com/v1/streams/enabled-ws',
      adapter: createLoroDocAdapter(docB),
      webSocket: {
        enabled: true,
        url: 'wss://streams.example.com/ds/ws',
        auth: async () => 'token',
      },
      shardUrls: 'disabled',
    });
    expect(getStreamsHttpFallbackCounts()['no-ws']).toBe(1);

    resetStreamsHttpFallbackCounts();
    expect(getStreamsHttpFallbackCounts()['no-ws']).toBe(0);

    await disabledTransport.close();
    await enabledTransport.close();
    docA.free();
    docB.free();
  });
});

describe('Lody requests across Streams transports', () => {
  const target = 'https://gw.example.test/ds/lody/private';
  const host = {
    version: '0.122.0',
    platform: 'web',
    runtime: 'renderer',
    sharingRevision: () => 1,
    source: () => ({ entry: 'ui', action: 'sync' }),
  } as const satisfies StreamsHost;
  it('rechecks sharing on retries and never reuses pre-opt-out context for machine RPC', async () => {
    let revision: number | null = 2;
    const sent: Request[] = [];
    const source = vi.fn(host.source);
    const attribution = createStreamsAttribution(
      { ...host, sharingRevision: () => revision, source },
      {
        target,
        action: 'machine_rpc',
        fetch: async (url, init) => {
          sent.push(new Request(url, init));
          if (sent.length === 1) {
            revision = null;
            return new Response(null, { status: 401 });
          }
          return new Response(null, {
            headers: { 'Stream-Next-Offset': '1', 'Content-Type': 'application/octet-stream' },
          });
        },
      }
    );
    const send = attribution.fetch.forLoroStream(target);
    const client = new StreamsClient({
      url: target,
      fetch: send as typeof fetch,
      auth: (ctx) => (ctx?.reason === 'unauthorized' ? 'fresh' : 'old'),
    });
    attribution.cursor(target, 'pending');
    expect((await client.head()).ok).toBe(true);
    const original = sent[0].headers.get('X-Loro-Context')!;
    expect(original).toContain('action=machine_rpc');
    expect(sent[1].headers.get('Authorization')).toBe('Bearer fresh');
    expect(sent[1].headers.get('X-Loro-Client')).toContain('sdk=js');
    expect(sent[1].headers.has('X-Loro-Context')).toBe(false);
    attribution.cursor(target, 'empty_store');
    await send(target + '/bootstrap', { headers: { 'X-Loro-Context': original } });
    expect(sent[2].headers.has('X-Loro-Context')).toBe(false);
    expect(source).toHaveBeenCalledTimes(1);
    revision = 3;
    await send(target + '/bootstrap');
    const resumed = sent[3].headers.get('X-Loro-Context')!;
    expect(resumed).toMatch(
      /action=machine_rpc;phase=bootstrap;instance=[a-f0-9]{16};sync=[a-f0-9]{16};attempt=1$/u
    );
    for (const key of ['instance', 'sync']) {
      const token = new URLSearchParams(original.replaceAll(';', '&')).get(key)!;
      expect(resumed).not.toContain(token);
    }
  });

  it('follows the latest snapshot 307 without forwarding diagnostics across origins', async () => {
    const listen = async (server: Server) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('No loopback port');
      return 'http://127.0.0.1:' + address.port;
    };
    const seen: Array<{
      path?: string;
      auth?: string;
      context?: string | string[];
      client?: string | string[];
    }> = [];
    let location = '/ds/lody/test/snapshot/123';
    const server = () =>
      createServer((req, res) => {
        seen.push({
          path: req.url,
          auth: req.headers.authorization,
          context: req.headers['x-loro-context'],
          client: req.headers['x-loro-client'],
        });
        if (req.url?.endsWith('/snapshot')) {
          res.writeHead(307, { Location: location }).end();
        } else {
          res
            .writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Stream-Snapshot-Offset': '123',
              'Stream-Next-Offset': '124',
            })
            .end('snapshot');
        }
      });
    const first = server(),
      second = server();
    try {
      const url = (await listen(first)) + '/ds/lody/test';
      const other = await listen(second);
      const sdk = new StreamsClient({
        url,
        auth: 'synthetic',
        fetch: createStreamsAttribution(host, { target: url }).fetch as typeof fetch,
      });
      for (const prefix of ['', other]) {
        location = prefix + '/ds/lody/test/snapshot/123';
        expect(await sdk.readLatestSnapshot()).toMatchObject({
          ok: true,
          result: { snapshotOffset: '123' },
        });
      }
      expect(seen.map((item) => item.path)).toEqual([
        '/ds/lody/test/snapshot',
        '/ds/lody/test/snapshot/123',
        '/ds/lody/test/snapshot',
        '/ds/lody/test/snapshot/123',
      ]);
      expect(seen.map((item) => item.auth)).toEqual([
        'Bearer synthetic',
        'Bearer synthetic',
        'Bearer synthetic',
        undefined,
      ]);
      for (const entry of seen) {
        expect(entry.context).toBeUndefined();
        expect(entry.client).toBeUndefined();
      }
    } finally {
      for (const instance of [first, second]) {
        instance.close();
        instance.closeAllConnections();
      }
    }
  });

  it('keeps the WS URL clean, catches up via HTTP and rejoins at the confirmed offset', async () => {
    const requests: Request[] = [];
    const attribution = createStreamsAttribution(host, {
      target,
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        if (url.endsWith('/ds/ws'))
          return new Response(null, {
            status: 426,
            headers: { 'Sec-WebSocket-Protocol': 'loro-ds-v1.1' },
          });
        return new Response('[{"ok":true}]', {
          headers: {
            'Content-Type': 'application/json',
            'Stream-Next-Offset': formatWsOffset(100n),
            'Stream-Up-To-Date': 'true',
          },
        });
      },
    });
    const resumed = Promise.withResolvers<bigint>();
    const joins: WsClientFrame[] = [];
    let upgrade: string | undefined;
    const reply = (frame: WsServerFrame) =>
      queueMicrotask(() => socket.onmessage?.({ data: encodeServerFrame(frame, true).buffer }));
    const socket: DsWebSocketLike = {
      binaryType: '',
      protocol: 'loro-ds-v1.1',
      onopen: null,
      onerror: null,
      onmessage: null,
      onclose: null,
      close() {},
      send(data) {
        const frame = decodeClientFrame(data, true);
        if (frame.type === 'auth')
          reply({ type: 'auth_ok', reqId: frame.reqId, expiresAtUnixSec: 0n });
        if (frame.type === 'join') {
          joins.push(frame);
          if (joins.length === 1) {
            reply({
              type: 'join_ok',
              alias: frame.alias,
              startOffset: 10n,
              streamClosed: false,
              contentType: 'application/json',
              tailOffset: 100n,
            });
            reply({
              type: 'left',
              alias: frame.alias,
              serverInitiated: true,
              reason: WS_LEFT_REASON.CATCHUP_REQUIRED,
              resumeOffset: 10n,
            });
          } else if (frame.offsetMode === 'numeric') resumed.resolve(frame.offset);
        }
      },
    };
    const client = new StreamsClient({
      url: target,
      auth: () => 'secret',
      fetch: attribution.fetch as typeof fetch,
      webSocket: {
        enabled: true,
        authPoolKey: 'synthetic',
        webSocketFactory(url) {
          upgrade = url;
          queueMicrotask(() => socket.onopen?.({}));
          return socket;
        },
      },
    });
    const sub = client.live({ offset: formatWsOffset(10n), maxInlineBytes: 1024 });
    try {
      await sub.ready;
      expect((await sub.next()).value).toMatchObject({
        type: 'data',
        mode: 'ws',
        nextOffset: formatWsOffset(100n),
      });
      expect(await resumed.promise).toBe(100n);
      expect(upgrade).toBe('wss://gw.example.test/ds/ws');
      expect(requests.map((r) => r.headers.get('X-Loro-Context'))).toEqual([
        expect.stringContaining('phase=ws_probe'),
        expect.stringContaining('phase=ws_catchup'),
      ]);
      expect(requests[1].headers.get('Authorization')).toBe('Bearer secret');
    } finally {
      await sub.return?.();
    }
  });
  it('preserves the auth refresh and rotates the correlation id on a long-lived stream', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const sent: Request[] = [];
      const { fetch } = createStreamsAttribution(host, {
        target,
        fetch: async (url, init) => {
          const request = new Request(url, init);
          sent.push(request);
          return request.headers.get('Authorization') === 'Bearer stale'
            ? new Response(null, { status: 401 })
            : new Response(null, {
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'Stream-Next-Offset': '100',
                },
              });
        },
      });
      const client = new StreamsClient({
        url: target,
        auth: (context) =>
          context?.reason === 'unauthorized' || sent.length >= 2 ? 'fresh' : 'stale',
        fetch: fetch as typeof globalThis.fetch,
      });
      expect((await client.head()).ok).toBe(true);
      vi.setSystemTime(Date.now() + 900_000);
      expect((await client.head()).ok).toBe(true);
      expect(sent.map((req) => req.headers.get('Authorization'))).toEqual([
        'Bearer stale',
        'Bearer fresh',
        'Bearer fresh',
      ]);
      const tags = sent.map((req) => req.headers.get('X-Loro-Context')!);
      expect(tags[0]).toMatch(/sync=[0-9a-f]{16};attempt=1$/u);
      expect(tags[1]).toBe(tags[0].replace('attempt=1', 'attempt=2'));
      expect(tags[2]).toMatch(/sync=[0-9a-f]{16};attempt=1$/u);
      const ids = tags.map((tag) => tag.match(/;instance=([0-9a-f]{16});sync=([0-9a-f]{16});/u));
      expect(ids[0]).toBeTruthy();
      expect(ids[2]).toBeTruthy();
      expect(ids[2]?.[1]).not.toBe(ids[0]?.[1]);
      expect(ids[2]?.[2]).not.toBe(ids[0]?.[2]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('scopes metadata to the configured gateway and exact shards, rotates by room, and preserves request fields', async () => {
    const sent: Request[] = [];
    const attribution = createStreamsAttribution(
      { ...host, version: '1.2.3-private' },
      {
        target,
        shardUrls: { largePost: ['https://write.example.test'] },
        fetch: async (url, init) => {
          sent.push(new Request(url, init));
          return new Response(null);
        },
      }
    );
    const room = attribution.fetch.forLoroStream(target);
    await room('https://write.example.test/ds/lody/private', {
      method: 'POST',
      body: 'content',
      headers: { 'Producer-Seq': '9', 'X-Lody-Client': 'legacy' },
    });
    await room(target + '?live=sse');
    const other = createStreamsAttribution(host, {
      target,
      fetch: async (url, init) => {
        sent.push(new Request(url, init));
        return new Response(null);
      },
    });
    await other.fetch.forLoroStream(target + '2')(target + '2');
    await room('https://write.example.test.other.test/ds/lody/private');
    await room('https://gw.example.test/api/token');
    expect(await sent[0].text()).toBe('content');
    expect(sent[0].headers.get('Producer-Seq')).toBe('9');
    expect(sent[0].headers.get('X-Lody-Client')).toBe('legacy');
    expect(sent[0].redirect).toBe('error');
    expect(sent[0].headers.get('X-Loro-Client')).toBe(
      'v=1;app=lody;runtime=renderer;platform=web;sdk=js;sdk_version=0.19.0;crdt_version=0.28.0'
    );
    const tags = sent.map((request) => request.headers.get('X-Loro-Context'));
    const id = tags[0]?.match(/sync=([0-9a-f]{16});attempt=1$/u)?.[1];
    expect(id).toBeDefined();
    const instance = tags[0]?.match(/;instance=([0-9a-f]{16});/u)?.[1];
    expect(instance).toBeDefined();
    expect(instance).not.toBe(id);
    expect(tags[1]).toBe(
      'entry=ui;action=sync;phase=live;instance=' + instance + ';sync=' + id + ';attempt=2'
    );
    expect(tags[2]).toContain(';instance=' + instance + ';');
    for (const request of sent.slice(0, 3)) {
      for (const name of ['X-Loro-Client', 'X-Loro-Context']) {
        const value = request.headers.get(name)!;
        expect(value).toMatch(/^[ -~]{1,512}$/u);
        expect(value).not.toMatch(/private|content|example|secret/u);
      }
    }
    expect(tags[2]).not.toContain(id);
    expect(tags.slice(3)).toEqual([null, null]);
  });
});
