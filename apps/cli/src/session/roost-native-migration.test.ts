import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { LoroRepo } from 'loro-repo';
import { SqliteRepoStore } from 'loro-repo/storage/sqlite';
import { Identity } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { getLoroSessionHistoryStreamId, type SessionId, type WorkspaceId } from '@lody/shared';
import { isNativeMigrationDeferred } from '@lody/shared/native-legacy-backlog';
import {
  connectNativeRepo,
  isLegacyRoomPublished,
  nativeNamespaceRemote,
  nativeSupportsRoost,
  setNativeNamespaceEncryption,
  setNativeNamespaceWriter,
  setNativeWriterState,
  type NativeRoostRepoClient,
} from '@lody/shared/node/native-repo';
import { attachNativeCloudWorkspace } from '@lody/shared/node/native-cloud-workspace';
import {
  attachNativeEncryptedWorkspace,
  nativeLocalIdentities,
  nativePendingWipeMarker,
} from '@lody/shared/node/native-encrypted-workspace';
import { getDefaultLogger } from '@/utils/logger';
import { encodeRoostContentText } from './roost-history-port';
import {
  ROOST_HISTORY_GENERATION_NEXT_KEY,
  RoostHistoryGeneration,
} from './roost-history-generation';
import {
  assertLegacyRoostMigrationReady,
  discoverLegacyRoostStreamIds,
  exportLegacyTurnUpdatesAdaptive,
  exportNativeRoostStreamsToLegacy,
  importLegacyRoostStreams,
  mergeRustRoostIntoLegacy,
} from './roost-native-migration';
import { RepoRoostNativeClient } from './roost-native-repo-adapter';
import { nativeRoostOwnerFromLegacySeed } from '@lody/shared/node/native-roost-client';
import { RoostStreamsSyncLegacy } from './roost-streams-sync';
import { loadRoostOwnerLegacy } from './roost-writer-identity';

const hostScript = fileURLToPath(
  new URL('../../../../packages/shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
);
const launcher = () => ({ command: process.execPath, args: [hostScript] });

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

async function readHostPid(dataDir: string): Promise<number> {
  const raw = JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as { pid: number };
  return raw.pid;
}

async function openRealNativeHost(tag: string): Promise<{
  readonly dataDir: string;
  readonly client: NativeRoostRepoClient;
  readonly close: () => Promise<void>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), `lody-roost-mig-host-${tag}-`));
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
  const dir = await mkdtemp(join(tmpdir(), 'lody-roost-mig-riverrun-'));
  const dbPath = join(dir, 'riverrun.sqlite');
  const server = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    protocol: 'http1',
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.close());
  for (const bucket of buckets) {
    const res = await fetch(`${server.baseUrl}/ds/${bucket}`, { method: 'PUT' });
    expect(res.ok || res.status === 409).toBe(true);
  }
  return { baseUrl: server.baseUrl as string, dbPath };
}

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

const canonicalJson = (value: unknown): string => encodeRoostContentText(value);

