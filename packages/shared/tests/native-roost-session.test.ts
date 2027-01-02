import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { StoreError } from '@loro-dev/roost';
import {
  NodeLodyHistory,
  fromApplicationJson,
  type LodyNodeHost,
} from '@loro-dev/roost/lody-history';
import { encodeE2eeIntentRecord, E2EE_INTENT_KIND } from '../src/e2ee-execution-intent';
import {
  getLoroSessionHistoryStreamId,
  RoostCloudHistoryTransportError,
  type PermissionOutcome,
  type SessionId,
  type WorkspaceId,
} from '../src';
import type { SessionDataChange, SessionTurn } from '../src/session-data';
import {
  connectNativeRepo,
  isNativeRoostRepoClient,
  nativeNamespaceRemote,
  nativeSupportsRoost,
  notifyNativeNamespaceWipe,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceEncryption,
  setNativeNamespaceReceiveHalted,
  setNativeNamespaceRemote,
  setNativeNamespaceWriter,
  setNativeWriterState,
  type NativeRoostRepoClient,
} from '../src/node/native-repo';
import { attachNativeCloudWorkspace } from '../src/node/native-cloud-workspace';
import {
  attachNativeEncryptedWorkspace,
  NATIVE_CONTENT_REMOTE_ID,
  nativeLocalIdentities,
  nativePendingWipeMarker,
} from '../src/node/native-encrypted-workspace';
import {
  RepoRoostNativeClient,
  nativeRoostOwnerFromLegacySeed,
} from '../src/node/native-roost-client';
import {
  createNativeRoostSessionHandle,
  loadOrCreateNativeRoostDesktopOwner,
} from '../src/node/native-roost-session';

const hostScript = fileURLToPath(new URL('./fixtures/native-repo-host.mjs', import.meta.url));

function syntheticIntent(kind: (typeof E2EE_INTENT_KIND)[keyof typeof E2EE_INTENT_KIND]): string {
  return encodeE2eeIntentRecord({
    kind,
    signerDeviceId: new Uint8Array(32).fill(7),
    ledgerPosition: 1,
    ledgerHead: new Uint8Array(32).fill(9),
    signature: new Uint8Array(96).fill(3),
  });
}

function makeUserTurn(
  id: string,
  text: string,
  extra?: Partial<SessionTurn> & { e2eeIntent?: string }
): SessionTurn {
  return {
    id,
    role: 'user',
    userId: 'user-desktop',
    timestamp: '2026-12-09T00:00:00.000Z',
    status: 'pending',
    inputConfig: { prompt: text, content: [{ type: 'text', text }] },
    items: [{ type: 'text', text }],
    ...extra,
  } as SessionTurn;
}

function makeAssistantTurn(
  id: string,
  userTurnId: string,
  text: string,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  return {
    id,
    role: 'assistant',
    userTurnId,
    timestamp: '2026-12-09T00:00:01.000Z',
    items: [{ type: 'text', text }],
    ...extra,
  };
}

function makeSystemProposalTurn(
  id: string,
  outcome?: 'created' | 'dismissed',
  scheduleId?: string
): Record<string, unknown> {
  return {
    id,
    role: 'system',
    timestamp: '2026-12-09T00:00:02.000Z',
    items: [
      {
        type: 'system_notice',
        name: 'schedule_proposal',
        text: 'Create daily sync schedule',
        meta: {
          title: 'Daily sync',
          ...(outcome ? { outcome } : {}),
          ...(scheduleId ? { scheduleId } : {}),
        },
      },
    ],
  };
}

