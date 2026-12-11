import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { createLodyWorkspaceRoutes, META_ROOM } from '@loro-dev/loro-repo-client';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { Flock } from '@loro-dev/flock-wasm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  connectNativeRepo,
  isNativeNamespaceCloudSynced,
  nativeLocalImportOptions,
  nativeNamespaceRemote,
  nativeRemoteReady,
  nativeSupportsRoost,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceEncryption,
  setNativeNamespaceRemote,
  syncNativeColdRooms,
  type NativeRoostRepoClient,
} from '../src/node/native-repo';
import {
  attachNativeCloudWorkspace,
  NATIVE_CLOUD_REMOTE_ID,
  nativeCloudPendingUpload,
} from '../src/node/native-cloud-workspace';
import { commitDocUpdates, createDocRoom } from '../src/node/native-docs';
import { commitFlockPayloads } from '../src/node/native-flock-docs';
import { createNativeWorkspaceMeta } from '../src/node/native-workspace-meta';
import { ExternalMetadataNotCommittedError } from 'loro-repo';
import { LORO_STREAMS_BUCKET_ID } from '../src';
import { nativeFlockDocIds } from '../src/native-workspace-meta-ipc';

const hostScript = fileURLToPath(new URL('./fixtures/native-repo-host.mjs', import.meta.url));
let hostBlocked = false;
const launcher = () =>
  hostBlocked
    ? { command: process.execPath, args: ['-e', 'process.exit(1)'] }
    : { command: process.execPath, args: [hostScript] };
const ws = 'ws-cloud-native';
const room = { kind: 'loro_doc' as const, id: 'session-cloud-1' };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  hostBlocked = false;
  while (cleanup.length)
    await cleanup
      .pop()?.()
      .catch(() => {});
});

