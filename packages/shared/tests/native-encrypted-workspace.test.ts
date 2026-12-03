import { createPrivateKey, createPublicKey } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { META_ROOM, type RepoClient } from '@loro-dev/loro-repo-client';
import { connectEngine } from '@loro-dev/loro-repo-client/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectNativeRepo } from '../src/node/native-repo';
import { LoroDoc } from 'loro-crdt';
import {
  commitDocUpdates,
  createDocRoom,
  createNativeRemoteHistoryPort,
  observeNativeDoc,
} from '../src/node/native-docs';
import { nativeWriteOptions } from '../src/node/native-repo';
import { nativeFlockDocIds } from '../src/native-workspace-meta-ipc';
import {
  attachNativeEncryptedWorkspace,
  NATIVE_CONTENT_REMOTE_ID,
  nativeEncryptedPendingUpload,
  nativeLocalIdentities,
  nativePendingWipeMarker,
  removeNativeLocalIdentity,
  type NativeEncryptedWorkspace,
  type NativePendingWipe,
} from '../src/node/native-encrypted-workspace';
import { createLoroStreamUrl, getLoroStreamIdForDocId, type WorkspaceId } from '../src';
import { isNativeLoroStreamsWebSocketEnabled } from '../src/loro-streams-websocket';
import { LoroRepo, type JsonObject } from 'loro-repo';
import { FileSystemStorageAdaptor } from 'loro-repo/storage/filesystem';
import { createHistoryWriter } from '../src/history-writer';
import { legacyConfirmedVersions, replayLegacyBacklog } from '../src/native-legacy-backlog';
import { createNativeWorkspaceMeta } from '../src/node/native-workspace-meta';
import { commitFlockPayloads } from '../src/node/native-flock-docs';
import {
  authorizeSessionPatch,
  isNativeFlockDocId,
  isNativeReplicaDocId,
  isNativeSessionDocId,
} from '../src/native-workspace-meta-ipc';
import type { SessionHistory } from '../src';

const hostScript = fileURLToPath(new URL('./fixtures/native-repo-host.mjs', import.meta.url));
/** While set, a relaunch starts nothing: the host stays down. */
let hostBlocked = false;
const launcher = () =>
  hostBlocked
    ? { command: process.execPath, args: ['-e', 'process.exit(1)'] }
    : { command: process.execPath, args: [hostScript] };
const ws = 'ws-e2ee-native';
const bucketId = 'lody-e2ee-test';
const genesis = new Uint8Array(32).fill(0x42);
const genesisHash = Buffer.from(genesis).toString('hex');
const epochKey = new Uint8Array(32).fill(0x07);
const seeds = { a: new Uint8Array(32).fill(0x11), b: new Uint8Array(32).fill(0x22) };
const room = { kind: 'loro_doc' as const, id: 'session-0001' };
/** The Ed25519 public key of a seed, as the ledger admits it. */
const publicKey = (seed: Uint8Array) =>
  new Uint8Array(
    createPublicKey(
      createPrivateKey({
        key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
        format: 'der',
        type: 'pkcs8',
      })
    )
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
  );
const admitted = [publicKey(seeds.a), publicKey(seeds.b)];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  hostBlocked = false;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

async function streamsServer() {
  const dir = await mkdtemp(join(tmpdir(), 'lody-native-streams-'));
  const server = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: join(dir, 'riverrun.sqlite'),
    protocol: 'http1',
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.close());
  await fetch(`${server.baseUrl}/ds/${bucketId}`, { method: 'PUT' });
  return server.baseUrl as string;
}

/**
 * Records how live reads reached the Streams server: `sse` for an SSE read and
 * `websocket` for a WebSocket attempt (the dev server has no WebSocket endpoint,
 * so the engine's `GET /ds/ws` attempt then falls back to SSE).
 */
