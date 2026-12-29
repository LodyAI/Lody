import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Result, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { META_ROOM, RepoRpcError } from '@loro-dev/loro-repo-client';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import { Bytes, type DeviceKeySigner } from '@lody/e2ee-core/protocol';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { makeRoostTestLedger } from '../../../../packages/e2ee-core/test/ledger-devices';
import { wasmP384Key } from '../../../../packages/e2ee-core/src/internal/crypto/pq-signature-wasm';
import { Identity, StoreError } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import {
  getLoroSessionHistoryStreamId,
  getMachineRoomId,
  getSessionRoomId,
  MACHINE_PROTOCOL_CAPABILITIES,
  SESSION_HISTORY_PROTOCOL_VERSION,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { encryptedRoostHistoryRoom } from '@lody/shared/workspace-streams-content';
import {
  connectNativeRepo,
  existingNativeRepoConnection,
  isLegacyRoomPublished,
  nativeNamespaceRemote,
  nativeRepoDataDir,
  nativeSupportsRoost,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceReceiveHalted,
  setNativeNamespaceRemote,
  withNativeRoostRoute,
  type NativeRoostRepoClient,
} from '@lody/shared/node/native-repo';
import {
  attachNativeCloudWorkspace,
  NATIVE_CLOUD_REMOTE_ID,
} from '@lody/shared/node/native-cloud-workspace';
import {
  attachNativeEncryptedWorkspace,
  finishNativeWipe,
  NATIVE_CONTENT_REMOTE_ID,
  nativeLocalIdentities,
  nativePendingWipeMarker,
} from '@lody/shared/node/native-encrypted-workspace';
import { createCloudStreamsTokenPort } from '@/lib/cloud-cli-port';
import { createCommandSessionHistoryFactory, type AuthContext } from '@/lib/command-runtime';
import { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import { applyLocalPlatformEnv } from '@/lib/cli-platform';
import { getDefaultLogger, type Logger } from '@/utils/logger';
import { bindTestPresenceApplication } from '../../tests/presence-application-fixture';
import {
  RepoRoostNativeClient,
  createNativeRoostSessionBackendFactory,
  createNativeRoostSessionServices,
  guardRemoteEncryptedNativeRoostServices,
} from './roost-native-repo-adapter';
import { nativeRoostOwnerFromLegacySeed } from '@lody/shared/node/native-roost-client';
import { describeRoostHistoryFailure } from './roost-history-diagnostics';
import { encodeRoostContentText } from './roost-history-port';
import { RoostStreamsSyncLegacy } from './roost-streams-sync';
import { RoostRemoteReadSyncLegacy, roostRemoteLocalStreamId } from './roost-remote-read-sync';
import { createDaemonRemoteRoostSessionHistoryFactory } from './roost-remote-session';
import {
  createSessionBackend,
  routeRemoteOwnedSessionHistory,
  type SessionBackendFactory,
} from './session-backend';

const hostScript = fileURLToPath(
  new URL('../../../../packages/shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
);
const launcher = () => ({ command: process.execPath, args: [hostScript] });

const silentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => silentLogger(),
  close: async () => {},
});

const cleanups: Array<() => Promise<unknown>> = [];
let activePresence: ReturnType<typeof bindTestPresenceApplication> | null = null;
function ensureTestPresence(logger: Logger): void {
  if (activePresence) return;
  activePresence = bindTestPresenceApplication(logger);
}
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
  if (activePresence) {
    const presence = activePresence;
    activePresence = null;
    await presence.closeLegacy().catch(() => undefined);
  }
});

async function readHostPid(dataDir: string): Promise<number> {
  const raw = JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as { pid: number };
  return raw.pid;
}

const namespaceFilePath = (dataDir: string, workspaceId: string): string =>
  join(dataDir, 'namespaces', `ns_${Buffer.from(workspaceId).toString('hex')}.sqlite3`);

async function openRealNativeHost(tag: string): Promise<{
  readonly dataDir: string;
  readonly client: NativeRoostRepoClient;
  readonly close: () => Promise<void>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), `lody-roost-native-${tag}-`));
  const connection = await connectNativeRepo({ dataDir, launcher });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const pid = await readHostPid(dataDir).catch(() => undefined);
    await connection.close().catch(() => undefined);
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  };
  cleanups.push(close);
  expect(await nativeSupportsRoost(connection.client)).toBe(true);
  return { dataDir, client: connection.client as NativeRoostRepoClient, close };
}

async function startRealStreamsServer(buckets: readonly string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'lody-roost-riverrun-'));
  const dbPath = join(dir, 'riverrun.sqlite');
  const server = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    protocol: 'http1',
  });
  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    await server.close();
  };
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(closeServer);
  for (const bucket of buckets) {
    const res = await fetch(`${server.baseUrl}/ds/${bucket}`, { method: 'PUT' });
    expect(res.ok || res.status === 409).toBe(true);
  }
  return { baseUrl: server.baseUrl as string, dbPath, closeServer };
}