describe('Zero-mock bidirectional legacy Roost migration (real NAPI host + real RoostNativeClient + real sqlite-riverrun)', () => {
  it('losslessly migrates confirmed vs unconfirmed cloud turns, foreign authorship, >4 MiB chunked streams, rotated generations, and rollback write-back', async () => {
    const streams = await startRealStreamsServer(['lody']);
    const hostA = await openRealNativeHost('cloud-a');
    const hostB = await openRealNativeHost('cloud-b');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-mig-work-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const workspaceId = 'ws-mig-roost' as WorkspaceId;
    const localSeed = new Uint8Array(32).fill(0x41);
    const foreignSeed = new Uint8Array(32).fill(0x42);
    const legacyDbPath = join(workDir, 'legacy-roost.sqlite3');
    const foreignDbPath = join(workDir, 'foreign-roost.sqlite3');
    const rollbackDbPath = join(workDir, 'rollback-roost.sqlite3');
    await loadRoostOwnerLegacy(legacyDbPath, localSeed);
    await loadRoostOwnerLegacy(foreignDbPath, foreignSeed);

    const sessCloud = 'sess-mig-cloud' as SessionId;
    const streamCloud = getLoroSessionHistoryStreamId(workspaceId, sessCloud);
    const sessChunked = 'sess-mig-chunked' as SessionId;
    const streamChunked = getLoroSessionHistoryStreamId(workspaceId, sessChunked);
    const sessGen = 'sess-mig-gen' as SessionId;
    const streamGenRoot = getLoroSessionHistoryStreamId(workspaceId, sessGen);
    const streamGenChild = `${streamGenRoot}:generation:gen-2`;

    const foreignLegacy = new RoostNativeClient({
      dbPath: foreignDbPath,
      owner: Identity.fromLegacySeed(foreignSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    const legacy = new RoostNativeClient({
      dbPath: legacyDbPath,
      owner: Identity.fromLegacySeed(localSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await Promise.all([foreignLegacy.ready, legacy.ready]);

    let foreignTurnId!: Uint8Array;
    let confirmedLocalTurnId!: Uint8Array;
    let unconfirmedLocalTurnId!: Uint8Array;
    let unconfirmedSealHash!: Uint8Array;
    let chunkedTurnIds: Uint8Array[] = [];
    let childTurnId!: Uint8Array;

    try {
      const fStream = foreignLegacy.stream(streamCloud);
      const fCreated = await fStream.create(
        [],
        canonicalJson({ role: 'foreign', text: 'from-peer' })
      );
      foreignTurnId = fCreated.updates[0]!.turnId;
      await fStream.seal(foreignTurnId, 1n);
      const foreignBatch = await fStream.exportUpdates(foreignTurnId, 0n, 16n);

      const lStream = legacy.stream(streamCloud);
      await lStream.importPartialBatch(foreignBatch);
      const fHdr = await lStream.readTurnHeader(foreignTurnId);
      expect(fHdr.kind).toBe('found');
      const foreignParent = {
        id: foreignTurnId,
        hash: fHdr.kind === 'found' ? fHdr.turn.sealed! : new Uint8Array(),
      };

      const confirmedCreated = await lStream.create(
        [foreignParent],
        canonicalJson({ role: 'local', text: 'confirmed-via-legacy-streams' })
      );
      confirmedLocalTurnId = confirmedCreated.updates[0]!.turnId;
      await lStream.seal(confirmedLocalTurnId, 1n);
      const cHdr = await lStream.readTurnHeader(confirmedLocalTurnId);
      expect(cHdr.kind).toBe('found');

      const legacySync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: streams.baseUrl,
        bucketId: 'lody',
        acquireOwner: async () => ({
          client: legacy,
          owner: Identity.fromLegacySeed(localSeed).owner(),
          release: async () => undefined,
        }),
        webSocketEnabled: false,
        auth: () => Effect.succeed('mig-tok'),
        isOwned: async () => true,
        isSessionActive: () => true,
        logger: getDefaultLogger(),
      });
      try {
        expect(await legacySync.syncSession(sessCloud, { timeoutMs: 15_000 })).toBe(true);
      } finally {
        await legacySync.close();
      }

      const unconfirmedCreated = await lStream.create(
        [
          {
            id: confirmedLocalTurnId,
            hash: cHdr.kind === 'found' ? cHdr.turn.sealed! : new Uint8Array(),
          },
        ],
        canonicalJson({ role: 'local', text: 'offline-unconfirmed-local' })
      );
      unconfirmedLocalTurnId = unconfirmedCreated.updates[0]!.turnId;
      await lStream.seal(unconfirmedLocalTurnId, 1n);
      const uHdr = await lStream.readTurnHeader(unconfirmedLocalTurnId);
      expect(uHdr.kind).toBe('found');
      unconfirmedSealHash = uHdr.kind === 'found' ? uHdr.turn.sealed! : new Uint8Array();

      const chunkStream = legacy.stream(streamChunked);
      for (let i = 0; i < 5; i += 1) {
        const bigText = randomBytes(500 * 1024).toString('hex'); // 1 MiB hex per turn => > 5 MiB total
        const created = await chunkStream.create([], canonicalJson({ idx: i, blob: bigText }));
        const turnId = created.updates[0]!.turnId;
        await chunkStream.seal(turnId, 1n);
        chunkedTurnIds.push(turnId);
      }

      const gRoot = legacy.stream(streamGenRoot);
      const actCreated = await gRoot.create(
        [],
        canonicalJson({ version: 1, previous: streamGenRoot, next: streamGenChild })
      );
      const actTurnId = actCreated.updates[0]!.turnId;
      await gRoot.seal(actTurnId, 1n);
      await gRoot.compareAndWriteIndex(
        [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: null }],
        [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: actTurnId }]
      );
      const gChild = legacy.stream(streamGenChild);
      const childCreated = await gChild.create([], canonicalJson({ text: 'rotated-gen-turn' }));
      childTurnId = childCreated.updates[0]!.turnId;
      await gChild.seal(childTurnId, 1n);
    } finally {
      await Promise.all([foreignLegacy.close(), legacy.close()]);
    }

    expect(discoverLegacyRoostStreamIds(legacyDbPath, workspaceId)).toEqual(
      [streamCloud, streamChunked, streamGenRoot, streamGenChild].sort()
    );

    const attachCloud = (client: NativeRoostRepoClient) =>
      attachNativeCloudWorkspace({
        client,
        workspaceId,
        streamsToken: async () => ({
          token: 'mig-tok',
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

    const imported = await importLegacyRoostStreams({
      client: hostA.client,
      workspaceId,
      roostDbPath: legacyDbPath,
      isCloudSynced: true,
      isEncrypted: false,
      source: 'cli-sqlite',
    });
    expect(imported).toBe(4);

    expect(
      await importLegacyRoostStreams({
        client: hostA.client,
        workspaceId,
        roostDbPath: legacyDbPath,
        isCloudSynced: true,
        isEncrypted: false,
        source: 'cli-sqlite',
      })
    ).toBe(0);

    const adapterA = new RepoRoostNativeClient(
      hostA.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(localSeed)
    );
    const adapterB = new RepoRoostNativeClient(
      hostB.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(foreignSeed)
    );
    cleanups.push(() => adapterA.closeAsync());
    cleanups.push(() => adapterB.closeAsync());

    const nativeForeignHdr = await adapterA.stream(streamCloud).readTurnHeader(foreignTurnId);
    expect(nativeForeignHdr.kind).toBe('found');
    if (nativeForeignHdr.kind === 'found') {
      expect(Buffer.from(nativeForeignHdr.turn.owner).toString('hex')).toBe(
        Buffer.from(Identity.fromLegacySeed(foreignSeed).owner()).toString('hex')
      );
    }

    for (const turnId of chunkedTurnIds) {
      expect((await adapterA.stream(streamChunked).readTurnHeader(turnId)).kind).toBe('found');
    }

    await hostA.client.syncNamespace(workspaceId);
    await hostB.client.createRoom(
      workspaceId,
      { kind: 'roost_stream', id: streamCloud },
      'plaintext'
    );
    await hostB.client.syncRooms(
      workspaceId,
      [{ kind: 'roost_stream', id: streamCloud }],
      nativeNamespaceRemote(hostB.client, workspaceId)!,
      { pullOnly: true }
    );
    const peerConfirmedHdr = await adapterB
      .stream(streamCloud)
      .readTurnHeader(confirmedLocalTurnId);
    expect(peerConfirmedHdr.kind).toBe('found');
    const peerUnconfirmedHdr = await adapterB
      .stream(streamCloud)
      .readTurnHeader(unconfirmedLocalTurnId);
    expect(peerUnconfirmedHdr.kind).toBe('found');
    if (peerUnconfirmedHdr.kind === 'found') {
      expect(Buffer.from(peerUnconfirmedHdr.turn.sealed!).toString('hex')).toBe(
        Buffer.from(unconfirmedSealHash).toString('hex')
      );
    }

    const extraNative = await adapterA
      .stream(streamCloud)
      .create([], JSON.stringify({ role: 'native-new', text: 'written-natively' }));
    const extraNativeTurnId = extraNative.updates[0]!.turnId;
    await adapterA.stream(streamCloud).seal(extraNativeTurnId, 1n);

    const legacyRepoStore = new SqliteRepoStore({ path: join(workDir, 'rollback-repo.sqlite3') });
    const legacyRepo = await LoroRepo.create({
      storageAdapter: legacyRepoStore.storage,
      metaDebounceCommitMs: 0,
    });
    cleanups.push(async () => {
      await legacyRepo.destroy();
      legacyRepoStore.close();
    });

    const exportedCount = await exportNativeRoostStreamsToLegacy({
      client: hostA.client,
      workspaceId,
      legacyRepo,
      roostDbPath: rollbackDbPath,
    });
    expect(exportedCount).toBe(4);

    const verifyLegacy = new RoostNativeClient({
      dbPath: rollbackDbPath,
      owner: Identity.fromLegacySeed(localSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await verifyLegacy.ready;
    try {
      const rbCloud = verifyLegacy.stream(streamCloud);
      expect((await rbCloud.readTurnHeader(foreignTurnId)).kind).toBe('found');
      expect((await rbCloud.readTurnHeader(confirmedLocalTurnId)).kind).toBe('found');
      expect((await rbCloud.readTurnHeader(unconfirmedLocalTurnId)).kind).toBe('found');
      expect((await rbCloud.readTurnHeader(extraNativeTurnId)).kind).toBe('found');
      for (const turnId of chunkedTurnIds) {
        expect((await verifyLegacy.stream(streamChunked).readTurnHeader(turnId)).kind).toBe(
          'found'
        );
      }
      const [rbNextPtr] = await verifyLegacy
        .stream(streamGenRoot)
        .readIndex([ROOST_HISTORY_GENERATION_NEXT_KEY]);
      expect(rbNextPtr).not.toBeNull();
      expect((await verifyLegacy.stream(streamGenChild).readTurnHeader(childTurnId)).kind).toBe(
        'found'
      );
    } finally {
      await verifyLegacy.close();
    }
  }, 60_000);

  it('fails closed on encrypted unconfirmed turns when writer is pending, read-only, or retired, while allowing foreign-only read-only import and retrying cleanly once bound', async () => {
    const streams = await startRealStreamsServer(['lody-ec']);
    const hostA = await openRealNativeHost('enc-mig-a');
    const hostB = await openRealNativeHost('enc-mig-b');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-enc-mig-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const workspaceId = 'ws-enc-mig' as WorkspaceId;
    const localSeed = new Uint8Array(32).fill(0x71);
    const foreignSeed = new Uint8Array(32).fill(0x72);
    const unconfirmedDb = join(workDir, 'unconfirmed-enc.sqlite3');
    const foreignOnlyDb = join(workDir, 'foreign-only-enc.sqlite3');
    const foreignSrcDb = join(workDir, 'foreign-src-enc.sqlite3');
    await loadRoostOwnerLegacy(unconfirmedDb, localSeed);
    await loadRoostOwnerLegacy(foreignOnlyDb, localSeed);
    await loadRoostOwnerLegacy(foreignSrcDb, foreignSeed);

    const unconfirmedStreamId = getLoroSessionHistoryStreamId(
      workspaceId,
      'sess-enc-unconfirmed' as SessionId
    );
    const foreignOnlyStreamId = getLoroSessionHistoryStreamId(
      workspaceId,
      'sess-enc-foreign-only' as SessionId
    );
    const secretPayload = 'ENCRYPTED_MIGRATED_OFFLINE_TURN_SECRET_777';

    const srcClient = new RoostNativeClient({
      dbPath: foreignSrcDb,
      owner: Identity.fromLegacySeed(foreignSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    const uncClient = new RoostNativeClient({
      dbPath: unconfirmedDb,
      owner: Identity.fromLegacySeed(localSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    const fOnlyClient = new RoostNativeClient({
      dbPath: foreignOnlyDb,
      owner: Identity.fromLegacySeed(localSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await Promise.all([srcClient.ready, uncClient.ready, fOnlyClient.ready]);
    let unconfirmedTurnId!: Uint8Array;
    let foreignTurnId!: Uint8Array;
    try {
      const fCreated = await srcClient
        .stream(foreignOnlyStreamId)
        .create([], canonicalJson({ author: 'peer', text: 'foreign-encrypted-turn' }));
      foreignTurnId = fCreated.updates[0]!.turnId;
      await srcClient.stream(foreignOnlyStreamId).seal(foreignTurnId, 1n);
      const foreignBatch = await srcClient
        .stream(foreignOnlyStreamId)
        .exportUpdates(foreignTurnId, 0n, 16n);
      await fOnlyClient.stream(foreignOnlyStreamId).importPartialBatch(foreignBatch);

      const uCreated = await uncClient
        .stream(unconfirmedStreamId)
        .create([], canonicalJson({ author: 'local', text: secretPayload }));
      unconfirmedTurnId = uCreated.updates[0]!.turnId;
      await uncClient.stream(unconfirmedStreamId).seal(unconfirmedTurnId, 1n);
      // Also store an alphabetically-earlier foreign-only stream in the same DB to verify
      // atomic deferral writes zero MIGRATIONS_ROOM markers before deferring on the local stream.
      const earlierForeignStreamId = getLoroSessionHistoryStreamId(
        workspaceId,
        'sess-aaa-foreign-before-local' as SessionId
      );
      const efCreated = await srcClient
        .stream(earlierForeignStreamId)
        .create([], canonicalJson({ author: 'peer', text: 'earlier-foreign-turn' }));
      await srcClient.stream(earlierForeignStreamId).seal(efCreated.updates[0]!.turnId, 1n);
      const efBatch = await srcClient
        .stream(earlierForeignStreamId)
        .exportUpdates(efCreated.updates[0]!.turnId, 0n, 16n);
      await uncClient.stream(earlierForeignStreamId).importPartialBatch(efBatch);
    } finally {
      await Promise.all([srcClient.close(), uncClient.close(), fOnlyClient.close()]);
    }

    setNativeNamespaceEncryption(hostA.client, workspaceId, 'encrypted');
    setNativeNamespaceWriter(hostA.client, workspaceId, 'machine:writer-a');

    setNativeWriterState(hostA.client, workspaceId, 'pending');
    await expect(
      importLegacyRoostStreams({
        client: hostA.client,
        workspaceId,
        roostDbPath: unconfirmedDb,
        isCloudSynced: true,
        isEncrypted: true,
        source: 'cli',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        isNativeMigrationDeferred(err) &&
        err instanceof Error &&
        'reason' in err &&
        err.reason === 'keys_not_installed'
    );
    expect(
      await isLegacyRoomPublished(
        hostA.client,
        workspaceId,
        { kind: 'roost_stream', id: unconfirmedStreamId },
        'cli'
      )
    ).toBe(false);

    setNativeWriterState(hostA.client, workspaceId, 'read-only');
    await expect(
      importLegacyRoostStreams({
        client: hostA.client,
        workspaceId,
        roostDbPath: unconfirmedDb,
        isCloudSynced: true,
        isEncrypted: true,
        source: 'cli',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        isNativeMigrationDeferred(err) &&
        err instanceof Error &&
        'reason' in err &&
        err.reason === 'writer_not_bound'
    );
    expect(
      await isLegacyRoomPublished(
        hostA.client,
        workspaceId,
        { kind: 'roost_stream', id: unconfirmedStreamId },
        'cli'
      )
    ).toBe(false);
    expect(
      await isLegacyRoomPublished(
        hostA.client,
        workspaceId,
        {
          kind: 'roost_stream',
          id: getLoroSessionHistoryStreamId(
            workspaceId,
            'sess-aaa-foreign-before-local' as SessionId
          ),
        },
        'cli'
      )
    ).toBe(false);

    setNativeWriterState(hostA.client, workspaceId, 'retired');
    await expect(
      importLegacyRoostStreams({
        client: hostA.client,
        workspaceId,
        roostDbPath: unconfirmedDb,
        isCloudSynced: true,
        isEncrypted: true,
        source: 'cli',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        isNativeMigrationDeferred(err) &&
        err instanceof Error &&
        'reason' in err &&
        err.reason === 'writer_not_bound'
    );
    expect(
      await isLegacyRoomPublished(
        hostA.client,
        workspaceId,
        { kind: 'roost_stream', id: unconfirmedStreamId },
        'cli'
      )
    ).toBe(false);

    setNativeWriterState(hostA.client, workspaceId, 'read-only');
    expect(
      await importLegacyRoostStreams({
        client: hostA.client,
        workspaceId,
        roostDbPath: foreignOnlyDb,
        isCloudSynced: true,
        isEncrypted: true,
        source: 'cli',
      })
    ).toBe(1);
    const adapterCheck = new RepoRoostNativeClient(
      hostA.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(localSeed)
    );
    cleanups.push(() => adapterCheck.closeAsync());
    const foreignHdr = await adapterCheck.stream(foreignOnlyStreamId).readTurnHeader(foreignTurnId);
    expect(foreignHdr.kind).toBe('found');
    if (foreignHdr.kind === 'found') {
      expect(Buffer.from(foreignHdr.turn.owner).toString('hex')).toBe(
        Buffer.from(Identity.fromLegacySeed(foreignSeed).owner()).toString('hex')
      );
    }

    const genesis = new Uint8Array(32).fill(0x88);
    const genesisHash = Buffer.from(genesis).toString('hex');
    const epochKey = new Uint8Array(32).fill(0x99);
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
    const devA = new Uint8Array(32).fill(0xaa);
    const devB = new Uint8Array(32).fill(0xbb);
    const admitted = [
      { deviceId: devA, publicKey: pubA },
      { deviceId: devB, publicKey: pubB },
    ];
    const attachEnc = (
      host: Awaited<ReturnType<typeof openRealNativeHost>>,
      writer: string,
      deviceId: Uint8Array,
      pkcs8: Uint8Array
    ) =>
      attachNativeEncryptedWorkspace({
        client: host.client,
        workspaceId,
        genesisHash,
        writer,
        contentToken: async () => ({
          token: 'enc-mig-tok',
          bucketId: 'lody-ec',
          gatewayBaseUrl: streams.baseUrl,
          expiresIn: 600,
        }),
        syncKeyring: async () => {
          await host.client.keyringConfigure(workspaceId, genesis, { contentVersion: 1 });
          await host.client.keyringAdmitDevices(workspaceId, admitted);
          await host.client.keyringInstallEpoch(workspaceId, 0, epochKey);
          await host.client.keyringSetDeviceSigner(workspaceId, writer, deviceId, pkcs8);
          await host.client.keyringSetSealEpoch(workspaceId, 0);
          return { mayWrite: true };
        },
        pendingWipe: nativePendingWipeMarker(host.dataDir, workspaceId),
        identities: nativeLocalIdentities(host.dataDir, workspaceId),
        webSocket: false,
      });
    const handleA = await attachEnc(hostA, 'machine:writer-a', devA, pkcs8A);
    const handleB = await attachEnc(hostB, 'machine:writer-b', devB, pkcs8B);
    cleanups.push(async () => {
      handleA.close();
      handleB.close();
    });
    await waitForCondition(() => nativeNamespaceRemote(hostA.client, workspaceId) !== undefined);
    await waitForCondition(() => nativeNamespaceRemote(hostB.client, workspaceId) !== undefined);

    expect(
      await importLegacyRoostStreams({
        client: hostA.client,
        workspaceId,
        roostDbPath: unconfirmedDb,
        isCloudSynced: true,
        isEncrypted: true,
        source: 'cli',
      })
    ).toBe(2);

    const adapterA = new RepoRoostNativeClient(
      hostA.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(localSeed)
    );
    const adapterB = new RepoRoostNativeClient(
      hostB.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(foreignSeed)
    );
    cleanups.push(() => adapterA.closeAsync());
    cleanups.push(() => adapterB.closeAsync());
    expect(await adapterA.syncStream(unconfirmedStreamId, { timeoutMs: 15_000 })).toBe(true);
    expect(
      await adapterB.syncStream(unconfirmedStreamId, { pullOnly: true, timeoutMs: 15_000 })
    ).toBe(true);
    const peerTurn = await adapterB.stream(unconfirmedStreamId).readTurn(unconfirmedTurnId);
    expect(peerTurn.kind).toBe('found');
    if (peerTurn.kind === 'found') {
      expect(peerTurn.turn.contentJson).toContain(secretPayload);
    }
    const dbBytes = await readFile(streams.dbPath);
    expect(dbBytes.includes(Buffer.from(secretPayload))).toBe(false);
  }, 60_000);

  it('hydrates >500 KiB cloud-confirmed parent turns before staging so unconfirmed children upload without re-uploading confirmed parents', async () => {
    const streams = await startRealStreamsServer(['lody']);
    const hostA = await openRealNativeHost('mig-confirmed-parent-a');
    const hostB = await openRealNativeHost('mig-confirmed-parent-b');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-mig-confirmed-parent-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const workspaceId = 'ws-roost-mig-confirmed-parent' as WorkspaceId;
    const sessionId = 'sess-big-parent' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const roostDbPath = join(workDir, 'roost-history.sqlite3');
    const seedA = new Uint8Array(32).fill(0x71);
    const seedB = new Uint8Array(32).fill(0x72);
    await loadRoostOwnerLegacy(roostDbPath, seedA);

    const legacyClient = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seedA).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacyClient.ready;
    let parentId!: Uint8Array;
    let childId!: Uint8Array;
    try {
      const s = legacyClient.stream(streamId);
      const pCreated = await s.create(
        [],
        encodeRoostContentText(`PARENT:${randomBytes(240 * 1024).toString('base64')}`)
      );
      parentId = pCreated.updates[0]!.turnId;
      await s.seal(parentId, 1n);
      const pHeader = await s.readTurnHeader(parentId);
      if (pHeader.kind !== 'found' || !pHeader.turn.sealed) {
        throw new Error('expected sealed parent P');
      }

      const legacySync = new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: streams.baseUrl,
        bucketId: 'lody',
        acquireOwner: async () => ({
          client: legacyClient,
          owner: Identity.fromLegacySeed(seedA).owner(),
          release: async () => undefined,
        }),
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-legacy'),
        isOwned: async () => true,
        isSessionActive: () => true,
        logger: getDefaultLogger(),
      });
      try {
        expect(await legacySync.syncSession(sessionId, { timeoutMs: 15_000 })).toBe(true);
        const p2Created = await s.create(
          [],
          encodeRoostContentText(`TAIL:${randomBytes(240 * 1024).toString('base64')}`)
        );
        await s.seal(p2Created.updates[0]!.turnId, 1n);
        expect(await legacySync.syncSession(sessionId, { timeoutMs: 15_000 })).toBe(true);
      } finally {
        await legacySync.close();
      }

      const uCreated = await s.create(
        [{ id: parentId, hash: pHeader.turn.sealed }],
        encodeRoostContentText('CHILD_AFTER_BIG_PARENT_U')
      );
      childId = uCreated.updates[0]!.turnId;
      await s.seal(childId, 1n);
    } finally {
      await legacyClient.close();
    }

    const getStreamBytes = async () => {
      const res = await fetch(
        `${streams.baseUrl}/ds/lody/${encodeURIComponent(streamId)}?offset=-1`
      );
      expect(res.ok).toBe(true);
      return (await res.arrayBuffer()).byteLength;
    };
    const bytesBefore = await getStreamBytes();
    expect(bytesBefore).toBeGreaterThan(500 * 1024);

    const imported = await importLegacyRoostStreams({
      client: hostA.client,
      workspaceId,
      roostDbPath,
      isCloudSynced: true,
      isEncrypted: false,
      source: 'cli-sqlite',
    });
    expect(imported).toBe(1);

    const cloudA = await attachNativeCloudWorkspace({
      client: hostA.client,
      workspaceId,
      streamsToken: async () => ({
        token: 'tok-a',
        expiresIn: 300,
        gatewayBaseUrl: streams.baseUrl,
        bucketId: 'lody',
      }),
      webSocket: false,
    });
    const cloudB = await attachNativeCloudWorkspace({
      client: hostB.client,
      workspaceId,
      streamsToken: async () => ({
        token: 'tok-b',
        expiresIn: 300,
        gatewayBaseUrl: streams.baseUrl,
        bucketId: 'lody',
      }),
      webSocket: false,
    });
    cleanups.push(
      async () => cloudA.close(),
      async () => cloudB.close()
    );

    const adapterA = new RepoRoostNativeClient(
      hostA.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(seedA),
      {
        expectsCloudSync: true,
      }
    );
    const adapterB = new RepoRoostNativeClient(
      hostB.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(seedB),
      {
        expectsCloudSync: true,
      }
    );
    cleanups.push(
      () => adapterA.closeAsync(),
      () => adapterB.closeAsync()
    );

    expect(await adapterA.syncStream(streamId, { timeoutMs: 15_000 })).toBe(true);
    const bytesAfter = await getStreamBytes();
    expect(bytesAfter - bytesBefore).toBeGreaterThan(0);
    expect(bytesAfter - bytesBefore).toBeLessThan(64 * 1024);
    expect(await adapterB.syncStream(streamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(true);
    const readU = await adapterB.stream(streamId).readTurn(childId);
    expect(readU.kind).toBe('found');
    if (readU.kind === 'found') {
      expect(readU.turn.contentJson).toContain('CHILD_AFTER_BIG_PARENT_U');
    }
  }, 60_000);

  it('imports Rust turns into the active local generation once, without reviving retired history', async () => {
    const host = await openRealNativeHost('rust-local');
    const dir = await mkdtemp(join(tmpdir(), 'lody-rust-handoff-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspaceId = 'lw_test' as WorkspaceId;
    const roostDbPath = join(dir, 'history.sqlite3');
    const owner = await loadRoostOwnerLegacy(roostDbPath);
    const open = () =>
      new RoostNativeClient({
        dbPath: roostDbPath,
        owner: owner.ownerId,
        allowedOwners: 'any',
        maxQueuedRequests: 32,
        maxQueuedBytes: 40 * 1024 * 1024,
      });
    const sessionId = 'synthetic' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const before = open();
    let active: string;
    try {
      await before.ready;
      const generation = new RoostHistoryGeneration(before, owner.ownerId, sessionId, workspaceId);
      await generation.replace([], 'replace-for-handoff');
      active = generation.observationStream;
      expect(active).not.toBe(streamId);
    } finally {
      await before.close();
    }
    const rust = new RepoRoostNativeClient(
      host.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x73))
    );
    cleanups.push(() => rust.closeAsync());
    const source = rust.stream(streamId);
    const result = await source.create([], encodeRoostContentText('written on Rust'));
    const id = result.updates[0]!.turnId;
    await source.seal(id, 1n);
    const merge = (id: string) =>
      mergeRustRoostIntoLegacy({
        client: host.client,
        workspaceId,
        streamIds: [id],
        roostDbPath,
      });
    await expect(merge('lw_elsewhere:sh:synthetic')).rejects.toThrow('Invalid local session');
    await merge(streamId);
    await merge(streamId);
    const after = open();
    try {
      await after.ready;
      const generation = new RoostHistoryGeneration(after, owner.ownerId, sessionId, workspaceId);
      await generation.resolve();
      expect(generation.observationStream).toBe(active);
      const read = await generation.host.readTurn(id);
      expect(read.kind).toBe('found');
      if (read.kind === 'found') {
        expect(read.turn.contentJson).toContain('written on Rust');
        expect(read.turn.sealed).not.toBeNull();
      }
      expect((await after.stream(streamId).readTurnHeader(id)).kind).toBe('notFound');
    } finally {
      await after.close();
    }
  });

  it('deduplicates repeated streamIds, follows multi-hop generations without reviving retired history, and handles adaptive frame-budget batching', async () => {
    const host = await openRealNativeHost('rust-local-gen-batch');
    const dir = await mkdtemp(join(tmpdir(), 'lody-rust-handoff-batch-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspaceId = 'lw_test_merge' as WorkspaceId;
    const roostDbPath = join(dir, 'history.sqlite3');
    const owner = await loadRoostOwnerLegacy(roostDbPath);
    const open = () =>
      new RoostNativeClient({
        dbPath: roostDbPath,
        owner: owner.ownerId,
        allowedOwners: 'any',
        maxQueuedRequests: 32,
        maxQueuedBytes: 40 * 1024 * 1024,
      });

    const sessionA = 'gen-chain' as SessionId;
    const sessionB = 'second' as SessionId;
    const streamA = getLoroSessionHistoryStreamId(workspaceId, sessionA);
    const streamB = getLoroSessionHistoryStreamId(workspaceId, sessionB);

    const before = open();
    let retiredRootTurnId: Uint8Array;
    let retiredRootBatch: Uint8Array;
    let retiredEditableId: Uint8Array;
    let retiredEditableBatch: Uint8Array;
    let retiredGen1TurnId: Uint8Array;
    let gen1: string;
    let gen2: string;
    try {
      await before.ready;
      const rootCreated = await before
        .stream(streamA)
        .create([], encodeRoostContentText('retired-root-turn'));
      const rootId = rootCreated.updates[0]?.turnId;
      if (!rootId) throw new Error('expected retired root turn id');
      retiredRootTurnId = rootId;
      await before.stream(streamA).seal(retiredRootTurnId, 1n);
      retiredRootBatch = await before.stream(streamA).exportUpdates(retiredRootTurnId, 0n, 16n);

      const editableCreated = await before
        .stream(streamA)
        .create([], encodeRoostContentText('retired-editable-turn'));
      const editId = editableCreated.updates[0]?.turnId;
      if (!editId) throw new Error('expected retired editable turn id');
      retiredEditableId = editId;
      retiredEditableBatch = await before.stream(streamA).exportUpdates(retiredEditableId, 0n, 16n);

      const generation = new RoostHistoryGeneration(before, owner.ownerId, sessionA, workspaceId);
      await generation.replace([], 'replace-hop-1');
      gen1 = generation.observationStream;

      const gen1Created = await before
        .stream(gen1)
        .create([], encodeRoostContentText('retired-gen1-turn'));
      const g1Id = gen1Created.updates[0]?.turnId;
      if (!g1Id) throw new Error('expected retired gen1 turn id');
      retiredGen1TurnId = g1Id;
      await before.stream(gen1).seal(retiredGen1TurnId, 1n);

      await generation.replace([], 'replace-hop-2');
      gen2 = generation.observationStream;
      expect(gen2).not.toBe(streamA);
      expect(gen2).not.toBe(gen1);
    } finally {
      await before.close();
    }

    const rust = new RepoRoostNativeClient(
      host.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x76))
    );
    cleanups.push(() => rust.closeAsync());

    // Simulate Rust having read the retired root turn before Node rotated generations.
    await host.client.createRoom(workspaceId, { kind: 'roost_stream', id: streamA }, 'plaintext');
    await host.client.importRoomState(
      workspaceId,
      { kind: 'roost_stream', id: streamA },
      { updates: [retiredRootBatch], enqueueOutbox: false }
    );

    const sourceA = rust.stream(streamA);
    const createdA = await sourceA.create([], JSON.stringify({ text: 'chunk-0' }));
    const turnAId = createdA.updates[0]?.turnId;
    if (!turnAId) throw new Error('expected turnA id');
    for (let i = 1; i <= 5; i += 1) {
      await sourceA.edit(turnAId, BigInt(i), [
        { kind: 'appendText', path: [{ key: 'text' }], text: `-${i}` },
      ]);
    }
    await sourceA.seal(turnAId, 6n);

    const sourceB = rust.stream(streamB);
    const createdB = await sourceB.create([], encodeRoostContentText('stream-b-turn'));
    const turnBId = createdB.updates[0]?.turnId;
    if (!turnBId) throw new Error('expected turnB id');
    await sourceB.seal(turnBId, 1n);

    const headersReadCounts = new Map<string, number>();
    const exportLimitsA: number[] = [];
    const origRoostRead = host.client.roostRead.bind(host.client);
    const observedClient = new Proxy(host.client, {
      get(target, prop, receiver) {
        if (prop === 'roostRead') {
          return async (
            ns: string,
            room: { kind: string; id: string },
            query: { kind: string; limit?: number }
          ) => {
            if (query.kind === 'headers') {
              headersReadCounts.set(room.id, (headersReadCounts.get(room.id) ?? 0) + 1);
            }
            if (
              query.kind === 'export_updates' &&
              room.id === streamA &&
              typeof query.limit === 'number'
            ) {
              exportLimitsA.push(query.limit);
              if (query.limit > 2) {
                const { RepoRpcError } = await import('@loro-dev/loro-repo-client');
                throw new RepoRpcError(
                  'invalid_patch',
                  'Roost result exceeds frame budget; select a smaller batch'
                );
              }
            }
            return origRoostRead(ns, room as never, query as never);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }) as NativeRoostRepoClient;

    const firstHistory: string[] = [];
    const firstImported = await mergeRustRoostIntoLegacy({
      client: observedClient,
      workspaceId,
      roostDbPath,
      streamIds: [streamA, streamA, streamB, streamA],
      onHistory: (id) => firstHistory.push(id),
    });
    expect(firstImported).toBe(2);
    expect(firstHistory).toEqual([streamA, streamB]);
    // Multi-generation streamA does a verify pass then a streaming import pass; single-gen streamB reads once.
    expect(headersReadCounts.get(streamA)).toBe(2);
    expect(headersReadCounts.get(streamB)).toBe(1);
    expect(exportLimitsA.some((l) => l > 2)).toBe(true);
    expect(exportLimitsA.some((l) => l <= 2)).toBe(true);

    // Re-running on already merged streams stays idempotent.
    expect(
      await mergeRustRoostIntoLegacy({
        client: host.client,
        workspaceId,
        roostDbPath,
        streamIds: [streamA, streamB],
      })
    ).toBe(2);

    // Diverging a retired turn on Rust must reject the stream without advancing gen2 or losing source.
    await host.client.importRoomState(
      workspaceId,
      { kind: 'roost_stream', id: streamA },
      { updates: [retiredEditableBatch], enqueueOutbox: false }
    );
    const rustNodeOwner = new RepoRoostNativeClient(host.client, workspaceId, owner);
    cleanups.push(() => rustNodeOwner.closeAsync());
    await rustNodeOwner.stream(streamA).seal(retiredEditableId, 1n);
    const blockedCreated = await sourceA.create([], encodeRoostContentText('blocked-after-div'));
    const blockedNewTurnId = blockedCreated.updates[0]?.turnId;
    if (!blockedNewTurnId) throw new Error('expected blocked new turn id');
    const divHistory: string[] = [];
    await expect(
      mergeRustRoostIntoLegacy({
        client: host.client,
        workspaceId,
        roostDbPath,
        streamIds: [streamA],
        onHistory: (id) => divHistory.push(id),
      })
    ).rejects.toThrow('diverges from retired generation');
    expect(divHistory).toEqual([]);
    expect((await sourceA.readTurnHeader(blockedNewTurnId)).kind).toBe('found');

    const after = open();
    try {
      await after.ready;
      const generation = new RoostHistoryGeneration(after, owner.ownerId, sessionA, workspaceId);
      await generation.resolve();
      expect(generation.observationStream).toBe(gen2);

      const readA = await after.stream(gen2).readTurn(turnAId);
      expect(readA.kind).toBe('found');
      if (readA.kind === 'found') {
        expect(readA.turn.nextSeq).toBe(7n);
        expect(readA.turn.sealed).not.toBeNull();
        expect(readA.turn.contentJson).toContain('chunk-0-1-2-3-4-5');
      }
      expect((await after.stream(gen2).readTurnHeader(retiredRootTurnId)).kind).toBe('notFound');
      expect((await after.stream(gen2).readTurnHeader(retiredEditableId)).kind).toBe('notFound');
      expect((await after.stream(gen2).readTurnHeader(blockedNewTurnId)).kind).toBe('notFound');
      expect((await after.stream(gen2).readTurnHeader(retiredGen1TurnId)).kind).toBe('notFound');
      expect((await after.stream(streamA).readTurnHeader(turnAId)).kind).toBe('notFound');
      expect((await after.stream(gen1).readTurnHeader(turnAId)).kind).toBe('notFound');

      const readB = await after.stream(streamB).readTurn(turnBId);
      expect(readB.kind).toBe('found');
      if (readB.kind === 'found') {
        expect(readB.turn.sealed).not.toBeNull();
        expect(readB.turn.contentJson).toContain('stream-b-turn');
      }
    } finally {
      await after.close();
    }
  }, 60_000);

  it('isolates per-stream failures when onStreamError is provided, throws otherwise, and skips empty input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lody-rust-handoff-err-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspaceId = 'lw_test_iso' as WorkspaceId;
    const emptyDbPath = join(dir, 'empty.sqlite3');

    expect(
      await mergeRustRoostIntoLegacy({
        client: {} as NativeRoostRepoClient,
        workspaceId,
        roostDbPath: emptyDbPath,
        streamIds: [],
      })
    ).toBe(0);
    await expect(readFile(emptyDbPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const fatalErrors: Array<{ streamId: string; error: unknown }> = [];
    await expect(
      mergeRustRoostIntoLegacy({
        client: {} as NativeRoostRepoClient,
        workspaceId,
        roostDbPath: emptyDbPath,
        streamIds: [getLoroSessionHistoryStreamId(workspaceId, 'any' as SessionId)],
        onStreamError: (streamId, error) => fatalErrors.push({ streamId, error }),
      })
    ).rejects.toThrow('Missing native Roost support');
    expect(fatalErrors).toEqual([]);

    await expect(
      mergeRustRoostIntoLegacy({
        client: {} as NativeRoostRepoClient,
        workspaceId: 'ws-cloud',
        roostDbPath: emptyDbPath,
        streamIds: [],
        onStreamError: (streamId, error) => fatalErrors.push({ streamId, error }),
      })
    ).rejects.toThrow('Expected a local workspace');

    const host = await openRealNativeHost('rust-local-isolation');
    const roostDbPath = join(dir, 'history.sqlite3');
    const owner = await loadRoostOwnerLegacy(roostDbPath);
    const open = () =>
      new RoostNativeClient({
        dbPath: roostDbPath,
        owner: owner.ownerId,
        allowedOwners: 'any',
        maxQueuedRequests: 32,
        maxQueuedBytes: 40 * 1024 * 1024,
      });

    const streamGoodBefore = getLoroSessionHistoryStreamId(workspaceId, 'good-before' as SessionId);
    const streamGoodAfter = getLoroSessionHistoryStreamId(workspaceId, 'good-after' as SessionId);
    const streamBrokenGen = getLoroSessionHistoryStreamId(workspaceId, 'broken-gen' as SessionId);
    const streamMissingRoom = getLoroSessionHistoryStreamId(
      workspaceId,
      'missing-room' as SessionId
    );
    const streamRejectedFrame = getLoroSessionHistoryStreamId(
      workspaceId,
      'rejected-frame' as SessionId
    );
    const invalidWrongWs = 'lw_other:sh:bad';
    const invalidGenId = `${streamGoodBefore}:generation:retired`;

    // Point broken-gen's root generation pointer to a missing turn so resolve() fails closed.
    const before = open();
    try {
      await before.ready;
      await before
        .stream(streamBrokenGen)
        .compareAndWriteIndex(
          [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: null }],
          [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: new Uint8Array(16).fill(0xee) }]
        );
    } finally {
      await before.close();
    }

    const rust = new RepoRoostNativeClient(
      host.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x77))
    );
    cleanups.push(() => rust.closeAsync());

    const writeSealed = async (streamId: string, text: string): Promise<Uint8Array> => {
      const s = rust.stream(streamId);
      const created = await s.create([], encodeRoostContentText(text));
      const tid = created.updates[0]?.turnId;
      if (!tid) throw new Error(`expected turn id for ${streamId}`);
      await s.seal(tid, 1n);
      return tid;
    };

    const goodBeforeTurnId = await writeSealed(streamGoodBefore, 'good-before');
    const goodAfterTurnId = await writeSealed(streamGoodAfter, 'good-after');
    const brokenGenTurnId = await writeSealed(streamBrokenGen, 'should-not-revive-root');
    await writeSealed(streamRejectedFrame, 'will-be-corrupted');

    const origRoostRead = host.client.roostRead.bind(host.client);
    const faultClient = new Proxy(host.client, {
      get(target, prop, receiver) {
        if (prop === 'roostRead') {
          return async (
            ns: string,
            room: { kind: string; id: string },
            query: { kind: string }
          ) => {
            if (room.id === streamRejectedFrame && query.kind === 'export_updates') {
              return {
                txId: 0,
                roomTxId: 0,
                value: { data: { batch_b64: Buffer.from('not-a-roost-frame').toString('base64') } },
              };
            }
            return origRoostRead(ns, room as never, query as never);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }) as NativeRoostRepoClient;

    // Without onStreamError, each failure mode throws immediately.
    await expect(
      mergeRustRoostIntoLegacy({
        client: faultClient,
        workspaceId,
        roostDbPath,
        streamIds: [invalidGenId],
      })
    ).rejects.toThrow('Invalid local session history stream');
    await expect(
      mergeRustRoostIntoLegacy({
        client: faultClient,
        workspaceId,
        roostDbPath,
        streamIds: [streamBrokenGen],
      })
    ).rejects.toThrow('Roost history activation is unavailable');
    await expect(
      mergeRustRoostIntoLegacy({
        client: faultClient,
        workspaceId,
        roostDbPath,
        streamIds: [streamMissingRoom],
      })
    ).rejects.toThrow();
    await expect(
      mergeRustRoostIntoLegacy({
        client: faultClient,
        workspaceId,
        roostDbPath,
        streamIds: [streamRejectedFrame],
      })
    ).rejects.toThrow();

    // With onStreamError, bad streams are reported once each without blocking healthy streams.
    const errors: Array<{ streamId: string; error: unknown }> = [];
    const imported = await mergeRustRoostIntoLegacy({
      client: faultClient,
      workspaceId,
      roostDbPath,
      streamIds: [
        streamGoodBefore,
        invalidWrongWs,
        invalidGenId,
        streamBrokenGen,
        streamMissingRoom,
        streamMissingRoom,
        streamRejectedFrame,
        streamGoodAfter,
      ],
      onStreamError: (streamId, error) => errors.push({ streamId, error }),
    });
    expect(imported).toBe(2);
    expect(errors.map((entry) => entry.streamId)).toEqual([
      invalidWrongWs,
      invalidGenId,
      streamBrokenGen,
      streamMissingRoom,
      streamRejectedFrame,
    ]);

    const after = open();
    try {
      await after.ready;
      const beforeTurn = await after.stream(streamGoodBefore).readTurn(goodBeforeTurnId);
      expect(beforeTurn.kind).toBe('found');
      if (beforeTurn.kind === 'found') {
        expect(beforeTurn.turn.contentJson).toContain('good-before');
        expect(beforeTurn.turn.sealed).not.toBeNull();
      }
      const afterTurn = await after.stream(streamGoodAfter).readTurn(goodAfterTurnId);
      expect(afterTurn.kind).toBe('found');
      if (afterTurn.kind === 'found') {
        expect(afterTurn.turn.contentJson).toContain('good-after');
        expect(afterTurn.turn.sealed).not.toBeNull();
      }
      // Broken generation must never fall back to writing into the retired root stream.
      expect((await after.stream(streamBrokenGen).readTurnHeader(brokenGenTurnId)).kind).toBe(
        'notFound'
      );
      expect(await after.stream(streamMissingRoom).turnHeadersAfter(null, 10n)).toEqual([]);
      expect(await after.stream(streamRejectedFrame).turnHeadersAfter(null, 10n)).toEqual([]);
    } finally {
      await after.close();
    }
  }, 60_000);

  it('recovers private turns written only by the old native host without copying ordinary history', async () => {
    const host = await openRealNativeHost('mig-old-private');
    const dir = await mkdtemp(join(tmpdir(), 'lody-private-restore-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspaceId = 'ws-private' as WorkspaceId;
    const roostDbPath = join(dir, 'history.sqlite3');
    const seed = new Uint8Array(32).fill(0x73);
    await loadRoostOwnerLegacy(roostDbPath, seed);
    const adapter = new RepoRoostNativeClient(
      host.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(seed)
    );
    cleanups.push(() => adapter.closeAsync());
    const streamId = getLoroSessionHistoryStreamId(workspaceId, 'ps1_example' as SessionId);
    const other = getLoroSessionHistoryStreamId(workspaceId, 'ordinary' as SessionId);
    const turn = await adapter.stream(streamId).create([], encodeRoostContentText('recover'));
    const turnId = turn.updates[0]!.turnId;
    await adapter.stream(streamId).seal(turnId, 1n);
    await adapter.stream(other).create([], encodeRoostContentText('ordinary'));
    for (let i = 0; i < 2; ++i) {
      expect(
        await exportNativeRoostStreamsToLegacy({
          client: host.client,
          workspaceId,
          roostDbPath,
          privateOnly: true,
        })
      ).toBe(1);
    }
    expect(discoverLegacyRoostStreamIds(roostDbPath, workspaceId)).toEqual([streamId]);
    const legacy = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacy.ready;
    try {
      expect((await legacy.stream(streamId).readTurnHeader(turnId)).kind).toBe('found');
    } finally {
      await legacy.close();
    }
  });

  it('keeps private history out of the workspace-key outbox across a native restart', async () => {
    const host = await openRealNativeHost('mig-private');
    const dir = await mkdtemp(join(tmpdir(), 'lody-private-migration-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspaceId = 'ws-private' as WorkspaceId;
    const roostDbPath = join(dir, 'history.sqlite3');
    const seed = new Uint8Array(32).fill(0x73);
    await loadRoostOwnerLegacy(roostDbPath, seed);
    const source = 'cli';
    const streamId = getLoroSessionHistoryStreamId(workspaceId, 'ps1_example' as SessionId);
    const legacy = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacy.ready;
    try {
      const stream = legacy.stream(streamId);
      const created = await stream.create([], encodeRoostContentText('private'));
      await stream.seal(created.updates[0]!.turnId, 1n);
    } finally {
      await legacy.close();
    }
    const options = {
      client: host.client,
      workspaceId,
      roostDbPath,
      isCloudSynced: true,
      isEncrypted: true,
      source,
    };
    setNativeNamespaceEncryption(host.client, workspaceId, 'encrypted');
    setNativeWriterState(host.client, workspaceId, 'pending');
    await assertLegacyRoostMigrationReady(options);
    expect(await importLegacyRoostStreams(options)).toBe(0);
    expect(
      await isLegacyRoomPublished(
        host.client,
        workspaceId,
        { kind: 'roost_stream', id: streamId },
        source
      )
    ).toBe(false);
  });

  it('never enqueues or requires an encrypted writer for retired root generation streams', async () => {
    const streams = await startRealStreamsServer(['lody']);
    const hostEnc = await openRealNativeHost('mig-retired-enc');
    const hostPlain = await openRealNativeHost('mig-retired-plain');
    const hostPeer = await openRealNativeHost('mig-retired-peer');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-mig-retired-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const wsEnc = 'ws-roost-mig-retired-enc' as WorkspaceId;
    const wsPlain = 'ws-roost-mig-retired-plain' as WorkspaceId;
    const sess = 'sess-retired-root' as SessionId;
    const encStream = getLoroSessionHistoryStreamId(wsEnc, sess);
    const plainStream = getLoroSessionHistoryStreamId(wsPlain, sess);
    const roostDbPath = join(workDir, 'roost-retired.sqlite3');
    const seed = new Uint8Array(32).fill(0x73);
    await loadRoostOwnerLegacy(roostDbPath, seed);

    const legacyClient = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacyClient.ready;
    try {
      for (const streamId of [encStream, plainStream]) {
        const s = legacyClient.stream(streamId);
        const created = await s.create([], encodeRoostContentText('RETIRED_OLD_HISTORY'));
        const tid = created.updates[0]!.turnId;
        await s.seal(tid, 1n);
        const act = await s.create([], JSON.stringify({ next: `${streamId}:generation:2` }));
        const actId = act.updates[0]!.turnId;
        await s.seal(actId, 1n);
        await s.compareAndWriteIndex(
          [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: null }],
          [{ ...ROOST_HISTORY_GENERATION_NEXT_KEY, value: actId }]
        );
      }
    } finally {
      await legacyClient.close();
    }

    setNativeNamespaceEncryption(hostEnc.client, wsEnc, 'encrypted');
    setNativeWriterState(hostEnc.client, wsEnc, 'read-only');
    expect(
      await importLegacyRoostStreams({
        client: hostEnc.client,
        workspaceId: wsEnc,
        roostDbPath,
        isCloudSynced: true,
        isEncrypted: true,
        source: 'cli-sqlite',
      })
    ).toBe(1);

    const cloudPlain = await attachNativeCloudWorkspace({
      client: hostPlain.client,
      workspaceId: wsPlain,
      streamsToken: async () => ({
        token: 'tok-plain',
        expiresIn: 300,
        gatewayBaseUrl: streams.baseUrl,
        bucketId: 'lody',
      }),
      webSocket: false,
    });
    const cloudPeer = await attachNativeCloudWorkspace({
      client: hostPeer.client,
      workspaceId: wsPlain,
      streamsToken: async () => ({
        token: 'tok-peer',
        expiresIn: 300,
        gatewayBaseUrl: streams.baseUrl,
        bucketId: 'lody',
      }),
      webSocket: false,
    });
    cleanups.push(
      async () => cloudPlain.close(),
      async () => cloudPeer.close()
    );
    expect(
      await importLegacyRoostStreams({
        client: hostPlain.client,
        workspaceId: wsPlain,
        roostDbPath,
        isCloudSynced: true,
        isEncrypted: false,
        source: 'cli-sqlite',
      })
    ).toBe(1);
    const adapterPlain = new RepoRoostNativeClient(
      hostPlain.client,
      wsPlain,
      nativeRoostOwnerFromLegacySeed(seed),
      {
        expectsCloudSync: true,
      }
    );
    const adapterPeer = new RepoRoostNativeClient(
      hostPeer.client,
      wsPlain,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(32).fill(0x74)),
      { expectsCloudSync: true }
    );
    cleanups.push(
      () => adapterPlain.closeAsync(),
      () => adapterPeer.closeAsync()
    );
    expect(await adapterPlain.syncStream(plainStream, { timeoutMs: 10_000 })).toBe(true);
    expect(await adapterPeer.syncStream(plainStream, { pullOnly: true, timeoutMs: 10_000 })).toBe(
      true
    );
    expect(await adapterPeer.stream(plainStream).turnHeadersAfter(null, 10n)).toEqual([]);
  }, 60_000);

  it('adaptively halves export page limit on oversized turns in both forward migration and rollback', async () => {
    const host = await openRealNativeHost('mig-adaptive-page');
    const workDir = await mkdtemp(join(tmpdir(), 'lody-roost-mig-adaptive-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const workspaceId = 'ws-roost-mig-adaptive' as WorkspaceId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, 'sess-big-turn' as SessionId);
    const srcRoostDb = join(workDir, 'src-roost.sqlite3');
    const dstRoostDb = join(workDir, 'dst-roost.sqlite3');
    const seed = new Uint8Array(32).fill(0x75);
    await loadRoostOwnerLegacy(srcRoostDb, seed);

    const legacyClient = new RoostNativeClient({
      dbPath: srcRoostDb,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacyClient.ready;
    let bigTurnId!: Uint8Array;
    try {
      const s = legacyClient.stream(streamId);
      const created = await s.create(
        [],
        JSON.stringify({ text: randomBytes(330 * 1024).toString('base64') })
      );
      bigTurnId = created.updates[0]!.turnId;
      for (let i = 1; i < 12; i += 1) {
        await s.edit(bigTurnId, BigInt(i), [
          {
            kind: 'appendText',
            path: [{ key: 'text' }],
            text: randomBytes(330 * 1024).toString('base64'),
          },
        ]);
      }
      await s.seal(bigTurnId, 12n);
    } finally {
      await legacyClient.close();
    }

    const importBatchSizes: number[] = [];
    const origImport = host.client.importRoomState.bind(host.client);
    const wrappedClient = new Proxy(host.client, {
      get(target, prop, receiver) {
        if (prop === 'importRoomState') {
          return async (ns: string, room: unknown, opts: { updates?: Uint8Array[] }) => {
            for (const u of opts.updates ?? []) importBatchSizes.push(u.byteLength);
            return origImport(ns, room as never, opts as never);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }) as NativeRoostRepoClient;

    expect(
      await importLegacyRoostStreams({
        client: wrappedClient,
        workspaceId,
        roostDbPath: srcRoostDb,
        isCloudSynced: false,
        isEncrypted: false,
        source: 'cli-sqlite',
      })
    ).toBe(1);
    expect(importBatchSizes.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...importBatchSizes)).toBeLessThanOrEqual(4 * 1024 * 1024);

    const rollbackLimits: number[] = [];
    const origRoostRead = host.client.roostRead.bind(host.client);
    const rollbackClient = new Proxy(host.client, {
      get(target, prop, receiver) {
        if (prop === 'roostRead') {
          return async (ns: string, room: unknown, query: { kind: string; limit?: number }) => {
            if (query.kind === 'export_updates' && typeof query.limit === 'number') {
              rollbackLimits.push(query.limit);
              if (query.limit > 4) {
                const { RepoRpcError } = await import('@loro-dev/loro-repo-client');
                throw new RepoRpcError(
                  'invalid_patch',
                  'Roost result exceeds frame budget; select a smaller batch'
                );
              }
            }
            return origRoostRead(ns, room as never, query as never);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }) as NativeRoostRepoClient;

    const repoStore = new SqliteRepoStore({ path: join(workDir, 'rollback-meta.sqlite') });
    const legacyRepo = await LoroRepo.create({ storageAdapter: repoStore.storage });
    cleanups.push(async () => {
      await legacyRepo.destroy();
      repoStore.close();
    });
    expect(
      await exportNativeRoostStreamsToLegacy({
        client: rollbackClient,
        workspaceId,
        legacyRepo,
        roostDbPath: dstRoostDb,
      })
    ).toBe(1);
    expect(rollbackLimits.some((l) => l > 4)).toBe(true);
    expect(rollbackLimits.some((l) => l <= 4)).toBe(true);

    const verifyClient = new RoostNativeClient({
      dbPath: dstRoostDb,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await verifyClient.ready;
    try {
      const turn = await verifyClient.stream(streamId).readTurn(bigTurnId);
      expect(turn.kind).toBe('found');
      if (turn.kind === 'found') {
        expect(turn.turn.nextSeq).toBe(13n);
        expect(turn.turn.sealed).not.toBeNull();
        expect(turn.turn.contentJson.length).toBeGreaterThan(12 * 420 * 1024);
      }

      const realStream = verifyClient.stream(streamId);
      const observedLegacyLimits: bigint[] = [];
      const guardedStream = {
        exportUpdates: async (tid: Uint8Array, fromSeq: bigint, limit: bigint) => {
          observedLegacyLimits.push(limit);
          if (limit > 4n) {
            throw Object.assign(new Error('invalid'), {
              name: 'RoostHostError',
              code: 'invalid',
            });
          }
          return realStream.exportUpdates(tid, fromSeq, limit);
        },
      } as ReturnType<RoostNativeClient['stream']>;
      const adaptiveBatches = await exportLegacyTurnUpdatesAdaptive(guardedStream, bigTurnId, 13n);
      expect(observedLegacyLimits.some((l) => l > 4n)).toBe(true);
      expect(observedLegacyLimits.some((l) => l <= 4n)).toBe(true);
      expect(adaptiveBatches.length).toBeGreaterThanOrEqual(4);

      const alwaysInvalidStream = {
        exportUpdates: async () => {
          throw Object.assign(new Error('invalid'), {
            name: 'RoostHostError',
            code: 'invalid',
          });
        },
      } as unknown as ReturnType<RoostNativeClient['stream']>;
      await expect(
        exportLegacyTurnUpdatesAdaptive(alwaysInvalidStream, bigTurnId, 4n)
      ).rejects.toMatchObject({ name: 'RoostHostError', code: 'invalid' });
    } finally {
      await verifyClient.close();
    }
  }, 60_000);
});