async function recordingProxy(target: string) {
  const upstream = new URL(target);
  const seen: string[] = [];
  const proxy = createServer((req, res) => {
    const url = new URL(req.url ?? '/', upstream);
    if (url.pathname === '/ds/ws' || req.headers.upgrade) seen.push('websocket');
    const live = url.searchParams.get('live');
    if (live) seen.push(live);
    const forward = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      }
    );
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => proxy.close(() => resolve()).closeAllConnections())
  );
  return { baseUrl: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, seen };
}

async function hostPid(dataDir: string) {
  return (JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as { pid: number }).pid;
}

function memoryWipe(initial = false): NativePendingWipe & { pending: boolean } {
  const marker = {
    pending: initial,
    read: async () => marker.pending,
    write: async () => void (marker.pending = true),
    clear: async () => void (marker.pending = false),
  };
  return marker;
}

/**
 * One device: its own engine data dir, host and connection, keys installed by "core".
 * With `installation.dataDir`, it is a second identity of that installation (desktop
 * main beside the daemon): its own connection to the same host and namespace.
 */
async function device(
  name: 'a' | 'b',
  baseUrl: string,
  installation: { dataDir?: string; kind?: 'machine' | 'personal' } = {}
) {
  const shared = installation.dataDir;
  const dataDir = shared ?? (await mkdtemp(join(tmpdir(), `lody-native-e2ee-${name}-`)));
  if (!shared) {
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(async () => process.kill(await hostPid(dataDir), 'SIGTERM'));
  }
  /** A second identity is another process in production: its own connection, not the shared one. */
  const connection = shared ? undefined : await connectNativeRepo({ launcher, dataDir });
  const client =
    connection?.client ?? (await connectEngine(dataDir, { queueWhileReconnecting: false }));
  cleanups.push(() => (connection ? connection.close() : client.close()));
  const writer = installation.kind
    ? `${installation.kind}:${Buffer.from(publicKey(seeds[name])).toString('hex')}`
    : `device-${name}`;
  let tokens = 0;
  let syncs = 0;
  const network = { online: true };
  /** The verified ledger's admitted devices, as this device last ingested them. */
  const ledger = { admitted };
  /** Remote retries the attachment scheduled; a test runs them by hand. */
  const retries: { retry: () => void; delayMs: number }[] = [];
  const attach = (
    pendingWipe: NativePendingWipe = memoryWipe(),
    onOpenPending?: () => void,
    webSocket?: boolean
  ) =>
    attachNativeEncryptedWorkspace({
      client,
      workspaceId: ws,
      genesisHash,
      writer,
      contentToken: async () => {
        if (!network.online) throw new Error('synthetic_offline');
        tokens += 1;
        return { token: `token-${tokens}`, bucketId, gatewayBaseUrl: baseUrl, expiresIn: 480 };
      },
      syncKeyring: async () => {
        syncs += 1;
        await client.keyringConfigure(ws, genesis);
        await client.keyringAdmit(ws, ledger.admitted);
        await client.keyringInstallEpoch(ws, 0, epochKey);
        await client.keyringSetSigner(ws, writer, seeds[name]);
        await client.keyringSetSealEpoch(ws, 0);
        return { mayWrite: true };
      },
      pendingWipe,
      identities: nativeLocalIdentities(dataDir, ws),
      onOpenPending,
      scheduleRetry: (retry, delayMs) => {
        const entry = { retry, delayMs };
        retries.push(entry);
        return () => void retries.splice(retries.indexOf(entry) >>> 0, 1);
      },
      ...(webSocket === undefined ? {} : { webSocket }),
    });
  return {
    dataDir,
    client,
    writer,
    attach,
    network,
    ledger,
    retries,
    tokens: () => tokens,
    syncs: () => syncs,
  };
}

