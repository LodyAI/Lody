/**
 * The driver runs this worker first under the pinned TS baseline, then under
 * the current CLI. Only their on-disk stream and fixture files are shared.
 *
 * Drives the real TS writers/readers:
 *   1. `apps/cli/src/session/roost-node-session.ts` (`createRoostNodeSessionBackendFactory`)
 *   2. `packages/shared/src/node/native-roost-session.ts` (`createNativeRoostSessionHandle`)
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NodeLodyHistory,
  fromApplicationJson,
  type LodyNodeHost,
} from '@loro-dev/roost/lody-history';
import {
  getLoroSessionHistoryStreamId,
  type PermissionOutcome,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { SessionTurn } from '@lody/shared/session-data';
import { afterEach, describe, expect, it } from 'vitest';
import { applyLocalPlatformEnv } from '../src/lib/cli-platform';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import {
  acquireRoostStreamsSyncOwner,
  createRoostNodeSessionBackendFactory,
} from '../src/session/roost-node-session';
import type { Logger } from '../src/utils/logger';
import {
  connectNativeRepo,
  nativeSupportsRoost,
} from '../../../packages/shared/src/node/native-repo';
import {
  RepoRoostNativeClient,
  nativeRoostOwnerFromLegacySeed,
  roostRoomKey,
} from '../../../packages/shared/src/node/native-roost-client';
import { createNativeRoostSessionHandle } from '../../../packages/shared/src/node/native-roost-session';
import { bindTestPresenceApplication } from './presence-application-fixture';

const hostScript = fileURLToPath(
  new URL('../../../packages/shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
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

async function openRealManager(
  workspaceId: WorkspaceId,
  sessionHistoryFactory?: ReturnType<typeof createRoostNodeSessionBackendFactory>
): Promise<{ readonly manager: LoroDocumentManager; readonly close: () => Promise<void> }> {
  const prevEnv = { ...process.env };
  const tempDir = await mkdtemp(join(tmpdir(), 'lody-roost-interop-docmgr-'));
  const logger = silentLogger();
  ensureTestPresence(logger);
  delete process.env.LODY_NATIVE_WORKSPACE_META;
  delete process.env.LODY_NATIVE_E2EE;
  process.env.LODY_PLATFORM = 'local';
  process.env.LODY_DATA_DIR = join(tempDir, '.lody-oss');
  applyLocalPlatformEnv();

  let manager: LoroDocumentManager | undefined;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (manager) await manager.cleanUp({ fast: false, preserveSessionStatus: true });
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  cleanups.push(close);

  try {
    manager = await LoroDocumentManager.create(workspaceId, 'user-ts-interop', logger, {
      attachRemoteOnCreate: false,
      attachCloudEphemeralSinks: false,
      streamsTokens: null,
      cloudBilling: null,
      sessionHistoryFactory,
    });
    return { manager, close };
  } finally {
    process.env = prevEnv;
  }
}

async function exportStreamBatches(stream: {
  latestTurnHeaders(limit: bigint): Promise<Array<{ turnId: Uint8Array; nextSeq: bigint }>>;
  exportUpdates(turnId: Uint8Array, fromSeq: bigint, limit: bigint): Promise<Uint8Array>;
}): Promise<Uint8Array[]> {
  const headers = await stream.latestTurnHeaders(256n);
  const batches: Uint8Array[] = [];
  for (const header of [...headers].reverse()) {
    batches.push(
      await stream.exportUpdates(header.turnId, 0n, header.nextSeq > 0n ? header.nextSeq : 1n)
    );
  }
  return batches;
}

async function exportStreamBatchesB64(stream: {
  latestTurnHeaders(limit: bigint): Promise<Array<{ turnId: Uint8Array; nextSeq: bigint }>>;
  exportUpdates(turnId: Uint8Array, fromSeq: bigint, limit: bigint): Promise<Uint8Array>;
}): Promise<string[]> {
  const batches = await exportStreamBatches(stream);
  return batches.map((bytes) => Buffer.from(bytes).toString('base64'));
}

const deterministicSeed = (byteVal: number): Uint8Array => new Uint8Array(32).fill(byteVal);

async function generateFixture(outputPath: string): Promise<void> {
  const nodeWorkspaceId = 'ws-ts-node-interop' as WorkspaceId;
  const nodeRoostDir = await mkdtemp(join(tmpdir(), 'lody-roost-node-gen-'));
  cleanups.push(() => rm(nodeRoostDir, { recursive: true, force: true }));
  const nodeDbPath = join(nodeRoostDir, 'roost.db');
  const nodeSeed = deterministicSeed(0x31);
  const factory = createRoostNodeSessionBackendFactory({ dbPath: nodeDbPath, seed: nodeSeed });
  const { manager } = await openRealManager(nodeWorkspaceId, factory);
  const nodeSessionId = await manager.createSession('machine-local', 'builtin', 'claude');
  const nodeSessionDoc = await manager.getOrCreateSessionDoc(nodeSessionId, { skipAutoRead: true });
  const nodeBackend = await factory(nodeSessionDoc, { historyBackend: 'roost' });
  cleanups.push(async () => nodeBackend.dispose?.());

  await nodeBackend.initialize({ skipAutoRead: true });
  await nodeBackend.appendUserTurn({
    id: 'u-node-1',
    role: 'user',
    userId: 'user-ts-interop',
    status: 'pending',
    timestamp: '2026-12-13T00:00:00.000Z',
    items: [{ type: 'text', text: 'check repo status' }],
    fileDiff: [],
  });
  await nodeBackend.openAssistantTurn({
    turnId: 'a-node-1',
    userTurnId: 'u-node-1',
    timestamp: '2026-12-13T00:00:01.000Z',
  });
  await nodeBackend.applyAgentBatch({
    targetAssistantEntryId: 'a-node-1',
    entryBound: true,
    contents: [
      { type: 'text', text: 'Checking ' },
      {
        type: 'tool_call',
        toolCallId: 'tc-node-1',
        title: 'Run shell status',
        status: 'in_progress',
        permissionRequest: { requestId: 'perm-node-1', options: [] },
      },
    ],
  });
  await nodeBackend.applyAgentBatch({
    targetAssistantEntryId: 'a-node-1',
    entryBound: true,
    notifications: [
      {
        sessionId: nodeSessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: { lody: { turnId: 'acp-node-1' } },
        },
      },
    ],
    contents: [{ type: 'text', text: 'status now.' }],
  });
  const nodePermAccepted = await nodeBackend.respondPermission(
    'perm-node-1',
    { outcome: 'selected', optionId: 'allow_once' },
    { turnId: 'a-node-1' }
  );
  expect(nodePermAccepted).toBe(true);
  await nodeBackend.applyHistoryAction({
    kind: 'finish-assistant',
    turnId: 'a-node-1',
    endedAt: 1700000001500,
  });
  await nodeBackend.appendUserTurn({
    id: 'u-node-2',
    role: 'user',
    userId: 'user-ts-interop',
    status: 'pending',
    timestamp: '2026-12-13T00:00:02.000Z',
    items: [{ type: 'text', text: 'initial tail turn' }],
    fileDiff: [],
  });
  const replaced = await nodeBackend.replaceEditableTail({
    expectedUserTurnId: 'u-node-2',
    expectedForkTurnId: 'acp-node-1',
    replacement: {
      id: 'u-node-2-edited',
      role: 'user',
      userId: 'user-ts-interop',
      status: 'pending',
      timestamp: '2026-12-13T00:00:03.000Z',
      items: [{ type: 'text', text: 'edited tail turn' }],
      fileDiff: [],
    },
  });
  expect(replaced.status).toBe('accepted');
  if (replaced.status === 'accepted') {
    expect(replaced.previousUserTurnId).toBe('u-node-1');
  }
  await nodeBackend.flushLocalWrites();
  const nodeExpectedVisible = JSON.parse(JSON.stringify(await nodeBackend.readHistory())) as Array<
    Record<string, unknown>
  >;
  expect(nodeExpectedVisible.map((entry) => entry.id)).toEqual([
    'u-node-1',
    'a-node-1',
    'u-node-2-edited',
  ]);
  expect(nodeExpectedVisible[1]?.acpTurnId).toBe('acp-node-1');
  expect(nodeExpectedVisible[1]?.finished).toBe(true);
  const nodeStreamId = getLoroSessionHistoryStreamId(nodeWorkspaceId, nodeSessionId);
  const nodeOwner = await acquireRoostStreamsSyncOwner({ dbPath: nodeDbPath, seed: nodeSeed });
  cleanups.push(() => nodeOwner.release());
  const nodeBatchesB64 = await exportStreamBatchesB64(nodeOwner.client.stream(nodeStreamId));

  const nativeWorkspaceId = 'ws-ts-native-interop' as WorkspaceId;
  const nativeSessionId = 'sess-ts-native-1' as SessionId;
  const nativeStreamId = getLoroSessionHistoryStreamId(nativeWorkspaceId, nativeSessionId);
  const hostDir = await mkdtemp(join(tmpdir(), 'lody-roost-native-gen-'));
  const conn = await connectNativeRepo({ dataDir: hostDir, launcher });
  cleanups.push(async () => {
    await conn.close().catch(() => undefined);
    await rm(hostDir, { recursive: true, force: true }).catch(() => undefined);
  });
  expect(await nativeSupportsRoost(conn.client)).toBe(true);

  const desktopAdapter = new RepoRoostNativeClient(
    conn.client,
    nativeWorkspaceId,
    deterministicSeed(0x41)
  );
  const daemonAdapter = new RepoRoostNativeClient(
    conn.client,
    nativeWorkspaceId,
    deterministicSeed(0x42)
  );
  cleanups.push(async () => {
    await desktopAdapter.closeAsync();
    await daemonAdapter.closeAsync();
  });

  const handle = createNativeRoostSessionHandle(desktopAdapter, nativeWorkspaceId, nativeSessionId);
  cleanups.push(async () => handle.close());
  const daemonStream = daemonAdapter.stream(nativeStreamId);
  const daemonHistory = new NodeLodyHistory(
    daemonStream as unknown as LodyNodeHost,
    daemonAdapter.owner
  );

  const u1 = {
    id: 'u-native-1',
    role: 'user',
    userId: 'user-desktop',
    timestamp: '2026-12-13T00:01:00.000Z',
    status: 'pending',
    inputConfig: {
      prompt: 'initial middle message',
      content: [{ type: 'text', text: 'initial middle message' }],
    },
    items: [{ type: 'text', text: 'initial middle message' }],
    fileDiff: [],
  } as SessionTurn;
  await handle.acceptUserTurn(u1, { expectedUserId: 'user-desktop' });

  const latestUser = await daemonHistory.latestSealedTurn();
  const createdAssistant = await daemonHistory.accept(
    {
      kind: 'message',
      businessId: 'a-native-1',
      segmentId: 'primary',
      parents: latestUser ? [latestUser] : [],
      content: fromApplicationJson({
        role: 'assistant',
        userTurnId: 'u-native-1',
        timestamp: '2026-12-13T00:01:01.000Z',
        items: [{ type: 'text', text: 'Streaming start...' }],
        fileDiff: [],
      }),
    },
    { seal: false }
  );
  await daemonHistory.append(createdAssistant.turnId, 1n, [
    {
      kind: 'set',
      path: [{ key: 'items' }],
      contentJson: JSON.stringify([
        { type: 'text', text: 'Streaming complete, awaiting permission.' },
        {
          type: 'tool_call',
          toolCallId: 'tc-native-1',
          title: 'Run shell',
          status: 'in_progress',
          permissionRequest: { requestId: 'perm-native-1', options: [] },
        },
      ]),
    },
  ]);
  await daemonHistory.finish(createdAssistant.turnId, 2n);

  const permOutcome: PermissionOutcome = { outcome: 'selected', optionId: 'allow_once' };
  expect(
    await handle.respondPermission('perm-native-1', permOutcome, { turnId: 'a-native-1' })
  ).toBe(true);

  const u2 = {
    id: 'u-native-2',
    role: 'user',
    userId: 'user-desktop',
    timestamp: '2026-12-13T00:01:02.000Z',
    status: 'pending',
    inputConfig: { prompt: 'tail message', content: [{ type: 'text', text: 'tail message' }] },
    items: [{ type: 'text', text: 'tail message' }],
    fileDiff: [],
  } as SessionTurn;
  await handle.acceptUserTurn(u2, { expectedUserId: 'user-desktop' });

  await handle.replaceTurn('u-native-1', {
    ...u1,
    inputConfig: {
      prompt: 'middle edited in TS',
      content: [{ type: 'text', text: 'middle edited in TS' }],
    },
    items: [{ type: 'text', text: 'middle edited in TS' }],
  });

  const nativeExpectedVisible = JSON.parse(JSON.stringify(await handle.readSnapshot()));
  const nativeBatchesB64 = await exportStreamBatchesB64(desktopAdapter.stream(nativeStreamId));

  const payload = {
    source: {
      tsCommit: '3878436b569d637749037c9a0eaf06d582f6c6ea',
      roostPackages: ['@loro-dev/roost@0.4.0', '@loro-dev/roost-node@0.4.0'],
      writers: [
        'apps/cli/src/session/roost-node-session.ts',
        'packages/shared/src/node/native-roost-session.ts',
      ],
    },
    sessions: [
      {
        label: 'roost-node-session',
        workspaceId: nodeWorkspaceId,
        sessionId: nodeSessionId,
        streamId: nodeStreamId,
        batches_b64: nodeBatchesB64,
        expectedVisible: nodeExpectedVisible,
      },
      {
        label: 'native-roost-session',
        workspaceId: nativeWorkspaceId,
        sessionId: nativeSessionId,
        streamId: nativeStreamId,
        batches_b64: nativeBatchesB64,
        expectedVisible: nativeExpectedVisible,
      },
    ],
  };

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function assertRustWrittenEntriesDecoded(
  entries: Array<Record<string, unknown>>,
  firstUserId: string
): void {
  const firstUser = entries.find((entry) => entry.id === firstUserId);
  expect(firstUser).toBeDefined();
  expect(firstUser?.role).toBe('user');
  expect(firstUser?.status).toBe('handled');
  expect(firstUser?.read).toBe(true);

  const rsUser = entries.find((entry) => entry.id === 'u-rs-written-1');
  expect(rsUser).toBeDefined();
  expect(rsUser).toMatchObject({
    id: 'u-rs-written-1',
    role: 'user',
    userId: 'user-rs-peer',
    status: 'pending',
    read: false,
    items: [{ type: 'text', text: 'authored by Rust' }],
  });

  const rsAsst = entries.find((entry) => entry.id === 'a-rs-written-1');
  expect(rsAsst).toBeDefined();
  expect(rsAsst).toMatchObject({
    id: 'a-rs-written-1',
    role: 'assistant',
    userTurnId: 'u-rs-written-1',
    finished: true,
    items: [{ type: 'text', text: 'streaming done' }],
  });
}

async function assertForeignStateVisibleInFreshNodeBackend(
  streamId: string,
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  rawBatches: readonly Uint8Array[],
  seedByte: number,
  options?: { readonly skipAutoRead?: boolean }
): Promise<Array<Record<string, unknown>>> {
  const freshDir = await mkdtemp(join(tmpdir(), 'lody-roost-node-reopen-'));
  const freshDbPath = join(freshDir, 'reopen.db');
  const freshSeed = deterministicSeed(seedByte);
  const freshOwner = await acquireRoostStreamsSyncOwner({
    dbPath: freshDbPath,
    legacySeed: freshSeed,
  });
  let freshBackend: { dispose?: () => void | Promise<void> } | undefined;
  let closeFreshManager: (() => Promise<void>) | undefined;
  try {
    const freshStream = freshOwner.client.stream(streamId);
    for (const batch of rawBatches) {
      await freshStream.importBatch(batch);
    }
    const freshFactory = createRoostNodeSessionBackendFactory({
      dbPath: freshDbPath,
      legacySeed: freshSeed,
    });
    const opened = await openRealManager(workspaceId, freshFactory);
    closeFreshManager = opened.close;
    const freshDoc = await opened.manager.getOrCreateSessionDoc(sessionId, { skipAutoRead: true });
    const initializedBackend = await freshFactory(freshDoc, { historyBackend: 'roost' });
    freshBackend = initializedBackend;
    await initializedBackend.initialize({ skipAutoRead: options?.skipAutoRead ?? true });
    return JSON.parse(JSON.stringify(await initializedBackend.readHistory())) as Array<
      Record<string, unknown>
    >;
  } finally {
    await Promise.resolve(freshBackend?.dispose?.()).catch(() => undefined);
    await closeFreshManager?.().catch(() => undefined);
    await Promise.resolve(freshOwner.release()).catch(() => undefined);
    await rm(freshDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function verifyUnsealedForeignRejectedControl(): Promise<void> {
  const ctrlWs = 'ws-ts-unsealed-ctrl' as WorkspaceId;
  const ctrlSid = 'sess-ts-unsealed-ctrl' as SessionId;
  const ctrlStreamId = getLoroSessionHistoryStreamId(ctrlWs, ctrlSid);
  const hostDir = await mkdtemp(join(tmpdir(), 'lody-roost-unsealed-ctrl-'));
  const conn = await connectNativeRepo({ dataDir: hostDir, launcher });
  cleanups.push(async () => {
    await conn.close().catch(() => undefined);
    await rm(hostDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const peerAdapter = new RepoRoostNativeClient(
    conn.client,
    ctrlWs,
    nativeRoostOwnerFromLegacySeed(deterministicSeed(0x61))
  );
  const observerAdapter = new RepoRoostNativeClient(
    conn.client,
    ctrlWs,
    nativeRoostOwnerFromLegacySeed(deterministicSeed(0x62))
  );
  cleanups.push(async () => {
    await peerAdapter.closeAsync();
    await observerAdapter.closeAsync();
  });

  await peerAdapter.ensureRoom(ctrlStreamId);
  const peerHistory = new NodeLodyHistory(
    peerAdapter.stream(ctrlStreamId) as unknown as LodyNodeHost,
    peerAdapter.owner
  );
  const observerHistory = new NodeLodyHistory(
    observerAdapter.stream(ctrlStreamId) as unknown as LodyNodeHost,
    observerAdapter.owner
  );
  const observerHandle = createNativeRoostSessionHandle(observerAdapter, ctrlWs, ctrlSid);
  cleanups.push(async () => observerHandle.close());

  const unsealedUser = {
    id: 'u-unsealed-ctrl',
    role: 'user',
    userId: 'user-rs-peer',
    status: 'pending',
    read: false,
    timestamp: '2026-12-13T00:20:00.000Z',
    items: [{ type: 'text', text: 'unsealed control user' }],
    fileDiff: [],
  };
  await peerHistory.accept(
    {
      kind: 'message',
      businessId: 'u-unsealed-ctrl',
      segmentId: 'primary',
      parents: [],
      content: fromApplicationJson(unsealedUser),
    },
    { seal: false }
  );

  const unsealedAsst = {
    id: 'a-unsealed-ctrl',
    role: 'assistant',
    userTurnId: 'u-unsealed-ctrl',
    timestamp: '2026-12-13T00:20:01.000Z',
    finished: true,
    items: [{ type: 'text', text: 'streaming done' }],
    fileDiff: [],
  };
  await peerHistory.accept(
    {
      kind: 'message',
      businessId: 'a-unsealed-ctrl',
      segmentId: 'primary',
      parents: [],
      content: fromApplicationJson(unsealedAsst),
    },
    { seal: false }
  );

  await observerHistory.catchUpIndex();
  const [obsUser] = await observerHistory.readVisibleByBusinessId('u-unsealed-ctrl');
  const [obsAsst] = await observerHistory.readVisibleByBusinessId('a-unsealed-ctrl');
  expect(obsUser?.primary.sealed).toBe(false);
  expect(obsAsst?.primary.sealed).toBe(false);
  expect(await observerHistory.latestSealedTurn()).toBeNull();

  await expect(
    observerHandle.replaceTurn('u-unsealed-ctrl', {
      ...unsealedUser,
      status: 'handled',
      read: true,
    } as SessionTurn)
  ).rejects.toThrow(/Cannot replace unsealed foreign Roost turn u-unsealed-ctrl/);
  await expect(
    observerHandle.replaceTurn('a-unsealed-ctrl', {
      ...unsealedAsst,
      items: [{ type: 'text', text: 'rejected foreign edit' }],
    } as SessionTurn)
  ).rejects.toThrow(/Cannot replace unsealed foreign Roost turn a-unsealed-ctrl/);

  await expect(
    observerHistory.acceptState({
      businessId: 'u-unsealed-ctrl',
      primaryTurnId: obsUser!.primary.turnId,
      suffix: 'ctrl-unsealed-foreign',
      content: fromApplicationJson({ ...unsealedUser, status: 'handled', read: true }),
      parents: [],
      seal: true,
    })
  ).rejects.toThrow(/state target primary turn must exist locally and be sealed/);

  await observerHistory.catchUpIndex();
  const [obsUserAfter] = await observerHistory.readVisibleByBusinessId('u-unsealed-ctrl');
  const [obsAsstAfter] = await observerHistory.readVisibleByBusinessId('a-unsealed-ctrl');
  expect(obsUserAfter?.primary.sealed).toBe(false);
  expect(obsAsstAfter?.primary.sealed).toBe(false);
  expect(obsUserAfter?.states).toHaveLength(0);
  expect(obsAsstAfter?.states).toHaveLength(0);
  expect(await observerHistory.latestSealedTurn()).toBeNull();

  const ctrlBatches = await exportStreamBatches(observerAdapter.stream(ctrlStreamId));
  const nodeCtrlEntries = await assertForeignStateVisibleInFreshNodeBackend(
    ctrlStreamId,
    ctrlWs,
    ctrlSid,
    ctrlBatches,
    0x63
  );
  const ctrlUser = nodeCtrlEntries.find((entry) => entry.id === 'u-unsealed-ctrl');
  const ctrlAsst = nodeCtrlEntries.find((entry) => entry.id === 'a-unsealed-ctrl');
  expect(ctrlUser?.status).toBe('pending');
  expect(ctrlUser?.read).toBe(false);
  expect(ctrlAsst?.finished).toBe(true);
  expect(ctrlAsst?.items).toEqual([{ type: 'text', text: 'streaming done' }]);
}

async function verifyRustFixture(legacy: boolean): Promise<void> {
  const inputPath = process.env.ROOST_INTEROP_INPUT;
  const originalPath = process.env.ROOST_INTEROP_ORIGINAL;
  const nodeDbPath = process.env.ROOST_INTEROP_DB;
  if (!inputPath || !originalPath || !nodeDbPath) throw new Error('Missing upgrade fixture paths');
  const fixture = JSON.parse(await readFile(inputPath, 'utf8')) as {
    readonly workspaceId: WorkspaceId;
    readonly sessionId: SessionId;
    readonly streamId: string;
    readonly firstUserId: string;
    readonly batches_b64: readonly string[];
    readonly expectedVisible: unknown[];
  };
  expect(fixture.batches_b64.length).toBeGreaterThan(0);
  expect(fixture.firstUserId).toBeTruthy();
  const rawBatches = fixture.batches_b64.map((b64) => new Uint8Array(Buffer.from(b64, 'base64')));

  const original = JSON.parse(await readFile(originalPath, 'utf8')) as {
    sessions: Array<{ streamId: string; batches_b64: string[]; expectedVisible: unknown[] }>;
  };
  const session = original.sessions.find((s) => s.streamId === fixture.streamId);
  if (!session) throw new Error('Missing original TS stream');
  const oldBatches = new Set(session.batches_b64);
  expect(oldBatches.size).toBeGreaterThan(0);
  expect(fixture.batches_b64.length).toBeGreaterThan(oldBatches.size);
  expect(fixture.batches_b64.filter((b) => oldBatches.has(b)).sort()).toEqual(
    [...oldBatches].sort()
  );

  const seed = deterministicSeed(0x51);
  const options = legacy ? { dbPath: nodeDbPath, seed } : { dbPath: nodeDbPath, legacySeed: seed };
  const nodeOwner = await acquireRoostStreamsSyncOwner(options);
  cleanups.push(() => nodeOwner.release());
  const nodeStream = nodeOwner.client.stream(fixture.streamId);
  // A fresh database would mask data loss during the SDK upgrade.
  expect(await nodeStream.latestTurnHeaders(256n)).toHaveLength(legacy ? 0 : oldBatches.size);
  for (const [index, batch] of rawBatches.entries()) {
    const old = oldBatches.has(fixture.batches_b64[index]!);
    const report = await nodeStream.importBatch(batch);
    expect(report.statuses.length).toBeGreaterThan(0);
    for (const status of report.statuses) {
      if (legacy && !old) {
        expect(status).toMatchObject({
          kind: 'rejected',
          reason: expect.stringContaining('unsupported wire version'),
        });
      } else if (!legacy && old) {
        expect(status.kind).toBe('duplicate');
      } else {
        expect(status.kind).not.toBe('rejected');
      }
    }
  }
  const factory = createRoostNodeSessionBackendFactory(options);
  const { manager, close: closeManager } = await openRealManager(fixture.workspaceId, factory);
  const sessionDoc = await manager.getOrCreateSessionDoc(fixture.sessionId, { skipAutoRead: true });
  const backend = await factory(sessionDoc, { historyBackend: 'roost' });
  let backendDisposed = false;
  const disposeBackend = async (): Promise<void> => {
    if (backendDisposed) return;
    backendDisposed = true;
    await backend.dispose?.();
  };
  cleanups.push(disposeBackend);
  await backend.initialize({ skipAutoRead: true });
  const nodeActual = JSON.parse(JSON.stringify(await backend.readHistory())) as Array<
    Record<string, unknown>
  >;
  if (legacy) {
    expect(nodeActual).toEqual(session.expectedVisible);
    return;
  }
  expect(nodeActual).toEqual(fixture.expectedVisible);
  assertRustWrittenEntriesDecoded(nodeActual, fixture.firstUserId);

  const nodeHistory = new NodeLodyHistory(nodeStream as unknown as LodyNodeHost, nodeOwner.owner);
  await nodeHistory.catchUpIndex();
  const [nodeRsUserVisible] = await nodeHistory.readVisibleByBusinessId('u-rs-written-1');
  const [nodeRsAsstVisible] = await nodeHistory.readVisibleByBusinessId('a-rs-written-1');
  expect(nodeRsUserVisible?.primary.sealed).toBe(true);
  expect(nodeRsAsstVisible?.primary.sealed).toBe(true);
  const nodeRsUserHeader = await nodeStream.readTurnHeader(nodeRsUserVisible!.primary.turnId);
  const nodeRsAsstHeader = await nodeStream.readTurnHeader(nodeRsAsstVisible!.primary.turnId);
  expect(nodeRsUserHeader.kind).toBe('found');
  expect(nodeRsAsstHeader.kind).toBe('found');
  if (nodeRsUserHeader.kind === 'found') {
    expect(nodeRsUserHeader.turn.sealed).not.toBeNull();
  }
  if (nodeRsAsstHeader.kind === 'found') {
    expect(nodeRsAsstHeader.turn.sealed).not.toBeNull();
  }
  const nodeLatestSealed = await nodeHistory.latestSealedTurn();
  expect(nodeLatestSealed).not.toBeNull();
  expect(
    Buffer.from(nodeLatestSealed!.id).equals(Buffer.from(nodeRsAsstVisible!.primary.turnId))
  ).toBe(true);

  await disposeBackend();
  await closeManager();

  const nodeAutoReadEntries = await assertForeignStateVisibleInFreshNodeBackend(
    fixture.streamId,
    fixture.workspaceId,
    fixture.sessionId,
    rawBatches,
    0x54,
    { skipAutoRead: false }
  );
  const autoReadRsUser = nodeAutoReadEntries.find((entry) => entry.id === 'u-rs-written-1');
  expect(autoReadRsUser?.status).toBe('seen');
  expect(autoReadRsUser?.read).toBe(true);

  const rsUserInitial = nodeActual.find((entry) => entry.id === 'u-rs-written-1')!;
  const rsAsstInitial = nodeActual.find((entry) => entry.id === 'a-rs-written-1')!;
  await nodeHistory.acceptState({
    businessId: 'u-rs-written-1',
    primaryTurnId: nodeRsUserVisible!.primary.turnId,
    suffix: 'ts-node-seal-probe-u',
    content: fromApplicationJson({ ...rsUserInitial, status: 'handled', read: true }),
    parents: [],
    seal: true,
  });
  await nodeHistory.acceptState({
    businessId: 'a-rs-written-1',
    primaryTurnId: nodeRsAsstVisible!.primary.turnId,
    suffix: 'ts-node-seal-probe-a',
    content: fromApplicationJson({
      ...rsAsstInitial,
      items: [{ type: 'text', text: 'streaming done + ts node state' }],
    }),
    parents: [],
    seal: true,
  });
  const nodeUpdatedBatches = await exportStreamBatches(nodeStream);
  const nodeAfterForeign = await assertForeignStateVisibleInFreshNodeBackend(
    fixture.streamId,
    fixture.workspaceId,
    fixture.sessionId,
    nodeUpdatedBatches,
    0x53
  );
  const nodeUpdatedUser = nodeAfterForeign.find((entry) => entry.id === 'u-rs-written-1');
  const nodeUpdatedAsst = nodeAfterForeign.find((entry) => entry.id === 'a-rs-written-1');
  expect(nodeUpdatedUser?.status).toBe('handled');
  expect(nodeUpdatedUser?.read).toBe(true);
  expect(nodeUpdatedAsst?.items).toEqual([
    { type: 'text', text: 'streaming done + ts node state' },
  ]);

  const nativeDir = await mkdtemp(join(tmpdir(), 'lody-roost-native-verify-'));
  const conn = await connectNativeRepo({ dataDir: nativeDir, launcher });
  cleanups.push(async () => {
    await conn.close().catch(() => undefined);
    await rm(nativeDir, { recursive: true, force: true }).catch(() => undefined);
  });
  expect(await nativeSupportsRoost(conn.client)).toBe(true);
  const adapter = new RepoRoostNativeClient(
    conn.client,
    fixture.workspaceId,
    nativeRoostOwnerFromLegacySeed(deterministicSeed(0x52))
  );
  cleanups.push(() => adapter.closeAsync());
  await adapter.ensureRoom(fixture.streamId);
  await conn.client.importRoomState(fixture.workspaceId, roostRoomKey(fixture.streamId), {
    updates: rawBatches,
    enqueueOutbox: false,
  });
  const handle = createNativeRoostSessionHandle(adapter, fixture.workspaceId, fixture.sessionId);
  cleanups.push(async () => handle.close());
  const nativeActual = JSON.parse(JSON.stringify(await handle.readSnapshot())) as Array<
    Record<string, unknown>
  >;
  expect(nativeActual).toEqual(fixture.expectedVisible);
  assertRustWrittenEntriesDecoded(nativeActual, fixture.firstUserId);

  const nativeHistory = new NodeLodyHistory(
    adapter.stream(fixture.streamId) as unknown as LodyNodeHost,
    adapter.owner
  );
  await nativeHistory.catchUpIndex();
  const [nativeRsAsstVisible] = await nativeHistory.readVisibleByBusinessId('a-rs-written-1');
  expect(nativeRsAsstVisible?.primary.sealed).toBe(true);
  const nativeLatestSealed = await nativeHistory.latestSealedTurn();
  expect(nativeLatestSealed).not.toBeNull();
  expect(
    Buffer.from(nativeLatestSealed!.id).equals(Buffer.from(nativeRsAsstVisible!.primary.turnId))
  ).toBe(true);

  const nativeUserInitial = nativeActual.find((entry) => entry.id === 'u-rs-written-1')!;
  const nativeAsstInitial = nativeActual.find((entry) => entry.id === 'a-rs-written-1')!;
  await handle.replaceTurn('u-rs-written-1', {
    ...nativeUserInitial,
    status: 'handled',
    read: true,
  } as SessionTurn);
  await handle.replaceTurn('a-rs-written-1', {
    ...nativeAsstInitial,
    items: [{ type: 'text', text: 'streaming done + ts native state' }],
  } as SessionTurn);
  const nativeAfterReplace = JSON.parse(JSON.stringify(await handle.readSnapshot())) as Array<
    Record<string, unknown>
  >;
  const nativeUpdatedUser = nativeAfterReplace.find((entry) => entry.id === 'u-rs-written-1');
  const nativeUpdatedAsst = nativeAfterReplace.find((entry) => entry.id === 'a-rs-written-1');
  expect(nativeUpdatedUser?.status).toBe('handled');
  expect(nativeUpdatedUser?.read).toBe(true);
  expect(nativeUpdatedAsst?.items).toEqual([
    { type: 'text', text: 'streaming done + ts native state' },
  ]);

  await verifyUnsealedForeignRejectedControl();
}

describe('TS 3878436b5 real Roost interop worker', () => {
  const mode = process.env.ROOST_INTEROP_MODE;

  it('executes requested real TS Roost fixture generation or Rust batch verification', async () => {
    if (mode === 'generate') {
      const outPath = process.env.ROOST_INTEROP_OUTPUT;
      if (!outPath) throw new Error('ROOST_INTEROP_OUTPUT is required in generate mode');
      await generateFixture(outPath);
      return;
    }
    if (mode === 'read-legacy' || mode === 'verify-rust') {
      await verifyRustFixture(mode === 'read-legacy');
      return;
    }
    throw new Error(`Unsupported ROOST_INTEROP_MODE: ${String(mode)}`);
  }, 60_000);
});
