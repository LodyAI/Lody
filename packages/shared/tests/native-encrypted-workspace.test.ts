import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import {
  createLodyWorkspaceRoutes,
  META_ROOM,
  RepoRpcError,
  type RepoClient,
} from '@loro-dev/loro-repo-client';
import { connectEngine, EngineNotServingError } from '@loro-dev/loro-repo-client/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearMigrationMarkers,
  connectNativeRepo,
  isNativeNamespaceCloudSynced,
  isNativeNamespaceReceiveHalted,
  nativeNamespaceRemote,
  nativeSupportsRoost,
  observeFlock,
  readLegacyBacklogProgress,
  resetLegacyBacklogProgress,
  nativeRemoteReady,
  pullNativeRooms,
  settleLegacyBacklogItem,
  syncNativeColdRooms,
  type NativeRoostRepoClient,
} from '../src/node/native-repo';
import { LoroDoc, LoroMap } from 'loro-crdt';
import {
  commitDocUpdates,
  createDocRoom,
  createNativeRemoteHistoryPort,
  observeNativeDoc,
} from '../src/node/native-docs';
import {
  nativeRoomEncryption,
  nativeWriteOptions,
  nativeWriterState,
} from '../src/node/native-repo';
import { Flock } from '@loro-dev/flock-wasm';
import { nativeFlockDocIds } from '../src/native-workspace-meta-ipc';
import {
  attachNativeEncryptedWorkspace,
  finishNativeWipe,
  NATIVE_CONTENT_REMOTE_ID,
  nativeEncryptedPendingUpload,
  nativeLocalIdentities,
  nativePendingWipeMarker,
  removeNativeLocalIdentity,
  wipeNativeNamespace,
  type NativeEncryptedWorkspace,
  type NativePendingWipe,
} from '../src/node/native-encrypted-workspace';
import { snapshotNativeNamespace } from './fixtures/native-namespace-file';
import { createLoroStreamUrl, getLoroStreamIdForDocId, type WorkspaceId } from '../src';
import { isNativeLoroStreamsWebSocketEnabled } from '../src/loro-streams-websocket';
import { ExternalMetadataNotCommittedError, LoroRepo, type JsonObject } from 'loro-repo';
import { FileSystemStorageAdaptor } from 'loro-repo/storage/filesystem';
import { createHistoryWriter } from '../src/history-writer';
import {
  deferredScope,
  isPermanentReplayRefusal,
  legacyConfirmedVersions,
  replayLegacyBacklog,
  replayLegacyBacklogUntilDone,
  type LegacyBacklogReplay,
  type LegacyBacklogScope,
} from '../src/native-legacy-backlog';
import { createNativeWorkspaceMeta } from '../src/node/native-workspace-meta';
import { collectNativeEngineDiagnostics } from '../src/node/native-diagnostics';
import { createRemoteHistoryCommands } from '../src/session-data/remote-document';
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
 * `websocket` for a WebSocket upgrade or `/ds/ws` request.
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
  proxy.on('upgrade', (req, socket, head) => {
    seen.push('websocket');
    const upstreamSocket = connect(Number(upstream.port), upstream.hostname, () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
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
  it('reports a content remote whose certificate nobody trusts as tls_untrusted, never its URL', async () => {
    const pem = (name: string) =>
      readFile(fileURLToPath(new URL(`./fixtures/untrusted-tls/${name}`, import.meta.url)));
    const server = createHttpsServer(
      { key: await pem('key.pem'), cert: await pem('cert.pem') },
      (_request, response) => response.end()
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve()).closeAllConnections())
    );
    const a = await device('a', `https://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'over a certificate nobody trusts');
    const report = () =>
      collectNativeEngineDiagnostics({
        switch: { workspaceMeta: true, encrypted: true, source: 'environment' },
        dataDir: a.dataDir,
        workspaceId: ws,
        client: a.client,
      });
    await expect
      .poll(async () => (await report()).workspace.remotes.map((each) => each.lastErrorClass), {
        timeout: 30_000,
      })
      .toContain('tls_untrusted');
    const [status] = await a.client.getRemoteStatus(ws, NATIVE_CONTENT_REMOTE_ID);
    expect(status?.lastError).toMatch(/certificate/i);
    const text = JSON.stringify(await report());
    for (const secret of ['127.0.0.1', 'https', 'UnknownIssuer'])
      expect(text).not.toContain(secret);
  }, 60_000);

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

  it('uploads shared Prompt Shortcut rooms to their streams as ciphertext; device-local rooms stay on the device', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    const wb = await b.attach();
    cleanups.push(async () => wa.close());
    cleanups.push(async () => wb.close());
    const index = { kind: 'flock' as const, id: `${ws}:shortcut-index` };
    const ledger = { kind: 'flock' as const, id: `shortcut-local:${ws}:member` };
    const body = { kind: 'loro_doc' as const, id: `${ws}:shortcut:sc-1` };
    const working = { kind: 'loro_doc' as const, id: 'shortcut-working:sc-1' };
    for (const docRoom of [body, working]) {
      await createDocRoom(a.client, ws, docRoom.id);
      await write(a.client, `plain:${docRoom.id}`, docRoom.id);
    }
    for (const flockRoom of [index, ledger]) {
      await a.client.createRoom(ws, flockRoom, nativeRoomEncryption(a.client, ws));
      const rows = new Flock('a');
      rows.put(['row'], `plain:${flockRoom.id}`);
      await commitFlockPayloads(a.client, ws, flockRoom.id, [
        new TextEncoder().encode(JSON.stringify(rows.exportJson())),
      ]);
    }
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);

    const stream = async (streamId: string) => {
      const reply = await fetch(
        `${createLoroStreamUrl({ bucketId, streamId, baseUrl })}?offset=-1`
      );
      return { status: reply.status, body: Buffer.from(await reply.arrayBuffer()) };
    };
    for (const shared of [index, body]) {
      const { status, body: bytes } = await stream(shared.id);
      expect(status).toBe(200);
      expect(bytes.includes(`plain:${shared.id}`)).toBe(false);
      expect(bytes.includes(Buffer.from('LSCE'))).toBe(true);
    }
    for (const local of [ledger, working]) expect((await stream(local.id)).status).toBe(404);

    await createDocRoom(b.client, ws, body.id);
    await b.client.createRoom(ws, index, nativeRoomEncryption(b.client, ws));
    await b.client.syncRooms(ws, [body, index], NATIVE_CONTENT_REMOTE_ID);
    expect(JSON.stringify((await b.client.readDoc(ws, body)).value)).toContain(`plain:${body.id}`);
    expect((await b.client.flockGet(ws, index, ['row'])).value).toBe(`plain:${index.id}`);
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

  it('counts the writes of a first attach made offline as not uploaded, until the remote takes them', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    a.network.online = false;
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'offline-first');
    const connect = async () => ({ client: a.client });
    await expect(a.client.getRemoteStatus(ws, NATIVE_CONTENT_REMOTE_ID)).rejects.toThrow(
      /not configured/
    );
    expect(await nativeEncryptedPendingUpload(a.dataDir, ws, connect)).toBeGreaterThan(0);

    a.network.online = true;
    await wa.refresh();
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    await expect
      .poll(() => nativeEncryptedPendingUpload(a.dataDir, ws, connect), { timeout: 20_000 })
      .toBe(0);
  }, 60_000);

  it('an attachment whose first key install fails still attaches, and a write made meanwhile lands once keys install', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);

    let accountOpen = false;
    const failures: unknown[] = [];
    const retries: Array<() => void> = [];
    const wa = await attachNativeEncryptedWorkspace({
      client: a.client,
      workspaceId: ws,
      genesisHash,
      writer: a.writer,
      contentToken: async () => ({
        token: 'token-a',
        bucketId,
        gatewayBaseUrl: baseUrl,
        expiresIn: 480,
      }),
      syncKeyring: async () => {
        if (!accountOpen) throw new Error('e2ee_account_unavailable');
        await a.client.keyringConfigure(ws, genesis);
        await a.client.keyringAdmit(ws, a.ledger.admitted);
        await a.client.keyringInstallEpoch(ws, 0, epochKey);
        await a.client.keyringSetSigner(ws, a.writer, seeds.a);
        await a.client.keyringSetSealEpoch(ws, 0);
        return { mayWrite: true };
      },
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(a.dataDir, ws),
      onInstallFailure: (error) => failures.push(error),
      scheduleRetry: (retry) => {
        retries.push(retry);
        return () => {};
      },
    });
    cleanups.push(async () => wa.close());
    expect(failures).toHaveLength(1);
    expect(retries).toHaveLength(1);

    await createDocRoom(a.client, ws, room.id);
    const pending = write(a.client, 'from-a-while-locked');
    accountOpen = true;
    retries.shift()!();
    await pending;
    await vi.waitFor(
      async () =>
        expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0),
      { timeout: 20_000, interval: 100 }
    );
    const wb = await b.attach();
    cleanups.push(async () => wb.close());
    expect(
      await createNativeRemoteHistoryPort(b.client, ws, room.id).readPath(['session'])
    ).toEqual({
      note: 'from-a-while-locked',
    });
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

  it('an attachment opened offline configures its remote on a backoff capped at 30 s, without a refresh', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    a.network.online = false;
    const wa = await a.attach();
    cleanups.push(async () => wa.close());
    await createDocRoom(a.client, ws, room.id);
    await write(a.client, 'written-offline');
    expect(a.retries.map((entry) => entry.delayMs)).toEqual([1_000]);

    const delays = [1_000];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const failed = a.retries.length;
      a.retries.shift()!.retry();
      await vi.waitFor(() => expect(a.retries).toHaveLength(failed));
      delays.push(a.retries[0]!.delayMs);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);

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

    const report = snapshotNativeNamespace(a.dataDir, ws);
    hostBlocked = true;
    process.kill(await hostPid(a.dataDir), 'SIGKILL');
    await expect.poll(() => a.client.connectionState, { timeout: 30_000 }).not.toBe('connected');
    await expect(wa.wipe()).rejects.toThrow();
    expect(await marker.read()).toBe(true);

    hostBlocked = false;
    await expect.poll(() => marker.read(), { timeout: 60_000 }).toBe(false);
    expect(existsSync(nsFile), report()).toBe(false);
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

    const report = snapshotNativeNamespace(daemon.dataDir, ws);
    await revoke(daemon, wd, new Set());
    expect(existsSync(namespaceFile(daemon.dataDir)), report()).toBe(false);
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

    const report = snapshotNativeNamespace(daemon.dataDir, ws);
    await removeNativeLocalIdentity({
      workspaceId: ws,
      reason: 'member_removed',
      dataDir: main.dataDir,
      writer: main.writer,
      stillCurrent: async () => false,
      connect: async () => ({ client: main.client }),
    });
    expect(await nativePendingWipeMarker(daemon.dataDir, ws).read()).toBe(false);
    expect(existsSync(namespaceFile(daemon.dataDir)), report()).toBe(false);
  }, 60_000);

  it('attach waits for initial live-room setup so a subsequent cross-connection wipe cannot be resurrected by in-flight createRoom', async () => {
    const baseUrl = await streamsServer();
    const daemon = await device('a', baseUrl, { kind: 'machine' });
    const main = await device('b', baseUrl, { kind: 'personal', dataDir: daemon.dataDir });
    const delayedLiveRoomId = nativeFlockDocIds(ws)[0]!;
    let markReached!: () => void;
    const delayedRoomReached = new Promise<void>((resolve) => {
      markReached = resolve;
    });
    let releaseDelayedRoom!: () => void;
    const delayedRoomGate = new Promise<void>((resolve) => {
      releaseDelayedRoom = resolve;
    });

    const origCreateRoom = daemon.client.createRoom.bind(daemon.client);
    let createRoomAfterAttach = 0;
    let attachSettled = false;
    (
      daemon.client as unknown as {
        createRoom: typeof daemon.client.createRoom;
      }
    ).createRoom = async (...args) => {
      if (attachSettled && args[0] === ws && args[1].id !== room.id) {
        createRoomAfterAttach += 1;
      }
      if (args[0] === ws && args[1].kind === 'flock' && args[1].id === delayedLiveRoomId) {
        markReached();
        await delayedRoomGate;
      }
      return origCreateRoom(...args);
    };

    try {
      const attaching = daemon.attach(nativePendingWipeMarker(daemon.dataDir, ws));
      void attaching.finally(() => {
        attachSettled = true;
      });

      await delayedRoomReached;
      expect(attachSettled).toBe(false);

      releaseDelayedRoom();
      const wd = await attaching;
      cleanups.push(async () => wd.close());

      await createDocRoom(daemon.client, ws, room.id);
      await write(daemon.client, 'before-removal');
      expect(existsSync(namespaceFile(daemon.dataDir))).toBe(true);

      const report = snapshotNativeNamespace(daemon.dataDir, ws);
      await removeNativeLocalIdentity({
        workspaceId: ws,
        reason: 'member_removed',
        dataDir: main.dataDir,
        writer: main.writer,
        stillCurrent: async () => false,
        connect: async () => ({ client: main.client }),
      });
      expect(createRoomAfterAttach).toBe(0);
      expect(await nativePendingWipeMarker(daemon.dataDir, ws).read()).toBe(false);
      expect(existsSync(namespaceFile(daemon.dataDir)), report()).toBe(false);
    } finally {
      releaseDelayedRoom();
      (
        daemon.client as unknown as {
          createRoom: typeof daemon.client.createRoom;
        }
      ).createRoom = origCreateRoom;
    }
  }, 60_000);

  it('revoking the last identity while the host is down drops the namespace once it is back', async () => {
    const baseUrl = await streamsServer();
    const main = await device('b', baseUrl, { kind: 'personal' });
    const marker = nativePendingWipeMarker(main.dataDir, ws);
    const wm = await main.attach(marker);
    await createDocRoom(main.client, ws, room.id);
    await write(main.client, 'before-revocation');
    expect(existsSync(namespaceFile(main.dataDir))).toBe(true);

    const report = snapshotNativeNamespace(main.dataDir, ws);
    hostBlocked = true;
    process.kill(await hostPid(main.dataDir), 'SIGKILL');
    await expect.poll(() => main.client.connectionState, { timeout: 30_000 }).not.toBe('connected');
    await expect(revoke(main, wm, new Set())).rejects.toThrow();
    expect(await marker.read()).toBe(true);
    expect(existsSync(namespaceFile(main.dataDir))).toBe(true);

    hostBlocked = false;
    await expect.poll(() => marker.read(), { timeout: 60_000 }).toBe(false);
    expect(existsSync(namespaceFile(main.dataDir)), report()).toBe(false);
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
      /** A live room of `a` reads `b`'s write over the expected transport, never the other. */
      const readsLive = async (note: string) => {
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
        if (row.absent) expect(proxy.seen.slice(from)).not.toContain(row.absent);
      };
      await readsLive('live-before-restart');

      const before = a.syncs();
      process.kill(await hostPid(a.dataDir), 'SIGKILL');
      await expect.poll(() => a.syncs() > before, { timeout: 30_000 }).toBe(true);
      await readsLive('live-after-restart');
    },
    90_000
  );

  it('setHalted(true) aborts an in-flight pullOnly syncRooms fail-closed and setHalted(false) recovers', async () => {
    const baseUrl = await streamsServer();
    const upstream = new URL(baseUrl);
    let gateEnabled = false;
    let arrived = Promise.withResolvers<void>();
    let release = Promise.withResolvers<void>();
    const pendingResponses = new Set<() => void>();
    const targetStreamId = getLoroStreamIdForDocId(ws as WorkspaceId, room.id);
    const proxy = createServer((req, res) => {
      const url = new URL(req.url ?? '/', upstream);
      const isTargetPull =
        gateEnabled &&
        req.method === 'GET' &&
        !url.searchParams.get('live') &&
        decodeURIComponent(url.pathname).includes(targetStreamId);
      const forward = () => {
        if (res.destroyed || req.destroyed) return;
        const out = httpRequest(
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
        out.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(out);
      };
      if (!isTargetPull) {
        forward();
        return;
      }
      arrived.resolve();
      const finish = () => {
        pendingResponses.delete(finish);
        forward();
      };
      pendingResponses.add(finish);
      void release.promise.then(finish);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      release.resolve();
      for (const finish of [...pendingResponses]) finish();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    });
    const proxyBaseUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

    const a = await device('a', baseUrl);
    const b = await device('b', proxyBaseUrl);
    const wa = await a.attach();
    const wb = await b.attach();
    cleanups.push(async () => wa.close());
    cleanups.push(async () => wb.close());
    for (const d of [a, b]) await createDocRoom(d.client, ws, room.id);

    await write(a.client, 'before-halt');
    await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID);
    expect(await pullNativeRooms(b.client, ws, [room], 30_000)).toBe(true);
    expect(JSON.stringify((await b.client.readDoc(ws, room)).value)).toContain('before-halt');

    await write(a.client, 'after-halt');
    await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID);

    gateEnabled = true;
    const inflightPull = pullNativeRooms(b.client, ws, [room], 30_000);
    await arrived.promise;
    await wb.setHalted(true);
    expect(await inflightPull).toBe(false);

    gateEnabled = false;
    release.resolve();
    await b.client
      .syncRooms(ws, [room], NATIVE_CONTENT_REMOTE_ID, { pullOnly: true })
      .catch(() => {});
    const haltedDoc = JSON.stringify((await b.client.readDoc(ws, room)).value);
    expect(haltedDoc).toContain('before-halt');
    expect(haltedDoc).not.toContain('after-halt');
    await expect(
      createNativeRemoteHistoryPort(b.client, ws, room.id).readPath(['session'])
    ).rejects.toThrow('e2ee_upgrade_required');

    await wb.setHalted(false);
    expect(await pullNativeRooms(b.client, ws, [room], 30_000)).toBe(true);
    expect(JSON.stringify((await b.client.readDoc(ws, room)).value)).toContain('after-halt');
  }, 60_000);
});

describe("a desktop's legacy backlog on the native engine", () => {
  const turn = (id: string, items?: unknown[]) =>
    ({
      id,
      role: 'user',
      timestamp: '2026-01-01T00:00:00Z',
      items: items ?? [{ type: 'text', text: id }],
      fileDiff: [],
    }) as SessionHistory;
  const source = 'renderer:replica';
  type Device = Awaited<ReturnType<typeof device>>;
  const room = (docId: string) => ({ kind: 'loro_doc' as const, id: docId });
  const metaOf = (d: Device) => {
    const meta = createNativeWorkspaceMeta(d.client, ws, (reason) => new Error(reason));
    cleanups.push(() => meta.close());
    return meta;
  };
  const uploaded = (d: Device) =>
    vi.waitFor(
      async () => expect(await nativeEncryptedPendingUpload(d.dataDir, ws, async () => d)).toBe(0),
      { timeout: 30_000, interval: 200 }
    );
  const historyOn = async (d: Device, docId: string) => {
    await createDocRoom(d.client, ws, docId);
    await d.client.syncRooms(ws, [room(docId)], NATIVE_CONTENT_REMOTE_ID);
    const value = await createNativeRemoteHistoryPort(d.client, ws, docId).readPath(['history']);
    return Array.isArray(value) ? (value as { id: string; items?: unknown[] }[]) : [];
  };
  /** A Session another device already uploaded. */
  const serverSession = async (d: Device, docId: string, turns: SessionHistory[]) => {
    await createDocRoom(d.client, ws, docId);
    const commands = createRemoteHistoryCommands(
      createNativeRemoteHistoryPort(d.client, ws, docId)
    );
    for (const each of turns) await commands.appendTurn(each);
    await uploaded(d);
  };
  /**
   * The released desktop's replica: `docId` as `from` holds it, recorded as
   * confirmed by its remote (or an empty replica when `from` is absent).
   */
  const legacyReplica = async (from?: { d: Device; docId: string }) => {
    const dir = await mkdtemp(join(tmpdir(), 'lody-legacy-renderer-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const cursors = new Map<string, { version: Record<string, number> }>();
    const repo = () =>
      LoroRepo.create<JsonObject>({
        storageAdapter: new FileSystemStorageAdaptor({ baseDir: dir }),
        metaDebounceCommitMs: 0,
      });
    if (from) {
      const released = await repo();
      const { doc } = await released.openPersistedDoc(from.docId);
      doc.import((await from.d.client.exportLoroRaw(ws, room(from.docId))).bytes);
      await released.persistDocNow(from.docId, doc);
      cursors.set(from.docId, { version: Object.fromEntries(doc.oplogVersion().toJSON()) });
      await released.flush();
      await released.destroy();
    }
    /** An edit made by the released desktop while offline. */
    const offline = async (edit: (repo: LoroRepo<JsonObject>) => Promise<void>) => {
      const released = await repo();
      await edit(released);
      await released.flush();
      await released.destroy();
    };
    const url = (docId: string) => `https://gateway.test/ds/${bucketId}/${docId}`;
    return { dir, cursors, offline, repo, url };
  };
  /** The window's replay, with main's checks, progress and writer as in production. */
  const replay = async (
    d: Device,
    replica: Awaited<ReturnType<typeof legacyReplica>>,
    options: {
      scope?: LegacyBacklogScope;
      loaded?: string[];
      failOnce?: string;
      /** The content bucket as the window knows it at each round. */
      bucket?: () => string | undefined;
    } = {}
  ) => {
    const files = new FileSystemStorageAdaptor({ baseDir: replica.dir });
    const storage = Object.assign(Object.create(files) as FileSystemStorageAdaptor, {
      loadDoc: (docId: string) => {
        options.loaded?.push(docId);
        return files.loadDoc(docId);
      },
    });
    const meta = metaOf(d);
    const settled = await readLegacyBacklogProgress(d.client, ws, source);
    return replayLegacyBacklog({
      storage,
      confirmed: legacyConfirmedVersions({
        workspaceId: ws,
        bucketId: options.bucket ?? (() => bucketId),
        storage,
        docCursors: {
          load: async (url) => {
            const docId = [...replica.cursors.keys()].find((id) => replica.url(id) === url);
            const cursor = docId && replica.cursors.get(docId);
            return cursor
              ? {
                  streamUrl: url,
                  nextOffset: '1',
                  serverLowerBoundVersion: cursor.version,
                  updatedAtMs: 1,
                }
              : null;
          },
          save: async () => {},
        },
        docStreamUrls: async (docId) => (replica.cursors.has(docId) ? [replica.url(docId)] : []),
      }),
      progress: {
        settled,
        settle: (key, outcome) => settleLegacyBacklogItem(d.client, ws, source, key, outcome),
      },
      ownsFlock: (id) => isNativeFlockDocId(ws, id),
      isSessionDoc: isNativeSessionDocId,
      isReplicaDoc: isNativeReplicaDocId,
      ...(options.scope ? { scope: options.scope } : {}),
      ports: {
        commitMeta: (command) => meta.commit(command),
        commitFlock: (id, bundle) => commitFlockPayloads(d.client, ws, id, [bundle]),
        commitReplicaDoc: (id, update) => commitDocUpdates(d.client, ws, id, [update]),
        sessionPort: (docId) => {
          const port = createNativeRemoteHistoryPort(d.client, ws, docId);
          return {
            ...port,
            applyPatch: async (ops, precondition) => {
              if (options.failOnce === docId) {
                delete options.failOnce;
                throw new Error('connection closed');
              }
              authorizeSessionPatch(ops as never, 'member-a');
              return port.applyPatch(ops, precondition);
            },
          };
        },
        sessionVersion: async (docId) => {
          await createDocRoom(d.client, ws, docId);
          const pulled = await pullNativeRooms(d.client, ws, [room(docId)]);
          return {
            pulled,
            version: (await d.client.inspectDocCausal(ws, room(docId))).version,
            deleted: (await meta.readDoc(docId))?.deleted === true,
          };
        },
      },
    });
  };

  /** The window's loop: rounds until nothing waits, woken when the remote replicates. */
  const replayUntilDone = (
    d: Device,
    replica: Awaited<ReturnType<typeof legacyReplica>>,
    rounds: LegacyBacklogReplay[] = [],
    bucket?: () => string | undefined,
    attempts?: { count: number }
  ) => {
    const controller = new AbortController();
    cleanups.push(async () => controller.abort());
    return replayLegacyBacklogUntilDone({
      round: (scope) => {
        if (attempts) attempts.count += 1;
        return replay(d, replica, { ...(scope ? { scope } : {}), ...(bucket ? { bucket } : {}) });
      },
      waitForRemote: async (timeoutMs) => {
        const deadline = Date.now() + timeoutMs;
        while (!(await nativeRemoteReady(d.client, ws)) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 20));
        return nativeRemoteReady(d.client, ws);
      },
      signal: controller.signal,
      onRound: (each) => rounds.push(each),
      firstDelayMs: 50,
      maxDelayMs: 500,
    });
  };

  it.each([
    ['b', 'a'],
    ['a', 'b'],
  ] as const)(
    'an offline turn lands after the history the remote already holds (history by %s, replay on %s)',
    async (writerName, replayerName) => {
      const baseUrl = await streamsServer();
      const writer = await device(writerName, baseUrl);
      const replayer = await device(replayerName, baseUrl);
      const ww = await writer.attach();
      cleanups.push(async () => ww.close());
      const docId = 'session-history';
      await serverSession(writer, docId, [turn('t1'), turn('t2')]);
      const replica = await legacyReplica({ d: writer, docId });
      await replica.offline(async (repo) => {
        const { doc } = await repo.openPersistedDoc(docId);
        createHistoryWriter(doc).append(turn('t3'));
        await repo.persistDocNow(docId, doc);
      });

      replayer.network.online = false;
      const wr = await replayer.attach();
      cleanups.push(async () => wr.close());
      const rounds: LegacyBacklogReplay[] = [];
      const done = replayUntilDone(replayer, replica, rounds);
      await vi.waitFor(() => expect(rounds[0]?.deferred).toEqual([`session:${docId}`]));
      expect(
        (await createNativeRemoteHistoryPort(replayer.client, ws, docId).readPath(['history'])) ??
          []
      ).toEqual([]);

      replayer.network.online = true;
      replayer.retries.shift()!.retry();
      expect((await done)?.deferred).toEqual([]);
      await uploaded(replayer);
      expect((await historyOn(writer, docId)).map((each) => each.id)).toEqual(['t1', 't2', 't3']);
    },
    90_000
  );

  it('a window that opens before its content bucket is known replays once it is, never as unsynced', async () => {
    const baseUrl = await streamsServer();
    const writer = await device('b', baseUrl);
    const replayer = await device('a', baseUrl);
    const ww = await writer.attach();
    cleanups.push(async () => ww.close());
    const docId = 'session-bucket-later';
    await serverSession(writer, docId, [turn('t1'), turn('t2')]);
    const replica = await legacyReplica({ d: writer, docId });
    await replica.offline(async (repo) => {
      const { doc } = await repo.openPersistedDoc(docId);
      createHistoryWriter(doc).append(turn('t3'));
      await repo.persistDocNow(docId, doc);
    });

    let known: string | undefined;
    const wr = await replayer.attach();
    cleanups.push(async () => wr.close());
    const rounds: LegacyBacklogReplay[] = [];
    const attempts = { count: 0 };
    const done = replayUntilDone(replayer, replica, rounds, () => known, attempts);
    await vi.waitFor(() => expect(attempts.count).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
    expect(rounds).toEqual([]);
    await uploaded(replayer);
    expect((await historyOn(writer, docId)).map((each) => each.id)).toEqual(['t1', 't2']);

    known = bucketId;
    expect((await done)?.deferred).toEqual([]);
    await uploaded(replayer);
    expect((await historyOn(writer, docId)).map((each) => each.id)).toEqual(['t1', 't2', 't3']);
  }, 90_000);

  it('a Session with history on the remote but no confirmed record in the replica is never replayed twice', async () => {
    const baseUrl = await streamsServer();
    const writer = await device('b', baseUrl);
    const replayer = await device('a', baseUrl);
    const ww = await writer.attach();
    cleanups.push(async () => ww.close());
    const docId = 'session-unrecorded';
    await serverSession(writer, docId, [turn('t1'), turn('t2')]);
    const replica = await legacyReplica({ d: writer, docId });
    replica.cursors.delete(docId);
    await replica.offline(async (repo) => {
      const { doc } = await repo.openPersistedDoc(docId);
      createHistoryWriter(doc).append(turn('t3'));
      await repo.persistDocNow(docId, doc);
    });
    replayer.network.online = false;
    const wr = await replayer.attach();
    cleanups.push(async () => wr.close());
    const rounds: LegacyBacklogReplay[] = [];
    const done = replayUntilDone(replayer, replica, rounds);
    await vi.waitFor(() => expect(rounds[0]?.deferred).toEqual([`session:${docId}`]));
    replayer.network.online = true;
    replayer.retries.shift()!.retry();
    expect((await done)?.deferred).toEqual([]);
    await uploaded(replayer);
    expect((await historyOn(writer, docId)).map((each) => each.id)).toEqual(['t1', 't2', 't3']);
  }, 90_000);

  it("adds a desktop's permission answer to a turn without undoing what the machine wrote since", async () => {
    const baseUrl = await streamsServer();
    const machine = await device('a', baseUrl);
    const desktop = await device('b', baseUrl);
    const wm = await machine.attach();
    cleanups.push(async () => wm.close());
    const docId = 'session-permission';
    const asking = turn('a-1', [
      { type: 'text', text: 'working' },
      {
        type: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Run',
        status: 'pending',
        permissionRequest: { requestId: 'p-1', options: [] },
      },
    ]);
    await serverSession(machine, docId, [{ ...asking, role: 'assistant' } as SessionHistory]);
    const replica = await legacyReplica({ d: machine, docId });
    await replica.offline(async (repo) => {
      const { doc } = await repo.openPersistedDoc(docId);
      createHistoryWriter(doc).respondPermission(
        'p-1',
        { outcome: 'selected', optionId: 'allow' } as never,
        { turnId: 'a-1' }
      );
      await repo.persistDocNow(docId, doc);
    });
    const port = createNativeRemoteHistoryPort(machine.client, ws, docId);
    const items = await port.readPathAt(['history', 0, 'items']);
    await port.applyPatch(
      [
        {
          op: 'arr_splice',
          path: ['history', 0, 'items'],
          at: (items.value as unknown[]).length,
          del: 0,
          items: [{ type: 'text', text: 'later output' }],
        },
      ],
      { mode: 'rebase', base_room_tx_id: items.roomTxId }
    );
    await uploaded(machine);

    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    expect((await replay(desktop, replica)).deferred).toEqual([]);
    await uploaded(desktop);
    const [answered] = await historyOn(machine, docId);
    const answeredItems = (answered?.items ?? []) as Record<string, unknown>[];
    expect(answeredItems.map((item) => item.text ?? item.type)).toEqual([
      'working',
      'tool_call',
      'later output',
    ]);
    expect(answeredItems[1]?.permissionRequest).toMatchObject({
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
  }, 90_000);

  it('retries an item the host refused while starting or stopping, bare or inside a metadata refusal', () => {
    for (const code of ['ENGINE_STARTING', 'ENGINE_STOPPING'] as const) {
      const holder = new EngineNotServingError(code, 4242, 1_200, 30_000, 'open_storage', false);
      expect(isPermanentReplayRefusal(holder)).toBe(false);
      expect(isPermanentReplayRefusal(new ExternalMetadataNotCommittedError(String(holder)))).toBe(
        false
      );
    }
    expect(
      isPermanentReplayRefusal(new ExternalMetadataNotCommittedError('native_meta_scope_denied'))
    ).toBe(true);
  });

  it('a refused item stays refused while the rest is replayed, and a second run sends nothing', async () => {
    const baseUrl = await streamsServer();
    const desktop = await device('a', baseUrl);
    const other = await device('b', baseUrl);
    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    const replica = await legacyReplica();
    await replica.offline(async (repo) => {
      await repo.upsertDocMeta('session-ok', { title: 'kept' });
      const ok = await repo.openPersistedDoc('session-ok');
      createHistoryWriter(ok.doc).append(turn('ok-turn'));
      await repo.persistDocNow('session-ok', ok.doc);
      const bad = await repo.openPersistedDoc('session-bad');
      bad.doc
        .getMap('humanInputReceipts')
        .setContainer('u-1', new LoroMap())
        .set('userId', 'other');
      bad.doc.commit();
      await repo.persistDocNow('session-bad', bad.doc);
    });
    const first = await replay(desktop, replica);
    expect(first.refused.map((each) => each.key)).toEqual(['receipt:session-bad:u-1']);
    expect(first.deferred).toEqual([]);
    await uploaded(desktop);
    const wo = await other.attach();
    cleanups.push(async () => wo.close());
    await other.client.syncRooms(ws, [META_ROOM], NATIVE_CONTENT_REMOTE_ID);
    expect((await metaOf(other).readDoc('session-ok'))?.meta).toMatchObject({ title: 'kept' });
    expect((await historyOn(other, 'session-ok')).map((each) => each.id)).toEqual(['ok-turn']);

    const second = await replay(desktop, replica);
    expect(second).toEqual({ written: 0, refused: [], deferred: [], unrecognized: [] });
  }, 90_000);

  it('turned off and on again, the engine replays what the desktop wrote offline in between', async () => {
    const baseUrl = await streamsServer();
    const desktop = await device('a', baseUrl);
    const other = await device('b', baseUrl);
    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    const docId = 'session-cycle';
    const replica = await legacyReplica();
    const append = (id: string) =>
      replica.offline(async (repo) => {
        const { doc } = await repo.openPersistedDoc(docId);
        createHistoryWriter(doc).append(turn(id));
        await repo.persistDocNow(docId, doc);
      });
    await append('before');
    await replay(desktop, replica);
    await clearMigrationMarkers(desktop.client, ws);
    await append('between');
    await replay(desktop, replica);
    await uploaded(desktop);
    const wo = await other.attach();
    cleanups.push(async () => wo.close());
    expect((await historyOn(other, docId)).map((each) => each.id)).toEqual(['before', 'between']);
  }, 90_000);

  it('a replica written on the legacy path after a full replay is replayed again once its progress is reset', async () => {
    const baseUrl = await streamsServer();
    const desktop = await device('a', baseUrl);
    const other = await device('b', baseUrl);
    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    const docId = 'session-fallback';
    const replica = await legacyReplica();
    const append = (id: string) =>
      replica.offline(async (repo) => {
        const { doc } = await repo.openPersistedDoc(docId);
        createHistoryWriter(doc).append(turn(id));
        await repo.persistDocNow(docId, doc);
      });
    await append('before');
    expect((await replay(desktop, replica)).deferred).toEqual([]);
    await append('during-fallback');
    expect((await replay(desktop, replica)).written).toBe(0);
    await resetLegacyBacklogProgress(desktop.client, ws, source);
    expect((await replay(desktop, replica)).deferred).toEqual([]);
    await uploaded(desktop);
    const wo = await other.attach();
    cleanups.push(async () => wo.close());
    expect((await historyOn(other, docId)).map((each) => each.id)).toEqual([
      'before',
      'during-fallback',
    ]);
  }, 90_000);

  it('once a replica is replayed in full, a later start reads none of its documents', async () => {
    const baseUrl = await streamsServer();
    const desktop = await device('a', baseUrl);
    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    const replica = await legacyReplica();
    await replica.offline(async (repo) => {
      for (const docId of ['session-one', 'session-two']) {
        const { doc } = await repo.openPersistedDoc(docId);
        createHistoryWriter(doc).append(turn(`${docId}-turn`));
        await repo.persistDocNow(docId, doc);
      }
    });
    const first: string[] = [];
    expect((await replay(desktop, replica, { loaded: first })).deferred).toEqual([]);
    expect(first.sort()).toEqual(['session-one', 'session-two']);
    const later: string[] = [];
    expect(await replay(desktop, replica, { loaded: later })).toEqual({
      written: 0,
      refused: [],
      deferred: [],
      unrecognized: [],
    });
    expect(later).toEqual([]);
  }, 90_000);

  it('a retry round reads only the documents the previous round deferred', async () => {
    const baseUrl = await streamsServer();
    const desktop = await device('a', baseUrl);
    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    const replica = await legacyReplica();
    await replica.offline(async (repo) => {
      for (const docId of ['session-ready', 'session-flaky']) {
        const { doc } = await repo.openPersistedDoc(docId);
        createHistoryWriter(doc).append(turn(`${docId}-turn`));
        await repo.persistDocNow(docId, doc);
      }
    });
    const options: Parameters<typeof replay>[2] = { failOnce: 'session-flaky' };
    const first = await replay(desktop, replica, options);
    expect(first.deferred).toEqual(['turn:session-flaky:session-flaky-turn']);
    const loaded: string[] = [];
    const retry = await replay(desktop, replica, {
      scope: deferredScope(first.deferred),
      loaded,
    });
    expect(loaded).toEqual(['session-flaky']);
    expect(retry.deferred).toEqual([]);
    expect(retry.written).toBe(1);
  }, 90_000);

  it('a confirmed Session the remote no longer holds is refused as deleted, not deferred forever', async () => {
    const baseUrl = await streamsServer();
    const writer = await device('b', baseUrl);
    const desktop = await device('a', baseUrl);
    const ww = await writer.attach();
    cleanups.push(async () => ww.close());
    const docId = 'session-gone';
    await serverSession(writer, docId, [turn('t1')]);
    const replica = await legacyReplica({ d: writer, docId });
    await replica.offline(async (repo) => {
      const { doc } = await repo.openPersistedDoc(docId);
      createHistoryWriter(doc).append(turn('t2'));
      await repo.persistDocNow(docId, doc);
    });
    const stream = createLoroStreamUrl({
      bucketId,
      streamId: getLoroStreamIdForDocId(ws as WorkspaceId, docId),
      baseUrl,
    });
    expect((await fetch(stream, { method: 'DELETE' })).ok).toBe(true);
    const wd = await desktop.attach();
    cleanups.push(async () => wd.close());
    const result = await replay(desktop, replica);
    expect(result.refused).toEqual([{ key: `session:${docId}`, reason: 'session_deleted' }]);
    expect(result.deferred).toEqual([]);
    expect((await replay(desktop, replica)).refused).toEqual([]);
  }, 90_000);

  it('routes encrypted Today pages via route_tail onto <ws>:td:<user>:<date> and syncs across devices', async () => {
    const baseUrl = await streamsServer();
    const writer = await device('a', baseUrl);
    const reader = await device('b', baseUrl);
    const ww = await writer.attach();
    const wr = await reader.attach();
    cleanups.push(
      async () => ww.close(),
      async () => wr.close()
    );
    const todayDocId = 'today-user_1-2026-12-05';
    const doc = new LoroDoc();
    doc.getMap('meta').set('title', 'encrypted-today');
    doc.commit();
    await commitDocUpdates(writer.client, ws, todayDocId, [doc.export({ mode: 'snapshot' })]);
    await uploaded(writer);
    const expectedStream = createLoroStreamUrl({
      bucketId,
      streamId: getLoroStreamIdForDocId(ws as WorkspaceId, todayDocId),
      baseUrl,
    });
    expect(expectedStream).toContain(encodeURIComponent(`${ws}:td:user_1:2026-12-05`));
    expect((await fetch(expectedStream, { method: 'HEAD' })).ok).toBe(true);
    let loaded: Uint8Array | undefined;
    const obs = await observeNativeDoc(reader.client, ws, todayDocId, (event) => {
      if (event.kind === 'snapshot') loaded = event.file;
    });
    cleanups.push(() => obs.release());
    await obs.ready;
    expect(loaded?.byteLength).toBeGreaterThan(0);
    expect(LoroDoc.fromSnapshot(loaded!).getMap('meta').get('title')).toBe('encrypted-today');
  }, 90_000);

  it('ignores post-wipe setHalted(true), clears halt state without resurrecting dropped namespace via stale observers, and re-pairs cleanly', async () => {
    const baseUrl = await streamsServer();
    const d = await device('a', baseUrl);
    const reader = await device('b', baseUrl);
    const marker = nativePendingWipeMarker(d.dataDir, ws);
    const wd = await d.attach(marker);
    const wr = await reader.attach();
    cleanups.push(async () => wr.close());

    await createDocRoom(d.client, ws, 'session-before-wipe');
    await write(d.client, 'before-halted-wipe', 'session-before-wipe');
    expect(existsSync(namespaceFile(d.dataDir))).toBe(true);

    const obs = observeFlock(d.client, ws, META_ROOM, [], () => {});
    cleanups.push(() => obs.release());
    await obs.ready;

    await wd.setHalted(true);
    expect(isNativeNamespaceReceiveHalted(d.client, ws)).toBe(true);

    await wd.wipe();
    expect(isNativeNamespaceReceiveHalted(d.client, ws)).toBe(false);
    expect(existsSync(namespaceFile(d.dataDir))).toBe(false);

    await wd.setHalted(true);
    expect(isNativeNamespaceReceiveHalted(d.client, ws)).toBe(false);
    expect(existsSync(namespaceFile(d.dataDir))).toBe(false);
    await obs.release();

    const wd2 = await d.attach(nativePendingWipeMarker(d.dataDir, ws));
    cleanups.push(async () => wd2.close());
    expect(isNativeNamespaceReceiveHalted(d.client, ws)).toBe(false);
    expect(isNativeNamespaceCloudSynced(d.client, ws)).toBe(true);
    await createDocRoom(d.client, ws, 'session-repaired');
    await write(d.client, 'after-repair', 'session-repaired');
    await uploaded(d);

    await createDocRoom(reader.client, ws, 'session-repaired');
    expect(
      await pullNativeRooms(reader.client, ws, [{ kind: 'loro_doc', id: 'session-repaired' }])
    ).toBe(true);
    const exported = await reader.client.exportLoroRaw(ws, {
      kind: 'loro_doc',
      id: 'session-repaired',
    });
    expect(LoroDoc.fromSnapshot(exported.bytes).toJSON()).toEqual({
      session: { note: 'after-repair' },
    });
  }, 90_000);

  it('fails closed on transient nativeSupportsRoost IPC errors without stripping encrypted roost_stream route or checkpoints', async () => {
    const baseUrl = await streamsServer();
    const writer = await device('a', baseUrl);
    const reader = await device('b', baseUrl);
    const keyA = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const keyB = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const pkcs8A = new Uint8Array(keyA.privateKey.export({ format: 'der', type: 'pkcs8' }));
    const pkcs8B = new Uint8Array(keyB.privateKey.export({ format: 'der', type: 'pkcs8' }));
    const pubA = new Uint8Array(keyA.publicKey.export({ format: 'der', type: 'spki' })).subarray(
      -97
    );
    const pubB = new Uint8Array(keyB.publicKey.export({ format: 'der', type: 'spki' })).subarray(
      -97
    );
    const deviceIdA = new Uint8Array(32).fill(0xa1);
    const deviceIdB = new Uint8Array(32).fill(0xb2);
    const admittedV1 = [
      { deviceId: deviceIdA, publicKey: pubA },
      { deviceId: deviceIdB, publicKey: pubB },
    ];
    const attachV1 = (
      d: Awaited<ReturnType<typeof device>>,
      deviceId: Uint8Array,
      pkcs8: Uint8Array
    ) =>
      attachNativeEncryptedWorkspace({
        client: d.client,
        workspaceId: ws,
        genesisHash,
        writer: d.writer,
        contentToken: async () => ({
          token: 'v1-roost-token',
          bucketId,
          gatewayBaseUrl: baseUrl,
          expiresIn: 480,
        }),
        syncKeyring: async () => {
          await d.client.keyringConfigure(ws, genesis, { contentVersion: 1 });
          await d.client.keyringAdmitDevices(ws, admittedV1);
          await d.client.keyringInstallEpoch(ws, 0, epochKey);
          await d.client.keyringSetDeviceSigner(ws, d.writer, deviceId, pkcs8);
          await d.client.keyringSetSealEpoch(ws, 0);
          return { mayWrite: true };
        },
        pendingWipe: memoryWipe(),
        identities: nativeLocalIdentities(d.dataDir, ws),
        scheduleRetry: (retry, delayMs) => {
          const entry = { retry, delayMs };
          d.retries.push(entry);
          return () => void d.retries.splice(d.retries.indexOf(entry) >>> 0, 1);
        },
        webSocket: false,
      });
    const ww = await attachV1(writer, deviceIdA, pkcs8A);
    const wr = await attachV1(reader, deviceIdB, pkcs8B);
    cleanups.push(
      async () => ww.close(),
      async () => wr.close()
    );

    const clientA = writer.client as NativeRoostRepoClient;
    const clientB = reader.client as NativeRoostRepoClient;
    expect(await nativeSupportsRoost(clientA)).toBe(true);

    const roostRoom = { kind: 'roost_stream' as const, id: `${ws}:sh:sess-enc-roost-1` };
    const roostSeed = new Uint8Array(32).fill(0x52);
    await clientA.createRoom(ws, roostRoom, 'encrypted');
    const first = await clientA.roostWriteBatch(
      ws,
      roostRoom,
      roostSeed,
      [{ kind: 'create', contentJson: JSON.stringify({ msg: 'enc-before-ipc-drop' }) }],
      nativeWriteOptions(clientA, ws)
    );
    await clientA.syncRooms(ws, [roostRoom], NATIVE_CONTENT_REMOTE_ID);
    await uploaded(writer);

    await clientB.createRoom(ws, roostRoom, 'encrypted');
    await clientB.syncRooms(ws, [roostRoom], NATIVE_CONTENT_REMOTE_ID, { pullOnly: true });
    const readBefore = await clientB.roostRead(ws, roostRoom, {
      kind: 'turns',
      turn_ids: [first.updates[0]!.turnIdHex],
    });
    expect(JSON.stringify(readBefore.value)).toContain('enc-before-ipc-drop');

    hostBlocked = true;
    process.kill(await hostPid(writer.dataDir), 'SIGKILL');
    await expect
      .poll(() => writer.client.connectionState, { timeout: 30_000 })
      .not.toBe('connected');

    await expect(nativeSupportsRoost(clientA)).rejects.toThrow();
    await expect(ww.refresh()).rejects.toThrow();

    hostBlocked = false;
    await expect.poll(() => writer.client.connectionState, { timeout: 60_000 }).toBe('connected');
    await expect
      .poll(() => nativeSupportsRoost(clientA).catch(() => false), { timeout: 30_000 })
      .toBe(true);
    for (const pending of writer.retries.splice(0)) pending.retry();
    await expect.poll(() => nativeRemoteReady(clientA, ws), { timeout: 30_000 }).toBe(true);

    const second = await clientA.roostWriteBatch(
      ws,
      roostRoom,
      roostSeed,
      [{ kind: 'create', contentJson: JSON.stringify({ msg: 'enc-after-ipc-recovery' }) }],
      nativeWriteOptions(clientA, ws)
    );
    await clientA.syncRooms(ws, [roostRoom], NATIVE_CONTENT_REMOTE_ID);
    await uploaded(writer);

    await clientB.syncRooms(ws, [roostRoom], NATIVE_CONTENT_REMOTE_ID, { pullOnly: true });
    const readAfter = await clientB.roostRead(ws, roostRoom, {
      kind: 'turns',
      turn_ids: [second.updates[0]!.turnIdHex],
    });
    expect(JSON.stringify(readAfter.value)).toContain('enc-after-ipc-recovery');
  }, 90_000);

  it('clears token slot if close() races an in-flight serveTokens registration', async () => {
    const gateway = await streamsServer();
    const d = await device('a', gateway);
    const raceWs = 'ws-e2ee-token-slot-race';

    let authReqCount = 0;
    let firstSyncKeyring = true;
    const origRegister = d.client.registerAuthProvider.bind(d.client);
    let enteredRegister!: () => void;
    const registerEntered = new Promise<void>((resolve) => {
      enteredRegister = resolve;
    });
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => {
      releaseRegister = resolve;
    });
    let gateArmed = false;
    (
      d.client as unknown as {
        registerAuthProvider: typeof d.client.registerAuthProvider;
      }
    ).registerAuthProvider = async (...args) => {
      if (gateArmed) {
        gateArmed = false;
        enteredRegister();
        await registerGate;
      }
      return origRegister(...args);
    };

    const handle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: raceWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => {
        authReqCount += 1;
        return {
          token: 'leaked-closed-account-token',
          expiresIn: 300,
          gatewayBaseUrl: gateway,
          bucketId,
        };
      },
      syncKeyring: async () => {
        if (firstSyncKeyring) {
          firstSyncKeyring = false;
          throw new Error('account_not_open_yet');
        }
        await d.client.keyringConfigure(raceWs, genesis);
        await d.client.keyringAdmit(raceWs, admitted);
        await d.client.keyringInstallEpoch(raceWs, 0, epochKey);
        await d.client.keyringSetSigner(raceWs, 'member:alice', seeds.a);
        await d.client.keyringSetSealEpoch(raceWs, 0);
        return { mayWrite: true };
      },
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, raceWs),
      scheduleRetry: () => () => {},
      webSocket: false,
    });

    gateArmed = true;
    const refreshing = handle.refresh();
    await registerEntered;
    handle.close();
    releaseRegister();
    await refreshing;

    let sawAuthHeader: string | undefined;
    const authServer = createServer((req, res) => {
      sawAuthHeader = req.headers.authorization;
      res.writeHead(401);
      res.end();
    });
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => authServer.close(() => resolve()).closeAllConnections())
    );
    const authBase = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;
    await d.client.configureRemote(raceWs, {
      remote_id: NATIVE_CONTENT_REMOTE_ID,
      base_url: authBase,
      bucket: bucketId,
      encrypted: false,
      routes: createLodyWorkspaceRoutes(raceWs),
    });
    const probeRoom = { kind: 'loro_doc' as const, id: 'session-probe' };
    await d.client.createRoom(raceWs, probeRoom, 'plaintext');
    await d.client
      .syncRooms(raceWs, [probeRoom], NATIVE_CONTENT_REMOTE_ID, { pullOnly: true })
      .catch(() => undefined);

    expect(authReqCount).toBe(0);
    expect(sawAuthHeader).not.toBe('Bearer leaked-closed-account-token');
  }, 30_000);

  it('retries serveTokens registration cleanly when an initial registerAuthProvider call fails', async () => {
    const gateway = await streamsServer();
    const d = await device('a', gateway);
    const retryWs = 'ws-e2ee-token-slot-retry';
    const origRegister = d.client.registerAuthProvider.bind(d.client);
    let registerAttempts = 0;
    (
      d.client as unknown as {
        registerAuthProvider: typeof d.client.registerAuthProvider;
      }
    ).registerAuthProvider = async (...args) => {
      registerAttempts += 1;
      if (registerAttempts === 1) {
        throw new Error('transient_register_auth_failure');
      }
      return origRegister(...args);
    };

    const syncKeyring = async () => {
      await d.client.keyringConfigure(retryWs, genesis);
      await d.client.keyringAdmit(retryWs, admitted);
      await d.client.keyringInstallEpoch(retryWs, 0, epochKey);
      await d.client.keyringSetSigner(retryWs, 'member:alice', seeds.a);
      await d.client.keyringSetSealEpoch(retryWs, 0);
      return { mayWrite: true };
    };
    const handle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: retryWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => ({
        token: 'recovered-e2ee-token',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring,
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, retryWs),
      scheduleRetry: () => () => {},
      webSocket: false,
    });
    cleanups.push(async () => handle.close());

    expect(await nativeRemoteReady(d.client, retryWs)).toBe(false);
    await handle.refresh();
    expect(registerAttempts).toBe(2);
    expect(await nativeRemoteReady(d.client, retryWs)).toBe(true);
  }, 30_000);

  it('does not retry registerAuthProvider when a coalesced encrypted attachment closes before the first registration rejects', async () => {
    const gateway = await streamsServer();
    const d = await device('a', gateway);
    const coalesceWs = 'ws-e2ee-coalesce-abort';
    let registerCalls = 0;
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });
    let rejectFirst!: (error: Error) => void;
    const firstGate = new Promise<never>((_resolve, reject) => {
      rejectFirst = reject;
    });
    (
      d.client as unknown as {
        registerAuthProvider: typeof d.client.registerAuthProvider;
      }
    ).registerAuthProvider = async () => {
      registerCalls += 1;
      if (registerCalls === 1) {
        enteredFirst();
        return firstGate;
      }
      throw new Error('unexpected_second_register_call');
    };

    const syncKeyring = async () => {
      await d.client.keyringConfigure(coalesceWs, genesis);
      await d.client.keyringAdmit(coalesceWs, admitted);
      await d.client.keyringInstallEpoch(coalesceWs, 0, epochKey);
      await d.client.keyringSetSigner(coalesceWs, 'member:alice', seeds.a);
      await d.client.keyringSetSealEpoch(coalesceWs, 0);
      return { mayWrite: true };
    };
    const attachOne = (tok: string) =>
      attachNativeEncryptedWorkspace({
        client: d.client,
        workspaceId: coalesceWs,
        genesisHash,
        writer: 'member:alice',
        contentToken: async () => ({
          token: tok,
          expiresIn: 300,
          gatewayBaseUrl: gateway,
          bucketId,
        }),
        syncKeyring,
        pendingWipe: memoryWipe(),
        identities: nativeLocalIdentities(d.dataDir, coalesceWs),
        scheduleRetry: () => () => {},
        webSocket: false,
      });

    const attachA = attachOne('tok-a');
    await firstEntered;
    let firstSyncB = true;
    const handleB = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: coalesceWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => ({
        token: 'tok-b',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring: async () => {
        if (firstSyncB) {
          firstSyncB = false;
          throw new Error('defer_initial_b');
        }
        return syncKeyring();
      },
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, coalesceWs),
      scheduleRetry: () => () => {},
      webSocket: false,
    });
    const origSetLiveTransport = d.client.setLiveTransport.bind(d.client);
    let bPastLiveTransport!: () => void;
    const bReachedServe = new Promise<void>((resolve) => {
      bPastLiveTransport = resolve;
    });
    let signalB = false;
    (
      d.client as unknown as {
        setLiveTransport: typeof d.client.setLiveTransport;
      }
    ).setLiveTransport = async (...args) => {
      const res = await origSetLiveTransport(...args);
      if (signalB) {
        signalB = false;
        bPastLiveTransport();
      }
      return res;
    };
    signalB = true;
    const refreshB = handleB.refresh();
    await bReachedServe;
    await Promise.resolve();
    await Promise.resolve();
    handleB.close();
    rejectFirst(new Error('transport_disconnected_during_register'));
    const handleA = await attachA;
    handleA.close();
    await refreshB;

    expect(registerCalls).toBe(1);
  }, 30_000);

  it('offline: true installs local keyring and writer binding with zero contentToken calls or remote configuration', async () => {
    const gateway = await streamsServer();
    const d = await device('a', gateway);
    const offlineWs = 'ws-e2ee-offline-zero-net';
    let tokenCalls = 0;
    let scheduledRetries = 0;

    const handle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: offlineWs,
      genesisHash,
      writer: 'member:alice',
      offline: true,
      contentToken: async () => {
        tokenCalls += 1;
        return {
          token: 'must-never-be-called-offline',
          expiresIn: 300,
          gatewayBaseUrl: gateway,
          bucketId,
        };
      },
      syncKeyring: async () => {
        await d.client.keyringConfigure(offlineWs, genesis);
        await d.client.keyringAdmit(offlineWs, admitted);
        await d.client.keyringInstallEpoch(offlineWs, 0, epochKey);
        await d.client.keyringSetSigner(offlineWs, 'member:alice', seeds.a);
        await d.client.keyringSetSealEpoch(offlineWs, 0);
        return { mayWrite: true };
      },
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, offlineWs),
      scheduleRetry: () => {
        scheduledRetries += 1;
        return () => {};
      },
      webSocket: false,
    });
    cleanups.push(async () => handle.close());

    expect(tokenCalls).toBe(0);
    expect(scheduledRetries).toBe(0);
    expect(isNativeNamespaceCloudSynced(d.client, offlineWs)).toBe(true);
    expect(await nativeRemoteReady(d.client, offlineWs)).toBe(false);

    const localRoom = { kind: 'roost_stream' as const, id: `${offlineWs}:sh:offline-local` };
    const rc = d.client as NativeRoostRepoClient;
    await rc.createRoom(offlineWs, localRoom, nativeRoomEncryption(d.client, offlineWs));
    const created = await rc.roostWriteBatch(
      offlineWs,
      localRoom,
      new Uint8Array(32).fill(0x55),
      [{ kind: 'create', contentJson: JSON.stringify({ msg: 'offline-encrypted-write' }) }],
      nativeWriteOptions(d.client, offlineWs)
    );
    expect(created.updates.length).toBe(1);
    expect(tokenCalls).toBe(0);
  }, 30_000);

  it('enqueueColdPull does not cache E2EE-blocked rooms in coldSynced and refresh clears coldSynced for re-pull', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    cleanups.push(async () => wa.close());

    const blockedRoom = { kind: 'loro_doc' as const, id: 'session-cold-blocked' };
    const refreshedRoom = { kind: 'loro_doc' as const, id: 'session-cold-refreshed' };
    await createDocRoom(a.client, ws, blockedRoom.id);
    await createDocRoom(a.client, ws, refreshedRoom.id);
    await write(a.client, 'sealed-before-admit', blockedRoom.id);
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);

    b.ledger.admitted = [publicKey(seeds.b)];
    const wb = await b.attach();
    cleanups.push(async () => wb.close());
    await createDocRoom(b.client, ws, blockedRoom.id);
    await createDocRoom(b.client, ws, refreshedRoom.id);

    await syncNativeColdRooms(b.client, ws, [blockedRoom], { once: true });
    expect(JSON.stringify((await b.client.readDoc(ws, blockedRoom)).value)).not.toContain(
      'sealed-before-admit'
    );

    await b.client.keyringAdmit(ws, admitted);
    await syncNativeColdRooms(b.client, ws, [blockedRoom], { once: true });
    expect(JSON.stringify((await b.client.readDoc(ws, blockedRoom)).value)).toContain(
      'sealed-before-admit'
    );

    await syncNativeColdRooms(b.client, ws, [refreshedRoom], { once: true });
    await write(a.client, 'written-after-first-cold-pull', refreshedRoom.id);
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);

    await syncNativeColdRooms(b.client, ws, [refreshedRoom], { once: true });
    expect(JSON.stringify((await b.client.readDoc(ws, refreshedRoom)).value)).not.toContain(
      'written-after-first-cold-pull'
    );

    b.ledger.admitted = admitted;
    await wb.refresh();
    await syncNativeColdRooms(b.client, ws, [refreshedRoom], { once: true });
    expect(JSON.stringify((await b.client.readDoc(ws, refreshedRoom)).value)).toContain(
      'written-after-first-cold-pull'
    );
  }, 60_000);

  it('removeNativeLocalIdentity detached (!handle) ignores RepoRpcError protection_blocked and propagates other failures', async () => {
    const baseUrl = await streamsServer();
    const daemon = await device('a', baseUrl, { kind: 'machine' });
    const main = await device('b', baseUrl, { kind: 'personal', dataDir: daemon.dataDir });
    const wd = await daemon.attach(nativePendingWipeMarker(daemon.dataDir, ws));
    cleanups.push(async () => wd.close());
    const docId = 'session-detached-retire';
    await createDocRoom(daemon.client, ws, docId);
    await write(daemon.client, 'daemon-live', docId);

    const identities = nativeLocalIdentities(daemon.dataDir, ws);
    await identities.record(main.writer);

    await removeNativeLocalIdentity({
      workspaceId: ws,
      reason: 'device_revoked',
      dataDir: main.dataDir,
      writer: main.writer,
      stillCurrent: async (writers) => writers.includes(daemon.writer),
      connect: async () => ({ client: main.client }),
    });
    expect(existsSync(namespaceFile(daemon.dataDir))).toBe(true);
    expect(await identities.list()).toEqual([daemon.writer]);

    await identities.record(main.writer);
    const protectionBlockedClient = Object.assign(Object.create(main.client), {
      keyringHoldSealing: async () => {
        throw new RepoRpcError('protection_blocked', 'owned_by_other_connection');
      },
      keyringRemoveSigner: async () => {
        throw new RepoRpcError('protection_blocked', 'owned_by_other_connection');
      },
    }) as RepoClient;

    await removeNativeLocalIdentity({
      workspaceId: ws,
      reason: 'device_revoked',
      dataDir: main.dataDir,
      writer: main.writer,
      stillCurrent: async (writers) => writers.includes(daemon.writer),
      connect: async () => ({ client: protectionBlockedClient }),
    });
    expect(existsSync(namespaceFile(daemon.dataDir))).toBe(true);
    expect(await identities.list()).toEqual([daemon.writer]);

    await identities.record(main.writer);
    const storageErrorClient = Object.assign(Object.create(main.client), {
      keyringHoldSealing: async () => {
        throw new RepoRpcError('protection_blocked', 'owned_by_other_connection');
      },
      keyringRemoveSigner: async () => {
        throw new RepoRpcError('storage', 'simulated_storage_failure');
      },
    }) as RepoClient;

    await expect(
      removeNativeLocalIdentity({
        workspaceId: ws,
        reason: 'device_revoked',
        dataDir: main.dataDir,
        writer: main.writer,
        stillCurrent: async (writers) => writers.includes(daemon.writer),
        connect: async () => ({ client: storageErrorClient }),
      })
    ).rejects.toThrow(/simulated_storage_failure/);

    await identities.record(main.writer);
    const closedClient = await connectEngine(daemon.dataDir, { queueWhileReconnecting: false });
    await closedClient.close();
    await expect(
      removeNativeLocalIdentity({
        workspaceId: ws,
        reason: 'device_revoked',
        dataDir: main.dataDir,
        writer: main.writer,
        stillCurrent: async (writers) => writers.includes(daemon.writer),
        connect: async () => ({ client: closedClient }),
      })
    ).rejects.toThrow();
  }, 60_000);

  it('attachNativeEncryptedWorkspace honors AbortSignal before and during install without subscribing remote status, and fences offline owner', async () => {
    const gateway = await streamsServer();
    const d = await device('a', gateway);

    let subscribeCalls = 0;
    const origSubscribe = d.client.subscribeRemoteStatus.bind(d.client);
    (
      d.client as unknown as {
        subscribeRemoteStatus: typeof d.client.subscribeRemoteStatus;
      }
    ).subscribeRemoteStatus = (...args) => {
      subscribeCalls += 1;
      return origSubscribe(...args);
    };

    const preAborted = new AbortController();
    preAborted.abort();
    const preWs = 'ws-e2ee-pre-aborted';
    let wipeReads = 0;
    const preHandle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: preWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => ({
        token: 'unused',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring: async () => ({ mayWrite: true }),
      pendingWipe: {
        read: async () => {
          wipeReads += 1;
          return false;
        },
        write: async () => {},
        clear: async () => {},
      },
      identities: nativeLocalIdentities(d.dataDir, preWs),
      onOpenPending: () => {},
      signal: preAborted.signal,
    });
    expect(wipeReads).toBe(0);
    expect(subscribeCalls).toBe(0);
    expect(isNativeNamespaceCloudSynced(d.client, preWs)).toBe(false);
    await expect(preHandle.haltSealing()).resolves.toBeUndefined();
    await expect(preHandle.refresh()).resolves.toBeUndefined();
    preHandle.close();

    const midController = new AbortController();
    const midWs = 'ws-e2ee-abort-during-install';
    const midHandle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: midWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => ({
        token: 'tok-mid',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring: async () => {
        await d.client.keyringConfigure(midWs, genesis);
        await d.client.keyringAdmit(midWs, admitted);
        await d.client.keyringInstallEpoch(midWs, 0, epochKey);
        await d.client.keyringSetSigner(midWs, 'member:alice', seeds.a);
        await d.client.keyringSetSealEpoch(midWs, 0);
        midController.abort();
        return { mayWrite: true };
      },
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, midWs),
      onOpenPending: () => {},
      signal: midController.signal,
      webSocket: false,
    });
    expect(subscribeCalls).toBe(0);
    expect(nativeNamespaceRemote(d.client, midWs)).toBeUndefined();
    await expect(midHandle.haltSealing()).resolves.toBeUndefined();
    midHandle.close();

    const createAbortController = new AbortController();
    const createAbortWs = 'ws-e2ee-abort-after-create-room';
    let createAbortSyncCalls = 0;
    const origCreateRoom = d.client.createRoom.bind(d.client);
    (
      d.client as unknown as {
        createRoom: typeof d.client.createRoom;
      }
    ).createRoom = async (...args) => {
      const res = await origCreateRoom(...args);
      if (args[0] === createAbortWs) createAbortController.abort();
      return res;
    };
    const createAbortedHandle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: createAbortWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => ({
        token: 'unused',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring: async () => {
        createAbortSyncCalls += 1;
        return { mayWrite: true };
      },
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, createAbortWs),
      onOpenPending: () => {},
      signal: createAbortController.signal,
      webSocket: false,
    });
    expect(createAbortSyncCalls).toBe(0);
    expect(subscribeCalls).toBe(0);
    expect(nativeNamespaceRemote(d.client, createAbortWs)).toBeUndefined();
    await expect(createAbortedHandle.haltSealing()).resolves.toBeUndefined();
    createAbortedHandle.close();

    const ownerWs = 'ws-e2ee-offline-owner-fence';
    const syncOwnerKeyring = async () => {
      await d.client.keyringConfigure(ownerWs, genesis);
      await d.client.keyringAdmit(ownerWs, admitted);
      await d.client.keyringInstallEpoch(ownerWs, 0, epochKey);
      await d.client.keyringSetSigner(ownerWs, 'member:alice', seeds.a);
      await d.client.keyringSetSealEpoch(ownerWs, 0);
      return { mayWrite: true };
    };
    const offlineHandle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: ownerWs,
      genesisHash,
      writer: 'member:alice',
      offline: true,
      contentToken: async () => ({
        token: 'unused',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring: syncOwnerKeyring,
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, ownerWs),
      webSocket: false,
    });
    const onlineHandle = await attachNativeEncryptedWorkspace({
      client: d.client,
      workspaceId: ownerWs,
      genesisHash,
      writer: 'member:alice',
      contentToken: async () => ({
        token: 'tok-online',
        expiresIn: 300,
        gatewayBaseUrl: gateway,
        bucketId,
      }),
      syncKeyring: syncOwnerKeyring,
      pendingWipe: memoryWipe(),
      identities: nativeLocalIdentities(d.dataDir, ownerWs),
      webSocket: false,
    });
    cleanups.push(async () => onlineHandle.close());
    expect(nativeNamespaceRemote(d.client, ownerWs)).toBe(NATIVE_CONTENT_REMOTE_ID);
    offlineHandle.close();
    expect(nativeNamespaceRemote(d.client, ownerWs)).toBe(NATIVE_CONTENT_REMOTE_ID);
    onlineHandle.close();
    expect(nativeNamespaceRemote(d.client, ownerWs)).toBeUndefined();
  }, 60_000);

  it('readDocFresh returns authoritative SQLite metadata immediately after pullNativeRooms including tombstones and restores', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl);
    const b = await device('b', baseUrl);
    const wa = await a.attach();
    const wb = await b.attach();
    cleanups.push(async () => wa.close());
    cleanups.push(async () => wb.close());

    const metaA = createNativeWorkspaceMeta(
      a.client,
      ws,
      (reason) => new ExternalMetadataNotCommittedError(reason)
    );
    const metaB = createNativeWorkspaceMeta(
      b.client,
      ws,
      (reason) => new ExternalMetadataNotCommittedError(reason)
    );
    cleanups.push(() => metaA.close());
    cleanups.push(() => metaB.close());

    const docId = 'session-fresh-read-1';
    expect(await metaB.readDocFresh(docId)).toBeUndefined();

    await metaA.commit({
      kind: 'upsert-doc',
      docId,
      patch: { title: 'Fresh Alpha', historyBackend: 'roost' },
    });
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    expect(await pullNativeRooms(b.client, ws, [META_ROOM])).toBe(true);
    expect(await metaB.readDocFresh(docId)).toEqual({
      docId,
      deleted: false,
      meta: { title: 'Fresh Alpha', historyBackend: 'roost' },
    });

    await metaA.commit({ kind: 'delete-doc', docId });
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    expect(await pullNativeRooms(b.client, ws, [META_ROOM])).toBe(true);
    expect(await metaB.readDocFresh(docId)).toEqual({
      docId,
      deleted: true,
      meta: { title: 'Fresh Alpha', historyBackend: 'roost' },
    });

    await metaA.commit({ kind: 'restore-doc', docId });
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    expect(await pullNativeRooms(b.client, ws, [META_ROOM])).toBe(true);
    expect(await metaB.readDocFresh(docId)).toEqual({
      docId,
      deleted: false,
      meta: { title: 'Fresh Alpha', historyBackend: 'roost' },
    });

    await metaA.commit({ kind: 'purge-doc', docId });
    expect((await a.client.syncNamespace(ws, NATIVE_CONTENT_REMOTE_ID)).blockedRooms).toBe(0);
    expect(await pullNativeRooms(b.client, ws, [META_ROOM])).toBe(true);
    expect(await metaB.readDocFresh(docId)).toBeUndefined();
  }, 60_000);

  it('removeNativeLocalIdentity ignores real-host protection_blocked on abortedHandle and unconfigured handle when !wipe, while propagating non-protection_blocked errors', async () => {
    const baseUrl = await streamsServer();
    const a = await device('a', baseUrl, { kind: 'personal' });
    const unconfiguredWs = 'ws-e2ee-unconfigured-retire';
    const otherWriter = `machine:${Buffer.from(publicKey(seeds.b)).toString('hex')}`;
    const identities = nativeLocalIdentities(a.dataDir, unconfiguredWs);
    await identities.record(otherWriter);
    await identities.record(a.writer);

    const preAborted = new AbortController();
    preAborted.abort();
    const aborted = await attachNativeEncryptedWorkspace({
      client: a.client,
      workspaceId: unconfiguredWs,
      genesisHash,
      writer: a.writer,
      contentToken: async () => ({
        token: 'unused',
        bucketId,
        gatewayBaseUrl: baseUrl,
        expiresIn: 300,
      }),
      syncKeyring: async () => ({ mayWrite: true }),
      pendingWipe: memoryWipe(),
      identities,
      signal: preAborted.signal,
    });

    await removeNativeLocalIdentity({
      workspaceId: unconfiguredWs,
      reason: 'device_revoked',
      handle: aborted,
      dataDir: a.dataDir,
      writer: a.writer,
      stillCurrent: async (writers) => writers.includes(otherWriter),
      connect: async () => ({ client: a.client }),
    });
    expect(await identities.list()).toEqual([otherWriter]);

    await identities.record(a.writer);
    const failedAttachHandle = await attachNativeEncryptedWorkspace({
      client: a.client,
      workspaceId: unconfiguredWs,
      genesisHash,
      writer: a.writer,
      contentToken: async () => ({
        token: 'unused',
        bucketId,
        gatewayBaseUrl: baseUrl,
        expiresIn: 300,
      }),
      syncKeyring: async () => {
        throw new Error('account_locked');
      },
      pendingWipe: memoryWipe(),
      identities,
      onInstallFailure: () => {},
      scheduleRetry: () => () => {},
      webSocket: false,
    });

    await removeNativeLocalIdentity({
      workspaceId: unconfiguredWs,
      reason: 'device_revoked',
      handle: failedAttachHandle,
      dataDir: a.dataDir,
      writer: a.writer,
      stillCurrent: async (writers) => writers.includes(otherWriter),
      connect: async () => ({ client: a.client }),
    });
    expect(await identities.list()).toEqual([otherWriter]);

    await identities.record(a.writer);
    const closedClient = await connectEngine(a.dataDir, { queueWhileReconnecting: false });
    await closedClient.close();
    const abortedOnClosed = await attachNativeEncryptedWorkspace({
      client: closedClient,
      workspaceId: unconfiguredWs,
      genesisHash,
      writer: a.writer,
      contentToken: async () => ({
        token: 'unused',
        bucketId,
        gatewayBaseUrl: baseUrl,
        expiresIn: 300,
      }),
      syncKeyring: async () => ({ mayWrite: true }),
      pendingWipe: memoryWipe(),
      identities,
      signal: preAborted.signal,
    });
    await expect(
      removeNativeLocalIdentity({
        workspaceId: unconfiguredWs,
        reason: 'device_revoked',
        handle: abortedOnClosed,
        dataDir: a.dataDir,
        writer: a.writer,
        stillCurrent: async (writers) => writers.includes(otherWriter),
        connect: async () => ({ client: closedClient }),
      })
    ).rejects.toThrow();

    await identities.record(a.writer);
    const storageFailClient = Object.assign(Object.create(a.client), {
      keyringRemoveSigner: async () => {
        throw new RepoRpcError('storage', 'retire_storage_error');
      },
    }) as RepoClient;
    const handleWithStorageError = await attachNativeEncryptedWorkspace({
      client: storageFailClient,
      workspaceId: unconfiguredWs,
      genesisHash,
      writer: a.writer,
      contentToken: async () => ({
        token: 'unused',
        bucketId,
        gatewayBaseUrl: baseUrl,
        expiresIn: 300,
      }),
      syncKeyring: async () => {
        throw new Error('account_locked');
      },
      pendingWipe: memoryWipe(),
      identities,
      onInstallFailure: () => {},
      scheduleRetry: () => () => {},
      webSocket: false,
    });
    await expect(
      removeNativeLocalIdentity({
        workspaceId: unconfiguredWs,
        reason: 'device_revoked',
        handle: handleWithStorageError,
        dataDir: a.dataDir,
        writer: a.writer,
        stillCurrent: async (writers) => writers.includes(otherWriter),
        connect: async () => ({ client: storageFailClient }),
      })
    ).rejects.toThrow(/retire_storage_error/);
  }, 60_000);

  it('arms a single bounded timer for retained-epoch graceRemainingMs, emits sealingHeld transitions, and clears on close', async () => {
    vi.useFakeTimers();
    try {
      const heldEvents: Array<{ held: boolean; missingEpochs?: readonly number[] }> = [];
      let holdSealingCalls = 0;
      const syncReports: Array<{
        mayWrite: boolean;
        graceRemainingMs?: number;
        sealingHeld?: boolean;
        missingEpochs?: readonly number[];
      }> = [
        { mayWrite: true, graceRemainingMs: 5_000, missingEpochs: [1] },
        { mayWrite: false, sealingHeld: true, missingEpochs: [1] },
        { mayWrite: true, missingEpochs: [] },
      ];
      let syncIndex = 0;
      const fakeClient = {
        getNamespaceEncryption: async () => ({ mode: 'encrypted' as const, genesisHash }),
        setNamespaceEncryption: async () => {},
        getRemoteStatus: async () => [],
        keyringReleaseReceiving: async () => {},
        keyringHoldSealing: async () => {
          holdSealingCalls += 1;
        },
        keyringHoldReceiving: async () => {},
        setSnapshotPolicy: async () => {},
        setLiveTransport: async () => {},
        setTokenProvider: async () => {},
        getCapabilities: async () => ({}),
        configureRemote: async () => {},
        createRoom: async () => {},
        flockBatch: async () => {},
        beginFlockChangesSubscription: () => ({
          ready: Promise.resolve(),
          handle: { release: async () => ({ status: 'ok' }) },
        }),
        subscribeRemoteStatus: async () => ({ unsubscribe: async () => {} }),
        onConnectionStateChange: () => () => {},
      } as unknown as RepoClient;
      const handle = await attachNativeEncryptedWorkspace({
        client: fakeClient,
        workspaceId: 'ws-grace-timer',
        genesisHash,
        writer: 'personal:abc',
        contentToken: async () => ({
          token: 'tok',
          bucketId,
          gatewayBaseUrl: baseUrl,
          expiresIn: 300,
        }),
        syncKeyring: async () => syncReports[Math.min(syncIndex++, syncReports.length - 1)]!,
        onSealingHeldChange: (held, report) => {
          heldEvents.push({ held, missingEpochs: report.missingEpochs });
        },
        pendingWipe: memoryWipe(),
        identities: {
          record: async () => {},
          list: async () => [],
          decideRevocation: async () => true,
          clear: async () => {},
        },
        offline: true,
      });

      expect(syncIndex).toBe(1);
      expect(heldEvents).toEqual([]);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(syncIndex).toBe(1);
      expect(heldEvents).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(syncIndex).toBe(2);
      expect(holdSealingCalls).toBe(1);
      expect(nativeWriterState(fakeClient, 'ws-grace-timer')).toBe('read-only');
      expect(heldEvents).toEqual([{ held: true, missingEpochs: [1] }]);

      // Receiving the current key clears sealingHeld and emits held: false once.
      await handle.refresh();
      expect(syncIndex).toBe(3);
      expect(nativeWriterState(fakeClient, 'ws-grace-timer')).toBe('bound');
      expect(heldEvents).toEqual([
        { held: true, missingEpochs: [1] },
        { held: false, missingEpochs: [] },
      ]);
      // Close cancels any armed timer so no post-close syncKeyring or holdSealing fires.
      syncIndex = 0;
      syncReports.splice(0, syncReports.length, {
        mayWrite: true,
        graceRemainingMs: 10_000,
        missingEpochs: [2],
      });
      await handle.refresh();
      expect(syncIndex).toBe(1);
      handle.close();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(syncIndex).toBe(1);
      expect(holdSealingCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('immediately holds sealing and leaves bound state at the 15-min deadline even while a serial reinstall is stalled', async () => {
    vi.useFakeTimers();
    try {
      const heldEvents: Array<{ held: boolean; missingEpochs?: readonly number[] }> = [];
      let holdSealingCalls = 0;
      let holdReceivingCalls = 0;
      let resolveStalledSync!: (report: {
        mayWrite: boolean;
        graceRemainingMs?: number;
        missingEpochs?: readonly number[];
      }) => void;
      let syncCall = 0;
      const wsId = 'ws-grace-stalled-reinstall';
      const fakeClient = {
        getNamespaceEncryption: async () => ({ mode: 'encrypted' as const, genesisHash }),
        setNamespaceEncryption: async () => {},
        getRemoteStatus: async () => [],
        keyringReleaseReceiving: async () => {},
        keyringHoldSealing: async () => {
          holdSealingCalls += 1;
        },
        keyringHoldReceiving: async () => {
          holdReceivingCalls += 1;
        },
        setSnapshotPolicy: async () => {},
        setLiveTransport: async () => {},
        setTokenProvider: async () => {},
        getCapabilities: async () => ({}),
        configureRemote: async () => {},
        createRoom: async () => {},
        flockBatch: async () => {},
        beginFlockChangesSubscription: () => ({
          ready: Promise.resolve(),
          handle: { release: async () => ({ status: 'ok' }) },
        }),
        subscribeRemoteStatus: async () => ({ unsubscribe: async () => {} }),
        onConnectionStateChange: () => () => {},
      } as unknown as RepoClient;

      const handle = await attachNativeEncryptedWorkspace({
        client: fakeClient,
        workspaceId: wsId,
        genesisHash,
        writer: 'personal:stalled',
        contentToken: async () => ({
          token: 'tok',
          bucketId,
          gatewayBaseUrl: baseUrl,
          expiresIn: 300,
        }),
        syncKeyring: async () => {
          syncCall += 1;
          if (syncCall === 1) {
            return { mayWrite: true, graceRemainingMs: 15 * 60_000, missingEpochs: [1] };
          }
          if (syncCall === 2) {
            return await new Promise((resolve) => {
              resolveStalledSync = resolve;
            });
          }
          return { mayWrite: false, sealingHeld: true, missingEpochs: [1] };
        },
        onSealingHeldChange: (held, report) => {
          heldEvents.push({ held, missingEpochs: report.missingEpochs });
        },
        pendingWipe: memoryWipe(),
        identities: {
          record: async () => {},
          list: async () => [],
          decideRevocation: async () => true,
          clear: async () => {},
        },
        offline: true,
      });

      expect(nativeWriterState(fakeClient, wsId)).toBe('bound');
      expect(holdSealingCalls).toBe(0);
      expect(heldEvents).toEqual([]);

      // Start a refresh whose syncKeyring() stalls past the 15-minute budget.
      const stalledRefresh = handle.refresh();
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(syncCall).toBe(2);
      expect(nativeWriterState(fakeClient, wsId)).toBe('bound');
      expect(holdSealingCalls).toBe(0);
      expect(heldEvents).toEqual([]);

      // Crossing the deadline immediately transitions out of bound and holds sealing
      // without waiting for the stalled serial reinstall and without halting receiving.
      await vi.advanceTimersByTimeAsync(1);
      expect(nativeWriterState(fakeClient, wsId)).toBe('read-only');
      expect(holdSealingCalls).toBe(1);
      expect(holdReceivingCalls).toBe(0);
      expect(isNativeNamespaceReceiveHalted(fakeClient, wsId)).toBe(false);
      expect(heldEvents).toEqual([{ held: true, missingEpochs: [1] }]);

      // Even if the stalled pre-expiry syncKeyring resolves with a stale mayWrite: true,
      // the invalidated epoch cannot restore bound state; the queued reinstall settles read-only.
      resolveStalledSync({ mayWrite: true, graceRemainingMs: 60_000, missingEpochs: [1] });
      await stalledRefresh;
      await vi.waitFor(() => expect(syncCall).toBe(3));
      expect(nativeWriterState(fakeClient, wsId)).toBe('read-only');
      expect(holdReceivingCalls).toBe(0);
      expect(heldEvents).toEqual([{ held: true, missingEpochs: [1] }]);

      handle.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The engine answers `NAMESPACE_DROP_BUSY` only after its own ten-second limit, so
 * these script that reply on a connection that stays up.
 */
describe('a wipe the engine cannot finish yet', () => {
  function busyWipe() {
    const drops: { succeed: () => void; refuse: () => void }[] = [];
    let dropSent = () => {};
    const stateListeners = new Set<(state: string) => void>();
    let finisherStopped!: () => void;
    const stopped = new Promise<void>((resolve) => (finisherStopped = resolve));
    const client = {
      connectionState: 'connected',
      removeRemote: async () => {},
      dropNamespace: () =>
        new Promise<void>((resolve, reject) => {
          drops.push({
            succeed: resolve,
            refuse: () =>
              reject(new RepoRpcError('storage', 'NAMESPACE_DROP_BUSY: namespace is still in use')),
          });
          dropSent();
        }),
      onConnectionStateChange: (listener: (state: string) => void) => {
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
          finisherStopped();
        };
      },
    };
    const retries: (() => void)[] = [];
    let retryScheduled = () => {};
    const pendingWipe = memoryWipe();
    const options = {
      client: client as unknown as RepoClient,
      workspaceId: ws,
      pendingWipe,
      identities: nativeLocalIdentities(join(tmpdir(), 'lody-never-created'), ws),
      scheduleRetry: (retry: () => void) => {
        retries.push(retry);
        retryScheduled();
        return () => {};
      },
    };
    const nextDrop = () => new Promise<void>((resolve) => (dropSent = resolve));
    /** The first attempt, refused. */
    const startRefused = async () => {
      const sent = nextDrop();
      const wipe = wipeNativeNamespace(options);
      await sent;
      drops[0]!.refuse();
      await expect(wipe).rejects.toThrow('NAMESPACE_DROP_BUSY');
    };
    return {
      options,
      client,
      drops,
      retries,
      pendingWipe,
      stopped,
      nextDrop,
      nextRetry: () => new Promise<void>((resolve) => (retryScheduled = resolve)),
      startRefused,
    };
  }

  it('is retried until the drop succeeds, without waiting for a reconnect', async () => {
    const w = busyWipe();
    await w.startRefused();
    expect(w.retries).toHaveLength(1);

    let sent = w.nextDrop();
    w.retries[0]!();
    await sent;
    const rescheduled = w.nextRetry();
    w.drops[1]!.refuse();
    await rescheduled;
    expect(w.pendingWipe.pending).toBe(true);

    sent = w.nextDrop();
    w.retries[1]!();
    await sent;
    w.drops[2]!.succeed();
    await w.stopped;
    expect(w.pendingWipe.pending).toBe(false);
    expect(w.retries).toHaveLength(2);
  });

  it('runs one attempt at a time, and leaves a namespace alone once another attempt wiped it', async () => {
    const w = busyWipe();
    await w.startRefused();
    let sent = w.nextDrop();
    w.retries[0]!();
    await sent;

    /** A new pairing attaches while the retry is under way: attach finishes the wipe first. */
    const attaching = finishNativeWipe(w.options);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.drops).toHaveLength(2);
    sent = w.nextDrop();
    const rescheduled = w.nextRetry();
    w.drops[1]!.refuse();
    await Promise.all([sent, rescheduled]);
    w.drops[2]!.succeed();
    await attaching;

    /** What the new pairing writes from here on must survive the still scheduled retry. */
    w.retries[1]!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.drops).toHaveLength(3);
    await w.stopped;
  });

  it('stops retrying once the client is closed', async () => {
    const w = busyWipe();
    await w.startRefused();
    w.client.connectionState = 'closed';
    w.retries[0]!();
    await w.stopped;
    expect(w.drops).toHaveLength(1);
    expect(w.pendingWipe.pending).toBe(true);
  });
});