async function startRecordingProxy(targetBaseUrl: string) {
  const upstream = new URL(targetBaseUrl);
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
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
  server.on('upgrade', (req, socket, head) => {
    paths.push(`WS ${req.url ?? '/'}`);
    const upstreamSocket = connect(Number(upstream.port), upstream.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  );
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    paths,
  };
}

/** Opens a real LoroDocumentManager backed by an isolated temp LODY_DATA_DIR. */
async function openRealManager(
  workspaceId: WorkspaceId,
  options?: { readonly sessionHistoryFactory?: SessionBackendFactory }
): Promise<{ readonly manager: LoroDocumentManager }> {
  const prevEnv = { ...process.env };
  const tempDir = await mkdtemp(join(tmpdir(), 'lody-roost-docmgr-'));
  const logger = silentLogger();
  ensureTestPresence(logger);
  delete process.env.LODY_NATIVE_WORKSPACE_META;
  delete process.env.LODY_NATIVE_E2EE;
  process.env.LODY_PLATFORM = 'local';
  process.env.LODY_DATA_DIR = join(tempDir, '.lody-oss');
  applyLocalPlatformEnv();

  let manager: LoroDocumentManager | undefined;
  cleanups.push(async () => {
    if (manager) await manager.cleanUp({ fast: false, preserveSessionStatus: true });
    await rm(tempDir, { recursive: true, force: true });
  });

  try {
    manager = await LoroDocumentManager.create(workspaceId, 'user-real-test', logger, {
      attachRemoteOnCreate: false,
      attachCloudEphemeralSinks: false,
      streamsTokens: null,
      cloudBilling: null,
      sessionHistoryFactory: options?.sessionHistoryFactory,
    });
    return { manager };
  } finally {
    process.env = prevEnv;
  }
}

const canonicalJson = (value: unknown): string => encodeRoostContentText(value);

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function fillSeed(n: number): Uint8Array {
  const out = new Uint8Array(32).fill(n > 255 ? 0xa5 : n);
  if (n > 255) new DataView(out.buffer).setUint32(0, n);
  return out;
}

describe('Slice 1 zero-mock native Roost adapter (real NAPI host + real LoroDocumentManager/SessionDocument + real sqlite-riverrun + real E2EE)', () => {
  it('covers primitives, raw_json readValue/readText on literal $bytes/$esc, >1001 index pagination, diagnostics, and real SessionDocument RoostSessionBackend lifecycle', async () => {
    const host = await openRealNativeHost('primitives');
    const workspaceId = 'ws-native-prim' as WorkspaceId;
    const sessionId = 'session-prim-1' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const seed = new Uint8Array(32).fill(0x21);
    const adapter = new RepoRoostNativeClient(
      host.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(seed)
    );
    cleanups.push(() => adapter.closeAsync());

    const withRoost = withNativeRoostRoute(workspaceId, [], true);
    expect(withRoost).toEqual([
      {
        kind: 'roost_stream',
        stripPrefix: `${workspaceId}:sh:`,
        streamId: `${workspaceId}:sh:{rest}`,
        rejectRestContains: ':',
      },
    ]);
    expect(withNativeRoostRoute(workspaceId, withRoost, false)).toEqual([]);

    const events: Array<{ cursor: bigint | null; indexChange: boolean }> = [];
    const unsub = adapter.onChanges(streamId, (cursor, indexChange) => {
      events.push({ cursor, indexChange });
    });
    cleanups.push(async () => unsub());

    const stream = adapter.stream(streamId);
    const onceKey = new TextEncoder().encode('atomic-once-key-1');
    const onceContent = JSON.stringify({
      msg: 'first-turn',
      literalBytes: { $bytes: 'not-binary-sentinel' },
      literalEsc: { $esc: 'not-escape-sentinel' },
      escapedWrapper: { $esc: { $esc: 'raw-escaped-text-payload' } },
      bigIntLike: '9007199254740993',
    });
    const firstCreate = await stream.createOnce(onceKey, [], onceContent);
    expect(firstCreate.created).toBe(true);
    await waitForCondition(() => events.some((e) => e.cursor !== null && e.cursor >= 1n));

    const replayCreate = await stream.createOnce(onceKey, [], onceContent);
    expect(replayCreate.created).toBe(false);
    expect(Buffer.from(replayCreate.turnId).toString('hex')).toBe(
      Buffer.from(firstCreate.turnId).toString('hex')
    );
    await expect(
      stream.createOnce(onceKey, [], JSON.stringify({ msg: 'conflicting-content' }))
    ).rejects.toSatisfy((err: unknown) => err instanceof StoreError && err.code === 'conflict');

    const rawBytesField = await stream.readValue(firstCreate.turnId, [{ key: 'literalBytes' }]);
    expect(JSON.parse(rawBytesField.contentJson)).toEqual({ $bytes: 'not-binary-sentinel' });
    const rawEscField = await stream.readValue(firstCreate.turnId, [{ key: 'literalEsc' }]);
    expect(JSON.parse(rawEscField.contentJson)).toEqual({ $esc: 'not-escape-sentinel' });
    const rawEscText = await stream.readText(
      firstCreate.turnId,
      [{ key: 'literalEsc' }, { key: '$esc' }],
      0n,
      BigInt('not-escape-sentinel'.length)
    );
    expect(rawEscText.text).toBe('not-escape-sentinel');
    const rawNestedEscText = await stream.readText(
      firstCreate.turnId,
      [{ key: 'escapedWrapper' }, { key: '$esc' }, { key: '$esc' }],
      0n,
      BigInt('raw-escaped-text-payload'.length)
    );
    expect(rawNestedEscText.text).toBe('raw-escaped-text-payload');

    expect((await stream.exportUpdates(firstCreate.turnId, 0n, 0n)).byteLength).toBe(0);

    const totalKeys = 1050;
    const indexPuts = Array.from({ length: totalKeys }, (_, i) => ({
      table: 'lody_test_idx',
      key: new TextEncoder().encode(`k-${String(i).padStart(4, '0')}`),
      value: new TextEncoder().encode(`v-${i}`),
    }));
    await stream.writeBatch([], { indexPuts: indexPuts.slice(0, 600) });
    await stream.writeBatch([], { indexPuts: indexPuts.slice(600) });
    const fwd = await stream.scanIndex('lody_test_idx', new Uint8Array(), BigInt(totalKeys + 10));
    expect(fwd).toHaveLength(totalKeys);
    expect(new TextDecoder().decode(fwd[0]!.key)).toBe('k-0000');
    expect(new TextDecoder().decode(fwd.at(-1)!.key)).toBe('k-1049');
    const rev = await stream.scanIndexReverse('lody_test_idx', null, BigInt(totalKeys + 10));
    expect(rev).toHaveLength(totalKeys);
    expect(new TextDecoder().decode(rev[0]!.key)).toBe('k-1049');
    expect(new TextDecoder().decode(rev.at(-1)!.key)).toBe('k-0000');
    const atomicRead = await stream.readIndex(
      indexPuts.slice(0, 1001).map(({ table, key }) => ({ table, key }))
    );
    expect(atomicRead).toHaveLength(1001);
    expect(new TextDecoder().decode(atomicRead[1000]!)).toBe('v-1000');

    await expect(stream.writeBatch([], { expectedEventCursor: 999_999n })).rejects.toSatisfy(
      (err: unknown) => {
        if (!(err instanceof StoreError) || err.code !== 'stale') return false;
        const desc = describeRoostHistoryFailure(err, { stage: 'write', sessionId });
        return typeof desc === 'string' && desc.includes('code=stale');
      }
    );
    await expect(stream.readTurnHeader(new Uint8Array(15))).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof StoreError) || err.code !== 'invalid') return false;
      const desc = describeRoostHistoryFailure(err, { stage: 'read', sessionId });
      return typeof desc === 'string' && desc.includes('code=invalid');
    });
    expect(
      describeRoostHistoryFailure(new RepoRpcError('storage', 'disk full'), {
        stage: 'read',
        sessionId,
      })
    ).toContain('code=storage');

    const factory = createNativeRoostSessionBackendFactory(() => ({
      client: host.client,
      workspaceId,
      adapter,
    }));
    const { manager } = await openRealManager(workspaceId, { sessionHistoryFactory: factory });
    const realSessionId = await manager.createSession('machine-local', 'builtin', 'claude');
    const realSessionDoc = await manager.getOrCreateSessionDoc(realSessionId, {
      skipAutoRead: true,
    });
    const backend = await factory(realSessionDoc, { historyBackend: 'roost' });
    cleanups.push(async () => backend.dispose?.());
    await backend.initialize({ skipAutoRead: true });
    await backend.appendUserTurn({
      id: 'u1',
      role: 'user',
      timestamp: '2026-12-07T00:00:00.000Z',
      status: 'pending',
      items: [{ type: 'text', text: 'hello real session doc' }],
      fileDiff: [],
    });
    await backend.openAssistantTurn({
      turnId: 'a1',
      userTurnId: 'u1',
      timestamp: '2026-12-07T00:00:01.000Z',
    });
    await backend.applyAgentBatch({
      targetAssistantEntryId: 'a1',
      entryBound: true,
      contents: [{ type: 'text', text: 'world real session doc' }],
    });
    await backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'a1',
      endedAt: 1700000001500,
    });
    const replaced = await backend.replaceEditableTail({
      expectedUserTurnId: 'u1',
      expectedForkTurnId: undefined,
      operationId: 'op-local-edit',
      replacement: {
        id: 'u1-edited',
        role: 'user',
        timestamp: '2026-12-07T00:00:02.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'edited real session doc' }],
        fileDiff: [],
      },
    });
    expect(replaced.status).toBe('accepted');
    expect((await backend.readHistory()).map((r) => r.id)).toEqual(['u1-edited']);

    let writeAllowed = false;
    const rawServices = await createNativeRoostSessionServices(realSessionDoc, {
      client: host.client,
      workspaceId,
      adapter,
    });
    cleanups.push(async () => rawServices.dispose?.());
    const guarded = guardRemoteEncryptedNativeRoostServices(rawServices, async () => {
      if (!writeAllowed) throw new Error('remote_encrypted_write_denied');
    });
    const snap = await guarded.sessionData.snapshots.capture();
    await expect(guarded.sessionData.snapshots.copyFrom(snap, [])).rejects.toThrow(
      'remote_encrypted_write_denied'
    );
    await expect(
      guarded.sessionData.commands.appendTurn({
        id: 'blocked-turn',
        role: 'user',
        timestamp: '2026-12-07T00:00:03.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'should be blocked' }],
        fileDiff: [],
      })
    ).rejects.toThrow('remote_encrypted_write_denied');
    await expect(guarded.setPlan([])).rejects.toThrow('remote_encrypted_write_denied');
    expect(guarded.agentWrites.markTurnSeen('u1-edited')).toBe(false);
    writeAllowed = true;
    await expect(guarded.setPlan([])).resolves.toBeUndefined();
  }, 45_000);

  it('races onChanges releaseHandle against in-flight open(), awaits in-flight ensureRoom before purge, and recovers cleanly across real SIGTERM restarts', async () => {
    const host = await openRealNativeHost('races');
    const workspaceId = 'ws-native-races' as WorkspaceId;
    const seed = new Uint8Array(32).fill(0x29);
    const adapter = new RepoRoostNativeClient(
      host.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(seed)
    );
    cleanups.push(() => adapter.closeAsync());

    for (let i = 0; i < 6; i += 1) {
      const raceStreamId = getLoroSessionHistoryStreamId(
        workspaceId,
        `session-race-${i}` as SessionId
      );
      const unsub1 = adapter.onChanges(raceStreamId, () => {});
      const unsub2 = adapter.onChanges(raceStreamId, () => {});
      const ensureRead = adapter
        .stream(raceStreamId)
        .latestTurnHeaders(1n)
        .catch(() => []);
      if (i % 2 === 0) {
        await setNativeNamespaceReceiveHalted(host.client, workspaceId, true);
        await setNativeNamespaceReceiveHalted(host.client, workspaceId, false);
      }
      unsub1();
      const purgeResult = await adapter.purgeStream(raceStreamId);
      expect(purgeResult.scrubbed).toBe(true);
      unsub2();
      await ensureRead;
    }

    const liveStreamId = getLoroSessionHistoryStreamId(workspaceId, 'session-crash' as SessionId);
    const events: Array<{ cursor: bigint | null; indexChange: boolean }> = [];
    const unsubLive = adapter.onChanges(liveStreamId, (cursor, indexChange) => {
      events.push({ cursor, indexChange });
    });
    cleanups.push(async () => unsubLive());
    const liveStream = adapter.stream(liveStreamId);
    await liveStream.create([], JSON.stringify({ msg: 'pre-crash' }));
    await waitForCondition(() => events.some((e) => e.cursor !== null && e.cursor >= 1n));

    const pid1 = await readHostPid(host.dataDir);
    const resetsBefore = events.filter((e) => e.cursor === null).length;
    process.kill(pid1, 'SIGTERM');
    await waitForCondition(async () => {
      const pidNow = await readHostPid(host.dataDir).catch(() => pid1);
      return pidNow !== pid1 && host.client.connectionState === 'connected';
    });
    await waitForCondition(() => events.filter((e) => e.cursor === null).length > resetsBefore);
    const countBefore = events.length;
    await liveStream.create([], JSON.stringify({ msg: 'post-crash' }));
    await waitForCondition(() => events.length > countBefore);

    const purged = await adapter.purgeStream(liveStreamId);
    expect(purged.scrubbed).toBe(true);
    const pid2 = await readHostPid(host.dataDir);
    process.kill(pid2, 'SIGTERM');
    await waitForCondition(async () => {
      const pidNow = await readHostPid(host.dataDir).catch(() => pid2);
      return pidNow !== pid2 && host.client.connectionState === 'connected';
    });
    expect((await host.client.engineInfo()).capabilities).toContain('roost_sync');
  }, 45_000);

  it('syncs full plaintext cloud sessions forward over real sqlite-riverrun and enforces syncStream fail-closed boundaries', async () => {
    const streams = await startRealStreamsServer(['lody']);
    const hostA = await openRealNativeHost('cloud-a');
    const hostB = await openRealNativeHost('cloud-b');
    const workspaceId = 'ws-cloud-roost' as WorkspaceId;

    const attachCloud = (client: NativeRoostRepoClient) =>
      attachNativeCloudWorkspace({
        client,
        workspaceId,
        streamsToken: async () => ({
          token: 'cloud-tok',
          expiresIn: 600,
          gatewayBaseUrl: streams.baseUrl,
          bucketId: 'lody',
        }),
        webSocket: false,
      });
    const cloudA = await attachCloud(hostA.client);
    const cloudB = await attachCloud(hostB.client);
    cleanups.push(async () => {
      cloudA.close();
      cloudB.close();
    });

    const adapterA = new RepoRoostNativeClient(
      hostA.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x31))
    );
    const adapterB = new RepoRoostNativeClient(
      hostB.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x32))
    );
    cleanups.push(() => adapterA.closeAsync());
    cleanups.push(() => adapterB.closeAsync());

    const { manager: mgrA } = await openRealManager(workspaceId);
    const sessionId = await mgrA.createSession('machine-a', 'builtin', 'claude');
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const docA = await mgrA.getOrCreateSessionDoc(sessionId, { skipAutoRead: true });
    const servicesA = await createNativeRoostSessionServices(docA, {
      client: hostA.client,
      workspaceId,
      adapter: adapterA,
    });
    cleanups.push(async () => servicesA.dispose?.());

    const bigBody = 'X'.repeat(520 * 1024);
    const mediumBody = 'M'.repeat(24 * 1024);
    const totalTurns = 14;
    for (let i = 0; i < totalTurns; i += 1) {
      await servicesA.sessionData.commands.appendTurn({
        id: `u-${i}`,
        role: 'user',
        timestamp: new Date(1700000000000 + i * 1000).toISOString(),
        status: 'handled',
        items: [{ type: 'text', text: i === 2 ? `BIG:${bigBody}` : `turn-${i}:${mediumBody}` }],
        fileDiff: [],
      });
    }
    expect(await servicesA.waitUntilSynced!({ timeoutMs: 15_000 })).toBe(true);

    const nonPrefixImport = await servicesA.sessionData.commands.applyHistoryImport({
      mode: 'resolve-conflict',
      externalHistory: {
        provider: 'codex',
        externalSessionId: 'ext-1',
        status: 'sync_conflict',
        importedTurnCount: 1,
        replayDigest: 'digest-old',
        hashVersion: 2,
        importedTurnHashes: ['h-old-0'],
        lastSyncedAt: '2026-12-07T00:04:00.000Z',
      },
      replay: {
        hashVersion: 2,
        replayDigest: 'digest-non-prefix-cloud',
        turnHashes: ['h-different'],
        history: [
          {
            id: 'u-rewritten',
            role: 'user',
            timestamp: '2026-12-07T00:05:00.000Z',
            status: 'handled',
            items: [{ type: 'text', text: 'non-prefix rewrite blocked on cloud' }],
            fileDiff: [],
          },
        ],
        droppedNotifications: 0,
      },
    });
    expect(nonPrefixImport.status).toBe('rejected');
    expect(
      nonPrefixImport.status === 'rejected' &&
        'issues' in nonPrefixImport.reason &&
        nonPrefixImport.reason.issues.some(
          (issue) => issue.code === 'synced_generation_rotation_unsupported'
        )
    ).toBe(true);

    expect(await adapterB.syncStream(streamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(true);
    const fullHeadersB = await adapterB.stream(streamId).latestTurnHeaders(50n);
    expect(fullHeadersB.length).toBeGreaterThanOrEqual(totalTurns);

    setNativeNamespaceRemote(hostA.client, workspaceId, undefined);
    setNativeNamespaceCloudSynced(hostA.client, workspaceId, true);
    expect(await adapterA.syncStream(streamId, { timeoutMs: 2_000 })).toBe(false);
    expect((await servicesA.sessionData.history.readAll()).length).toBe(totalTurns);

    setNativeNamespaceRemote(hostA.client, workspaceId, NATIVE_CLOUD_REMOTE_ID);
    await hostA.client.configureRemote(workspaceId, {
      remote_id: NATIVE_CLOUD_REMOTE_ID,
      base_url: streams.baseUrl,
      bucket: 'lody',
      encrypted: false,
      paused: true,
      routes: withNativeRoostRoute(workspaceId, [], true),
    });
    expect(await adapterA.syncStream(streamId, { timeoutMs: 5_000 })).toBe(false);
  }, 45_000);

  it('enforces E2EE halt/resume, wipe non-resurrection with zero plaintext in riverrun, and cross-interops native content-v1 <-> @lody/e2ee-core over lody-ec only', async () => {
    const streams = await startRealStreamsServer(['lody', 'lody-ec']);
    const proxy = await startRecordingProxy(streams.baseUrl);
    const hostNative = await openRealNativeHost('e2ee-native');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-e2ee-interop-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const workspaceId = 'ws-e2ee-interop' as WorkspaceId;
    const epochKeyBytes = new Uint8Array(32).fill(0x5a);
    const { owner, peer, genesis, ledger } = await Effect.runPromise(
      makeRoostTestLedger(21, epochKeyBytes, 22)
    );
    const ownerP384 = wasmP384Key(fillSeed(21), 'device')!;
    const genesisBytes = genesis.toBytes();
    const genesisHex = Buffer.from(genesisBytes).toString('hex');
    const nativeWriter = `machine:${Buffer.from(owner.raw).toString('hex')}`;

    const admittedDevices = [
      { deviceId: owner.deviceId.toBytes(), publicKey: owner.bundle.signingPublicKey },
      { deviceId: peer!.deviceId.toBytes(), publicKey: peer!.bundle.signingPublicKey },
    ];

    const e2eeHandle = await attachNativeEncryptedWorkspace({
      client: hostNative.client,
      workspaceId,
      genesisHash: genesisHex,
      writer: nativeWriter,
      contentToken: async () => ({
        token: 'e2ee-tok',
        bucketId: 'lody-ec',
        gatewayBaseUrl: proxy.baseUrl,
        expiresIn: 600,
      }),
      syncKeyring: async () => {
        await hostNative.client.keyringConfigure(workspaceId, genesisBytes, {
          contentVersion: 1,
        });
        await hostNative.client.keyringAdmitDevices(workspaceId, admittedDevices);
        await hostNative.client.keyringInstallEpoch(workspaceId, 0, epochKeyBytes);
        await hostNative.client.keyringSetDeviceSigner(
          workspaceId,
          nativeWriter,
          owner.deviceId.toBytes(),
          ownerP384.pkcs8
        );
        await hostNative.client.keyringSetSealEpoch(workspaceId, 0);
        return { mayWrite: true };
      },
      pendingWipe: nativePendingWipeMarker(hostNative.dataDir, workspaceId),
      identities: nativeLocalIdentities(hostNative.dataDir, workspaceId),
      webSocket: false,
    });
    cleanups.push(async () => e2eeHandle.close());

    await waitForCondition(
      () => nativeNamespaceRemote(hostNative.client, workspaceId) !== undefined
    );

    const nativeRoostSeed = new Uint8Array(32).fill(0x61);
    const nativeAdapter = new RepoRoostNativeClient(
      hostNative.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(nativeRoostSeed)
    );
    cleanups.push(() => nativeAdapter.closeAsync());

    const nativeFactory = createNativeRoostSessionBackendFactory(() => ({
      client: hostNative.client,
      workspaceId,
      adapter: nativeAdapter,
    }));
    const { manager } = await openRealManager(workspaceId, {
      sessionHistoryFactory: nativeFactory,
    });
    const sessionId = await manager.createSession(
      'machine-owner' as MachineId,
      'builtin',
      'claude'
    );
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const nativeDoc = await manager.getOrCreateSessionDoc(sessionId, { skipAutoRead: true });
    const nativeBackend = await nativeFactory(nativeDoc, { historyBackend: 'roost' });
    cleanups.push(async () => nativeBackend.dispose?.());
    await nativeBackend.initialize({ skipAutoRead: true });

    const secretFromNative = 'TOP_SECRET_NATIVE_E2EE_PAYLOAD_987654';
    await nativeBackend.appendUserTurn({
      id: 'u-native-secret',
      role: 'user',
      timestamp: '2026-12-07T01:00:00.000Z',
      status: 'pending',
      items: [{ type: 'text', text: secretFromNative }],
      fileDiff: [],
    });
    expect(await nativeAdapter.syncStream(streamId, { timeoutMs: 15_000 })).toBe(true);

    const scope = Effect.runSync(Scope.make());
    cleanups.push(() => Effect.runPromise(Scope.close(scope, undefined as never)));
    const makeJsProvider = (signer: DeviceKeySigner): PayloadProtectionProvider => {
      const descriptor = encryptedRoostHistoryRoom(workspaceId, sessionId);
      const binding = Effect.runSync(
        makeStreamsUpdateBinding({
          genesis,
          resource: descriptor.resource,
          model: descriptor.model,
          writeEpoch: 0,
          signer,
          ledger,
          readEpochKey: (epoch) =>
            epoch === 0
              ? Effect.succeed(Result.getOrThrow(Bytes.epochKey(epochKeyBytes.slice())))
              : Effect.fail(new Error('missing-key')),
        }).pipe(Scope.provide(scope))
      );
      return {
        maxSealOverheadBytes: 4096,
        seal: (request) => Effect.runPromise(binding.seal(request)),
        open: (request) => Effect.runPromise(binding.open(request)),
      };
    };
    const peerProvider = makeJsProvider(peer!.ledgerSigner);
    const remoteReadDb = join(workDir, 'peer-remote-read.sqlite3');
    const peerRemoteRead = new RoostRemoteReadSyncLegacy({
      workspaceId,
      streamsBaseUrl: proxy.baseUrl,
      bucketId: 'lody-ec',
      payloadProtection: { resolveProvider: () => peerProvider },
      dbPath: remoteReadDb,
      webSocketEnabled: false,
      auth: () => Effect.succeed('e2ee-tok'),
      logger: getDefaultLogger(),
    });
    cleanups.push(() => peerRemoteRead.close());

    expect(await peerRemoteRead.syncSession(sessionId, { timeoutMs: 15_000 })).toBe(true);
    const peerReaderClient = new RoostNativeClient({
      dbPath: remoteReadDb,
      owner: Identity.fromLegacySeed(new Uint8Array(32).fill(0x62)).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await peerReaderClient.ready;
    try {
      const peerHeaders = await peerReaderClient
        .stream(roostRemoteLocalStreamId(workspaceId, sessionId))
        .latestTurnHeaders(10n);
      expect(peerHeaders.length).toBeGreaterThanOrEqual(1);
      const turns = await peerReaderClient
        .stream(roostRemoteLocalStreamId(workspaceId, sessionId))
        .readTurns(peerHeaders.map((h) => h.turnId));
      const allJson = turns.map((t) => (t.kind === 'found' ? t.turn.contentJson : '')).join('\n');
      expect(allJson).toContain(secretFromNative);
    } finally {
      await peerReaderClient.close();
    }

    const secretFromJsPeer = 'TOP_SECRET_JS_PEER_E2EE_PAYLOAD_123456';
    const peerWriteDb = join(workDir, 'peer-write.sqlite3');
    const peerWriteSeed = new Uint8Array(32).fill(0x63);
    const peerWriteClient = new RoostNativeClient({
      dbPath: peerWriteDb,
      owner: Identity.fromLegacySeed(peerWriteSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await peerWriteClient.ready;
    const peerSync = new RoostStreamsSyncLegacy({
      workspaceId,
      streamsBaseUrl: proxy.baseUrl,
      bucketId: 'lody-ec',
      payloadProtection: { resolveProvider: () => peerProvider },
      acquireOwner: async () => ({
        client: peerWriteClient,
        owner: Identity.fromLegacySeed(peerWriteSeed).owner(),
        release: async () => undefined,
      }),
      webSocketEnabled: false,
      auth: () => Effect.succeed('e2ee-tok'),
      isOwned: async () => true,
      isSessionActive: () => true,
      logger: getDefaultLogger(),
    });
    cleanups.push(async () => {
      await peerSync.close();
      await peerWriteClient.close();
    });

    const peerWriteStream = peerWriteClient.stream(streamId);
    const peerCreated = await peerWriteStream.create(
      [],
      canonicalJson({
        type: 'lody.message',
        businessId: 'u-js-peer-secret',
        segmentId: 'primary',
        body: {
          id: 'u-js-peer-secret',
          role: 'user',
          timestamp: '2026-12-07T01:05:00.000Z',
          status: 'pending',
          items: [{ type: 'text', text: secretFromJsPeer }],
          fileDiff: [],
        },
      })
    );
    const peerTurnId = peerCreated.updates[0]!.turnId;
    await peerWriteStream.seal(peerTurnId, 1n);
    expect(await peerSync.syncSession(sessionId, { timeoutMs: 15_000 })).toBe(true);

    expect(await nativeAdapter.syncStream(streamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(
      true
    );
    const nativePeerTurn = await nativeAdapter.stream(streamId).readTurn(peerTurnId);
    expect(nativePeerTurn.kind).toBe('found');
    if (nativePeerTurn.kind === 'found') {
      expect(nativePeerTurn.turn.contentJson).toContain(secretFromJsPeer);
    }

    expect(proxy.paths.some((p) => p.includes('/ds/lody-ec/'))).toBe(true);
    expect(proxy.paths.some((p) => /\/ds\/lody(\/|\?|$)/.test(p))).toBe(false);
    const riverrunBytes = await readFile(streams.dbPath);
    expect(riverrunBytes.includes(Buffer.from(secretFromNative))).toBe(false);
    expect(riverrunBytes.includes(Buffer.from(secretFromJsPeer))).toBe(false);

    const unsubHalt = nativeAdapter.onChanges(streamId, () => {});
    cleanups.push(async () => unsubHalt());

    await e2eeHandle.setHalted(true);
    expect(await nativeAdapter.syncStream(streamId, { timeoutMs: 2_000 })).toBe(false);
    await expect(nativeAdapter.stream(streamId).latestTurnHeaders(5n)).rejects.toSatisfy(
      (err: unknown) => err instanceof StoreError && err.code === 'closed'
    );

    await e2eeHandle.setHalted(false);
    await waitForCondition(
      () => nativeNamespaceRemote(hostNative.client, workspaceId) !== undefined
    );
    expect(
      (await nativeAdapter.stream(streamId).latestTurnHeaders(10n)).length
    ).toBeGreaterThanOrEqual(2);

    const nsFile = namespaceFilePath(hostNative.dataDir, workspaceId);
    expect(existsSync(nsFile)).toBe(true);
    await e2eeHandle.wipe();
    await expect(
      nativeAdapter.stream(streamId).create([], JSON.stringify({ afterWipe: true }))
    ).rejects.toSatisfy((err: unknown) => err instanceof StoreError && err.code === 'closed');
    expect(await nativeAdapter.syncStream(streamId, { timeoutMs: 2_000 })).toBe(false);
    expect(existsSync(nsFile)).toBe(false);
  }, 60_000);

  it('isolates unrelated protection-blocked E2EE rooms in syncStream while syncing full healthy sibling rooms forward', async () => {
    const streams = await startRealStreamsServer(['lody-ec']);
    const hostA = await openRealNativeHost('e2ee-containment-a');
    const hostB = await openRealNativeHost('e2ee-containment-b');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-e2ee-containment-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const workspaceId = 'ws-e2ee-containment' as WorkspaceId;
    const epoch0Key = new Uint8Array(32).fill(0x5b);
    const epoch1Key = new Uint8Array(32).fill(0x5c);
    const { owner, peer, genesis } = await Effect.runPromise(
      makeRoostTestLedger(31, epoch0Key, 32)
    );
    const ownerP384 = wasmP384Key(fillSeed(31), 'device')!;
    const peerP384 = wasmP384Key(fillSeed(32), 'device')!;
    const genesisBytes = genesis.toBytes();
    const genesisHex = Buffer.from(genesisBytes).toString('hex');
    const writerA = `machine:${Buffer.from(owner.raw).toString('hex')}`;
    const writerB = `machine:${Buffer.from(peer!.raw).toString('hex')}`;
    const admittedDevices = [
      { deviceId: owner.deviceId.toBytes(), publicKey: owner.bundle.signingPublicKey },
      { deviceId: peer!.deviceId.toBytes(), publicKey: peer!.bundle.signingPublicKey },
    ];

    const attach = (
      host: Awaited<ReturnType<typeof openRealNativeHost>>,
      writer: string,
      deviceId: Uint8Array,
      pkcs8: Uint8Array
    ) =>
      attachNativeEncryptedWorkspace({
        client: host.client,
        workspaceId,
        genesisHash: genesisHex,
        writer,
        contentToken: async () => ({
          token: 'e2ee-tok',
          bucketId: 'lody-ec',
          gatewayBaseUrl: streams.baseUrl,
          expiresIn: 600,
        }),
        syncKeyring: async () => {
          await host.client.keyringConfigure(workspaceId, genesisBytes, { contentVersion: 1 });
          await host.client.keyringAdmitDevices(workspaceId, admittedDevices);
          await host.client.keyringInstallEpoch(workspaceId, 0, epoch0Key);
          await host.client.keyringSetDeviceSigner(workspaceId, writer, deviceId, pkcs8);
          await host.client.keyringSetSealEpoch(workspaceId, 0);
          return { mayWrite: true };
        },
        pendingWipe: nativePendingWipeMarker(host.dataDir, workspaceId),
        identities: nativeLocalIdentities(host.dataDir, workspaceId),
        webSocket: false,
      });

    const handleA = await attach(hostA, writerA, owner.deviceId.toBytes(), ownerP384.pkcs8);
    const handleB = await attach(hostB, writerB, peer!.deviceId.toBytes(), peerP384.pkcs8);
    cleanups.push(async () => {
      handleA.close();
      handleB.close();
    });
    await waitForCondition(() => nativeNamespaceRemote(hostA.client, workspaceId) !== undefined);
    await waitForCondition(() => nativeNamespaceRemote(hostB.client, workspaceId) !== undefined);

    const adapterA = new RepoRoostNativeClient(
      hostA.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(fillSeed(41))
    );
    const adapterB = new RepoRoostNativeClient(
      hostB.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(fillSeed(42))
    );
    cleanups.push(() => adapterA.closeAsync());
    cleanups.push(() => adapterB.closeAsync());

    const blockedSessionId = 'sess-epoch1-blocked' as SessionId;
    const blockedStreamId = getLoroSessionHistoryStreamId(workspaceId, blockedSessionId);
    await hostB.client.keyringInstallEpoch(workspaceId, 1, epoch1Key);
    await hostB.client.keyringSetSealEpoch(workspaceId, 1);
    const blockedPeerCreate = await adapterB
      .stream(blockedStreamId)
      .create([], JSON.stringify({ secretEpoch1: true }));
    await adapterB.stream(blockedStreamId).seal(blockedPeerCreate.updates[0]!.turnId, 1n);
    expect(await adapterB.syncStream(blockedStreamId, { timeoutMs: 15_000 })).toBe(true);
    await hostB.client.keyringSetSealEpoch(workspaceId, 0);

    const sealBlockedRoom = {
      kind: 'roost_stream' as const,
      id: getLoroSessionHistoryStreamId(workspaceId, 'sess-seal-blocked' as SessionId),
    };
    await hostA.client.createRoom(workspaceId, sealBlockedRoom, 'encrypted');
    await hostA.client.keyringSetDeviceSigner(
      workspaceId,
      'other-temp-writer',
      peer!.deviceId.toBytes(),
      peerP384.pkcs8
    );
    await hostA.client.keyringHoldSealing(workspaceId, 'other-temp-writer');
    await hostA.client.roostWriteBatch(
      workspaceId,
      sealBlockedRoom,
      { ownerId: fillSeed(44) },
      [{ kind: 'create', contentJson: JSON.stringify({ unrelatedSealBlock: true }) }],
      { writer: 'other-temp-writer' }
    );

    expect(await adapterA.syncStream(blockedStreamId, { pullOnly: true, timeoutMs: 10_000 })).toBe(
      false
    );
    expect(await adapterA.syncStream(blockedStreamId, { timeoutMs: 10_000 })).toBe(false);
    const statuses = await hostA.client.getRemoteStatus(workspaceId, NATIVE_CONTENT_REMOTE_ID);
    expect(statuses.some((s) => s.health === 'protection_blocked')).toBe(true);

    const healthySessionId = 'sess-healthy-sibling' as SessionId;
    const healthyStreamId = getLoroSessionHistoryStreamId(workspaceId, healthySessionId);
    const totalHealthyTurns = 6;
    let prev: { id: Uint8Array; hash: Uint8Array } | undefined;
    for (let i = 0; i < totalHealthyTurns; i += 1) {
      const body = i >= 1 && i <= 3 ? randomBytes(120 * 1024).toString('hex') : `small-${i}`;
      const created = await adapterA
        .stream(healthyStreamId)
        .create(prev ? [prev] : [], JSON.stringify({ idx: i, body }));
      const turnId = created.updates[0]!.turnId;
      await adapterA.stream(healthyStreamId).seal(turnId, 1n);
      const header = await adapterA.stream(healthyStreamId).readTurnHeader(turnId);
      expect(header.kind).toBe('found');
      if (header.kind === 'found' && header.turn.sealed) {
        prev = { id: turnId, hash: header.turn.sealed };
      }
      expect(await adapterA.syncStream(healthyStreamId, { timeoutMs: 15_000 })).toBe(true);
    }
    expect(await adapterA.syncStream(healthyStreamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(
      true
    );
    expect(await adapterA.syncStream(sealBlockedRoom.id, { timeoutMs: 10_000 })).toBe(true);

    await hostA.client.keyringHoldSealing(workspaceId, writerA);
    await adapterA
      .stream(sealBlockedRoom.id)
      .create([], JSON.stringify({ ownWriterSealBlock: true }));
    expect(await adapterA.syncStream(sealBlockedRoom.id, { timeoutMs: 10_000 })).toBe(false);

    expect(await adapterB.syncStream(healthyStreamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(
      true
    );
    const fullHeadersB = await adapterB.stream(healthyStreamId).latestTurnHeaders(10n);
    expect(fullHeadersB.length).toBeGreaterThanOrEqual(totalHealthyTurns);
  }, 60_000);
});

async function startStreamsTokenServer(gatewayBaseUrl: string) {
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/loro-streams/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'cloud-tok', expiresIn: 600, gatewayBaseUrl }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  );
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function setupNativeCliEnvironment(platform: 'local' | 'cloud', enableE2ee = false) {
  const prevEnv = { ...process.env };
  const tempDir = await mkdtemp(join(tmpdir(), `lody-roost-native-cli-${platform}-`));
  const logger = silentLogger();
  ensureTestPresence(logger);
  process.env.LODY_PLATFORM = platform;
  process.env.LODY_DATA_DIR = join(tempDir, '.lody-oss');
  process.env.LODY_NATIVE_WORKSPACE_META = '1';
  process.env.LODY_LORO_STREAMS_WS_ENABLED = '0';
  process.env.LODY_HTTP_TRANSPORT = 'default';
  if (enableE2ee) process.env.LODY_NATIVE_E2EE = '1';
  else delete process.env.LODY_NATIVE_E2EE;
  if (platform === 'local') applyLocalPlatformEnv();

  const dataDir = nativeRepoDataDir(platform);
  const connection = await connectNativeRepo({ dataDir, launcher });
  expect(await nativeSupportsRoost(connection.client)).toBe(true);

  cleanups.push(async () => {
    await existingNativeRepoConnection(dataDir)
      ?.then((conn) => conn.close())
      .catch(() => undefined);
    const pid = await readHostPid(dataDir).catch(() => undefined);
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    process.env = prevEnv;
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  return {
    tempDir,
    dataDir,
    logger,
    client: connection.client as NativeRoostRepoClient,
  };
}

async function roostRoomExists(
  client: NativeRoostRepoClient,
  workspaceId: WorkspaceId,
  streamId: string
): Promise<boolean> {
  try {
    await client.roostRead(
      workspaceId,
      { kind: 'roost_stream', id: streamId },
      { kind: 'headers', after: '00000000000000000000000000000000', limit: 1 }
    );
    return true;
  } catch (error) {
    if (error instanceof RepoRpcError && error.code === 'room_not_found') return false;
    throw error;
  }
}

describe('Slice 3 zero-mock integration (real LoroDocumentManager + real SessionDocument + real externalDocs + real sqlite-riverrun + real E2EE)', () => {
  it('wires real LoroDocumentManager externalDocs waitUntilSynced, doc-existence-changed purge/resurrection, and daemon remote plaintext delegation without spurious local roost_stream rooms', async () => {
    const streams = await startRealStreamsServer(['lody']);
    const tokenServer = await startStreamsTokenServer(streams.baseUrl);
    const env = await setupNativeCliEnvironment('cloud', false);
    const hostPeer = await openRealNativeHost('slice3-peer');

    const workspaceId = 'ws-slice3-docmgr' as WorkspaceId;
    const localMachineId = 'machine-slice3-local' as MachineId;
    const remoteMachineId = 'machine-slice3-remote' as MachineId;

    const peerCloud = await attachNativeCloudWorkspace({
      client: hostPeer.client,
      workspaceId,
      streamsToken: async () => ({
        token: 'cloud-tok',
        expiresIn: 600,
        gatewayBaseUrl: streams.baseUrl,
        bucketId: 'lody',
      }),
      webSocket: false,
    });
    cleanups.push(async () => peerCloud.close());
    const peerAdapter = new RepoRoostNativeClient(
      hostPeer.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(fillSeed(0x81))
    );
    cleanups.push(() => peerAdapter.closeAsync());

    const remoteSessionId = 'session-remote-plain-1' as SessionId;
    const remoteStreamId = getLoroSessionHistoryStreamId(workspaceId, remoteSessionId);
    {
      const { manager: peerMgr } = await openRealManager(workspaceId);
      const remoteSeedDoc = await peerMgr.getOrCreateSessionDoc(remoteSessionId, {
        skipAutoRead: true,
      });
      const peerServices = await createNativeRoostSessionServices(remoteSeedDoc, {
        client: hostPeer.client,
        workspaceId,
        adapter: peerAdapter,
      });
      await peerServices.sessionData.commands.appendTurn({
        id: 'u-remote-plain-1',
        role: 'user',
        timestamp: '2026-12-08T00:01:00.000Z',
        status: 'handled',
        items: [{ type: 'text', text: 'remote plaintext turn read via ownerHistoryRouter' }],
        fileDiff: [],
      });
      expect(await peerServices.waitUntilSynced!({ timeoutMs: 15_000 })).toBe(true);
      await peerServices.dispose?.();
      await peerMgr.cleanUp({ fast: false, preserveSessionStatus: true });
    }

    const orphanSessionId = 'session-orphan-missing' as SessionId;
    const orphanStreamId = getLoroSessionHistoryStreamId(workspaceId, orphanSessionId);
    await env.client.createRoom(
      workspaceId,
      { kind: 'roost_stream', id: orphanStreamId },
      'plaintext'
    );

    const streamsTokens = createCloudStreamsTokenPort({
      token: 'cli-tok',
      authBaseUrl: tokenServer.baseUrl,
      authSiteUrl: tokenServer.baseUrl,
      logger: env.logger,
    });
    cleanups.push(() => streamsTokens.closeLegacy());

    const auth: AuthContext = {
      token: 'cli-tok',
      userId: 'user-slice3',
      userName: 'Slice 3 User',
      userEmail: 'slice3@example.com',
      machineId: localMachineId,
      machineName: 'local-host',
    };

    let manager!: LoroDocumentManager;
    let ownerHistoryRouterCalls = 0;
    const commandHistoryFactory = createCommandSessionHistoryFactory(
      () => manager,
      auth,
      workspaceId
    );
    const daemonRemoteFactory = routeRemoteOwnedSessionHistory(
      localMachineId,
      createDaemonRemoteRoostSessionHistoryFactory(
        {
          getSync: () => manager.getRoostRemoteReadSync(),
          subscribe: (sid, listener) => manager.subscribeRoostRemoteRead(sid, listener),
        },
        commandHistoryFactory
      )
    );
    const ownerHistoryRouter: SessionBackendFactory = (doc, meta) => {
      ownerHistoryRouterCalls += 1;
      return daemonRemoteFactory(doc, meta);
    };

    manager = await LoroDocumentManager.create(workspaceId, auth.userId, env.logger, {
      attachRemoteOnCreate: true,
      attachCloudEphemeralSinks: false,
      streamsTokens,
      cloudBilling: null,
      localMachineId,
      ownerHistoryRouter,
    });
    cleanups.push(() => manager.cleanUp({ fast: false, preserveSessionStatus: true }));
    manager.enableRoostCloudHistory(localMachineId);

    expect(manager.repo.metadataMode).toBe('external');
    expect(manager.hasNativeRoostHistory()).toBe(true);
    expect(manager.getRoostRemoteReadSync()).toBeDefined();

    const localSessionId = await manager.createSession(localMachineId, 'builtin', 'claude');
    await manager.repo.upsertDocMeta(getSessionRoomId(localSessionId), { historyBackend: 'roost' });
    const localDoc = await manager.getOrCreateSessionDoc(localSessionId, { skipAutoRead: true });
    const localBackend = await createSessionBackend(localDoc);
    expect(localBackend.kind).toBe('roost');
    expect(ownerHistoryRouterCalls).toBe(0);

    await localBackend.appendUserTurn({
      id: 'u-local-sync-1',
      role: 'user',
      timestamp: '2026-12-08T00:00:00.000Z',
      status: 'pending',
      items: [
        { type: 'text', text: 'confirmed on real riverrun via SessionDocument.waitUntilSynced' },
      ],
      fileDiff: [],
    });
    expect(await localDoc.waitUntilSynced({ timeoutMs: 15_000 })).toBe(true);
    expect(await localBackend.waitUntilSynced({ timeoutMs: 15_000 })).toBe(true);

    const localStreamId = getLoroSessionHistoryStreamId(workspaceId, localSessionId);
    expect(await peerAdapter.syncStream(localStreamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(
      true
    );
    const peerPulledHeaders = await peerAdapter.stream(localStreamId).latestTurnHeaders(10n);
    expect(peerPulledHeaders.length).toBeGreaterThanOrEqual(1);
    const peerPulledTurns = await peerAdapter
      .stream(localStreamId)
      .readTurns(peerPulledHeaders.map((h) => h.turnId));
    expect(
      peerPulledTurns.some(
        (t) =>
          t.kind === 'found' &&
          t.turn.contentJson.includes(
            'confirmed on real riverrun via SessionDocument.waitUntilSynced'
          )
      )
    ).toBe(true);

    await manager.repo.upsertDocMeta(getSessionRoomId(remoteSessionId), {
      id: remoteSessionId,
      machineId: remoteMachineId,
      createdAt: '2026-12-08T00:01:00.000Z',
      userId: auth.userId,
      isArchived: false,
      cliType: 'builtin',
      agentType: 'claude',
      historyBackend: 'roost',
    });

    const remoteDoc = await manager.getOrCreateSessionDoc(remoteSessionId, { skipAutoRead: true });
    expect(ownerHistoryRouterCalls).toBeGreaterThanOrEqual(1);
    const remoteBackend = await createSessionBackend(remoteDoc);
    const remoteHistory = await remoteBackend.readHistory();
    expect(remoteHistory.map((t) => t.id)).toEqual(['u-remote-plain-1']);

    await manager.syncDocOrThrow(getSessionRoomId(remoteSessionId), {
      timeoutMs: 10_000,
      reason: 'remote-plaintext-check',
    });
    await manager.cleanSessionDoc(remoteSessionId);
    const remoteSnapshot = await manager.getSessionHistorySnapshot(remoteSessionId);
    expect(remoteSnapshot.map((t) => t.id)).toEqual(['u-remote-plain-1']);

    expect(await roostRoomExists(env.client, workspaceId, remoteStreamId)).toBe(false);
    expect(await roostRoomExists(env.client, workspaceId, orphanStreamId)).toBe(true);
    expect(await roostRoomExists(env.client, workspaceId, localStreamId)).toBe(true);

    await manager.repo.deleteDoc(getSessionRoomId(localSessionId));
    await manager.repo.flush();
    expect((await manager.repo.getDocMeta(getSessionRoomId(localSessionId)))?.deleted).toBe(true);
    expect(await roostRoomExists(env.client, workspaceId, localStreamId)).toBe(true);
    expect((await localBackend.readHistory()).map((t) => t.id)).toEqual(['u-local-sync-1']);
    await manager.cleanSessionDoc(localSessionId);
    await waitForCondition(
      async () => !(await roostRoomExists(env.client, workspaceId, localStreamId))
    );

    const resurrectSessionId = await manager.createSession(localMachineId, 'builtin', 'claude');
    await manager.repo.upsertDocMeta(getSessionRoomId(resurrectSessionId), {
      historyBackend: 'roost',
    });
    const resurrectDoc = await manager.getOrCreateSessionDoc(resurrectSessionId, {
      skipAutoRead: true,
    });
    const resurrectBackend = await createSessionBackend(resurrectDoc);
    await resurrectBackend.appendUserTurn({
      id: 'u-resurrect-1',
      role: 'user',
      timestamp: '2026-12-08T00:02:00.000Z',
      status: 'handled',
      items: [{ type: 'text', text: 'must survive deleted->active race' }],
      fileDiff: [],
    });
    const resurrectStreamId = getLoroSessionHistoryStreamId(workspaceId, resurrectSessionId);
    const resurrectDocId = getSessionRoomId(resurrectSessionId);

    await manager.repo.deleteDoc(resurrectDocId);
    await manager.repo.restoreDoc(resurrectDocId);
    await manager.cleanSessionDoc(resurrectSessionId);
    await manager.repo.flush();
    expect(await roostRoomExists(env.client, workspaceId, resurrectStreamId)).toBe(true);

    const checkAdapter = new RepoRoostNativeClient(
      env.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(fillSeed(0x82))
    );
    cleanups.push(() => checkAdapter.closeAsync());
    expect(
      (await checkAdapter.stream(resurrectStreamId).latestTurnHeaders(10n)).length
    ).toBeGreaterThanOrEqual(1);

    const snapshotSessionId = await manager.createSession(localMachineId, 'builtin', 'claude');
    await manager.repo.upsertDocMeta(getSessionRoomId(snapshotSessionId), {
      historyBackend: 'roost',
    });
    const snapDoc = await manager.getOrCreateSessionDoc(snapshotSessionId, { skipAutoRead: true });
    const snapBackend = await createSessionBackend(snapDoc);
    await snapBackend.appendUserTurn({
      id: 'u-snapshot-1',
      role: 'user',
      timestamp: '2026-12-08T00:03:00.000Z',
      status: 'handled',
      items: [{ type: 'text', text: 'transient snapshot read' }],
      fileDiff: [],
    });
    await manager.cleanSessionDoc(snapshotSessionId);
    const closedSnapshot = await manager.getSessionHistorySnapshot(snapshotSessionId);
    expect(closedSnapshot.map((t) => t.id)).toEqual(['u-snapshot-1']);
  }, 60_000);

  it('enforces real command-runtime ownership, alive-machine capability, outage best-effort local pull, disableAutoRead, and --offline gates on real LoroDocumentManager and SessionDocument', async () => {
    const streams = await startRealStreamsServer(['lody', 'lody-ec']);
    const env = await setupNativeCliEnvironment('cloud', true);

    const encWs = 'ws-slice3-cmd-e2ee' as WorkspaceId;
    const plainWs = 'ws-slice3-cmd-plain' as WorkspaceId;
    const localMachineId = 'machine-cmd-local' as MachineId;
    const remoteSupportedMachineId = 'machine-cmd-remote-ok' as MachineId;
    const remoteOldMachineId = 'machine-cmd-remote-old' as MachineId;
    const remoteDeletedMachineId = 'machine-cmd-remote-deleted' as MachineId;

    const auth: AuthContext = {
      token: 'cli-tok',
      userId: 'user-cmd-slice3',
      userName: 'Cmd Slice 3',
      userEmail: 'cmd@example.com',
      machineId: localMachineId,
      machineName: 'cmd-host',
    };

    const epoch0Key = new Uint8Array(32).fill(0x7c);
    const { owner, genesis } = await Effect.runPromise(makeRoostTestLedger(61, epoch0Key));
    const ownerP384 = wasmP384Key(fillSeed(61), 'device')!;
    const genesisBytes = genesis.toBytes();
    const genesisHex = Buffer.from(genesisBytes).toString('hex');
    const writer = `machine:${Buffer.from(owner.raw).toString('hex')}`;
    const admittedDevices = [
      { deviceId: owner.deviceId.toBytes(), publicKey: owner.bundle.signingPublicKey },
    ];
    const encRepoDir = await mkdtemp(join(env.tempDir, 'enc-repo-'));

    let e2eeOnline = true;
    let e2eeGatewayUrl = streams.baseUrl;
    let e2eeHandle: Awaited<ReturnType<typeof attachNativeEncryptedWorkspace>> | undefined;
    const encryptedWorkspace = {
      content: { mode: 'plaintext' as const },
      bucketId: () => 'lody-ec',
      refresh: async () => {
        await e2eeHandle?.refresh();
      },
      close: async () => {
        e2eeHandle?.close();
      },
      repositoryDirectory: encRepoDir,
      attachmentToken: async () => 'att-tok',
      signMachineInput: async () => 'sig',
      signScheduleDeclaration: async () => 'sig',
      authorizeMachineTarget: () => Effect.succeed(true),
      authorizeSessionTarget: () => Effect.succeed(true),
      requestFeature: async () => null,
      resolveVerifiedExecutionOriginal: () => Effect.succeed(undefined),
      attachNativeEngine: async (
        client: Parameters<typeof attachNativeEncryptedWorkspace>[0]['client'],
        dataDir: string
      ) => {
        e2eeHandle = await attachNativeEncryptedWorkspace({
          client,
          workspaceId: encWs,
          genesisHash: genesisHex,
          writer,
          contentToken: async () => {
            if (!e2eeOnline) throw new Error('e2ee_backend_outage');
            return {
              token: 'e2ee-tok',
              bucketId: 'lody-ec',
              gatewayBaseUrl: e2eeGatewayUrl,
              expiresIn: 600,
            };
          },
          syncKeyring: async () => {
            await client.keyringConfigure(encWs, genesisBytes, { contentVersion: 1 });
            await client.keyringAdmitDevices(encWs, admittedDevices);
            await client.keyringInstallEpoch(encWs, 0, epoch0Key);
            await client.keyringSetDeviceSigner(
              encWs,
              writer,
              owner.deviceId.toBytes(),
              ownerP384.pkcs8
            );
            await client.keyringSetSealEpoch(encWs, 0);
            return { mayWrite: true };
          },
          pendingWipe: nativePendingWipeMarker(dataDir, encWs),
          identities: nativeLocalIdentities(dataDir, encWs),
          webSocket: false,
        });
      },
    };

    const encManager = await LoroDocumentManager.create(encWs, auth.userId, env.logger, {
      attachRemoteOnCreate: false,
      attachCloudEphemeralSinks: false,
      encryptedWorkspace,
      streamsTokens: null,
      cloudBilling: null,
      localMachineId,
    });
    cleanups.push(() => encManager.cleanUp({ fast: false, preserveSessionStatus: true }));
    expect(encManager.hasNativeRoostHistory()).toBe(true);
    expect(encManager.isEncryptedWorkspace()).toBe(true);
    await waitForCondition(() => nativeNamespaceRemote(env.client, encWs) !== undefined);

    await encManager.repo.upsertDocMeta(getMachineRoomId(localMachineId), {
      id: localMachineId,
      name: 'Local E2EE Machine',
      protocolCapabilities: {
        [MACHINE_PROTOCOL_CAPABILITIES.sessionHistory]: SESSION_HISTORY_PROTOCOL_VERSION,
        [MACHINE_PROTOCOL_CAPABILITIES.e2eeRoostStreams]: 1,
      },
    } as Partial<MachineMeta>);
    await encManager.repo.upsertDocMeta(getMachineRoomId(remoteSupportedMachineId), {
      id: remoteSupportedMachineId,
      name: 'Remote Supported E2EE Machine',
      protocolCapabilities: {
        [MACHINE_PROTOCOL_CAPABILITIES.sessionHistory]: SESSION_HISTORY_PROTOCOL_VERSION,
        [MACHINE_PROTOCOL_CAPABILITIES.e2eeRoostStreams]: 1,
      },
    } as Partial<MachineMeta>);
    await encManager.repo.upsertDocMeta(getMachineRoomId(remoteOldMachineId), {
      id: remoteOldMachineId,
      name: 'Remote Old Machine',
      protocolCapabilities: {
        [MACHINE_PROTOCOL_CAPABILITIES.sessionHistory]: SESSION_HISTORY_PROTOCOL_VERSION,
      },
    } as Partial<MachineMeta>);
    await encManager.repo.upsertDocMeta(getMachineRoomId(remoteDeletedMachineId), {
      id: remoteDeletedMachineId,
      name: 'Deleted Remote Machine',
      protocolCapabilities: {
        [MACHINE_PROTOCOL_CAPABILITIES.sessionHistory]: SESSION_HISTORY_PROTOCOL_VERSION,
        [MACHINE_PROTOCOL_CAPABILITIES.e2eeRoostStreams]: 1,
      },
    } as Partial<MachineMeta>);
    await encManager.repo.deleteDoc(getMachineRoomId(remoteDeletedMachineId));

    const createEncRoostSession = async (ownerMachine: MachineId) => {
      const sid = await encManager.createSession(ownerMachine, 'builtin', 'claude');
      await encManager.repo.upsertDocMeta(getSessionRoomId(sid), { historyBackend: 'roost' });
      return sid;
    };

    const localEncSid = await createEncRoostSession(localMachineId);
    const remoteSupportedSid = await createEncRoostSession(remoteSupportedMachineId);
    const remoteOldSid = await createEncRoostSession(remoteOldMachineId);
    const remoteDeletedSid = await createEncRoostSession(remoteDeletedMachineId);

    for (const sid of [localEncSid, remoteSupportedSid, remoteDeletedSid]) {
      const doc = await encManager.getOrCreateSessionDoc(sid, { skipAutoRead: true });
      const svc = await encManager.createNativeRoostSessionServices(doc, {
        remotePeerWrite: false,
        disableAutoRead: true,
      });
      await svc.sessionData.commands.appendTurn({
        id: `unread-${sid}`,
        role: 'user',
        timestamp: '2026-12-08T01:00:00.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: `initial-${sid}` }],
        fileDiff: [],
      });
      expect(await svc.waitUntilSynced!({ timeoutMs: 15_000 })).toBe(true);
      await svc.dispose?.();
    }

    await expect(
      encManager.getOrCreateSessionDoc(remoteOldSid, { skipAutoRead: true })
    ).rejects.toThrow(/Update Lody on the conversation machine to use encrypted Roost history/);
    {
      const daemonDeletedDoc = await encManager.getOrCreateSessionDoc(remoteDeletedSid, {
        skipAutoRead: true,
      });
      const daemonDeletedBackend = await createSessionBackend(daemonDeletedDoc);
      expect((await daemonDeletedBackend.readHistory()).map((t) => t.id)).toEqual([
        `unread-${remoteDeletedSid}`,
      ]);
      const daemonSnap = await daemonDeletedBackend.captureForkSnapshot();
      await expect(daemonDeletedBackend.importForkHistory(daemonSnap, [])).rejects.toThrow(
        /Update Lody on the conversation machine to use encrypted Roost history/
      );
      await encManager.cleanUp({ fast: false, preserveSessionStatus: true });
    }

    let activeEncCmdFactory!: SessionBackendFactory;
    let encCmdManager!: LoroDocumentManager;
    encCmdManager = await LoroDocumentManager.create(encWs, auth.userId, env.logger, {
      attachRemoteOnCreate: false,
      attachCloudEphemeralSinks: false,
      encryptedWorkspace,
      streamsTokens: null,
      cloudBilling: null,
      localMachineId,
      sessionHistoryFactory: (doc, meta) => activeEncCmdFactory(doc, meta),
    });
    cleanups.push(() => encCmdManager.cleanUp({ fast: false, preserveSessionStatus: true }));
    await waitForCondition(() => nativeNamespaceRemote(env.client, encWs) !== undefined);

    const onlineEncCmdFactory = createCommandSessionHistoryFactory(
      () => encCmdManager,
      auth,
      encWs,
      undefined,
      { offline: false }
    );
    const offlineEncCmdFactory = createCommandSessionHistoryFactory(
      () => encCmdManager,
      auth,
      encWs,
      undefined,
      { offline: true }
    );

    {
      activeEncCmdFactory = onlineEncCmdFactory;
      const doc = await encCmdManager.getOrCreateSessionDoc(remoteSupportedSid, {
        skipAutoRead: false,
      });
      const backend = await createSessionBackend(doc);
      const history = await backend.readHistory();
      expect(history).toHaveLength(1);
      expect(history[0]!.read).toBe(false);
      await backend.appendUserTurn({
        id: 'u-remote-peer-write',
        role: 'user',
        timestamp: '2026-12-08T01:01:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'authorized remote encrypted write' }],
        fileDiff: [],
      });
      expect((await backend.readHistory()).map((t) => t.id)).toEqual([
        `unread-${remoteSupportedSid}`,
        'u-remote-peer-write',
      ]);
      await encCmdManager.cleanSessionDoc(remoteSupportedSid);
    }

    {
      activeEncCmdFactory = onlineEncCmdFactory;
      await expect(
        encCmdManager.getOrCreateSessionDoc(remoteOldSid, { skipAutoRead: true })
      ).rejects.toThrow(/Update Lody on the conversation machine to use encrypted Roost history/);
    }

    {
      activeEncCmdFactory = onlineEncCmdFactory;
      const doc = await encCmdManager.getOrCreateSessionDoc(remoteDeletedSid, {
        skipAutoRead: true,
      });
      const backend = await createSessionBackend(doc);
      const archived = await backend.readHistory();
      expect(archived.map((t) => t.id)).toEqual([`unread-${remoteDeletedSid}`]);
      await expect(
        backend.appendUserTurn({
          id: 'u-deleted-owner-blocked',
          role: 'user',
          timestamp: '2026-12-08T01:02:00.000Z',
          status: 'pending',
          items: [{ type: 'text', text: 'must reject write to deleted owner' }],
          fileDiff: [],
        })
      ).rejects.toThrow(/Update Lody on the conversation machine to use encrypted Roost history/);
      const snap = await backend.captureForkSnapshot();
      await expect(backend.importForkHistory(snap, [])).rejects.toThrow(
        /Update Lody on the conversation machine to use encrypted Roost history/
      );
      await encCmdManager.cleanSessionDoc(remoteDeletedSid);
    }

    {
      const deadServer = createServer();
      await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
      const deadPort = (deadServer.address() as AddressInfo).port;
      await new Promise<void>((resolve) => deadServer.close(() => resolve()));
      e2eeGatewayUrl = `http://127.0.0.1:${deadPort}`;
      await e2eeHandle!.setHalted(true);
      await e2eeHandle!.setHalted(false);
      await waitForCondition(() => nativeNamespaceRemote(env.client, encWs) !== undefined);
      e2eeOnline = false;

      activeEncCmdFactory = onlineEncCmdFactory;
      const localDoc = await encCmdManager.getOrCreateSessionDoc(localEncSid, {
        skipAutoRead: true,
      });
      const localBackend = await createSessionBackend(localDoc);
      expect((await localBackend.readHistory()).map((t) => t.id)).toEqual([
        `unread-${localEncSid}`,
      ]);
      await localBackend.appendUserTurn({
        id: 'u-local-during-outage',
        role: 'user',
        timestamp: '2026-12-08T01:03:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'local encrypted write during outage' }],
        fileDiff: [],
      });
      expect((await localBackend.readHistory()).map((t) => t.id)).toEqual([
        `unread-${localEncSid}`,
        'u-local-during-outage',
      ]);
      await encCmdManager.cleanSessionDoc(localEncSid);
    }

    {
      activeEncCmdFactory = offlineEncCmdFactory;
      const localDoc = await encCmdManager.getOrCreateSessionDoc(localEncSid, {
        skipAutoRead: true,
      });
      const offlineLocal = await createSessionBackend(localDoc);
      expect((await offlineLocal.readHistory()).length).toBe(2);
      await encCmdManager.cleanSessionDoc(localEncSid);

      await expect(
        encCmdManager.getOrCreateSessionDoc(remoteSupportedSid, { skipAutoRead: true })
      ).rejects.toThrow(/requires a session owned by this machine/);
    }

    let activePlainCmdFactory!: SessionBackendFactory;
    let plainOfflineManager!: LoroDocumentManager;
    plainOfflineManager = await LoroDocumentManager.create(plainWs, auth.userId, env.logger, {
      attachRemoteOnCreate: false,
      offline: true,
      attachCloudEphemeralSinks: false,
      streamsTokens: undefined,
      cloudBilling: null,
      localMachineId,
      sessionHistoryFactory: (doc, meta) => activePlainCmdFactory(doc, meta),
    });
    cleanups.push(() => plainOfflineManager.cleanUp({ fast: false, preserveSessionStatus: true }));
    expect(plainOfflineManager.hasNativeRoostHistory()).toBe(true);
    expect(nativeNamespaceRemote(env.client, plainWs)).toBeUndefined();

    await plainOfflineManager.repo.upsertDocMeta(getMachineRoomId(remoteOldMachineId), {
      id: remoteOldMachineId,
      name: 'Stage 1 Plain Machine',
      protocolCapabilities: {
        [MACHINE_PROTOCOL_CAPABILITIES.sessionHistory]: SESSION_HISTORY_PROTOCOL_VERSION,
      },
    } as Partial<MachineMeta>);

    const plainLocalSid = await plainOfflineManager.createSession(
      localMachineId,
      'builtin',
      'claude'
    );
    await plainOfflineManager.repo.upsertDocMeta(getSessionRoomId(plainLocalSid), {
      historyBackend: 'roost',
    });
    const plainRemoteSid = await plainOfflineManager.createSession(
      remoteOldMachineId,
      'builtin',
      'claude'
    );
    await plainOfflineManager.repo.upsertDocMeta(getSessionRoomId(plainRemoteSid), {
      historyBackend: 'roost',
    });

    const plainOfflineFactory = createCommandSessionHistoryFactory(
      () => plainOfflineManager,
      auth,
      plainWs,
      undefined,
      { offline: true }
    );
    const plainOnlineFactory = createCommandSessionHistoryFactory(
      () => plainOfflineManager,
      auth,
      plainWs,
      undefined,
      { offline: false }
    );

    activePlainCmdFactory = plainOfflineFactory;
    const plainLocalDoc = await plainOfflineManager.getOrCreateSessionDoc(plainLocalSid, {
      skipAutoRead: true,
    });
    const plainLocalBackend = await createSessionBackend(plainLocalDoc);
    await plainLocalBackend.appendUserTurn({
      id: 'u-plain-offline-local',
      role: 'user',
      timestamp: '2026-12-08T01:05:00.000Z',
      status: 'pending',
      items: [{ type: 'text', text: 'plaintext local offline write' }],
      fileDiff: [],
    });
    expect((await plainLocalBackend.readHistory()).map((t) => t.id)).toEqual([
      'u-plain-offline-local',
    ]);

    await expect(
      plainOfflineManager.getOrCreateSessionDoc(plainRemoteSid, { skipAutoRead: true })
    ).rejects.toThrow(/--offline/);

    activePlainCmdFactory = plainOnlineFactory;
    const plainRemoteDoc = await plainOfflineManager.getOrCreateSessionDoc(plainRemoteSid, {
      skipAutoRead: true,
    });
    const plainRemoteRpcBackend = await createSessionBackend(plainRemoteDoc);
    await expect(plainRemoteRpcBackend.readHistory()).rejects.toThrow(
      /Cloud history authorization is unavailable/
    );
  }, 60_000);

  it('prevents wipe resurrection across queued writeBatchRaw, inFlightEnsures, and closeAsync', async () => {
    const host = await openRealNativeHost('wipe-resurrect-race');
    const ws = 'ws-wipe-resurrect-race' as WorkspaceId;
    const streamId = getLoroSessionHistoryStreamId(ws, 'sess-wipe-race' as SessionId);
    const seed = new Uint8Array(32).fill(0x61);

    const { setNativeNamespaceEncryption, setNativeWriterState, setNativeNamespaceWriter } =
      await import('@lody/shared/node/native-repo');
    setNativeNamespaceEncryption(host.client, ws, 'encrypted');
    setNativeNamespaceWriter(host.client, ws, 'device:a');
    setNativeWriterState(host.client, ws, 'bound');

    const adapter = new RepoRoostNativeClient(
      host.client,
      ws,
      nativeRoostOwnerFromLegacySeed(seed),
      { expectsCloudSync: false }
    );
    cleanups.push(() => adapter.closeAsync());
    const stream = adapter.stream(streamId);
    await stream.create([], encodeRoostContentText('before-wipe'));
    const nsFile = namespaceFilePath(host.dataDir, ws);
    expect(existsSync(nsFile)).toBe(true);

    setNativeWriterState(host.client, ws, 'pending');
    const queuedWrite = stream.create([], encodeRoostContentText('must-not-resurrect-after-wipe'));
    const queuedWriteRejected = expect(queuedWrite).rejects.toThrow(/closed|halted/i);
    await new Promise((resolve) => setTimeout(resolve, 40));

    adapter.close();
    await finishNativeWipe({
      client: host.client,
      workspaceId: ws,
      pendingWipe: nativePendingWipeMarker(host.dataDir, ws),
      identities: nativeLocalIdentities(host.dataDir, ws),
    });
    expect(existsSync(nsFile)).toBe(false);

    setNativeWriterState(host.client, ws, 'bound');
    await queuedWriteRejected;
    expect(existsSync(nsFile)).toBe(false);
  }, 30_000);

  it('allows syncStream({ pullOnly: true }) when remote has sticky retrying/auth_required health', async () => {
    const bucket = 'lody';
    const streams = await startRealStreamsServer([bucket]);
    const upstream = new URL(streams.baseUrl);
    let failWritesStatus: number | null = null;
    const proxy = createServer((req, res) => {
      if (failWritesStatus !== null && req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(failWritesStatus);
        res.end('simulated write failure');
        return;
      }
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
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

    const hostA = await openRealNativeHost('sticky-pull-a');
    const hostB = await openRealNativeHost('sticky-pull-b');
    const ws = 'ws-sticky-pull' as WorkspaceId;
    const streamId = getLoroSessionHistoryStreamId(ws, 'sess-sticky-pull' as SessionId);

    const cloudA = await attachNativeCloudWorkspace({
      client: hostA.client,
      workspaceId: ws,
      streamsToken: async () => ({
        token: 'tok-a',
        expiresIn: 300,
        gatewayBaseUrl: proxyUrl,
        bucketId: bucket,
      }),
      webSocket: false,
    });
    cleanups.push(async () => cloudA.close());
    const cloudB = await attachNativeCloudWorkspace({
      client: hostB.client,
      workspaceId: ws,
      streamsToken: async () => ({
        token: 'tok-b',
        expiresIn: 300,
        gatewayBaseUrl: streams.baseUrl,
        bucketId: bucket,
      }),
      webSocket: false,
    });
    cleanups.push(async () => cloudB.close());

    const adapterA = new RepoRoostNativeClient(
      hostA.client,
      ws,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x62)),
      {
        expectsCloudSync: true,
      }
    );
    const adapterB = new RepoRoostNativeClient(
      hostB.client,
      ws,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x63)),
      {
        expectsCloudSync: true,
      }
    );
    cleanups.push(
      () => adapterA.closeAsync(),
      () => adapterB.closeAsync()
    );

    const bTurn = await adapterB.stream(streamId).create([], encodeRoostContentText('from-peer-b'));
    await adapterB.stream(streamId).seal(bTurn.updates[0]!.turnId, 1n);
    expect(await adapterB.syncStream(streamId)).toBe(true);

    failWritesStatus = 503;
    const aTurn = await adapterA.stream(streamId).create([], encodeRoostContentText('local-a'));
    await adapterA.stream(streamId).seal(aTurn.updates[0]!.turnId, 1n);
    expect(await adapterA.syncStream(streamId, { timeoutMs: 2_000 })).toBe(false);

    const statuses = await hostA.client.getRemoteStatus(ws, NATIVE_CLOUD_REMOTE_ID);
    expect(statuses[0]?.health).toBe('retrying');

    expect(await adapterA.syncStream(streamId, { pullOnly: true })).toBe(true);
    const headersOnA = await adapterA.stream(streamId).turnHeadersAfter(null, 10n);
    expect(headersOnA.length).toBe(2);
  }, 60_000);

  it('syncStream({ pullOnly: true }) returns false when remote is paused even under sticky error, and closeAsync drains in-flight purge/dispose without post-wipe resurrection', async () => {
    const bucket = 'lody';
    const streams = await startRealStreamsServer([bucket]);
    let rejectWritesWith401 = false;
    const gateProxy = createServer((req, res) => {
      if (rejectWritesWith401 && req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(401);
        res.end();
        return;
      }
      const upstream = new URL(streams.baseUrl);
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
    });
    await new Promise<void>((resolve) => gateProxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => gateProxy.close(() => resolve()).closeAllConnections())
    );
    const proxyBaseUrl = `http://127.0.0.1:${(gateProxy.address() as AddressInfo).port}`;

    const host = await openRealNativeHost('paused-sticky-and-drain');
    const ws = 'ws-paused-sticky-drain' as WorkspaceId;
    const streamId = getLoroSessionHistoryStreamId(ws, 'sess-paused-drain' as SessionId);
    const cloud = await attachNativeCloudWorkspace({
      client: host.client,
      workspaceId: ws,
      streamsToken: async () => ({
        token: 'tok-paused',
        expiresIn: 300,
        gatewayBaseUrl: proxyBaseUrl,
        bucketId: bucket,
      }),
      webSocket: false,
    });
    cleanups.push(async () => cloud.close());
    const adapter = new RepoRoostNativeClient(
      host.client,
      ws,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x67)),
      {
        expectsCloudSync: true,
      }
    );
    cleanups.push(() => adapter.closeAsync());

    // Keep write 401 rejection active before pausing through pullOnly verification so an
    // in-flight background outbox push cannot succeed in between and flip health to catching_up/paused.
    rejectWritesWith401 = true;
    await host.client.configureRemote(ws, {
      remote_id: NATIVE_CLOUD_REMOTE_ID,
      base_url: proxyBaseUrl,
      bucket,
      encrypted: false,
      paused: true,
      routes: withNativeRoostRoute(ws, [], true),
    });
    const pausedTurn = (
      await adapter.stream(streamId).create([], encodeRoostContentText('paused-drain'))
    ).updates[0]!.turnId;
    await adapter.stream(streamId).seal(pausedTurn, 1n);
    await host.client.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID).catch(() => undefined);
    const statuses = await host.client.getRemoteStatus(ws, NATIVE_CLOUD_REMOTE_ID);
    expect(statuses[0]?.paused).toBe(true);
    expect(statuses[0]?.health).toBe('auth_required');
    expect(await adapter.syncStream(streamId, { pullOnly: true })).toBe(false);
    rejectWritesWith401 = false;

    const nsFile = namespaceFilePath(host.dataDir, ws);
    await adapter.stream(streamId).create([], encodeRoostContentText('before-wipe-drain'));
    const unsub = adapter.onChanges(streamId, () => {});
    unsub();
    const sDrain = adapter.stream(streamId);
    const annotatePromise = sDrain
      .annotateCommit(new Uint8Array([1, 2, 3]), 1n, { before: 0n, value: new Uint8Array([4]) })
      .catch(() => undefined);
    const casPromise = sDrain
      .compareAndWriteIndex(
        [{ table: 'drain_tbl', key: new Uint8Array([1]), value: null }],
        [{ table: 'drain_tbl', key: new Uint8Array([1]), value: new Uint8Array([9]) }]
      )
      .catch(() => undefined);
    const purgePromise = adapter.purgeStream(streamId).catch(() => undefined);
    await finishNativeWipe({
      client: host.client,
      workspaceId: ws,
      pendingWipe: nativePendingWipeMarker(host.dataDir, ws),
      identities: nativeLocalIdentities(host.dataDir, ws),
    });
    await Promise.all([annotatePromise, casPromise, purgePromise]);
    expect(existsSync(nsFile)).toBe(false);
  }, 60_000);

  it('keeps isSyncedToCloud=true in --offline mode with zero network calls and treats unpublished encrypted forks (meta=undefined) as local owner', async () => {
    const streams = await startRealStreamsServer(['lody', 'lody-ec']);
    let tokenRequests = 0;
    const tokenServer = createServer((req, res) => {
      tokenRequests += 1;
      if (req.method === 'POST' && req.url === '/api/loro-streams/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: 'cloud-tok',
            expiresIn: 600,
            gatewayBaseUrl: streams.baseUrl,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          tokenServer.close(() => resolve());
          tokenServer.closeAllConnections();
        })
    );
    const tokenBaseUrl = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}`;

    const env = await setupNativeCliEnvironment('cloud', false);
    const ws = 'ws-step-d-offline-cloud' as WorkspaceId;

    tokenRequests = 0;
    const streamsTokens = createCloudStreamsTokenPort({
      token: 'cli-tok',
      authBaseUrl: tokenBaseUrl,
      authSiteUrl: tokenBaseUrl,
      logger: env.logger,
    });
    const offlineMgr = await LoroDocumentManager.create(ws, 'user-d1', env.logger, {
      offline: true,
      attachRemoteOnCreate: false,
      streamsTokens,
      localMachineId: 'machine-d1' as MachineId,
    });
    cleanups.push(() => offlineMgr.cleanUp({ fast: true, preserveSessionStatus: true }));
    expect(tokenRequests).toBe(0);

    const localCloudSid = 'sess-d1-no-rotate' as SessionId;
    await offlineMgr.repo.upsertDocMeta(getSessionRoomId(localCloudSid), {
      id: localCloudSid,
      machineId: 'machine-d1',
      historyBackend: 'roost',
    });
    const localCloudDoc = await offlineMgr.getOrCreateSessionDoc(localCloudSid);
    const localCloudBackend = await createSessionBackend(localCloudDoc, {
      historyBackend: 'roost',
    });
    await localCloudBackend.inputAcceptance!.accept({
      id: 'u-orig',
      role: 'user',
      userId: 'user-d1',
      timestamp: '2026-12-08T00:02:00.000Z',
      status: 'pending',
      items: [{ type: 'text', text: 'original' }],
      fileDiff: [],
    });
    const snap = await localCloudBackend.captureForkSnapshot();
    await expect(
      localCloudBackend.importForkHistory(snap, [
        {
          id: 'u-prepended',
          role: 'user',
          userId: 'user-d1',
          timestamp: '2026-12-08T00:01:00.000Z',
          status: 'pending',
          items: [{ type: 'text', text: 'prepended' }],
          fileDiff: [],
        },
      ])
    ).rejects.toThrow(/synced_generation_rotation_unsupported|generation/i);
    expect(tokenRequests).toBe(0);

    const wsEnc = 'ws-step-d2-enc-fork' as WorkspaceId;
    const epoch0Key = new Uint8Array(32).fill(0x88);
    const { owner, genesis } = await Effect.runPromise(makeRoostTestLedger(83, epoch0Key, 84));
    const ownerP384 = wasmP384Key(fillSeed(83), 'device')!;
    const genesisBytes = genesis.toBytes();
    const genesisHex = Buffer.from(genesisBytes).toString('hex');
    const writerEnc = `machine:${Buffer.from(owner.raw).toString('hex')}`;
    const encRepoDir = await mkdtemp(join(tmpdir(), 'lody-step-d2-enc-dir-'));
    cleanups.push(() => rm(encRepoDir, { recursive: true, force: true }));
    process.env.LODY_NATIVE_E2EE = '1';

    let encTokenCalls = 0;
    const fakeEncWorkspace = {
      repositoryDirectory: encRepoDir,
      bucketId: () => 'lody-ec',
      attachNativeEngine: async (
        client: Parameters<typeof attachNativeEncryptedWorkspace>[0]['client'],
        dataDir: string,
        attachOpts?: { readonly offline?: boolean }
      ) => {
        const h = await attachNativeEncryptedWorkspace({
          client,
          workspaceId: wsEnc,
          genesisHash: genesisHex,
          writer: writerEnc,
          ...(attachOpts?.offline ? { offline: true } : {}),
          contentToken: async () => {
            encTokenCalls += 1;
            return {
              token: 'enc-tok',
              bucketId: 'lody-ec',
              gatewayBaseUrl: streams.baseUrl,
              expiresIn: 600,
            };
          },
          syncKeyring: async () => {
            await client.keyringConfigure(wsEnc, genesisBytes, { contentVersion: 1 });
            await client.keyringAdmitDevices(wsEnc, [
              { deviceId: owner.deviceId.toBytes(), publicKey: owner.bundle.signingPublicKey },
            ]);
            await client.keyringInstallEpoch(wsEnc, 0, epoch0Key);
            await client.keyringSetDeviceSigner(
              wsEnc,
              writerEnc,
              owner.deviceId.toBytes(),
              ownerP384.pkcs8
            );
            await client.keyringSetSealEpoch(wsEnc, 0);
            return { mayWrite: true };
          },
          pendingWipe: nativePendingWipeMarker(dataDir, wsEnc),
          identities: nativeLocalIdentities(dataDir, wsEnc),
          webSocket: false,
        });
        cleanups.push(async () => h.close());
      },
    };
    const encMgr = await LoroDocumentManager.create(wsEnc, 'user-d2', env.logger, {
      offline: true,
      attachRemoteOnCreate: false,
      localMachineId: 'machine-d2' as MachineId,
      encryptedWorkspace: fakeEncWorkspace as never,
    });
    cleanups.push(() => encMgr.cleanUp({ fast: true, preserveSessionStatus: true }));
    expect(encTokenCalls).toBe(0);

    const forkSid = 'sess-d2-unpublished-fork' as SessionId;
    const forkDoc = await encMgr.getOrCreateSessionDoc(forkSid, {
      historyBackend: 'roost',
    });
    const forkBackend = await createSessionBackend(forkDoc, { historyBackend: 'roost' });
    await forkBackend.importForkHistory(snap, [
      {
        id: 'u-fork-0',
        role: 'user',
        userId: 'user-d2',
        timestamp: '2026-12-08T00:05:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'unpublished-encrypted-fork-turn' }],
        fileDiff: [],
      },
    ]);
    await forkBackend.inputAcceptance!.accept({
      id: 'u-fork-1',
      role: 'user',
      userId: 'user-d2',
      timestamp: '2026-12-08T00:05:01.000Z',
      status: 'pending',
      items: [{ type: 'text', text: 'unpublished-encrypted-fork-followup' }],
      fileDiff: [],
    });
    const forkHistory = await forkBackend.readHistory();
    expect(forkHistory.map((h) => h.id)).toEqual(['u-fork-0', 'u-fork-1']);
    expect(encTokenCalls).toBe(0);
  }, 60_000);

  it('defers encrypted Roost migration cleanly on read-only/pending writers after META_ROOM publish, detaches nativeEngine, preserves sibling RepoClient, and completes once bound', async () => {
    const streams = await startRealStreamsServer(['lody', 'lody-ec']);
    const env = await setupNativeCliEnvironment('cloud', true);

    const siblingWs = 'ws-defer-sibling' as WorkspaceId;
    const siblingMgr = await LoroDocumentManager.create(siblingWs, 'user-sib', env.logger, {
      offline: true,
      attachRemoteOnCreate: false,
      localMachineId: 'machine-sib' as MachineId,
    });
    cleanups.push(() => siblingMgr.cleanUp({ fast: true, preserveSessionStatus: true }));
    expect(siblingMgr.hasNativeRoostHistory()).toBe(true);

    const wsEnc = 'ws-defer-enc-upgrade' as WorkspaceId;
    const epoch0Key = new Uint8Array(32).fill(0x9a);
    const { owner, genesis } = await Effect.runPromise(makeRoostTestLedger(91, epoch0Key, 92));
    const ownerP384 = wasmP384Key(fillSeed(91), 'device')!;
    const genesisBytes = genesis.toBytes();
    const genesisHex = Buffer.from(genesisBytes).toString('hex');
    const writerEnc = `machine:${Buffer.from(owner.raw).toString('hex')}`;
    const encRepoDir = await mkdtemp(join(tmpdir(), 'lody-defer-enc-dir-'));
    cleanups.push(() => rm(encRepoDir, { recursive: true, force: true }));

    let keyringMode: 'bound' | 'read-only' | 'pending' = 'bound';
    let attachedHandle: ReturnType<typeof attachNativeEncryptedWorkspace> extends Promise<infer H>
      ? H | undefined
      : never;
    let detachCount = 0;

    const fakeEncWorkspace = {
      repositoryDirectory: encRepoDir,
      bucketId: () => 'lody-ec',
      attachNativeEngine: async (
        client: Parameters<typeof attachNativeEncryptedWorkspace>[0]['client'],
        dataDir: string,
        attachOpts?: { readonly offline?: boolean }
      ) => {
        if (attachedHandle) throw new Error('e2ee_native_engine_attached');
        const h = await attachNativeEncryptedWorkspace({
          client,
          workspaceId: wsEnc,
          genesisHash: genesisHex,
          writer: writerEnc,
          ...(attachOpts?.offline ? { offline: true } : {}),
          contentToken: async () => ({
            token: 'enc-defer-tok',
            bucketId: 'lody-ec',
            gatewayBaseUrl: streams.baseUrl,
            expiresIn: 600,
          }),
          syncKeyring: async () => {
            if (keyringMode === 'pending') throw new Error('e2ee_keyring_transient_outage');
            await client.keyringConfigure(wsEnc, genesisBytes, { contentVersion: 1 });
            await client.keyringAdmitDevices(wsEnc, [
              { deviceId: owner.deviceId.toBytes(), publicKey: owner.bundle.signingPublicKey },
            ]);
            await client.keyringInstallEpoch(wsEnc, 0, epoch0Key);
            if (keyringMode === 'bound') {
              await client.keyringSetDeviceSigner(
                wsEnc,
                writerEnc,
                owner.deviceId.toBytes(),
                ownerP384.pkcs8
              );
              await client.keyringSetSealEpoch(wsEnc, 0);
              return { mayWrite: true };
            }
            return { mayWrite: false };
          },
          pendingWipe: nativePendingWipeMarker(dataDir, wsEnc),
          identities: nativeLocalIdentities(dataDir, wsEnc),
          webSocket: false,
        });
        attachedHandle = h;
      },
      detachNativeEngine: () => {
        detachCount += 1;
        const current = attachedHandle;
        attachedHandle = undefined;
        current?.close();
      },
      close: async () => undefined,
    };
    cleanups.push(async () => {
      attachedHandle?.close();
      attachedHandle = undefined;
    });

    // 0. Populate an unmigrated legacy Roost stream BEFORE META_ROOM is published.
    const legacyRoostDir = join(encRepoDir, 'roost');
    await mkdir(legacyRoostDir, { recursive: true });
    const legacyRoostPath = join(legacyRoostDir, 'history.sqlite3');
    const legacySeed = fillSeed(95);
    const { loadRoostOwnerLegacy } = await import('./roost-writer-identity');
    await loadRoostOwnerLegacy(legacyRoostPath, legacySeed);
    const firstSessionId = 'sess-defer-first' as SessionId;
    const firstStreamId = getLoroSessionHistoryStreamId(wsEnc, firstSessionId);
    const writeLegacyTurn = async (streamId: string, text: string): Promise<Uint8Array> => {
      const legacyClient = new RoostNativeClient({
        dbPath: legacyRoostPath,
        owner: Identity.fromLegacySeed(legacySeed).owner(),
        allowedOwners: 'any',
        maxQueuedRequests: 16,
        maxQueuedBytes: 16 * 1024 * 1024,
      });
      await legacyClient.ready;
      try {
        const created = await legacyClient
          .stream(streamId)
          .create([], encodeRoostContentText(text));
        const tid = created.updates[0]!.turnId;
        await legacyClient.stream(streamId).seal(tid, 1n);
        return tid;
      } finally {
        await legacyClient.close();
      }
    };
    const firstTurnId = await writeLegacyTurn(firstStreamId, 'first-start-readonly-deferral');

    // 0b. First native start with read-only writer MUST defer atomically BEFORE writing META_ROOM marker.
    detachCount = 0;
    keyringMode = 'read-only';
    const firstReadOnlyMgr = await LoroDocumentManager.create(wsEnc, 'user-defer', env.logger, {
      attachRemoteOnCreate: false,
      localMachineId: 'machine-defer' as MachineId,
      encryptedWorkspace: fakeEncWorkspace as never,
    });
    expect(firstReadOnlyMgr.hasNativeRoostHistory()).toBe(false);
    expect(detachCount).toBe(1);
    expect(attachedHandle).toBeUndefined();
    expect(await isLegacyRoomPublished(env.client, wsEnc, META_ROOM, 'cli-sqlite')).toBe(false);
    expect(existsSync(join(encRepoDir, 'native-meta-published'))).toBe(false);
    await firstReadOnlyMgr.cleanUp({ fast: true, preserveSessionStatus: true });

    // 1. Publish META_ROOM and first legacy Roost stream natively once bound.
    keyringMode = 'bound';
    const initialMgr = await LoroDocumentManager.create(wsEnc, 'user-defer', env.logger, {
      attachRemoteOnCreate: false,
      localMachineId: 'machine-defer' as MachineId,
      encryptedWorkspace: fakeEncWorkspace as never,
    });
    expect(initialMgr.hasNativeRoostHistory()).toBe(true);
    await initialMgr.cleanUp({ fast: true, preserveSessionStatus: true });
    fakeEncWorkspace.detachNativeEngine();
    expect(existsSync(join(encRepoDir, 'native-meta-published'))).toBe(true);
    const verifyFirst = new RepoRoostNativeClient(
      env.client,
      wsEnc,
      nativeRoostOwnerFromLegacySeed(legacySeed)
    );
    cleanups.push(() => verifyFirst.closeAsync());
    expect((await verifyFirst.stream(firstStreamId).readTurnHeader(firstTurnId)).kind).toBe(
      'found'
    );

    // 2. Populate a second unmigrated legacy Roost stream with a locally authored turn.
    const legacySessionId = 'sess-defer-legacy' as SessionId;
    const legacyStreamId = getLoroSessionHistoryStreamId(wsEnc, legacySessionId);
    const legacyTurnId = await writeLegacyTurn(legacyStreamId, 'legacy-encrypted-local-turn');

    // 3. P1-1 & P1-2 (read-only writer / demoted Guest or rotated-epoch pending):
    // must defer cleanly onto legacy path, detach nativeEngine, preserve marker, and keep sibling RepoClient alive.
    detachCount = 0;
    keyringMode = 'read-only';
    const readOnlyMgr = await LoroDocumentManager.create(wsEnc, 'user-defer', env.logger, {
      attachRemoteOnCreate: false,
      localMachineId: 'machine-defer' as MachineId,
      encryptedWorkspace: fakeEncWorkspace as never,
    });
    expect(readOnlyMgr.hasNativeRoostHistory()).toBe(false);
    expect(detachCount).toBe(1);
    expect(attachedHandle).toBeUndefined();
    expect(existsSync(join(encRepoDir, 'native-meta-published'))).toBe(true);
    expect(env.client.connectionState).toBe('connected');
    await readOnlyMgr.cleanUp({ fast: true, preserveSessionStatus: true });

    // 4. P1-2 (pending writer / transient keyring failure after META_ROOM published):
    // must also defer cleanly without closing sibling RepoClient or running write-back.
    detachCount = 0;
    keyringMode = 'pending';
    const pendingMgr = await LoroDocumentManager.create(wsEnc, 'user-defer', env.logger, {
      attachRemoteOnCreate: false,
      localMachineId: 'machine-defer' as MachineId,
      encryptedWorkspace: fakeEncWorkspace as never,
    });
    expect(pendingMgr.hasNativeRoostHistory()).toBe(false);
    expect(detachCount).toBe(1);
    expect(attachedHandle).toBeUndefined();
    expect(existsSync(join(encRepoDir, 'native-meta-published'))).toBe(true);
    expect(env.client.connectionState).toBe('connected');
    await pendingMgr.cleanUp({ fast: true, preserveSessionStatus: true });

    // 5. Once writer is bound again, startup migrates the legacy Roost stream cleanly into native engine.
    keyringMode = 'bound';
    const boundMgr = await LoroDocumentManager.create(wsEnc, 'user-defer', env.logger, {
      attachRemoteOnCreate: false,
      localMachineId: 'machine-defer' as MachineId,
      encryptedWorkspace: fakeEncWorkspace as never,
    });
    expect(boundMgr.hasNativeRoostHistory()).toBe(true);
    const verifyAdapter = new RepoRoostNativeClient(
      env.client,
      wsEnc,
      nativeRoostOwnerFromLegacySeed(legacySeed)
    );
    cleanups.push(() => verifyAdapter.closeAsync());
    expect((await verifyAdapter.stream(legacyStreamId).readTurnHeader(legacyTurnId)).kind).toBe(
      'found'
    );
    await boundMgr.cleanUp({ fast: true, preserveSessionStatus: true });
    fakeEncWorkspace.detachNativeEngine();

    // 6. Switching native mode off on wsEnc preserves native recovery state
    // without closing the shared RepoClient held by siblingMgr.
    const prevSwitch = process.env.LODY_NATIVE_WORKSPACE_META;
    process.env.LODY_NATIVE_WORKSPACE_META = '0';
    try {
      const switchedOffMgr = await LoroDocumentManager.create(wsEnc, 'user-defer', env.logger, {
        attachRemoteOnCreate: false,
        localMachineId: 'machine-defer' as MachineId,
        encryptedWorkspace: fakeEncWorkspace as never,
      });
      expect(switchedOffMgr.repo.metadataMode).toBe('legacy');
      expect(existsSync(join(encRepoDir, 'native-meta-published'))).toBe(true);
      await switchedOffMgr.cleanUp({ fast: true, preserveSessionStatus: true });
    } finally {
      process.env.LODY_NATIVE_WORKSPACE_META = prevSwitch;
    }
    expect(env.client.connectionState).toBe('connected');
    expect(await env.client.engineInfo()).toBeDefined();
  }, 60_000);
});