/** A replica's local edit, committed as the daemon and desktop commit theirs. */
const replicas = new WeakMap<RepoClient, Map<string, LoroDoc>>();
const write = (client: RepoClient, note: string, docId = room.id) => {
  let byDoc = replicas.get(client);
  if (!byDoc) replicas.set(client, (byDoc = new Map()));
  let doc = byDoc.get(docId);
  if (!doc) byDoc.set(docId, (doc = new LoroDoc()));
  const from = doc.oplogVersion();
  doc.getMap('session').set('note', note);
  doc.commit();
  return commitDocUpdates(client, ws, docId, [doc.export({ mode: 'update', from })]);
};

const namespaceFile = (dataDir: string) =>
  join(dataDir, 'namespaces', `ns_${Buffer.from(ws).toString('hex')}.sqlite3`);

/** A device revocation as main and the daemon run it; `current` stands for the verified ledger. */
const revoke = (
  d: { dataDir: string; client: RepoClient; writer: string },
  handle: NativeEncryptedWorkspace | undefined,
  current: ReadonlySet<string>
) =>
  removeNativeLocalIdentity({
    workspaceId: ws,
    reason: 'device_revoked',
    ...(handle ? { handle } : {}),
    dataDir: d.dataDir,
    writer: d.writer,
    stillCurrent: async (writers) => writers.some((writer) => current.has(writer)),
    connect: async () => ({ client: d.client }),
  });

