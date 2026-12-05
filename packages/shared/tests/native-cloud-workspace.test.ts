import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { META_ROOM } from '@loro-dev/loro-repo-client';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { Flock } from '@loro-dev/flock-wasm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  connectNativeRepo,
  nativeLocalImportOptions,
  nativeRemoteReady,
  setNativeNamespaceEncryption,
  syncNativeColdRooms,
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
const launcher = () => ({ command: process.execPath, args: [hostScript] });
const ws = 'ws-cloud-native';
const room = { kind: 'loro_doc' as const, id: 'session-cloud-1' };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length)
    await cleanup
      .pop()?.()
      .catch(() => {});
});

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

    // 1. Meta write on device A -> arrives on device B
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

    // 2. Named Flock write on device A -> arrives on device B
    const wfId = nativeFlockDocIds(ws)[0]!;
    const flockA = new Flock();
    flockA.put(['setting', 'theme'], 'solar');
    await commitFlockPayloads(connA.client, ws, wfId, [flockA.exportFile()]);

    // 3. LoroDoc write on device A -> cold-pulled on device B
    await createDocRoom(connA.client, ws, room.id);
    const docA = new LoroDoc();
    const history = docA.getList('history');
    const turn = history.insertContainer(0, new LoroMap());
    turn.set('id', 'turn-1');
    turn.set('role', 'user');
    docA.commit();
    await commitDocUpdates(connA.client, ws, room.id, [docA.export({ mode: 'update' })]);

    await connA.client.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID);

    // Wait for device B to receive Meta, wf Flock, and cold-pull Session doc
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

    // Offline before first token: remote is not configured yet, pending upload counts 1, retry scheduled
    expect(await nativeRemoteReady(conn.client, ws)).toBe(false);
    expect(await nativeCloudPendingUpload(dir, ws, async () => conn)).toBeGreaterThan(0);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.delayMs).toBe(1_000);

    // Local edits made while offline still enqueue to outbox
    expect(nativeLocalImportOptions(conn.client, ws)).toEqual({ enqueueOutbox: true });
    await createDocRoom(conn.client, ws, room.id);
    const doc = new LoroDoc();
    doc.getMap('session').set('title', 'Written Offline');
    doc.commit();
    await commitDocUpdates(conn.client, ws, room.id, [doc.export({ mode: 'update' })]);

    // Come online and trigger retry
    online = true;
    retries[0]!.retry();
    await waitFor(() => nativeRemoteReady(conn.client, ws));
    await conn.client.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID);
    await waitFor(async () => (await nativeCloudPendingUpload(dir, ws, async () => conn)) === 0);

    // Second device pulls the offline edit from the server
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
});