function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  label = 'condition'
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      Promise.resolve()
        .then(predicate)
        .then((ok) => {
          if (ok) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for ${label}`));
            return;
          }
          setTimeout(poll, 10);
        }, reject);
    };
    poll();
  });
}

async function readHostPid(dataDir: string): Promise<number | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as {
      pid?: number;
    };
    return typeof raw.pid === 'number' ? raw.pid : undefined;
  } catch {
    return undefined;
  }
}

describe('native-roost-session (real loro-repo-rs host)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  async function openHost(tag = 'session') {
    const dir = await mkdtemp(join(tmpdir(), `lody-native-roost-${tag}-`));
    const connection = await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir: dir,
    });
    cleanups.push(async () => {
      const pid = await readHostPid(dir);
      await connection.close().catch(() => {});
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
      await rm(dir, { recursive: true, force: true });
    });
    expect(isNativeRoostRepoClient(connection.client)).toBe(true);
    expect(await nativeSupportsRoost(connection.client)).toBe(true);
    return { dir, client: connection.client as NativeRoostRepoClient };
  }

  async function startRealStreamsServer(buckets: readonly string[]) {
    const dir = await mkdtemp(join(tmpdir(), 'lody-native-roost-riverrun-'));
    const server = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(dir, 'riverrun.sqlite'),
      protocol: 'http1',
    });
    cleanups.push(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });
    for (const bucket of buckets) {
      const res = await fetch(`${server.baseUrl}/ds/${bucket}`, { method: 'PUT' });
      expect(res.ok || res.status === 409).toBe(true);
    }
    return { baseUrl: server.baseUrl as string };
  }

  async function startHangingHttpServer() {
    const server: Server = createServer((_req, _res) => {});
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

  it('atomically creates, persists (0600), and validates the desktop Roost author identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lody-roost-seed-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const [first, second] = await Promise.all([
      loadOrCreateNativeRoostDesktopOwner(dir),
      loadOrCreateNativeRoostDesktopOwner(dir),
    ]);
    expect(first.ownerId.byteLength).toBe(32);
    expect(second).toEqual(first);

    const third = await loadOrCreateNativeRoostDesktopOwner(dir);
    expect(third).toEqual(first);

    const seedPath = join(dir, 'native-roost-desktop-seed.bin');
    // Older builds sign with this file. Every frame publishes its owner, so callers may only see the
    // public key derived from it.
    const storedSeed = new Uint8Array(await readFile(seedPath));
    expect(storedSeed.byteLength).toBe(32);
    expect(first.ownerId).not.toEqual(storedSeed);
    expect(first).toEqual(nativeRoostOwnerFromLegacySeed(storedSeed));
    if (process.platform !== 'win32') {
      const mode = (await stat(seedPath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const acctA = await loadOrCreateNativeRoostDesktopOwner(dir, 'account-a');
    const acctB = await loadOrCreateNativeRoostDesktopOwner(dir, 'account-b');
    const traversal = await loadOrCreateNativeRoostDesktopOwner(dir, '../../outside/seed');
    expect(acctA).not.toEqual(acctB);
    expect(acctA).not.toEqual(traversal);
    expect(await loadOrCreateNativeRoostDesktopOwner(dir, 'account-a')).toEqual(acctA);
    const createdFiles = await readdir(dir);
    expect(createdFiles.every((name) => name.startsWith('native-roost-desktop-seed'))).toBe(true);

    await chmod(seedPath, 0o600);
    await writeFile(seedPath, Buffer.alloc(16));
    await expect(loadOrCreateNativeRoostDesktopOwner(dir)).rejects.toThrow(
      /Invalid native Roost desktop seed/
    );
  });

  it('interoperates between CLI daemon and desktop writers with live observation, paging, >256 chunked readTurns, and permission responses', async () => {
    const { dir, client } = await openHost('interop');
    const workspaceId = 'ws_roost_interop' as WorkspaceId;
    const sessionId = 'sess_interop' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);

    const desktopOwner = await loadOrCreateNativeRoostDesktopOwner(dir);
    const daemonSeed = new Uint8Array(randomBytes(32));

    const desktopAdapter = new RepoRoostNativeClient(client, workspaceId, desktopOwner);
    const daemonAdapter = new RepoRoostNativeClient(
      client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(daemonSeed)
    );
    cleanups.push(async () => {
      await desktopAdapter.closeAsync();
      await daemonAdapter.closeAsync();
    });

    const desktop = createNativeRoostSessionHandle(desktopAdapter, workspaceId, sessionId);
    const daemonStream = daemonAdapter.stream(streamId);
    const daemonHistory = new NodeLodyHistory(
      daemonStream as unknown as LodyNodeHost,
      daemonAdapter.owner
    );
    cleanups.push(async () => desktop.close());

    const observed: SessionDataChange[] = [];
    const obs = desktop.observe((change) => observed.push(change));
    await obs.ready;
    cleanups.push(async () => obs.close());

    const u1 = makeUserTurn('u-1', 'hello from desktop');
    const accepted1 = await desktop.acceptUserTurn(u1, { expectedUserId: 'user-desktop' });
    expect(accepted1).toEqual({ turnId: 'u-1', active: true });
    expect(await desktop.acceptUserTurn(u1, { expectedUserId: 'user-desktop' })).toEqual({
      turnId: 'u-1',
      active: true,
    });
    await expect(
      desktop.acceptUserTurn(makeUserTurn('u-1', 'mutated prompt'), {
        expectedUserId: 'user-desktop',
      })
    ).rejects.toMatchObject({ name: 'StoreError', code: 'conflict' });
    await expect(
      desktop.acceptUserTurn(makeUserTurn('u-forged', 'hi', { userId: 'other-user' }), {
        expectedUserId: 'user-desktop',
      })
    ).rejects.toThrow('native_roost_user_id_mismatch');

    await waitForCondition(
      () => observed.some((change) => change.kind === 'structure'),
      5_000,
      'structure event after user turn create'
    );

    const latestBeforeAssistant = await daemonHistory.latestSealedTurn();
    const createdAssistant = await daemonHistory.accept(
      {
        kind: 'message',
        businessId: 'a-1',
        segmentId: 'primary',
        parents: latestBeforeAssistant ? [latestBeforeAssistant] : [],
        content: fromApplicationJson(makeAssistantTurn('a-1', 'u-1', 'Thinking...')),
      },
      { seal: false }
    );

    await expect(
      desktop.replaceTurn('a-1', {
        id: 'a-1',
        role: 'assistant',
        timestamp: '2026-12-09T00:00:01.000Z',
        items: [{ type: 'text', text: 'illegal unsealed foreign edit' }],
      } as SessionTurn)
    ).rejects.toThrow(/Cannot replace unsealed foreign Roost turn/);

    await waitForCondition(
      () => observed.length >= 2,
      5_000,
      'structure event after assistant turn create'
    );
    const beforeEditEventCount = observed.length;

    await daemonHistory.append(createdAssistant.turnId, 1n, [
      {
        kind: 'set',
        path: [{ key: 'items' }],
        contentJson: JSON.stringify([
          { type: 'text', text: 'Need permission' },
          {
            type: 'tool_call',
            id: 'tc-1',
            name: 'run_shell',
            status: 'pending',
            permissionRequest: {
              requestId: 'perm-1',
              toolName: 'run_shell',
            },
          },
        ]),
      },
    ]);
    await daemonHistory.finish(createdAssistant.turnId, 2n);

    await waitForCondition(
      () =>
        observed
          .slice(beforeEditEventCount)
          .some((change) => change.kind === 'changed' && change.ids.includes('a-1')),
      5_000,
      'targeted changed event on streaming edit'
    );

    const outcome: PermissionOutcome = { outcome: 'selected', optionId: 'allow_once' };
    expect(await desktop.respondPermission('perm-1', outcome, { turnId: 'a-1' })).toBe(true);
    expect(await desktop.respondPermission('perm-1', outcome, { turnId: 'a-1' })).toBe(false);

    const u2 = makeUserTurn('u-2', 'second turn');
    await desktop.acceptUserTurn(u2, { expectedUserId: 'user-desktop' });

    expect(await desktop.count()).toBe(3);
    expect(await desktop.compareTurnOrder('u-1', 'a-1')).toBe(-1);
    expect(await desktop.compareTurnOrder('u-2', 'u-1')).toBe(1);
    expect(await desktop.compareTurnOrder('u-1', 'u-1')).toBe(0);
    expect(await desktop.compareTurnOrder('missing', 'missing')).toBeNull();
    expect(await desktop.compareTurnOrder('u-1', 'missing')).toBeNull();

    const latestPage = await desktop.readPage({ direction: 'latest', limit: 2 });
    expect(latestPage.rows.map((row) => row.turnId)).toEqual(['a-1', 'u-2']);
    expect(latestPage.hasMoreOlder).toBe(true);
    expect(latestPage.cursor).toBeTruthy();

    const olderPage = await desktop.readPage({
      direction: 'older',
      cursor: latestPage.cursor!,
      limit: 2,
    });
    expect(olderPage.rows.map((row) => row.turnId)).toEqual(['u-1']);
    expect(olderPage.hasMoreOlder).toBe(false);
    expect(olderPage.cursor).toBeNull();

    const oldestPage = await desktop.readPage({ direction: 'oldest', limit: 2 });
    expect(oldestPage.rows.map((row) => row.turnId)).toEqual(['u-1', 'a-1']);
    expect(oldestPage.hasMoreNewer).toBe(true);
    const newerPage = await desktop.readPage({
      direction: 'newer',
      cursor: oldestPage.forwardCursor!,
      limit: 2,
    });
    expect(newerPage.rows.map((row) => row.turnId)).toEqual(['u-2']);
    expect(newerPage.hasMoreNewer).toBe(false);

    const chunkedRequestIds = [
      'u-1',
      'a-1',
      'u-1',
      ...Array.from({ length: 260 }, (_, idx) => `missing-${idx}`),
      'u-2',
    ];
    const turns = await desktop.readTurns(chunkedRequestIds);
    expect(turns).toHaveLength(chunkedRequestIds.length);
    expect(turns[0]?.state).toBe('ready');
    expect(turns[1]?.state).toBe('ready');
    expect(turns[2]?.state).toBe('ready');
    expect(turns[3]?.state).toBe('missing');
    expect(turns.at(-1)?.state).toBe('ready');
    if (turns[0]?.state === 'ready' && turns[2]?.state === 'ready') {
      expect(turns[0].turn).not.toBe(turns[2].turn);
    }
    if (turns[1]?.state === 'ready') {
      const tool = turns[1].turn.items?.find((item) => item.type === 'tool_call');
      expect(tool?.type === 'tool_call' ? tool.permissionRequest?.outcome : undefined).toEqual(
        outcome
      );
    }

    expect((await desktop.readSnapshot()).map((entry) => entry.id)).toEqual(['u-1', 'a-1', 'u-2']);
    expect((await desktop.readMetadata()).map((entry) => entry.id)).toEqual(['u-1', 'a-1', 'u-2']);
    expect((await desktop.readTurnOutput('u-1')).map((entry) => entry.id)).toEqual(['u-1', 'a-1']);
    expect(await desktop.lookupUserTurn(u1)).toEqual({
      status: 'accepted',
      turnId: 'u-1',
      active: true,
    });
    expect(await desktop.lookupUserTurn(makeUserTurn('u-absent', 'nope'))).toEqual({
      status: 'unobserved',
    });
    expect(await desktop.sync()).toBe(true);
    expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'ready' });

    const countBeforeReads = observed.length;
    await desktop.readPage({ direction: 'latest', limit: 10 });
    await desktop.readSnapshot();
    const u3 = makeUserTurn('u-3', 'post-read sentinel');
    await desktop.acceptUserTurn(u3, { expectedUserId: 'user-desktop' });
    await waitForCondition(
      () => observed.length > countBeforeReads,
      5_000,
      'single structure event for u-3'
    );
    expect(observed.slice(countBeforeReads)).toEqual([{ kind: 'structure' }]);
  });

  it('skips past >40 duplicate and malformed tail primaries in readPage, rejects non-finite limits, and locates deep permission requests (>40 turns old) without turnId', async () => {
    const { dir, client } = await openHost('deep-paging');
    const workspaceId = 'ws_roost_paging' as WorkspaceId;
    const sessionId = 'sess_paging' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);

    const desktopOwner = await loadOrCreateNativeRoostDesktopOwner(dir);
    const peerSeed = new Uint8Array(randomBytes(32));
    const desktopAdapter = new RepoRoostNativeClient(client, workspaceId, desktopOwner);
    const peerAdapter = new RepoRoostNativeClient(
      client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(peerSeed)
    );
    cleanups.push(async () => {
      await desktopAdapter.closeAsync();
      await peerAdapter.closeAsync();
    });

    const desktop = createNativeRoostSessionHandle(desktopAdapter, workspaceId, sessionId);
    const peerHistory = new NodeLodyHistory(
      peerAdapter.stream(streamId) as unknown as LodyNodeHost,
      peerAdapter.owner
    );
    cleanups.push(async () => desktop.close());

    await expect(desktop.readPage({ direction: 'latest', limit: Number.NaN })).rejects.toThrow(
      RangeError
    );
    await expect(
      desktop.readPage({ direction: 'latest', limit: Number.POSITIVE_INFINITY })
    ).rejects.toThrow(RangeError);
    await expect(
      desktop.readPage({ direction: 'latest', limit: Number.NEGATIVE_INFINITY })
    ).rejects.toThrow(RangeError);

    for (let i = 0; i < 25; i += 1) {
      const id = `u-${String(i).padStart(2, '0')}`;
      await desktop.acceptUserTurn(makeUserTurn(id, `message ${id}`));
    }

    let parent = await peerHistory.latestSealedTurn();
    for (let i = 0; i < 25; i += 1) {
      const created = await peerHistory.accept(
        {
          kind: 'message',
          businessId: 'dup-tail',
          segmentId: i === 0 ? 'primary' : `primary:dup-${i}`,
          parents: parent ? [parent] : [],
          content: fromApplicationJson(makeUserTurn('dup-tail', `duplicate ${i}`)),
        },
        { seal: true }
      );
      const header = await peerAdapter.stream(streamId).readTurnHeader(created.turnId);
      if (header.kind === 'found' && header.turn.sealed) {
        parent = { id: created.turnId, hash: header.turn.sealed };
      }
    }
    for (let i = 0; i < 20; i += 1) {
      const created = await peerHistory.accept(
        {
          kind: 'message',
          businessId: `bad-${i}`,
          segmentId: 'primary',
          parents: parent ? [parent] : [],
          content: fromApplicationJson({ id: `bad-${i}`, role: 'corrupt' }),
        },
        { seal: true }
      );
      const header = await peerAdapter.stream(streamId).readTurnHeader(created.turnId);
      if (header.kind === 'found' && header.turn.sealed) {
        parent = { id: created.turnId, hash: header.turn.sealed };
      }
    }

    const latest = await desktop.readPage({ direction: 'latest', limit: 20 });
    expect(latest.rows.map((row) => row.turnId)).toEqual([
      ...Array.from({ length: 19 }, (_, idx) => `u-${String(idx + 6).padStart(2, '0')}`),
      'dup-tail',
    ]);
    expect(latest.hasMoreOlder).toBe(true);
    expect(latest.cursor).toBeTruthy();

    const older = await desktop.readPage({
      direction: 'older',
      cursor: latest.cursor!,
      limit: 20,
    });
    expect(older.rows.map((row) => row.turnId)).toEqual(
      Array.from({ length: 6 }, (_, idx) => `u-${String(idx).padStart(2, '0')}`)
    );
    expect(older.hasMoreOlder).toBe(false);
    expect(older.cursor).toBeNull();

    const oldest = await desktop.readPage({ direction: 'oldest', limit: 20 });
    expect(oldest.rows.map((row) => row.turnId)).toEqual(
      Array.from({ length: 20 }, (_, idx) => `u-${String(idx).padStart(2, '0')}`)
    );
    expect(oldest.hasMoreNewer).toBe(true);
    const newer = await desktop.readPage({
      direction: 'newer',
      cursor: oldest.forwardCursor!,
      limit: 20,
    });
    expect(newer.rows.map((row) => row.turnId)).toEqual([
      'u-20',
      'u-21',
      'u-22',
      'u-23',
      'u-24',
      'dup-tail',
    ]);
    expect(newer.hasMoreNewer).toBe(false);
    expect(newer.forwardCursor).toBeNull();

    const encWs = 'ws_roost_deep_perm' as WorkspaceId;
    const encSession = 'sess_deep_perm' as SessionId;
    const encStreamId = getLoroSessionHistoryStreamId(encWs, encSession);
    setNativeNamespaceEncryption(client, encWs, 'encrypted');
    const encDesktopAdapter = new RepoRoostNativeClient(client, encWs, desktopOwner);
    const encDaemonAdapter = new RepoRoostNativeClient(
      client,
      encWs,
      nativeRoostOwnerFromLegacySeed(peerSeed)
    );
    const encSpoofAdapter = new RepoRoostNativeClient(
      client,
      encWs,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(randomBytes(32)))
    );
    cleanups.push(async () => {
      await encDesktopAdapter.closeAsync();
      await encDaemonAdapter.closeAsync();
      await encSpoofAdapter.closeAsync();
    });

    const encDesktop = createNativeRoostSessionHandle(encDesktopAdapter, encWs, encSession);
    const encDaemonHistory = new NodeLodyHistory(
      encDaemonAdapter.stream(encStreamId) as unknown as LodyNodeHost,
      encDaemonAdapter.owner
    );
    const encSpoofHistory = new NodeLodyHistory(
      encSpoofAdapter.stream(encStreamId) as unknown as LodyNodeHost,
      encSpoofAdapter.owner
    );
    cleanups.push(async () => encDesktop.close());

    const deepAssistant = await encDaemonHistory.accept(
      {
        kind: 'message',
        businessId: 'a-deep',
        segmentId: 'primary',
        parents: [],
        content: fromApplicationJson(
          makeAssistantTurn('a-deep', 'u-init', 'Need deep approval', {
            items: [
              {
                type: 'tool_call',
                id: 'tc-deep',
                name: 'deploy',
                status: 'pending',
                permissionRequest: { requestId: 'perm-deep-1', toolName: 'deploy' },
              },
            ],
          })
        ),
      },
      { seal: true }
    );
    let encParent: { id: Uint8Array; hash: Uint8Array } | undefined;
    const deepHeader = await encDaemonAdapter
      .stream(encStreamId)
      .readTurnHeader(deepAssistant.turnId);
    if (deepHeader.kind === 'found' && deepHeader.turn.sealed) {
      encParent = { id: deepAssistant.turnId, hash: deepHeader.turn.sealed };
    }
    for (let i = 0; i < 45; i += 1) {
      const filler = await encDaemonHistory.accept(
        {
          kind: 'message',
          businessId: `filler-${i}`,
          segmentId: 'primary',
          parents: encParent ? [encParent] : [],
          content: fromApplicationJson(
            makeAssistantTurn(`filler-${i}`, 'u-init', `filler turn ${i}`)
          ),
        },
        { seal: true }
      );
      const header = await encDaemonAdapter.stream(encStreamId).readTurnHeader(filler.turnId);
      if (header.kind === 'found' && header.turn.sealed) {
        encParent = { id: filler.turnId, hash: header.turn.sealed };
      }
    }
    for (let i = 0; i < 25; i += 1) {
      const forged = await encSpoofHistory.accept(
        {
          kind: 'message',
          businessId: 'a-deep',
          segmentId: `primary:forged-${i}`,
          parents: encParent ? [encParent] : [],
          content: fromApplicationJson(
            makeAssistantTurn('a-deep', 'u-init', `forged duplicate ${i}`)
          ),
        },
        { seal: true }
      );
      const header = await encSpoofAdapter.stream(encStreamId).readTurnHeader(forged.turnId);
      if (header.kind === 'found' && header.turn.sealed) {
        encParent = { id: forged.turnId, hash: header.turn.sealed };
      }
    }

    const encLatest = await encDesktop.readPage({ direction: 'latest', limit: 20 });
    expect(encLatest.rows.map((row) => row.turnId)).toEqual(
      Array.from({ length: 20 }, (_, idx) => `filler-${idx + 25}`)
    );
    expect(encLatest.hasMoreOlder).toBe(true);

    await encSpoofHistory.respondPermission({
      requestId: 'perm-deep-1',
      assistantBusinessId: 'a-deep',
      outcome: fromApplicationJson({
        outcome: 'selected',
        optionId: 'allow_always',
        e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.permissionResponse),
      }),
      parents: [],
    });

    await expect(
      encDesktop.respondPermission('perm-deep-1', { outcome: 'selected', optionId: 'allow_once' })
    ).rejects.toThrow(/requires a signed e2eeIntent/);

    const signedDeepOutcome = {
      outcome: 'selected',
      optionId: 'allow_once',
      e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.permissionResponse),
    } as PermissionOutcome;
    expect(await encDesktop.respondPermission('perm-deep-1', signedDeepOutcome)).toBe(true);
    expect(await encDesktop.respondPermission('perm-deep-1', signedDeepOutcome)).toBe(false);

    const [resolvedDeep] = await encDesktop.readTurns(['a-deep']);
    expect(resolvedDeep?.state).toBe('ready');
    if (resolvedDeep?.state === 'ready') {
      const tool = resolvedDeep.turn.items?.find((item) => item.type === 'tool_call');
      expect(tool?.type === 'tool_call' ? tool.permissionRequest?.outcome : undefined).toEqual(
        signedDeepOutcome
      );
    }
  }, 30_000);

  it('pulls remote supersession in lookupUserTurn over real sqlite-riverrun and fails closed offline when unobserved', async () => {
    const streams = await startRealStreamsServer(['lody']);
    const hostDesktop = await openHost('lookup-desktop');
    const hostDaemon = await openHost('lookup-daemon');
    const workspaceId = 'ws-lookup-sup' as WorkspaceId;
    const sessionId = 'sess-lookup-sup' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);

    const attach = (client: NativeRoostRepoClient) =>
      attachNativeCloudWorkspace({
        client,
        workspaceId,
        streamsToken: async () => ({
          token: 'cloud-lookup-tok',
          expiresIn: 600,
          gatewayBaseUrl: streams.baseUrl,
          bucketId: 'lody',
        }),
        webSocket: false,
      });
    const cloudDesktop = await attach(hostDesktop.client);
    const cloudDaemon = await attach(hostDaemon.client);
    cleanups.push(async () => {
      cloudDesktop.close();
      cloudDaemon.close();
    });
    await waitForCondition(
      () => nativeNamespaceRemote(hostDesktop.client, workspaceId) !== undefined
    );
    await waitForCondition(
      () => nativeNamespaceRemote(hostDaemon.client, workspaceId) !== undefined
    );

    const desktopAdapter = new RepoRoostNativeClient(
      hostDesktop.client,
      workspaceId,
      await loadOrCreateNativeRoostDesktopOwner(hostDesktop.dir)
    );
    const daemonAdapter = new RepoRoostNativeClient(
      hostDaemon.client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(new Uint8Array(randomBytes(32)))
    );
    cleanups.push(async () => {
      await desktopAdapter.closeAsync();
      await daemonAdapter.closeAsync();
    });

    const desktop = createNativeRoostSessionHandle(desktopAdapter, workspaceId, sessionId);
    const daemonHistory = new NodeLodyHistory(
      daemonAdapter.stream(streamId) as unknown as LodyNodeHost,
      daemonAdapter.owner
    );
    cleanups.push(async () => desktop.close());

    const originalTurn = makeUserTurn('u-sup-1', 'original prompt');
    expect(await desktop.acceptUserTurn(originalTurn, { expectedUserId: 'user-desktop' })).toEqual({
      turnId: 'u-sup-1',
      active: true,
    });
    expect(await desktop.sync({ timeoutMs: 10_000 })).toBe(true);

    expect(await daemonAdapter.syncStream(streamId, { pullOnly: true, timeoutMs: 10_000 })).toBe(
      true
    );
    await daemonHistory.catchUpIndex();
    const visibleOnDaemon = await daemonHistory.readVisibleByBusinessId('u-sup-1');
    expect(visibleOnDaemon).toHaveLength(1);
    const replacementTurn = makeUserTurn('u-sup-2', 'edited replacement prompt');
    await daemonHistory.supersedeAndAppend({
      operationId: 'op-remote-supersede-1',
      supersedes: [visibleOnDaemon[0]!.primary.turnId],
      replacements: [
        {
          businessId: replacementTurn.id,
          parents: [],
          content: fromApplicationJson(replacementTurn),
          seal: true,
        },
      ],
    });
    expect(await daemonAdapter.syncStream(streamId, { timeoutMs: 10_000 })).toBe(true);

    expect(await desktop.lookupUserTurn(originalTurn)).toEqual({
      status: 'accepted',
      turnId: 'u-sup-1',
      active: false,
    });
    expect(await desktop.lookupUserTurn(makeUserTurn('u-never-sent', 'nope'))).toEqual({
      status: 'unobserved',
    });

    setNativeNamespaceRemote(hostDesktop.client, workspaceId, undefined);
    setNativeNamespaceCloudSynced(hostDesktop.client, workspaceId, true);
    expect(await desktop.lookupUserTurn(originalTurn)).toEqual({
      status: 'accepted',
      turnId: 'u-sup-1',
      active: false,
    });
    await expect(
      desktop.lookupUserTurn(makeUserTurn('u-offline-missing', 'unobserved'))
    ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);
  }, 30_000);

  it('enforces encrypted e2eeIntent, immutability, system proposal outcome updates, foreign permission isolation, receive halt, and wipe cleanup', async () => {
    const { dir, client } = await openHost('e2ee-rules');
    const workspaceId = 'ws_roost_e2ee' as WorkspaceId;
    const sessionId = 'sess_e2ee' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    setNativeNamespaceEncryption(client, workspaceId, 'encrypted');
    setNativeNamespaceCloudSynced(client, workspaceId, true);

    const desktopOwner = await loadOrCreateNativeRoostDesktopOwner(dir);
    const daemonSeed = new Uint8Array(randomBytes(32));
    const otherDeviceSeed = new Uint8Array(randomBytes(32));

    const desktopAdapter = new RepoRoostNativeClient(client, workspaceId, desktopOwner);
    const daemonAdapter = new RepoRoostNativeClient(
      client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(daemonSeed)
    );
    const otherAdapter = new RepoRoostNativeClient(
      client,
      workspaceId,
      nativeRoostOwnerFromLegacySeed(otherDeviceSeed)
    );
    cleanups.push(async () => {
      await desktopAdapter.closeAsync();
      await daemonAdapter.closeAsync();
      await otherAdapter.closeAsync();
    });

    const desktop = createNativeRoostSessionHandle(desktopAdapter, workspaceId, sessionId);
    const daemonHistory = new NodeLodyHistory(
      daemonAdapter.stream(streamId) as unknown as LodyNodeHost,
      daemonAdapter.owner
    );
    const otherHistory = new NodeLodyHistory(
      otherAdapter.stream(streamId) as unknown as LodyNodeHost,
      otherAdapter.owner
    );
    cleanups.push(async () => desktop.close());

    await expect(desktop.acceptUserTurn(makeUserTurn('eu-1', 'unsigned'))).rejects.toThrow(
      /requires a signed e2eeIntent/
    );
    await expect(
      desktop.acceptUserTurn(
        makeUserTurn('eu-1', 'wrong kind', {
          e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.permissionResponse),
        })
      )
    ).rejects.toThrow(/requires a signed e2eeIntent/);
    const protoPolluted = JSON.parse(
      JSON.stringify(
        makeUserTurn('eu-proto', 'polluted', {
          e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.memberInput),
        })
      ).replace('{', '{"__proto__":{"polluted":true},')
    ) as SessionTurn;
    await expect(desktop.acceptUserTurn(protoPolluted)).rejects.toThrow(/valid user turn/);

    const validUserTurn = makeUserTurn('eu-1', 'signed encrypted input', {
      e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.memberInput),
    });
    expect(await desktop.acceptUserTurn(validUserTurn, { expectedUserId: 'user-desktop' })).toEqual(
      { turnId: 'eu-1', active: true }
    );

    await expect(
      desktop.lookupUserTurn(makeUserTurn('eu-missing', 'missing'))
    ).rejects.toBeInstanceOf(RoostCloudHistoryTransportError);

    const latest = await daemonHistory.latestSealedTurn();
    await daemonHistory.accept(
      {
        kind: 'message',
        businessId: 'ea-1',
        segmentId: 'primary',
        parents: latest ? [latest] : [],
        content: fromApplicationJson(
          makeAssistantTurn('ea-1', 'eu-1', 'Awaiting approval', {
            items: [
              {
                type: 'tool_call',
                id: 'tc-e1',
                name: 'edit_file',
                status: 'pending',
                permissionRequest: { requestId: 'eperm-1', toolName: 'edit_file' },
              },
            ],
          })
        ),
      },
      { seal: true }
    );

    const latestAfterAssistant = await daemonHistory.latestSealedTurn();
    await daemonHistory.accept(
      {
        kind: 'message',
        businessId: 'esys-1',
        segmentId: 'primary',
        parents: latestAfterAssistant ? [latestAfterAssistant] : [],
        content: fromApplicationJson(makeSystemProposalTurn('esys-1')),
      },
      { seal: true }
    );

    await expect(
      desktop.replaceTurn('esys-1', {
        ...makeSystemProposalTurn('esys-1', 'created', 'sched-1'),
        items: [
          {
            type: 'system_notice',
            name: 'schedule_proposal',
            text: 'tampered text',
            meta: { title: 'Daily sync', outcome: 'created', scheduleId: 'sched-1' },
          },
        ],
      } as unknown as SessionTurn)
    ).rejects.toThrow(/Cannot modify immutable encrypted system fields/);

    await desktop.replaceTurn(
      'esys-1',
      makeSystemProposalTurn('esys-1', 'created', 'sched-1') as unknown as SessionTurn
    );
    const [updatedSystem] = await desktop.readTurns(['esys-1']);
    expect(updatedSystem?.state).toBe('ready');
    if (updatedSystem?.state === 'ready') {
      const notice = updatedSystem.turn.items?.[0] as
        | { meta?: Record<string, unknown> }
        | undefined;
      expect(notice?.meta).toEqual({
        title: 'Daily sync',
        outcome: 'created',
        scheduleId: 'sched-1',
      });
    }

    await expect(
      desktop.replaceTurn('ea-1', {
        id: 'ea-1',
        role: 'assistant',
        timestamp: '2026-12-09T00:00:01.000Z',
        items: [{ type: 'text', text: 'tampered' }],
      } as SessionTurn)
    ).rejects.toThrow(/Cannot replace foreign encrypted assistant Roost turn/);

    await expect(
      desktop.replaceTurn('eu-1', {
        ...validUserTurn,
        inputConfig: { prompt: 'tampered', content: [{ type: 'text', text: 'tampered' }] },
      } as SessionTurn)
    ).rejects.toThrow(/Cannot modify immutable encrypted user fields/);

    await otherHistory.respondPermission({
      requestId: 'eperm-1',
      assistantBusinessId: 'ea-1',
      outcome: fromApplicationJson({
        outcome: 'selected',
        optionId: 'allow_always',
        e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.permissionResponse),
      }),
      parents: [],
    });
    const [beforeOwnApproval] = await desktop.readTurns(['ea-1']);
    expect(beforeOwnApproval?.state).toBe('ready');
    if (beforeOwnApproval?.state === 'ready') {
      const tool = beforeOwnApproval.turn.items?.find((item) => item.type === 'tool_call');
      expect(
        tool?.type === 'tool_call' ? tool.permissionRequest?.outcome : undefined
      ).toBeUndefined();
    }

    await expect(
      desktop.respondPermission(
        'eperm-1',
        { outcome: 'selected', optionId: 'allow_once' },
        { turnId: 'ea-1' }
      )
    ).rejects.toThrow(/requires a signed e2eeIntent/);
    await expect(
      desktop.respondPermission(
        'eperm-1',
        {
          outcome: 'selected',
          optionId: 'allow_once',
          e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.memberInput),
        } as PermissionOutcome,
        { turnId: 'ea-1' }
      )
    ).rejects.toThrow(/requires a signed e2eeIntent/);

    const signedOutcome = {
      outcome: 'selected',
      optionId: 'allow_once',
      e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.permissionResponse),
    } as PermissionOutcome;
    expect(await desktop.respondPermission('eperm-1', signedOutcome, { turnId: 'ea-1' })).toBe(
      true
    );
    const [afterOwnApproval] = await desktop.readTurns(['ea-1']);
    expect(afterOwnApproval?.state).toBe('ready');
    if (afterOwnApproval?.state === 'ready') {
      const tool = afterOwnApproval.turn.items?.find((item) => item.type === 'tool_call');
      expect(tool?.type === 'tool_call' ? tool.permissionRequest?.outcome : undefined).toEqual(
        signedOutcome
      );
    }

    await setNativeNamespaceReceiveHalted(client, workspaceId, true);
    await expect(desktop.readPage({ direction: 'latest', limit: 10 })).rejects.toThrow(
      'e2ee_upgrade_required'
    );
    await expect(desktop.readTurns([])).rejects.toThrow('e2ee_upgrade_required');
    await expect(
      desktop.acceptUserTurn(
        makeUserTurn('eu-halted', 'blocked', {
          e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.memberInput),
        })
      )
    ).rejects.toThrow('e2ee_upgrade_required');
    expect(await desktop.sync()).toBe(false);
    await expect(desktop.getSyncState()).rejects.toThrow('e2ee_upgrade_required');
    const haltedObs = desktop.observe(() => {});
    await expect(haltedObs.ready).rejects.toThrow('e2ee_upgrade_required');

    await setNativeNamespaceReceiveHalted(client, workspaceId, false);
    const origEnsureRoomForHalt = desktopAdapter.ensureRoom.bind(desktopAdapter);
    desktopAdapter.ensureRoom = async () => {
      await setNativeNamespaceReceiveHalted(client, workspaceId, true);
      throw new StoreError('closed', `Native Roost namespace ${workspaceId} is halted`);
    };
    try {
      const midHaltObs = desktop.observe(() => {});
      await expect(midHaltObs.ready).rejects.toThrow('e2ee_upgrade_required');
    } finally {
      desktopAdapter.ensureRoom = origEnsureRoomForHalt;
      await setNativeNamespaceReceiveHalted(client, workspaceId, false);
    }

    setNativeNamespaceRemote(client, workspaceId, NATIVE_CONTENT_REMOTE_ID);
    const origGetRemoteStatusForHalt = client.getRemoteStatus.bind(client);
    client.getRemoteStatus = async () => {
      await setNativeNamespaceReceiveHalted(client, workspaceId, true);
      return [];
    };
    try {
      await expect(desktop.getSyncState()).rejects.toThrow('e2ee_upgrade_required');
    } finally {
      client.getRemoteStatus = origGetRemoteStatusForHalt;
      setNativeNamespaceRemote(client, workspaceId, undefined);
      await setNativeNamespaceReceiveHalted(client, workspaceId, false);
    }

    await notifyNativeNamespaceWipe(client, workspaceId);
    expect(desktopAdapter.isClosed()).toBe(true);
    expect(await desktop.getSyncState()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });
    await expect(desktop.sync()).rejects.toBeInstanceOf(StoreError);
    await expect(desktop.readTurns([])).rejects.toBeInstanceOf(StoreError);
    await expect(desktop.readPage({ direction: 'latest', limit: 10 })).rejects.toBeInstanceOf(
      StoreError
    );
  });

  it('isolates shared-host foreign writer seal blocks in real E2EE syncStream/getSyncState and classifies auth_required vs write_denied vs writer states', async () => {
    const streams = await startRealStreamsServer(['lody-ec']);
    const { dir, client } = await openHost('shared-host-e2ee');
    const workspaceId = 'ws-shared-host-e2ee' as WorkspaceId;
    const sessionId = 'sess-shared-host' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);

    const genesis = new Uint8Array(32).fill(0x51);
    const genesisHash = Buffer.from(genesis).toString('hex');
    const epoch0Key = new Uint8Array(32).fill(0x61);
    const keyDesktop = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const keyDaemon = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const pkcs8Desktop = new Uint8Array(
      keyDesktop.privateKey.export({ format: 'der', type: 'pkcs8' })
    );
    const pkcs8Daemon = new Uint8Array(
      keyDaemon.privateKey.export({ format: 'der', type: 'pkcs8' })
    );
    const pubDesktop = new Uint8Array(
      keyDesktop.publicKey.export({ format: 'der', type: 'spki' })
    ).subarray(-97);
    const pubDaemon = new Uint8Array(
      keyDaemon.publicKey.export({ format: 'der', type: 'spki' })
    ).subarray(-97);
    const deviceIdDesktop = new Uint8Array(32).fill(0xa1);
    const deviceIdDaemon = new Uint8Array(32).fill(0xb2);
    const desktopWriter = 'personal:me';
    const daemonWriter = 'machine:other';

    const attached = await attachNativeEncryptedWorkspace({
      client,
      workspaceId,
      genesisHash,
      writer: desktopWriter,
      contentToken: async () => ({
        token: 'shared-host-e2ee-tok',
        bucketId: 'lody-ec',
        gatewayBaseUrl: streams.baseUrl,
        expiresIn: 600,
      }),
      syncKeyring: async () => {
        await client.keyringConfigure(workspaceId, genesis, { contentVersion: 1 });
        await client.keyringAdmitDevices(workspaceId, [
          { deviceId: deviceIdDesktop, publicKey: pubDesktop },
          { deviceId: deviceIdDaemon, publicKey: pubDaemon },
        ]);
        await client.keyringInstallEpoch(workspaceId, 0, epoch0Key);
        await client.keyringSetDeviceSigner(
          workspaceId,
          desktopWriter,
          deviceIdDesktop,
          pkcs8Desktop
        );
        await client.keyringSetSealEpoch(workspaceId, 0);
        return { mayWrite: true };
      },
      pendingWipe: nativePendingWipeMarker(dir, workspaceId),
      identities: nativeLocalIdentities(dir, workspaceId),
      webSocket: false,
    });
    cleanups.push(async () => attached.close());
    await waitForCondition(() => nativeNamespaceRemote(client, workspaceId) !== undefined);

    const desktopOwner = await loadOrCreateNativeRoostDesktopOwner(dir);
    const desktopAdapter = new RepoRoostNativeClient(client, workspaceId, desktopOwner);
    cleanups.push(() => desktopAdapter.closeAsync());
    const desktop = createNativeRoostSessionHandle(desktopAdapter, workspaceId, sessionId);
    cleanups.push(async () => desktop.close());

    await client.keyringSetDeviceSigner(workspaceId, daemonWriter, deviceIdDaemon, pkcs8Daemon);
    await client.keyringHoldSealing(workspaceId, daemonWriter);
    await desktopAdapter.ensureRoom(streamId);
    await client.roostWriteBatch(
      workspaceId,
      { kind: 'roost_stream', id: streamId },
      { ownerId: new Uint8Array(randomBytes(32)) },
      [{ kind: 'create', contentJson: JSON.stringify({ foreignHeld: true }) }],
      { writer: daemonWriter }
    );

    await desktop.acceptUserTurn(
      makeUserTurn('u-healthy-desktop', 'healthy desktop write', {
        e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.memberInput),
      }),
      { expectedUserId: 'user-desktop' }
    );

    expect(await desktop.sync({ timeoutMs: 10_000 })).toBe(true);
    const realStatuses = await client.getRemoteStatus(workspaceId, NATIVE_CONTENT_REMOTE_ID);
    expect(
      realStatuses.some((status) =>
        status.blockedRooms.some(
          (blocked) =>
            blocked.room.kind === 'roost_stream' &&
            blocked.room.id === streamId &&
            blocked.direction === 'seal' &&
            blocked.writer === daemonWriter
        )
      )
    ).toBe(true);
    expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'ready' });

    await client.keyringHoldSealing(workspaceId, desktopWriter);
    await desktop.acceptUserTurn(
      makeUserTurn('u-local-held', 'held local write', {
        e2eeIntent: syntheticIntent(E2EE_INTENT_KIND.memberInput),
      }),
      { expectedUserId: 'user-desktop' }
    );
    expect(await desktop.sync({ timeoutMs: 10_000 })).toBe(false);
    expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'retrying' });

    setNativeWriterState(client, workspaceId, 'read-only');
    expect(await desktop.getSyncState()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    setNativeWriterState(client, workspaceId, 'retired');
    expect(await desktop.getSyncState()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    setNativeWriterState(client, workspaceId, 'bound');
    type RemoteStatusEntry = Awaited<ReturnType<typeof client.getRemoteStatus>>[number];
    let injectedStatuses: RemoteStatusEntry[] = [];
    const origGetRemoteStatus = client.getRemoteStatus.bind(client);
    client.getRemoteStatus = async () => injectedStatuses;
    cleanups.push(async () => {
      client.getRemoteStatus = origGetRemoteStatus;
    });

    const baseStatus = {
      namespace: workspaceId,
      remoteId: NATIVE_CONTENT_REMOTE_ID,
      paused: false,
      pendingOutbox: 0,
      unsealedOutbox: 0,
      sealedOutbox: 0,
      lastError: null,
    };

    injectedStatuses = [{ ...baseStatus, health: 'auth_required', blockedRooms: [] }];
    expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'retrying' });

    injectedStatuses = [{ ...baseStatus, health: 'write_denied', blockedRooms: [] }];
    expect(await desktop.getSyncState()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    injectedStatuses = [
      {
        ...baseStatus,
        health: 'protection_blocked',
        blockedRooms: [
          {
            room: { kind: 'roost_stream', id: streamId },
            direction: 'open',
            writer: null,
            kind: 'invalid_frame',
            message: 'corrupt frame',
            openFailures: 1,
          },
        ],
      },
    ];
    expect(await desktop.getSyncState()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    for (const blocked of [
      { direction: 'open' as const, kind: 'unknown_key' as const },
      { direction: 'open' as const, kind: 'missing_provider' as const },
      { direction: 'open' as const, kind: 'unauthorized' as const },
      { direction: 'seal' as const, kind: 'unknown_key' as const },
      { direction: 'seal' as const, kind: 'missing_provider' as const },
    ]) {
      injectedStatuses = [
        {
          ...baseStatus,
          health: 'protection_blocked',
          blockedRooms: [
            {
              room: { kind: 'roost_stream', id: streamId },
              direction: blocked.direction,
              writer: null,
              kind: blocked.kind,
              message: 'catching up keys',
              openFailures: 1,
            },
          ],
        },
      ];
      expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'retrying' });
    }

    injectedStatuses = [{ ...baseStatus, health: 'protection_blocked', blockedRooms: [] }];
    expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'retrying' });

    const origSyncRooms = client.syncRooms.bind(client);
    client.syncRooms = async () => ({
      txId: 1,
      pushedFrames: 0,
      pulledFrames: 0,
      blockedRooms: 1,
    });
    cleanups.push(async () => {
      client.syncRooms = origSyncRooms;
    });

    injectedStatuses = [
      {
        ...baseStatus,
        health: 'protection_blocked',
        blockedRooms: [
          {
            room: { kind: 'roost_stream', id: streamId },
            direction: 'seal',
            writer: null,
            kind: 'unauthorized',
            message: 'unattributed seal block',
            openFailures: 0,
          },
        ],
      },
    ];
    expect(await desktop.sync({ timeoutMs: 5_000 })).toBe(false);
    expect(await desktop.getSyncState()).toEqual({ source: 'streams', phase: 'retrying' });
    setNativeWriterState(client, workspaceId, 'retired');
    expect(await desktop.getSyncState()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    const unboundWs = 'ws-unbound-local-writer' as WorkspaceId;
    const unboundSession = 'sess-unbound' as SessionId;
    const unboundStreamId = getLoroSessionHistoryStreamId(unboundWs, unboundSession);
    setNativeNamespaceCloudSynced(client, unboundWs, true);
    setNativeNamespaceRemote(client, unboundWs, NATIVE_CONTENT_REMOTE_ID);
    const unboundAdapter = new RepoRoostNativeClient(client, unboundWs, desktopOwner);
    cleanups.push(() => unboundAdapter.closeAsync());
    const unboundHandle = createNativeRoostSessionHandle(unboundAdapter, unboundWs, unboundSession);
    cleanups.push(async () => unboundHandle.close());

    injectedStatuses = [
      {
        ...baseStatus,
        namespace: unboundWs,
        health: 'protection_blocked',
        blockedRooms: [
          {
            room: { kind: 'roost_stream', id: unboundStreamId },
            direction: 'seal',
            writer: daemonWriter,
            kind: 'unauthorized',
            message: 'seal block when localWriter is undefined',
            openFailures: 0,
          },
        ],
      },
    ];
    expect(await unboundHandle.sync({ timeoutMs: 5_000 })).toBe(false);
    expect(await unboundHandle.getSyncState()).toEqual({ source: 'streams', phase: 'retrying' });
  }, 45_000);

  it('isolates throwing observe listeners, settles observe().ready immediately on early close during slow cold pull, aborts pending withNativeWriter on closeAsync, short-circuits onChanges after closeAsync, and recovers cursor after purge', async () => {
    const { dir, client } = await openHost('resilience');
    const workspaceId = 'ws_roost_resilience' as WorkspaceId;
    const sessionId = 'sess_resilience' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const owner = await loadOrCreateNativeRoostDesktopOwner(dir);
    const adapter = new RepoRoostNativeClient(client, workspaceId, owner);
    cleanups.push(async () => adapter.closeAsync());

    const handle = createNativeRoostSessionHandle(adapter, workspaceId, sessionId);
    cleanups.push(async () => handle.close());

    const earlyObs = handle.observe(() => {});
    earlyObs.close();
    await expect(earlyObs.ready).rejects.toBeInstanceOf(StoreError);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const fireAndForgetObs = handle.observe(() => {});
      fireAndForgetObs.close();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      let throwingCalls = 0;
      const throwingEvents: SessionDataChange[] = [];
      const throwingObs = handle.observe((change) => {
        throwingCalls += 1;
        throwingEvents.push(change);
        if (throwingCalls === 1) {
          throw new Error('listener boom');
        }
      });
      await throwingObs.ready;
      await handle.acceptUserTurn(makeUserTurn('throw-1', 'first turn triggers throw'));
      await waitForCondition(() => throwingCalls >= 1, 5_000, 'first throwing event delivered');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(throwingCalls).toBe(1);
      expect(throwingEvents).toEqual([{ kind: 'structure' }]);

      await handle.acceptUserTurn(makeUserTurn('throw-2', 'second turn still delivered'));
      await waitForCondition(() => throwingCalls >= 2, 5_000, 'second event after throw');
      expect(throwingCalls).toBe(2);
      expect(unhandled).toEqual([]);
      throwingObs.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    const slowWs = 'ws-slow-cold-pull' as WorkspaceId;
    const slowSession = 'sess-slow-cold-pull' as SessionId;
    const hanging = await startHangingHttpServer();
    const slowCloud = await attachNativeCloudWorkspace({
      client,
      workspaceId: slowWs,
      streamsToken: async () => ({
        token: 'hanging-tok',
        expiresIn: 600,
        gatewayBaseUrl: hanging.baseUrl,
        bucketId: 'lody',
      }),
      webSocket: false,
    });
    cleanups.push(async () => slowCloud.close());
    await waitForCondition(() => nativeNamespaceRemote(client, slowWs) !== undefined);

    const slowAdapter = new RepoRoostNativeClient(client, slowWs, owner);
    cleanups.push(async () => slowAdapter.closeAsync());
    const slowHandle = createNativeRoostSessionHandle(slowAdapter, slowWs, slowSession);
    cleanups.push(async () => slowHandle.close());

    const slowStart = Date.now();
    const slowObs = slowHandle.observe(() => {});
    setTimeout(() => slowObs.close(), 25);
    await expect(slowObs.ready).rejects.toBeInstanceOf(StoreError);
    expect(Date.now() - slowStart).toBeLessThan(1_500);
    expect(slowHandle.activeObserverCount()).toBe(0);

    const adapterCloseStart = Date.now();
    const slowObsViaAdapterClose = slowHandle.observe(() => {});
    setTimeout(() => {
      void slowAdapter.closeAsync();
    }, 25);
    await expect(slowObsViaAdapterClose.ready).rejects.toBeInstanceOf(StoreError);
    expect(Date.now() - adapterCloseStart).toBeLessThan(1_500);
    expect(slowHandle.activeObserverCount()).toBe(0);

    const pendingWs = 'ws-pending-writer-abort' as WorkspaceId;
    const pendingSession = 'sess-pending-writer-abort' as SessionId;
    setNativeNamespaceWriter(client, pendingWs, 'personal:pending-abort');
    setNativeWriterState(client, pendingWs, 'pending');
    const pendingAdapter = new RepoRoostNativeClient(client, pendingWs, owner);
    const pendingHandle = createNativeRoostSessionHandle(pendingAdapter, pendingWs, pendingSession);
    cleanups.push(async () => {
      pendingHandle.close();
      await pendingAdapter.closeAsync();
    });

    const abortStart = Date.now();
    const blockedWrite = pendingHandle.acceptUserTurn(
      makeUserTurn('u-pending', 'waiting on pending writer')
    );
    const blockedWriteRejected = expect(blockedWrite).rejects.toBeInstanceOf(StoreError);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await pendingAdapter.closeAsync();
    await blockedWriteRejected;
    expect(Date.now() - abortStart).toBeLessThan(1_500);

    let initialOpenResult:
      | { readonly ok: true; readonly cursor: bigint | null }
      | { readonly ok: false; readonly error: unknown }
      | undefined;
    const closedUnsub = pendingAdapter.onChanges(
      getLoroSessionHistoryStreamId(pendingWs, pendingSession),
      () => {},
      {
        onInitialOpen: (res) => {
          initialOpenResult = res;
        },
      }
    );
    expect(initialOpenResult?.ok).toBe(false);
    if (initialOpenResult && !initialOpenResult.ok) {
      expect(initialOpenResult.error).toBeInstanceOf(StoreError);
    }
    expect(pendingAdapter.activeSubscriptionCount()).toBe(0);
    closedUnsub();

    await expect(
      handle.acceptUserTurn({ id: ' padded ', role: 'user', timestamp: 't' } as SessionTurn)
    ).rejects.toThrow(/valid user turn/);
    await expect(
      handle.acceptUserTurn({ id: 'u-no-ts', role: 'user' } as SessionTurn)
    ).rejects.toThrow(/valid user turn/);
    await expect(
      handle.respondPermission('perm-bad', {
        outcome: 'not-a-valid-variant',
      } as unknown as PermissionOutcome)
    ).rejects.toThrow(/Invalid permission outcome/);

    const observed: SessionDataChange[] = [];
    const obs = handle.observe((change) => observed.push(change));
    await obs.ready;
    cleanups.push(async () => obs.close());

    await handle.acceptUserTurn(makeUserTurn('r-1', 'first'));
    await handle.acceptUserTurn(makeUserTurn('r-2', 'second'));
    await handle.acceptUserTurn(makeUserTurn('r-3', 'third'));
    await waitForCondition(() => observed.length >= 1, 5_000, 'initial turns observed');

    await setNativeNamespaceReceiveHalted(client, workspaceId, true);
    await client.deleteRoom(workspaceId, { kind: 'roost_stream', id: streamId });
    const countBeforeResume = observed.length;
    await setNativeNamespaceReceiveHalted(client, workspaceId, false);
    await waitForCondition(
      () => observed.slice(countBeforeResume).some((change) => change.kind === 'structure'),
      5_000,
      'reset structure event on resume'
    );

    const countAfterReset = observed.length;
    await handle.acceptUserTurn(makeUserTurn('r-after-reset', 'fresh turn at low cursor'));
    await waitForCondition(
      () => observed.length > countAfterReset,
      5_000,
      'live event after low-cursor rebuild'
    );
    expect((await handle.readSnapshot()).map((entry) => entry.id)).toEqual(['r-after-reset']);
  }, 30_000);

  it('applyHistoryAction persists bot-action-resolved on sealed assistant bot_message turns and is idempotent', async () => {
    const { dir, client } = await openHost('bot-action');
    const workspaceId = 'ws-roost-bot-action' as WorkspaceId;
    const sessionId = 'sess-roost-bot-action' as SessionId;
    const owner = await loadOrCreateNativeRoostDesktopOwner(dir);
    const botOwner = await loadOrCreateNativeRoostDesktopOwner(dir, 'bot-peer');

    const desktopAdapter = new RepoRoostNativeClient(client, workspaceId, owner);
    cleanups.push(async () => desktopAdapter.closeAsync());
    const handle = createNativeRoostSessionHandle(desktopAdapter, workspaceId, sessionId);
    cleanups.push(async () => handle.close());

    // Seed a sealed foreign assistant turn containing a bot_message card.
    const botAdapter = new RepoRoostNativeClient(client, workspaceId, botOwner);
    cleanups.push(async () => botAdapter.closeAsync());
    const botHistory = new NodeLodyHistory(
      botAdapter.stream(
        getLoroSessionHistoryStreamId(workspaceId, sessionId)
      ) as unknown as LodyNodeHost,
      botAdapter.owner
    );
    await botHistory.accept(
      {
        kind: 'message',
        businessId: 'bot-turn-1',
        segmentId: 'primary',
        parents: [],
        content: fromApplicationJson({
          id: 'bot-turn-1',
          role: 'assistant',
          timestamp: '2026-12-09T00:00:01.000Z',
          items: [
            {
              type: 'bot_message',
              id: 'bubble-1',
              body: 'Ready to merge PR #42?',
              actions: [{ id: 'act-merge', label: 'Merge', kind: 'execute' }],
            },
          ],
        }),
      },
      { seal: true }
    );

    const missing = await handle.applyHistoryAction({
      kind: 'bot-action-resolved',
      turnId: 'no-such-turn',
      bubbleId: 'bubble-1',
      actionId: 'act-merge',
      resolution: { status: 'executed', summary: 'Merged', resolvedAt: 100 },
    });
    expect(missing).toEqual({ matched: false });

    const first = await handle.applyHistoryAction({
      kind: 'bot-action-resolved',
      turnId: 'bot-turn-1',
      bubbleId: 'bubble-1',
      actionId: 'act-merge',
      resolution: { status: 'executed', summary: 'Merged PR #42', resolvedAt: 100 },
    });
    expect(first).toEqual({ matched: true });

    const [afterFirst] = await handle.readTurns(['bot-turn-1']);
    expect(afterFirst?.state).toBe('ready');
    if (afterFirst?.state === 'ready') {
      const bubble = afterFirst.turn.items?.[0] as
        | { actionResolutions?: Record<string, unknown> }
        | undefined;
      expect(bubble?.actionResolutions?.['act-merge']).toEqual({
        status: 'executed',
        summary: 'Merged PR #42',
        resolvedAt: 100,
      });
    }

    // Re-applying identical resolution is idempotent and stays matched.
    const second = await handle.applyHistoryAction({
      kind: 'bot-action-resolved',
      turnId: 'bot-turn-1',
      bubbleId: 'bubble-1',
      actionId: 'act-merge',
      resolution: { status: 'executed', summary: 'Merged PR #42', resolvedAt: 100 },
    });
    expect(second).toEqual({ matched: true });
  }, 30_000);
});