async function hostPid(dataDir: string): Promise<number> {
  return (JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as { pid: number }).pid;
}

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startStreamsServer() {
  const dir = await makeTempDir('lody-native-streams-');
  const server = await startDevServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: join(dir, 'riverrun.sqlite'),
    protocol: 'http1',
  });
  cleanup.push(() => server.close());
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    token: 'plaintext-dev-token',
  };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error('timed_out_waiting_for_condition');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('attachNativeCloudWorkspace (phase 2 plaintext cloud)', () => {
  it('syncs plaintext Meta, named Flock, and LoroDoc across two devices via Loro Streams', async () => {
    const server = await startStreamsServer();
    const dirA = await makeTempDir('lody-native-cloud-a-');
    const dirB = await makeTempDir('lody-native-cloud-b-');

    const connA = await connectNativeRepo({ launcher, dataDir: dirA });
    cleanup.push(() => connA.close());
    const connB = await connectNativeRepo({ launcher, dataDir: dirB });
    cleanup.push(() => connB.close());

    const tokenSource = async () => ({
      token: server.token,
      expiresIn: 300,
      gatewayBaseUrl: server.baseUrl,
      bucketId: LORO_STREAMS_BUCKET_ID,
    });

    const cloudA = await attachNativeCloudWorkspace({
      client: connA.client,
      workspaceId: ws,
      streamsToken: tokenSource,
    });
    cleanup.push(async () => cloudA.close());

    const cloudB = await attachNativeCloudWorkspace({
      client: connB.client,
      workspaceId: ws,
      streamsToken: tokenSource,
    });
    cleanup.push(async () => cloudB.close());

    expect(await nativeRemoteReady(connA.client, ws)).toBe(true);
    expect(await nativeRemoteReady(connB.client, ws)).toBe(true);
    expect(nativeLocalImportOptions(connA.client, ws)).toEqual({ enqueueOutbox: true });

    const metaA = createNativeWorkspaceMeta(
      connA.client,
      ws,
      (reason) => new ExternalMetadataNotCommittedError(reason)
    );
    cleanup.push(() => metaA.close());
    await metaA.commit({
      kind: 'upsert-doc',
      docId: room.id,
      patch: { title: 'Cloud Plaintext Session' },
    });

    const wfId = nativeFlockDocIds(ws)[0]!;
    const flockA = new Flock();
    flockA.put(['setting', 'theme'], 'solar');
    await commitFlockPayloads(connA.client, ws, wfId, [flockA.exportFile()]);

    await createDocRoom(connA.client, ws, room.id);
    const docA = new LoroDoc();
    const history = docA.getList('history');
    const turn = history.insertContainer(0, new LoroMap());
    turn.set('id', 'turn-1');
    turn.set('role', 'user');
    docA.commit();
    await commitDocUpdates(connA.client, ws, room.id, [docA.export({ mode: 'update' })]);

    await connA.client.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID);

    await waitFor(async () => {
      await connB.client.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID);
      const docMeta = await connB.client.flockGet(ws, META_ROOM, ['m', room.id, 'title']);
      const wfRow = await connB.client.flockGet(ws, { kind: 'flock', id: wfId }, [
        'setting',
        'theme',
      ]);
      return (
        docMeta.found &&
        docMeta.value === 'Cloud Plaintext Session' &&
        wfRow.found &&
        wfRow.value === 'solar'
      );
    });

    await createDocRoom(connB.client, ws, room.id);
    await syncNativeColdRooms(connB.client, ws, [room]);
    const exportedB = await connB.client.exportLoroRaw(ws, room);
    const docB = LoroDoc.fromSnapshot(exportedB.bytes);
    expect(docB.toJSON()).toEqual({
      history: [{ id: 'turn-1', role: 'user' }],
    });
    expect(await nativeCloudPendingUpload(dirA, ws, async () => connA)).toBe(0);
  });

  it('queues offline edits before remote configuration, reports pending upload, and syncs on retry', async () => {
    const server = await startStreamsServer();
    const dir = await makeTempDir('lody-native-cloud-offline-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());

    let online = false;
    const retries: Array<{ retry: () => void; delayMs: number }> = [];
    const cloud = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: ws,
      streamsToken: async () => {
        if (!online) throw new Error('offline');
        return {
          token: server.token,
          expiresIn: 300,
          gatewayBaseUrl: server.baseUrl,
          bucketId: LORO_STREAMS_BUCKET_ID,
        };
      },
      scheduleRetry: (retry, delayMs) => {
        retries.push({ retry, delayMs });
        return () => {};
      },
      webSocket: false,
    });
    cleanup.push(async () => cloud.close());

    expect(await nativeRemoteReady(conn.client, ws)).toBe(false);
    expect(await nativeCloudPendingUpload(dir, ws, async () => conn)).toBeGreaterThan(0);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.delayMs).toBe(1_000);

    expect(nativeLocalImportOptions(conn.client, ws)).toEqual({ enqueueOutbox: true });
    await createDocRoom(conn.client, ws, room.id);
    const doc = new LoroDoc();
    doc.getMap('session').set('title', 'Written Offline');
    doc.commit();
    await commitDocUpdates(conn.client, ws, room.id, [doc.export({ mode: 'update' })]);

    online = true;
    retries[0]!.retry();
    await waitFor(() => nativeRemoteReady(conn.client, ws));
    await conn.client.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID);
    await waitFor(async () => (await nativeCloudPendingUpload(dir, ws, async () => conn)) === 0);

    const dirB = await makeTempDir('lody-native-cloud-offline-b-');
    const connB = await connectNativeRepo({ launcher, dataDir: dirB });
    cleanup.push(() => connB.close());
    const cloudB = await attachNativeCloudWorkspace({
      client: connB.client,
      workspaceId: ws,
      streamsToken: async () => ({
        token: server.token,
        expiresIn: 300,
        gatewayBaseUrl: server.baseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
      }),
      webSocket: false,
    });
    cleanup.push(async () => cloudB.close());
    await createDocRoom(connB.client, ws, room.id);
    await syncNativeColdRooms(connB.client, ws, [room]);
    const pulled = LoroDoc.fromSnapshot((await connB.client.exportLoroRaw(ws, room)).bytes);
    expect(pulled.toJSON()).toEqual({ session: { title: 'Written Offline' } });
  });

  it('refuses attaching as plaintext when the namespace is already registered encrypted', async () => {
    const dir = await makeTempDir('lody-native-cloud-conflict-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());
    setNativeNamespaceEncryption(conn.client, ws, 'encrypted');
    await expect(
      attachNativeCloudWorkspace({
        client: conn.client,
        workspaceId: ws,
        streamsToken: async () => ({
          token: 'unused',
          expiresIn: 300,
          gatewayBaseUrl: 'http://127.0.0.1:1',
        }),
      })
    ).rejects.toThrow(/native_namespace_encryption_conflict/);
  });

  it('returns 0 pending uploads without starting a host when engine dataDir does not exist', async () => {
    const missing = join(tmpdir(), `lody-native-cloud-missing-${Date.now()}`);
    expect(existsSync(missing)).toBe(false);
    let connected = false;
    const pending = await nativeCloudPendingUpload(missing, ws, async () => {
      connected = true;
      throw new Error('should_not_connect');
    });
    expect(pending).toBe(0);
    expect(connected).toBe(false);
  });

  it('fails closed on transient nativeSupportsRoost IPC errors without stripping roost_stream route or checkpoints', async () => {
    const server = await startStreamsServer();
    const dirA = await makeTempDir('lody-native-cloud-roost-a-');
    const dirB = await makeTempDir('lody-native-cloud-roost-b-');

    const connA = await connectNativeRepo({ launcher, dataDir: dirA });
    cleanup.push(async () => {
      const pid = await hostPid(dirA).catch(() => undefined);
      await connA.close();
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    });
    const connB = await connectNativeRepo({ launcher, dataDir: dirB });
    cleanup.push(async () => {
      const pid = await hostPid(dirB).catch(() => undefined);
      await connB.close();
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    });

    const tokenSource = async () => ({
      token: server.token,
      expiresIn: 300,
      gatewayBaseUrl: server.baseUrl,
      bucketId: LORO_STREAMS_BUCKET_ID,
    });

    const retriesA: Array<{ retry: () => void; delayMs: number }> = [];
    const cloudA = await attachNativeCloudWorkspace({
      client: connA.client,
      workspaceId: ws,
      streamsToken: tokenSource,
      scheduleRetry: (retry, delayMs) => {
        const entry = { retry, delayMs };
        retriesA.push(entry);
        return () => void retriesA.splice(retriesA.indexOf(entry) >>> 0, 1);
      },
      webSocket: false,
    });
    cleanup.push(async () => cloudA.close());

    const cloudB = await attachNativeCloudWorkspace({
      client: connB.client,
      workspaceId: ws,
      streamsToken: tokenSource,
      webSocket: false,
    });
    cleanup.push(async () => cloudB.close());

    const clientA = connA.client as NativeRoostRepoClient;
    const clientB = connB.client as NativeRoostRepoClient;
    expect(await nativeSupportsRoost(clientA)).toBe(true);

    const roostRoom = { kind: 'roost_stream' as const, id: `${ws}:sh:sess-roost-1` };
    const writerSeed = new Uint8Array(32).fill(0x41);
    await clientA.createRoom(ws, roostRoom, 'plaintext');
    const first = await clientA.roostWriteBatch(ws, roostRoom, writerSeed, [
      { kind: 'create', contentJson: JSON.stringify({ msg: 'before-ipc-drop' }) },
    ]);
    await clientA.syncRooms(ws, [roostRoom], NATIVE_CLOUD_REMOTE_ID);

    await clientB.createRoom(ws, roostRoom, 'plaintext');
    await clientB.syncRooms(ws, [roostRoom], NATIVE_CLOUD_REMOTE_ID, { pullOnly: true });
    const turnBefore = await clientB.roostRead(ws, roostRoom, {
      kind: 'turns',
      turn_ids: [first.updates[0]!.turnIdHex],
    });
    expect(JSON.stringify(turnBefore.value)).toContain('before-ipc-drop');

    hostBlocked = true;
    process.kill(await hostPid(dirA), 'SIGKILL');
    await waitFor(async () => connA.client.connectionState !== 'connected', 15_000);

    await expect(nativeSupportsRoost(clientA)).rejects.toThrow();
    await expect(cloudA.refresh()).rejects.toThrow();

    hostBlocked = false;
    await waitFor(async () => connA.client.connectionState === 'connected', 30_000);
    await waitFor(async () => nativeSupportsRoost(clientA).catch(() => false), 15_000);
    for (const pending of retriesA.splice(0)) pending.retry();
    await waitFor(() => nativeRemoteReady(clientA, ws), 15_000);

    const second = await clientA.roostWriteBatch(ws, roostRoom, writerSeed, [
      { kind: 'create', contentJson: JSON.stringify({ msg: 'after-ipc-recovery' }) },
    ]);
    const report = await clientA.syncRooms(ws, [roostRoom], NATIVE_CLOUD_REMOTE_ID);
    expect(report.blockedRooms).toBe(0);

    await clientB.syncRooms(ws, [roostRoom], NATIVE_CLOUD_REMOTE_ID, { pullOnly: true });
    const turnAfter = await clientB.roostRead(ws, roostRoom, {
      kind: 'turns',
      turn_ids: [second.updates[0]!.turnIdHex],
    });
    expect(JSON.stringify(turnAfter.value)).toContain('after-ipc-recovery');
  }, 60_000);

  it('clears cloud token slot if close() races an in-flight serveCloudTokens registration', async () => {
    const server = await startStreamsServer();
    const dir = await makeTempDir('lody-native-cloud-slot-race-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());
    const raceWs = 'ws-cloud-slot-race';

    let tokenCalls = 0;
    const origSetSnapshot = conn.client.setSnapshotPolicy.bind(conn.client);
    let failFirstSnapshot = true;
    (
      conn.client as unknown as {
        setSnapshotPolicy: typeof conn.client.setSnapshotPolicy;
      }
    ).setSnapshotPolicy = async (...args) => {
      if (failFirstSnapshot) {
        failFirstSnapshot = false;
        throw new Error('transient_snapshot_policy_error');
      }
      return origSetSnapshot(...args);
    };

    const origRegister = conn.client.registerAuthProvider.bind(conn.client);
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
      conn.client as unknown as {
        registerAuthProvider: typeof conn.client.registerAuthProvider;
      }
    ).registerAuthProvider = async (...args) => {
      if (gateArmed) {
        gateArmed = false;
        enteredRegister();
        await registerGate;
      }
      return origRegister(...args);
    };

    const handle = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: raceWs,
      streamsToken: async () => {
        tokenCalls += 1;
        return {
          token: 'leaked-cloud-closed-token',
          expiresIn: 300,
          gatewayBaseUrl: server.baseUrl,
          bucketId: LORO_STREAMS_BUCKET_ID,
        };
      },
      scheduleRetry: () => () => {},
      webSocket: false,
    });

    gateArmed = true;
    const refreshing = handle.refresh();
    await registerEntered;
    handle.close();
    releaseRegister();
    await refreshing;

    const { createServer } = await import('node:http');
    let sawAuthHeader: string | undefined;
    const authServer = createServer((req, res) => {
      sawAuthHeader = req.headers.authorization;
      res.writeHead(401);
      res.end();
    });
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    cleanup.push(
      () => new Promise<void>((resolve) => authServer.close(() => resolve()).closeAllConnections())
    );
    const port = (authServer.address() as { port: number }).port;
    await conn.client.configureRemote(raceWs, {
      remote_id: NATIVE_CLOUD_REMOTE_ID,
      base_url: `http://127.0.0.1:${port}`,
      bucket: LORO_STREAMS_BUCKET_ID,
      encrypted: false,
      routes: createLodyWorkspaceRoutes(raceWs),
    });
    const probeRoom = { kind: 'loro_doc' as const, id: 'session-probe' };
    await conn.client.createRoom(raceWs, probeRoom, 'plaintext');
    await conn.client
      .syncRooms(raceWs, [probeRoom], NATIVE_CLOUD_REMOTE_ID, { pullOnly: true })
      .catch(() => undefined);

    expect(tokenCalls).toBe(0);
    expect(sawAuthHeader).not.toBe('Bearer leaked-cloud-closed-token');
  }, 30_000);

  it('retries serveCloudTokens registration cleanly when an initial registerAuthProvider call fails', async () => {
    const server = await startStreamsServer();
    const dir = await makeTempDir('lody-native-cloud-slot-retry-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());
    const retryWs = 'ws-cloud-slot-retry';

    const origRegister = conn.client.registerAuthProvider.bind(conn.client);
    let registerAttempts = 0;
    (
      conn.client as unknown as {
        registerAuthProvider: typeof conn.client.registerAuthProvider;
      }
    ).registerAuthProvider = async (...args) => {
      registerAttempts += 1;
      if (registerAttempts === 1) {
        throw new Error('transient_cloud_register_auth_failure');
      }
      return origRegister(...args);
    };

    const handle = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: retryWs,
      streamsToken: async () => ({
        token: server.token,
        expiresIn: 300,
        gatewayBaseUrl: server.baseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
      }),
      scheduleRetry: () => () => {},
      webSocket: false,
    });
    cleanup.push(async () => handle.close());

    expect(await nativeRemoteReady(conn.client, retryWs)).toBe(false);
    await handle.refresh();
    expect(registerAttempts).toBe(2);
    expect(await nativeRemoteReady(conn.client, retryWs)).toBe(true);
  }, 30_000);

  it('does not retry registerAuthProvider when a coalesced cloud attachment closes before the first registration rejects', async () => {
    const server = await startStreamsServer();
    const dir = await makeTempDir('lody-native-cloud-coalesce-abort-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());
    const coalesceWs = 'ws-cloud-coalesce-abort';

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
      conn.client as unknown as {
        registerAuthProvider: typeof conn.client.registerAuthProvider;
      }
    ).registerAuthProvider = async () => {
      registerCalls += 1;
      if (registerCalls === 1) {
        enteredFirst();
        return firstGate;
      }
      throw new Error('unexpected_second_cloud_register_call');
    };

    const origSetSnapshot = conn.client.setSnapshotPolicy.bind(conn.client);
    let failNextSnapshot = false;
    (
      conn.client as unknown as {
        setSnapshotPolicy: typeof conn.client.setSnapshotPolicy;
      }
    ).setSnapshotPolicy = async (...args) => {
      if (failNextSnapshot) {
        failNextSnapshot = false;
        throw new Error('defer_initial_b');
      }
      return origSetSnapshot(...args);
    };

    const attachA = attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: coalesceWs,
      streamsToken: async () => ({
        token: server.token,
        expiresIn: 300,
        gatewayBaseUrl: server.baseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
      }),
      scheduleRetry: () => () => {},
      webSocket: false,
    });
    await firstEntered;

    failNextSnapshot = true;
    const handleB = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: coalesceWs,
      streamsToken: async () => ({
        token: server.token,
        expiresIn: 300,
        gatewayBaseUrl: server.baseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
      }),
      scheduleRetry: () => () => {},
      webSocket: false,
    });
    const origSetLiveTransport = conn.client.setLiveTransport.bind(conn.client);
    let bPastLiveTransport!: () => void;
    const bReachedServe = new Promise<void>((resolve) => {
      bPastLiveTransport = resolve;
    });
    let signalB = false;
    (
      conn.client as unknown as {
        setLiveTransport: typeof conn.client.setLiveTransport;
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
    rejectFirst(new Error('transport_disconnected_during_cloud_register'));
    const handleA = await attachA;
    handleA.close();
    await refreshB;

    expect(registerCalls).toBe(1);
  }, 30_000);

  it('cleans up namespaceCloudSynced, remote, and abort listener when aborted before or during attach', async () => {
    const server = await startStreamsServer();
    const dir = await makeTempDir('lody-native-cloud-abort-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());

    const preAborted = new AbortController();
    preAborted.abort();
    const preWs = 'ws-cloud-pre-aborted';
    let preTokenCalls = 0;
    const preHandle = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: preWs,
      streamsToken: async () => {
        preTokenCalls += 1;
        return {
          token: server.token,
          expiresIn: 300,
          gatewayBaseUrl: server.baseUrl,
          bucketId: LORO_STREAMS_BUCKET_ID,
        };
      },
      signal: preAborted.signal,
    });
    expect(preTokenCalls).toBe(0);
    expect(isNativeNamespaceCloudSynced(conn.client, preWs)).toBe(false);
    expect(nativeNamespaceRemote(conn.client, preWs)).toBeUndefined();
    await expect(preHandle.refresh()).resolves.toBeUndefined();
    preHandle.close();

    const midWs = 'ws-cloud-mid-aborted';
    const controller = new AbortController();
    let activeAbortListeners = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((
      ...args: Parameters<AbortSignal['addEventListener']>
    ) => {
      if (args[0] === 'abort') activeAbortListeners += 1;
      return origAdd(...args);
    }) as AbortSignal['addEventListener'];
    controller.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      if (args[0] === 'abort') activeAbortListeners -= 1;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    let enteredToken!: () => void;
    const tokenEntered = new Promise<void>((resolve) => {
      enteredToken = resolve;
    });
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    let configureCalls = 0;
    const origConfigure = conn.client.configureRemote.bind(conn.client);
    (
      conn.client as unknown as {
        configureRemote: typeof conn.client.configureRemote;
      }
    ).configureRemote = async (...args) => {
      if (args[0] === midWs) configureCalls += 1;
      return origConfigure(...args);
    };
    let scheduledRetries = 0;

    const attaching = attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: midWs,
      streamsToken: async () => {
        enteredToken();
        await tokenGate;
        return {
          token: server.token,
          expiresIn: 300,
          gatewayBaseUrl: server.baseUrl,
          bucketId: LORO_STREAMS_BUCKET_ID,
        };
      },
      scheduleRetry: () => {
        scheduledRetries += 1;
        return () => {};
      },
      signal: controller.signal,
      webSocket: false,
    });
    await tokenEntered;
    expect(isNativeNamespaceCloudSynced(conn.client, midWs)).toBe(true);
    controller.abort();
    releaseToken();
    const handle = await attaching;
    handle.close();

    expect(isNativeNamespaceCloudSynced(conn.client, midWs)).toBe(false);
    expect(nativeNamespaceRemote(conn.client, midWs)).toBeUndefined();
    expect(configureCalls).toBe(0);
    expect(scheduledRetries).toBe(0);
    expect(activeAbortListeners).toBe(0);
  }, 30_000);

  it('cleans up abort listener and namespaceCloudSynced when pre-install setup throws', async () => {
    const dir = await makeTempDir('lody-native-cloud-preinstall-throw-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());

    const encryptedWs = 'ws-cloud-encrypted-conflict';
    const encOwner = Symbol('existing-encrypted');
    setNativeNamespaceEncryption(conn.client, encryptedWs, 'encrypted');
    setNativeNamespaceCloudSynced(conn.client, encryptedWs, true, encOwner);
    setNativeNamespaceRemote(conn.client, encryptedWs, 'e2ee-content', encOwner);

    const conflictController = new AbortController();
    let conflictListeners = 0;
    const origConflictAdd = conflictController.signal.addEventListener.bind(
      conflictController.signal
    );
    const origConflictRemove = conflictController.signal.removeEventListener.bind(
      conflictController.signal
    );
    conflictController.signal.addEventListener = ((
      ...args: Parameters<AbortSignal['addEventListener']>
    ) => {
      if (args[0] === 'abort') conflictListeners += 1;
      return origConflictAdd(...args);
    }) as AbortSignal['addEventListener'];
    conflictController.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      if (args[0] === 'abort') conflictListeners -= 1;
      return origConflictRemove(...args);
    }) as AbortSignal['removeEventListener'];

    await expect(
      attachNativeCloudWorkspace({
        client: conn.client,
        workspaceId: encryptedWs,
        streamsToken: async () => ({
          token: 'unused',
          expiresIn: 300,
          gatewayBaseUrl: 'http://127.0.0.1:1',
        }),
        signal: conflictController.signal,
      })
    ).rejects.toThrow(/native_namespace_encryption_conflict/);
    expect(conflictListeners).toBe(0);
    expect(isNativeNamespaceCloudSynced(conn.client, encryptedWs)).toBe(true);
    expect(nativeNamespaceRemote(conn.client, encryptedWs)).toBe('e2ee-content');

    const failWs = 'ws-cloud-preinstall-create-fail';
    const failController = new AbortController();
    let failListeners = 0;
    const origFailAdd = failController.signal.addEventListener.bind(failController.signal);
    const origFailRemove = failController.signal.removeEventListener.bind(failController.signal);
    failController.signal.addEventListener = ((
      ...args: Parameters<AbortSignal['addEventListener']>
    ) => {
      if (args[0] === 'abort') failListeners += 1;
      return origFailAdd(...args);
    }) as AbortSignal['addEventListener'];
    failController.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      if (args[0] === 'abort') failListeners -= 1;
      return origFailRemove(...args);
    }) as AbortSignal['removeEventListener'];

    const origCreateRoom = conn.client.createRoom.bind(conn.client);
    (
      conn.client as unknown as {
        createRoom: typeof conn.client.createRoom;
      }
    ).createRoom = async (...args) => {
      if (args[0] === failWs) throw new Error('simulated_migrations_room_create_failure');
      return origCreateRoom(...args);
    };

    await expect(
      attachNativeCloudWorkspace({
        client: conn.client,
        workspaceId: failWs,
        streamsToken: async () => ({
          token: 'unused',
          expiresIn: 300,
          gatewayBaseUrl: 'http://127.0.0.1:1',
        }),
        signal: failController.signal,
      })
    ).rejects.toThrow(/simulated_migrations_room_create_failure/);
    expect(failListeners).toBe(0);
    expect(isNativeNamespaceCloudSynced(conn.client, failWs)).toBe(false);
    expect(nativeNamespaceRemote(conn.client, failWs)).toBeUndefined();
  }, 30_000);

  it('stale close does not clear successor owner remote or cloudSynced flags, while unowned clear clears unconditionally', async () => {
    const server = await startStreamsServer();
    const dir = await makeTempDir('lody-native-cloud-owner-fence-');
    const conn = await connectNativeRepo({ launcher, dataDir: dir });
    cleanup.push(() => conn.close());
    const fencedWs = 'ws-cloud-owner-fence';
    const tokenSource = async () => ({
      token: server.token,
      expiresIn: 300,
      gatewayBaseUrl: server.baseUrl,
      bucketId: LORO_STREAMS_BUCKET_ID,
    });

    const first = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: fencedWs,
      streamsToken: tokenSource,
      webSocket: false,
    });
    const second = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: fencedWs,
      streamsToken: tokenSource,
      webSocket: false,
    });
    cleanup.push(async () => second.close());

    expect(isNativeNamespaceCloudSynced(conn.client, fencedWs)).toBe(true);
    expect(nativeNamespaceRemote(conn.client, fencedWs)).toBe(NATIVE_CLOUD_REMOTE_ID);

    first.close();
    expect(isNativeNamespaceCloudSynced(conn.client, fencedWs)).toBe(true);
    expect(nativeNamespaceRemote(conn.client, fencedWs)).toBe(NATIVE_CLOUD_REMOTE_ID);

    second.close();
    expect(isNativeNamespaceCloudSynced(conn.client, fencedWs)).toBe(false);
    expect(nativeNamespaceRemote(conn.client, fencedWs)).toBeUndefined();

    const third = await attachNativeCloudWorkspace({
      client: conn.client,
      workspaceId: fencedWs,
      streamsToken: tokenSource,
      webSocket: false,
    });
    cleanup.push(async () => third.close());
    expect(isNativeNamespaceCloudSynced(conn.client, fencedWs)).toBe(true);
    expect(nativeNamespaceRemote(conn.client, fencedWs)).toBe(NATIVE_CLOUD_REMOTE_ID);

    setNativeNamespaceRemote(conn.client, fencedWs, undefined);
    setNativeNamespaceCloudSynced(conn.client, fencedWs, false);
    expect(isNativeNamespaceCloudSynced(conn.client, fencedWs)).toBe(false);
    expect(nativeNamespaceRemote(conn.client, fencedWs)).toBeUndefined();
  }, 30_000);
});