describe('native encrypted workspace', () => {
  it('replicates encrypted rooms through the legacy stream URL, and the server sees only ciphertext', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    const wb = await b.attach();
    cleanups.push(async () => wa.close());
    cleanups.push(async () => wb.close());
    for (const d of [a, b]) await createDocRoom(d.client, ws, room.id);

    await write(a.client, 'sealed-in-a');
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    await b.client.syncRooms(ws, [room], NATIVE_CONTENT_REMOTE_ID);
    expect(JSON.stringify((await b.client.readDoc(ws, room)).value)).toContain('sealed-in-a');

    const url = createLoroStreamUrl({
      bucketId,
      streamId: getLoroStreamIdForDocId(ws as WorkspaceId, room.id),
      baseUrl,
    });
    const body = Buffer.from(await (await fetch(`${url}?offset=-1`)).arrayBuffer());
    expect(body.length).toBeGreaterThan(0);
    expect(body.includes('sealed-in-a')).toBe(false);
    expect(body.includes(Buffer.from('LSCE'))).toBe(true);
  }, 60_000);

  it('reports rows not yet uploaded, so the switch cannot strand them, and starts nothing where the engine was never used', async () => {
    const a = await device('a', 'http://127.0.0.1:9');
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'not-uploaded');
    const connect = async () => ({ client: a.client });
    expect(await nativeEncryptedPendingUpload(a.dataDir, ws, connect)).toBeGreaterThan(0);
    let connected = false;
    const unused = join(tmpdir(), `lody-native-never-${process.pid}`);
    expect(
      await nativeEncryptedPendingUpload(unused, ws, async () => {
        connected = true;
        return { client: a.client };
      })
    ).toBe(0);
    expect(connected).toBe(false);
  }, 60_000);

  it('a first read of a room another device wrote pulls it before answering', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    const observed = 'session-0002';
    for (const docId of [room.id, observed]) {
      await createDocRoom(a.client, ws, docId);
      await write(a.client, `from-a:${docId}`, docId);
    }
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);

    const wb = await b.attach();
    cleanups.push(async () => wb.close());
    const idle = createNativeRemoteHistoryPort(b.client, ws, room.id);
    expect(await idle.readPath(['session'])).toEqual({ note: `from-a:${room.id}` });

    let first: Uint8Array | undefined;
    const observation = await observeNativeDoc(b.client, ws, observed, (event) => {
      if (event.kind === 'snapshot') first ??= event.file;
    });
    cleanups.push(() => observation.release());
    await observation.ready;
    const doc = new LoroDoc();
    if (first) doc.import(first);
    expect(doc.getMap('session').get('note')).toBe(`from-a:${observed}`);
  }, 60_000);

  it('keeps the workspace Flock live while attached, with nothing observing it', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    const wb = await b.attach();
    cleanups.push(async () => wa.close());
    cleanups.push(async () => wb.close());
    const flock = { kind: 'flock' as const, id: nativeFlockDocIds(ws)[0]! };
    await a.client.flockBatch(
      ws,
      flock,
      [{ op: 'put', key: ['agentRole', 'r1'], value: { name: 'from-a' } }],
      nativeWriteOptions(a.client, ws)
    );
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    await vi.waitFor(
      async () =>
        expect((await b.client.flockGet(ws, flock, ['agentRole', 'r1'])).value).toEqual({
          name: 'from-a',
        }),
      { timeout: 20_000, interval: 100 }
    );
  }, 60_000);

  it('opens without a content token, keeps local writes, and uploads them once one is issued', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    a.network.online = false;
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'written-offline');
    expect(JSON.stringify((await a.client.readDoc(ws, room)).value)).toContain('written-offline');

    a.network.online = true;
    await wa.refresh();
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    const wb = await b.attach();
    cleanups.push(async () => wb.close());
    await createDocRoom(b.client, ws, room.id);
    await b.client.syncRooms(ws, [room], NATIVE_CONTENT_REMOTE_ID);
    expect(JSON.stringify((await b.client.readDoc(ws, room)).value)).toContain('written-offline');
  }, 60_000);

  it('an attachment opened offline configures its remote on a backoff, without a refresh', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    a.network.online = false;
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'written-offline');
    expect(a.retries.map((entry) => entry.delayMs)).toEqual([1_000]);

    a.retries.shift()!.retry();
    await vi.waitFor(() => expect(a.retries.map((entry) => entry.delayMs)).toEqual([2_000]));

    a.network.online = true;
    a.retries.shift()!.retry();
    await vi.waitFor(() => expect(a.tokens()).toBeGreaterThan(0));
    await vi.waitFor(async () =>
      expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0)
    );
    expect(a.retries).toEqual([]);
    const wb = await b.attach();
    cleanups.push(async () => wb.close());
    expect(
      await createNativeRemoteHistoryPort(b.client, ws, room.id).readPath(['session'])
    ).toEqual({ note: 'written-offline' });
  }, 60_000);

  it('a frame from a writer the installed ledger does not admit yet asks for a catch-up, then opens', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'from-a');
    await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID);

    b.ledger.admitted = [publicKey(seeds.b)];
    let asked = 0;
    const caughtUp = Promise.withResolvers<void>();
    const wb = await b.attach(memoryWipe(), () => {
      asked += 1;
      b.ledger.admitted = admitted;
      void wb.refresh().then(caughtUp.resolve, caughtUp.reject);
    });
    cleanups.push(async () => wb.close());
    await createDocRoom(b.client, ws, room.id);
    await b.client.syncRooms(ws, [room], NATIVE_CONTENT_REMOTE_ID);
    await caughtUp.promise;
    expect(asked).toBeGreaterThan(0);
    await expect
      .poll(
        async () => {
          await b.client.syncRooms(ws, [room], NATIVE_CONTENT_REMOTE_ID);
          return JSON.stringify((await b.client.readDoc(ws, room)).value);
        },
        { timeout: 30_000 }
      )
      .toContain('from-a');
  }, 60_000);

  it('a removal while the host is down finishes once the host is back', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const marker = nativePendingWipeMarker(a.dataDir, ws);
    const wa = await a.attach(marker);
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'before-removal');
    const nsFile = join(a.dataDir, 'namespaces', `ns_${Buffer.from(ws).toString('hex')}.sqlite3`);
    expect(existsSync(nsFile)).toBe(true);

    hostBlocked = true;
    process.kill(await hostPid(a.dataDir), 'SIGKILL');
    await expect.poll(() => a.client.connectionState, { timeout: 30_000 }).not.toBe('connected');
    await expect(wa.wipe()).rejects.toThrow();
    expect(await marker.read()).toBe(true);

    hostBlocked = false;
    await expect.poll(() => marker.read(), { timeout: 60_000 }).toBe(false);
    expect(existsSync(nsFile)).toBe(false);
  }, 90_000);

  it('revoking the personal device while the machine stays current retires only its writer; the daemon keeps uploading', async () => {
    const baseUrl = await streamsServer();
    const daemon = await device('a', baseUrl, { kind: 'machine' });
    const main = await device('b', baseUrl, { kind: 'personal', dataDir: daemon.dataDir });
    const wd = await daemon.attach(nativePendingWipeMarker(daemon.dataDir, ws));
    const wm = await main.attach(nativePendingWipeMarker(daemon.dataDir, ws));
    cleanups.push(async () => wd.close());
    await createDocRoom(daemon.client, ws, room.id);
    await write(daemon.client, 'before-revocation');

    await revoke(main, wm, new Set([daemon.writer]));
    expect(existsSync(namespaceFile(daemon.dataDir))).toBe(true);
    expect(await nativeLocalIdentities(daemon.dataDir, ws).list()).toEqual([daemon.writer]);
    await write(daemon.client, 'after-revocation');
    expect((await daemon.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    const url = createLoroStreamUrl({
      bucketId,
      streamId: getLoroStreamIdForDocId(ws as WorkspaceId, room.id),
      baseUrl,
    });
    const body = Buffer.from(await (await fetch(`${url}?offset=-1`)).arrayBuffer());
    expect(body.includes(Buffer.from(publicKey(seeds.a)))).toBe(true);
    expect(body.includes(Buffer.from(publicKey(seeds.b)))).toBe(false);
  }, 60_000);

  it('revoking the last current identity drops the namespace and clears its keyring', async () => {
    const baseUrl = await streamsServer();
    const daemon = await device('a', baseUrl, { kind: 'machine' });
    const main = await device('b', baseUrl, { kind: 'personal', dataDir: daemon.dataDir });
    const wd = await daemon.attach(nativePendingWipeMarker(daemon.dataDir, ws));
    const wm = await main.attach(nativePendingWipeMarker(daemon.dataDir, ws));
    cleanups.push(async () => wm.close());
    await createDocRoom(daemon.client, ws, room.id);
    await write(daemon.client, 'before-revocation');
    await daemon.client.keyringSetSealEpoch(ws, 0);

    await revoke(daemon, wd, new Set());
    expect(existsSync(namespaceFile(daemon.dataDir))).toBe(false);
    await expect(daemon.client.keyringSetSealEpoch(ws, 0)).rejects.toThrow();
    expect(await nativeLocalIdentities(daemon.dataDir, ws).list()).toEqual([]);
    expect(await nativePendingWipeMarker(daemon.dataDir, ws).read()).toBe(false);
  }, 60_000);

  it('a connection that never configured the namespace still completes a wipe while another process holds it', async () => {
    const baseUrl = await streamsServer();
    const daemon = await device('a', baseUrl, { kind: 'machine' });
    const main = await device('b', baseUrl, { kind: 'personal', dataDir: daemon.dataDir });
    const wd = await daemon.attach(nativePendingWipeMarker(daemon.dataDir, ws));
    cleanups.push(async () => wd.close());
    await createDocRoom(daemon.client, ws, room.id);
    await write(daemon.client, 'before-removal');
    expect(existsSync(namespaceFile(daemon.dataDir))).toBe(true);

    await removeNativeLocalIdentity({
      workspaceId: ws,
      reason: 'member_removed',
      dataDir: main.dataDir,
      writer: main.writer,
      stillCurrent: async () => false,
      connect: async () => ({ client: main.client }),
    });
    expect(await nativePendingWipeMarker(daemon.dataDir, ws).read()).toBe(false);
    expect(existsSync(namespaceFile(daemon.dataDir))).toBe(false);
  }, 60_000);

  it('revoking the last identity while the host is down drops the namespace once it is back', async () => {
    const baseUrl = await streamsServer();
    const main = await device('b', baseUrl, { kind: 'personal' });
    const marker = nativePendingWipeMarker(main.dataDir, ws);
    const wm = await main.attach(marker);
    await createDocRoom(main.client, ws, room.id);
    await write(main.client, 'before-revocation');
    expect(existsSync(namespaceFile(main.dataDir))).toBe(true);

    hostBlocked = true;
    process.kill(await hostPid(main.dataDir), 'SIGKILL');
    await expect.poll(() => main.client.connectionState, { timeout: 30_000 }).not.toBe('connected');
    await expect(revoke(main, wm, new Set())).rejects.toThrow();
    expect(await marker.read()).toBe(true);
    expect(existsSync(namespaceFile(main.dataDir))).toBe(true);

    hostBlocked = false;
    await expect.poll(() => marker.read(), { timeout: 60_000 }).toBe(false);
    expect(existsSync(namespaceFile(main.dataDir))).toBe(false);
  }, 90_000);

  it('Meta rows two local writers wrote before the remote was configured all upload, each under its writer', async () => {
    const baseUrl = await streamsServer();
    const daemon = await device('a', baseUrl, { kind: 'machine' });
    const main = await device('b', baseUrl, { kind: 'personal', dataDir: daemon.dataDir });
    daemon.network.online = false;
    main.network.online = false;
    const wd = await daemon.attach();
    const wm = await main.attach();
    cleanups.push(async () => wd.close());
    cleanups.push(async () => wm.close());
    await daemon.client.createRoom(ws, META_ROOM, 'encrypted');
    await daemon.client.flockBatch(
      ws,
      META_ROOM,
      [{ op: 'put', key: ['m', 'session-x', 'title'], value: 'by-daemon' }],
      { writer: daemon.writer }
    );
    await main.client.flockBatch(
      ws,
      META_ROOM,
      [{ op: 'put', key: ['m', 'session-x', 'status'], value: 'by-main' }],
      { writer: main.writer }
    );

    daemon.network.online = true;
    main.network.online = true;
    await wd.refresh();
    await wm.refresh();
    for (const d of [daemon, main])
      expect((await d.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    const other = await device('a', baseUrl);
    const wo = await other.attach();
    cleanups.push(async () => wo.close());
    await other.client.createRoom(ws, META_ROOM, 'encrypted');
    await other.client.syncRooms(ws, [META_ROOM], NATIVE_CONTENT_REMOTE_ID);
    expect((await other.client.flockGet(ws, META_ROOM, ['m', 'session-x', 'title'])).value).toBe(
      'by-daemon'
    );
    expect((await other.client.flockGet(ws, META_ROOM, ['m', 'session-x', 'status'])).value).toBe(
      'by-main'
    );
  }, 90_000);

  it('reinstalls keys after the host restarts, and finishes a pending wipe before reopening', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'before-crash');
    await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID);
    const before = a.syncs();

    process.kill(await hostPid(a.dataDir), 'SIGKILL');
    await expect.poll(() => a.syncs() > before, { timeout: 30_000 }).toBe(true);
    /** Inside the reinstall window: a replica's streamed edit and a checked patch, as the daemon and main write. */
    await write(a.client, 'after-crash');
    await createNativeRemoteHistoryPort(a.client, ws, room.id).applyPatch(
      [{ op: 'set', path: ['session', 'patched'], value: 'after-crash-patch' }],
      { mode: 'rebase', base_room_tx_id: 0 }
    );
    await expect
      .poll(async () => (await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms, {
        timeout: 30_000,
      })
      .toBe(0);

    wa.close();
    const marker = nativePendingWipeMarker(a.dataDir, ws);
    await marker.write();
    const nsFile = join(a.dataDir, 'namespaces', `ns_${Buffer.from(ws).toString('hex')}.sqlite3`);
    expect(existsSync(nsFile)).toBe(true);
    const reopened = await a.attach(marker);
    cleanups.push(async () => reopened.close());
    expect(await marker.read()).toBe(false);
    await expect(a.client.readDoc(ws, room)).rejects.toThrow();
    await createDocRoom(a.client, ws, room.id);
    await a.client.syncRooms(ws, [room], NATIVE_CONTENT_REMOTE_ID);
    expect(JSON.stringify((await a.client.readDoc(ws, room)).value)).toContain('after-crash');
    expect(JSON.stringify((await a.client.readDoc(ws, room)).value)).toContain('after-crash-patch');
  }, 90_000);

  it.each([
    { switch: '0', webSocket: false, expected: 'sse', absent: 'websocket' },
    { switch: undefined, webSocket: true, expected: 'websocket', absent: undefined },
  ])(
    'LODY_LORO_STREAMS_WS_ENABLED=$switch makes live rooms read over $expected, also after the host restarts',
    async (row) => {
      expect(isNativeLoroStreamsWebSocketEnabled(row.switch)).toBe(row.webSocket);
      const proxy = await recordingProxy(await streamsServer());
      const a = await device('a', proxy.baseUrl);
      const b = await device('b', proxy.baseUrl);
      const wa = await a.attach(undefined, undefined, row.webSocket);
      const wb = await b.attach();
      cleanups.push(async () => wa.close());
      cleanups.push(async () => wb.close());
      for (const d of [a, b]) await createDocRoom(d.client, ws, room.id);
      /**
       * A live room of `a` reads `b`'s write over the expected transport; when
       * `exclusive`, never over the other.
       */
      const readsLive = async (note: string, exclusive: boolean) => {
        const from = proxy.seen.length;
        const interest = await a.client.holdRoomInterest(ws, [room]);
        await write(b.client, note);
        await b.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID);
        await expect
          .poll(async () => JSON.stringify((await a.client.readDoc(ws, room)).value), {
            timeout: 30_000,
          })
          .toContain(note);
        await expect
          .poll(() => proxy.seen.slice(from), { timeout: 30_000 })
          .toContain(row.expected);
        await interest.release();
        if (exclusive && row.absent) expect(proxy.seen.slice(from)).not.toContain(row.absent);
      };
      await readsLive('live-before-restart', true);

      // The engine keeps the transport in memory only: a restarted host needs it again.
      const before = a.syncs();
      process.kill(await hostPid(a.dataDir), 'SIGKILL');
      await expect.poll(() => a.syncs() > before, { timeout: 30_000 }).toBe(true);
      // Known SDK window in 0.2.0-next.1: after a host restart the client replays
      // room interest before this install reapplies the transport, so the engine may
      // briefly try its WebSocket default. next.1 guarantees only that live reads go
      // over SSE once reinstalled. loro-repo #363 (0.2.0-next.2) replays the transport
      // first; restore `exclusive` here after upgrading.
      await readsLive('live-after-restart', false);
    },
    90_000
  );

  it("a desktop's offline legacy writes reach another device once the engine is on and online, checked like live writes", async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const sessionDoc = 'session-offline';
    const replicaDir = await mkdtemp(join(tmpdir(), 'lody-legacy-renderer-'));
    cleanups.push(() => rm(replicaDir, { recursive: true, force: true }));
    const storage = () => new FileSystemStorageAdaptor({ baseDir: replicaDir });
    const legacyRepo = () =>
      LoroRepo.create<JsonObject>({ storageAdapter: storage(), metaDebounceCommitMs: 0 });
    const historyIds = (value: unknown) =>
      (Array.isArray(value) ? (value as { id: string }[]) : []).map((turn) => turn.id);

    // The released desktop, offline: a new message and a Meta edit, never uploaded.
    const released = await legacyRepo();
    await released.upsertDocMeta(sessionDoc, { title: 'written offline' });
    const { doc } = await released.openPersistedDoc(sessionDoc);
    createHistoryWriter(doc).append({
      id: 'offline-turn',
      role: 'user',
      timestamp: '2026-01-01T00:00:00Z',
      items: [{ type: 'text', text: 'offline-turn' }],
      fileDiff: [],
    } as SessionHistory);
    await released.persistDocNow(sessionDoc, doc);
    await released.flush();
    await released.destroy();

    // The engine on, still offline: main replays the backlog as live writes.
    a.network.online = false;
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    const meta = createNativeWorkspaceMeta(a.client, ws, (reason) => new Error(reason));
    cleanups.push(() => meta.close());
    const legacy = storage();
    const replay = await replayLegacyBacklog({
      storage: legacy,
      confirmed: legacyConfirmedVersions({
        workspaceId: ws,
        bucketId,
        storage: legacy,
        docCursors: { load: async () => null, save: async () => {} },
        docStreamUrls: async () => [],
      }),
      ownsFlock: (id) => isNativeFlockDocId(ws, id),
      isSessionDoc: isNativeSessionDocId,
      isReplicaDoc: isNativeReplicaDocId,
      ports: {
        commitMeta: (command) => meta.commit(command),
        commitFlock: (id, bundle) => commitFlockPayloads(a.client, ws, id, [bundle]),
        commitReplicaDoc: (id, update) => commitDocUpdates(a.client, ws, id, [update]),
        // As main's applyDocPatch: a renderer patch reaches the engine only once checked.
        sessionPort: (docId) => {
          const port = createNativeRemoteHistoryPort(a.client, ws, docId);
          return {
            ...port,
            applyPatch: async (ops, precondition) => {
              authorizeSessionPatch(ops as never, 'member-a');
              return port.applyPatch(ops, precondition);
            },
          };
        },
      },
    });
    expect(replay).toMatchObject({ turns: 1 });
    expect((await meta.readDoc(sessionDoc))?.meta).toMatchObject({ title: 'written offline' });
    expect(
      historyIds(
        await createNativeRemoteHistoryPort(a.client, ws, sessionDoc).readPath(['history'])
      )
    ).toEqual(['offline-turn']);

    // Online: another device reads both changes.
    a.network.online = true;
    await wa.refresh();
    await vi.waitFor(
      async () => expect(await nativeEncryptedPendingUpload(a.dataDir, ws, async () => a)).toBe(0),
      { timeout: 30_000, interval: 200 }
    );
    const wb = await b.attach();
    cleanups.push(async () => wb.close());
    await createDocRoom(b.client, ws, sessionDoc);
    await b.client.syncRooms(
      ws,
      [META_ROOM, { kind: 'loro_doc', id: sessionDoc }],
      NATIVE_CONTENT_REMOTE_ID
    );
    const otherMeta = createNativeWorkspaceMeta(b.client, ws, (reason) => new Error(reason));
    cleanups.push(() => otherMeta.close());
    expect((await otherMeta.readDoc(sessionDoc))?.meta).toMatchObject({ title: 'written offline' });
    expect(
      historyIds(
        await createNativeRemoteHistoryPort(b.client, ws, sessionDoc).readPath(['history'])
      )
    ).toEqual(['offline-turn']);

    // Switched off: the legacy replica still holds both writes.
    const back = await legacyRepo();
    try {
      expect((await back.getDocMeta(sessionDoc))?.meta.title).toBe('written offline');
      expect(
        historyIds((await back.openDetachedDoc(sessionDoc)).getList('history').toJSON())
      ).toEqual(['offline-turn']);
    } finally {
      await back.destroy();
    }
  }, 90_000);
});
